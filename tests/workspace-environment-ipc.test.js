// new-test-file: the workspaceEnvironment.* IPC handlers (row 224 slice A4), a new main-process surface.
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createWorkspaceToolchain } = require('../services/main/workspace-toolchain-composition');
const {
  createWorkspaceEnvironmentHandlers,
  registerWorkspaceEnvironmentIpc,
} = require('../services/main/ipc-registration/workspace-environment-ipc');
const { JENNY_SHELL_BRIDGE_DESCRIPTORS, getBridgeChannel } = require('../services/ipc-contract');

const SENTINEL = 'S3CRET-VALUE';
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The helper stand-in: every capture carries a secret value so a leak would show.
function fakeClient(state) {
  return () => ({
    request: async (method, params) => {
      state.requests.push({ method, params });
      const vars = { DATABASE_URL: SENTINEL, API_TOKEN: SENTINEL, NODE_OPTIONS: SENTINEL, APP_ENV: 'dev' };
      return { kind: params.kind, vars, names: Object.keys(vars), warnings: [] };
    },
    stop: async () => {},
  });
}

function build(t, { flags = {} } = {}) {
  const root = tempDir(t, 'jenny-env-ipc-root-');
  const state = { requests: [] };
  const events = [];
  const toolchain = createWorkspaceToolchain({
    userDataDir: () => tempDir(t, 'jenny-env-ipc-profile-'),
    featureFlags: () => flags,
    baseEnv: { PATH: '/bin' },
    createClient: fakeClient(state),
    resolveBinary: () => '/fake/jenny-toolchain',
  });
  t.after(() => toolchain.dispose());
  const handlers = createWorkspaceEnvironmentHandlers({
    toolchain,
    getRoot: () => root,
    sendEvent: (methodPath, payload) => events.push({ methodPath, payload }),
  });
  t.after(() => handlers.dispose());
  return { root, state, events, toolchain, handlers };
}

const write = (root, relative, text) => {
  fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
  fs.writeFileSync(path.join(root, relative), text);
};
const flush = () => new Promise((resolve) => setTimeout(resolve, 20));
const captures = (state) => state.requests.filter((request) => request.method === 'env.capture');

test('the descriptors map every workspaceEnvironment path to its own channel', () => {
  const expected = {
    describe: 'describe', set: 'set', confirmScript: 'confirm-script', recapture: 'recapture', turnOff: 'turn-off', candidates: 'candidates',
  };
  for (const [name, channel] of Object.entries(expected)) {
    assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS[`workspaceEnvironment.${name}`], { kind: 'invoke', channel: `workspace-environment:${channel}` });
  }
  assert.equal(getBridgeChannel('workspaceEnvironment.onChange', 'subscribe'), 'workspace-environment:changed');
});

test('registration puts each handler on its channel behind the authorizer', async (t) => {
  const { toolchain, root } = build(t);
  const handlers = new Map();
  const ipcMain = { handle: (channel, handler) => handlers.set(channel, handler) };
  const registered = registerWorkspaceEnvironmentIpc(ipcMain, { toolchain, getRoot: () => root }, {
    authorize: (_event, info) => info.methodPath !== 'workspaceEnvironment.turnOff',
  });
  t.after(() => registered.dispose());
  assert.deepEqual([...handlers.keys()].sort(), [
    'workspace-environment:candidates', 'workspace-environment:confirm-script', 'workspace-environment:describe',
    'workspace-environment:recapture', 'workspace-environment:set', 'workspace-environment:turn-off',
  ]);
  assert.equal((await handlers.get('workspace-environment:describe')({})).state, 'off');
  assert.equal((await handlers.get('workspace-environment:turn-off')({})).code, 'ipc_sender_unauthorized');
});

test('a .env file is captured at once; no payload to the renderer carries a value', async (t) => {
  const { root, handlers, events, state } = build(t);
  write(root, '.env', `DATABASE_URL=${SENTINEL}\n`);
  assert.equal((await handlers.describe()).state, 'off');
  const set = await handlers.set({ kind: 'dotenv', path: '.env' });
  assert.equal(set.state, 'ready');
  assert.equal(captures(state).length, 1);
  assert.deepEqual(set.names.map((entry) => [entry.name, entry.agentHidden]), [
    ['DATABASE_URL', false], ['API_TOKEN', true], ['NODE_OPTIONS', true], ['APP_ENV', false],
  ]);
  await flush();
  const everything = JSON.stringify([set, await handlers.describe(), await handlers.recapture(), await handlers.candidates(), events]);
  assert.equal(everything.includes(SENTINEL), false, 'no value in any renderer-bound object');
  assert.ok(events.length > 0 && events.every((event) => event.methodPath === 'workspaceEnvironment.onChange'));
  assert.equal(events.at(-1).payload.state, 'ready');
});

test('a setup script goes to "waiting" and runs nothing until the fingerprint it showed is confirmed', async (t) => {
  const { root, handlers, state } = build(t);
  write(root, 'tools/dev-env.ps1', 'one\ntwo\n');
  const set = await handlers.set({ kind: 'script', path: 'tools/dev-env.ps1', shell: 'powershell', args: ['-Arch', 'x64'] });
  assert.equal(set.state, 'needs_confirm');
  assert.equal(set.script.fingerprint, sha('one\ntwo\n').slice(0, 12));
  assert.equal(set.script.lines, 2);
  assert.equal(captures(state).length, 0, 'choosing a script runs nothing');

  // A stale fingerprint (the file changed after the prompt was drawn) confirms nothing and captures nothing.
  write(root, 'tools/dev-env.ps1', 'one\ntwo\ncalc.exe\n');
  assert.deepEqual(await handlers.confirmScript({ sha256: set.script.sha256 }), { ok: false, code: 'changed' });
  assert.equal(captures(state).length, 0);
  assert.equal((await handlers.describe()).script.trusted, false);

  const current = (await handlers.describe()).script.sha256;
  assert.notEqual(current, set.script.sha256);
  // The 12 characters the prompt shows are not enough: only the whole hash confirms.
  assert.deepEqual(await handlers.confirmScript({ sha256: current.slice(0, 12) }), { ok: false, code: 'bad_request' });
  const confirmed = await handlers.confirmScript({ sha256: current });
  assert.equal(confirmed.state, 'ready');
  assert.equal(captures(state).length, 1);
  assert.equal(captures(state)[0].params.sha256, sha('one\ntwo\ncalc.exe\n'));

  write(root, 'tools/dev-env.ps1', 'different');
  assert.equal((await handlers.recapture()).state, 'changed');
  assert.equal(captures(state).length, 1, 'a changed script is not run again');
});

test('a file outside the project, a missing file and a link out of the folder are refused and nothing is stored', async (t) => {
  const { root, handlers, state } = build(t);
  const outside = tempDir(t, 'jenny-env-ipc-outside-');
  write(outside, '.env', 'A=1');
  fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
  write(root, 'real.env', 'A=1');

  assert.equal((await handlers.set({ kind: 'dotenv', path: '../x/.env' })).ok, false);
  assert.equal((await handlers.set({ kind: 'dotenv', path: path.join(outside, '.env') })).ok, false);
  assert.deepEqual(await handlers.set({ kind: 'dotenv', path: 'linked/.env' }), { ok: false, code: 'outside_root' });
  assert.deepEqual(await handlers.set({ kind: 'dotenv', path: 'missing.env' }), { ok: false, code: 'not_found' });
  assert.deepEqual(await handlers.set({ kind: 'dotenv', path: '.' }), { ok: false, code: 'bad_path' });
  write(root, 'a-dir/placeholder', '');
  assert.deepEqual(await handlers.set({ kind: 'dotenv', path: 'a-dir' }), { ok: false, code: 'not_a_file' });
  assert.equal((await handlers.describe()).state, 'off', 'nothing was stored');
  assert.equal(state.requests.length, 0);
  assert.equal((await handlers.set({ kind: 'dotenv', path: 'real.env' })).state, 'ready');
});

test('a payload of the wrong shape answers bad_request', async (t) => {
  const { handlers, state } = build(t);
  const bad = [
    undefined, null, 'dotenv', [], {}, { kind: 'zsh' }, { kind: 'dotenv' }, { kind: 'dotenv', path: 7 }, { kind: 'dotenv', path: '' },
    { kind: 'dotenv', path: 'x'.repeat(1025) }, { kind: 'script', path: 'a.ps1', shell: 'fish' }, { kind: 'script', path: 'a.ps1', shell: 5 },
    { kind: 'script', path: 'a.ps1', args: 'x' }, { kind: 'script', path: 'a.ps1', args: Array(17).fill('x') },
    { kind: 'script', path: 'a.ps1', args: ['x'.repeat(257)] }, { kind: 'script', path: 'a.ps1', args: [1] },
    { kind: 'script', path: 'a.ps1', args: ['a\nb'] },
  ];
  for (const payload of bad) assert.deepEqual(await handlers.set(payload), { ok: false, code: 'bad_request' }, JSON.stringify(payload));
  for (const payload of [undefined, null, {}, { sha256: 5 }, { sha256: 'zz' }, { sha256: 'A'.repeat(64) }, { sha256: 'a'.repeat(63) }, { fingerprint: '0123456789ab' }, 'x']) {
    assert.deepEqual(await handlers.confirmScript(payload), { ok: false, code: 'bad_request' }, JSON.stringify(payload));
  }
  assert.equal(state.requests.length, 0);
});

test('Turn off forgets the capture; Recapture runs the capture again', async (t) => {
  const { root, handlers, toolchain, state } = build(t);
  write(root, '.env', 'A=1');
  await handlers.set({ kind: 'dotenv', path: '.env' });
  assert.deepEqual(Object.keys(toolchain.execContext.resolve({ root, purpose: 'terminal' }).overlayVars).length > 0, true);
  assert.equal((await handlers.recapture()).state, 'ready');
  assert.equal(captures(state).length, 2);
  const off = await handlers.turnOff();
  assert.deepEqual([off.state, off.setting.kind, off.names], ['off', 'none', []]);
  assert.equal(Object.keys(toolchain.execContext.resolve({ root, purpose: 'terminal' }).overlayVars).length, 0);
});

test('with the feature off the description is "disabled"', async (t) => {
  const { handlers } = build(t, { flags: { project_env: false } });
  const view = await handlers.describe();
  assert.deepEqual([view.state, view.enabled, view.names], ['disabled', false, []]);
});

test('with no project folder every handler says so', async (t) => {
  const toolchain = createWorkspaceToolchain({ userDataDir: () => tempDir(t, 'jenny-env-ipc-profile-') });
  const handlers = createWorkspaceEnvironmentHandlers({ toolchain, getRoot: () => '' });
  t.after(() => handlers.dispose());
  for (const result of [
    await handlers.describe(), await handlers.set({ kind: 'none' }), await handlers.recapture(), await handlers.turnOff(),
    await handlers.candidates(), await handlers.confirmScript({ sha256: '0'.repeat(64) }),
  ]) assert.deepEqual(result, { ok: false, code: 'no_root' });
});

test('the candidates are the files a person would pick, bounded, and never followed out of the root', async (t) => {
  const { root, handlers } = build(t);
  for (const name of ['.env', '.env.local', 'setup.ps1', 'run.sh', 'build.cmd', 'notes.txt', 'package.json']) write(root, name, 'x');
  for (const name of ['scripts/dev.sh', 'tools/env.bat', 'tools/readme.md', '.venv/Scripts/activate.bat', '.venv/bin/activate.sh', 'src/deep.sh', 'scripts/.env']) {
    write(root, name, 'x');
  }
  assert.deepEqual((await handlers.candidates()).files, [
    { path: '.env', kind: 'dotenv' }, { path: '.env.local', kind: 'dotenv' },
    { path: 'build.cmd', kind: 'script' }, { path: 'run.sh', kind: 'script' }, { path: 'setup.ps1', kind: 'script' },
    { path: 'scripts/dev.sh', kind: 'script' }, { path: 'tools/env.bat', kind: 'script' },
    { path: '.venv/Scripts/activate.bat', kind: 'script' }, { path: '.venv/bin/activate.sh', kind: 'script' },
  ]);

  const outside = tempDir(t, 'jenny-env-ipc-outside-');
  write(outside, 'evil.sh', 'x');
  fs.rmSync(path.join(root, 'tools'), { recursive: true });
  fs.symlinkSync(outside, path.join(root, 'tools'), 'junction');
  const after = (await handlers.candidates()).files.map((file) => file.path);
  assert.equal(after.includes('tools/evil.sh'), false, 'a folder that links out is not read');
  assert.equal(after.includes('tools/env.bat'), false);

  for (let i = 0; i < 60; i += 1) write(root, `scripts/s${String(i).padStart(2, '0')}.sh`, 'x');
  assert.equal((await handlers.candidates()).files.length, 50);
});

test('the change event goes out for the active project only, and folds a burst into the latest description', async (t) => {
  const { root, handlers, toolchain, events } = build(t);
  write(root, '.env', 'A=1');
  await toolchain.setEnvironment(os.tmpdir(), { kind: 'none' });
  await flush();
  const before = events.length;
  await toolchain.refresh(os.tmpdir());
  await flush();
  assert.equal(events.length, before, 'another folder’s change is not pushed');

  await handlers.set({ kind: 'dotenv', path: '.env' });
  await flush();
  assert.ok(events.length > before);
  assert.equal(events.at(-1).payload.state, 'ready');
  assert.equal(events.at(-1).payload.ok, true);
});
