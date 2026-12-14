'use strict';
// new-test-file: language-server discovery for row 224 Track C reads real folders, a
// different lane from the host's protocol tests.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { LANGUAGES, LIMITS, createProbeMemo, languageOfId, resolveLanguageServer } = require('../services/workspace-lsp-servers');

const WIN = process.platform === 'win32';
const exe = (name) => (WIN ? `${name}.exe` : name);

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-lsp-servers-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(file, text = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  fs.chmodSync(file, 0o755);
  return file;
}

function npmPackage(modules, name, version, files) {
  writeFile(path.join(modules, name, 'package.json'), JSON.stringify({ name, version }));
  for (const file of files) writeFile(path.join(modules, name, file));
  return path.join(modules, name);
}

// A project folder and a tools folder that is the whole PATH.
function layout(t, { node = true } = {}) {
  const base = tempDir(t);
  const root = path.join(base, 'project');
  const tools = path.join(base, 'tools');
  fs.mkdirSync(root);
  fs.mkdirSync(tools);
  const nodePath = node ? writeFile(path.join(tools, exe('node'))) : null;
  const find = (language, extra = {}) => resolveLanguageServer({ root, language, env: { PATH: tools }, refresh: true, ...extra });
  return { root, tools, nodePath, find };
}

test('clangd and rust-analyzer are programs on the PATH of the environment the server runs in', (t) => {
  const { tools, find } = layout(t);
  assert.deepEqual(find('cpp'), { ok: false, code: 'not_found' });
  assert.deepEqual(find('rust'), { ok: false, code: 'not_found' });
  const clangd = writeFile(path.join(tools, exe('clangd')));
  const analyzer = writeFile(path.join(tools, exe('rust-analyzer')));
  assert.deepEqual(find('cpp'), {
    ok: true,
    server: {
      id: 'clangd', program: clangd, args: [], initializationOptions: null, settings: null,
      label: 'clangd', version: '', source: 'path', memoryLimitMb: 2048, idleMs: 600000,
    },
  });
  const rust = find('rust');
  assert.equal(rust.server.program, analyzer);
  // Its own build folder, so it never holds the lock a build of the project waits for.
  assert.deepEqual(rust.server.initializationOptions, { cargo: { targetDir: true } });
  assert.deepEqual(rust.server.settings, { 'rust-analyzer': { cargo: { targetDir: true } } });
  assert.deepEqual(resolveLanguageServer({ root: '', language: 'cpp', env: { PATH: '' } }), { ok: false, code: 'not_found' });
  assert.deepEqual(find('go'), { ok: false, code: 'unsupported_language' });
});

test('pyright from the project is run as a Node script; a program of that name on PATH wins', (t) => {
  const { root, tools, nodePath, find } = layout(t);
  assert.deepEqual(find('python'), { ok: false, code: 'not_found' });
  const folder = npmPackage(path.join(root, 'node_modules'), 'pyright', '1.1.414', ['langserver.index.js']);
  assert.deepEqual(find('python').server, {
    id: 'pyright', program: nodePath, args: [path.join(folder, 'langserver.index.js'), '--stdio'], initializationOptions: null, settings: null,
    label: 'pyright', version: '1.1.414', source: 'project', memoryLimitMb: 4096, idleMs: 600000,
  });
  const program = writeFile(path.join(tools, exe('pyright-langserver')));
  assert.deepEqual([find('python').server.program, find('python').server.args], [program, ['--stdio']]);
});

test('TypeScript 7 is its own server; an older one runs behind typescript-language-server', (t) => {
  const { root, nodePath, find } = layout(t);
  const modules = path.join(root, 'node_modules');
  const seven = npmPackage(modules, 'typescript', '7.0.2', ['bin/tsc']);
  assert.deepEqual(find('typescript').server, {
    id: 'typescript', program: nodePath, args: [path.join(seven, 'bin', 'tsc'), '--lsp', '--stdio'], initializationOptions: null, settings: null,
    label: 'TypeScript 7.0', version: '7.0.2', source: 'project', memoryLimitMb: 2048, idleMs: 600000,
  });

  npmPackage(modules, 'typescript', '5.9.3', ['lib/tsserver.js']);
  assert.deepEqual(find('typescript'), { ok: false, code: 'not_found' }, 'TypeScript 5 alone is no language server');
  const wrapper = npmPackage(modules, 'typescript-language-server', '6.1.0', ['lib/cli.mjs']);
  assert.deepEqual(find('typescript').server, {
    id: 'typescript-language-server', program: nodePath, args: [path.join(wrapper, 'lib', 'cli.mjs'), '--stdio'],
    initializationOptions: { tsserver: { path: path.join(seven, 'lib', 'tsserver.js') } }, settings: null,
    label: 'typescript-language-server', version: '6.1.0', source: 'project', memoryLimitMb: 2048, idleMs: 600000,
  });
  fs.writeFileSync(path.join(seven, 'package.json'), 'not json');
  assert.equal(find('typescript').server.id, 'typescript-language-server', 'an unreadable version is not 7');
});

test('a Node server with no node on PATH says so', (t) => {
  const { root, find } = layout(t, { node: false });
  npmPackage(path.join(root, 'node_modules'), 'pyright', '1.1.414', ['langserver.index.js']);
  assert.deepEqual(find('python'), { ok: false, code: 'node_not_found' });
});

test('a global npm install is found through its launcher on PATH', (t) => {
  const { tools, nodePath, find } = layout(t);
  let folder;
  if (WIN) {
    // npm on Windows: `<prefix>\pyright-langserver.cmd` beside `<prefix>\node_modules`.
    writeFile(path.join(tools, 'pyright-langserver.cmd'), '@echo off');
    folder = npmPackage(path.join(tools, 'node_modules'), 'pyright', '1.1.414', ['langserver.index.js']);
  } else {
    // npm elsewhere: `<prefix>/bin/<name>` is a link into `<prefix>/lib/node_modules`.
    folder = npmPackage(path.join(tools, '..', 'lib', 'node_modules'), 'typescript', '7.0.2', ['bin/tsc']);
    fs.symlinkSync(path.join(folder, 'bin', 'tsc'), path.join(tools, 'tsc'));
  }
  const resolved = find(WIN ? 'python' : 'typescript');
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
  assert.equal(resolved.server.program, nodePath);
  assert.equal(resolved.server.args[0], path.join(folder, WIN ? 'langserver.index.js' : path.join('bin', 'tsc')));
  assert.equal(resolved.server.source, 'path', 'a copy outside the project is not its own');
});

test('a program the owner set is used as given, and only if it is an absolute, existing, shell-free file', (t) => {
  const { tools, find } = layout(t);
  const custom = writeFile(path.join(tools, exe('my-clangd')));
  const set = (override) => find('cpp', { overrides: { cpp: override } });
  assert.deepEqual(set({ program: custom, args: ['--log=verbose'] }).server, {
    id: 'cpp-custom', program: custom, args: ['--log=verbose'], initializationOptions: null, settings: null,
    label: exe('my-clangd'), version: '', source: 'custom', memoryLimitMb: 2048, idleMs: 600000,
  });
  assert.deepEqual(set({ program: 'clangd' }), { ok: false, code: 'bad_override' });
  assert.deepEqual(set({ program: custom, args: 'x' }), { ok: false, code: 'bad_override' });
  assert.deepEqual(set({ program: custom, args: [1] }), { ok: false, code: 'bad_override' });
  assert.deepEqual(set({ program: path.join(tools, exe('gone')) }), { ok: false, code: 'not_found' });
  if (WIN) assert.deepEqual(set({ program: writeFile(path.join(tools, 'clangd.CMD')) }), { ok: false, code: 'unsupported_program' });
  // An override for another language changes nothing here.
  assert.deepEqual(find('cpp', { overrides: { rust: { program: custom } } }), { ok: false, code: 'not_found' });
});

test('each language has its own memory limit and idle time (D22), inside the bounds of the helper', (t) => {
  const { tools, find } = layout(t);
  writeFile(path.join(tools, exe('rust-analyzer')));
  assert.deepEqual([find('rust').server.memoryLimitMb, find('rust').server.idleMs], [3072, 30 * 60 * 1000]);
  for (const language of LANGUAGES) {
    const { memoryLimitMb, idleMs } = LIMITS[language];
    // native/jenny-toolchain/src/lsp/mod.rs: MEMORY_MB_RANGE and IDLE_MS_RANGE.
    assert.ok(memoryLimitMb >= 32 && memoryLimitMb <= 64 * 1024, language);
    assert.ok(idleMs >= 1000 && idleMs <= 60 * 60 * 1000, language);
  }
  assert.equal(LIMITS.python.memoryLimitMb, 4096);
});

test('every language has its document ids', () => {
  assert.deepEqual([...LANGUAGES], ['cpp', 'python', 'typescript', 'rust']);
  assert.equal(languageOfId('typescriptreact'), 'typescript');
  assert.equal(languageOfId('c'), 'cpp');
  assert.equal(languageOfId('go'), null);
});

test('a server the agent starts is never the project\'s own copy (owner decision, 2026-12-08)', (t) => {
  const { root, tools, nodePath, find } = layout(t);
  const local = npmPackage(path.join(root, 'node_modules'), 'pyright', '1.1.414', ['langserver.index.js']);
  const agent = (language, extra = {}) => resolveLanguageServer({ root, language, env: { PATH: tools }, projectLocal: false, refresh: true, ...extra });
  assert.equal(find('python').server.source, 'project');
  assert.deepEqual(agent('python'), { ok: false, code: 'not_found' }, 'the project copy is not searched');
  // A program on PATH that lives inside the project (a venv, node_modules/.bin) is refused too.
  const inProject = writeFile(path.join(root, '.venv', 'Scripts', exe('pyright-langserver')));
  assert.deepEqual(resolveLanguageServer({ root, language: 'python', env: { PATH: path.dirname(inProject) }, projectLocal: false }),
    { ok: false, code: 'project_local_server' });
  // So is the owner's own program when it is a file in the project, and a script argument.
  assert.deepEqual(agent('python', { overrides: { python: { program: inProject } } }), { ok: false, code: 'project_local_server' });
  assert.deepEqual(agent('python', { overrides: { python: { program: nodePath, args: [path.join(local, 'langserver.index.js')] } } }),
    { ok: false, code: 'project_local_server' });
  const outside = writeFile(path.join(tools, exe('pyright-langserver')));
  assert.equal(agent('python').server.program, outside);
});

// Row 236 W3.1: an answer is kept for 60 s per platform, PATH, project folder, language and override.
test('a second resolve inside the memo window answers from memory; refresh searches again', (t) => {
  const { root, tools } = layout(t);
  const clangd = writeFile(path.join(tools, exe('clangd')));
  const ask = (extra = {}) => resolveLanguageServer({ root, language: 'cpp', env: { PATH: tools }, ...extra });
  assert.equal(ask().server.program, clangd);
  fs.rmSync(clangd);
  assert.equal(ask().server.program, clangd, 'kept: no file check ran');
  assert.deepEqual(ask({ refresh: true }), { ok: false, code: 'not_found' });
  assert.deepEqual(ask(), { ok: false, code: 'not_found' }, 'the refreshed answer is the one kept');
});

test('the memo is keyed by PATH, project folder, language and override, and hands out copies', (t) => {
  const { root, tools } = layout(t);
  const clangd = writeFile(path.join(tools, exe('clangd')));
  const other = tempDir(t);
  const ask = (extra = {}) => resolveLanguageServer({ root, language: 'cpp', env: { PATH: tools }, ...extra });
  const first = ask();
  first.server.args.push('--mutated');
  assert.deepEqual(ask().server.args, [], 'a caller cannot change what is kept');
  fs.rmSync(clangd);
  assert.deepEqual(ask({ env: { PATH: other } }), { ok: false, code: 'not_found' }, 'another PATH');
  assert.deepEqual(resolveLanguageServer({ root: other, language: 'cpp', env: { PATH: tools } }), { ok: false, code: 'not_found' }, 'another folder');
  assert.deepEqual(ask({ overrides: { cpp: { program: path.join(tools, exe('missing')) } } }), { ok: false, code: 'not_found' }, 'an override');
  assert.equal(ask().ok, true);
});

test('the probe memo expires after 60 s, forgets a finder that throws or rejects and stays bounded', async () => {
  const clock = { at: 0 };
  const memo = createProbeMemo({ now: () => clock.at });
  const scope = () => {};
  let runs = 0;
  const compute = () => { runs += 1; return { n: runs }; };
  assert.deepEqual(memo.run(scope, ['k'], compute), { n: 1 });
  clock.at = 59_999;
  assert.deepEqual(memo.run(scope, ['k'], compute), { n: 1 });
  clock.at = 60_000;
  assert.deepEqual(memo.run(scope, ['k'], compute), { n: 2 });
  assert.throws(() => memo.run(scope, ['bad'], () => { throw new Error('boom'); }), /boom/u);
  assert.equal(memo.run(scope, ['bad'], () => 'recovered'), 'recovered');
  await assert.rejects(memo.run(scope, ['async'], () => Promise.reject(new Error('late'))), /late/u);
  assert.equal(await memo.run(scope, ['async'], () => Promise.resolve('fine')), 'fine');
  let asyncRuns = 0;
  const later = () => { asyncRuns += 1; return Promise.resolve({ ok: true }); };
  await memo.run(scope, ['kept'], later);
  await memo.run(scope, ['kept'], later);
  assert.equal(asyncRuns, 1);
  const uncopyable = () => { runs += 1; return { run() {} }; };
  const before = runs;
  memo.run(scope, ['fn'], uncopyable);
  memo.run(scope, ['fn'], uncopyable);
  assert.equal(runs, before + 2, 'an answer that cannot be copied is never stored');
  for (let i = 0; i < 300; i += 1) memo.run(scope, ['bulk', i], () => i);
  const bulkRuns = { n: 0 };
  memo.run(scope, ['bulk', 0], () => { bulkRuns.n += 1; return 0; });
  assert.equal(bulkRuns.n, 1, 'the oldest entries were dropped');
});
