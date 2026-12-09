'use strict';
// new-test-file: a new surface, the dev container's language-server lookup and the wire
// mapper (services/workspace-lsp-container.js); the host's own lane is tests/workspace-lsp-host.test.js.

const assert = require('node:assert/strict');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const { createContainerPaths } = require('../services/workspace-container-paths');
const { createWireMapper, resolveContainerServer } = require('../services/workspace-lsp-container');
const { LIMITS } = require('../services/workspace-lsp-servers');

const WINDOWS = process.platform === 'win32';
const ROOT = WINDOWS ? 'C:\\work\\proj' : '/work/proj';
const HOST_FILE = WINDOWS ? 'C:\\work\\proj\\src\\main.c' : '/work/proj/src/main.c';
const HOST_OUTSIDE = WINDOWS ? 'C:\\work\\other\\x.c' : '/work/other/x.c';
const FOLDER = '/workspaces/proj';
const hostUri = (file) => pathToFileURL(file, { windows: WINDOWS }).href;

function fakeExec(answers) {
  const calls = [];
  const exec = async (command, options) => {
    calls.push([command, options]);
    const answer = answers[command[command.length - 1]];
    return typeof answer === 'function' ? answer() : answer;
  };
  return { exec, calls };
}
const printed = (stdout) => ({ ok: true, code: 0, stdout, stderr: '', truncated: false });

test('each language is looked up by name, once, with the exact command', async () => {
  const cases = [
    ['cpp', 'clangd', [], 'clangd'],
    ['rust', 'rust-analyzer', [], 'rust-analyzer'],
    ['python', 'pyright-langserver', ['--stdio'], 'pyright'],
    ['typescript', 'typescript-language-server', ['--stdio'], 'typescript-language-server'],
  ];
  for (const [language, name, args, id] of cases) {
    const { exec, calls } = fakeExec({ [name]: printed(`/usr/local/bin/${name}\n`) });
    const resolved = await resolveContainerServer({ language, exec, workspaceFolder: FOLDER });
    assert.equal(resolved.ok, true, language);
    assert.deepEqual(calls, [[['sh', '-c', 'command -v "$1"', 'sh', name], { timeoutMs: 15000 }]]);
    assert.deepEqual(
      { id: resolved.server.id, program: resolved.server.program, args: resolved.server.args, label: resolved.server.label, version: resolved.server.version, source: resolved.server.source },
      { id, program: `/usr/local/bin/${name}`, args, label: id, version: '', source: 'container' },
    );
    assert.equal(resolved.server.memoryLimitMb, LIMITS[language].memoryLimitMb);
    assert.equal(resolved.server.idleMs, LIMITS[language].idleMs);
  }
});

test('rust-analyzer keeps its own build folder in the container, as on this PC', async () => {
  const { exec } = fakeExec({ 'rust-analyzer': printed('/usr/bin/rust-analyzer\n') });
  const { server } = await resolveContainerServer({ language: 'rust', exec, workspaceFolder: FOLDER });
  const options = { cargo: { targetDir: true } };
  assert.deepEqual([server.initializationOptions, server.settings], [options, { 'rust-analyzer': options }]);
  const again = await resolveContainerServer({ language: 'rust', exec, workspaceFolder: FOLDER });
  assert.notEqual(again.server.initializationOptions, server.initializationOptions, 'a caller changing one answer cannot change the next');
});

test('a server that is not there, a container that does not answer and an unknown language each have a code', async () => {
  const missing = fakeExec({ clangd: { ok: true, code: 1, stdout: '', stderr: '', truncated: false } });
  assert.deepEqual(await resolveContainerServer({ language: 'cpp', exec: missing.exec, workspaceFolder: FOLDER }), { ok: false, code: 'not_found' });
  const down = fakeExec({ clangd: { ok: false, code: 'timeout' } });
  assert.deepEqual(await resolveContainerServer({ language: 'cpp', exec: down.exec, workspaceFolder: FOLDER }), { ok: false, code: 'container_unavailable' });
  const throwing = fakeExec({ clangd: () => { throw new Error('boom'); } });
  assert.deepEqual(await resolveContainerServer({ language: 'cpp', exec: throwing.exec, workspaceFolder: FOLDER }), { ok: false, code: 'container_unavailable' });
  const never = fakeExec({});
  assert.deepEqual(await resolveContainerServer({ language: 'go', exec: never.exec, workspaceFolder: FOLDER }), { ok: false, code: 'unsupported_language' });
  assert.deepEqual(await resolveContainerServer({ language: 'toString', exec: never.exec, workspaceFolder: FOLDER }), { ok: false, code: 'unsupported_language' });
  assert.equal(never.calls.length, 0, 'an unknown language asks nothing');
});

test('only an absolute path of sound length on the first line counts as found', async () => {
  const bad = [
    'clangd\n', './clangd\n', '', '\n', '/usr/bin/clang\u0000d\n', '/usr/bin/cl\u001bangd\n', '/usr/bin/clangd\r\n', `/${'a'.repeat(1024)}\n`, undefined,
  ];
  for (const stdout of bad) {
    const { exec } = fakeExec({ clangd: printed(stdout) });
    assert.deepEqual(await resolveContainerServer({ language: 'cpp', exec, workspaceFolder: FOLDER }), { ok: false, code: 'not_found' }, JSON.stringify(stdout));
  }
  const { exec } = fakeExec({ clangd: printed('/usr/bin/clangd\nsecond line is ignored\n') });
  assert.equal((await resolveContainerServer({ language: 'cpp', exec, workspaceFolder: FOLDER })).server.program, '/usr/bin/clangd');
  const long = fakeExec({ clangd: printed(`/${'a'.repeat(1023)}\n`) });
  assert.equal((await resolveContainerServer({ language: 'cpp', exec: long.exec, workspaceFolder: FOLDER })).ok, true, '1024 characters is the limit');
});

test('a server only the agent asked for is never a program inside the project', async () => {
  const inside = ['/workspaces/proj/node_modules/.bin/clangd', '/workspaces/proj/clangd', '/workspaces/proj/../proj/bin/clangd'];
  for (const program of inside) {
    const { exec } = fakeExec({ clangd: printed(`${program}\n`) });
    assert.deepEqual(await resolveContainerServer({ language: 'cpp', exec, workspaceFolder: FOLDER, projectLocal: false }), { ok: false, code: 'project_local_server' }, program);
    assert.equal((await resolveContainerServer({ language: 'cpp', exec, workspaceFolder: FOLDER, projectLocal: true })).ok, true, 'the editor may use it');
  }
  for (const program of ['/usr/bin/clangd', '/workspaces/proj-other/clangd', '/workspaces/clangd']) {
    const { exec } = fakeExec({ clangd: printed(`${program}\n`) });
    assert.equal((await resolveContainerServer({ language: 'cpp', exec, workspaceFolder: `${FOLDER}/`, projectLocal: false })).ok, true, program);
  }
});

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

function mapper() {
  return createWireMapper(createContainerPaths({ root: ROOT, workspaceFolder: FOLDER }));
}

test('a didOpen goes out under the container name; the text, however it looks, stays as it is', () => {
  const message = deepFreeze({
    jsonrpc: '2.0',
    method: 'textDocument/didOpen',
    params: { textDocument: { uri: hostUri(HOST_FILE), languageId: 'c', version: 1, text: `#include "file:///usr/include/x.h"\n${hostUri(HOST_FILE)}` } },
  });
  const out = mapper().outgoing(message);
  assert.equal(out.ok, true);
  assert.equal(out.message.params.textDocument.uri, 'file:///workspaces/proj/src/main.c');
  assert.equal(out.message.params.textDocument.text, message.params.textDocument.text);
  assert.notEqual(out.message, message);
  assert.equal(message.params.textDocument.uri, hostUri(HOST_FILE), 'the argument is not changed');
});

test('a workspace edit is renamed both ways: the changes keys and the document changes', () => {
  const edits = [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: 'x' }];
  const hostEdit = deepFreeze({
    changes: { [hostUri(HOST_FILE)]: edits },
    documentChanges: [{ textDocument: { uri: hostUri(HOST_FILE), version: 3 }, edits }, { kind: 'rename', oldUri: hostUri(HOST_FILE), newUri: hostUri(`${HOST_FILE}.bak`) }],
  });
  const out = mapper().outgoing({ id: 1, result: { edit: hostEdit } });
  assert.equal(out.ok, true);
  const { edit } = out.message.result;
  assert.deepEqual(Object.keys(edit.changes), ['file:///workspaces/proj/src/main.c']);
  assert.deepEqual(edit.changes['file:///workspaces/proj/src/main.c'], edits);
  assert.equal(edit.documentChanges[0].textDocument.uri, 'file:///workspaces/proj/src/main.c');
  assert.deepEqual([edit.documentChanges[1].oldUri, edit.documentChanges[1].newUri], ['file:///workspaces/proj/src/main.c', 'file:///workspaces/proj/src/main.c.bak']);
  // And back: the container's own names, with a file outside the project under `jenny-container:`.
  const containerEdit = deepFreeze({ changes: { 'file:///workspaces/proj/src/main.c': edits, 'file:///usr/include/stdio.h': edits }, documentChanges: edit.documentChanges });
  const back = mapper().incoming({ method: 'workspace/applyEdit', params: { edit: containerEdit } });
  assert.deepEqual(Object.keys(back.params.edit.changes), [hostUri(HOST_FILE), 'jenny-container:///usr/include/stdio.h']);
  assert.equal(back.params.edit.documentChanges[0].textDocument.uri, hostUri(HOST_FILE));
});

test('a location link and the other URI fields are renamed; a list of changed files too', () => {
  const link = { originSelectionRange: {}, targetUri: 'file:///workspaces/proj/include/a.h', targetRange: {}, targetSelectionRange: {} };
  const back = mapper().incoming({ id: 4, result: [link, { uri: 'file:///usr/include/stdio.h', range: {} }, { uri: 'untitled:Untitled-1', range: {} }] });
  assert.equal(back.result[0].targetUri, hostUri(WINDOWS ? 'C:\\work\\proj\\include\\a.h' : '/work/proj/include/a.h'));
  assert.equal(back.result[1].uri, 'jenny-container:///usr/include/stdio.h');
  assert.equal(back.result[2].uri, 'untitled:Untitled-1', 'another scheme is untouched');
  const out = mapper().outgoing({
    method: 'x',
    params: {
      rootUri: hostUri(ROOT), scopeUri: hostUri(HOST_FILE), baseUri: hostUri(ROOT), changes: [{ uri: hostUri(HOST_FILE), type: 2 }], other: { uri: 'https://example.com/a' },
    },
  });
  assert.deepEqual(out.message.params, {
    rootUri: 'file:///workspaces/proj', scopeUri: 'file:///workspaces/proj/src/main.c', baseUri: 'file:///workspaces/proj', changes: [{ uri: 'file:///workspaces/proj/src/main.c', type: 2 }], other: { uri: 'https://example.com/a' },
  });
});

test('text that looks like a URI is left alone, both ways, whatever key holds it', () => {
  const same = { id: 1, result: { message: 'file:///workspaces/proj/a.c', label: hostUri(HOST_FILE), detail: 'rootPathX', items: ['file:///workspaces/proj/a.c'], uris: ['file:///etc/passwd'] } };
  assert.deepEqual(mapper().incoming(deepFreeze(same)), same);
  assert.deepEqual(mapper().outgoing(deepFreeze(same)), { ok: true, message: same });
});

test('a file outside the project is refused going out and renamed coming in', () => {
  const m = mapper();
  for (const uri of [hostUri(HOST_OUTSIDE), 'file:///usr/include/stdio.h', 'FILE:///workspaces/proj/a.c', 'file:///workspaces/proj/%00']) {
    assert.deepEqual(m.outgoing({ params: { textDocument: { uri } } }), { ok: false, code: 'outside_container' }, uri);
  }
  assert.deepEqual(m.outgoing({ result: { edit: { changes: { [hostUri(HOST_OUTSIDE)]: [] } } } }), { ok: false, code: 'outside_container' });
  assert.deepEqual(m.outgoing({ params: { rootUri: null, rootPath: HOST_OUTSIDE } }), { ok: false, code: 'outside_container' });
  assert.equal(m.incoming({ params: { uri: 'file:///workspaces/other/a.c' } }).params.uri, 'jenny-container:///workspaces/other/a.c');
  assert.equal(m.incoming({ params: { uri: 'FILE:///workspaces/proj/a.c' } }).params.uri, hostUri(WINDOWS ? 'C:\\work\\proj\\a.c' : '/work/proj/a.c'));
});

test('rootPath is a path, not a URI: mapped going out, and an unmappable one comes back empty', () => {
  const m = mapper();
  const out = m.outgoing({ params: { processId: null, rootUri: hostUri(ROOT), rootPath: ROOT, workspaceFolders: [{ uri: hostUri(ROOT), name: 'workspace' }] } });
  assert.deepEqual(out.message.params, { processId: null, rootUri: 'file:///workspaces/proj', rootPath: '/workspaces/proj', workspaceFolders: [{ uri: 'file:///workspaces/proj', name: 'workspace' }] });
  assert.equal(m.incoming({ params: { rootPath: '/workspaces/proj/src' } }).params.rootPath, WINDOWS ? 'C:\\work\\proj\\src' : '/work/proj/src');
  assert.equal(m.incoming({ params: { rootPath: '/usr' } }).params.rootPath, '');
});

test('nesting deeper than 64 levels is refused going out and dropped coming in', () => {
  const nest = (levels, leaf) => {
    let value = leaf;
    for (let i = 0; i < levels; i += 1) value = { a: value };
    return value;
  };
  const m = mapper();
  assert.equal(m.outgoing({ params: nest(10, { text: 'x' }) }).ok, true);
  assert.deepEqual(m.outgoing({ params: nest(70, { text: 'x' }) }), { ok: false, code: 'outside_container' });
  assert.deepEqual(m.outgoing({ params: nest(70, [1]) }), { ok: false, code: 'outside_container' }, 'an array counts as a level');
  const near = m.incoming({ params: nest(10, { uri: 'file:///workspaces/proj/a.c' }) });
  assert.equal(JSON.stringify(near).includes('workspaces'), false, 'a shallow URI is renamed');
  const deep = deepFreeze(nest(70, { uri: 'file:///workspaces/proj/a.c' }));
  const kept = m.incoming({ keep: 1, params: deep });
  assert.equal(kept.keep, 1);
  let depth = 0;
  for (let part = kept.params; part && typeof part === 'object'; part = part.a) depth += 1;
  assert.ok(depth > 1 && depth <= 65, `kept ${depth} levels`);
  assert.equal(JSON.stringify(kept).includes('uri'), false, 'the deeper part is gone');
  assert.deepEqual(m.incoming({ list: [nest(70, 1), 2] }).list[1], 2, 'a dropped array item leaves the others in place');
});

test('a key named __proto__ stays a plain key', () => {
  const message = JSON.parse('{"params":{"__proto__":{"uri":"file:///workspaces/proj/a.c"}}}');
  const back = mapper().incoming(message);
  assert.equal(Object.getPrototypeOf(back.params), Object.prototype);
  assert.equal(Object.hasOwn(back.params, '__proto__'), true);
});
