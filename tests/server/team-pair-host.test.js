'use strict';

// new-test-file: the host side of a pairing code is a new surface (row 218, TEAM_PAIRING_SPEC.md "Host side").

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { INVITE_TTL_MS, PAIR_LIMITS, REDEEM_GRACE_MS, WINDOW_MS, createPairHost, pairHints } = require('../../server/team/pairing/pair-host');
const { PAIR_ALPN, PAIR_PORT } = require('../../server/team/pairing/pair-code');

const OWNER = 'member_owner0000000000000000';
const HOST_IP = '192.168.1.37';
const JOINER_KEY = Buffer.alloc(32, 0x22);
const OTHER_KEY = Buffer.alloc(32, 0x33);
const CODE = '126419751949174';

// Fake timers: run by hand.
function fakeTimers() {
  let now = 1_000_000;
  let nextId = 1;
  const pending = new Map();
  const add = (fn, ms, every) => { const id = nextId++; pending.set(id, { fn, at: now + ms, every }); return { id, unref() {} }; };
  const clear = (handle) => { if (handle) pending.delete(handle.id); };
  return {
    clock: () => now,
    timers: { setTimeout: (fn, ms) => add(fn, ms, 0), clearTimeout: clear, setInterval: (fn, ms) => add(fn, ms, ms), clearInterval: clear },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, t] = due;
        now = t.at;
        if (t.every) t.at += t.every; else pending.delete(id);
        t.fn();
      }
      now = end;
    },
  };
}

function setup(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-pair-host-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ft = fakeTimers();
  const live = new Set();
  const calls = { created: [], revoked: [], revealed: 0, audit: [], sent: [], logs: [], bridges: [], listeners: [] };
  const invites = {
    async create(input) {
      calls.created.push(input);
      if (overrides.inviteRefusal) return { ok: false, error: { reason: overrides.inviteRefusal } };
      live.add('invite_pair1');
      return { ok: true, invite_id: 'invite_pair1', expires_at: ft.clock() + input.ttlMs };
    },
    reveal(id) {
      calls.revealed += 1;
      if (calls.revealed > 1 || !live.has(id)) return { ok: false, error: { reason: 'invite_not_valid' } };
      return { ok: true, invite: 'jteam1_EXAMPLE' };
    },
    async revoke({ actorMemberId, inviteId }) { calls.revoked.push([actorMemberId, inviteId]); live.delete(inviteId); return { ok: true }; },
  };
  let seeds = null;
  const derive = async (payload, ip) => {
    assert.equal(ip, HOST_IP);
    seeds = { hostSeed: Buffer.alloc(32, 1), joinerSeed: Buffer.alloc(32, 2) };
    return { ...seeds, hostPublicKey: Buffer.alloc(32, 0x11).toString('base64url'), joinerPublicKey: JOINER_KEY.toString('base64url') };
  };
  const createBridge = (options) => {
    const bridge = { options, secretSeen: Buffer.from(options.secretKey), stopped: 0,
      start: async () => { await overrides.startGate; if (overrides.bindFails) throw new Error('bind_failed'); },
      stop: async () => { bridge.stopped += 1; } };
    calls.bridges.push(bridge);
    return bridge;
  };
  const createListener = async (options) => {
    const listener = { options, port: 50123, closed: 0, close: async () => { listener.closed += 1; } };
    calls.listeners.push(listener);
    return listener;
  };
  const host = createPairHost({
    enabled: overrides.enabled ?? true, invites, ownerMemberId: () => OWNER,
    mainAddresses: overrides.mainAddresses || (() => ['172.22.80.1:59230', `${HOST_IP}:59230`, '[fe80::1]:59230', '8.8.8.8:59230']),
    isInviteLive: (id) => live.has(id), ...(overrides.inviteUsed ? { inviteUsed: overrides.inviteUsed } : {}), audit: (entry) => { calls.audit.push(entry); return entry.kind !== overrides.failAudit; },
    send: (m) => calls.sent.push(m), markerDir: dir,
    networks: async () => (overrides.noNetwork ? [] : [{ name: 'eth', address: HOST_IP }]),
    derive, createBridge, createListener, randomInt: () => 12_345_678_901,
    randomBytes: (n) => Buffer.alloc(n, 0xab), clock: ft.clock, timers: ft.timers,
    logger: (level, event, fields) => calls.logs.push([level, event, fields]),
  });
  return { host, calls, ft, live, dir, seeds: () => seeds, marker: path.join(dir, 'team-pairing-invite.json') };
}

function socketWith(key) {
  const socket = new EventEmitter();
  socket.teamKey = key.toString('base64url');
  socket.written = null;
  socket.destroyed = false;
  socket.destroy = () => { socket.destroyed = true; };
  socket.end = (text) => { socket.written = text; };
  return socket;
}

const stateOf = (calls) => calls.sent.filter((m) => m.type === 'pair_state').map((m) => m.state);

test('open makes a version 1 invite with private hints and a twelve-minute life, and a bound pairing bridge', async (t) => {
  const { host, calls, seeds, marker } = setup(t);
  const opened = await host.open({ role: 'member' });
  assert.equal(opened.ok, true);
  assert.match(opened.pair_id, /^pair_[0-9a-f]{16}$/u);
  assert.deepEqual(Object.keys(opened).sort(), ['expires_at', 'ok', 'pair_id']);
  assert.deepEqual(calls.created, [{ kind: 'new_member', actorMemberId: OWNER, role: 'member', ttlMs: INVITE_TTL_MS,
    hints: [`${HOST_IP}:59230`, '172.22.80.1:59230'], internet: null }]);
  const [bridge] = calls.bridges;
  assert.equal(bridge.options.alpn, PAIR_ALPN);
  assert.equal(bridge.options.directPort, PAIR_PORT);
  assert.equal(bridge.options.bindIp, HOST_IP);
  assert.equal(bridge.options.relay, null);
  assert.equal(bridge.options.internet, null);
  assert.deepEqual(bridge.options.limits, PAIR_LIMITS);
  assert.ok(PAIR_LIMITS.maxHandshakesPerSource < PAIR_LIMITS.maxHandshakes);
  assert.equal(bridge.options.loopbackPort, 50123);
  assert.ok(seeds().hostSeed.every((b) => b === 0) && seeds().joinerSeed.every((b) => b === 0), 'seeds zeroed after the start line');
  assert.ok(bridge.secretSeen.every((b) => b === 1), 'the bridge got the host-side seed');
  assert.deepEqual(stateOf(calls), ['open']);
  assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), { invite_id: 'invite_pair1' });
  assert.deepEqual(calls.audit.map((a) => a.kind), ['pair_opened']);
  assert.deepEqual(host.reveal({ pair_id: opened.pair_id }), { ok: true, code: CODE, pattern: host.reveal({ pair_id: opened.pair_id }).pattern });
});

test('refused before anything starts: off, a bad role, no network, the invite limit', async (t) => {
  assert.deepEqual(await setup(t, { enabled: false }).host.open({ role: 'member' }), { ok: false, reason: 'team_pair_unavailable' });
  assert.deepEqual(await setup(t).host.open({ role: 'owner' }), { ok: false, reason: 'team_role_invalid' });
  const noNet = setup(t, { noNetwork: true });
  assert.deepEqual(await noNet.host.open({ role: 'member' }), { ok: false, reason: 'team_pair_no_network' });
  assert.equal(noNet.calls.created.length, 0);
  const full = setup(t, { inviteRefusal: 'team_invite_limit' });
  assert.deepEqual(await full.host.open({ role: 'member' }), { ok: false, reason: 'team_invite_limit' });
  assert.equal(full.calls.bridges.length, 0);
});

test('a port that cannot be bound ends the pairing and revokes its invite', async (t) => {
  const { host, calls, live, marker } = setup(t, { bindFails: true });
  assert.deepEqual(await host.open({ role: 'member' }), { ok: false, reason: 'team_pair_port_busy' });
  assert.deepEqual(calls.revoked, [[OWNER, 'invite_pair1']]);
  assert.equal(live.size, 0);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(calls.listeners[0].closed, 1);
});

test('admit: the joiner key is a device once; every other key is refused, counted and does not end it', async (t) => {
  const { host, calls, ft } = setup(t);
  const opened = await host.open({ role: 'member' });
  const admit = calls.bridges[0].options.admit;
  const told = () => calls.sent.filter((m) => m.type === 'pair_state').map((m) => m.refused);
  assert.equal(admit(OTHER_KEY), null);
  assert.equal(admit(OTHER_KEY), null);
  assert.equal(admit(OTHER_KEY), null);
  assert.equal(admit(JOINER_KEY), 'device');
  // The first refusal is told at once; the rest within a second come as one trailing count.
  assert.deepEqual(told(), [0, 1]);
  ft.advance(1000);
  assert.deepEqual(told(), [0, 1, 3]);
  ft.advance(5000);
  assert.deepEqual(told(), [0, 1, 3], 'nothing new, nothing sent');
  assert.equal(calls.sent.filter((m) => m.type === 'pair_state').at(-1).state, 'open');
  assert.equal(host.reveal({ pair_id: opened.pair_id }).ok, true, 'refusals never end the pairing');
});

test('one hand-over only: two streams at once, the second gets nothing; a wrong remote key gets nothing', async (t) => {
  const { host, calls } = setup(t);
  await host.open({ role: 'member' });
  const onSocket = calls.listeners[0].options.onSocket;
  const stranger = socketWith(OTHER_KEY);
  onSocket(stranger);
  assert.equal(stranger.destroyed, true);
  const first = socketWith(JOINER_KEY);
  const second = socketWith(JOINER_KEY);
  onSocket(first);
  onSocket(second);
  assert.equal(second.destroyed, true);
  first.emit('data', Buffer.from('pair 1\n'));
  assert.equal(first.written, '{"v":1,"invite":"jteam1_EXAMPLE"}\n');
  assert.equal(calls.revealed, 1);
  assert.deepEqual(stateOf(calls), ['open', 'handed_over']);
  // A late joiner with the same code is refused at admit, not counted as a stranger.
  assert.equal(calls.bridges[0].options.admit(JOINER_KEY), null);
  assert.equal(calls.sent.at(-1).refused, 0);
});

test('a request line over 16 bytes or without a newline gets nothing', async (t) => {
  const { host, calls, ft } = setup(t);
  await host.open({ role: 'member' });
  const socket = socketWith(JOINER_KEY);
  calls.listeners[0].options.onSocket(socket);
  socket.emit('data', Buffer.from('x'.repeat(17)));
  assert.equal(socket.destroyed, true);
  assert.equal(socket.written, null);
  const slow = setup(t);
  await slow.host.open({ role: 'member' });
  const quiet = socketWith(JOINER_KEY);
  slow.calls.listeners[0].options.onSocket(quiet);
  slow.ft.advance(5000);
  assert.equal(quiet.destroyed, true);
  assert.equal(ft.clock() > 0, true);
});

test('ending: redeemed after the hand-over is used, audited with the invite id, the marker cleared', async (t) => {
  const { host, calls, ft, live, marker } = setup(t);
  await host.open({ role: 'member' });
  const socket = socketWith(JOINER_KEY);
  calls.listeners[0].options.onSocket(socket);
  socket.emit('data', Buffer.from('pair 1\n'));
  live.delete('invite_pair1'); // redeemed
  ft.advance(2000);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(stateOf(calls), ['open', 'handed_over', 'used']);
  assert.equal(calls.revoked.length, 0);
  assert.deepEqual(calls.audit.map((a) => a.kind), ['pair_opened', 'pair_handed_over', 'pair_used']);
  assert.match(calls.audit[1].detail, /^pair_id=pair_[0-9a-f]{16},invite_id=invite_pair1$/u);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(calls.bridges[0].stopped, 1);
});

test('ending: an invite that stops being live without a redeem is cancelled, not used; unreadable waits', async (t) => {
  let used = null;
  const { host, calls, ft, live } = setup(t, { inviteUsed: () => used });
  await host.open({ role: 'member' });
  const socket = socketWith(JOINER_KEY);
  calls.listeners[0].options.onSocket(socket);
  socket.emit('data', Buffer.from('pair 1\n'));
  live.delete('invite_pair1'); // revoked, or the store could not be read
  ft.advance(2000);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(stateOf(calls), ['open', 'handed_over'], 'unknown: look again later');
  used = false;
  ft.advance(2000);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(stateOf(calls), ['open', 'handed_over', 'cancelled']);
  assert.deepEqual(calls.audit.map((a) => a.kind), ['pair_opened', 'pair_handed_over']);
});

test('ending: nobody redeems within two minutes of the hand-over, so it expires and the invite is revoked', async (t) => {
  const { host, calls, ft } = setup(t);
  await host.open({ role: 'member' });
  ft.advance(WINDOW_MS - 1000); // a hand-over late in the window still gets its grace
  const socket = socketWith(JOINER_KEY);
  calls.listeners[0].options.onSocket(socket);
  socket.emit('data', Buffer.from('pair 1\n'));
  ft.advance(REDEEM_GRACE_MS - 1);
  assert.deepEqual(stateOf(calls), ['open', 'handed_over']);
  ft.advance(1);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(stateOf(calls), ['open', 'handed_over', 'expired']);
  assert.deepEqual(calls.revoked, [[OWNER, 'invite_pair1']]);
});

test('ending: the window, cancel, a new open and the host stopping each revoke the unused invite', async (t) => {
  const windowed = setup(t);
  await windowed.host.open({ role: 'member' });
  windowed.ft.advance(WINDOW_MS);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(stateOf(windowed.calls), ['open', 'expired']);
  assert.equal(windowed.calls.revoked.length, 1);

  const cancelled = setup(t);
  const opened = await cancelled.host.open({ role: 'read_only' });
  assert.deepEqual(await cancelled.host.cancel({ pair_id: opened.pair_id }), { ok: true });
  assert.deepEqual(stateOf(cancelled.calls), ['open', 'cancelled']);
  assert.deepEqual(cancelled.host.reveal({ pair_id: opened.pair_id }), { ok: false, reason: 'invite_not_valid' });
  assert.equal(cancelled.calls.revoked.length, 1);

  const replaced = setup(t);
  await replaced.host.open({ role: 'member' });
  await replaced.host.open({ role: 'member' });
  assert.deepEqual(stateOf(replaced.calls), ['open', 'cancelled', 'open']);
  assert.equal(replaced.calls.revoked.length, 1);

  const stopping = setup(t);
  await stopping.host.open({ role: 'member' });
  await stopping.host.dispose();
  assert.deepEqual(stateOf(stopping.calls), ['open'], 'the host stopping sends no event');
  assert.equal(stopping.calls.revoked.length, 1);
  assert.deepEqual(await stopping.host.open({ role: 'member' }), { ok: false, reason: 'team_pair_unavailable' });
});

test('refusals are audited once per pairing with their count', async (t) => {
  const { host, calls } = setup(t);
  const opened = await host.open({ role: 'member' });
  for (let i = 0; i < 3; i += 1) calls.bridges[0].options.admit(OTHER_KEY);
  await host.cancel({ pair_id: opened.pair_id });
  assert.deepEqual(calls.audit.map((a) => [a.kind, a.detail.replace(/pair_[0-9a-f]+/u, 'P')]),
    [['pair_opened', 'pair_id=P'], ['pair_refused', 'pair_id=P,count=3']]);
});

test('the start-up revoke: a pairing invite a crash left live is revoked and the marker cleared', async (t) => {
  const { host, calls, live, marker } = setup(t);
  fs.writeFileSync(marker, JSON.stringify({ invite_id: 'invite_pair1' }));
  live.add('invite_pair1');
  await host.startup();
  assert.deepEqual(calls.revoked, [[OWNER, 'invite_pair1']]);
  assert.equal(fs.existsSync(marker), false);
});

test('nothing logged, audited or sent holds the code or a key', async (t) => {
  const { host, calls } = setup(t);
  const opened = await host.open({ role: 'member' });
  calls.bridges[0].options.admit(OTHER_KEY);
  const socket = socketWith(JOINER_KEY);
  calls.listeners[0].options.onSocket(socket);
  socket.emit('data', Buffer.from('pair 1\n'));
  await host.cancel({ pair_id: opened.pair_id });
  const text = JSON.stringify([calls.logs, calls.audit, calls.sent]);
  for (const secret of [CODE, CODE.slice(0, 14), JOINER_KEY.toString('base64url'), Buffer.alloc(32, 0x11).toString('base64url')]) {
    assert.equal(text.includes(secret), false, secret);
  }
});

test('pairHints keeps private IPv4 hints only, the code address first, at most four', () => {
  assert.deepEqual(pairHints(['8.8.8.8:1', '10.0.0.2:1', '192.168.1.37:1', '[fd00::1]:1'], '192.168.1.37'), ['192.168.1.37:1', '10.0.0.2:1']);
  assert.deepEqual(pairHints(['10.0.0.1:1', '10.0.0.2:1', '10.0.0.3:1', '10.0.0.4:1', '10.0.0.5:1'], '10.0.0.5').length, 4);
  assert.deepEqual(pairHints(null, '10.0.0.5'), []);
});

test('review fixes: a stream that drops before its request gives the claim back; the code still works', async (t) => {
  const { host, calls } = setup(t);
  await host.open({ role: 'member' });
  const onSocket = calls.listeners[0].options.onSocket;
  const dropped = socketWith(JOINER_KEY);
  onSocket(dropped);
  // JB-256: still admitted while the claim is held, so the bridge never cools the joiner's key; the claim
  // refuses the second stream instead.
  assert.equal(calls.bridges[0].options.admit(JOINER_KEY), 'device', 'admitted while the stream lives');
  const second = socketWith(JOINER_KEY);
  onSocket(second);
  assert.equal(second.destroyed, true, 'a second stream gets nothing while the claim is held');
  dropped.emit('close');
  assert.equal(calls.bridges[0].options.admit(JOINER_KEY), 'device', 'given back');
  const retry = socketWith(JOINER_KEY);
  onSocket(retry);
  retry.emit('data', Buffer.from('pair 1\n'));
  assert.equal(retry.written, '{"v":1,"invite":"jteam1_EXAMPLE"}\n');
  retry.emit('close');
  assert.equal(calls.bridges[0].options.admit(JOINER_KEY), null, 'kept after the hand-over');
  assert.equal(calls.audit.some((entry) => entry.kind === 'pair_refused'), false, 'the joiner was never counted refused');
});

test('review fixes: no private address to put in the invite refuses the open before an invite is made', async (t) => {
  const { host, calls } = setup(t, { mainAddresses: () => ['8.8.8.8:59230'] });
  const opened = await host.open({ role: 'member' });
  assert.equal(opened.ok, false);
  assert.equal(opened.error?.reason ?? opened.reason, 'team_pair_no_network');
  assert.equal(calls.created.length, 0);
  assert.equal(calls.bridges.length, 0);
});

test('review fixes: a pairing ended while its bridge starts is still torn down', async (t) => {
  let release;
  const startGate = new Promise((resolve) => { release = resolve; });
  const { host, calls } = setup(t, { startGate });
  const opening = host.open({ role: 'member' });
  for (let i = 0; i < 20 && !calls.bridges.length; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.bridges.length, 1, 'the bridge is starting');
  await host.dispose();
  release();
  const opened = await opening;
  assert.equal(opened.ok, false);
  assert.equal(calls.bridges[0].stopped, 1);
  assert.equal(calls.listeners[0].closed, 1);
});

test('a failed handover audit withholds and revokes the invite', async (t) => {
  const { host, calls } = setup(t, { failAudit: 'pair_handed_over' });
  await host.open({ role: 'member' });
  const socket = socketWith(JOINER_KEY);
  calls.listeners[0].options.onSocket(socket);
  socket.emit('data', Buffer.from('pair 1\n'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(socket.destroyed, true);
  assert.equal(calls.revoked.length, 1);
});
