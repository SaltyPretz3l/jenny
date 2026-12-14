'use strict';
// new-test-file: new surface, the setup check's IPC

const assert = require('node:assert/strict');
const test = require('node:test');

const { createWorkspaceSetupHandlers, registerWorkspaceSetupIpc } = require('../services/main/ipc-registration/workspace-setup-ipc');
const { createWorkspaceToolchain } = require('../services/main/workspace-toolchain-composition');
const { JENNY_SHELL_BRIDGE_DESCRIPTORS, getBridgeChannel } = require('../services/ipc-contract');
const { FEATURE_FLAG_TABLE } = require('../services/feature-flag-table');
const { TOOL_IDS } = require('../services/workspace-setup-check');

const tool = (id, extra = {}) => ({ id, found: true, where: '/x', version: '1.0', source: 'path', needs: '', uses: false, ...extra });
const answer = (tools, project = { open: true, name: 'app' }) => ({ project, tools });

test('the flag is default on with its kill switch, and the method has a channel', () => {
  const row = FEATURE_FLAG_TABLE.find((entry) => entry.key === 'ide_setup_check');
  assert.deepEqual({ env: row.env, default: row.default }, { env: 'IDE_SETUP_CHECK', default: true });
  assert.ok(getBridgeChannel('workspaceSetup.describe'));
  assert.ok(JENNY_SHELL_BRIDGE_DESCRIPTORS['workspaceSetup.describe']);
});

test('registration puts describe on its channel behind the authorizer', async () => {
  const registered = new Map();
  const ipcMain = { handle: (channel, handler) => registered.set(channel, handler) };
  const handlers = registerWorkspaceSetupIpc(ipcMain, { getRoot: () => '/p', check: async () => answer([tool('node')]) }, () => true);
  assert.deepEqual([...registered.keys()], ['workspace-setup:describe']);
  assert.equal((await handlers.describe()).tools.length, 1);
});

test('the view drops unknown ids, repeats and extras, retypes every field and caps the list', async () => {
  const many = [
    tool('pyright', { where: `/${'w'.repeat(500)}`, version: '1.0 <b>', source: 'weird', needs: 'node', uses: 'yes', found: 1, secret: 'S3CRET' }),
    tool('pyright'),
    tool('mystery'),
    null,
    'text',
    ...TOOL_IDS.map((id) => tool(id)),
  ];
  const handlers = createWorkspaceSetupHandlers({ getRoot: () => '/p', check: async () => answer(many, { open: true, name: `${'n'.repeat(200)}\u0000`, path: '/secret' }) });
  const view = await handlers.describe();
  assert.equal(view.ok, true);
  assert.equal(view.enabled, true);
  assert.ok(view.tools.length <= 14);
  assert.deepEqual(view.tools.map((entry) => entry.id), ['pyright', ...TOOL_IDS.filter((id) => id !== 'pyright')]);
  const [first] = view.tools;
  assert.deepEqual(Object.keys(first).sort(), ['found', 'id', 'needs', 'source', 'uses', 'version', 'where']);
  assert.deepEqual([first.found, first.uses, first.source, first.needs, first.version], [false, false, '', 'node', '1.0b']);
  assert.equal(first.where.length, 260);
  assert.equal(view.project.name.length, 80);
  assert.deepEqual(Object.keys(view.project).sort(), ['name', 'open']);
  assert.equal(JSON.stringify(view).includes('S3CRET'), false);
  assert.equal(JSON.stringify(view).includes('/secret'), false);
});

test('flag off answers disabled and searches nothing', async () => {
  let checks = 0;
  let contexts = 0;
  const handlers = createWorkspaceSetupHandlers({
    toolchain: { setupContext: () => { contexts += 1; return {}; } },
    getRoot: () => '/p',
    isEnabled: () => false,
    check: async () => { checks += 1; return answer([]); },
  });
  assert.deepEqual(await handlers.describe(), { ok: true, enabled: false, project: { open: false, name: '' }, tools: [] });
  assert.deepEqual([checks, contexts], [0, 0]);
  const throwing = createWorkspaceSetupHandlers({ getRoot: () => '/p', isEnabled: () => { throw new Error('boom'); }, check: async () => { checks += 1; return answer([]); } });
  assert.equal((await throwing.describe()).enabled, false);
  assert.equal(checks, 0);
});

test('a failure inside answers unavailable and logs once with no fields', async () => {
  const logs = [];
  const handlers = createWorkspaceSetupHandlers({
    getRoot: () => '/p', logger: (...args) => logs.push(args), check: async () => { throw new Error('/secret/path boom'); },
  });
  assert.deepEqual(await handlers.describe(), { ok: false, code: 'unavailable' });
  assert.deepEqual(logs, [['WARN', 'workspace_setup.describe_failed', {}]]);
  // A later call runs again: nothing is cached.
  assert.deepEqual(await handlers.describe(), { ok: false, code: 'unavailable' });
  assert.equal(logs.length, 2);
});

test('two concurrent calls for the same root run one check, and a later call runs another', async () => {
  let runs = 0;
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  const handlers = createWorkspaceSetupHandlers({
    getRoot: () => '/p',
    check: async () => { runs += 1; await gate; return answer([tool('node')]); },
  });
  const first = handlers.describe();
  const second = handlers.describe();
  release();
  assert.deepEqual(await first, await second);
  assert.equal(runs, 1);
  await handlers.describe({ fresh: true });
  assert.equal(runs, 2);
});

test('different roots are separate runs', async () => {
  const roots = [];
  let active = '/a';
  const handlers = createWorkspaceSetupHandlers({ getRoot: () => active, check: async ({ root }) => { roots.push(root); return answer([]); } });
  const one = handlers.describe();
  active = '/b';
  const two = handlers.describe();
  await Promise.all([one, two]);
  assert.deepEqual(roots, ['/a', '/b']);
});

test('the check gets the holder context for a project, this PC with none, and the active root is never taken from a caller', async () => {
  const seen = [];
  const env = { PATH: '/holder/bin' };
  const toolchain = { setupContext: (root) => ({ env, overrides: { cpp: { program: '/c' } }, adapterOverrides: { gdb: { program: '/g' } }, helperAvailable: () => true, root }) };
  let active = '/p';
  const handlers = createWorkspaceSetupHandlers({ toolchain, getRoot: () => active, platform: 'linux', check: async (options) => { seen.push(options); return answer([], { open: options.root !== '', name: 'app' }); } });
  await handlers.describe();
  assert.equal(seen[0].root, '/p');
  assert.equal(seen[0].env, env);
  assert.deepEqual(seen[0].overrides, { cpp: { program: '/c' } });
  assert.deepEqual(seen[0].adapterOverrides, { gdb: { program: '/g' } });
  assert.equal(seen[0].helperAvailable(), true);
  assert.equal(seen[0].platform, 'linux');
  active = '';
  const view = await handlers.describe();
  assert.equal(seen[1].root, '');
  assert.equal(seen[1].env, process.env);
  assert.deepEqual(view.project, { open: false, name: '' });
  // A holder that throws or has no context still lets the check run.
  const broken = createWorkspaceSetupHandlers({ toolchain: { setupContext: () => { throw new Error('boom'); } }, getRoot: () => '/p', check: async (options) => { seen.push(options); return answer([]); } });
  assert.equal((await broken.describe()).ok, true);
  assert.equal(seen[2].env, process.env);
  assert.deepEqual(seen[2].overrides, {});
});

test('the toolchain holder hands out the check its PATH, the owner programs and whether the helper binary is there', () => {
  const holder = createWorkspaceToolchain({
    baseEnv: { PATH: '/bin', SECRET_TOKEN: 'S3CRET' },
    platform: 'linux',
    languageServerOverrides: () => ({ rust: { program: '/ra' } }),
    debugAdapterOverrides: () => ({ gdb: { program: '/gdb' } }),
    resolveBinary: () => '/build/sidecar/jenny-toolchain',
    createClient: () => { throw new Error('the helper must not start'); },
  });
  const context = holder.setupContext('/p');
  assert.equal(context.env.PATH, '/bin');
  assert.deepEqual(context.overrides, { rust: { program: '/ra' } });
  assert.deepEqual(context.adapterOverrides, { gdb: { program: '/gdb' } });
  assert.equal(context.helperAvailable(), true);
  const missing = createWorkspaceToolchain({ baseEnv: { PATH: '/bin' }, platform: 'linux', resolveBinary: () => null });
  assert.equal(missing.setupContext('').helperAvailable(), false);
});

test('an answer is reused for five seconds for the same root; fresh and a failure always search', async () => {
  let checks = 0;
  let clock = 1000;
  let fail = false;
  let root = '/p';
  const handlers = createWorkspaceSetupHandlers({
    getRoot: () => root,
    now: () => clock,
    check: async () => { checks += 1; if (fail) throw new Error('boom'); return answer([tool('node')]); },
  });
  await handlers.describe();
  await handlers.describe();
  assert.equal(checks, 1);
  await handlers.describe({ fresh: true });
  assert.equal(checks, 2);
  clock += 5000;
  await handlers.describe();
  assert.equal(checks, 3);
  root = '/q';
  await handlers.describe();
  assert.equal(checks, 4);
  fail = true;
  assert.deepEqual(await handlers.describe({ fresh: true }), { ok: false, code: 'unavailable' });
  fail = false;
  assert.equal((await handlers.describe()).ok, true);
  assert.equal(checks, 6);
});

test('"Check again" asks the checker to search again and never joins a run that may be answered from its memo', async () => {
  const seen = [];
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  const handlers = createWorkspaceSetupHandlers({
    getRoot: () => '/p',
    check: async ({ refresh }) => { seen.push(refresh); await gate; return answer([tool('node')]); },
  });
  const plain = handlers.describe();
  const again = handlers.describe({ fresh: true });
  release();
  await Promise.all([plain, again]);
  assert.deepEqual(seen, [false, true]);
  await handlers.describe({ fresh: true });
  assert.deepEqual(seen, [false, true, true]);
});
