'use strict';

// new-test-file: a new surface (the desktop side of the pairing code: host-pairing.js, host-firewall.js and their wiring).
// Pairing commands from the owner's Team page to the host child over the parent channel, the pairing state in the
// pushed host state, the supervisor's checks of the child's pair messages, and the firewall facts for a desktop host.

const assert = require('node:assert/strict');
const test = require('node:test');

const { TEAM_ERROR_CODES } = require('../services/backend/error-codes');
const { createHostController } = require('../services/team/host/host-controller');
const { detectFirewall, firewallView } = require('../services/team/host/host-firewall');
const { createHostPairing } = require('../services/team/host/host-pairing');
const { createHostSupervisor } = require('../services/team/host/host-supervisor');
const { BOUNDS, DIRECT_PORT, createFakeFork, healthyHostScript } = require('./helpers/team-host-fakes');
const { createMemorySecureStore, tempProfile } = require('./helpers/team-client-host');
const { waitUntil } = require('./server/helpers/team-http-fixture');

const PAIR_ID = 'pair_0123456789abcdef';
const OTHER_ID = 'pair_fedcba9876543210';
const CODE = '482190357716042';
const PATTERN = Object.freeze([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
const DEPLOY = Object.freeze({ name: 'Studio', display_name: 'Olive Owner', label: 'Desk' });
const tick = () => new Promise((resolve) => { setImmediate(resolve); });

const stateMessage = (extra = {}) => ({ type: 'pair_state', pair_id: PAIR_ID, state: 'open', expires_at: 1_700_000_570_000, refused: 0,
  network: '192.168.1.20', reason: null, ...extra });
const codeMessage = (extra = {}) => ({ type: 'pair_code', pair_id: PAIR_ID, code: CODE, pattern: [...PATTERN], ...extra });
const failure = (reason) => ({ ok: false, error: { code: TEAM_ERROR_CODES.HOST_UNAVAILABLE, reason } });
const failedOpen = (reason) => stateMessage({ pair_id: null, state: 'failed', expires_at: null, network: null, reason });

// A timer set the test drives by hand: `fire` runs the pending timer of that delay.
function manualTimers() {
  const pending = new Map();
  let next = 1;
  return {
    pending,
    setTimeout: (fn, ms) => { const id = next; next += 1; pending.set(id, { fn, ms }); return { id, unref() {} }; },
    clearTimeout: (handle) => { if (handle) pending.delete(handle.id); },
    fire(ms) {
      const hit = [...pending.entries()].find(([, timer]) => timer.ms === ms);
      assert.ok(hit, `a ${ms} ms timer is pending`);
      pending.delete(hit[0]);
      hit[1].fn();
    },
  };
}

function unitPairing({ sendOk = true } = {}) {
  const sent = [];
  const logs = [];
  const timers = manualTimers();
  const pairing = createHostPairing({ send: (message) => { sent.push(message); return sendOk; }, timers,
    say: (level, event, fields) => logs.push({ level, event, fields }) });
  return { pairing, sent, logs, timers };
}

test('open sends pair_open, then pair_reveal on open, and answers the state with the code and pattern', async () => {
  const { pairing, sent } = unitPairing();
  const answered = pairing.open('member');
  assert.deepEqual(sent, [{ type: 'pair_open', role: 'member' }]);
  pairing.onMessage(stateMessage());
  await tick();
  assert.deepEqual(sent[1], { type: 'pair_reveal', pair_id: PAIR_ID });
  pairing.onMessage(codeMessage());
  assert.deepEqual(await answered, { ok: true, pairing: { pair_id: PAIR_ID, state: 'open', expires_at: 1_700_000_570_000, refused: 0,
    network: '192.168.1.20', code: CODE, pattern: [...PATTERN] } });
});

test('a new open ignores the refused-count update of the pairing it replaces', async () => {
  const { pairing, sent } = unitPairing();
  pairing.onMessage(stateMessage()); // pairing A is open
  const answered = pairing.open('member');
  pairing.onMessage(stateMessage({ refused: 1 })); // A's late refusal update
  await tick();
  assert.equal(sent.some((m) => m.type === 'pair_reveal'), false, 'A is not revealed');
  pairing.onMessage(stateMessage({ pair_id: OTHER_ID }));
  await tick();
  assert.deepEqual(sent.at(-1), { type: 'pair_reveal', pair_id: OTHER_ID });
  pairing.onMessage(codeMessage({ pair_id: OTHER_ID }));
  assert.equal((await answered).pairing.pair_id, OTHER_ID);
});

test('open passes the failed state\'s reason through, whichever it is', async () => {
  for (const reason of ['team_pair_unavailable', 'team_pair_no_network', 'team_pair_port_busy', 'team_transport_missing',
    'team_role_invalid', 'team_pair_cancelled', 'team_pair_failed', 'team_invite_limit_reached']) {
    const { pairing, sent } = unitPairing();
    const answered = pairing.open('read_only');
    pairing.onMessage(failedOpen(reason));
    assert.deepEqual(await answered, failure(reason), reason);
    assert.equal(sent.length, 1, 'no code is asked for after a failure');
  }
});

test('open with no answer fails with team_pair_failed after 20 s, and a code that does not come after 5 s', async () => {
  const silent = unitPairing();
  const first = silent.pairing.open('member');
  silent.timers.fire(20_000);
  assert.deepEqual(await first, failure('team_pair_failed'));
  assert.equal(silent.timers.pending.size, 0, 'no timer is left');

  const late = unitPairing();
  const second = late.pairing.open('member');
  late.pairing.onMessage(stateMessage());
  await tick();
  late.timers.fire(5_000);
  assert.deepEqual(await second, failure('team_pair_failed'));
  assert.equal(late.timers.pending.size, 0);
  const again = late.pairing.open('member');
  late.timers.fire(20_000);
  assert.deepEqual(await again, failure('team_pair_failed'), 'a new open is accepted once the last one ended');
});

test('a second open while one waits answers team_pair_busy and leaves the first alone', async () => {
  const { pairing, sent } = unitPairing();
  const first = pairing.open('member');
  assert.deepEqual(await pairing.open('read_only'), failure('team_pair_busy'));
  assert.equal(sent.length, 1, 'the busy open sent nothing');
  pairing.onMessage(stateMessage());
  await tick();
  assert.deepEqual(await pairing.open('member'), failure('team_pair_busy'), 'also while the code is awaited');
  pairing.onMessage(codeMessage());
  assert.equal((await first).ok, true);
});

test('reveal answers the code and pattern, or invite_not_valid when the code is null or does not come', async () => {
  const { pairing, sent } = unitPairing();
  const revealed = pairing.reveal(PAIR_ID);
  assert.deepEqual(sent, [{ type: 'pair_reveal', pair_id: PAIR_ID }]);
  pairing.onMessage(codeMessage({ pair_id: OTHER_ID }));
  pairing.onMessage(codeMessage());
  assert.deepEqual(await revealed, { ok: true, code: CODE, pattern: [...PATTERN] });

  const gone = pairing.reveal(PAIR_ID);
  pairing.onMessage(codeMessage({ code: null, pattern: null }));
  assert.deepEqual(await gone, failure('invite_not_valid'));

  const silent = unitPairing();
  const quiet = silent.pairing.reveal(PAIR_ID);
  silent.timers.fire(5_000);
  assert.deepEqual(await quiet, failure('invite_not_valid'));
});

test('cancel sends pair_cancel and answers ok at once, also when nothing could be sent', () => {
  const { pairing, sent } = unitPairing({ sendOk: false });
  assert.deepEqual(pairing.cancel(PAIR_ID), { ok: true });
  assert.deepEqual(sent, [{ type: 'pair_cancel', pair_id: PAIR_ID }]);
});

test('every pair_state updates the view; a failed open with no id does not replace a live pairing', () => {
  const { pairing, logs } = unitPairing();
  assert.equal(pairing.view(), null);
  pairing.onMessage(stateMessage());
  assert.deepEqual(pairing.view(), { pair_id: PAIR_ID, state: 'open', expires_at: 1_700_000_570_000, refused: 0, network: '192.168.1.20' });
  pairing.onMessage(stateMessage({ refused: 2 }));
  assert.equal(pairing.view().refused, 2);
  pairing.onMessage(failedOpen('team_pair_no_network'));
  assert.equal(pairing.view().pair_id, PAIR_ID, 'the live pairing stays');
  pairing.onMessage(stateMessage({ state: 'used', expires_at: null }));
  assert.equal(pairing.view().state, 'used');
  pairing.onMessage(failedOpen('team_pair_no_network'));
  assert.equal(pairing.view().state, 'failed', 'a pairing that ended is replaced by the failed open');
  assert.deepEqual(logs.filter((entry) => entry.fields?.refused === 2).map((entry) => entry.event), ['team.host.pair_state']);
});

test('reset clears the view and answers every waiter team_host_not_running', async () => {
  const { pairing, timers } = unitPairing();
  const opening = pairing.open('member');
  const revealing = pairing.reveal(OTHER_ID);
  pairing.onMessage(stateMessage({ state: 'handed_over' }));
  pairing.reset();
  assert.deepEqual(await opening, failure('team_host_not_running'));
  assert.deepEqual(await revealing, failure('team_host_not_running'));
  assert.equal(pairing.view(), null);
  assert.equal(timers.pending.size, 0);
  assert.deepEqual(await unitPairing({ sendOk: false }).pairing.open('member'), failure('team_host_not_running'), 'a child that cannot be sent to');
});

test('no log line carries the code, the pattern or the pair id', async () => {
  const { pairing, logs } = unitPairing();
  const answered = pairing.open('member');
  pairing.onMessage(stateMessage({ refused: 1 }));
  await tick();
  pairing.onMessage(codeMessage());
  await answered;
  pairing.onMessage(failedOpen('team_pair_failed'));
  const text = JSON.stringify(logs);
  for (const secret of [CODE, PAIR_ID, PATTERN.join(',')]) assert.equal(text.includes(secret), false, secret);
  assert.ok(logs.length > 0);
});

// ---- The supervisor's checks and the controller's wiring over a fake host child.

function pairScript(teamId, { answer = true } = {}) {
  const healthy = healthyHostScript({ teamId });
  return (child, message) => {
    if (message.type === 'pair_open') { if (answer) setImmediate(() => child.reply(stateMessage())); }
    else if (message.type === 'pair_reveal') setImmediate(() => child.reply(codeMessage({ pair_id: message.pair_id })));
    else healthy(child, message);
  };
}

function hostWorld(t, { platform = 'win32', script = pairScript('team_x'), firewallProbe } = {}) {
  const userDataPath = tempProfile(t, 'jenny-host-pair-');
  const fake = createFakeFork({ script });
  const logs = [];
  const pushed = [];
  const controller = createHostController({ userDataPath, getSecureStore: () => createMemorySecureStore(), platform,
    isPackaged: () => false, lockPython: () => process.execPath, fork: fake.fork, entryPath: 'C:\\app\\host-entry.js',
    environment: { SystemRoot: 'C:\\Windows' }, pickDirectPort: async () => DIRECT_PORT, probeDirectPort: async () => true, bounds: BOUNDS,
    ...(firewallProbe ? { firewallProbe } : {}), sendState: (state) => pushed.push(JSON.parse(JSON.stringify(state))),
    log: (level, event, fields) => logs.push({ level, event, fields: fields ?? {} }) });
  t.after(() => controller.stop());
  return { controller, fake, logs, pushed };
}

test('hostPairOpen on a running host answers the pairing with its code, and the pushed state never carries the code', async (t) => {
  const { controller, logs, pushed } = hostWorld(t);
  assert.equal((await controller.handle('hostDeploy', { ...DEPLOY })).ok, true);
  const answer = await controller.handle('hostPairOpen', { role: 'member' });
  assert.deepEqual(answer, { ok: true, pairing: { pair_id: PAIR_ID, state: 'open', expires_at: 1_700_000_570_000, refused: 0,
    network: '192.168.1.20', code: CODE, pattern: [...PATTERN] } });
  const shown = (await controller.handle('hostStatus', {})).host.pairing;
  assert.deepEqual(shown, { pair_id: PAIR_ID, state: 'open', expires_at: 1_700_000_570_000, refused: 0, network: '192.168.1.20' });
  assert.deepEqual(pushed.at(-1).pairing, shown, 'the pairing was pushed');
  const everything = JSON.stringify([pushed, logs, shown]);
  for (const secret of [CODE, PATTERN.join(',')]) assert.equal(everything.includes(secret), false, secret);
  assert.equal(JSON.stringify(logs).includes(PAIR_ID), false, 'no log line names the pair id');
  assert.deepEqual(await controller.handle('hostPairReveal', { pair_id: PAIR_ID }), { ok: true, code: CODE, pattern: [...PATTERN] });
  assert.deepEqual(await controller.handle('hostPairCancel', { pair_id: PAIR_ID }), { ok: true });
});

test('a refused-key count from the host updates the pushed pairing; a stop clears it', async (t) => {
  const { controller, fake, pushed } = hostWorld(t);
  await controller.handle('hostDeploy', { ...DEPLOY });
  await controller.handle('hostPairOpen', { role: 'read_only' });
  assert.deepEqual(fake.last().posted.filter((m) => m.type.startsWith('pair_')), [{ type: 'pair_open', role: 'read_only' },
    { type: 'pair_reveal', pair_id: PAIR_ID }]);
  const before = pushed.length;
  fake.last().reply(stateMessage({ refused: 3 }));
  await waitUntil(() => pushed.length > before);
  assert.equal(pushed.at(-1).pairing.refused, 3);
  assert.equal((await controller.handle('hostStop', {})).host.pairing, null, 'the stop answer');
  assert.equal(pushed.at(-1).pairing, null, 'the stop push');
  assert.equal(controller.snapshot().pairing, null);
});

test('hostPairOpen on a host that is not running answers team_host_not_running and sends nothing; cancel still answers ok', async (t) => {
  const { controller, fake } = hostWorld(t);
  assert.deepEqual(await controller.handle('hostPairOpen', { role: 'member' }), failure('team_host_not_running'));
  assert.equal(fake.calls.length, 0);
  assert.deepEqual(await controller.handle('hostPairCancel', { pair_id: PAIR_ID }), { ok: true });
  assert.equal((await controller.handle('hostPairReveal', { pair_id: PAIR_ID })).ok, false);
});

test('a host that never answers an open: team_pair_failed after 20 s of fake time, and a second open meanwhile is busy', async (t) => {
  const { controller } = hostWorld(t, { script: pairScript('team_x', { answer: false }) });
  await controller.handle('hostDeploy', { ...DEPLOY });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answering = controller.handle('hostPairOpen', { role: 'member' });
  await tick();
  assert.equal((await controller.handle('hostPairOpen', { role: 'member' })).error.reason, 'team_pair_busy');
  t.mock.timers.tick(20_000);
  assert.equal((await answering).error.reason, 'team_pair_failed');
});

function supervisorWorld(t) {
  const fake = createFakeFork({ script: healthyHostScript({ teamId: 'team_x' }) });
  const supervisor = createHostSupervisor({ fork: fake.fork, entryPath: 'e.js', env: {}, bounds: BOUNDS });
  const heard = [];
  supervisor.onPair((message) => heard.push(message));
  t.after(() => supervisor.stop());
  return { fake, supervisor, heard };
}

const startSupervisor = (supervisor) => supervisor.start({ args: ['--config', 'C:\\x\\c.json'], hostKey: Buffer.alloc(32, 1), teamName: 'S' });

test('the supervisor drops a malformed pair_state or pair_code and tells a valid one', async (t) => {
  const { fake, supervisor, heard } = supervisorWorld(t);
  assert.equal(supervisor.sendPair({ type: 'pair_open', role: 'member' }), false, 'nothing is sent before the host runs');
  assert.equal((await startSupervisor(supervisor)).ok, true);
  const bad = [
    stateMessage({ state: 'weird' }), stateMessage({ pair_id: 'pair_xyz' }), stateMessage({ pair_id: null }),
    stateMessage({ expires_at: 1.5 }), stateMessage({ expires_at: '5' }), stateMessage({ refused: -1 }), stateMessage({ refused: 1.5 }),
    stateMessage({ network: '300.1.1.1' }), stateMessage({ network: 'host.example' }), stateMessage({ network: '192.168.1.1:80' }),
    stateMessage({ reason: 'Not Snake' }), stateMessage({ reason: 'a'.repeat(65) }), stateMessage({ reason: 7 }),
    { ...stateMessage(), extra: 1 }, { type: 'pair_state', pair_id: PAIR_ID },
    codeMessage({ pair_id: null }), codeMessage({ code: '12345' }), codeMessage({ code: 482190357716042 }), codeMessage({ code: `${CODE}0` }),
    codeMessage({ pattern: PATTERN.slice(1) }), codeMessage({ pattern: PATTERN.map((n) => n + 1) }), codeMessage({ pattern: 'x' }),
    codeMessage({ pattern: PATTERN.map((n, i) => (i === 0 ? 1.5 : n)) }), { ...codeMessage(), extra: 1 },
  ];
  for (const message of bad) fake.last().reply(message);
  assert.deepEqual(heard, [], 'every malformed message was dropped');
  assert.equal(supervisor.snapshot().state, 'running', 'a malformed message never fails the host');
  const good = [stateMessage(), failedOpen('team_pair_no_network'), stateMessage({ state: 'used', expires_at: null, network: null }),
    codeMessage(), codeMessage({ code: null, pattern: null })];
  for (const message of good) fake.last().reply(message);
  assert.equal(heard.length, good.length);
  assert.deepEqual(heard[3].pattern, [...PATTERN]);
});

test('sendPair posts only the three pairing commands, with a valid role or id', async (t) => {
  const { fake, supervisor } = supervisorWorld(t);
  await startSupervisor(supervisor);
  assert.equal(supervisor.sendPair({ type: 'pair_open', role: 'member' }), true);
  assert.equal(supervisor.sendPair({ type: 'pair_reveal', pair_id: PAIR_ID }), true);
  assert.equal(supervisor.sendPair({ type: 'pair_cancel', pair_id: PAIR_ID }), true);
  for (const refused of [{ type: 'pair_open', role: 'owner' }, { type: 'pair_reveal', pair_id: 'x' }, { type: 'pair_cancel' },
    { type: 'stop' }, { type: 'pair_open', role: 'member', extra: 1 }, null]) assert.equal(supervisor.sendPair(refused), false);
  assert.deepEqual(fake.last().posted.filter((m) => m.type.startsWith('pair_')), [{ type: 'pair_open', role: 'member' },
    { type: 'pair_reveal', pair_id: PAIR_ID }, { type: 'pair_cancel', pair_id: PAIR_ID }]);
});

// ---- The firewall facts.

const PORT_COMMANDS = {
  windows: `New-NetFirewallRule -DisplayName "Jenny team" -Direction Inbound -Protocol UDP -LocalPort ${DIRECT_PORT} -Action Allow; `
    + 'New-NetFirewallRule -DisplayName "Jenny team pairing" -Direction Inbound -Protocol UDP -LocalPort 41701 -RemoteAddress LocalSubnet -Action Allow',
  // JB-585: the pairing port opens to local networks only, as on Windows.
  ufw: `sudo ufw allow ${DIRECT_PORT}/udp; for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do sudo ufw allow from $net to any port 41701 proto udp; done`,
  firewalld: `sudo firewall-cmd --permanent --add-port=${DIRECT_PORT}/udp; for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do sudo firewall-cmd --permanent `
    + '--add-rich-rule="rule family=ipv4 source address=$net port port=41701 protocol=udp accept"; done; sudo firewall-cmd --reload',
};
const command = (tool) => ({ tool, text: PORT_COMMANDS[tool] });
const enoent = () => Object.assign(new Error('missing'), { code: 'ENOENT' });

// A probe over a fake ufw.conf and a fake `systemctl is-active firewalld`; `calls` keeps what execFile was asked.
function probe({ ufw, firewalld }) {
  const calls = [];
  return {
    calls,
    readFile: async () => { if (ufw instanceof Error) throw ufw; return ufw; },
    execFile: (file, args, options, done) => {
      calls.push({ file, args, options });
      if (firewalld instanceof Error) done(firewalld, '', '');
      else done(firewalld === 'active' ? null : Object.assign(new Error('exit 3'), { code: 3 }), `${firewalld}\n`, '');
    },
  };
}

test('windows: one PowerShell command with the saved port and the pairing port, nothing detected', async () => {
  assert.deepEqual(await detectFirewall({ platform: 'win32' }), { tool: 'windows', active: null });
  assert.deepEqual(firewallView({ platform: 'win32', directPort: DIRECT_PORT, detected: { tool: 'windows', active: null } }),
    { platform: 'win32', tool: 'windows', active: null, ports: [DIRECT_PORT, 41701], commands: [command('windows')] });
});

test('linux: ufw on, firewalld on, both off, and unreadable give the contract\'s tool, state and commands', async () => {
  const cases = [
    [{ ufw: 'ENABLED=yes\nLOGLEVEL=low\n', firewalld: 'inactive' }, { tool: 'ufw', active: true }, [command('ufw')]],
    [{ ufw: 'ENABLED=no\n', firewalld: 'active' }, { tool: 'firewalld', active: true }, [command('firewalld')]],
    [{ ufw: 'ENABLED=no\n', firewalld: 'inactive' }, { tool: null, active: false }, []],
    [{ ufw: enoent(), firewalld: 'inactive' }, { tool: null, active: false }, []],
    [{ ufw: new Error('EACCES'), firewalld: 'inactive' }, { tool: null, active: null }, [command('ufw'), command('firewalld')]],
    [{ ufw: 'ENABLED=no\n', firewalld: enoent() }, { tool: null, active: null }, [command('ufw'), command('firewalld')]],
  ];
  for (const [fakes, expected, commands] of cases) {
    const seen = probe(fakes);
    const detected = await detectFirewall({ platform: 'linux', readFile: seen.readFile, execFile: seen.execFile });
    assert.deepEqual(detected, expected, JSON.stringify(fakes));
    assert.deepEqual(firewallView({ platform: 'linux', directPort: DIRECT_PORT, detected }),
      { platform: 'linux', ...expected, ports: [DIRECT_PORT, 41701], commands });
  }
  assert.deepEqual(firewallView({ platform: 'linux', directPort: DIRECT_PORT, detected: null }),
    { platform: 'linux', tool: null, active: null, ports: [DIRECT_PORT, 41701], commands: [command('ufw'), command('firewalld')] },
    'before detection ends');
});

test('the firewall is null with no direct port or on another platform; firewalld is read with no shell and a 2 s timeout', async () => {
  assert.equal(firewallView({ platform: 'linux', directPort: null }), null);
  assert.equal(firewallView({ platform: 'darwin', directPort: DIRECT_PORT }), null);
  const seen = probe({ ufw: 'ENABLED=no\n', firewalld: 'inactive' });
  await detectFirewall({ platform: 'linux', readFile: seen.readFile, execFile: seen.execFile });
  assert.equal(seen.calls.length, 1);
  assert.equal(seen.calls[0].file, 'systemctl');
  assert.deepEqual(seen.calls[0].args, ['is-active', 'firewalld']);
  assert.equal(seen.calls[0].options.shell, false);
  assert.equal(seen.calls[0].options.timeout, 2_000);
  const ufwOn = probe({ ufw: 'ENABLED=yes\n', firewalld: 'active' });
  await detectFirewall({ platform: 'linux', readFile: ufwOn.readFile, execFile: ufwOn.execFile });
  assert.equal(ufwOn.calls.length, 0, 'firewalld is not asked once ufw is on');
});

test('the host state: no firewall before a deploy, the windows command after, and linux reads once per host start', async (t) => {
  const never = hostWorld(t);
  assert.equal((await never.controller.handle('hostStatus', {})).host.firewall, null, 'no direct port saved');

  const win = hostWorld(t);
  await win.controller.handle('hostDeploy', { ...DEPLOY });
  assert.deepEqual((await win.controller.handle('hostStatus', {})).host.firewall,
    { platform: 'win32', tool: 'windows', active: null, ports: [DIRECT_PORT, 41701], commands: [command('windows')] });

  const seen = probe({ ufw: 'ENABLED=no\n', firewalld: 'active' });
  const linux = hostWorld(t, { platform: 'linux', firewallProbe: { readFile: seen.readFile, execFile: seen.execFile } });
  await linux.controller.handle('hostDeploy', { ...DEPLOY });
  await waitUntil(() => linux.pushed.some((state) => state.firewall?.tool === 'firewalld'));
  const expected = { platform: 'linux', tool: 'firewalld', active: true, ports: [DIRECT_PORT, 41701], commands: [command('firewalld')] };
  assert.deepEqual(linux.pushed.at(-1).firewall, expected);
  assert.deepEqual((await linux.controller.handle('hostStatus', {})).host.firewall, expected, 'the cached result');
  assert.equal(seen.calls.length, 1, 'read once, and a status read never probes again');
});
