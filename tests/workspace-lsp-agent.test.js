'use strict';
// new-test-file: row 224 slice C8a, the agent's side of the language-server host
// (services/workspace-lsp-agent.js) over a scripted stand-in for the host.

const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createLspAgent, languageIdOfPath, summarize, MAX_LISTED_ERRORS, DEFAULT_QUERY_BUDGET_MS } = require('../services/workspace-lsp-agent');
const { pathToUri } = require('../services/workspace-lsp-protocol');

const ROOT = path.join(os.tmpdir(), 'jenny-lsp-agent-project');
const OTHER = path.join(os.tmpdir(), 'jenny-lsp-agent-other');
const fileOf = (relative) => path.join(ROOT, ...relative.split('/'));
const error = (line, message, extra = {}) => ({ range: { start: { line, character: 2 } }, severity: 1, message, ...extra });
const tick = () => new Promise((done) => setImmediate(done));

function fakeHost() {
  const listeners = new Set();
  const state = {
    status: { state: 'ready' }, docs: new Map(), version: 0, calls: [], sessions: [],
    ensureAnswers: [], onUpdate: null, onSave: null, onRequest: null,
  };
  const host = {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    status: () => state.status,
    describe: (_root, language) => ({ label: `${language}-server` }),
    async ensure(root, language) {
      state.calls.push(['ensure', root, language]);
      return state.ensureAnswers.shift() || { ok: true };
    },
    listSessions: () => state.sessions,
    async stop(root, language) { state.calls.push(['stop', root, language]); },
    peekDocument: (_root, _language, file) => state.docs.get(file) || null,
    async updateDocument(root, language, doc) {
      state.version += 1;
      state.calls.push(['update', doc.path, doc.holder, doc.text, doc.languageId]);
      const answer = state.onUpdate?.(doc) || { ok: true, version: state.version };
      return answer;
    },
    async saveDocument(_root, _language, file) {
      state.calls.push(['save', file]);
      state.onSave?.(file);
      return { ok: true, sent: true };
    },
    async closeDocument(_root, _language, file, holder) { state.calls.push(['close', file, holder]); return { ok: true }; },
    async request(_root, _language, method, params, options) {
      state.calls.push(['request', method, params]);
      return state.onRequest ? state.onRequest(method, params, options || {}) : { ok: true, result: null };
    },
  };
  const publish = (file, version, diagnostics, { root = ROOT, language = 'cpp' } = {}) => {
    const params = { uri: pathToUri(file), diagnostics };
    if (version !== undefined) params.version = version;
    for (const listener of [...listeners]) listener({ type: 'notification', root, language, method: 'textDocument/publishDiagnostics', params });
  };
  return { host, state, publish, listeners };
}

function setup(t, { files = {}, trusted = true, enabled = true, agentOptions = {} } = {}) {
  const fake = fakeHost();
  const logs = [];
  const reads = [];
  const agent = createLspAgent({
    host: fake.host,
    readFile: async (root, relative) => {
      reads.push([root, relative]);
      const entry = files[relative];
      if (entry instanceof Error) throw entry;
      if (entry === undefined) throw Object.assign(new Error('missing'), { code: 'not_found' });
      return { text: entry, bytes: entry.length };
    },
    checkTrust: async () => ({ trusted }),
    isEnabled: () => enabled,
    logger: (level, event, fields) => logs.push({ level, event, fields }),
    ...agentOptions,
  });
  t.after(() => agent.dispose());
  return { ...fake, agent, logs, reads };
}

test('a written file is opened for the agent, saved, and only diagnostics for its version count', async (t) => {
  const { agent, state, publish, logs } = setup(t, { files: { 'src/main.c': 'int main( {' } });
  const file = fileOf('src/main.c');
  state.onSave = () => {
    publish(file, state.version - 1, [error(0, 'stale')]);
    publish(file, state.version, [error(0, 'expected )'), { ...error(3, 'unused'), severity: 2 }, error(4, 'two', { code: 'E2' })]);
  };
  const answer = await agent.fileErrors(ROOT, 'src/main.c', { budgetMs: 2000 });
  assert.deepEqual(answer, {
    status: 'ready', server: 'cpp-server',
    errors: [{ line: 1, character: 3, message: 'expected )' }, { line: 5, character: 3, message: 'two', code: 'E2' }],
    errorCount: 2, warningCount: 1, truncated: false,
  });
  assert.deepEqual(state.calls, [
    ['update', file, 'agent', 'int main( {', 'c'],
    ['save', file],
    ['close', file, 'agent'],
  ]);
  assert.deepEqual(logs.at(-1), { level: 'INFO', event: 'workspace_lsp_agent.file_errors', fields: { status: 'ready', errors: 2 } });
  assert.equal(JSON.stringify(logs).includes('expected'), false, 'logs carry codes and counts only');
});

test('a versionless publish counts only when it arrives after the write', async (t) => {
  const { agent, state, publish } = setup(t, { files: { 'a.py': 'x =' } });
  const file = fileOf('a.py');
  publish(file, undefined, [error(0, 'old')], { language: 'python' });
  state.onSave = () => setTimeout(() => publish(file, undefined, [error(1, 'new')], { language: 'python' }), 5);
  const answer = await agent.fileErrors(ROOT, 'a.py', { budgetMs: 2000 });
  assert.equal(answer.status, 'ready');
  assert.deepEqual(answer.errors.map((item) => item.message), ['new']);
});

test('no answer within the budget is not_checked, never "no errors", and the agent still lets go', async (t) => {
  const { agent, state } = setup(t, { files: { 'a.c': 'int a;' } });
  const started = Date.now();
  assert.deepEqual(await agent.fileErrors(ROOT, 'a.c', { budgetMs: 60 }), { status: 'not_checked', server: 'cpp-server' });
  assert.ok(Date.now() - started < 1500);
  assert.deepEqual(state.calls.at(-1), ['close', fileOf('a.c'), 'agent']);
});

test('rust-analyzer: an empty first answer is provisional; the check that follows is the answer', async (t) => {
  const { agent, state, publish } = setup(t, { files: { 'src/lib.rs': 'fn x() -> u8 {}' } });
  const file = fileOf('src/lib.rs');
  state.onSave = () => {
    publish(file, state.version, [], { language: 'rust' });
    setTimeout(() => publish(file, state.version, [error(0, 'mismatched types', { code: 'E0308' })], { language: 'rust' }), 10);
  };
  const answer = await agent.fileErrors(ROOT, 'src/lib.rs', { budgetMs: 2000 });
  assert.equal(answer.status, 'ready');
  assert.deepEqual(answer.errors, [{ line: 1, character: 3, message: 'mismatched types', code: 'E0308' }]);
});

test('rust-analyzer: only an empty answer within the budget is not_checked', async (t) => {
  const { agent, state, publish } = setup(t, { files: { 'src/lib.rs': 'fn x() {}' } });
  state.onSave = () => publish(fileOf('src/lib.rs'), state.version, [], { language: 'rust' });
  assert.equal((await agent.fileErrors(ROOT, 'src/lib.rs', { budgetMs: 80 })).status, 'not_checked');
});

test('a clean editor copy equal to the disk (whatever its line endings) is reused, not replaced', async (t) => {
  const { agent, state, publish } = setup(t, { files: { 'a.c': 'int a;\nint b;\n' } });
  const file = fileOf('a.c');
  state.docs.set(file, { uri: pathToUri(file), version: 7, text: 'int a;\r\nint b;\r\n', holders: ['editor'], unsaved: false });
  setTimeout(() => publish(file, 7, []), 5);
  assert.deepEqual(await agent.fileErrors(ROOT, 'a.c', { budgetMs: 2000 }), {
    status: 'ready', server: 'cpp-server', errors: [], errorCount: 0, warningCount: 0, truncated: false,
  });
  assert.deepEqual(state.calls, [], 'no update, save or close of the editor document');
});

test('a clean editor copy that differs from the disk is replaced with the disk text', async (t) => {
  const { agent, state, publish } = setup(t, { files: { 'a.c': 'int new;' } });
  const file = fileOf('a.c');
  state.docs.set(file, { uri: pathToUri(file), version: 7, text: 'int old;', holders: ['editor'], unsaved: false });
  state.onSave = () => publish(file, state.version, []);
  assert.equal((await agent.fileErrors(ROOT, 'a.c', { budgetMs: 2000 })).status, 'ready');
  assert.deepEqual(state.calls.map((call) => call.slice(0, 3)), [['update', file, 'agent'], ['save', file], ['close', file, 'agent']]);
});

test('an editor copy with unsaved changes is never read: editor_unsaved', async (t) => {
  const { agent, state } = setup(t, { files: { 'a.c': 'int a;' } });
  const file = fileOf('a.c');
  state.docs.set(file, { uri: pathToUri(file), version: 3, text: 'int typing', holders: ['editor'], unsaved: true });
  assert.deepEqual(await agent.fileErrors(ROOT, 'a.c'), { status: 'editor_unsaved' });
  assert.deepEqual(state.calls, []);
});

test('nothing starts without the project grant, with the flag off, or for a language with no server', async (t) => {
  const untrusted = setup(t, { trusted: false, files: { 'a.c': '' } });
  assert.deepEqual(await untrusted.agent.fileErrors(ROOT, 'a.c'), { status: 'needs_trust' });
  assert.deepEqual(untrusted.state.calls, []);
  assert.deepEqual(untrusted.reads, [], 'nothing read before the grant');

  const off = setup(t, { enabled: false, files: { 'a.c': '' } });
  assert.deepEqual(await off.agent.fileErrors(ROOT, 'a.c'), { status: 'unavailable', reason: 'disabled' });

  const plain = setup(t, { files: { 'notes.txt': '' } });
  assert.deepEqual(await plain.agent.fileErrors(ROOT, 'notes.txt'), { status: 'unavailable', reason: 'no_server_for_language' });

  const stopped = setup(t, { files: { 'a.c': '' } });
  stopped.state.status = { state: 'off', reason: 'not_found' };
  assert.deepEqual(await stopped.agent.fileErrors(ROOT, 'a.c'), { status: 'unavailable', reason: 'not_found' });
});

test('only a clean project-relative path under an absolute root is read', async (t) => {
  const { agent, reads } = setup(t, { files: { 'a.c': '' } });
  for (const bad of ['../a.c', '/etc/a.c', 'C:/a.c', '', 'a/../../b.c']) {
    assert.deepEqual(await agent.fileErrors(ROOT, bad), { status: 'unavailable', reason: 'bad_path' }, bad);
  }
  assert.deepEqual(await agent.fileErrors('relative/root', 'a.c'), { status: 'unavailable', reason: 'bad_path' });
  assert.deepEqual(reads, []);
});

test('a cold server answers starting at once and warms for the next write', async (t) => {
  const { agent, state } = setup(t, { files: { 'a.c': '' } });
  state.status = { state: 'stopped' };
  assert.deepEqual(await agent.fileErrors(ROOT, 'a.c'), { status: 'starting' });
  await tick();
  assert.deepEqual(state.calls, [['ensure', ROOT, 'cpp']]);
});

test('a slot is freed only from a session the editor holds no documents in, never the requesting one', async (t) => {
  const { agent, state } = setup(t, { files: { 'a.c': '' } });
  state.status = { state: 'stopped' };
  state.ensureAnswers = [{ ok: false, code: 'too_many_servers' }, { ok: true }];
  state.sessions = [
    { root: ROOT, language: 'cpp', state: 'ready', editorDocuments: 0 },
    { root: OTHER, language: 'python', state: 'ready', editorDocuments: 2 },
    { root: OTHER, language: 'rust', state: 'ready', editorDocuments: 0 },
  ];
  assert.equal((await agent.fileErrors(ROOT, 'a.c')).status, 'starting');
  for (let i = 0; i < 5; i += 1) await tick();
  assert.deepEqual(state.calls, [['ensure', ROOT, 'cpp'], ['stop', OTHER, 'rust'], ['ensure', ROOT, 'cpp']]);
});

test('when every slot is in the editor\'s use the next write hears servers_busy', async (t) => {
  const { agent, state, logs } = setup(t, { files: { 'a.c': '' } });
  state.status = { state: 'stopped' };
  state.ensureAnswers = [{ ok: false, code: 'too_many_servers' }, { ok: false, code: 'too_many_servers' }];
  state.sessions = [{ root: OTHER, language: 'python', state: 'ready', editorDocuments: 1 }];
  assert.equal((await agent.fileErrors(ROOT, 'a.c')).status, 'starting');
  for (let i = 0; i < 5; i += 1) await tick();
  assert.ok(logs.some((entry) => entry.event === 'workspace_lsp_agent.warm_failed' && entry.fields.code === 'servers_busy'));
  assert.equal((await agent.fileErrors(ROOT, 'a.c')).status, 'servers_busy');
  assert.equal(state.calls.filter((call) => call[0] === 'stop').length, 0);
});

test('a file over the read limit, or one the server refuses, is too_large; a missing one is unavailable', async (t) => {
  const { agent, state } = setup(t, { files: { 'big.c': Object.assign(new Error('big'), { code: 'too_large' }), 'huge.c': 'x' } });
  assert.deepEqual(await agent.fileErrors(ROOT, 'big.c'), { status: 'too_large' });
  assert.deepEqual(await agent.fileErrors(ROOT, 'gone.c'), { status: 'unavailable', reason: 'not_found' });
  state.onUpdate = () => ({ ok: false, code: 'too_large' });
  assert.deepEqual(await agent.fileErrors(ROOT, 'huge.c'), { status: 'too_large' });
});

test('a cancelled turn ends the wait at once; dispose ends every wait', async (t) => {
  const { agent } = setup(t, { files: { 'a.c': '' } });
  const controller = new AbortController();
  const pending = agent.fileErrors(ROOT, 'a.c', { budgetMs: 10_000, signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  const started = Date.now();
  assert.equal((await pending).status, 'not_checked');
  assert.ok(Date.now() - started < 2000);

  const later = agent.fileErrors(ROOT, 'a.c', { budgetMs: 10_000 });
  setTimeout(() => agent.dispose(), 10);
  assert.equal((await later).status, 'not_checked');
  assert.deepEqual(await agent.fileErrors(ROOT, 'a.c'), { status: 'unavailable', reason: 'disabled' });
});

test('dispose stops listening to the host', (t) => {
  const { agent, listeners } = setup(t);
  assert.equal(listeners.size, 1);
  agent.dispose();
  assert.equal(listeners.size, 0);
});

test('server text reaching the model is one clipped line per error, at most ten listed', () => {
  const many = Array.from({ length: MAX_LISTED_ERRORS + 2 }, (_, i) => error(i, `e${i}`));
  const answer = summarize([{ ...error(0, `line one\n\tline two ${'x'.repeat(400)}`), code: 7 }, ...many, { severity: 3, message: 'info' }]);
  assert.equal(answer.errorCount, MAX_LISTED_ERRORS + 3);
  assert.equal(answer.errors.length, MAX_LISTED_ERRORS);
  assert.equal(answer.truncated, true);
  assert.equal(answer.errors[0].message.includes('\n'), false);
  assert.equal(answer.errors[0].message.length, 200);
  assert.equal(answer.errors[0].code, '7');
  assert.deepEqual(summarize(null), { errors: [], errorCount: 0, warningCount: 0, truncated: false });
  assert.deepEqual(summarize([{ message: 'no range' }]).errors, [{ line: 1, character: 1, message: 'no range' }]);
});

test('language ids by extension', () => {
  assert.equal(languageIdOfPath('src/a.CPP'), 'cpp');
  assert.equal(languageIdOfPath('a.h'), 'cpp');
  assert.equal(languageIdOfPath('lib.rs'), 'rust');
  assert.equal(languageIdOfPath('x.tsx'), 'typescriptreact');
  assert.equal(languageIdOfPath('README'), '');
  assert.equal(languageIdOfPath('constructor'), '');
});

// ---- query (row 224 slice C8c): the agent's `lsp` tool ---------------------------------------

const POSITION = { line: 4, character: 9 };
const HERE = { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } };
// A 10 s budget as a few milliseconds, so no test waits for the real one.
const quickBudget = { setTimeoutFn: (fn, ms) => setTimeout(fn, ms >= DEFAULT_QUERY_BUDGET_MS ? 30 : ms) };
const ask = (agent, extra = {}) => agent.query(ROOT, { path: 'src/a.cpp', action: 'symbols', ...extra });

test('query symbols, definition and references send the request for the agent\'s copy, then let go (no save)', async (t) => {
  const { agent, state } = setup(t, { files: { 'src/a.cpp': 'int a;' } });
  const file = fileOf('src/a.cpp');
  const uri = pathToUri(file);
  const raw = [{ name: 'a' }];
  state.onRequest = () => ({ ok: true, result: raw });
  assert.deepEqual(await ask(agent), { status: 'ready', server: 'cpp-server', language: 'cpp', result: raw });
  assert.deepEqual(state.calls, [
    ['ensure', ROOT, 'cpp'],
    ['update', file, 'agent', 'int a;', 'cpp'],
    ['request', 'textDocument/documentSymbol', { textDocument: { uri } }],
    ['close', file, 'agent'],
  ]);
  state.calls.length = 0;
  await ask(agent, { action: 'definition', ...POSITION });
  assert.deepEqual(state.calls[2], ['request', 'textDocument/definition', { textDocument: { uri }, position: POSITION }]);
  state.calls.length = 0;
  await ask(agent, { action: 'references', ...POSITION });
  assert.deepEqual(state.calls[2], ['request', 'textDocument/references', {
    textDocument: { uri }, position: POSITION, context: { includeDeclaration: false },
  }]);
  state.calls.length = 0;
  await ask(agent, { action: 'references', ...POSITION, includeDeclaration: true });
  assert.equal(state.calls[2][2].context.includeDeclaration, true);
  assert.equal(state.calls.some((call) => call[0] === 'save'), false);
});

test('query diagnostics saves the document and returns the raw list for its version', async (t) => {
  const { agent, state, publish, logs } = setup(t, { files: { 'src/a.cpp': 'int a( {' } });
  const file = fileOf('src/a.cpp');
  const raw = [error(0, 'expected )', { code: 'E1' }), { severity: 2, message: 'unused' }];
  state.onSave = () => {
    publish(file, state.version - 1, [error(0, 'stale')]);
    publish(file, state.version, raw);
  };
  assert.deepEqual(await ask(agent, { action: 'diagnostics' }), { status: 'ready', server: 'cpp-server', language: 'cpp', result: raw });
  assert.deepEqual(state.calls.map((call) => call[0]), ['ensure', 'update', 'save', 'close']);
  assert.deepEqual(logs.at(-1), { level: 'INFO', event: 'workspace_lsp_agent.query', fields: { action: 'diagnostics', status: 'ready' } });
  assert.equal(JSON.stringify(logs).includes('expected'), false, 'logs carry the action and the status only');
  assert.equal(JSON.stringify(logs).includes('src/a.cpp'), false);
});

test('query diagnostics: no publish within the budget is not_checked, and the document is still let go', async (t) => {
  const { agent, state } = setup(t, { files: { 'src/a.cpp': 'int a;' }, agentOptions: quickBudget });
  assert.deepEqual(await ask(agent, { action: 'diagnostics' }), { status: 'not_checked', server: 'cpp-server' });
  assert.deepEqual(state.calls.at(-1), ['close', fileOf('src/a.cpp'), 'agent']);
});

test('query diagnostics: rust-analyzer\'s empty first answer is provisional', async (t) => {
  const { agent, state, publish } = setup(t, { files: { 'src/lib.rs': 'fn x() -> u8 {}' }, agentOptions: quickBudget });
  const file = fileOf('src/lib.rs');
  state.onSave = () => {
    publish(file, state.version, [], { language: 'rust' });
    setTimeout(() => publish(file, state.version, [error(0, 'mismatched types')], { language: 'rust' }), 5);
  };
  const answer = await agent.query(ROOT, { path: 'src/lib.rs', action: 'diagnostics' });
  assert.equal(answer.status, 'ready');
  assert.equal(answer.language, 'rust');
  assert.deepEqual(answer.result.map((item) => item.message), ['mismatched types']);
  state.onSave = () => publish(file, state.version, [], { language: 'rust' });
  assert.equal((await agent.query(ROOT, { path: 'src/lib.rs', action: 'diagnostics' })).status, 'not_checked');
});

test('query: nothing starts and no file is read without the project grant', async (t) => {
  const { agent, state, reads } = setup(t, { trusted: false, files: { 'src/a.cpp': '' } });
  assert.deepEqual(await ask(agent), { status: 'needs_trust' });
  assert.deepEqual(state.calls, []);
  assert.deepEqual(reads, []);
});

test('query: disabled, a bad root or path, a language with no server, a bad action or position', async (t) => {
  const off = setup(t, { enabled: false, files: { 'src/a.cpp': '' } });
  assert.deepEqual(await ask(off.agent), { status: 'unavailable', reason: 'disabled' });
  const { agent, state, reads } = setup(t, { files: { 'src/a.cpp': '', 'notes.txt': '' } });
  for (const bad of ['../a.c', '/etc/a.c', 'C:/a.c', '', 'a/../../b.c', undefined]) {
    assert.deepEqual(await agent.query(ROOT, { path: bad, action: 'symbols' }), { status: 'unavailable', reason: 'bad_path' }, String(bad));
  }
  assert.deepEqual(await agent.query('relative/root', { path: 'a.c', action: 'symbols' }), { status: 'unavailable', reason: 'bad_path' });
  assert.deepEqual(await agent.query(ROOT, { path: 'notes.txt', action: 'symbols' }), { status: 'unavailable', reason: 'no_server_for_language' });
  assert.deepEqual(await ask(agent, { action: 'hover' }), { status: 'unavailable', reason: 'bad_action' });
  assert.deepEqual(await ask(agent, { action: 'definition', line: -1, character: 0 }), { status: 'unavailable', reason: 'bad_position' });
  assert.deepEqual(await ask(agent, { action: 'references', line: 1 }), { status: 'unavailable', reason: 'bad_position' });
  assert.deepEqual(state.calls, []);
  assert.deepEqual(reads, []);
});

test('query: a server that is off answers its reason, and a server that cannot start answers its code', async (t) => {
  const off = setup(t, { files: { 'src/a.cpp': '' } });
  off.state.status = { state: 'off', reason: 'crash_limit' };
  assert.deepEqual(await ask(off.agent), { status: 'unavailable', reason: 'crash_limit' });
  const missing = setup(t, { files: { 'src/a.cpp': '' } });
  missing.state.status = { state: 'stopped' };
  missing.state.ensureAnswers = [{ ok: false, code: 'not_found' }];
  assert.deepEqual(await ask(missing.agent), { status: 'unavailable', reason: 'not_found' });
});

test('query: a cold server is waited for, not answered "starting"', async (t) => {
  const { agent, host, state } = setup(t, { files: { 'src/a.cpp': 'int a;' } });
  state.status = { state: 'stopped' };
  let release;
  const gate = new Promise((done) => { release = done; });
  const realEnsure = host.ensure;
  host.ensure = async (...args) => { await gate; return realEnsure(...args); };
  let settled = false;
  const pending = ask(agent).then((answer) => { settled = true; return answer; });
  await tick();
  await tick();
  assert.equal(settled, false, 'the query waits while the server starts');
  release();
  assert.equal((await pending).status, 'ready');
  assert.equal(state.calls[0][0], 'ensure');
  assert.equal(state.calls.some((call) => call[0] === 'update'), true);
});

test('query: servers_busy when every slot is in the editor\'s use, and an idle session is stopped to make room', async (t) => {
  const busyOne = setup(t, { files: { 'src/a.cpp': '' } });
  busyOne.state.ensureAnswers = [{ ok: false, code: 'too_many_servers' }];
  busyOne.state.sessions = [{ root: OTHER, language: 'python', state: 'ready', editorDocuments: 1 }];
  assert.deepEqual(await ask(busyOne.agent), { status: 'servers_busy' });
  assert.equal(busyOne.state.calls.filter((call) => call[0] === 'stop').length, 0);

  const room = setup(t, { files: { 'src/a.cpp': '' } });
  room.state.ensureAnswers = [{ ok: false, code: 'too_many_servers' }, { ok: true }];
  room.state.sessions = [{ root: OTHER, language: 'rust', state: 'ready', editorDocuments: 0 }];
  assert.equal((await ask(room.agent)).status, 'ready');
  assert.deepEqual(room.state.calls.slice(0, 3), [['ensure', ROOT, 'cpp'], ['stop', OTHER, 'rust'], ['ensure', ROOT, 'cpp']]);
});

test('query: a file the server cannot take is stale_content, never a guess', async (t) => {
  const { agent, state } = setup(t, {
    files: { 'src/big.cpp': Object.assign(new Error('big'), { code: 'too_large' }), 'src/huge.cpp': 'x', 'src/bin.cpp': Object.assign(new Error('x'), { code: 'not_utf8' }) },
  });
  assert.deepEqual(await agent.query(ROOT, { path: 'src/big.cpp', action: 'symbols' }), { status: 'stale_content', reason: 'too_large' });
  assert.deepEqual(await agent.query(ROOT, { path: 'src/bin.cpp', action: 'symbols' }), { status: 'stale_content', reason: 'not_utf8' });
  assert.deepEqual(await agent.query(ROOT, { path: 'src/gone.cpp', action: 'symbols' }), { status: 'stale_content', reason: 'not_found' });
  state.onUpdate = () => ({ ok: false, code: 'too_large' });
  assert.deepEqual(await agent.query(ROOT, { path: 'src/huge.cpp', action: 'symbols' }), { status: 'stale_content', reason: 'too_large' });
  state.onUpdate = () => ({ ok: false, code: 'too_many_documents' });
  assert.deepEqual(await agent.query(ROOT, { path: 'src/huge.cpp', action: 'symbols' }), { status: 'unavailable', reason: 'too_many_documents' });
});

test('query: an editor copy with unsaved changes is never read; a clean one with the same text is reused and stays open', async (t) => {
  const { agent, state } = setup(t, { files: { 'src/a.cpp': 'int a;\n' } });
  const file = fileOf('src/a.cpp');
  state.onRequest = () => ({ ok: true, result: [] });
  state.docs.set(file, { uri: pathToUri(file), version: 3, text: 'int typing', holders: ['editor'], unsaved: true });
  assert.deepEqual(await ask(agent), { status: 'editor_unsaved' });
  assert.equal(state.calls.some((call) => call[0] === 'request'), false);

  state.calls.length = 0;
  state.docs.set(file, { uri: pathToUri(file), version: 7, text: 'int a;\r\n', holders: ['editor'], unsaved: false });
  assert.equal((await ask(agent)).status, 'ready');
  assert.deepEqual(state.calls.map((call) => call[0]), ['ensure', 'request'], 'no update, save or close of the editor\'s document');
});

test('query: a failed request is degraded with its code, and the document is still let go', async (t) => {
  const { agent, state } = setup(t, { files: { 'src/a.cpp': 'int a;' } });
  state.onRequest = () => ({ ok: false, code: 'timeout' });
  assert.deepEqual(await ask(agent), { status: 'degraded', reason: 'timeout', server: 'cpp-server' });
  assert.deepEqual(state.calls.at(-1), ['close', fileOf('src/a.cpp'), 'agent']);
});

test('query: an aborted signal is cancelled at every wait', async (t) => {
  const early = new AbortController();
  early.abort();
  const first = setup(t, { files: { 'src/a.cpp': '' } });
  assert.deepEqual(await ask(first.agent, { signal: early.signal }), { status: 'cancelled' });
  assert.deepEqual(first.state.calls, []);

  const warming = setup(t, { files: { 'src/a.cpp': '' } });
  warming.host.ensure = () => new Promise(() => {});
  const controller = new AbortController();
  const pending = ask(warming.agent, { signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  assert.deepEqual(await pending, { status: 'cancelled' });

  const requesting = setup(t, { files: { 'src/a.cpp': 'int a;' } });
  requesting.state.onRequest = (_method, _params, { signal }) => new Promise((done) => {
    signal.addEventListener('abort', () => done({ ok: false, code: 'cancelled' }), { once: true });
  });
  const second = new AbortController();
  const inFlight = ask(requesting.agent, { signal: second.signal });
  setTimeout(() => second.abort(), 10);
  assert.deepEqual(await inFlight, { status: 'cancelled' });
  assert.deepEqual(requesting.state.calls.at(-1), ['close', fileOf('src/a.cpp'), 'agent']);

  const waiting = setup(t, { files: { 'src/a.cpp': 'int a;' } });
  const third = new AbortController();
  const diagnosing = ask(waiting.agent, { action: 'diagnostics', signal: third.signal });
  setTimeout(() => third.abort(), 10);
  assert.deepEqual(await diagnosing, { status: 'cancelled' });
});

test('query and fileErrors on one file do not interleave', async (t) => {
  const { agent, state } = setup(t, { files: { 'src/a.cpp': 'int a;' }, agentOptions: quickBudget });
  const first = agent.fileErrors(ROOT, 'src/a.cpp', { budgetMs: 40 });
  const second = ask(agent);
  await Promise.all([first, second]);
  const updates = state.calls.map((call, index) => [call[0], index]).filter(([name]) => name === 'update' || name === 'close');
  assert.deepEqual(updates.map(([name]) => name), ['update', 'close', 'update', 'close']);
});

test('query never rejects: a host that throws is unavailable', async (t) => {
  const { agent, state } = setup(t, { files: { 'src/a.cpp': 'int a;' } });
  state.onRequest = () => { throw new Error('boom'); };
  assert.deepEqual(await ask(agent), { status: 'unavailable', reason: 'failed' });
});

// ---- Track C review (2026-12-08) --------------------------------------------------------

test('an answer kept from an earlier open is not taken for the reopened document', async (t) => {
  const { agent, state, publish } = setup(t, { files: { 'a.c': 'int a' } });
  const file = fileOf('a.c');
  state.onSave = () => publish(file, state.version, [error(0, 'old')]);
  assert.equal((await agent.fileErrors(ROOT, 'a.c', { budgetMs: 2000 })).errorCount, 1);
  state.onSave = null;
  state.version = 0; // the host numbers a reopened document from 1 again
  assert.deepEqual(await agent.fileErrors(ROOT, 'a.c', { budgetMs: 60 }), { status: 'not_checked', server: 'cpp-server' });
});

test('a refused update lets go of the document', async (t) => {
  const { agent, state } = setup(t, { files: { 'a.c': 'int a' } });
  state.onUpdate = () => ({ ok: false, code: 'server_exited' });
  assert.deepEqual(await agent.fileErrors(ROOT, 'a.c', { budgetMs: 60 }), { status: 'unavailable', reason: 'server_exited' });
  assert.deepEqual(state.calls.at(-1), ['close', fileOf('a.c'), 'agent']);
});

test('a query answered while the editor typed into the same document is not passed on', async (t) => {
  const { agent, state } = setup(t, { files: { 'src/a.cpp': 'int a;' } });
  const file = fileOf('src/a.cpp');
  state.onRequest = () => {
    state.docs.set(file, { holders: ['editor', 'agent'], unsaved: true, text: 'int a; int secret;', version: 2 });
    return { ok: true, result: [{ name: 'secret' }] };
  };
  assert.deepEqual(await ask(agent), { status: 'editor_unsaved' });
  assert.deepEqual(state.calls.at(-1), ['close', file, 'agent']);
});

test('what a server said is forgotten when it stops, and the kept list is bounded', async (t) => {
  const { agent, state, publish, listeners } = setup(t, { files: { 'a.c': 'int a;' } });
  const file = fileOf('a.c');
  state.docs.set(file, { holders: ['editor'], unsaved: false, text: 'int a;', version: 5, uri: pathToUri(file) });
  publish(file, 5, []);
  assert.equal((await agent.fileErrors(ROOT, 'a.c', { budgetMs: 60 })).status, 'ready');
  for (const listener of [...listeners]) listener({ type: 'status', root: ROOT, language: 'cpp', state: 'stopped', reason: 'crashed' });
  assert.equal((await agent.fileErrors(ROOT, 'a.c', { budgetMs: 40 })).status, 'not_checked');
  // 300 other files push the first one out of the 256 kept.
  publish(file, 5, []);
  for (let index = 0; index < 300; index += 1) publish(fileOf(`gen/f${index}.c`), 1, []);
  assert.equal((await agent.fileErrors(ROOT, 'a.c', { budgetMs: 40 })).status, 'not_checked');
});

test('an unavailable language server logs file_errors at DEBUG (a ready answer keeps INFO, above)', async (t) => {
  const plain = setup(t, { files: { 'notes.txt': '' } });
  assert.equal((await plain.agent.fileErrors(ROOT, 'notes.txt')).status, 'unavailable');
  const stopped = setup(t, { files: { 'a.c': '' } });
  stopped.state.status = { state: 'off', reason: 'not_found' };
  assert.equal((await stopped.agent.fileErrors(ROOT, 'a.c')).status, 'unavailable');
  for (const { logs } of [plain, stopped]) {
    assert.deepEqual(logs.at(-1), { level: 'DEBUG', event: 'workspace_lsp_agent.file_errors', fields: { status: 'unavailable', errors: 0 } });
  }
});
