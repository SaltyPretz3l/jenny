'use strict';

// new-test-file: new tool surface. The agent's `lsp` tool (row 224 slice C8c) over a fake
// project-bound service: its arguments, its project-relative paths, the model-visible result
// and the size bound. The agent side and the pinned payload text have their own test files.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const tool = require('../services/tools/builtin/lsp-tool');
const { createLspTool } = require('../services/tools/builtin/lsp-tool');
const { TOOL_ERROR_CODES } = require('../services/backend/error-codes');
const manifest = require('../services/tools/tool-manifest.json');
const { createDefaultRegistry } = require('../services/tools');
const { ToolExecutor } = require('../services/tools/tool-executor');
const { ALLOWED: SANDBOX_TOOLS } = require('../services/execution/command-bridge');
const { ELECTRON_BRIDGE_TOOL_NAMES, executeElectronToolRequest } = require('../services/backend/electron-tool-bridge');
const { pathToUri } = require('../services/workspace-lsp-protocol');

const ROOT = path.join(os.tmpdir(), 'jenny-lsp-tool-project');
const OUTSIDE = path.join(os.tmpdir(), 'jenny-lsp-tool-elsewhere');
const range = (line, from, to) => ({ start: { line, character: from }, end: { line, character: to } });
const uriOf = (relative) => pathToUri(path.join(ROOT, ...relative.split('/')));
const identity = { promises: { realpath: async (value) => value } };

function setup(reply, { instance = tool, root = ROOT } = {}) {
  const calls = [];
  const context = {
    workingDirectory: root,
    abortSignal: new AbortController().signal,
    workspaceLspService: {
      async query(args) {
        calls.push(args);
        return typeof reply === 'function' ? reply(args) : reply;
      },
    },
  };
  return { calls, context, run: (input) => instance.execute(input, context) };
}

const ready = (result, language = 'cpp') => ({ status: 'ready', server: 'clangd', language, result });
const refused = (result, message) => {
  assert.equal(result.isError, true);
  assert.equal(result.metadata.reason, 'invalid_arguments');
  if (message instanceof RegExp) assert.match(result.content, message); else if (message) assert.equal(result.content, message);
};

describe('lsp: the module', () => {
  test('is a read-only builtin that needs a project, with the manifest schema', () => {
    assert.equal(tool.name, 'lsp');
    assert.equal(tool.readOnly, true);
    assert.equal(tool.workspaceRequired, true);
    assert.equal(tool.category, 'builtin');
    assert.deepEqual(tool.parameters.required, ['action', 'path']);
    assert.equal(typeof tool.execute, 'function');
  });

  test('summarize names the action and the path, bounded', () => {
    assert.equal(tool.summarize({ action: 'symbols', path: 'src/a.ts' }), 'Language server symbols for src/a.ts');
    assert.equal(tool.summarize({ action: 'definition', path: `src/${'x'.repeat(300)}.ts` }).length, 'Language server definition for '.length + 120);
    assert.equal(tool.summarize(null), 'Language server query for');
  });
});

describe('lsp: arguments', () => {
  const bad = [
    [{}, /action must be one of diagnostics, symbols, definition, references\./],
    [{ action: 'hover', path: 'a.c' }, /action must be one of diagnostics, symbols, definition, references\./],
    [{ action: 'symbols' }, /path is required\./],
    [{ action: 'symbols', path: '' }, /path is required\./],
    [{ action: 'symbols', path: 5 }, /path must be a string\./],
    [{ action: 'symbols', path: `${'a'.repeat(1025)}.c` }, /path exceeds the 1024 character limit\./],
    [{ action: 'definition', path: 'a.c', character: 1 }, /line is required for definition\./],
    [{ action: 'references', path: 'a.c', line: 1 }, /character is required for references\./],
    [{ action: 'definition', path: 'a.c', line: -1, character: 0 }, /line must be a whole number from 0 to 2147483647\./],
    [{ action: 'definition', path: 'a.c', line: 1.5, character: 0 }, /line must be a whole number/],
    [{ action: 'definition', path: 'a.c', line: '1', character: 0 }, /line must be a whole number/],
    [{ action: 'references', path: 'a.c', line: 0, character: 2147483648 }, /character must be a whole number from 0 to 2147483647\./],
    [{ action: 'diagnostics', path: 'a.c', max_diagnostics: 0 }, /max_diagnostics must be a whole number from 1 to 500\./],
    [{ action: 'symbols', path: 'a.c', max_symbols: 501 }, /max_symbols must be a whole number from 1 to 500\./],
    [{ action: 'definition', path: 'a.c', line: 0, character: 0, max_locations: 1.5 }, /max_locations must be a whole number from 1 to 500\./],
    [{ action: 'references', path: 'a.c', line: 0, character: 0, max_references: '5' }, /max_references must be a whole number from 1 to 500\./],
    [{ action: 'references', path: 'a.c', line: 0, character: 0, include_declaration: 'yes' }, /include_declaration must be true or false\./],
    [{ action: 'symbols', path: '../a.c' }, /path must be a file inside the project/],
    [{ action: 'symbols', path: 'a/./b.c' }, /path must be a file inside the project/],
    [{ action: 'symbols', path: 'a//b.c' }, /path must be a file inside the project/],
  ];
  test('each bad or missing argument is refused with one sentence, and the service is never asked', async () => {
    for (const [input, message] of bad) {
      const { run, calls } = setup(ready([]));
      refused(await run(input), message);
      assert.equal(calls.length, 0, JSON.stringify(input));
    }
  });

  test('a limit for another action is not looked at, and null optional arguments are absent', async () => {
    const { run, calls } = setup(ready([]));
    const result = await run({ action: 'symbols', path: 'a.c', max_diagnostics: 0, line: null, include_declaration: null, max_symbols: null });
    assert.equal(result.isError, false);
    assert.equal(calls[0].limit, undefined);
  });

  test('the service gets the project-relative path, the position, the matching limit and the turn\'s signal; never the root', async () => {
    const { run, calls, context } = setup(ready([]));
    await run({ action: 'references', path: ' src/a.cpp ', line: 4, character: 9, max_references: 7, max_locations: 3, include_declaration: true });
    assert.deepEqual(calls, [{
      path: 'src/a.cpp', action: 'references', line: 4, character: 9, limit: 7, includeDeclaration: true, signal: context.abortSignal,
    }]);
    await run({ action: 'definition', path: 'src/a.cpp', line: 0, character: 0, max_locations: 3, max_references: 9 });
    assert.equal(calls[1].limit, 3);
    assert.equal(calls[1].includeDeclaration, undefined);
  });
});

describe('lsp: paths', () => {
  test('an absolute path inside the project becomes project-relative; one outside is refused', async () => {
    const { run, calls } = setup(ready([]));
    assert.equal((await run({ action: 'symbols', path: path.join(ROOT, 'src', 'a.cpp') })).isError, false);
    assert.equal(calls[0].path, 'src/a.cpp');
    for (const outside of [path.join(OUTSIDE, 'a.cpp'), path.join(ROOT, '..', 'a.cpp'), ROOT, path.resolve(ROOT, '..')]) {
      const result = await run({ action: 'symbols', path: outside });
      refused(result, 'path must be inside the project.');
      assert.equal(result.content.includes(OUTSIDE), false);
    }
    assert.equal(calls.length, 1);
  });

  test('on Windows spelling the match ignores case and accepts either separator', async () => {
    const win = createLspTool({ fsImpl: identity, platform: 'win32' });
    const { run, calls } = setup(ready([]), { instance: win, root: 'C:\\Work\\Proj' });
    assert.equal((await run({ action: 'symbols', path: 'c:\\work\\PROJ\\src\\A.cpp' })).isError, false);
    assert.equal((await run({ action: 'symbols', path: 'C:/Work/Proj/src/B.cpp' })).isError, false);
    assert.deepEqual(calls.map((call) => call.path), ['src/A.cpp', 'src/B.cpp']);
    refused(await run({ action: 'symbols', path: 'C:\\Work\\Other\\a.cpp' }), 'path must be inside the project.');
    refused(await run({ action: 'symbols', path: 'D:\\Work\\Proj\\a.cpp' }), 'path must be inside the project.');
    refused(await run({ action: 'symbols', path: 'C:a.cpp' }), /path must be a file inside the project/);
  });

  test('a file type with no server is refused with the supported list', async () => {
    const { run, calls } = setup(ready([]));
    const text = 'lsp does not support .md files. Supported: .c, .h, .cc, .cpp, .cxx, .hh, .hpp, .hxx, .py, .pyi, .ts, .mts, .cts, .tsx, .js, .mjs, .cjs, .jsx, .rs. '
      + 'For other file types use read_file, grep_search, or edit_file instead.';
    refused(await run({ action: 'symbols', path: 'README.md' }), text);
    refused(await run({ action: 'symbols', path: 'Makefile' }), /^lsp does not support extensionless files\. Supported: \.c,/);
    assert.equal(calls.length, 0);
  });
});

describe('lsp: the service', () => {
  test('a context with no language-server service, or one that cannot query, is unavailable', async () => {
    for (const context of [{ workingDirectory: ROOT }, { workingDirectory: ROOT, workspaceLspService: {} }, { workingDirectory: ROOT, workspaceLspService: null }, {}]) {
      const result = await tool.execute({ action: 'symbols', path: 'a.c' }, context);
      assert.equal(result.isError, true);
      assert.equal(result.errorCode, TOOL_ERROR_CODES.DISABLED);
      assert.equal(result.summary, 'Language server unavailable');
      assert.equal(result.content, 'Language servers are not available for this project.');
      assert.equal(result.metadata.unavailable, true);
    }
  });

  test('a service that throws (a stale project binding) is unavailable, never a thrown error', async () => {
    const { run } = setup(() => { throw new Error('stale authority'); });
    const result = await run({ action: 'symbols', path: 'a.c' });
    assert.equal(result.isError, true);
    assert.equal(result.errorCode, TOOL_ERROR_CODES.DISABLED);
    assert.equal(result.content.includes('stale'), false);
  });
});

describe('lsp: results', () => {
  test('a ready symbols answer is the pinned payload text with its summary and metadata', async () => {
    const raw = [{ name: 'main', kind: 12, range: range(2, 0, 9), selectionRange: range(2, 4, 8) }];
    const { run } = setup(ready(raw));
    const result = await run({ action: 'symbols', path: 'src/a.cpp' });
    assert.equal(result.isError, false);
    assert.equal(result.errorCode, undefined);
    assert.equal(result.content, '{"status":"ready","language":"cpp","file":"src/a.cpp","symbols":['
      + '{"name":"main","kind":"function","container_name":"","file":"src/a.cpp","range":{"start":{"line":2,"character":0},"end":{"line":2,"character":9}},'
      + '"selection_range":{"start":{"line":2,"character":4},"end":{"line":2,"character":8}}}],"total_count":1,"truncated":false}');
    assert.equal(result.summary, '1 symbol in src/a.cpp');
    assert.deepEqual(result.metadata, {
      result_kind: 'lsp_symbols', status: 'ready', language: 'cpp', file: 'src/a.cpp', truncated: false, effects: 'none',
    });
  });

  test('summaries for the other three actions', async () => {
    const diagnostics = setup(ready([{ severity: 1, message: 'a' }, { severity: 2, message: 'b' }, { severity: 3, message: 'c' }], 'typescript'));
    assert.equal((await diagnostics.run({ action: 'diagnostics', path: 'src/a.ts' })).summary, '3 diagnostics in src/a.ts');
    const definition = setup(ready([{ uri: uriOf('src/b.ts'), range: range(1, 1, 2) }], 'typescript'));
    const found = await definition.run({ action: 'definition', path: 'src/a.ts', line: 0, character: 0 });
    assert.equal(found.summary, '1 definition');
    assert.equal(found.metadata.result_kind, 'lsp_definition');
    const references = setup(ready([
      { uri: uriOf('src/a.ts'), range: range(1, 1, 2) }, { uri: uriOf('src/a.ts'), range: range(2, 1, 2) },
      { uri: uriOf('src/b.ts'), range: range(3, 1, 2) }, { uri: uriOf('src/c.ts'), range: range(4, 1, 2) },
    ], 'typescript'));
    assert.equal((await references.run({ action: 'references', path: 'src/a.ts', line: 1, character: 1 })).summary, '4 references in 3 files');
  });

  test('the server may spell the project by its real folder', async () => {
    const real = path.join(os.tmpdir(), 'jenny-lsp-tool-real');
    const linked = createLspTool({ fsImpl: { promises: { realpath: async () => real } } });
    const { run } = setup(ready([{ uri: pathToUri(path.join(real, 'src', 'q.cpp')), range: range(0, 0, 1) }]), { instance: linked });
    const body = JSON.parse((await run({ action: 'definition', path: 'src/a.cpp', line: 0, character: 0 })).content);
    assert.deepEqual(body.definitions, [{ file: 'src/q.cpp', range: range(0, 0, 1) }]);
  });

  test('a not-ready answer is an error result carrying the fixed sentence', async () => {
    const { run } = setup({ status: 'needs_trust' });
    const result = await run({ action: 'definition', path: 'src/a.cpp', line: 3, character: 4 });
    assert.equal(result.isError, true);
    assert.equal(result.errorCode, TOOL_ERROR_CODES.DISABLED);
    assert.equal(result.summary, 'lsp definition: needs_trust');
    assert.equal(result.metadata.result_kind, 'lsp_definition');
    assert.equal(result.metadata.status, 'needs_trust');
    assert.equal(result.metadata.effects, 'none');
    const body = JSON.parse(result.content);
    assert.equal(body.status, 'needs_trust');
    assert.deepEqual(body.position, { line: 3, character: 4 });
    assert.equal(body.reason, 'Language tools are not allowed for this project. The user allows them from the language item in the Workspace status bar; you cannot.');
    assert.deepEqual(body.definitions, []);
    const unsaved = await setup({ status: 'editor_unsaved' }).run({ action: 'symbols', path: 'src/a.cpp' });
    assert.equal(unsaved.errorCode, TOOL_ERROR_CODES.EXECUTION_FAILED);
    assert.match(JSON.parse(unsaved.content).reason, /unsaved changes in the editor/);
  });

  test('the content is capped at 48 KiB: entries are dropped from the end and truncated says so', async () => {
    const files = Array.from({ length: 500 }, (_, i) => `src/${'d'.repeat(80)}${i}.cpp`);
    const { run } = setup(ready(files.map((file, i) => ({ uri: uriOf(file), range: range(i, 0, 1) }))));
    const result = await run({ action: 'references', path: 'src/a.cpp', line: 0, character: 0, max_references: 500 });
    const bytes = Buffer.byteLength(result.content, 'utf8');
    assert.ok(bytes <= 48 * 1024, `${bytes} bytes`);
    assert.ok(bytes > 48 * 1024 - 400, 'as many entries as fit are kept');
    const body = JSON.parse(result.content);
    assert.equal(body.truncated, true);
    assert.equal(result.metadata.truncated, true);
    assert.equal(body.total_count, 500);
    assert.ok(body.references_by_file.length > 100 && body.references_by_file.length < 500);
    assert.deepEqual(body.references_by_file.map((group) => group.file), files.slice(0, body.references_by_file.length));

    const many = Array.from({ length: 500 }, (_, i) => ({ severity: 1, message: `${i} ${'m'.repeat(190)}`, source: 'clang', range: range(i, 0, 1) }));
    const diagnostics = await setup(ready(many)).run({ action: 'diagnostics', path: 'src/a.cpp', max_diagnostics: 500 });
    assert.ok(Buffer.byteLength(diagnostics.content, 'utf8') <= 48 * 1024);
    const shown = JSON.parse(diagnostics.content);
    assert.equal(shown.truncated, true);
    assert.equal(shown.total_count, 500);
    assert.ok(shown.diagnostics.length < 500 && shown.diagnostics.length > 100);
  });

  test('an answer that fits is returned whole', async () => {
    const { run } = setup(ready([{ severity: 1, message: 'm' }]));
    assert.equal(JSON.parse((await run({ action: 'diagnostics', path: 'src/a.cpp' })).content).truncated, false);
  });

  test('no result text carries the project root, an outside path or a URI', async () => {
    const outside = pathToUri(path.join(OUTSIDE, 'secret.h'));
    const hostile = [
      { uri: outside, range: range(0, 0, 1) },
      { uri: uriOf('src/ok.cpp'), range: range(1, 0, 1) },
      { uri: `${uriOf('src/ok.cpp')}?x=1`, range: range(2, 0, 1) },
      { name: 'sym', kind: 12, location: { uri: outside, range: range(0, 0, 1) } },
    ];
    const texts = [];
    for (const action of ['diagnostics', 'symbols', 'definition', 'references']) {
      const { run } = setup(ready(hostile));
      const result = await run({ action, path: path.join(ROOT, 'src', 'a.cpp'), line: 0, character: 0 });
      texts.push(result.content, result.summary, JSON.stringify(result.metadata));
    }
    for (const reply of [{ status: 'unavailable', reason: ROOT }, { status: 'degraded', reason: OUTSIDE }, { status: 'needs_trust' }, { status: 'stale_content', reason: 'too_large' }]) {
      const result = await setup(reply).run({ action: 'symbols', path: 'src/a.cpp' });
      texts.push(result.content, result.summary);
    }
    for (const text of texts) {
      assert.equal(text.includes('jenny-lsp-tool'), false, text.slice(0, 120));
      assert.equal(text.includes('file:'), false);
    }
  });
});

describe('lsp: where it may run', () => {
  test('it is an Electron bridge tool, read-only in the manifest, so Plan mode keeps it', () => {
    const entry = manifest.tools.find((item) => item.name === 'lsp');
    assert.equal(entry.owner, 'electron');
    assert.equal(entry.read_only, true);
    assert.equal(ELECTRON_BRIDGE_TOOL_NAMES.has('lsp'), true);
    assert.equal(createDefaultRegistry({}).getTool('lsp').name, 'lsp');
  });

  test('a hosted (server) host refuses it and it is not on the Docker sandbox bridge list', async () => {
    const result = await executeElectronToolRequest({ hostMode: 'server' }, {
      params: { tool_name: 'lsp', tool_call_id: 'call_1', arguments: { action: 'symbols', path: 'a.c' } },
    });
    assert.equal(result.success, false);
    assert.equal(result.error_code, TOOL_ERROR_CODES.DISABLED);
    assert.match(result.output, /unavailable in the hosted execution policy/);
    assert.equal(SANDBOX_TOOLS.has('lsp'), false);
    const sandboxed = await executeElectronToolRequest({ commandSandbox: { enabled: true } }, {
      params: { tool_name: 'lsp', tool_call_id: 'call_2', arguments: { action: 'symbols', path: 'a.c' } },
    });
    assert.equal(sandboxed.success, false);
    assert.match(sandboxed.output, /unavailable in Docker sandbox mode/);
  });

  test('a call with no project root is refused by the executor before the handler runs', async () => {
    let asked = 0;
    const executor = new ToolExecutor({
      registry: createDefaultRegistry({}),
      permissionStore: {
        getAllPolicies: () => ({}),
        getSnapshot: () => ({ version: 1, legacy_policies: {}, rules: [] }),
      },
      pathPolicy: {},
      shellRunner: { killProcess: async () => {} },
      logger: () => {},
    });
    const result = await executor.executePreApproved(
      { callId: 'call_root', toolName: 'lsp', input: { action: 'symbols', path: 'a.c' } },
      { sessionId: 's1', streamId: 'st1', workingDirectory: '', workspaceLspService: { query: async () => { asked += 1; return { status: 'ready' }; } } },
    );
    assert.equal(result.isError, true);
    assert.equal(result.errorCode, TOOL_ERROR_CODES.DISABLED);
    assert.equal(asked, 0);
  });
});
