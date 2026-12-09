'use strict';

// new-test-file: the joiner's side of a pairing code (row 218, services/team/pair-join.js) is a new surface; its
// team-service cases (a join by code, a preview) live here with it rather than in the 223-line refusal file.
// A fake member bridge, a fake loopback socket, fake networks and fake timers drive pair-join.js; the key
// derivation is faked except in the one test that runs the real scrypt against the fixed vectors of
// tests/server/team-pair-code.test.js.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');

const { decodeBase64url, keyPairFromSeed } = require('../server/team/ids');
const { encodeInvite } = require('../server/team/invites');
const { PAIR_ALPN, PAIR_PORT, deriveKeys, makeCode, patternOf } = require('../server/team/pairing/pair-code');
const { privateInterfaces } = require('../server/team/pairing/pair-network');
const { encodeMemberPreamble } = require('../server/team/transport/preamble');
const { createPairJoin } = require('../services/team/pair-join');
const { TEAM_ERROR_CODES } = require('../services/backend/error-codes');
const { createTeamClientHost } = require('./helpers/team-client-host');

const hex = (bytes) => Buffer.from(bytes).toString('hex');
const isZero = (bytes) => Buffer.from(bytes).every((byte) => byte === 0);
const FIXED_RANDOM = () => 12_345_678_901;
const codeFor = (hostIp) => makeCode(hostIp, { randomInt: FIXED_RANDOM });
const iface = (name, address, netmask) => ({ [name]: [{ family: 'IPv4', address, netmask, internal: false }] });
const rowsOf = (...ifaces) => privateInterfaces(Object.assign({}, ...ifaces));

const HOST_KEY = keyPairFromSeed(Buffer.alloc(32, 1)).publicKey;
const INVITE_KEY = keyPairFromSeed(Buffer.alloc(32, 5)).publicKey;
const inviteWith = (options = {}) => encodeInvite({
  hostPublicKey: HOST_KEY, inviteSecretKey: INVITE_KEY, hints: ['192.168.1.37:4242'], ...options,
}).invite;
const GOOD_INVITE = inviteWith();
const lineOf = (body) => Buffer.from(`${JSON.stringify(body)}\n`);

// ------------------------------------------------------------------ fakes

function fakeTimers() {
  const pending = new Map();
  let next = 1;
  return {
    setTimeout(fn, ms) { const id = next++; pending.set(id, { fn, ms }); return id; },
    clearTimeout(id) { pending.delete(id); },
    has: (ms) => [...pending.values()].some((timer) => timer.ms === ms),
    fire(ms) { for (const [id, timer] of [...pending]) if (timer.ms === ms) { pending.delete(id); timer.fn(); } },
    get size() { return pending.size; },
  };
}

async function until(check) {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(check(), 'the condition was never met');
}

/** `mode`: { state: 'online' } | { state: 'offline', reason } | 'never' (start settles only at stop). */
function fakeBridges(mode) {
  const rec = { created: [], stops: 0, bridge: null };
  const createBridge = (options) => {
    const entry = {
      alpn: options.alpn, addresses: [...options.addresses], relay: options.relay, spawnChild: options.spawnChild,
      hostPublicKey: Buffer.from(options.hostPublicKey), secretKey: options.secretKey,
      secretHex: hex(options.secretKey), launchSecret: options.launchSecret,
    };
    rec.created.push(entry);
    let current = { state: 'connecting', reason: null };
    let release = () => {};
    const listeners = new Set();
    rec.bridge = {
      // The bridge's own later word (the host's admit refusing the key): listeners hear it.
      setOffline(reason) {
        current = { state: 'offline', reason };
        for (const listener of [...listeners]) listener({ ...current });
      },
      onState(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      async start() {
        if (mode === 'never') return new Promise((resolve) => { release = resolve; });
        current = mode.state === 'online' ? { state: 'online', reason: null } : { state: 'offline', reason: mode.reason };
        return { ...current };
      },
      port: () => (current.state === 'online' ? 4242 : null),
      state: () => ({ state: current.state, reason: current.reason }),
      async stop() {
        if (current.stopped) return; // like the real bridge: a second stop is the first
        rec.stops += 1;
        current = { state: 'offline', reason: current.reason || 'closed', stopped: true };
        release({ state: current.state, reason: current.reason });
        for (const listener of [...listeners]) listener({ state: current.state, reason: current.reason });
      },
    };
    return rec.bridge;
  };
  return { rec, createBridge };
}

/** `script(socket)` runs once the whole request line is written; it emits what the fake host would send. */
function fakeConnect(script = () => {}) {
  const rec = { sockets: [], captured: [] };
  const connect = (port) => {
    const socket = new EventEmitter();
    socket.port = port;
    socket.writes = [];
    socket.destroyed = false;
    socket.write = (data) => {
      socket.writes.push(Buffer.from(data));
      if (Buffer.concat(socket.writes).toString('latin1').endsWith('pair 1\n')) {
        rec.captured.push(Buffer.concat(socket.writes));
        setImmediate(() => script(socket));
      }
      return true;
    };
    socket.destroy = () => { socket.destroyed = true; };
    socket.end = socket.destroy;
    rec.sockets.push(socket);
    return socket;
  };
  return { rec, connect };
}

const answers = (...chunks) => (socket) => { for (const chunk of chunks) socket.emit('data', chunk); };

function fakeDerive() {
  const calls = [];
  const derive = async (payload, address) => {
    const keys = { hostSeed: Buffer.alloc(32, 1), joinerSeed: Buffer.alloc(32, 2),
      hostPublicKey: HOST_KEY, joinerPublicKey: keyPairFromSeed(Buffer.alloc(32, 2)).publicKey };
    calls.push({ payload, address, keys });
    return keys;
  };
  return { calls, derive };
}

function build({ rows, mode = { state: 'online' }, script = answers(lineOf({ v: 1, invite: GOOD_INVITE })), derive, connect } = {}) {
  const bridges = fakeBridges(mode);
  const sockets = fakeConnect(script);
  const derived = fakeDerive();
  const timers = fakeTimers();
  const logs = [];
  const spawnChild = () => { throw new Error('the fake bridge never spawns'); };
  const pairJoin = createPairJoin({
    networks: async () => rows ?? rowsOf(iface('Ethernet', '192.168.1.9', '255.255.255.0')),
    derive: derive || derived.derive,
    createBridge: bridges.createBridge,
    connect: connect || sockets.connect,
    spawnChild,
    randomBytes: (size) => Buffer.alloc(size, 0x5a),
    timers,
    log: (level, event, fields) => logs.push({ level, event, fields }),
  });
  return { pairJoin, bridges: bridges.rec, sockets: sockets.rec, derived, timers, logs, spawnChild };
}

// Seeds, launch secret and the stopped bridge, in every path that built a bridge.
function assertCleanedUp(env, { bridgeBuilt = true } = {}) {
  assert.equal(env.bridges.created.length, bridgeBuilt ? 1 : 0);
  assert.equal(env.bridges.stops, bridgeBuilt ? 1 : 0, 'the bridge was stopped exactly once');
  for (const call of env.derived.calls) {
    assert.ok(isZero(call.keys.hostSeed), 'the host seed was zeroed');
    assert.ok(isZero(call.keys.joinerSeed), 'the joiner seed was zeroed');
  }
  for (const entry of env.bridges.created) {
    assert.ok(isZero(entry.secretKey), 'the key handed to the bridge was zeroed');
    assert.ok(isZero(entry.launchSecret), 'the launch secret was zeroed');
  }
  for (const socket of env.sockets.sockets) assert.equal(socket.destroyed, true, 'the loopback socket was closed');
  assert.equal(env.timers.size, 0, 'no timer outlives the call');
}

// The service's own failure shape: a malformed code is CMP-TEAM-0003, every other pairing reason CMP-TEAM-0001.
// Awaits a fetch that may be waiting out the 2 s refusal window: fires that timer if the call is still waiting.
async function settleWith(env, pending) {
  let done = false;
  pending.then(() => { done = true; }, () => { done = true; });
  await until(() => done || env.timers.has(2000));
  if (!done) env.timers.fire(2000);
  return pending;
}

const failure = (reason) => ({ ok: false, error: { reason,
  code: reason === 'team_pair_code_invalid' ? TEAM_ERROR_CODES.INVITE_MALFORMED : TEAM_ERROR_CODES.CONNECTION_FAILED } });

// ------------------------------------------------------------------ fetchInvite

test('a fetched invite: one dial to the candidate on the pairing port, preamble then "pair 1", all cleaned up', async () => {
  const env = build();
  const answer = await env.pairJoin.fetchInvite(codeFor('192.168.1.37'));
  assert.deepEqual(answer, { ok: true, invite: GOOD_INVITE });
  assert.equal(env.derived.calls.length, 1);
  assert.equal(env.derived.calls[0].address, '192.168.1.37');
  const [created] = env.bridges.created;
  assert.equal(created.alpn, PAIR_ALPN);
  assert.deepEqual(created.addresses, [`192.168.1.37:${PAIR_PORT}`]);
  assert.equal(created.relay, undefined, 'no relay');
  assert.equal(created.spawnChild, env.spawnChild);
  assert.equal(created.secretHex, '02'.repeat(32), 'the key is the joiner seed');
  assert.deepEqual(created.hostPublicKey, decodeBase64url(HOST_KEY, 32), 'the host key is the host-side public key');
  assert.equal(env.sockets.sockets.length, 1);
  assert.equal(env.sockets.sockets[0].port, 4242, 'the bridge\'s own loopback port');
  const [written] = env.sockets.captured;
  assert.equal(hex(written.subarray(0, 40)), hex(encodeMemberPreamble(Buffer.alloc(32, 0x5a))), 'the member preamble first');
  assert.equal(written.subarray(40).toString('latin1'), 'pair 1\n');
  assert.equal(written.length, 47);
  assertCleanedUp(env);
});

test('the candidate is the first interface the code fits, for /24, /22 and /16 networks and for two interfaces', async () => {
  const cases = [
    ['a /24', [iface('Ethernet', '192.168.1.9', '255.255.255.0')], '192.168.1.37', '192.168.1.37'],
    ['a /22', [iface('Ethernet', '10.0.2.9', '255.255.252.0')], '10.0.3.77', '10.0.3.77'],
    ['a /16', [iface('Ethernet', '172.16.8.9', '255.255.0.0')], '172.16.9.200', '172.16.9.200'],
    // The default-route interface does not fit the place; only the second does.
    ['two interfaces, the second fits', [iface('Wi-Fi', '192.168.1.9', '255.255.255.0'),
      iface('Ethernet', '10.0.2.9', '255.255.252.0')], '10.0.3.77', '10.0.3.77'],
    // Both fit place 5: the first is used and the second is never dialled.
    ['two interfaces, both fit', [iface('Wi-Fi', '192.168.1.9', '255.255.255.0'),
      iface('Ethernet', '10.0.0.9', '255.255.252.0')], '192.168.1.5', '192.168.1.5'],
  ];
  for (const [name, ifaces, hostIp, dialled] of cases) {
    const env = build({ rows: rowsOf(...ifaces) });
    const answer = await env.pairJoin.fetchInvite(codeFor(hostIp));
    assert.equal(answer.ok, true, name);
    assert.deepEqual(env.bridges.created.map((entry) => entry.addresses), [[`${dialled}:${PAIR_PORT}`]], name);
    assert.equal(env.derived.calls[0].address, dialled, name);
    assertCleanedUp(env);
  }
});

test('no interface fits the code: team_pair_no_network, nothing derived, dialled or spawned', async () => {
  for (const rows of [rowsOf(iface('Ethernet', '192.168.1.9', '255.255.255.0')), []]) {
    const env = build({ rows });
    assert.deepEqual(await env.pairJoin.fetchInvite(codeFor('10.0.3.77')), failure('team_pair_no_network'));
    assert.equal(env.derived.calls.length, 0);
    assertCleanedUp(env, { bridgeBuilt: false });
  }
});

test('a wrong check digit is refused before any network read or dial', async () => {
  let asked = 0;
  const env = build();
  const pairJoin = createPairJoin({ networks: async () => { asked += 1; return []; }, derive: env.derived.derive,
    createBridge: env.bridges.createBridge, connect: () => assert.fail('no socket') });
  const code = codeFor('192.168.1.37');
  const wrong = `${code.slice(0, 14)}${(Number(code[14]) + 1) % 10}`;
  for (const typed of [wrong, '123', '', 'abcdefghijklmno', undefined]) {
    assert.deepEqual(await pairJoin.fetchInvite(typed), failure('team_pair_code_invalid'));
    assert.deepEqual(await pairJoin.preview(typed), failure('team_pair_code_invalid'));
  }
  assert.equal(asked, 0);
  assert.equal(env.derived.calls.length, 0);
  assert.equal(env.bridges.created.length, 0);
});

test('a host that never comes online: team_pair_not_found after 10 s, bridge stopped', async () => {
  const env = build({ mode: 'never' });
  let settled = false;
  const pending = env.pairJoin.fetchInvite(codeFor('192.168.1.37')).then((answer) => { settled = true; return answer; });
  await until(() => env.timers.has(10_000));
  assert.equal(settled, false);
  env.timers.fire(10_000);
  assert.deepEqual(await pending, failure('team_pair_not_found'));
  assert.equal(env.sockets.sockets.length, 0);
  assertCleanedUp(env);
});

test('the bridge\'s offline reason decides: host_refused is a used code, any other is not found', async () => {
  const cases = [['host_refused', 'team_pair_used'], ['host_unreachable', 'team_pair_not_found'],
    ['host_cooldown', 'team_pair_not_found'], ['team_bridge_unavailable', 'team_pair_not_found'], ['closed', 'team_pair_not_found']];
  for (const [reason, expected] of cases) {
    const env = build({ mode: { state: 'offline', reason } });
    assert.deepEqual(await env.pairJoin.fetchInvite(codeFor('192.168.1.37')), failure(expected), reason);
    assert.equal(env.sockets.sockets.length, 0);
    assertCleanedUp(env);
  }
});

test('a host that closes the stream after the dial and refuses the key is a used code', async () => {
  const bridges = fakeBridges({ state: 'online' });
  // The bridge says online at start; the host's refusal reaches it just before the stream ends.
  const sockets = fakeConnect((socket) => {
    bridges.rec.bridge.state = () => ({ state: 'offline', reason: 'host_refused' });
    socket.emit('end');
  });
  const pairJoin = createPairJoin({
    networks: async () => rowsOf(iface('Ethernet', '192.168.1.9', '255.255.255.0')),
    derive: fakeDerive().derive, createBridge: bridges.createBridge, connect: sockets.connect, timers: fakeTimers(),
  });
  assert.deepEqual(await pairJoin.fetchInvite(codeFor('192.168.1.37')), failure('team_pair_used'));
  assert.equal(bridges.rec.stops, 1);
  assert.equal(sockets.rec.sockets[0].destroyed, true);
});

// Late joiner against the real binary: start() says online, then the host's admit refuses the key and the bridge
// goes offline `host_refused`, possibly before the loopback connect, or while the stream is closing.
test('online, then the connect fails, then host_refused within 2 s: team_pair_used', async () => {
  for (const how of ['throws', 'error event']) {
    const refusedError = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const connect = how === 'throws' ? () => { throw refusedError; } : () => {
      const socket = new EventEmitter();
      socket.write = () => true;
      socket.destroy = () => { socket.destroyed = true; };
      setImmediate(() => socket.emit('error', refusedError));
      return socket;
    };
    const env = build({ connect });
    const pending = env.pairJoin.fetchInvite(codeFor('192.168.1.37'));
    await until(() => env.timers.has(2000));
    env.bridges.bridge.setOffline('host_refused');
    assert.deepEqual(await pending, failure('team_pair_used'), how);
    assertCleanedUp(env);
  }
});

test('online, then the stream closes with no line, then host_refused within 2 s: team_pair_used', async () => {
  const env = build({ script: (socket) => socket.emit('close') });
  const pending = env.pairJoin.fetchInvite(codeFor('192.168.1.37'));
  await until(() => env.timers.has(2000));
  env.bridges.bridge.setOffline('host_refused');
  assert.deepEqual(await pending, failure('team_pair_used'));
  assertCleanedUp(env);
});

test('online, the connect refused, host_refused heard: team_pair_used; any other offline reason is a failed link', async () => {
  const refusedAlready = build({ connect: () => { throw new Error('connect ECONNREFUSED'); } });
  const pending = refusedAlready.pairJoin.fetchInvite(codeFor('192.168.1.37'));
  await until(() => refusedAlready.timers.has(2000));
  refusedAlready.bridges.bridge.setOffline('host_refused');
  assert.deepEqual(await pending, failure('team_pair_used'));
  const other = build({ script: (socket) => socket.emit('end') });
  const waiting = other.pairJoin.fetchInvite(codeFor('192.168.1.37'));
  await until(() => other.timers.has(2000));
  other.bridges.bridge.setOffline('host_unreachable');
  assert.deepEqual(await waiting, failure('team_pair_failed'));
  assertCleanedUp(other);
});

const BAD_ANSWERS = [
  ['an over-long line with no newline', answers(Buffer.alloc(600, 0x61), Buffer.alloc(600, 0x61))],
  ['a newline past the 1,024th byte', answers(Buffer.concat([Buffer.alloc(1100, 0x61), Buffer.from('\n')]))],
  ['malformed JSON', answers(Buffer.from('{"v":1,"invite":\n'))],
  ['not an object', answers(Buffer.from('[1,"x"]\n'))],
  ['an extra key', answers(lineOf({ v: 1, invite: GOOD_INVITE, extra: true }))],
  ['a missing invite', answers(lineOf({ v: 1 }))],
  ['an invite that is not text', answers(lineOf({ v: 1, invite: 7 }))],
  ['a wrong line version', answers(lineOf({ v: 2, invite: GOOD_INVITE }))],
  ['an invite that does not parse', answers(lineOf({ v: 1, invite: 'jteam1_nonsense' }))],
  ['a version 2 invite', answers(lineOf({ v: 1, invite: inviteWith({ version: 2 }) }))],
  ['an invite with no hint', answers(lineOf({ v: 1, invite: inviteWith({ hints: [] }) }))],
  ['a public address hint', answers(lineOf({ v: 1, invite: inviteWith({ hints: ['8.8.8.8:4242'] }) }))],
  ['a private and a public hint', answers(lineOf({ v: 1, invite: inviteWith({ hints: ['192.168.1.37:4242', '8.8.8.8:4242'] }) }))],
  ['a stream that ends with no line', (socket) => socket.emit('end')],
  ['a socket error', (socket) => socket.emit('error', new Error('reset'))],
];

test('anything but exactly { v: 1, invite } with a version 1 invite and private hints is team_pair_failed', async () => {
  for (const [name, script] of BAD_ANSWERS) {
    const env = build({ script });
    assert.deepEqual(await settleWith(env, env.pairJoin.fetchInvite(codeFor('192.168.1.37'))), failure('team_pair_failed'), name);
    assertCleanedUp(env);
  }
});

test('a host that stays silent for 5 s after the request is team_pair_failed', async () => {
  const env = build({ script: () => {} });
  const pending = env.pairJoin.fetchInvite(codeFor('192.168.1.37'));
  await until(() => env.timers.has(5000));
  env.timers.fire(5000);
  assert.deepEqual(await settleWith(env, pending), failure('team_pair_failed'));
  assertCleanedUp(env);
});

test('the line may arrive in pieces; bytes after the newline are ignored', async () => {
  const whole = lineOf({ v: 1, invite: GOOD_INVITE });
  const env = build({ script: answers(whole.subarray(0, 7), whole.subarray(7, 30), Buffer.concat([whole.subarray(30), Buffer.from('trailing')])) });
  assert.deepEqual(await env.pairJoin.fetchInvite(codeFor('192.168.1.37')), { ok: true, invite: GOOD_INVITE });
  assertCleanedUp(env);
});

test('a derivation or bridge that throws is team_pair_failed with nothing left behind', async () => {
  const thrown = build({ derive: async () => { throw new Error('scrypt'); } });
  assert.deepEqual(await thrown.pairJoin.fetchInvite(codeFor('192.168.1.37')), failure('team_pair_failed'));
  assert.deepEqual(await thrown.pairJoin.preview(codeFor('192.168.1.37')), failure('team_pair_failed'));
  assertCleanedUp(thrown, { bridgeBuilt: false });

  const keys = [];
  const bridgeThrows = createPairJoin({
    networks: async () => rowsOf(iface('Ethernet', '192.168.1.9', '255.255.255.0')),
    derive: async () => { const k = { hostSeed: Buffer.alloc(32, 1), joinerSeed: Buffer.alloc(32, 2), hostPublicKey: HOST_KEY,
      joinerPublicKey: HOST_KEY }; keys.push(k); return k; },
    createBridge: () => { throw new TypeError('bad bridge options'); }, timers: fakeTimers(),
  });
  assert.deepEqual(await bridgeThrows.fetchInvite(codeFor('192.168.1.37')), failure('team_pair_failed'));
  assert.ok(isZero(keys[0].joinerSeed) && isZero(keys[0].hostSeed));
});

// ------------------------------------------------------------------ abort

test('abort: a bridge still coming online is stopped and the fetch answers team_pair_failed', async () => {
  const env = build({ mode: 'never' });
  const pending = env.pairJoin.fetchInvite(codeFor('192.168.1.37'));
  await until(() => env.bridges.created.length === 1 && env.timers.has(10_000));
  env.pairJoin.abort();
  assert.deepEqual(await pending, failure('team_pair_failed'));
  assert.equal(env.sockets.sockets.length, 0);
  assertCleanedUp(env);
});

test('abort: during the key derivation no bridge is ever made; during the refusal wait the fetch ends at once', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = fakeDerive();
  const early = build({ derive: async (...args) => { await gate; return slow.derive(...args); } });
  const deriving = early.pairJoin.fetchInvite(codeFor('192.168.1.37'));
  await new Promise((resolve) => setImmediate(resolve));
  early.pairJoin.abort();
  release();
  assert.deepEqual(await deriving, failure('team_pair_failed'));
  assertCleanedUp(early, { bridgeBuilt: false });
  for (const call of slow.calls) assert.ok(isZero(call.keys.joinerSeed));

  const waiting = build({ script: (socket) => socket.emit('end') });
  const pending = waiting.pairJoin.fetchInvite(codeFor('192.168.1.37'));
  await until(() => waiting.timers.has(2000));
  waiting.pairJoin.abort();
  assert.deepEqual(await pending, failure('team_pair_failed'));
  assertCleanedUp(waiting);
});

test('abort: an invite that arrived too late is discarded, and a later fetch is not affected', async () => {
  const env = build({ script: (socket) => { env.pairJoin.abort(); answers(lineOf({ v: 1, invite: GOOD_INVITE }))(socket); } });
  assert.deepEqual(await env.pairJoin.fetchInvite(codeFor('192.168.1.37')), failure('team_pair_failed'));
  const next = build();
  next.pairJoin.abort(); // nothing in flight
  assert.deepEqual(await next.pairJoin.fetchInvite(codeFor('192.168.1.37')), { ok: true, invite: GOOD_INVITE });
});

// ------------------------------------------------------------------ preview

test('a preview answers the pattern and the address the code will dial, with no dial', async () => {
  const env = build();
  const answer = await env.pairJoin.preview(codeFor('192.168.1.37'));
  assert.deepEqual(answer, { ok: true, pattern: patternOf(HOST_KEY), network: '192.168.1.37' });
  assert.equal(env.bridges.created.length, 0);
  assert.equal(env.sockets.sockets.length, 0);
  assertCleanedUp(env, { bridgeBuilt: false });
  const noNetwork = build({ rows: [] });
  assert.deepEqual(await noNetwork.pairJoin.preview(codeFor('192.168.1.37')), failure('team_pair_no_network'));
  // The same code asked twice at once shares one derivation (one 256 MiB scrypt); a later ask derives again.
  const twice = build();
  const [a, b] = await Promise.all([twice.pairJoin.preview(codeFor('192.168.1.37')), twice.pairJoin.preview(codeFor('192.168.1.37'))]);
  assert.deepEqual(a, b);
  assert.equal(twice.derived.calls.length, 1);
  await twice.pairJoin.preview(codeFor('192.168.1.37'));
  assert.equal(twice.derived.calls.length, 2);
  // Different codes: one derivation at a time; a waiting one a newer code replaces answers busy.
  const gates = [];
  const slow = build({ derive: (payload) => new Promise((resolve) => { gates.push(() => resolve(fakeDerive().derive(payload, '192.168.1.37'))); }) });
  const code = (r) => makeCode('192.168.1.37', { randomInt: () => r });
  const first = slow.pairJoin.preview(code(11));
  const second = slow.pairJoin.preview(code(22));
  const third = slow.pairJoin.preview(code(33));
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(gates.length, 1, 'only the first derivation runs');
  assert.deepEqual(await second, failure('team_pair_busy'));
  gates[0]();
  assert.equal((await first).ok, true);
  for (let i = 0; i < 5 && gates.length < 2; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(gates.length, 2, 'the newest code runs next');
  gates[1]();
  assert.equal((await third).ok, true);
});

test('real key derivation end to end: the fixed vectors, and the preview shows the pattern the host computes', async () => {
  const bridges = fakeBridges({ state: 'online' });
  const sockets = fakeConnect(answers(lineOf({ v: 1, invite: GOOD_INVITE })));
  const pairJoin = createPairJoin({
    networks: async () => rowsOf(iface('Ethernet', '192.168.1.9', '255.255.255.0')),
    createBridge: bridges.createBridge, connect: sockets.connect, timers: fakeTimers(),
  });
  const code = '126 419 751 949 174'; // host 192.168.1.37, from tests/server/team-pair-code.test.js
  assert.deepEqual(await pairJoin.fetchInvite(code), { ok: true, invite: GOOD_INVITE });
  const [created] = bridges.rec.created;
  assert.equal(created.secretHex, 'ad4e8035250a59257141f5b637310bc6d97975324f3a8f0249f6ceaa9bcf4d0a', 'the joiner seed');
  assert.equal(created.hostPublicKey.toString('base64url'), 'ae7SXtHlIlPNdYk8MOAIrZctkO-Zsf4yykKAU82df1Y');
  assert.deepEqual(created.addresses, ['192.168.1.37:41701']);
  assert.ok(isZero(created.secretKey) && isZero(created.launchSecret));
  const host = await deriveKeys('12641975194917', '192.168.1.37');
  const preview = await pairJoin.preview(code);
  assert.deepEqual(preview, { ok: true, pattern: patternOf(host.hostPublicKey), network: '192.168.1.37' });
  assert.deepEqual(preview.pattern, [2, 0, 6, 7, 8, 1, 12, 15, 3, 14, 2, 2, 13, 14, 10, 12]);
});

test('nothing logged holds the code, a key, an address or the invite; log fields are a reason only', async () => {
  const code = codeFor('192.168.1.37');
  const runs = [build(), build({ mode: { state: 'offline', reason: 'host_refused' } }),
    build({ script: answers(Buffer.from('nope\n')) }), build({ rows: [] })];
  for (const env of runs) {
    await env.pairJoin.preview(code);
    await env.pairJoin.fetchInvite(code);
    await env.pairJoin.fetchInvite('123');
  }
  const logged = runs.flatMap((env) => env.logs);
  assert.ok(logged.length > 0);
  for (const entry of logged) {
    assert.match(entry.event, /^team\.pair_join\./u);
    assert.deepEqual(Object.keys(entry.fields ?? {}).filter((key) => key !== 'reason'), []);
  }
  const text = JSON.stringify(logged);
  for (const secret of [code, code.slice(0, 14), GOOD_INVITE, HOST_KEY, '192.168.1.37', '192.168.1.9', hex(Buffer.alloc(32, 2))]) {
    assert.equal(text.includes(secret), false, `a log holds ${secret.slice(0, 6)}...`);
  }
});

// ------------------------------------------------------------------ team-service

const codeOf = codeFor('192.168.1.37');

test('team-service: a join by code runs the fetched invite through today\'s join and answers as it does', async (t) => {
  const host = await createTeamClientHost(t);
  const owner = await host.ownerDirect();
  const { invite } = await host.invite({ actor: owner.member_id });
  const fetched = [];
  const service = host.createService({ pairJoin: { abort() {}, fetchInvite: async (code) => { fetched.push(code); return { ok: true, invite }; } } });
  const answer = await service.handle('join', { code: codeOf, display_name: 'Mika Member', label: 'Laptop' });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(fetched, [codeOf]);
  assert.equal(answer.team.member_state, 'pending');
  assert.equal(host.env.redeemCalls.length, 1);
  assert.equal(JSON.stringify(host.logs).includes(invite), false, 'the invite is never logged');
  assert.equal(JSON.stringify(host.logs).includes(codeOf), false, 'the code is never logged');
});

test('team-service: a failed fetch answers its reason and runs no join', async (t) => {
  const host = await createTeamClientHost(t);
  await host.ownerDirect();
  const spawnsBefore = host.memberSpawner.spawns.length;
  for (const reason of ['team_pair_not_found', 'team_pair_used', 'team_pair_failed', 'team_pair_no_network', 'team_pair_code_invalid']) {
    const service = host.createService({ pairJoin: { abort() {}, fetchInvite: async () => failure(reason) } });
    const answer = await service.handle('join', { code: codeOf, display_name: 'Mika Member', label: 'Laptop' });
    assert.equal(answer.ok, false);
    assert.equal(answer.error.reason, reason);
    assert.equal(answer.error.code, reason === 'team_pair_code_invalid' ? TEAM_ERROR_CODES.INVITE_MALFORMED : TEAM_ERROR_CODES.CONNECTION_FAILED);
    assert.deepEqual(Object.keys(answer.error).sort(), ['code', 'reason']);
    assert.equal((await service.handle('status', {})).teams.length, 0);
  }
  assert.equal(host.env.redeemCalls.length, 0, 'no redeem was sent');
  assert.equal(host.memberSpawner.spawns.length, spawnsBefore, 'no member bridge was started');
  assert.equal(host.secureStore.sets.length, 0, 'no device key was made');
});

test('team-service: a join by invite never touches the pairing fetch, and a thrown fetch is a failed pairing', async (t) => {
  const host = await createTeamClientHost(t);
  const owner = await host.ownerDirect();
  const { invite } = await host.invite({ actor: owner.member_id });
  const service = host.createService({ pairJoin: { abort() {}, fetchInvite: async () => assert.fail('not asked') } });
  const answer = await service.handle('join', { invite, display_name: 'Mika Member', label: 'Laptop' });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const throwing = host.createService({ pairJoin: { abort() {}, fetchInvite: async () => { throw new Error(codeOf); } } });
  const failed = await throwing.handle('join', { code: codeOf, display_name: 'Nora Newcomer', label: 'PC' });
  assert.equal(failed.ok, false);
  assert.equal(JSON.stringify(failed).includes(codeOf), false);
});

test('team-service: pairPreview is routed to the preview, and the real preview refuses a bad code', async (t) => {
  const host = await createTeamClientHost(t);
  const previews = [];
  const routed = host.createService({ pairJoin: { abort() {}, preview: async (code) => { previews.push(code); return { ok: true, pattern: [1], network: '10.0.0.2' }; } } });
  assert.deepEqual(await routed.handle('pairPreview', { code: codeOf }), { ok: true, pattern: [1], network: '10.0.0.2' });
  assert.deepEqual(previews, [codeOf]);
  const refused = await routed.handle('pairPreview', { code: '1'.repeat(41) });
  assert.equal(refused.ok, false);
  assert.equal(previews.length, 1, 'a payload past validation never reaches the preview');

  const real = host.createService();
  const wrong = await real.handle('pairPreview', { code: `${codeOf.slice(0, 14)}${(Number(codeOf[14]) + 1) % 10}` });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.error.reason, 'team_pair_code_invalid');
  assert.equal(wrong.error.code, TEAM_ERROR_CODES.INVITE_MALFORMED);
});

test('team-service: stopping the service aborts a pairing fetch in flight, and the join answers its failure', async (t) => {
  const host = await createTeamClientHost(t);
  let aborts = 0;
  let release;
  const pairJoin = {
    abort() { aborts += 1; release?.(failure('team_pair_failed')); },
    fetchInvite: () => new Promise((resolve) => { release = resolve; }),
  };
  const service = host.createService({ pairJoin });
  const joining = service.handle('join', { code: codeOf, display_name: 'Mika Member', label: 'Laptop' });
  await until(() => release !== undefined);
  await service.stopAll();
  assert.equal(aborts, 1);
  const answer = await joining;
  assert.equal(answer.ok, false);
  assert.equal(host.env.redeemCalls.length, 0, 'no redeem was sent');
});
