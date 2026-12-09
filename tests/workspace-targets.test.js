'use strict';
// new-test-file: services/workspace-targets.js is a new surface (row 224 Track B); the
// helper's own behaviour is covered by native/jenny-toolchain/tests/targets.rs.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createWorkspaceTargets, MAX_TARGETS } = require('../services/workspace-targets');

const POSIX_ROOT = '/work/app';
const WIN_ROOT = 'C:\\work\\app';

function target(overrides = {}) {
  return {
    id: 'npm:package.json:build',
    label: 'build',
    kind: 'build',
    argv: ['npm', 'run', 'build'],
    cwd: '.',
    source: 'npm',
    file: 'package.json',
    ...overrides,
  };
}

function fakeClient(reply) {
  const calls = [];
  return {
    calls,
    request: async (method, params) => {
      calls.push({ method, params });
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
}

function ok(targets, sources = [], truncated = false) {
  return { targets, sources, truncated };
}

test('discover without a client reports the helper unavailable', async () => {
  const targets = createWorkspaceTargets({});
  assert.deepEqual(await targets.discover(POSIX_ROOT), { ok: false, code: 'helper_unavailable' });
});

test('discover asks the helper for the root and returns the targets and sources', async () => {
  const client = fakeClient(ok(
    [target(), target({ id: 'just:justfile:test', label: 'test', kind: 'test', argv: ['just', 'test'], source: 'just', file: 'justfile' })],
    [{ source: 'npm', file: 'package.json', status: 'ok' }, { source: 'just', file: 'justfile', status: 'skipped', reason: 'needs_arguments', name: 'deploy' }],
    false,
  ));
  const result = await createWorkspaceTargets({ client }).discover(POSIX_ROOT);
  assert.deepEqual(client.calls, [{ method: 'targets.discover', params: { root: POSIX_ROOT } }]);
  assert.equal(result.ok, true);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.targets.map((entry) => entry.id), ['npm:package.json:build', 'just:justfile:test']);
  assert.deepEqual(result.sources[1], { source: 'just', file: 'justfile', status: 'skipped', reason: 'needs_arguments', name: 'deploy' });
});

test('discover keeps optional fields that are valid', async () => {
  const full = target({
    id: 'vscode-tasks:.vscode/tasks.json:b',
    source: 'vscode-tasks',
    file: '.vscode/tasks.json',
    argv: undefined,
    command: 'make ${workspaceFolder}/out',
    problemMatcher: 'gcc',
    env: { A_B: '1' },
    dependsOn: ['prep'],
    group: 'build',
  });
  const launch = target({
    id: 'vscode-launch:.vscode/launch.json:run',
    source: 'vscode-launch',
    file: '.vscode/launch.json',
    kind: 'run',
    debug: { type: 'node', request: 'launch' },
  });
  const result = await createWorkspaceTargets({ client: fakeClient(ok([full, launch])) }).discover(POSIX_ROOT);
  assert.equal(result.targets[0].command, 'make ${workspaceFolder}/out');
  assert.equal(result.targets[0].argv, undefined);
  assert.deepEqual(result.targets[0].env, { A_B: '1' });
  assert.deepEqual(result.targets[0].dependsOn, ['prep']);
  assert.equal(result.targets[0].problemMatcher, 'gcc');
  assert.deepEqual(result.targets[1].debug, { type: 'node', request: 'launch' });
});

test('discover drops every target whose shape is off', async () => {
  const bad = [
    null, 'text', [], {},
    target({ kind: 'deploy' }),
    target({ source: 'make' }),
    target({ id: '' }),
    target({ id: 'x'.repeat(701) }),
    target({ label: '' }),
    target({ label: 'l'.repeat(201) }),
    target({ label: 'a\u0001b' }),
    target({ argv: [] }),
    target({ argv: ['npm', 3] }),
    target({ argv: ['npm\nrun'] }),
    target({ argv: undefined }),
    target({ command: 'also' }),
    target({ argv: undefined, command: 7 }),
    target({ cwd: '..' }),
    target({ cwd: 'a/../../b' }),
    target({ cwd: '/abs' }),
    target({ cwd: 'C:\\abs' }),
    target({ cwd: 'back\\slash' }),
    target({ file: '../package.json' }),
    target({ file: 5 }),
    target({ problemMatcher: 'perl' }),
    target({ env: { '1bad': 'x' } }),
    target({ env: { OK: 3 } }),
    target({ dependsOn: 'prep' }),
    target({ group: 4 }),
    target({ debug: { type: 'node', request: 'launch' } }),
  ];
  const result = await createWorkspaceTargets({ client: fakeClient(ok([...bad, target()])) }).discover(POSIX_ROOT);
  assert.deepEqual(result.targets.map((entry) => entry.id), ['npm:package.json:build']);
});

test('discover keeps the first of a repeated id, caps the list and tidies sources', async () => {
  const many = Array.from({ length: MAX_TARGETS + 10 }, (_, n) => target({ id: `npm:package.json:s${n}`, label: `s${n}` }));
  const first = target({ label: 'first' });
  const second = target({ label: 'second' });
  const sources = [
    { source: 'npm', file: 'package.json', status: 'ok' },
    { source: 'nope', file: 'x', status: 'ok' },
    { source: 'npm', file: 'x', status: 'weird' },
    { source: 'npm', file: 'x', status: 'error', reason: 'Bad Reason!' },
    'junk',
  ];
  const result = await createWorkspaceTargets({ client: fakeClient(ok([first, second, ...many], sources, false)) }).discover(POSIX_ROOT);
  assert.equal(result.targets.length, MAX_TARGETS);
  assert.equal(result.targets[0].label, 'first');
  assert.equal(result.truncated, true);
  assert.deepEqual(result.sources, [{ source: 'npm', file: 'package.json', status: 'ok' }]);
});

test('discover reports failure codes and never throws', async () => {
  const timeout = Object.assign(new Error('late'), { code: 'timeout' });
  assert.deepEqual(await createWorkspaceTargets({ client: fakeClient(timeout) }).discover(POSIX_ROOT), { ok: false, code: 'timeout' });
  assert.deepEqual(await createWorkspaceTargets({ client: fakeClient(new Error('no code')) }).discover(POSIX_ROOT), { ok: false, code: 'discover_failed' });
  const long = Object.assign(new Error('x'), { code: 'c'.repeat(100) });
  assert.equal((await createWorkspaceTargets({ client: fakeClient(long) }).discover(POSIX_ROOT)).code.length, 64);
  for (const reply of [null, 'text', [], { targets: 'x' }]) {
    assert.deepEqual(await createWorkspaceTargets({ client: fakeClient(reply) }).discover(POSIX_ROOT), { ok: false, code: 'bad_reply' });
  }
  const throwing = { request: () => { throw new Error('sync'); } };
  assert.deepEqual(await createWorkspaceTargets({ client: throwing }).discover(POSIX_ROOT), { ok: false, code: 'discover_failed' });
  for (const root of ['', 'relative/path', 7, null]) {
    assert.deepEqual(await createWorkspaceTargets({ client: fakeClient(ok([])) }).discover(root), { ok: false, code: 'bad_params' }, String(root));
  }
});

test('discover logs counts only', async () => {
  const lines = [];
  const logger = (...args) => lines.push(JSON.stringify(args));
  const secret = target({ label: 'secret-label', argv: ['tool', 'secret-arg'] });
  await createWorkspaceTargets({ client: fakeClient(ok([secret])), logger }).discover('/work/private-root');
  assert.ok(lines.length >= 1);
  for (const line of lines) {
    assert.ok(!line.includes('secret'), line);
    assert.ok(!line.includes('private-root'), line);
  }
  assert.match(lines.join('\n'), /"count":1/);
  const throwingLogger = () => { throw new Error('logger bug'); };
  const result = await createWorkspaceTargets({ client: fakeClient(ok([secret])), logger: throwingLogger }).discover(POSIX_ROOT);
  assert.equal(result.ok, true);
});

test('expand replaces the workspace folder, file and file base name and makes the cwd absolute', () => {
  const { expand } = createWorkspaceTargets({ platform: 'linux' });
  const result = expand(target({
    argv: ['node', '${workspaceFolder}/run.js', '${file}', '${fileBasenameNoExtension}.out'],
    cwd: 'packages/web',
    env: { OUT: '${workspaceFolder}/out' },
  }), { root: POSIX_ROOT, file: '/work/app/src/main.test.js' });
  assert.deepEqual(result.argv, ['node', '/work/app/run.js', '/work/app/src/main.test.js', 'main.test.out']);
  assert.equal(result.cwd, '/work/app/packages/web');
  assert.deepEqual(result.env, { OUT: '/work/app/out' });
  assert.deepEqual(result.envRefs, []);
  assert.equal(result.id, 'npm:package.json:build');
});

test('expand accepts a root-relative file and fills a shell command', () => {
  const { expand } = createWorkspaceTargets({ platform: 'linux' });
  const result = expand(target({ argv: undefined, command: 'cat ${file} && echo ${workspaceFolder}', cwd: '.' }), { root: POSIX_ROOT, file: 'src/a.txt' });
  assert.equal(result.command, 'cat /work/app/src/a.txt && echo /work/app');
  assert.equal(result.cwd, '/work/app');
  assert.equal(result.argv, undefined);
});

test('expand refuses to put a path a shell would act on into a shell line', () => {
  const { expand } = createWorkspaceTargets({ client: null, platform: 'linux' });
  const line = target({ argv: undefined, command: 'cat ${file}', cwd: '.' });
  assert.equal(expand(line, { root: POSIX_ROOT, file: 'src/a;curl x|sh;.c' }), null);
  assert.equal(expand(target({ argv: undefined, command: 'ls ${workspaceFolder}', cwd: '.' }), { root: '/work/a&b' }), null);
  // An argument list is never read by a shell, and a line that uses no path is unaffected.
  assert.deepEqual(expand(target({ argv: ['cat', '${file}'] }), { root: POSIX_ROOT, file: 'src/a;b.c' }).argv,
    ['cat', '/work/app/src/a;b.c']);
  assert.equal(expand(target({ argv: undefined, command: 'make', cwd: '.' }), { root: '/work/a&b' }).command, 'make');
});

test('expand leaves ${env:NAME} in place and lists the names', () => {
  const { expand } = createWorkspaceTargets({ platform: 'linux' });
  const result = expand(target({
    argv: ['curl', '${env:API_URL}/x', '${env:TOKEN}', '${env:API_URL}'],
    env: { KEY: '${env:SECRET_KEY}' },
  }), { root: POSIX_ROOT });
  assert.deepEqual(result.argv, ['curl', '${env:API_URL}/x', '${env:TOKEN}', '${env:API_URL}']);
  assert.deepEqual(result.env, { KEY: '${env:SECRET_KEY}' });
  assert.deepEqual(result.envRefs, ['API_URL', 'TOKEN', 'SECRET_KEY']);
});

test('expand refuses what leaves the root or lacks a file', () => {
  const { expand } = createWorkspaceTargets({ platform: 'linux' });
  assert.equal(expand(target({ cwd: '../elsewhere' }), { root: POSIX_ROOT }), null);
  assert.equal(expand(target({ cwd: '/etc' }), { root: POSIX_ROOT }), null);
  assert.equal(expand(target({ argv: ['x', '${file}'] }), { root: POSIX_ROOT }), null);
  assert.equal(expand(target({ argv: ['x', '${file}'] }), { root: POSIX_ROOT, file: '/etc/passwd' }), null);
  assert.equal(expand(target({ argv: ['x', '${file}'] }), { root: POSIX_ROOT, file: '../x' }), null);
  assert.equal(expand(target({ argv: ['x', '${fileBasenameNoExtension}'] }), { root: POSIX_ROOT }), null);
  assert.equal(expand(target({ argv: ['x', '${config:a}'] }), { root: POSIX_ROOT }), null);
  assert.equal(expand(target({ argv: ['x', '${input:a}'] }), { root: POSIX_ROOT }), null);
  assert.equal(expand(target(), { root: 'relative' }), null);
  assert.equal(expand(target(), {}), null);
  assert.equal(expand(null, { root: POSIX_ROOT }), null);
  assert.equal(expand(target({ argv: undefined }), { root: POSIX_ROOT }), null);
  // A path that only shares a prefix with the root is outside it.
  assert.equal(expand(target({ argv: ['x', '${file}'] }), { root: POSIX_ROOT, file: '/work/app-other/a.js' }), null);
});

test('expand does not change its input and ignores nothing it cannot expand', () => {
  const { expand } = createWorkspaceTargets({ platform: 'linux' });
  const original = target({ argv: ['x', '${workspaceFolder}'] });
  const copy = JSON.parse(JSON.stringify(original));
  expand(original, { root: POSIX_ROOT });
  assert.deepEqual(original, copy);
});

test('expand follows Windows path rules on win32', () => {
  const { expand } = createWorkspaceTargets({ platform: 'win32' });
  const result = expand(target({ argv: ['x', '${workspaceFolder}\\a', '${file}', '${fileBasenameNoExtension}'], cwd: 'sub/dir' }), {
    root: WIN_ROOT,
    file: 'c:\\WORK\\app\\src\\Main.js',
  });
  assert.equal(result.cwd, 'C:\\work\\app\\sub\\dir');
  assert.deepEqual(result.argv, ['x', 'C:\\work\\app\\a', 'c:\\WORK\\app\\src\\Main.js', 'Main']);
  assert.equal(expand(target({ argv: ['x', '${file}'] }), { root: WIN_ROOT, file: 'D:\\other\\a.js' }), null);
  assert.equal(expand(target({ cwd: '..\\x' }), { root: WIN_ROOT }), null);
});

function configureTarget(overrides = {}) {
  return target({
    id: 'cmake-presets:CMakePresets.json:dev:configure',
    label: 'dev',
    kind: 'configure',
    argv: ['cmake', '--preset', 'dev'],
    source: 'cmake-presets',
    file: 'CMakePresets.json',
    ...overrides,
  });
}

test('discover keeps cmakeBuildDir on a configure preset only when it is a clean relative path', async () => {
  const kept = configureTarget({ cmakeBuildDir: 'build/dev' });
  const wrongKind = configureTarget({ id: 'cmake-presets:CMakePresets.json:dev:build', kind: 'build', cmakeBuildDir: 'build/dev' });
  const wrongSource = target({ id: 'npm:package.json:dev', cmakeBuildDir: 'build/dev' });
  const odd = ['', '..', 'a/../b', '/abs', 'C:/abs', 'a\b', 'a//b', 'x'.repeat(261), 7, null, ['a'], 'a\u0001b'];
  const droppedOdd = odd.map((value, n) => configureTarget({ id: `cmake-presets:CMakePresets.json:p${n}:configure`, cmakeBuildDir: value }));
  const reply = ok([kept, wrongKind, wrongSource, ...droppedOdd, configureTarget({
    id: 'cmake-presets:CMakePresets.json:plain:configure', label: 'plain',
  })]);
  const result = await createWorkspaceTargets({ client: fakeClient(reply) }).discover(POSIX_ROOT);
  assert.equal(result.ok, true);
  const byId = new Map(result.targets.map((entry) => [entry.id, entry]));
  assert.equal(byId.get(kept.id).cmakeBuildDir, 'build/dev');
  assert.equal('cmakeBuildDir' in byId.get(wrongKind.id), false);
  assert.equal('cmakeBuildDir' in byId.get(wrongSource.id), false);
  for (const entry of droppedOdd) {
    assert.ok(byId.has(entry.id), `${entry.id} stays a target`);
    assert.equal('cmakeBuildDir' in byId.get(entry.id), false, entry.id);
  }
  assert.equal('cmakeBuildDir' in byId.get('cmake-presets:CMakePresets.json:plain:configure'), false);
});

test('discover accepts targets from the cmake-file-api source', async () => {
  const build = target({
    id: 'cmake-file-api:build/.cmake/api/v1/reply/index-1.json:build|app:build',
    label: 'app',
    argv: ['cmake', '--build', 'build', '--target', 'app'],
    source: 'cmake-file-api',
    file: 'build/.cmake/api/v1/reply/index-1.json',
    problemMatcher: 'msCompile',
  });
  const run = { ...build, id: build.id.replace(/:build$/, ':run'), kind: 'run', argv: ['build/bin/app'], dependsOn: [build.id] };
  delete run.problemMatcher;
  const reply = ok([build, run], [{ source: 'cmake-file-api', file: build.file, status: 'ok' }]);
  const result = await createWorkspaceTargets({ client: fakeClient(reply) }).discover(POSIX_ROOT);
  assert.deepEqual(result.targets.map((entry) => entry.kind), ['build', 'run']);
  assert.deepEqual(result.targets[1].dependsOn, [build.id]);
  assert.equal(result.sources.length, 1);
});

test('prepareConfigure asks the helper to leave the File API query in the preset build folder', async () => {
  const lines = [];
  const client = fakeClient({ created: true, file: 'build/dev/.cmake/api/v1/query/codemodel-v2' });
  const logger = (...args) => lines.push(JSON.stringify(args));
  const { prepareConfigure } = createWorkspaceTargets({ client, logger });
  const result = await prepareConfigure(POSIX_ROOT, configureTarget({ cmakeBuildDir: 'build/dev' }));
  assert.deepEqual(result, { ok: true, created: true });
  assert.deepEqual(client.calls, [{ method: 'cmake.query', params: { root: POSIX_ROOT, buildDir: 'build/dev' } }]);
  const text = lines.join('\n');
  assert.match(text, /workspace_targets\.cmake_query/);
  assert.match(text, /"created":true/);
  assert.ok(!text.includes('build/dev'), 'no path is logged');
  assert.ok(!text.includes('/work/app'), 'no path is logged');
  const again = createWorkspaceTargets({ client: fakeClient({ created: false, file: 'x' }) });
  assert.deepEqual(await again.prepareConfigure(POSIX_ROOT, configureTarget({ cmakeBuildDir: 'build/dev' })), { ok: true, created: false });
});

test('prepareConfigure answers not_cmake without calling the helper when there is no build folder', async () => {
  const client = fakeClient({ created: true });
  const { prepareConfigure } = createWorkspaceTargets({ client });
  for (const candidate of [
    configureTarget(),
    configureTarget({ cmakeBuildDir: '../out' }),
    target({ cmakeBuildDir: 'build' }),
    configureTarget({ id: 'cmake-presets:CMakePresets.json:dev:build', kind: 'build', cmakeBuildDir: 'build' }),
    null,
    'text',
  ]) {
    assert.deepEqual(await prepareConfigure(POSIX_ROOT, candidate), { ok: false, code: 'not_cmake' });
  }
  assert.deepEqual(client.calls, []);
});

test('prepareConfigure maps a helper error to its code and never throws', async () => {
  const lines = [];
  const logger = (...args) => lines.push(JSON.stringify(args));
  const withDir = configureTarget({ cmakeBuildDir: 'build/dev' });
  const outside = Object.assign(new Error('link'), { code: 'outside_root' });
  assert.deepEqual(await createWorkspaceTargets({ client: fakeClient(outside), logger }).prepareConfigure(POSIX_ROOT, withDir), { ok: false, code: 'outside_root' });
  assert.match(lines.join('\n'), /"code":"outside_root"/);
  assert.ok(!lines.join('\n').includes('build/dev'));
  assert.deepEqual(await createWorkspaceTargets({ client: fakeClient(new Error('no code')) }).prepareConfigure(POSIX_ROOT, withDir), { ok: false, code: 'cmake_query_failed' });
  const long = Object.assign(new Error('x'), { code: 'c'.repeat(100) });
  assert.equal((await createWorkspaceTargets({ client: fakeClient(long) }).prepareConfigure(POSIX_ROOT, withDir)).code.length, 64);
  const throwing = { request: () => { throw new Error('sync'); } };
  assert.deepEqual(await createWorkspaceTargets({ client: throwing }).prepareConfigure(POSIX_ROOT, withDir), { ok: false, code: 'cmake_query_failed' });
  assert.deepEqual(await createWorkspaceTargets({}).prepareConfigure(POSIX_ROOT, withDir), { ok: false, code: 'helper_unavailable' });
  for (const root of ['', 'relative/path', 7, null]) {
    assert.deepEqual(await createWorkspaceTargets({ client: fakeClient({}) }).prepareConfigure(root, withDir), { ok: false, code: 'bad_params' }, String(root));
  }
});
