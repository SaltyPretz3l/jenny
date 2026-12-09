// new-test-file: the workspaceTargets.* IPC handlers (row 224 slice B5), a new main-process surface.
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createWorkspaceTargetsHandlers,
  registerWorkspaceTargetsIpc,
} = require('../services/main/ipc-registration/workspace-targets-ipc');
const { JENNY_SHELL_BRIDGE_DESCRIPTORS } = require('../services/ipc-contract');

const ROOT = 'C:\\Users\\owner\\proj';
const SECRET = 'S3CRET-VALUE';

function target(overrides = {}) {
  return {
    id: 'cargo:Cargo.toml:demo:build', label: 'demo', kind: 'build', cwd: '.', source: 'cargo', file: 'Cargo.toml',
    argv: ['cargo', 'build', '-p', 'demo'], ...overrides,
  };
}

// A toolchain stand-in: discovery answers what the test put in `reply`; expandTarget
// mirrors workspace-targets.expand closely enough (absolute cwd, null when told to).
function fakeToolchain(state) {
  return {
    isEnabled: () => state.enabled !== false,
    discoverTargets: async (root) => {
      state.discovered.push(root);
      if (state.enabled === false) return { ok: false, code: 'disabled' };
      return state.reply;
    },
    expandTarget: (root, item) => {
      if (state.unusable?.has(item.id)) return null;
      const out = { ...item, cwd: item.cwd === '.' ? root : `${root}\\${item.cwd.replace(/\//g, '\\')}`, envRefs: [] };
      return out;
    },
    prepareConfigure: async (root, item) => {
      state.prepared.push({ root, id: item.id });
      if (state.prepare === 'hang') return new Promise(() => {});
      if (state.prepare === 'throw') throw new Error('boom');
      return { ok: false, code: 'tool_missing' };
    },
    execContext: { resolve: ({ root, purpose }) => { state.resolved.push({ root, purpose }); return { env: { PORT: '3000', TOKEN: SECRET } }; } },
  };
}

function build({ reply, platform = 'win32', root = ROOT, ...rest } = {}) {
  const state = {
    enabled: true, discovered: [], prepared: [], resolved: [], started: [], logs: [],
    reply: reply || { ok: true, targets: [target()], sources: [], truncated: false }, ...rest,
  };
  let activeRoot = root;
  const runTaskService = {
    startResolved: async (request) => {
      state.started.push(request);
      return state.startAnswer || { ok: true, taskId: `${request.slot}-1`, slot: request.slot, cwd: request.cwd || root };
    },
  };
  const handlers = createWorkspaceTargetsHandlers({
    toolchain: fakeToolchain(state),
    getRoot: () => activeRoot,
    runTaskService,
    logger: (level, event, fields) => state.logs.push({ level, event, fields }),
    platform,
    prepareTimeoutMs: 20,
  });
  return { state, handlers, setRoot: (next) => { activeRoot = next; } };
}

test('the descriptors name one channel per handler', () => {
  assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS['workspaceTargets.list'], { kind: 'invoke', channel: 'workspace-targets:list' });
  assert.deepEqual(JENNY_SHELL_BRIDGE_DESCRIPTORS['workspaceTargets.start'], { kind: 'invoke', channel: 'workspace-targets:start' });
});

test('list: no root, switched off and a helper failure answer short codes', async () => {
  const none = build({ root: '' });
  assert.deepEqual(await none.handlers.list(), { ok: false, code: 'no_root' });
  const off = build({ enabled: false });
  assert.deepEqual(await off.handlers.list(), { ok: false, code: 'disabled' });
  const broken = build({ reply: { ok: false, code: 'helper_unavailable' } });
  assert.deepEqual(await broken.handlers.list(), { ok: false, code: 'helper_unavailable' });
});

test('list: targets carry no path, cwd or env, and a target that cannot run is marked', async () => {
  const reply = {
    ok: true,
    truncated: false,
    sources: [{ source: 'cargo', file: 'Cargo.toml', status: 'ok' }],
    targets: [
      target({ env: { TOKEN: SECRET }, cwd: 'crates/demo', problemMatcher: 'rustc' }),
      target({ id: 'npm:package.json:dev', label: 'dev', kind: 'run', source: 'npm', file: 'package.json', argv: undefined, command: 'npm run dev', dependsOn: ['build'] }),
      target({ id: 'quote', label: 'quote', argv: ['echo', 'say "hi"'] }),
      target({ id: 'gone', label: 'gone' }),
    ],
  };
  const { handlers } = build({ reply, unusable: new Set(['gone']) });
  const result = await handlers.list();
  assert.equal(result.ok, true);
  assert.deepEqual(result.targets[0], {
    id: 'cargo:Cargo.toml:demo:build', label: 'demo', kind: 'build', source: 'cargo', file: 'Cargo.toml',
    display: 'cargo build -p demo', dependsOn: [], runnable: true, debuggable: false,
  });
  assert.deepEqual(result.targets[1].dependsOn, ['build']);
  assert.equal(result.targets[1].debuggable, false, 'an npm script is not offered to the debugger');
  assert.equal(result.targets[1].display, 'npm run dev');
  assert.equal(result.targets[2].runnable, false, 'a double quote cannot be passed to PowerShell');
  assert.equal(result.targets[3].runnable, false, 'expand said no');
  const text = JSON.stringify(result);
  assert.ok(!text.includes(SECRET), 'no env value');
  assert.ok(!text.includes('TOKEN'), 'no env name');
  assert.ok(!text.includes(ROOT.replace(/\\/g, '\\\\')) && !text.includes('Users'), 'no absolute path');
  assert.ok(!text.includes('cwd') && !text.includes('crates/demo'), 'no working folder');
});

test('list: skipped entries are capped at 20 with the full count', async () => {
  const sources = [{ source: 'npm', file: 'package.json', status: 'ok' }];
  for (let index = 0; index < 25; index += 1) {
    sources.push({ source: 'vscode-tasks', file: '.vscode/tasks.json', status: index % 2 ? 'skipped' : 'error', reason: index % 2 ? 'needs_arguments' : 'parse_error', name: `t${index}` });
  }
  const { handlers } = build({ reply: { ok: true, targets: [], sources, truncated: true } });
  const result = await handlers.list();
  assert.equal(result.skipped.length, 20);
  assert.equal(result.skippedCount, 25);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.skipped[0], { source: 'vscode-tasks', file: '.vscode/tasks.json', reason: 'parse_error', name: 't0' });
});

test('start: the slot follows the kind and the argv is quoted for the shell', async () => {
  const reply = {
    ok: true, sources: [], truncated: false,
    targets: [
      target(),
      target({ id: 'run', label: 'serve', kind: 'run', argv: ['cargo', 'run'], problemMatcher: 'rustc' }),
      target({ id: 'test', label: 'tests', kind: 'test', argv: ['cargo', 'test'] }),
      target({ id: 'conf', label: 'conf', kind: 'configure', source: 'cmake-presets', file: 'CMakePresets.json', argv: ['cmake', '--preset', 'dev'] }),
    ],
  };
  const { state, handlers } = build({ reply });
  const build1 = await handlers.start({ id: 'cargo:Cargo.toml:demo:build' });
  assert.equal(build1.ok, true);
  assert.equal(build1.slot, 'build');
  assert.equal(build1.id, 'cargo:Cargo.toml:demo:build');
  assert.equal(build1.display, 'cargo build -p demo');
  assert.equal(state.started[0].command, "& 'cargo' 'build' '-p' 'demo'");
  assert.equal(state.started[0].label, 'demo');
  assert.equal(state.started[0].cwd, ROOT);
  const run = await handlers.start({ id: 'run' });
  assert.equal(run.slot, 'run');
  assert.equal(run.problemMatcher, 'rustc');
  assert.equal((await handlers.start({ id: 'test' })).slot, 'run');
  assert.equal((await handlers.start({ id: 'conf' })).slot, 'build');
  assert.deepEqual(state.discovered, [ROOT], 'one discovery, kept for the next starts');
});

test('start: an unknown id, an unusable target and an unquotable argv start nothing', async () => {
  const reply = {
    ok: true, sources: [], truncated: false,
    targets: [target({ id: 'gone' }), target({ id: 'quote', argv: ['echo', 'a"b'] })],
  };
  const { state, handlers } = build({ reply, unusable: new Set(['gone']) });
  const unknown = await handlers.start({ id: 'nope' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'unknown_target');
  assert.equal(typeof unknown.message, 'string');
  assert.equal((await handlers.start({ id: 'gone' })).code, 'target_unusable');
  assert.equal((await handlers.start({ id: 'quote' })).code, 'unquotable');
  assert.equal((await handlers.start({})).code, 'bad_request');
  assert.equal((await handlers.start({ id: 5 })).code, 'bad_request');
  assert.equal(state.started.length, 0);
});

test('start: ${env:NAME} stays a reference in the command; its value goes only into the target env', async () => {
  const reply = {
    ok: true, sources: [], truncated: false,
    targets: [
      target({ id: 'a', argv: ['serve', '--port', '${env:PORT}'], env: { MODE: 'p${env:PORT}', BAD_NAME_JENNY: 'x' } }),
      target({ id: 'b', argv: undefined, command: 'serve --port ${env:PORT}' }),
    ],
  };
  const { state, handlers } = build({ reply });
  await handlers.start({ id: 'a' });
  assert.equal(state.started[0].command, "& 'serve' '--port' ('' + ${env:PORT})");
  assert.deepEqual(state.started[0].extraEnv, { MODE: 'p3000', BAD_NAME_JENNY: 'x' });
  assert.deepEqual(state.resolved[0], { root: ROOT, purpose: 'run-task' });
  await handlers.start({ id: 'b' });
  assert.equal(state.started[1].command, 'serve --port ${env:PORT}', 'a shell line is passed as written');
  assert.equal(state.resolved.length, 1, 'no environment is read for a target with none of its own');
  assert.ok(!JSON.stringify(state.started.map((call) => call.command)).includes('3000'));
});

test('start: only a CMake preset configure target is prepared, and it still starts when preparing fails or hangs', async () => {
  const reply = {
    ok: true, sources: [], truncated: false,
    targets: [
      target({ id: 'conf', kind: 'configure', source: 'cmake-presets', file: 'CMakePresets.json', argv: ['cmake', '--preset', 'dev'] }),
      target({ id: 'task-conf', kind: 'configure', source: 'vscode-tasks', file: '.vscode/tasks.json', argv: ['cmake', '-S', '.'] }),
    ],
  };
  const failing = build({ reply });
  const result = await failing.handlers.start({ id: 'conf' });
  assert.equal(result.ok, true);
  assert.deepEqual(failing.state.prepared, [{ root: ROOT, id: 'conf' }]);
  assert.equal(failing.state.started[0].extraEnv.CMAKE_EXPORT_COMPILE_COMMANDS, 'ON');
  await failing.handlers.start({ id: 'task-conf' });
  assert.equal(failing.state.prepared.length, 1, 'a configure task from tasks.json is not prepared');
  assert.equal(failing.state.started[1].extraEnv.CMAKE_EXPORT_COMPILE_COMMANDS, undefined);

  const hanging = build({ reply, prepare: 'hang' });
  assert.equal((await hanging.handlers.start({ id: 'conf' })).ok, true, 'the 5 s bound (20 ms here) lets it start');
  const throwing = build({ reply, prepare: 'throw' });
  assert.equal((await throwing.handlers.start({ id: 'conf' })).ok, true);
});

test('start: a refusal from the run-task service is passed on with the target named', async () => {
  const { state, handlers } = build();
  state.startAnswer = { ok: false, code: 'CMP-TERMINAL-0003', message: 'A build is already running.' };
  const result = await handlers.start({ id: 'cargo:Cargo.toml:demo:build' });
  assert.equal(result.ok, false);
  assert.equal(result.message, 'A build is already running.');
  assert.equal(result.label, 'demo');
});

test('the kept discovery belongs to one root and a root change drops it', async () => {
  const { state, handlers, setRoot } = build();
  await handlers.list();
  await handlers.start({ id: 'cargo:Cargo.toml:demo:build' });
  assert.equal(state.discovered.length, 1);
  setRoot('C:\\other');
  await handlers.start({ id: 'cargo:Cargo.toml:demo:build' });
  assert.deepEqual(state.discovered, [ROOT, 'C:\\other']);
  setRoot('');
  assert.equal((await handlers.start({ id: 'cargo:Cargo.toml:demo:build' })).code, 'no_root');
});

test('log lines carry codes, kinds and counts only: never the command, a path or a value', async () => {
  const reply = {
    ok: true, sources: [], truncated: false,
    targets: [target({ id: 'conf', kind: 'configure', source: 'cmake-presets', file: 'CMakePresets.json', argv: ['cmake', '--preset', '${env:TOKEN}'] })],
  };
  const { state, handlers } = build({ reply });
  await handlers.list();
  await handlers.start({ id: 'conf' });
  await handlers.start({ id: 'missing' });
  assert.ok(state.logs.length >= 2);
  const text = JSON.stringify(state.logs);
  for (const leak of ['cmake', '--preset', SECRET, 'TOKEN', 'Users', 'proj', 'CMakePresets']) {
    assert.ok(!text.includes(leak), `log text holds ${leak}`);
  }
});

test('registration puts both handlers on their channels behind the authorizer', async () => {
  const { state } = build();
  const handlers = new Map();
  const ipcMain = { handle: (channel, handler) => handlers.set(channel, handler) };
  registerWorkspaceTargetsIpc(ipcMain, {
    toolchain: fakeToolchain(state), getRoot: () => ROOT, runTaskService: { startResolved: async () => ({ ok: true }) },
  }, { authorize: () => true });
  assert.deepEqual([...handlers.keys()].sort(), ['workspace-targets:list', 'workspace-targets:start']);
  assert.equal((await handlers.get('workspace-targets:list')({})).ok, true);
});
