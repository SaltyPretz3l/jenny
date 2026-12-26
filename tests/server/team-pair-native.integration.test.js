'use strict';

// new-test-file: the real-binary lane for row 218's pairing (TEAM_PAIRING_SPEC.md "Tests the build owes": one
// real-binary loopback test of both bridges with pairing keys). Skipped, with a reason, when the binary is not built.
// Loopback only (the host's `bind_ip` start line is rewritten to `loopback_only`); every child is killed at the end.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');
const net = require('node:net');
const test = require('node:test');

const { spawnBridgeChild } = require('../../server/team/transport/control-channel');
const { encodeMemberPreamble } = require('../../server/team/transport/preamble');
const { createMemberBridge } = require('../../services/team/transport/member-bridge');
const { PAIR_ALPN, PAIR_PORT, deriveKeys, makeCode } = require('../../server/team/pairing/pair-code');
const { createPairHost } = require('../../server/team/pairing/pair-host');
const { waitFor } = require('./helpers/fake-team-transport');
const { findTeamBridgeBinary, forceLoopbackOnly } = require('./helpers/team-bridge-binary');

function builtBinary() {
  const found = findTeamBridgeBinary();
  if (!found) return { binaryPath: null, skip: 'jenny-team-bridge is not built' };
  const probe = spawnSync(found, ['--version'], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
  return probe.status === 0 && /protocol 1/.test(probe.stdout || '') ? { binaryPath: found, skip: false }
    : { binaryPath: null, skip: 'jenny-team-bridge does not report "protocol 1"' };
}

const { binaryPath, skip } = builtBinary();
const HOST_IP = '192.168.77.5';
const RANDOM = 31_415_926_535;
const alive = (child) => child.exitCode === null && child.signalCode === null;

// The pairing port is fixed and machine-wide, and every run here uses the same code, so two checkouts testing at once
// would clash or reach each other's host. The file holds TCP 127.0.0.1:PAIR_PORT (the bridges use UDP) while it runs;
// the system frees it if this process dies.
const portLock = net.createServer((socket) => socket.destroy());
test.before(async () => {
  if (skip) return;
  for (const deadline = Date.now() + 90_000; ;) {
    portLock.listen({ port: PAIR_PORT, host: '127.0.0.1', exclusive: true });
    const error = await once(portLock, 'listening').then(() => null, (reason) => reason);
    if (!error) return;
    if (error.code !== 'EADDRINUSE' || Date.now() > deadline) throw error;
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
});
test.after(() => { if (portLock.listening) portLock.close(); });

function harness(t) {
  const children = [];
  const spawnChild = (mode) => {
    const child = forceLoopbackOnly(spawnBridgeChild(mode, { binaryPath }));
    children.push(child);
    return child;
  };
  t.after(() => Promise.all(children.filter(alive).map((child) => { const exited = once(child, 'exit'); child.kill(); return exited; })));
  return { spawnChild };
}

async function openPairing(t, h) {
  const live = new Set();
  const sent = [];
  const invites = {
    async create() { live.add('invite_native1'); return { ok: true, invite_id: 'invite_native1', expires_at: Date.now() + 1 }; },
    reveal() { return { ok: true, invite: 'jteam1_NATIVE' }; },
    async revoke({ inviteId }) { live.delete(inviteId); return { ok: true }; },
  };
  const host = createPairHost({
    enabled: true, invites, ownerMemberId: () => 'member_owner', mainAddresses: () => [`${HOST_IP}:59230`],
    isInviteLive: (id) => live.has(id), audit: () => true, send: (m) => sent.push(m),
    markerDir: require('node:os').tmpdir(), networks: async () => [{ name: 'lan', address: HOST_IP }],
    spawnChild: h.spawnChild, randomInt: () => RANDOM,
  });
  t.after(() => host.dispose());
  const opened = await host.open({ role: 'member' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  return { host, sent, live };
}

// The joiner's steps (pair-join.js), with the dial pointed at loopback.
async function joinerFetch(t, h, code) {
  const keys = await deriveKeys(code.slice(0, 14), HOST_IP);
  const launchSecret = Buffer.alloc(32, 0x5a);
  const bridge = createMemberBridge({
    spawnChild: h.spawnChild, secretKey: keys.joinerSeed, hostPublicKey: Buffer.from(keys.hostPublicKey, 'base64url'),
    addresses: [`127.0.0.1:${PAIR_PORT}`], alpn: PAIR_ALPN, launchSecret,
  });
  t.after(() => bridge.stop());
  const started = await bridge.start();
  if (started.state !== 'online') return { state: started.state, reason: started.reason, bridge };
  const client = net.connect(bridge.port(), '127.0.0.1');
  t.after(() => client.destroy());
  // A refused key can close the bridge's loopback port before this connect lands.
  const connected = await new Promise((resolve) => { client.once('connect', () => resolve(true)); client.once('error', () => resolve(false)); });
  if (!connected) return { state: 'online', line: '', bridge };
  const line = new Promise((resolve) => {
    let text = '';
    client.on('data', (chunk) => { text += chunk.toString('utf8'); if (text.includes('\n')) resolve(text); });
    client.on('close', () => resolve(text));
  });
  client.write(Buffer.concat([encodeMemberPreamble(launchSecret), Buffer.from('pair 1\n')]));
  return { state: 'online', line: await line, bridge };
}

test('a joiner holding the code gets the one invite over the real bridges; a second joiner is refused', { skip, timeout: 90_000 }, async (t) => {
  const h = harness(t);
  const { sent } = await openPairing(t, h);
  const code = makeCode(HOST_IP, { randomInt: () => RANDOM });
  const first = await joinerFetch(t, h, code);
  assert.equal(first.state, 'online');
  assert.equal(first.line, '{"v":1,"invite":"jteam1_NATIVE"}\n');
  await waitFor(() => sent.some((m) => m.state === 'handed_over'), { timeoutMs: 10_000 });
  await first.bridge.stop();
  // The member bridge reports online once the handshake is done; the host's admit then refuses the key, so the
  // late joiner gets no line and its bridge goes offline as host_refused (pair-join.js reads that as "already used").
  const late = await joinerFetch(t, h, code);
  assert.equal(late.line ?? '', '');
  await waitFor(() => late.bridge.state().state === 'offline', { timeoutMs: 15_000 });
  assert.equal(late.bridge.state().reason, 'host_refused', 'a late joiner hears the code was used');
});

test('a wrong code reaches nobody: its keys do not match the listener, so the dial fails', { skip, timeout: 90_000 }, async (t) => {
  const h = harness(t);
  const { sent } = await openPairing(t, h);
  const wrong = makeCode(HOST_IP, { randomInt: () => RANDOM + 1 });
  const attempt = await joinerFetch(t, h, wrong);
  assert.equal(attempt.state, 'offline');
  assert.notEqual(attempt.reason, 'host_refused');
  assert.equal(sent.some((m) => m.state === 'handed_over'), false);
});
