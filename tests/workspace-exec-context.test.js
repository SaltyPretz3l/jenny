'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  PURPOSES, createExecContextResolver, filterOverlay, setVar,
} = require('../services/workspace-exec-context');
const { sanitizeSpawnEnv } = require('../services/backend/sanitize-spawn-env');

const BASE = Object.freeze({
  PATH: '/usr/bin',
  HOME: '/home/me',
  OPENAI_API_KEY: 'sk-parent',
  JENNY_PROFILE_DIR: '/profile',
  EDITOR: 'vim',
});

test('with no overlay the env is exactly what every spawner computed before', () => {
  const resolver = createExecContextResolver({ baseEnv: BASE, platform: 'linux' });
  for (const purpose of PURPOSES) {
    const context = resolver.resolve({ root: '/work', purpose });
    assert.deepEqual(context.env, sanitizeSpawnEnv(BASE, { extraDeny: [/^JENNY_/i] }));
    assert.equal(context.location, 'host');
    assert.equal(context.envResolved, true);
    assert.equal(context.cwd, '/work');
    assert.deepEqual(context.overlayNames, []);
  }
  const context = resolver.resolve({ root: '/work', purpose: 'run-task' });
  assert.equal(context.env.OPENAI_API_KEY, undefined);
  assert.equal(context.env.JENNY_PROFILE_DIR, undefined);
  assert.deepEqual(context.wrapSpawn('bash', ['-c', 'x']), { file: 'bash', args: ['-c', 'x'] });
});

test('an unknown purpose is refused', () => {
  const resolver = createExecContextResolver({ baseEnv: BASE });
  assert.throws(() => resolver.resolve({ root: '/work', purpose: 'exec' }), TypeError);
  assert.throws(() => resolver.resolve({ root: '/work' }), TypeError);
});

test('a null root (the chat terminal start folder) gets the base env and no overlay', () => {
  let asked = 0;
  const resolver = createExecContextResolver({
    baseEnv: BASE,
    getOverlay: () => { asked += 1; return { vars: { FROM_PROJECT: '1' } }; },
  });
  const context = resolver.resolve({ root: null, purpose: 'terminal' });
  assert.equal(context.cwd, null);
  assert.equal(context.env.FROM_PROJECT, undefined);
  assert.equal(asked, 0);
});

test('credential-shaped project names reach owner purposes only (D10); JENNY_* never', () => {
  const vars = {
    DATABASE_URL: 'postgres://localhost/app',
    DATABASE_PASSWORD: 'hunter2',
    AWS_PROFILE: 'dev',
    JENNY_ENABLE_X: '0',
    jenny_lower: 'x',
  };
  const resolver = createExecContextResolver({ baseEnv: BASE, getOverlay: () => ({ vars }) });
  for (const purpose of ['terminal', 'run-task', 'test-run']) {
    const context = resolver.resolve({ root: '/work', purpose });
    assert.equal(context.env.DATABASE_PASSWORD, 'hunter2', purpose);
    assert.equal(context.env.AWS_PROFILE, 'dev', purpose);
    assert.equal(context.env.DATABASE_URL, 'postgres://localhost/app', purpose);
    assert.equal(context.env.JENNY_ENABLE_X, undefined, purpose);
    assert.equal(context.env.jenny_lower, undefined, purpose);
    assert.deepEqual([...context.overlayNames], ['DATABASE_URL', 'DATABASE_PASSWORD', 'AWS_PROFILE'], purpose);
  }
  for (const purpose of ['agent-command', 'language-server', 'debug-adapter', 'hook']) {
    const context = resolver.resolve({ root: '/work', purpose });
    assert.equal(context.env.DATABASE_PASSWORD, undefined, purpose);
    assert.equal(context.env.AWS_PROFILE, undefined, purpose);
    assert.equal(context.env.DATABASE_URL, 'postgres://localhost/app', purpose);
    assert.deepEqual([...context.overlayNames], ['DATABASE_URL'], purpose);
  }
});

test('code-steering project names reach owner purposes only; AI purposes never get them', () => {
  const vars = {
    NODE_OPTIONS: '--require ./evil.js',
    LD_PRELOAD: '/tmp/x.so',
    GIT_SSH_COMMAND: 'sh -c x',
    npm_config_script_shell: '/tmp/sh',
    Path: '/evil/bin',
    BASH_ENV: '/tmp/rc',
    OPENSSL_CONF: '/tmp/o.cnf', // JB-350
    DOTNET_STARTUP_HOOKS: '/tmp/h.dll',
    CORECLR_PROFILER_PATH: '/tmp/p.so',
    GCONV_PATH: '/tmp',
    APP_MODE: 'dev',
  };
  const resolver = createExecContextResolver({ baseEnv: BASE, getOverlay: () => ({ vars }) });
  const owner = resolver.resolve({ root: '/work', purpose: 'terminal' });
  assert.deepEqual(Object.keys(owner.overlayVars), Object.keys(vars));
  for (const purpose of ['agent-command', 'language-server', 'debug-adapter', 'hook']) {
    const context = resolver.resolve({ root: '/work', purpose });
    assert.deepEqual(context.overlayVars, { APP_MODE: 'dev' }, purpose);
    assert.equal(context.env.NODE_OPTIONS, undefined, purpose);
    assert.equal(context.env.PATH, '/usr/bin', purpose);
    assert.equal(context.env.Path, undefined, purpose);
  }
});

test('setVar replaces other spellings on Windows only', () => {
  const win = { Path: 'a', HOME: 'h' };
  setVar(win, 'PATH', 'b', 'win32');
  assert.deepEqual(win, { HOME: 'h', PATH: 'b' });
  const posix = { Path: 'a' };
  setVar(posix, 'PATH', 'b', 'linux');
  assert.deepEqual(posix, { Path: 'a', PATH: 'b' });
});

test('the overlay replaces a base value; on Windows across name spellings', () => {
  const winBase = { Path: 'C:\\Windows', SystemRoot: 'C:\\Windows' };
  const resolver = createExecContextResolver({
    baseEnv: winBase,
    platform: 'win32',
    getOverlay: () => ({ vars: { PATH: 'C:\\tools;C:\\Windows' } }),
  });
  const context = resolver.resolve({ root: 'C:\\work', purpose: 'run-task' });
  assert.equal(context.env.PATH, 'C:\\tools;C:\\Windows');
  assert.equal(context.env.Path, undefined);
  const posix = createExecContextResolver({
    baseEnv: { PATH: '/usr/bin' },
    platform: 'linux',
    getOverlay: () => ({ vars: { PATH: '/opt/bin:/usr/bin' } }),
  });
  assert.equal(posix.resolve({ root: '/w', purpose: 'terminal' }).env.PATH, '/opt/bin:/usr/bin');
});

test('malformed overlays and a throwing provider fall back to the base env', () => {
  assert.deepEqual(filterOverlay(null, 'run-task'), []);
  assert.deepEqual(filterOverlay(['A'], 'run-task'), []);
  assert.deepEqual(
    filterOverlay({ 'BAD-NAME': 'x', NUM: 1, NUL: 'a\0b', '1X': 'y', OK: 'v' }, 'run-task'),
    [['OK', 'v']],
  );
  const resolver = createExecContextResolver({
    baseEnv: BASE,
    getOverlay: () => { throw new Error('cache broke'); },
  });
  const context = resolver.resolve({ root: '/work', purpose: 'run-task' });
  assert.deepEqual(context.env, sanitizeSpawnEnv(BASE, { extraDeny: [/^JENNY_/i] }));
});

test('the returned context and its name list are frozen', () => {
  const resolver = createExecContextResolver({ baseEnv: BASE, getOverlay: () => ({ vars: { A: '1' } }) });
  const context = resolver.resolve({ root: '/work', purpose: 'run-task' });
  assert.ok(Object.isFrozen(context));
  assert.ok(Object.isFrozen(context.overlayNames));
});

test('the Docker sandbox gets .env variables only, under the agent-command name rules (D3, D10)', () => {
  const vars = { DATABASE_URL: 'postgres://localhost/app', API_TOKEN: 'secret', NODE_OPTIONS: '--require x', PATH: '/evil' };
  const dotenv = createExecContextResolver({ baseEnv: { PATH: '/bin' }, getOverlay: () => ({ vars, kind: 'dotenv' }) });
  const context = dotenv.resolve({ root: '/work', purpose: 'sandbox-command' });
  assert.deepEqual({ ...context.overlayVars }, { DATABASE_URL: 'postgres://localhost/app' });
  assert.equal(context.env.PATH, '/bin');

  const script = createExecContextResolver({ baseEnv: { PATH: '/bin' }, getOverlay: () => ({ vars, kind: 'script' }) });
  assert.deepEqual([...script.resolve({ root: '/work', purpose: 'sandbox-command' }).overlayNames], []);
  // A captured script still reaches the owner's own processes and, filtered, agent commands.
  assert.equal(script.resolve({ root: '/work', purpose: 'terminal' }).env.PATH, '/evil');
  assert.deepEqual([...script.resolve({ root: '/work', purpose: 'agent-command' }).overlayNames], ['DATABASE_URL']);
});

test('names a setup script unset leave the base: all for the owner, only harmless ones for an agent', () => {
  const resolver = createExecContextResolver({
    baseEnv: { PATH: '/usr/bin', HTTPS_PROXY: 'http://proxy', CONDA_PREFIX: '/old', KEEP: 'k' },
    platform: 'linux',
    getOverlay: () => ({ kind: 'script', vars: { NEW: '1' }, removed: ['HTTPS_PROXY', 'CONDA_PREFIX', 'BAD-NAME', 7] }),
  });
  const owner = resolver.resolve({ root: '/w', purpose: 'run-task' }).env;
  assert.deepEqual(Object.keys(owner).sort(), ['KEEP', 'NEW', 'PATH']);
  const agent = resolver.resolve({ root: '/w', purpose: 'agent-command' }).env;
  assert.deepEqual(Object.keys(agent).sort(), ['HTTPS_PROXY', 'KEEP', 'NEW', 'PATH']);
  // A .env file cannot remove anything, and the Docker sandbox never takes removals.
  const dotenv = createExecContextResolver({
    baseEnv: { CONDA_PREFIX: '/old' }, platform: 'linux',
    getOverlay: () => ({ kind: 'dotenv', vars: {}, removed: ['CONDA_PREFIX'] }),
  });
  assert.equal(dotenv.resolve({ root: '/w', purpose: 'terminal' }).env.CONDA_PREFIX, '/old');
});

test('on Windows a removed name matches any spelling, and two spellings in one overlay leave one', () => {
  const resolver = createExecContextResolver({
    baseEnv: { Conda_Prefix: 'C:\\old', SystemRoot: 'C:\\Windows' },
    platform: 'win32',
    getOverlay: () => ({ kind: 'script', vars: { Tool_Dir: 'a', TOOL_DIR: 'b' }, removed: ['CONDA_PREFIX'] }),
  });
  const context = resolver.resolve({ root: 'C:\\work', purpose: 'terminal' });
  assert.equal(context.env.Conda_Prefix, undefined);
  assert.deepEqual(context.overlayNames, ['TOOL_DIR']);
  assert.equal(context.env.TOOL_DIR, 'b');
  assert.equal(context.env.Tool_Dir, undefined);
});

test('the names a purpose drops are reported, minus any the overlay sets again', () => {
  const resolver = createExecContextResolver({
    baseEnv: { PATH: 'p' },
    platform: 'linux',
    getOverlay: () => ({ kind: 'script', vars: { NEW: '1', BACK: 'again' }, removed: ['CONDA_PREFIX', 'HTTPS_PROXY', 'BACK', 'API_TOKEN'] }),
  });
  // Reported whether or not this process had the variable: the sidecar's base may.
  assert.deepEqual([...resolver.resolve({ root: '/p', purpose: 'agent-command' }).removedNames], ['CONDA_PREFIX']);
  assert.deepEqual([...resolver.resolve({ root: '/p', purpose: 'run-task' }).removedNames],
    ['CONDA_PREFIX', 'HTTPS_PROXY', 'API_TOKEN']);
  assert.deepEqual([...resolver.resolve({ root: '/p', purpose: 'sandbox-command' }).removedNames], []);
  assert.deepEqual([...resolver.resolve({ root: null, purpose: 'agent-command' }).removedNames], []);
});

test('a hook gets no credential-shaped or code-steering overlay name, here or in a container (row 244)', () => {
  const vars = { API_URL: 'http://x', API_TOKEN: 'secret', NODE_OPTIONS: '--require ./x' };
  const host = createExecContextResolver({ baseEnv: BASE, getOverlay: () => ({ vars }) })
    .resolve({ root: '/work', purpose: 'hook' });
  assert.deepEqual({ ...host.overlayVars }, { API_URL: 'http://x' });
  assert.equal(host.env.NODE_OPTIONS, undefined);
  assert.equal(host.env.API_TOKEN, undefined);
  const inside = createExecContextResolver({
    baseEnv: {}, platform: 'win32', getOverlay: () => ({ kind: 'dotenv', vars }),
    getContainer: () => ({
      root: 'C:\\work\\app', remoteWorkspaceFolder: '/workspaces/app', cli: { program: 'node', args: [] }, idLabels: ['a=b'],
    }),
  }).resolve({ root: 'C:\\work\\app', purpose: 'hook' });
  assert.equal(inside.location, 'devcontainer');
  assert.deepEqual([...inside.overlayNames], ['API_URL']);
});

// ---- Track D, slice D2: the open dev container ------------------------------------------

const CONTAINER = Object.freeze({
  root: 'C:\\work\\app', remoteWorkspaceFolder: '/workspaces/app', name: 'App', containerId: 'ab'.repeat(6), remoteUser: 'dev',
  cli: { program: 'C:\\node\\node.exe', args: ['C:\\npm\\devcontainer.js'] },
  idLabels: ['jenny.devcontainer.profile=p1', 'jenny.devcontainer.root=r1'],
});
const EXEC_HEAD = ['C:\\npm\\devcontainer.js', 'exec', '--workspace-folder', 'C:\\work\\app',
  '--id-label', 'jenny.devcontainer.profile=p1', '--id-label', 'jenny.devcontainer.root=r1'];

function containerResolver(extra = {}) {
  return createExecContextResolver({
    baseEnv: { Path: 'C:\\bin', OPENAI_API_KEY: 'sk-parent', JENNY_X: '1' }, platform: 'win32',
    getContainer: (root) => (root === 'C:\\work\\app' ? CONTAINER : null), ...extra,
  });
}

test('the routing table: which purposes run in an open dev container', () => {
  const where = (resolver, purpose, extra = {}) => resolver.resolve({ root: 'C:\\work\\app', purpose, ...extra }).location;
  const plain = containerResolver();
  assert.deepEqual(PURPOSES.map((purpose) => [purpose, where(plain, purpose)]), [
    ['terminal', 'devcontainer'], ['run-task', 'devcontainer'], ['test-run', 'devcontainer'],
    ['agent-command', 'host'], ['language-server', 'host'], ['debug-adapter', 'host'], ['sandbox-command', 'host'],
    ['hook', 'devcontainer'],
  ]);
  const withAgent = containerResolver({ agentInContainer: () => true });
  assert.equal(where(withAgent, 'agent-command'), 'devcontainer');
  assert.equal(where(withAgent, 'sandbox-command'), 'host', 'the Docker command sandbox never shares the container');
  assert.equal(where(plain, 'language-server', { inContainer: true }), 'devcontainer');
  assert.equal(where(plain, 'debug-adapter', { inContainer: true }), 'devcontainer');
  assert.equal(where(plain, 'sandbox-command', { inContainer: true }), 'host');
  assert.equal(where(plain, 'agent-command', { inContainer: true }), 'host', 'only the owner\'s setting moves agent commands');
  // Another project, no project, a provider that throws, or a half-made record: this PC.
  assert.equal(plain.resolve({ root: 'C:\\work\\other', purpose: 'terminal' }).location, 'host');
  assert.equal(plain.resolve({ root: null, purpose: 'terminal' }).location, 'host');
  assert.equal(where(containerResolver({ getContainer: () => { throw new Error('boom'); } }), 'terminal'), 'host');
  assert.equal(where(containerResolver({ getContainer: () => ({ ...CONTAINER, remoteWorkspaceFolder: 'workspaces/app' }) }), 'terminal'), 'host');
  assert.equal(where(containerResolver({ getContainer: () => ({ ...CONTAINER, idLabels: [] }) }), 'terminal'), 'host');
  assert.equal(where(containerResolver({ agentInContainer: () => { throw new Error('boom'); } }), 'agent-command'), 'host');
});

test('a spawn in the container goes through the CLI\'s exec, with the folder and the terminal type', () => {
  const context = containerResolver().resolve({ root: 'C:\\work\\app', purpose: 'terminal' });
  assert.equal(context.cwd, 'C:\\work\\app', 'the CLI runs on this PC, in the project');
  assert.deepEqual(context.container, { name: 'App', workspaceFolder: '/workspaces/app' });
  assert.deepEqual({ ...context.env }, { Path: 'C:\\bin' }, 'the scrubbed base, for the CLI only');
  assert.deepEqual(context.wrapSpawn('bash', ['-l']), { file: 'C:\\node\\node.exe', args: [...EXEC_HEAD, 'bash', '-l'] });
  assert.deepEqual(context.wrapSpawn('bash', ['-l'], { cwd: 'C:\\work\\app', term: true }).args,
    [...EXEC_HEAD, '--remote-env', 'TERM=xterm-256color', 'bash', '-l']);
  assert.deepEqual(context.wrapSpawn('make', ['all'], { cwd: 'C:\\work\\app\\src\\lib' }).args,
    [...EXEC_HEAD, 'sh', '-c', 'cd "$1" && shift && exec "$@"', 'sh', '/workspaces/app/src/lib', 'make', 'all']);
  // A folder outside the project starts in the workspace folder; nothing outside is named.
  assert.deepEqual(context.wrapSpawn('ls', [], { cwd: 'C:\\work\\other' }).args, [...EXEC_HEAD, 'ls']);
});

test('paths map from this PC into the container, and nothing outside the project maps', () => {
  const { toContainerPath } = containerResolver().resolve({ root: 'C:\\work\\app', purpose: 'terminal' });
  assert.equal(toContainerPath('C:\\work\\app'), '/workspaces/app');
  assert.equal(toContainerPath('c:\\WORK\\app\\a b\\c.txt'), '/workspaces/app/a b/c.txt');
  for (const outside of ['C:\\work', 'C:\\work\\app2\\x', 'C:\\work\\app\\..\\other', 'D:\\work\\app\\x', 'src\\a.c', '', null, 'C:\\work\\app\\a\nb']) {
    assert.equal(toContainerPath(outside), null, String(outside));
  }
  const posix = createExecContextResolver({
    baseEnv: {}, platform: 'linux', getContainer: () => ({ ...CONTAINER, root: '/home/me/app', remoteWorkspaceFolder: '/workspaces/app/' }),
  }).resolve({ root: '/home/me/app', purpose: 'run-task' });
  assert.equal(posix.toContainerPath('/home/me/app/src'), '/workspaces/app/src');
  assert.equal(posix.toContainerPath('/home/me/App/src'), null, 'case matters off Windows');
});

test('the container gets the project\'s .env variables by purpose, never a shell environment captured on this PC', () => {
  const vars = { API_URL: 'http://x', DB_PASSWORD: 'hunter2', NODE_OPTIONS: '--require ./x' };
  const dotenv = containerResolver({ agentInContainer: () => true, getOverlay: () => ({ kind: 'dotenv', vars }) });
  const remoteOf = (context) => context.wrapSpawn('x').args.filter((_arg, index, all) => all[index - 1] === '--remote-env');
  const owner = dotenv.resolve({ root: 'C:\\work\\app', purpose: 'run-task' });
  assert.deepEqual(remoteOf(owner), ['API_URL=http://x', 'DB_PASSWORD=hunter2', 'NODE_OPTIONS=--require ./x']);
  assert.deepEqual([...owner.overlayNames], ['API_URL', 'DB_PASSWORD', 'NODE_OPTIONS']);
  assert.deepEqual({ ...owner.env }, { Path: 'C:\\bin' }, 'the CLI\'s own environment takes none of them');
  const agent = dotenv.resolve({ root: 'C:\\work\\app', purpose: 'agent-command' });
  assert.deepEqual(remoteOf(agent), ['API_URL=http://x'], 'no credential-shaped or code-steering name for an agent command');
  const script = containerResolver({ getOverlay: () => ({ kind: 'script', vars: { VCINSTALLDIR: 'C:\\VS' }, removed: ['Path'] }) })
    .resolve({ root: 'C:\\work\\app', purpose: 'terminal' });
  assert.deepEqual(remoteOf(script), []);
  assert.deepEqual([...script.removedNames], []);
  assert.deepEqual({ ...script.env }, { Path: 'C:\\bin' }, 'and the script\'s removals do not touch the CLI\'s base');
});

test('a caller\'s own variables go into the container with the one process', () => {
  const context = containerResolver().resolve({ root: 'C:\\work\\app', purpose: 'run-task' });
  const { args } = context.wrapSpawn('sh', ['-c', 'x'], { remoteEnv: { MODE: 'debug', 'bad name': 'x', N: 1, NUL: 'a\0b' }, term: true });
  assert.deepEqual(args, [...EXEC_HEAD, '--remote-env', 'TERM=xterm-256color', '--remote-env', 'MODE=debug', 'sh', '-c', 'x']);
});

test('the agent-command setting is read only while a container is open', () => {
  let reads = 0;
  const resolver = createExecContextResolver({ baseEnv: {}, platform: 'linux', getContainer: () => null, agentInContainer: () => { reads += 1; return true; } });
  assert.equal(resolver.resolve({ root: '/home/me/app', purpose: 'agent-command' }).location, 'host');
  assert.equal(reads, 0);
});
