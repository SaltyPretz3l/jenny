'use strict';
// services/workspace-git-progress.js (row 269): bounded, masked progress from a running
// git's raw output, and the operation registry behind Cancel.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { createGitOperationRegistry, createGitProgressReader, redactUrlCredentials } = require('../services/workspace-git-progress');
const { JENNY_SHELL_BRIDGE_DESCRIPTORS } = require('../services/ipc-contract');
const { registerWorkspaceGitIpcHandlers } = require('../services/main/workspace-ipc-registration');
const { deferred } = require('./helpers/deferred');

function setup() {
  const updates = [];
  const timers = [];
  let clock = 0;
  const reader = createGitProgressReader({
    onUpdate: (update) => updates.push(update),
    now: () => clock,
    setTimeoutImpl: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeoutImpl: () => {},
  });
  return { reader, updates, timers, advance: (ms) => { clock += ms; } };
}
const last = (list) => list[list.length - 1];

describe('createGitProgressReader', () => {
  test('reads a hook\'s own count and names the check in plain words', () => {
    const { reader, updates } = setup();
    reader.push('RUN [7/50] check_no_utf8_bom.py\n', 'stderr');
    assert.deepEqual(updates, [{
      line: 'RUN [7/50] check_no_utf8_bom.py', step: 7, total: 50, label: 'no utf8 bom', percent: null, lines: ['RUN [7/50] check_no_utf8_bom.py'],
    }]);
  });

  test('a line without a count keeps the last count; a new total replaces it', () => {
    const { reader, updates, advance } = setup();
    reader.push('[1/3] Resolving packages...\n');
    advance(300);
    reader.push('found 12 packages\n');
    assert.deepEqual([last(updates).step, last(updates).total, last(updates).label, last(updates).line], [1, 3, 'Resolving packages...', 'found 12 packages']);
    advance(300);
    reader.push('[1/8] src/lint.js\n');
    assert.deepEqual([last(updates).step, last(updates).total, last(updates).label], [1, 8, 'lint']);
  });

  test('an impossible count is never shown as progress', () => {
    for (const line of ['[9/3] x', '[0/3] x', '[1/1] x', 'array[1/', 'Tests: 85% covered']) {
      const { reader, updates } = setup();
      reader.push(`${line}\n`);
      assert.deepEqual([updates[0].step, updates[0].percent], [null, null], line);
    }
  });

  test('git\'s meter becomes a percentage; its redraws add no log lines', () => {
    const { reader, updates } = setup();
    reader.push('Writing objects:  33% (1/3)\rWriting objects:  66% (2/3)\r', 'stderr');
    reader.push('Writing objects: 100% (3/3), done.\n', 'stderr');
    reader.finish();
    assert.equal(last(updates).percent, 100);
    assert.deepEqual(updates.flatMap((update) => update.lines), ['Writing objects: 100% (3/3), done.']);
  });

  test('lines split across chunks and streams are joined, CRLF included', () => {
    const { reader, updates } = setup();
    reader.push('RUN [1/', 'stderr');
    reader.push('other stream\n', 'stdout');
    reader.push('2] a\r', 'stderr');
    reader.push('\nlast words', 'stderr');
    reader.finish();
    assert.deepEqual(updates.flatMap((update) => update.lines), ['other stream', 'RUN [1/2] a', 'last words']);
  });

  test('ANSI codes, tokens and URL credentials never reach the panel; long lines are cut', () => {
    const { reader, updates } = setup();
    reader.push(`\u001b[32mok\u001b[0m https://me:hunter2pw@example.com/a ghp_${'a'.repeat(30)}\n${'x'.repeat(500)}\n`);
    reader.finish();
    const lines = updates.flatMap((update) => update.lines);
    assert.equal(lines[0], 'ok https://example.com/a ghp_***aaaa');
    assert.equal(lines[1].length, 200);
    const hidden = setup();
    hidden.reader.push('safe\u202e\u200btxt\n');
    hidden.reader.finish();
    assert.equal(hidden.updates.flatMap((update) => update.lines)[0], 'safetxt', 'JB-352: nothing that reorders or hides text');
    assert.equal(redactUrlCredentials('ssh://git@host/x'), 'ssh://host/x');
  });

  test('one endless line costs almost nothing', () => {
    const { reader, updates } = setup();
    const startedAt = process.hrtime.bigint();
    for (let index = 0; index < 20; index += 1) reader.push(`${'a.'.repeat(32_000)}\n`);
    reader.finish();
    assert.ok(Number(process.hrtime.bigint() - startedAt) / 1e6 < 1000, 'was about 600 ms a line before the cut');
    assert.equal(updates.at(-1).line.length, 200);
  });

  test('a flood is rate-limited and bounded, and the last line still arrives', () => {
    const { reader, updates, timers, advance } = setup();
    reader.push('first\n');
    for (let index = 0; index < 500; index += 1) reader.push(`line ${index}\n`);
    assert.equal(updates.length, 1);
    assert.equal(timers.length, 1);
    advance(250);
    timers[0].fn();
    assert.equal(updates.length, 2);
    assert.equal(updates[1].lines.length, 40);
    assert.equal(updates[1].line, 'line 499');
  });
});

describe('createGitOperationRegistry', () => {
  const ID = 'op-12345678';

  test('progress carries the id, op and phase; the id is free again afterwards', async () => {
    const events = [];
    const registry = createGitOperationRegistry({ emit: (event) => events.push(event) });
    const start = async ({ onOutput, onPhase }) => { onPhase('network'); onOutput('hello\n', 'stdout'); return { ok: true }; };
    assert.deepEqual(await registry.run('push', ID, start), { ok: true });
    assert.deepEqual(events[0], { operationId: ID, op: 'push', phase: 'network' });
    assert.equal(last(events).line, 'hello');
    assert.deepEqual(await registry.run('push', ID, async () => ({ ok: true })), { ok: true });
  });

  test('cancel aborts exactly the named operation', async () => {
    const registry = createGitOperationRegistry();
    const gate = deferred();
    let signal;
    const running = registry.run('commit', ID, (hooks) => { signal = hooks.signal; return gate.promise; });
    assert.deepEqual(registry.cancel({ operationId: 'op-other-one' }), { ok: true, cancelled: false });
    assert.equal(signal.aborted, false);
    assert.deepEqual(registry.cancel({ operationId: ID }), { ok: true, cancelled: true });
    assert.equal(signal.aborted, true);
    assert.equal((await registry.run('commit', ID, async () => ({}))).reason, 'operation_id_in_use');
    gate.resolve({ ok: false });
    await running;
  });

  test('a malformed id is refused; no id runs without hooks', async () => {
    const registry = createGitOperationRegistry();
    for (const id of ['', 'short', 'has space 123', 42, 'x'.repeat(65)]) {
      assert.equal((await registry.run('fetch', id, async () => assert.fail('must not start'))).reason, 'operation_id_invalid');
    }
    assert.deepEqual(await registry.run('fetch', undefined, async (hooks) => hooks), {});
  });

  test('an operationId gets live progress and a working cancel (row 269)', async () => {
    const handlers = new Map();
    const ipc = { handle: (channel, handler) => handlers.set(channel, handler) };
    const call = (method, payload) => handlers.get(JENNY_SHELL_BRIDGE_DESCRIPTORS[`workspaceGit.${method}`].channel)({}, payload);
    const events = [];
    const service = {
      push: ({ signal, onOutput, operationId, branch }) => new Promise((resolve) => {
        assert.deepEqual([operationId, branch], [undefined, 'main']);
        signal.addEventListener('abort', () => resolve({ ok: false, reason: 'aborted' }));
        onOutput('RUN [1/2] a\n', 'stderr');
      }),
    };
    registerWorkspaceGitIpcHandlers(ipc, service, { authorize: () => true }, { sendBridgeEvent: (name, payload) => events.push([name, payload]) });
    const running = call('push', { operationId: 'op-12345678', branch: 'main' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(events[0][0], 'workspaceGit.onOperationProgress');
    assert.deepEqual([events[0][1].operationId, events[0][1].op, events[0][1].step, events[0][1].total], ['op-12345678', 'push', 1, 2]);
    assert.deepEqual(await call('cancelOperation', { operationId: 'op-12345678' }), { ok: true, cancelled: true });
    assert.equal((await running).reason, 'aborted');
  });
});
