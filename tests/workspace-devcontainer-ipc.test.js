'use strict';
// new-test-file: new surface (row 224 Track D): the dev container wiring in the toolchain holder and the workspaceDevcontainer.* IPC handlers

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createToolchainDevcontainer } = require('../services/main/workspace-toolchain-devcontainer');
const {
  createWorkspaceDevcontainerHandlers,
  registerWorkspaceDevcontainerIpc,
} = require('../services/main/ipc-registration/workspace-devcontainer-ipc');
const { JENNY_SHELL_BRIDGE_DESCRIPTORS, getBridgeChannel } = require('../services/ipc-contract');
const { FEATURE_FLAG_TABLE } = require('../services/feature-flag-table');

const SHA = 'a'.repeat(64);
const ID = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
const SECRET = 'S3CRET-VALUE';
const READ = Object.freeze({
  found: true, valid: true, path: '.devcontainer/devcontainer.json', sha256: SHA, name: 'My App', kind: 'image', image: 'node:20',
  workspaceFolder: '/workspaces/app', initializeCommand: 'npm ci', containerCommands: ['postCreateCommand'], mounts: ['source=x,target=/x'],
  runArgs: ['--init'], forwardPorts: [3000], containerEnvNames: ['A_NAME'], remoteEnvNames: [], features: [], privileged: false, capAdd: [], truncated: false,
});

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-devcontainer-ipc-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, '.devcontainer.json'), '{}'); // the service asks the helper only when a config file is there
  return dir;
}

function build(t, { flags = {}, allowed = true, trusted = true, tools = { cli: { program: '/bin/devcontainer', args: [] }, docker: { program: '/bin/docker' } } } = {}) {
  const state = { calls: [], listeners: new Set(), subscribed: 0, trusted, confirmed: [], toolScans: 0, time: 0 };
  const client = {
    request: async (method, params) => {
      state.calls.push({ method, params });
      if (method === 'devcontainer.read') return READ;
      if (method === 'devcontainer.up') return { run: params.run, containerId: ID, remoteUser: 'dev', remoteWorkspaceFolder: '/workspaces/app', configChanged: false };
      if (method === 'devcontainer.down') return { stopped: true };
      throw Object.assign(new Error('unknown_method'), { code: 'unknown_method' });
    },
    onEvent: (listener) => { state.subscribed += 1; state.listeners.add(listener); return () => state.listeners.delete(listener); },
  };
  const trust = {
    check: async () => (state.trusted ? { trusted: true, reason: 'trusted', sha256: SHA } : { trusted: false, reason: 'not_confirmed', sha256: SHA }),
    confirm: async (_root, cls, options) => {
      state.confirmed.push({ cls, ...options });
      if (options.sha256 !== SHA) return { ok: false, code: 'hash_mismatch' };
      state.trusted = true;
      return { ok: true };
    },
  };
  const devcontainer = createToolchainDevcontainer({
    client, getTrust: () => trust, baseEnv: { PATH: '/bin', OPENAI_API_KEY: SECRET, JENNY_X: '1' }, platform: process.platform,
    featureFlags: () => flags, allowed: () => allowed, userDataDir: () => '/profile',
    findTools: () => { state.toolScans += 1; return tools; }, now: () => state.time,
  });
  const roots = { active: tempDir(t) };
  const events = [];
  const handlers = createWorkspaceDevcontainerHandlers({
    toolchain: { devcontainer }, getRoot: () => roots.active, sendEvent: (methodPath, payload) => events.push({ methodPath, payload }),
  });
  t.after(async () => { handlers.dispose(); await devcontainer.shutdown(); });
  return { state, devcontainer, handlers, roots, events };
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 20); });

test('the flag is default on with its kill switch, and every method has a channel', () => {
  const row = FEATURE_FLAG_TABLE.find((entry) => entry.key === 'devcontainer');
  assert.deepEqual({ env: row.env, default: row.default }, { env: 'DEVCONTAINER', default: true });
  for (const name of ['describe', 'open', 'close', 'cancel', 'confirmTrust', 'log', 'onChange', 'onLog']) {
    assert.ok(getBridgeChannel(`workspaceDevcontainer.${name}`), name);
    assert.ok(JENNY_SHELL_BRIDGE_DESCRIPTORS[`workspaceDevcontainer.${name}`], name);
  }
});

test('registration puts each handler on its channel behind the authorizer', (t) => {
  const { devcontainer, roots } = build(t);
  const registered = new Map();
  const ipcMain = { handle: (channel, handler) => registered.set(channel, handler) };
  const handlers = registerWorkspaceDevcontainerIpc(ipcMain, { toolchain: { devcontainer }, getRoot: () => roots.active }, () => true);
  t.after(() => handlers.dispose());
  assert.deepEqual([...registered.keys()].sort(), ['describe', 'open', 'close', 'cancel', 'confirm-trust', 'log'].map((name) => `workspace-devcontainer:${name}`).sort());
});

test('the view lists what the prompt must show and never a value or a path on this PC', async (t) => {
  const { handlers, roots, state } = build(t, { trusted: false });
  const view = await handlers.describe();
  assert.equal(view.ok, true);
  assert.deepEqual([view.enabled, view.available, view.state, view.trust.trusted], [true, true, 'closed', false]);
  assert.deepEqual([view.config.initializeCommand, view.config.containerCommands, view.config.mounts, view.config.runArgs, view.config.image],
    ['npm ci', ['postCreateCommand'], ['source=x,target=/x'], ['--init'], 'node:20']);
  assert.deepEqual(view.config.containerEnvNames, ['A_NAME']);
  const text = JSON.stringify(view);
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes(roots.active), false);
  // Nothing was started, and the helper's events were subscribed to only once something was asked.
  assert.deepEqual(state.calls.map((call) => call.method), ['devcontainer.read']);
  assert.equal(state.subscribed, 1);
});

test('open is refused until the config the prompt showed is confirmed; other bytes are refused', async (t) => {
  const { handlers, state, events } = build(t, { trusted: false });
  assert.equal((await handlers.open()).code, 'needs_trust');
  assert.equal(state.calls.some((call) => call.method === 'devcontainer.up'), false);
  assert.deepEqual(await handlers.confirmTrust({ sha256: 'short' }), { ok: false, code: 'bad_request' });
  assert.equal((await handlers.confirmTrust({ sha256: 'b'.repeat(64) })).code, 'hash_mismatch');
  assert.equal((await handlers.confirmTrust({ sha256: SHA })).trust.trusted, true);
  assert.deepEqual(state.confirmed.at(-1), { cls: 'dev_container', path: '.devcontainer/devcontainer.json', sha256: SHA });
  const opened = await handlers.open({ rebuild: false });
  assert.deepEqual([opened.ok, opened.state, opened.container.name, opened.container.id], [true, 'open', 'My App', ID.slice(0, 12)]);
  const up = state.calls.find((call) => call.method === 'devcontainer.up').params;
  assert.deepEqual(up.env, { PATH: '/bin' }, 'the CLI gets the scrubbed base: no Jenny variable, no provider key');
  await settle();
  assert.ok(events.some((event) => event.methodPath === 'workspaceDevcontainer.onChange' && event.payload.state === 'open'));
  assert.deepEqual(await handlers.open('x'), { ok: false, code: 'bad_request' });
  assert.equal((await handlers.close()).state, 'closed');
  assert.equal(state.calls.filter((call) => call.method === 'devcontainer.down').length, 1);
});

test('a log line reaches the renderer for the active project only, and the kept lines are readable', async (t) => {
  const { handlers, state, events, roots, devcontainer } = build(t);
  await handlers.open();
  const run = state.calls.find((call) => call.method === 'devcontainer.up').params.run;
  for (const listener of [...state.listeners]) listener({ event: 'devcontainer.log', params: { run, text: 'Step 1/3' } });
  assert.deepEqual(events.filter((event) => event.methodPath === 'workspaceDevcontainer.onLog').map((event) => event.payload), [{ text: 'Step 1/3' }]);
  assert.deepEqual(await handlers.log(), { ok: true, lines: ['Step 1/3'] });
  const held = roots.active;
  roots.active = tempDir(t);
  for (const listener of [...state.listeners]) listener({ event: 'devcontainer.log', params: { run, text: 'Step 2/3' } });
  assert.equal(events.filter((event) => event.methodPath === 'workspaceDevcontainer.onLog').length, 1);
  // The Workspace moved to another project: the container held for the first one is stopped.
  assert.ok(devcontainer.current(held));
  await devcontainer.keepRoot(held);
  assert.ok(devcontainer.current(held), 'the same project keeps it');
  await devcontainer.keepRoot(roots.active);
  assert.equal(devcontainer.current(held), null);
  assert.equal(state.calls.at(-1).method, 'devcontainer.down');
});

test('off by the flag or on a server host: one fixed view, no helper call', async (t) => {
  for (const options of [{ flags: { devcontainer: false } }, { allowed: false }]) {
    const { handlers, state } = build(t, options);
    const view = await handlers.describe();
    assert.deepEqual([view.ok, view.enabled, view.reason, view.config], [true, false, 'disabled', null]);
    assert.deepEqual(await handlers.open(), { ok: false, code: 'disabled' });
    assert.deepEqual(state.calls, []);
    assert.equal(state.subscribed, 0);
  }
});

test('a missing CLI or Docker is a reason, and the PATH scan is kept for a few seconds', async (t) => {
  const { handlers, state } = build(t, { tools: { cli: null, docker: { program: '/bin/docker' } } });
  assert.deepEqual([(await handlers.describe()).available, (await handlers.describe()).reason], [false, 'no_cli']);
  assert.equal(state.toolScans, 1);
  state.time = 6000;
  await handlers.describe();
  assert.equal(state.toolScans, 2);
  assert.equal((await handlers.open()).code, 'no_cli');
});

test('no project open answers no_root', async (t) => {
  const { handlers, roots } = build(t);
  roots.active = '';
  for (const call of [handlers.describe, handlers.open, handlers.close, handlers.cancel, handlers.log]) {
    assert.deepEqual(await call(), { ok: false, code: 'no_root' });
  }
});

test('toolsFor hands a host the open container\'s exec, wrapper and path mapper, and null on this PC', async (t) => {
  const { devcontainer, handlers, roots, state } = build(t);
  assert.equal(devcontainer.toolsFor({ location: 'host' }, roots.active), null);
  await handlers.open();
  const context = { location: 'devcontainer', env: { PATH: '/bin' }, cwd: roots.active, container: { name: 'My App', workspaceFolder: '/workspaces/app' }, wrapSpawn: (file) => ({ file: 'cli', args: [file] }) };
  const tools = devcontainer.toolsFor(context, roots.active);
  assert.equal(tools.paths.toContainer(path.join(roots.active, 'a.c')), '/workspaces/app/a.c');
  assert.deepEqual(tools.wrapSpawn('clangd'), { file: 'cli', args: ['clangd'] });
  assert.deepEqual(await tools.exec(['--version']), { ok: false, code: 'bad_command' }, 'a command is never an option of the CLI');
  assert.equal(state.calls.some((call) => call.method === 'devcontainer.exec'), false);
});

test('commandContainer is the exec prefix for an agent command, and null unless a container is open and the resolver says so', async (t) => {
  const { devcontainer, handlers, roots } = build(t);
  const inside = { location: 'devcontainer', cwd: roots.active, container: { workspaceFolder: '/workspaces/app' }, wrapSpawn: (file) => ({ file: 'cli', args: ['exec', '--remote-env', 'A=1', file] }) };
  let resolves = 0;
  const resolverFor = (context) => ({ resolve: () => { resolves += 1; return context; } });
  assert.equal(devcontainer.commandContainer(resolverFor(inside), roots.active), null, 'nothing is open');
  assert.equal(resolves, 0);
  await handlers.open();
  assert.deepEqual(devcontainer.commandContainer(resolverFor(inside), roots.active),
    { program: 'cli', args: ['exec', '--remote-env', 'A=1'], root: roots.active, folder: '/workspaces/app' });
  assert.equal(devcontainer.commandContainer(resolverFor({ location: 'host' }), roots.active), null, 'the owner\'s setting is off');
});

test('a container that finished opening after the Workspace left its project is closed again', async (t) => {
  const { devcontainer, roots, state } = build(t);
  const first = roots.active;
  const opening = devcontainer.open(first);
  await devcontainer.keepRoot(tempDir(t));
  assert.deepEqual(await opening, { ok: false, code: 'cancelled' });
  assert.equal(devcontainer.current(first), null);
  assert.equal(state.calls.filter((call) => call.method === 'devcontainer.down').length, 1);
});
