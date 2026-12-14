'use strict';
// new-test-file: the first lane for row 224 Track C (the Electron language-server host
// over the toolchain client and the stand-in helper's scripted server).

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createContainerPaths } = require('../services/workspace-container-paths');
const { createToolchainClient } = require('../services/workspace-toolchain-client');
const { createLspHost, pathToUri, uriToPath } = require('../services/workspace-lsp-host');

const FIXTURE = path.join(__dirname, 'fixtures', 'fake-toolchain-helper.js');
const ROOT = fs.realpathSync(os.tmpdir());
const FILE = path.join(ROOT, 'main.c');

async function waitFor(check, label, limitMs = 4000) {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}

function setup(t, { host: hostOptions = {}, client: clientOptions = {} } = {}) {
  const state = {
    spawns: 0, child: null, trusted: true, enabled: true, events: [],
    server: { ok: true, server: { id: 'clangd', program: '/tools/clangd', args: ['--log=error'], initializationOptions: { a: 1 }, settings: { a: { b: 7 } } } },
  };
  const spawnImpl = (_file, _args, options) => {
    state.spawns += 1;
    state.child = childProcess.spawn(process.execPath, [FIXTURE, 'normal'], options);
    return state.child;
  };
  const client = createToolchainClient({
    binaryPath: 'fake-helper', spawnImpl, startTimeoutMs: 5000, requestTimeoutMs: 5000, stopTimeoutMs: 1000, idleStopMs: 0, ...clientOptions,
  });
  const host = createLspHost({
    client,
    resolveServer: () => state.server,
    checkTrust: async () => ({ trusted: state.trusted }),
    getEnv: () => ({ PATH: '/bin', PROJECT_SECRET: 'never-shown' }),
    isEnabled: () => state.enabled,
    restartDelaysMs: [20, 20],
    ...hostOptions,
  });
  host.subscribe((event) => state.events.push(event));
  t.after(async () => {
    host.dispose();
    await client.stop();
  });
  const ask = (method, params, options) => host.request(ROOT, 'cpp', method, params, options);
  const notes = (method) => state.events.filter((event) => event.type === 'notification' && event.method === method);
  const states = () => state.events.filter((event) => event.type === 'status').map((event) => `${event.state}:${event.reason}`);
  return { state, client, host, ask, notes, states };
}

test('the first request starts the server: trust, the resolved program, the environment, initialize', async (t) => {
  const { state, host, ask, states } = setup(t);
  assert.deepEqual(host.status(ROOT, 'cpp'), { state: 'stopped', reason: '', server: '', capabilities: null });
  const [spawned, echoed] = await Promise.all([ask('test/spawn'), ask('test/echo', { n: 1 })]);
  assert.equal(spawned.ok, true, JSON.stringify(spawned));
  assert.deepEqual(echoed, { ok: true, result: { n: 1 } });
  const { result } = spawned;
  assert.equal(result.program, '/tools/clangd');
  assert.deepEqual(result.args, ['--log=error']);
  assert.equal(result.root, ROOT);
  assert.equal(result.language, 'cpp');
  assert.deepEqual(result.env, ['PATH', 'PROJECT_SECRET']);
  assert.equal(result.opens, 1, 'two callers share one start');
  assert.equal(result.initialized, true);
  assert.equal(result.init.rootUri, pathToUri(ROOT));
  assert.deepEqual(result.init.initializationOptions, { a: 1 });
  assert.deepEqual(result.init.workspaceFolders, [{ uri: pathToUri(ROOT), name: 'workspace' }]);
  assert.equal(result.init.capabilities.workspace.configuration, true);
  assert.deepEqual(host.status(ROOT, 'cpp'), {
    state: 'ready', reason: '', server: 'clangd', capabilities: { textDocumentSync: 1, hoverProvider: true },
  });
  assert.deepEqual(states(), ['starting:', 'ready:']);
  assert.equal(state.spawns, 1);
  assert.equal(JSON.stringify(state.events).includes('never-shown'), false);
});

test('nothing starts without trust, with the flag off, or with no server; each is asked again next time', async (t) => {
  const { state, host, ask } = setup(t);
  state.trusted = false;
  assert.deepEqual(await ask('test/echo', {}), { ok: false, code: 'needs_trust' });
  assert.deepEqual(await host.updateDocument(ROOT, 'cpp', { path: FILE, text: 'int x;', languageId: 'c' }), { ok: false, code: 'needs_trust' });
  assert.equal(state.spawns, 0, 'the helper is not even started');
  assert.equal(host.status(ROOT, 'cpp').reason, 'needs_trust');
  state.trusted = true;
  state.server = { ok: false, code: 'not_found' };
  assert.deepEqual(await ask('test/echo', {}), { ok: false, code: 'not_found' });
  state.enabled = false;
  assert.deepEqual(await ask('test/echo', {}), { ok: false, code: 'disabled' });
  assert.equal(host.status(ROOT, 'cpp').reason, 'disabled');
  assert.equal(state.spawns, 0);
  state.enabled = true;
  state.server = { ok: true, server: { id: 'clangd', program: 'missing', args: [] } };
  assert.deepEqual(await ask('test/echo', {}), { ok: false, code: 'spawn_failed' });
  state.server = { ok: true, server: { id: 'clangd', program: '/tools/clangd', args: [] } };
  // The document offered while nothing ran is sent now.
  assert.deepEqual((await ask('test/docs')).result.map((doc) => [doc.uri, doc.version, doc.text]), [[pathToUri(FILE), 1, 'int x;']]);
  assert.deepEqual(await ask('bad', null), { ok: false, code: 'server_error', error: { code: -32601, message: 'unknown' } });
  assert.deepEqual(await host.request('', 'cpp', 'x'), { ok: false, code: 'bad_params' });
});

test('documents are opened, replaced whole with rising versions, and closed', async (t) => {
  const { host, ask, notes } = setup(t, { host: { maxDocuments: 2, maxDocumentChars: 20 } });
  const uri = pathToUri(FILE);
  assert.deepEqual(await host.updateDocument(ROOT, 'cpp', { path: FILE, text: 'int a;', languageId: 'c' }), { ok: true, uri, version: 1 });
  assert.deepEqual(await host.updateDocument(ROOT, 'cpp', { path: FILE, text: 'int b;', languageId: 'c' }), { ok: true, uri, version: 2 });
  assert.deepEqual((await ask('test/docs')).result, [{ uri, version: 2, text: 'int b;', languageId: 'c' }]);
  await waitFor(() => notes('textDocument/publishDiagnostics').length === 2, 'two diagnostics');
  assert.deepEqual(notes('textDocument/publishDiagnostics')[1], {
    type: 'notification', root: ROOT, language: 'cpp', method: 'textDocument/publishDiagnostics', params: { uri, version: 2, diagnostics: [] },
  });
  assert.equal(uriToPath(notes('textDocument/publishDiagnostics')[0].params.uri), FILE);

  const second = path.join(ROOT, 'b.c');
  assert.equal((await host.updateDocument(ROOT, 'cpp', { path: second, text: '', languageId: 'c' })).ok, true);
  assert.deepEqual(await host.updateDocument(ROOT, 'cpp', { path: path.join(ROOT, 'c.c'), text: '', languageId: 'c' }), { ok: false, code: 'too_many_documents' });
  // A text over the limit is refused and the copy the server had is closed.
  assert.deepEqual(await host.updateDocument(ROOT, 'cpp', { path: second, text: 'x'.repeat(21), languageId: 'c' }), { ok: false, code: 'too_large' });
  assert.deepEqual(await host.closeDocument(ROOT, 'cpp', FILE), { ok: true });
  assert.deepEqual((await ask('test/docs')).result, []);
  assert.deepEqual(await host.updateDocument(ROOT, 'cpp', { path: FILE, text: 5, languageId: 'c' }), { ok: false, code: 'bad_params' });
});

test('C8a: a document the editor and the agent both hold stays open until both let go; saves reach a server that asked', async (t) => {
  const { state, host, ask } = setup(t);
  state.server.server.args = ['save'];
  const uri = pathToUri(FILE);
  assert.deepEqual(await host.updateDocument(ROOT, 'cpp', { path: FILE, text: 'int a;', languageId: 'c', unsaved: true }), { ok: true, uri, version: 1 });
  assert.deepEqual(host.peekDocument(ROOT, 'cpp', FILE), { uri, version: 1, text: 'int a;', holders: ['editor'], unsaved: true });
  assert.deepEqual(host.listSessions(), [{ root: ROOT, language: 'cpp', state: 'ready', editorDocuments: 1 }]);
  // The agent's copy does not touch the editor's unsaved flag.
  assert.equal((await host.updateDocument(ROOT, 'cpp', { path: FILE, text: 'int b;', languageId: 'c', holder: 'agent' })).version, 2);
  assert.deepEqual(host.peekDocument(ROOT, 'cpp', FILE).holders, ['editor', 'agent']);
  assert.equal(host.peekDocument(ROOT, 'cpp', FILE).unsaved, true);
  assert.deepEqual(await host.saveDocument(ROOT, 'cpp', FILE), { ok: true, sent: true });
  assert.equal(host.peekDocument(ROOT, 'cpp', FILE).unsaved, false);
  assert.deepEqual((await ask('test/saves')).result, [uri]);
  await host.closeDocument(ROOT, 'cpp', FILE, 'editor');
  assert.deepEqual(host.peekDocument(ROOT, 'cpp', FILE).holders, ['agent']);
  assert.equal((await ask('test/docs')).result.length, 1, 'still open for the agent');
  assert.deepEqual(host.listSessions()[0].editorDocuments, 0);
  await host.closeDocument(ROOT, 'cpp', FILE, 'agent');
  assert.equal(host.peekDocument(ROOT, 'cpp', FILE), null);
  assert.deepEqual((await ask('test/docs')).result, []);
  assert.deepEqual(await host.saveDocument(ROOT, 'cpp', FILE), { ok: true }, 'nothing held, nothing sent');
  assert.deepEqual(await host.updateDocument(ROOT, 'cpp', { path: FILE, text: '', languageId: 'c', holder: 'model' }), { ok: false, code: 'bad_params' });
});

test('C8a: a server that did not ask for saves is not told', async (t) => {
  const { host, ask } = setup(t);
  await host.updateDocument(ROOT, 'cpp', { path: FILE, text: 'int a;', languageId: 'c' });
  assert.deepEqual(await host.saveDocument(ROOT, 'cpp', FILE), { ok: true, sent: false });
  assert.deepEqual((await ask('test/saves')).result, []);
});

test('what a server asks of its client is answered: configuration from the server settings, the rest refused', async (t) => {
  const { ask } = setup(t);
  assert.deepEqual((await ask('test/ask', {})).result, { answer: [7, { a: { b: 7 } }], error: null });
  assert.deepEqual((await ask('test/ask', { method: 'client/registerCapability', params: {} })).result, { answer: null, error: null });
  assert.deepEqual((await ask('test/ask', { method: 'workspace/applyEdit', params: { edit: {} } })).result.answer.applied, false, 'no handler: refused');
  assert.deepEqual((await ask('test/ask', { method: 'workspace/diagnostic/refresh' })).result, { answer: null, error: null });
  assert.deepEqual((await ask('test/ask', { method: 'workspace/workspaceFolders' })).result.answer, [{ uri: pathToUri(ROOT), name: 'workspace' }]);
  assert.deepEqual((await ask('test/ask', { method: 'custom/open', params: {} })).result, { answer: null, error: { code: -32601, message: 'Not supported.' } });
});

test('C2: the client offers the editor features and nothing that creates, renames or deletes files', async (t) => {
  const { ask } = setup(t);
  const { capabilities } = (await ask('test/spawn')).result.init;
  assert.equal(capabilities.workspace.applyEdit, true);
  assert.deepEqual(capabilities.workspace.workspaceEdit.resourceOperations, []);
  assert.deepEqual(capabilities.textDocument.codeAction.codeActionLiteralSupport.codeActionKind.valueSet, ['quickfix']);
  assert.equal(capabilities.textDocument.rename.prepareSupport, true);
  assert.equal(capabilities.textDocument.documentSymbol.hierarchicalDocumentSymbolSupport, true);
  assert.ok(capabilities.textDocument.diagnostic, 'pull diagnostics');
  assert.deepEqual(capabilities.general.positionEncodings, ['utf-16']);
});

test('C1: each server opens with its own memory limit and idle time', async (t) => {
  const { state, ask } = setup(t);
  state.server = { ok: true, server: { id: 'pyright', program: '/tools/pyright', args: [], memoryLimitMb: 4096, idleMs: 600000 } };
  const { result } = await ask('test/spawn');
  assert.deepEqual([result.memoryLimitMb, result.idleMs], [4096, 600000]);
});

test('C2: a server that answers diagnostics on request is asked after each change, and the answer is handed on', async (t) => {
  const { state, host, ask, notes } = setup(t);
  state.server = { ok: true, server: { id: 'typescript', program: '/tools/tsc', args: ['pull'] } };
  const uri = pathToUri(FILE);
  await host.updateDocument(ROOT, 'cpp', { path: FILE, text: 'a', languageId: 'c' });
  await waitFor(() => notes('textDocument/publishDiagnostics').length === 1, 'the first pull');
  assert.deepEqual(notes('textDocument/publishDiagnostics')[0].params, {
    uri, version: 1, diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: 'v1' }],
  });
  await host.updateDocument(ROOT, 'cpp', { path: FILE, text: 'b', languageId: 'c' });
  await waitFor(() => notes('textDocument/publishDiagnostics').length === 2, 'the second pull');
  assert.equal(notes('textDocument/publishDiagnostics')[1].params.diagnostics[0].message, 'v2');
  assert.equal(host.describe(ROOT, 'cpp').pullsDiagnostics, true);
  // A refresh asks again; the server has the same version, answers `unchanged`, and nothing new is handed on.
  assert.deepEqual((await ask('test/ask', { method: 'workspace/diagnostic/refresh' })).result.answer, null);
  await waitFor(async () => (await ask('test/pulled')).result >= 3, 'the refresh pull');
  assert.equal(notes('textDocument/publishDiagnostics').length, 2);
});

test('C3: a server edit goes to the editor, and its answer (or a refusal on failure) goes back', async (t) => {
  const seen = [];
  let reply = { applied: true };
  const { ask } = setup(t, {
    host: {
      onApplyEdit: async (root, language, params) => {
        seen.push([root, language, params.label]);
        if (reply === 'throw') throw new Error('boom');
        return reply;
      },
    },
  });
  const edit = { changes: { [pathToUri(FILE)]: [] } };
  assert.deepEqual((await ask('test/ask', { method: 'workspace/applyEdit', params: { label: 'Fix', edit } })).result.answer, { applied: true });
  assert.deepEqual(seen, [[ROOT, 'cpp', 'Fix']]);
  reply = { applied: false, failureReason: 'Cancelled' };
  assert.deepEqual((await ask('test/ask', { method: 'workspace/applyEdit', params: { edit } })).result.answer, { applied: false, failureReason: 'Cancelled' });
  reply = 'throw';
  assert.deepEqual((await ask('test/ask', { method: 'workspace/applyEdit', params: { edit } })).result.answer, { applied: false, failureReason: 'Not applied.' });
  assert.equal((await ask('test/ask', { method: 'workspace/applyEdit', params: {} })).result.answer.applied, false, 'no edit: refused unseen');
  assert.equal(seen.length, 3);
});

test('wake starts the servers that have documents waiting; stopRoot and stopLanguage end them and keep the documents', async (t) => {
  const { state, host, ask } = setup(t);
  state.trusted = false;
  assert.equal((await host.updateDocument(ROOT, 'cpp', { path: FILE, text: 'int a;', languageId: 'c' })).code, 'needs_trust');
  state.trusted = true;
  await host.wake(ROOT);
  assert.equal(host.status(ROOT, 'cpp').state, 'ready');
  assert.deepEqual(host.describe(ROOT, 'cpp'), { state: 'ready', reason: '', label: 'clangd', version: '', source: '', pullsDiagnostics: false });
  await host.stopRoot(ROOT);
  assert.equal(host.status(ROOT, 'cpp').state, 'stopped');
  assert.equal((await ask('test/docs')).result.length, 1, 'the document is sent again on the next start');
  await host.stopLanguage('cpp');
  assert.equal(host.status(ROOT, 'cpp').state, 'stopped');
  assert.equal(state.spawns, 1);
});

test('a request that times out or is abandoned is cancelled in the server and its late answer dropped', async (t) => {
  const { ask, notes } = setup(t);
  assert.deepEqual(await ask('test/hang', {}, { timeoutMs: 40 }), { ok: false, code: 'timeout' });
  const abort = new AbortController();
  const pending = ask('test/hang', {}, { signal: abort.signal });
  await ask('test/echo', {});
  abort.abort();
  assert.deepEqual(await pending, { ok: false, code: 'cancelled' });
  await waitFor(() => notes('test/cancelled').length === 2, 'two cancellations');
  const already = new AbortController();
  already.abort();
  assert.deepEqual(await ask('test/hang', {}, { signal: already.signal }), { ok: false, code: 'cancelled' });
  assert.equal(notes('test/cancelled').length, 2, 'a request never sent is not cancelled');
  assert.deepEqual(await ask('test/error'), { ok: false, code: 'server_error', error: { code: -32000, message: 'no' } });
});

test('a crashed server is started again with its documents, up to the limit; restart() brings it back', async (t) => {
  const { host, ask, states } = setup(t);
  await host.updateDocument(ROOT, 'cpp', { path: FILE, text: 'int a;', languageId: 'c' });
  const hanging = ask('test/hang');
  assert.deepEqual(await ask('test/exit', { reason: 'crashed', code: 3 }), { ok: false, code: 'server_exited' });
  assert.deepEqual(await hanging, { ok: false, code: 'server_exited' });
  assert.equal(host.status(ROOT, 'cpp').reason, 'crashed');
  await waitFor(() => host.status(ROOT, 'cpp').state === 'ready', 'the first restart');
  assert.deepEqual((await ask('test/docs')).result.map((doc) => [doc.version, doc.text]), [[1, 'int a;']]);
  assert.equal((await ask('test/spawn')).result.opens, 2);

  await ask('test/exit', { reason: 'exited', code: 0 });
  await waitFor(() => host.status(ROOT, 'cpp').state === 'ready', 'the second restart');
  await ask('test/exit', { reason: 'protocol' });
  assert.deepEqual(host.status(ROOT, 'cpp'), { state: 'off', reason: 'crash_limit', server: 'clangd', capabilities: null });
  assert.deepEqual(await ask('test/echo', {}), { ok: false, code: 'crash_limit' });
  assert.deepEqual(await host.restart(ROOT, 'cpp'), { ok: true });
  assert.equal((await ask('test/docs')).result.length, 1);
  assert.deepEqual(states().slice(-4), ['off:crash_limit', 'stopped:', 'starting:', 'ready:']);
});

test('with no document open a crashed server waits for the next use, and not before the delay', async (t) => {
  const { host, ask } = setup(t, { host: { restartDelaysMs: [150] } });
  await ask('test/echo', {});
  await ask('test/exit', { reason: 'crashed' });
  assert.deepEqual(await ask('test/echo', {}), { ok: false, code: 'restarting' });
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(host.status(ROOT, 'cpp').state, 'stopped', 'nothing restarted it meanwhile');
  assert.deepEqual(await ask('test/echo', { again: true }), { ok: true, result: { again: true } });
});

test('a server that ends before initialize, or outgrows its memory, stays off; an idle one starts on the next use', async (t) => {
  const { state, host, ask } = setup(t);
  state.server = { ok: true, server: { id: 'clangd', program: '/tools/clangd', args: ['no-init'] } };
  assert.deepEqual(await ask('test/echo', {}), { ok: false, code: 'start_failed' });
  assert.deepEqual(await ask('test/echo', {}), { ok: false, code: 'start_failed' });
  assert.equal(host.status(ROOT, 'cpp').state, 'off');
  state.server = { ok: true, server: { id: 'clangd', program: '/tools/clangd', args: [] } };
  assert.deepEqual(await host.restart(ROOT, 'cpp'), { ok: true });

  await ask('test/exit', { reason: 'idle' });
  assert.deepEqual([host.status(ROOT, 'cpp').state, host.status(ROOT, 'cpp').reason], ['stopped', 'idle']);
  assert.equal((await ask('test/echo', {})).ok, true);

  await ask('test/exit', { reason: 'memory' });
  assert.deepEqual(await ask('test/echo', {}), { ok: false, code: 'memory' });
});

test('an initialize that never answers ends the start, and the server is closed in the helper', async (t) => {
  const { state, client, host, ask, states } = setup(t, { host: { initializeTimeoutMs: 40 } });
  state.server = { ok: true, server: { id: 'clangd', program: '/tools/clangd', args: ['hang-init'] } };
  assert.deepEqual(await ask('test/echo', {}), { ok: false, code: 'start_failed' });
  assert.deepEqual(states(), ['starting:', 'off:start_failed']);
  // Closed in the helper: the root is free for a new server at once.
  await waitFor(async () => (await client.request('lsp.open', { root: ROOT, language: 'cpp', program: '/tools/probe' })).existing === false, 'the close');
  state.server = { ok: true, server: { id: 'clangd', program: '/tools/clangd', args: [] } };
  // `restart` finds the probe's server, which this host never started, and replaces it.
  assert.deepEqual(await host.restart(ROOT, 'cpp'), { ok: true });
  assert.equal((await ask('test/spawn')).result.program, '/tools/clangd');
});

test('a server the helper still has from an abandoned start is ended before a new one opens', async (t) => {
  const { state, client, ask } = setup(t);
  // A server this host does not know about is already running for the root.
  const stray = await client.request('lsp.open', { root: ROOT, language: 'cpp', program: '/tools/old' });
  assert.equal(stray.existing, false);
  const spawned = await ask('test/spawn');
  assert.equal(spawned.result.opens, 2, 'the stray one was ended and a new one opened');
  assert.equal(spawned.result.program, '/tools/clangd');
  assert.equal(state.spawns, 1);
});

test('the helper stays up while a server lives and idles out once the project is closed', async (t) => {
  const { state, client, host, ask } = setup(t, { client: { idleStopMs: 60 } });
  await ask('test/echo', {});
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(client.isRunning(), true, 'held by the live server');
  await host.closeRoot(ROOT);
  assert.deepEqual(host.status(ROOT, 'cpp'), { state: 'stopped', reason: '', server: '', capabilities: null });
  await waitFor(() => !client.isRunning(), 'the idle stop');
  assert.equal((await ask('test/echo', { back: 1 })).ok, true, 'the next use starts helper and server again');
  assert.equal(state.spawns, 2);
});

test('a helper that dies takes its servers with it; the next use starts both again', async (t) => {
  const { state, host, ask } = setup(t, { host: { restartDelaysMs: [0, 0] } });
  await ask('test/echo', {});
  state.child.kill();
  await waitFor(() => host.status(ROOT, 'cpp').state === 'stopped', 'the exit');
  assert.equal(host.status(ROOT, 'cpp').reason, 'crashed');
  assert.equal((await ask('test/echo', {})).ok, true);
  assert.equal(state.spawns, 2);
});

test('file URIs map to paths whatever the escaping', { skip: process.platform === 'win32' ? false : 'drive-letter URIs are a Windows case' }, () => {
  assert.equal(uriToPath('file:///d%3A/Work/a%20b/main.c'), 'd:\\Work\\a b\\main.c');
  assert.equal(uriToPath(pathToUri('D:\\Work\\a b\\main.c')), 'D:\\Work\\a b\\main.c');
  assert.equal(uriToPath('untitled:1'), null);
  assert.equal(uriToPath('file://%zz'), null);
});

test('a start only the agent asked for tells the resolver to leave the project\'s own servers out', async (t) => {
  const queries = [];
  const { host } = setup(t, { host: { resolveServer: (query) => { queries.push(query.projectLocal); return { ok: false, code: 'not_found' }; } } });
  await host.updateDocument(ROOT, 'cpp', { path: FILE, text: 'int a;', languageId: 'c', holder: 'agent' });
  await host.updateDocument(ROOT, 'cpp', { path: FILE, text: 'int a;', languageId: 'c' });
  assert.deepEqual(queries, [false, true]);
});

// D3: a dev container is open. The fake tools wrap the program the way the `devcontainer`
// CLI would, and `recordedSends` keeps the messages the host writes to the server.
function containerTools(overrides = {}) {
  const calls = [];
  const tools = {
    name: 'devcontainer',
    env: { PATH: '/usr/bin', DC_TOKEN: 'never-shown' },
    cwd: ROOT,
    paths: createContainerPaths({ root: ROOT, workspaceFolder: '/workspaces/proj' }),
    exec: async (command, options) => {
      calls.push([command, options]);
      return { ok: true, code: 0, stdout: '/usr/bin/clangd\n', stderr: '', truncated: false };
    },
    wrapSpawn: (file, args) => ({ file: 'devcontainer', args: ['exec', '--workspace-folder', ROOT, file, ...args] }),
    ...overrides,
  };
  return { tools, calls };
}

function recordedSends() {
  const sent = [];
  const spawnImpl = (_file, _args, options) => {
    const child = childProcess.spawn(process.execPath, [FIXTURE, 'normal'], options);
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (chunk, ...rest) => {
      for (const line of String(chunk).split('\n')) {
        const frame = line ? JSON.parse(line) : null;
        if (frame?.method === 'lsp.send') sent.push(frame.params.message);
      }
      return write(chunk, ...rest);
    };
    return child;
  };
  return { sent, spawnImpl };
}

test('D3: in a dev container the server starts through the CLI, with a container root and no process id', async (t) => {
  const { tools, calls } = containerTools();
  const { sent, spawnImpl } = recordedSends();
  const roots = [];
  const { host, ask, states } = setup(t, { host: { getContainer: (root) => { roots.push(root); return tools; } }, client: { spawnImpl } });
  const { result } = await ask('test/spawn');
  assert.equal(result.program, 'devcontainer');
  assert.deepEqual(result.args, ['exec', '--workspace-folder', ROOT, '/usr/bin/clangd']);
  assert.deepEqual(result.env, ['PATH', 'DC_TOKEN'], 'the container tools own the environment');
  assert.equal(result.memoryLimitMb, 2048);
  assert.equal(result.init.processId, null);
  assert.deepEqual(roots, [ROOT]);
  assert.deepEqual(calls, [[['sh', '-c', 'command -v "$1"', 'sh', 'clangd'], { timeoutMs: 15000 }]], 'one lookup per start');
  const init = sent.find((message) => message.method === 'initialize').params;
  assert.equal(init.processId, null);
  assert.equal(init.rootUri, 'file:///workspaces/proj');
  assert.equal(init.rootPath, '/workspaces/proj');
  assert.deepEqual(init.workspaceFolders, [{ uri: 'file:///workspaces/proj', name: 'workspace' }]);
  assert.equal(result.init.rootUri, pathToUri(ROOT), 'what the server echoes comes back as this PC names it');
  assert.deepEqual(host.describe(ROOT, 'cpp'), { state: 'ready', reason: '', label: 'clangd', version: '', source: 'container', pullsDiagnostics: false });
  assert.deepEqual(states(), ['starting:', 'ready:']);
});

test('D3: documents reach the container server under container names and its answers come back under this PC\'s', async (t) => {
  const { tools } = containerTools();
  const { sent, spawnImpl } = recordedSends();
  const edits = [];
  const { host, ask, notes } = setup(t, {
    host: { getContainer: () => tools, onApplyEdit: async (_root, _language, params) => { edits.push(params); return { applied: true }; } },
    client: { spawnImpl },
  });
  const uri = pathToUri(FILE);
  await host.updateDocument(ROOT, 'cpp', { path: FILE, text: 'see file:///workspaces/proj/x.c', languageId: 'c' });
  const opened = sent.find((message) => message.method === 'textDocument/didOpen').params.textDocument;
  assert.deepEqual([opened.uri, opened.text], ['file:///workspaces/proj/main.c', 'see file:///workspaces/proj/x.c']);
  await waitFor(() => notes('textDocument/publishDiagnostics').length === 1, 'the diagnostics');
  assert.equal(notes('textDocument/publishDiagnostics')[0].params.uri, uri);
  // The server asks for an edit of the file it was given by its container name.
  const edit = { changes: { [uri]: [] } };
  assert.deepEqual((await ask('test/ask', { method: 'workspace/applyEdit', params: { edit } })).result.answer, { applied: true });
  assert.deepEqual(Object.keys(edits[0].edit.changes), [uri]);
  assert.equal(sent.find((message) => message.method === 'test/ask').params.params.edit.changes['file:///workspaces/proj/main.c'].length, 0);
  assert.deepEqual((await ask('test/ask', { method: 'workspace/workspaceFolders' })).result.answer, [{ uri: pathToUri(ROOT), name: 'workspace' }]);
  assert.deepEqual(sent.find((message) => message.id === 'srv-1' && Array.isArray(message.result)).result, [{ uri: 'file:///workspaces/proj', name: 'workspace' }]);
  assert.equal(JSON.stringify(sent).includes(ROOT.replaceAll('\\', '\\\\')), false, 'no path of this PC reaches the server');
});

test('D3: a message naming a file outside the project is refused and never sent', async (t) => {
  const { tools } = containerTools();
  const { sent, spawnImpl } = recordedSends();
  const { host, ask } = setup(t, { host: { getContainer: () => tools }, client: { spawnImpl } });
  const outside = path.join(ROOT, '..', 'elsewhere.c');
  assert.deepEqual(await ask('textDocument/hover', { textDocument: { uri: pathToUri(outside) } }), { ok: false, code: 'outside_container' });
  assert.deepEqual(await host.updateDocument(ROOT, 'cpp', { path: outside, text: 'x', languageId: 'c' }), { ok: false, code: 'outside_container' });
  assert.equal(JSON.stringify(sent).includes('elsewhere'), false);
  assert.deepEqual(await ask('test/echo', { n: 1 }), { ok: true, result: { n: 1 } }, 'the session is still alive and the refused request left nothing pending');
  // A document outside the project does not keep the server from starting again.
  await host.stop(ROOT, 'cpp');
  assert.deepEqual(await ask('test/echo', { n: 2 }), { ok: true, result: { n: 2 } });
  assert.equal(host.status(ROOT, 'cpp').state, 'ready');
});

test('D3: no container, a throwing hook or a closed container is today\'s behaviour; a restart follows the container', async (t) => {
  for (const getContainer of [() => null, () => { throw new Error('boom'); }]) {
    const { ask } = setup(t, { host: { getContainer } });
    const { result } = await ask('test/spawn');
    assert.deepEqual([result.program, result.args, result.init.processId], ['/tools/clangd', ['--log=error'], process.pid]);
  }
  let current = containerTools().tools;
  const { host, ask } = setup(t, { host: { getContainer: () => current } });
  assert.equal((await ask('test/spawn')).result.program, 'devcontainer');
  await host.stop(ROOT, 'cpp');
  current = null;
  const { result } = await ask('test/spawn');
  assert.deepEqual([result.program, result.init.processId], ['/tools/clangd', process.pid]);
  const outside = pathToUri(path.join(ROOT, '..', 'elsewhere.c'));
  assert.equal((await ask('textDocument/hover', { textDocument: { uri: outside } })).code, 'server_error', 'the mapper went with the container');
});

test('D3: a container server that cannot be found says why, and the agent never gets one inside the project', async (t) => {
  let answer = { ok: true, code: 1, stdout: '', stderr: '', truncated: false };
  const { tools } = containerTools({ exec: async () => answer });
  const { host, ask } = setup(t, { host: { getContainer: () => tools } });
  assert.deepEqual(await ask('test/echo', {}), { ok: false, code: 'not_found' });
  answer = { ok: false, code: 'timeout' };
  await host.restart(ROOT, 'cpp');
  assert.deepEqual(await ask('test/echo', {}), { ok: false, code: 'container_unavailable' });
  answer = { ok: true, code: 0, stdout: '/workspaces/proj/node_modules/.bin/clangd\n', stderr: '', truncated: false };
  assert.deepEqual(await host.updateDocument(ROOT, 'cpp', { path: FILE, text: 'x', languageId: 'c', holder: 'agent' }), { ok: false, code: 'project_local_server' });
});

test('row 236 W3.2: a sync against a server that is untrusted, missing or failed repeats nothing after the first', async (t) => {
  const logs = [];
  const { state, host, states } = setup(t, { host: { logger: (level, event, fields) => logs.push([event, fields.state, fields.reason]) } });
  state.trusted = false;
  for (let version = 0; version < 5; version += 1) {
    assert.deepEqual(await host.updateDocument(ROOT, 'cpp', { path: FILE, text: `int a${version};`, languageId: 'c' }), { ok: false, code: 'needs_trust' });
  }
  assert.deepEqual(states(), ['stopped:needs_trust']);
  assert.deepEqual(logs, [['lsp.state', 'stopped', 'needs_trust']]);
  state.trusted = true;
  state.server = { ok: false, code: 'not_found' };
  for (let version = 0; version < 3; version += 1) {
    assert.deepEqual(await host.updateDocument(ROOT, 'cpp', { path: FILE, text: `int b${version};`, languageId: 'c' }), { ok: false, code: 'not_found' });
  }
  assert.deepEqual(states(), ['stopped:needs_trust', 'stopped:not_found'], 'a changed reason is still said once');
  assert.equal(logs.length, 2);
});

test('row 236 W3.2: restart() asks the resolver to look again once; an ordinary start never does', async (t) => {
  const queries = [];
  const { state, host, ask } = setup(t, { host: { resolveServer: (query) => { queries.push(query.refresh === true); return state.server; } } });
  assert.equal((await ask('test/echo', {})).ok, true);
  await host.stop(ROOT, 'cpp');
  assert.equal((await ask('test/echo', {})).ok, true);
  assert.deepEqual(queries, [false, false]);
  assert.deepEqual(await host.restart(ROOT, 'cpp'), { ok: true });
  await host.stop(ROOT, 'cpp');
  assert.equal((await ask('test/echo', {})).ok, true);
  assert.deepEqual(queries, [false, false, true, false]);
});
