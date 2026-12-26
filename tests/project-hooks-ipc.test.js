'use strict';

// new-test-file: the Settings side of project hooks (row 244) is a new IPC surface with its own starter file.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const { getBridgeChannel } = require('../services/ipc-contract');
const { createProjectHooksHandlers, registerProjectHooksIpc } = require('../services/main/ipc-registration/project-hooks-ipc');
const { createProjectHooksHost } = require('../services/main/project-hooks-composition');
const { createExecContextResolver } = require('../services/workspace-exec-context');
const { createProjectTrustStore } = require('../services/workspace-project-trust');
const { createStarterHooks } = require('../services/workspace-project-hooks-starter');

const METHODS = ['describe', 'review', 'confirm', 'confirmRemoval', 'setOff', 'openFile', 'createStarter'];

function fixture(t, { enabled = () => true } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-hooks-ipc-')));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const root = path.join(dir, 'project');
  fs.mkdirSync(root);
  const trust = createProjectTrustStore({ filePath: path.join(dir, 'trust.json') });
  const host = createProjectHooksHost({
    toolchain: { execContext: createExecContextResolver(), projectTrust: () => trust }, isEnabled: enabled,
  });
  t.after(() => host.dispose());
  const opened = [];
  const handlers = createProjectHooksHandlers({
    host,
    captureProject: (id) => { if (id !== 'p1') throw new Error(`C:\\secret ${id}`); return { root_path: root }; },
    openPath: async (target) => { opened.push(target); return ''; },
  });
  const call = (method, payload = {}) => handlers[`projectHooks.${method}`]({}, { projectId: 'p1', ...payload });
  const write = (name, text) => {
    fs.mkdirSync(path.join(root, '.jenny'), { recursive: true });
    fs.writeFileSync(path.join(root, '.jenny', name), text);
  };
  const define = (hook) => write('hooks.json', JSON.stringify({
    version: 1, hooks: [{ id: 'guard', event: 'pre_tool', command: ['node', '.jenny/guard.js'], files: ['.jenny/guard.js'], ...hook }],
  }));
  return { root, host, handlers, opened, call, write, define };
}

test('every method is on the bridge and registered', () => {
  const channels = [];
  registerProjectHooksIpc({ handle: (channel) => channels.push(channel) }, { host: {}, captureProject: () => null }, () => true);
  assert.deepEqual(channels.sort(), METHODS.map((name) => getBridgeChannel(`projectHooks.${name}`)).sort());
});

test('review, trust, change, turn off and removal', async (t) => {
  const { call, define, write, root } = fixture(t);
  write('guard.js', 'one\n');
  define();
  const fresh = await call('describe');
  assert.deepEqual(fresh.hooks, [{
    id: 'guard', event: 'pre_tool', matcher: '*', status: 'new', off: false, reviewable: true, code: null, last_run: null,
  }]);
  const shown = await call('review', { id: 'guard' });
  assert.deepEqual([shown.command, shown.files], [['node', '.jenny/guard.js'], [{ path: '.jenny/guard.js', lines: 1, text: 'one\n' }]]);

  write('guard.js', 'two\n');
  assert.deepEqual(await call('confirm', { id: 'guard', token: shown.token }), { ok: false, code: 'changed' });
  const again = await call('review', { id: 'guard' });
  assert.equal(again.files[0].text, 'two\n');
  assert.equal((await call('confirm', { id: 'guard', token: again.token })).hooks[0].status, 'trusted');
  assert.equal((await call('setOff', { id: 'guard', off: true })).hooks[0].off, true);
  assert.deepEqual(await call('setOff', { id: 'guard', off: 'no' }), { ok: false, code: 'bad_request' });
  assert.equal((await call('setOff', { id: 'guard', off: false })).hooks[0].off, false);

  fs.rmSync(path.join(root, '.jenny', 'guard.js'));
  const [lost] = (await call('describe')).hooks;
  assert.deepEqual([lost.status, lost.reviewable, lost.code], ['unreadable', false, 'unreadable_file']);

  fs.rmSync(path.join(root, '.jenny', 'hooks.json'));
  assert.equal((await call('describe')).hooks[0].status, 'removed');
  assert.deepEqual((await call('confirmRemoval', { id: 'guard' })).hooks, []);
});

test('the last run of a hook is kept for its own project, without its output', async (t) => {
  const { call, define, write, host, root } = fixture(t);
  write('guard.js', 'one\n');
  define();
  await host.runHooks({
    hooks: [{ id: 'guard', argv: [process.execPath, '-e', 'console.log("s3cret")'], files: [], timeoutMs: 9000 }],
    event: 'pre_tool', input: {}, root, cwd: root,
  });
  const { at, duration_ms: ms, ...rest } = (await call('describe')).hooks[0].last_run;
  assert.deepEqual(rest, { result: 'failed', code: 'bad_answer' });
  assert.ok(Date.now() - at < 9000 && ms > 0);
  assert.equal(host.lastRun(path.join(root, 'other'), 'guard'), null);
});

test('the review writes hidden characters out and shows no binary file as text', async (t) => {
  const { call, define, write } = fixture(t);
  write('guard.js', 'a\u202Eb\u200B\tc\r\n');
  define({ command: ['node', '.jenny/guard.js', 'x\u2066y'] });
  const shown = await call('review', { id: 'guard' });
  assert.equal(shown.files[0].text, 'a[U+202E]b[U+200B]\tc\r\n');
  assert.equal(shown.command[2], 'x[U+2066]y');
  write('guard.js', Buffer.from([65, 0, 66]));
  assert.equal((await call('review', { id: 'guard' })).files[0].text, null);
  write('guard.js', Buffer.from([0xff, 0xfe, 65]));
  assert.equal((await call('review', { id: 'guard' })).files[0].text, null);
});

test('a mistake names the hook; an unknown project and a missing hook are plain refusals', async (t) => {
  const { call, define } = fixture(t);
  define({ shell: true });
  const broken = await call('describe');
  assert.deepEqual([broken.state, broken.problem], ['invalid', { code: 'unknown_key', hook_id: 'guard' }]);
  assert.deepEqual(await call('review', { id: 'guard' }), { ok: false, code: 'not_found' });
  for (const method of METHODS) {
    assert.deepEqual(await call(method, { projectId: 'other' }), { ok: false, code: 'project_unavailable' }, method);
  }
});

test('the flag off answers disabled and touches nothing', async (t) => {
  const { call, root, opened } = fixture(t, { enabled: () => false });
  assert.equal((await call('describe')).enabled, false);
  assert.deepEqual(await call('createStarter'), { ok: false, code: 'disabled' });
  assert.deepEqual([fs.readdirSync(root), opened], [[], []]);
});

test('the starter is a valid untrusted hook that Git ignores, and is never written over a file', async (t) => {
  const { call, root, opened } = fixture(t);
  assert.deepEqual(await call('openFile'), { ok: false, code: 'not_found' });
  const created = await call('createStarter');
  assert.deepEqual([created.state, created.hooks.map((hook) => [hook.id, hook.status, hook.reviewable])],
    ['ok', [['ask-before-push', 'new', true]]]);
  const file = path.join(root, '.jenny', 'hooks.json');
  assert.deepEqual(opened, [file]);
  assert.match(fs.readFileSync(path.join(root, '.jenny', '.gitignore'), 'utf8'), /^\*$/m);
  // A module planted in the project never loads into the trusted starter.
  fs.writeFileSync(path.join(root, 'json.py'), "print('PLANTED')");
  const [program, ...args] = JSON.parse(fs.readFileSync(file, 'utf8')).hooks[0].command;
  const answer = (command) => spawnSync(program, args, { cwd: root, encoding: 'utf8', input: JSON.stringify({ tool_input: { command } }) }).stdout.trim();
  assert.equal(JSON.parse(answer('git push origin')).decision, 'ask');
  assert.equal(answer('git status'), '');
  fs.writeFileSync(file, 'mine');
  assert.deepEqual(await call('createStarter'), { ok: false, code: 'exists' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'mine');
});

test('a linked .jenny folder is refused by the starter and by Open', async (t) => {
  const { call, root, opened } = fixture(t);
  const outside = path.join(path.dirname(root), 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(root, '.jenny'), 'junction');
  assert.deepEqual(await createStarterHooks(root), { ok: false, code: 'unsafe_path' });
  fs.writeFileSync(path.join(outside, 'hooks.json'), '{}');
  assert.deepEqual(await call('openFile'), { ok: false, code: 'unsafe_path' });
  assert.deepEqual([fs.readdirSync(outside), opened], [['hooks.json'], []]);
});
