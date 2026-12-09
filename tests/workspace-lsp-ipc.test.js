'use strict';
// new-test-file: row 224 C2/C3, the editor's IPC to the language-server host and the
// mapping between a server's URIs and project paths (a new surface: the security seam).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createWorkspaceLspHandlers, METHODS } = require('../services/main/ipc-registration/workspace-lsp-ipc');
const mapping = require('../services/workspace-lsp-mapping');
const { pathToUri } = require('../services/workspace-lsp-host');
const { chooseLanguageServerProgram } = require('../services/main/ipc-registration/workspace-lsp-program-picker');

function tempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(check, label) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((done) => setTimeout(done, 5));
  }
}

function project(t) {
  const root = tempDir(t, 'jenny-lsp-ipc-root-');
  const outside = tempDir(t, 'jenny-lsp-ipc-out-');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'main.py'), 'x = 1\n');
  fs.writeFileSync(path.join(outside, 'secret.py'), 'y = 2\n');
  let linked = true;
  try {
    fs.symlinkSync(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (_error) {
    linked = false;
  }
  return { root, outside, linked };
}

function setup(t, { root, answers = {}, capabilities = null } = {}) {
  const calls = { sync: [], close: [], saved: [], request: [], confirm: 0, forget: 0, restart: [], programChanged: [] };
  const held = new Map(); // C8a: path -> holders, for the agent-only filter
  const events = [];
  let listener = null;
  let applyEdit = null;
  let activeRoot = root;
  const lsp = {
    updateDocument: async (r, language, doc) => { calls.sync.push({ r, language, ...doc }); return { ok: true, uri: pathToUri(doc.path), version: calls.sync.length }; },
    closeDocument: async (r, language, file) => { calls.close.push({ r, language, file }); return { ok: true }; },
    saveDocument: async (r, language, file) => { calls.saved.push({ r, language, file }); return { ok: true, sent: true }; },
    peekDocument: (_r, _language, file) => (held.has(file) ? { holders: held.get(file) } : null),
    request: async (r, language, method, params, options) => {
      calls.request.push({ r, language, method, params, options });
      const answer = answers[method];
      return typeof answer === 'function' ? answer(params, options) : (answer || { ok: true, result: null });
    },
    status: () => ({ state: 'ready', reason: '', server: 'x', capabilities }),
    subscribe: (fn) => { listener = fn; return () => { listener = null; }; },
  };
  const toolchain = {
    lsp,
    describeServers: async () => ({ ok: true, enabled: true, trusted: calls.confirm > calls.forget, languages: [] }),
    confirmProjectTooling: async () => { calls.confirm += 1; return { ok: true }; },
    forgetProjectTooling: async () => { calls.forget += 1; return { ok: true }; },
    restartServer: async (r, language) => { calls.restart.push(language); return { ok: true }; },
    serverProgramChanged: async (language) => { calls.programChanged.push(language); return { ok: true }; },
    setApplyEditHandler: (fn) => { applyEdit = fn; },
  };
  const handlers = createWorkspaceLspHandlers({
    toolchain, getRoot: () => activeRoot, sendEvent: (channel, payload) => events.push([channel, payload]),
  });
  t.after(() => handlers.dispose());
  return {
    handlers, calls, events, held,
    emit: (event) => listener?.(event),
    applyEdit: (...args) => applyEdit(...args),
    hasApplyEdit: () => typeof applyEdit === 'function',
    setRoot: (next) => { activeRoot = next; },
  };
}

test('documents: only paths inside the project reach a server, and links out are refused', async (t) => {
  const { root, linked } = project(t);
  const { handlers, calls } = setup(t, { root });
  assert.deepEqual(await handlers.sync({ path: 'src/main.py', languageId: 'python', text: 'x = 2\n' }), { ok: true, version: 1 });
  assert.equal(calls.sync[0].path, path.join(root, 'src', 'main.py'));
  assert.equal(calls.sync[0].language, 'python');
  // A file not saved yet is checked through its folder.
  assert.equal((await handlers.sync({ path: 'src/new.py', languageId: 'python', text: '' })).ok, true);
  for (const bad of ['../x.py', '/etc/passwd', 'C:/Windows/x.py', 'src/../../x.py', 'src//main.py', '', 'a\u0000b']) {
    assert.equal((await handlers.sync({ path: bad, languageId: 'python', text: '' })).code, 'bad_path', bad);
  }
  if (linked) assert.equal((await handlers.sync({ path: 'escape/secret.py', languageId: 'python', text: '' })).code, 'outside_root');
  assert.equal((await handlers.sync({ path: 'src/main.py', languageId: 'markdown', text: '' })).code, 'unsupported_language');
  assert.equal((await handlers.sync({ path: 'src/main.py', languageId: 'python', text: 'x'.repeat(400001) })).code, 'too_large');
  assert.deepEqual(await handlers.sync(null), { ok: false, code: 'bad_request' });
  assert.deepEqual(await handlers.close({ path: 'src/main.py', languageId: 'python' }), { ok: true });
  assert.equal(calls.close[0].file, path.join(root, 'src', 'main.py'));
  assert.equal(calls.sync.length, 2, 'nothing refused reached the host');
});

test('C8a: the unsaved flag goes with a sync; a save is passed on for a checked path only', async (t) => {
  const { root } = project(t);
  const { handlers, calls } = setup(t, { root });
  await handlers.sync({ path: 'src/main.py', languageId: 'python', text: 'x', unsaved: true });
  await handlers.sync({ path: 'src/main.py', languageId: 'python', text: 'x', unsaved: 'yes' });
  assert.deepEqual(calls.sync.map((doc) => doc.unsaved), [true, false]);
  assert.deepEqual(await handlers.saved({ path: 'src/main.py', languageId: 'python' }), { ok: true });
  assert.deepEqual(calls.saved, [{ r: root, language: 'python', file: path.join(root, 'src', 'main.py') }]);
  assert.equal((await handlers.saved({ path: '../x.py', languageId: 'python' })).code, 'bad_path');
  assert.deepEqual(await handlers.saved({ path: 'src/main.py', languageId: 'markdown' }), { ok: false, code: 'bad_request' });
  assert.deepEqual(await handlers.saved(null), { ok: false, code: 'bad_request' });
  assert.equal(calls.saved.length, 1);
});

test('C8a: diagnostics for a document only the agent holds stay out of the editor', async (t) => {
  const { root } = project(t);
  const { handlers, events, emit, held } = setup(t, { root });
  await handlers.sync({ path: 'src/main.py', languageId: 'python', text: '' });
  const file = path.join(root, 'src', 'main.py');
  const publish = () => emit({ type: 'notification', root, language: 'python', method: 'textDocument/publishDiagnostics', params: { uri: pathToUri(file), version: 1, diagnostics: [] } });
  held.set(file, ['agent']);
  publish();
  assert.equal(events.length, 0);
  held.delete(file); // the agent let go; a late answer (rust-analyzer's check) stays out too
  publish();
  assert.equal(events.length, 0);
  held.set(file, ['editor', 'agent']);
  publish();
  held.delete(file);
  publish();
  assert.deepEqual(events.map(([, payload]) => payload.type), ['diagnostics', 'diagnostics']);
});

test('requests: the method list is closed, parameters are rebuilt, the document is the checked one', async (t) => {
  const { root } = project(t);
  const { handlers, calls } = setup(t, { root });
  const ask = (payload) => handlers.request({ path: 'src/main.py', languageId: 'python', ...payload });
  assert.deepEqual(await ask({ method: 'workspace/executeCommand', params: { command: 'rm' } }), { ok: false, code: 'bad_request' }, 'not a listed command');
  assert.deepEqual(await ask({ method: 'shutdown' }), { ok: false, code: 'bad_request' });
  assert.deepEqual(await ask({ method: 'textDocument/didOpen' }), { ok: false, code: 'bad_request' });
  assert.deepEqual(await ask({ method: 'textDocument/hover', params: { position: { line: -1, character: 0 } } }), { ok: false, code: 'bad_request' });
  assert.deepEqual(await ask({ method: 'textDocument/hover', params: { position: { line: 3, character: 4 }, textDocument: { uri: 'file:///etc/passwd' }, extra: 1 } }), { ok: true, result: null });
  assert.deepEqual(calls.request[0].params, { position: { line: 3, character: 4 }, textDocument: { uri: pathToUri(path.join(root, 'src', 'main.py')) } });
  assert.deepEqual((await ask({ method: 'textDocument/rename', params: { position: { line: 0, character: 0 }, newName: 'a\nb' } })).code, 'bad_request');
  await ask({ method: 'textDocument/codeAction', params: { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, context: { diagnostics: [{ message: 'm', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, relatedInformation: [{ path: 'x' }] }], only: ['source'] } } });
  assert.deepEqual(calls.request.at(-1).params.context, {
    diagnostics: [{ message: 'm', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }], only: ['quickfix'], triggerKind: 2,
  });
  await handlers.request({ language: 'python', method: 'workspace/symbol', params: { query: 'cap' } });
  assert.deepEqual([calls.request.at(-1).params, calls.request.at(-1).options.timeoutMs], [{ query: 'cap' }, 30000]);
  assert.equal((await handlers.request({ language: 'go', method: 'workspace/symbol', params: { query: '' } })).code, 'unsupported_language');
  assert.equal((await ask({ method: 'completionItem/resolve', params: { label: 'x'.repeat(70 * 1024) } })).code, 'bad_request');
  assert.ok(Object.keys(METHODS).every((method) => !method.startsWith('textDocument/did')), 'document sync goes through sync and close only');
});

test('a command runs only when the server lists it', async (t) => {
  const { root } = project(t);
  const { handlers, calls } = setup(t, { root, capabilities: { executeCommandProvider: { commands: ['pyright.organizeimports'] } } });
  assert.deepEqual(await handlers.request({ language: 'python', method: 'workspace/executeCommand', params: { command: 'pyright.organizeimports', arguments: ['a'] } }), { ok: true, result: null });
  assert.deepEqual(calls.request[0].params, { command: 'pyright.organizeimports', arguments: ['a'] });
  assert.equal((await handlers.request({ language: 'python', method: 'workspace/executeCommand', params: { command: 'other' } })).code, 'bad_request');
});

test('answers: locations and symbols outside the project are dropped; an edit outside it is refused whole', async (t) => {
  const { root, outside } = project(t);
  const inside = pathToUri(path.join(root, 'src', 'main.py'));
  const away = pathToUri(path.join(outside, 'secret.py'));
  const range = { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } };
  const answers = {
    'textDocument/definition': { ok: true, result: [{ uri: inside, range }, { uri: away, range }, { targetUri: inside, targetRange: range, targetSelectionRange: range, originSelectionRange: range }] },
    'workspace/symbol': { ok: true, result: [{ name: 'a', kind: 12, location: { uri: inside, range } }, { name: 'b', kind: 12, location: { uri: away, range } }] },
    'textDocument/rename': (params) => ({ ok: true, result: { changes: params.newName === 'out' ? { [inside]: [{ range, newText: 'x' }], [away]: [{ range, newText: 'x' }] } : { [inside]: [{ range, newText: params.newName }] } } }),
  };
  const { handlers } = setup(t, { root, answers });
  const definition = await handlers.request({ path: 'src/main.py', languageId: 'python', method: 'textDocument/definition', params: { position: { line: 0, character: 0 } } });
  assert.deepEqual(definition.result, [{ path: 'src/main.py', range }, { path: 'src/main.py', range, originSelectionRange: range }]);
  const symbols = await handlers.request({ language: 'python', method: 'workspace/symbol', params: { query: '' } });
  assert.deepEqual(symbols.result, [{ name: 'a', kind: 12, containerName: '', path: 'src/main.py', range }]);
  const renamed = await handlers.request({ path: 'src/main.py', languageId: 'python', method: 'textDocument/rename', params: { position: { line: 0, character: 0 }, newName: 'y' } });
  assert.deepEqual(renamed, { ok: true, result: { changes: [{ path: 'src/main.py', edits: [{ range, newText: 'y' }] }] } });
  const refused = await handlers.request({ path: 'src/main.py', languageId: 'python', method: 'textDocument/rename', params: { position: { line: 0, character: 0 }, newName: 'out' } });
  assert.deepEqual(refused, { ok: false, code: 'outside_root' });
  assert.equal(JSON.stringify([definition, symbols, renamed]).includes(root), false, 'no absolute path reaches the renderer');
});

test('events: status and diagnostics of the active root only, mapped and bounded; nothing else', async (t) => {
  const { root, outside } = project(t);
  const { handlers, events, emit, setRoot } = setup(t, { root });
  await handlers.sync({ path: 'src/main.py', languageId: 'python', text: '' });
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
  emit({ type: 'status', root, language: 'python', state: 'ready', reason: '' });
  emit({ type: 'notification', root, language: 'python', method: 'textDocument/publishDiagnostics', params: {
    uri: pathToUri(path.join(root, 'src', 'main.py')), version: 3,
    diagnostics: [
      { range, message: 'm'.repeat(2000), severity: 1, source: 'pyright', code: 'reportX', codeDescription: { href: 'https://x' },
        relatedInformation: [{ location: { uri: pathToUri(path.join(outside, 'secret.py')), range }, message: 'there' }] },
      { message: 'no range' },
    ],
  } });
  emit({ type: 'notification', root, language: 'python', method: 'window/logMessage', params: { message: 'hi' } });
  emit({ type: 'notification', root, language: 'python', method: 'textDocument/publishDiagnostics', params: { uri: pathToUri(path.join(outside, 'secret.py')), diagnostics: [] } });
  setRoot(outside);
  emit({ type: 'status', root, language: 'python', state: 'off', reason: 'memory' });
  assert.deepEqual(events.map(([channel, payload]) => [channel, payload.type]), [['workspaceLsp.onEvent', 'status'], ['workspaceLsp.onEvent', 'diagnostics']]);
  const diagnostics = events[1][1];
  assert.deepEqual(Object.keys(diagnostics).sort(), ['diagnostics', 'language', 'path', 'type', 'version']);
  assert.equal(diagnostics.path, 'src/main.py');
  assert.equal(diagnostics.diagnostics.length, 1);
  assert.equal(diagnostics.diagnostics[0].message.length, 1000);
  assert.equal(diagnostics.diagnostics[0].codeDescription, undefined, 'links are not passed on');
  assert.equal(diagnostics.diagnostics[0].relatedInformation, undefined, 'a related place outside the project is dropped');
});

test('a server edit is shown to the editor and answered by it; outside the project or unanswered it is refused', async (t) => {
  const { root, outside } = project(t);
  const { handlers, events, applyEdit, hasApplyEdit, setRoot } = setup(t, { root });
  assert.equal(hasApplyEdit(), true);
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
  const edit = { changes: { [pathToUri(path.join(root, 'src', 'main.py'))]: [{ range, newText: 'z' }] } };
  const pending = applyEdit(root, 'python', { label: 'Fix it', edit });
  await waitFor(() => events.length === 1, 'the edit shown');
  const [, shown] = events.at(-1);
  assert.deepEqual({ ...shown, id: undefined }, { type: 'applyEdit', id: undefined, language: 'python', label: 'Fix it', edit: { changes: [{ path: 'src/main.py', edits: [{ range, newText: 'z' }] }] } });
  assert.deepEqual(handlers.answerApplyEdit({ id: shown.id, applied: true }), { ok: true });
  assert.deepEqual(await pending, { applied: true });
  assert.deepEqual(handlers.answerApplyEdit({ id: shown.id, applied: true }), { ok: false, code: 'unknown_edit' });

  const away = { changes: { [pathToUri(path.join(outside, 'secret.py'))]: [{ range, newText: 'z' }] } };
  assert.equal((await applyEdit(root, 'python', { edit: away })).applied, false);
  const create = { documentChanges: [{ kind: 'create', uri: pathToUri(path.join(root, 'new.py')) }] };
  assert.equal((await applyEdit(root, 'python', { edit: create })).applied, false);
  setRoot(outside);
  assert.deepEqual(await applyEdit(root, 'python', { edit }), { applied: false, failureReason: 'The project is not open.' });
  setRoot(root);
  const before = events.length;
  const waiting = applyEdit(root, 'python', { edit });
  await waitFor(() => events.length === before + 1, 'the second edit shown');
  handlers.dispose();
  assert.deepEqual(await waiting, { applied: false, failureReason: 'Jenny is closing.' });
  assert.equal(hasApplyEdit(), false, 'disposing clears the handler');
});

test('permission and server actions act on the active root; a request can be cancelled by id', async (t) => {
  const { root } = project(t);
  let hung = null;
  const answers = { 'textDocument/hover': (_params, options) => new Promise((resolve) => { hung = resolve; options.signal.addEventListener('abort', () => resolve({ ok: false, code: 'cancelled' })); }) };
  const { handlers, calls, setRoot } = setup(t, { root, answers });
  assert.equal((await handlers.confirm()).trusted, true);
  assert.equal((await handlers.forget()).trusted, false);
  assert.equal((await handlers.restart({ language: 'rust' })).ok, true);
  assert.deepEqual(calls.restart, ['rust']);
  assert.deepEqual(await handlers.restart({ language: 'go' }), { ok: false, code: 'bad_request' });
  assert.deepEqual(await handlers.programChanged({ language: 'cpp' }), { ok: true });
  assert.deepEqual(calls.programChanged, ['cpp']);
  const pending = handlers.request({ requestId: 'r1', path: 'src/main.py', languageId: 'python', method: 'textDocument/hover', params: { position: { line: 0, character: 0 } } });
  await waitFor(() => hung, 'the request reaching the host');
  assert.equal((await handlers.request({ requestId: 'r1', path: 'src/main.py', languageId: 'python', method: 'textDocument/hover', params: { position: { line: 0, character: 0 } } })).code, 'busy');
  handlers.cancel({ requestId: 'r1' });
  assert.deepEqual(await pending, { ok: false, code: 'cancelled' });
  setRoot('');
  assert.deepEqual(await handlers.describe(), { ok: false, code: 'no_root' });
  assert.deepEqual(await handlers.sync({ path: 'src/main.py', languageId: 'python', text: '' }), { ok: false, code: 'no_root' });
});

test('mapping: a workspace edit with a file operation or a bad range is refused; documentChanges map like changes', () => {
  const root = path.resolve(os.tmpdir(), 'jenny-map-root');
  const mapper = mapping.createPathMapper({ root, platform: process.platform });
  const uri = pathToUri(path.join(root, 'a', 'b.rs'));
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } };
  assert.deepEqual(mapping.mapWorkspaceEdit({ documentChanges: [{ textDocument: { uri, version: 1 }, edits: [{ range, newText: 'x' }] }] }, mapper),
    { ok: true, edit: { changes: [{ path: 'a/b.rs', edits: [{ range, newText: 'x' }] }] } });
  assert.equal(mapping.mapWorkspaceEdit({ documentChanges: [{ kind: 'rename', oldUri: uri, newUri: uri }] }, mapper).code, 'unsupported_edit');
  assert.equal(mapping.mapWorkspaceEdit({ changes: { [uri]: [{ range: { start: { line: -1, character: 0 }, end: range.end }, newText: 'x' }] } }, mapper).code, 'bad_edit');
  assert.equal(mapping.mapWorkspaceEdit({ changes: { [pathToUri(root)]: [] } }, mapper).code, 'outside_root', 'the root itself is no file');
  assert.equal(mapping.mapWorkspaceEdit('x', mapper).code, 'bad_edit');
  assert.deepEqual(mapping.mapCodeActions([
    { title: 'Fix', kind: 'quickfix', edit: { changes: { [uri]: [{ range, newText: 'y' }] } } },
    { title: 'Refactor', kind: 'refactor.extract' },
    { title: 'Cmd', command: 'x' },
  ], mapper).map((action) => action.title), ['Fix']);
  if (process.platform === 'win32') {
    // A server's own spelling of the drive (`file:///g%3A/...`) maps to the same project path.
    const spelled = `file:///${root[0].toLowerCase()}%3A${root.slice(2).replace(/\\/g, '/')}/a/b.rs`;
    assert.equal(mapper.toRelative(spelled), 'a/b.rs');
  }
  assert.equal(mapping.cleanRelativePath('a\\b.rs'), 'a/b.rs');
});

test('the program picker answers a local executable, and refuses a launcher or a network path', async () => {
  const pick = (filePaths, platform = 'win32') => chooseLanguageServerProgram({ dialog: { showOpenDialog: async () => ({ canceled: false, filePaths }) }, platform });
  assert.deepEqual(await pick(['C:\\LLVM\\bin\\clangd.exe']), { ok: true, picked: true, path: 'C:\\LLVM\\bin\\clangd.exe' });
  assert.deepEqual(await pick(['C:\\npm\\pyright.cmd']), { ok: false, picked: false, reason: 'launcher' });
  assert.deepEqual(await pick(['\\\\server\\share\\clangd.exe']), { ok: false, picked: false, reason: 'network_path' });
  assert.deepEqual(await pick([]), { ok: true, picked: false });
  assert.deepEqual(await chooseLanguageServerProgram({ dialog: null }), { ok: false, picked: false, reason: 'unavailable' });
});
