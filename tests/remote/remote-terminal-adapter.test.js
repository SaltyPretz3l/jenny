'use strict';

// new-test-file: the terminal of a phone (row 277, G20): one a phone, only its own, and every way it ends.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRemoteTerminalAdapter } = require('../../services/remote/remote-terminal-adapter');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');
const { cleanupTrackedResources, createTrackedTempDir } = require('../helpers/resource-cleanup');
const { OTHER, PHONE, codeWorld } = require('./helpers/remote-code-world');

test.afterEach(async () => cleanupTrackedResources());

function rig({ spawn = null, dispose = async () => {} } = {}) {
  const world = codeWorld(createTrackedTempDir('jenny-remote-terminal-'));
  const clock = { now: 1_000 };
  const timers = new Map();
  let next = 0;
  const shells = [];
  const held = new Map();
  const state = { checked: true, opened: 0, gaps: 0 };
  const adapter = createRemoteTerminalAdapter({
    ...world,
    now: () => clock.now,
    setTimer: (run, ms) => {
      next += 1;
      // The gap between two answers passes by itself; every other wait is the test's.
      if (ms <= REMOTE_LIMITS.TERMINAL_GAP_MS) queueMicrotask(() => { clock.now += ms; state.gaps += 1; run(); });
      else timers.set(next, { run, at: clock.now + ms });
      return next;
    },
    clearTimer: (id) => timers.delete(id),
    createShell: (options) => {
      const shell = {
        options, sent: [], sizes: [], disposed: 0,
        spawn: async (asked) => { shell.asked = asked; return spawn ? spawn(shell) : { ok: true, sessionId: 'pty-1', shell: 'C:\\Windows\\powershell.exe' }; },
        write: async ({ data }) => { shell.sent.push(data); return { ok: true }; },
        resize: async ({ cols, rows }) => { shell.sizes.push([cols, rows]); return { ok: true }; },
        dispose: async () => { shell.disposed += 1; await dispose(shell); },
        say: (data) => options.sendBridgeEvent('workspacePty.onData', { data }),
        exit: (exitCode) => options.sendBridgeEvent('workspacePty.onExit', { exitCode }),
      };
      shells.push(shell);
      return shell;
    },
  });
  const context = (actor) => ({ authority: {
    holdsCheck: () => state.checked,
    openedTerminal: (end) => { state.opened += 1; held.set(actor.device_id, end); return () => held.delete(actor.device_id); },
  } });
  const call = (name, params = {}, actor = PHONE) => adapter.handlers[`terminal.${name}`](actor, params, context(actor));
  const open = (actor = PHONE, target = { project_id: 'p1' }) => call('open', { ...target, cols: 50, rows: 20 }, actor);
  function pass(ms) {
    clock.now += ms;
    for (const [id, timer] of [...timers]) if (timer.at <= clock.now) { timers.delete(id); timer.run(); }
  }
  return { ...world, world, owner: world.state, state, shells, held, call, open, pass, dispose: adapter.dispose, idle: adapter.idle, told: (name, params, actor) => world.wordOf(() => call(name, params, actor)) };
}

test('it starts in the folder, answers what is new, and waits when nothing is', async () => {
  const w = rig();
  const opened = await w.open();
  assert.deepEqual([opened.from, opened.shell, opened.resumed], [0, 'powershell', false]);
  assert.deepEqual([w.shells[0].asked.cols, w.shells[0].asked.rows], [50, 20]);
  assert.equal(w.state.opened, 1, 'the PC is told');
  const id = opened.terminal_id;
  w.shells[0].say('PS> ');
  const first = await w.call('read', { terminal_id: id, after: 0 });
  assert.deepEqual([first.text, first.next, first.ended, first.missed], ['PS> ', 4, '', false]);
  const waiting = w.call('read', { terminal_id: id, after: 4 });
  await w.call('write', { terminal_id: id, data: 'dir\r' });
  assert.deepEqual(w.shells[0].sent, ['dir\r']);
  w.shells[0].say('dir');
  assert.equal((await waiting).text, 'dir');
  const quiet = w.call('read', { terminal_id: id, after: 7 });
  w.pass(REMOTE_LIMITS.TERMINAL_WAIT_MS);
  assert.deepEqual(await quiet, { text: '', next: 7, missed: false, ended: '', exit_code: null });
  assert.equal(await w.told('read', { terminal_id: id, after: 99 }), 'invalid_request/bad_params');
  await w.call('resize', { terminal_id: id, cols: 80, rows: 30 });
  assert.deepEqual(w.shells[0].sizes, [[80, 30]]);
  w.dispose();
});

test('a page loaded again gets the same terminal, and another phone never does', async () => {
  const w = rig();
  const { terminal_id: id } = await w.open();
  w.shells[0].say('before');
  const again = await w.open();
  assert.deepEqual([again.terminal_id, again.resumed, w.shells.length, w.state.opened], [id, true, 1, 1]);
  for (const [name, params] of [['read', { after: 0 }], ['write', { data: 'x' }], ['resize', { cols: 50, rows: 20 }], ['close', {}]]) {
    assert.equal(await w.told(name, { terminal_id: id, ...params }, OTHER), 'not_found/terminal', name);
  }
  assert.notEqual((await w.open(OTHER)).terminal_id, id);
  assert.equal(w.shells[0].disposed, 0);
  w.dispose();
  assert.deepEqual(w.shells.map((shell) => shell.disposed), [1, 1]);
});

test('old output is dropped and the phone is told it missed some', async () => {
  const w = rig();
  const { terminal_id: id } = await w.open();
  w.shells[0].say('x'.repeat(REMOTE_LIMITS.TERMINAL_TEXT_MAX));
  w.shells[0].say('y'.repeat(REMOTE_LIMITS.TERMINAL_READ_MAX));
  w.shells[0].say('\u{1F600}'.repeat(10));
  const read = await w.call('read', { terminal_id: id, after: 0 });
  assert.equal(read.missed, true);
  assert.equal(read.text.length, REMOTE_LIMITS.TERMINAL_READ_MAX);
  assert.equal(read.next, 20 + 2 * REMOTE_LIMITS.TERMINAL_READ_MAX);
  w.dispose();
});

test('output that never stops is answered at most every 150 ms, all of it, and a stop key is not held up', async () => {
  const w = rig();
  const { terminal_id: id } = await w.open();
  let after = 0;
  let text = '';
  for (let n = 0; n < 5; n += 1) {
    w.shells[0].say(`${n}`);
    const read = await w.call('read', { terminal_id: id, after });
    after = read.next;
    text += read.text;
  }
  assert.equal(text, '01234');
  assert.equal(w.state.gaps, 4, 'only the first answer went at once');
  await w.call('write', { terminal_id: id, data: '\x03' });
  assert.deepEqual(w.shells[0].sent, ['\x03']);
  assert.equal(w.state.gaps, 4);
  w.dispose();
});

test('it ends with the hour, after ten quiet minutes, from the PC, by itself and on close', async () => {
  const ends = {
    hour: (w) => { w.state.checked = false; w.pass(REMOTE_LIMITS.TERMINAL_TICK_MS); },
    pc: (w) => w.held.get(PHONE.device_id)(),
    exit: (w) => { w.shells[0].say('bye'); w.shells[0].exit(3); },
    closed: (w, id) => w.call('close', { terminal_id: id }),
  };
  for (const [reason, end] of Object.entries(ends)) {
    const w = rig();
    const { terminal_id: id } = await w.open();
    const waiting = w.call('read', { terminal_id: id, after: 0 });
    await end(w, id);
    let read = await waiting;
    if (!read.ended) read = await w.call('read', { terminal_id: id, after: read.next });
    assert.equal(read.ended, reason);
    if (reason === 'exit') assert.equal(read.exit_code, 3);
    assert.equal(w.shells[0].disposed, 1, reason);
    assert.equal(w.held.size, 0, 'nothing is held for it any more');
    assert.equal(await w.told('write', { terminal_id: id, data: 'x' }), 'not_found/terminal_ended');
    assert.equal((await w.open()).resumed, false);
    w.dispose();
  }
  const w = rig();
  const { terminal_id: id } = await w.open();
  w.pass(REMOTE_LIMITS.TERMINAL_IDLE_MS - 1);
  await w.call('write', { terminal_id: id, data: 'x' });
  w.pass(REMOTE_LIMITS.TERMINAL_IDLE_MS - 1);
  assert.equal(w.shells[0].disposed, 0);
  w.pass(REMOTE_LIMITS.TERMINAL_TICK_MS);
  assert.equal(w.shells[0].disposed, 1);
  w.dispose();
});

test('a shell that does not start, and a phone removed while it starts, leave nothing running', async () => {
  const failing = rig({ spawn: () => ({ ok: false, code: 'x' }) });
  assert.equal(await failing.wordOf(() => failing.open()), 'not_reachable/terminal');
  assert.equal(failing.shells[0].disposed, 1);
  assert.equal(failing.held.size, 0);
  const w = rig({ spawn: () => { w.held.get(PHONE.device_id)(); return { ok: true, sessionId: 'pty-1', shell: 'sh' }; } });
  assert.equal(await w.wordOf(() => w.open()), 'not_found/terminal_ended');
  assert.equal(w.shells[0].disposed, 1);
  assert.equal(await failing.wordOf(() => failing.open(PHONE, { project_id: 'p9' })), 'not_found/null');
});

test('a shell that throws, or files turned off while one starts, leave nothing running and nothing held', async () => {
  const broken = rig({ spawn: () => { throw new Error('no pty'); } });
  assert.equal(await broken.wordOf(() => broken.open()), 'not_reachable/terminal');
  assert.deepEqual([broken.shells[0].disposed, broken.held.size], [1, 0]);
  const w = rig({ spawn: () => { w.owner.enabled = false; return { ok: true, sessionId: 'pty-1', shell: 'sh' }; } });
  assert.equal(await w.wordOf(() => w.open()), 'desktop_only/files_off');
  assert.deepEqual([w.shells[0].disposed, w.held.size], [1, 0]);
  broken.dispose();
  w.dispose();
});

test('an ask that was waiting when files are turned off gets no more output', async () => {
  const w = rig();
  const { terminal_id: id } = await w.open();
  const waiting = w.told('read', { terminal_id: id, after: 0 });
  w.owner.enabled = false;
  w.shells[0].say('secret');
  assert.equal(await waiting, 'desktop_only/files_off');
  assert.equal(w.shells[0].disposed, 1);
  w.dispose();
});

test('turning project files off on the PC ends an open terminal', async () => {
  const w = rig();
  const { terminal_id: id } = await w.open();
  w.owner.enabled = false;
  assert.equal(await w.told('write', { terminal_id: id, data: 'dir\r' }), 'desktop_only/files_off');
  assert.equal(w.shells[0].disposed, 1);
  assert.deepEqual(w.shells[0].sent, []);
  w.owner.enabled = true;
  await w.open();
  w.owner.enabled = false;
  w.pass(REMOTE_LIMITS.TERMINAL_TICK_MS);
  assert.equal(w.shells[1].disposed, 1, 'also while nothing is asked');
  w.dispose();
});

test('JB-481: a terminal ends once the chat or project it was opened for may no longer use the folder', async () => {
  const elsewhere = createTrackedTempDir('jenny-remote-elsewhere-');
  const chat = { session_id: 's1' };
  const cases = {
    lockdown: [chat, (w) => { w.owner.chats.get('s1').lockdown = true; }],
    archived: [chat, (w) => { w.owner.chats.get('s1').archived_at = '2026-12-24'; }],
    deleted: [chat, (w) => w.owner.chats.delete('s1')],
    'chat rebound': [chat, (w) => { w.backendService.projectAuthority.captureSession = () => ({ root_path: elsewhere }); }],
    'project rebound': [{ project_id: 'p1' }, (w) => { w.backendService.projectAuthority.captureProject = () => ({ root_path: elsewhere }); }],
    'project deleted': [{ project_id: 'p1' }, (w) => { w.backendService.projectAuthority.captureProject = () => { throw Object.assign(new Error('gone'), { code: 'CMP-PROJECT-0002' }); }; }],
  };
  for (const [name, [target, change]] of Object.entries(cases)) {
    for (const how of ['asked', 'tick']) {
      const w = rig();
      const { terminal_id: id } = await w.open(PHONE, target);
      change(w);
      if (how === 'tick') w.pass(REMOTE_LIMITS.TERMINAL_TICK_MS);
      else await assert.rejects(w.call('write', { terminal_id: id, data: 'dir\r' }), { name: 'RemoteError' }, name);
      assert.deepEqual([w.shells[0].disposed, w.shells[0].sent, w.held.size], [1, [], 0], `${name} ${how}`);
      w.dispose();
    }
  }
});

test('JB-481: a terminal taken up again from another chat is held to both; one of a project is not held to a chat', async () => {
  const w = rig();
  const { terminal_id: id } = await w.open(PHONE, { session_id: 's1' });
  assert.equal((await w.open(PHONE, { project_id: 'p1' })).resumed, true);
  w.owner.chats.get('s1').lockdown = true;
  w.pass(REMOTE_LIMITS.TERMINAL_TICK_MS);
  assert.equal(w.shells[0].disposed, 1);
  assert.equal((await w.open()).resumed, false);
  w.pass(REMOTE_LIMITS.TERMINAL_TICK_MS);
  assert.equal(w.shells[1].disposed, 0);
  assert.notEqual(id, '');
  w.dispose();
});

test('JB-645: a quit waits until every shell has ended, also one that was told to earlier', async () => {
  const ends = [];
  const w = rig({ dispose: () => new Promise((resolve) => { ends.push(resolve); }) });
  const { terminal_id: id } = await w.open();
  await w.open(OTHER);
  await w.call('close', { terminal_id: id });
  w.dispose();
  let idle = false;
  const waiting = w.idle().then(() => { idle = true; });
  ends[1]();
  await new Promise(setImmediate);
  assert.equal(idle, false);
  ends[0]();
  await waiting;
  assert.equal(ends.length, 2);
});

test('JB-680: the quit waits for a shell that is still starting, and none starts after it', async () => {
  let started;
  const w = rig({ spawn: () => new Promise((resolve) => { started = () => resolve({ ok: true, sessionId: 'pty-1', shell: 'sh' }); }) });
  const opening = w.told('open', { project_id: 'p1', cols: 50, rows: 20 });
  while (!started) await new Promise((resolve) => { setImmediate(resolve); });
  w.dispose();
  let quit = false;
  const idle = w.idle().then(() => { quit = true; });
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(quit, false, 'the shell may still come');
  started();
  await idle;
  assert.equal(w.shells[0].disposed, 1);
  assert.equal(await opening, 'not_found/terminal_ended');
  assert.equal(await w.told('open', { project_id: 'p1', cols: 50, rows: 20 }), 'not_reachable/terminal', 'no new one after the quit began');
  assert.equal(w.shells.length, 1);
});
