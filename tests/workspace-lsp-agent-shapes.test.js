'use strict';
// new-test-file: new pure module, the pinned model-visible text
// (row 224 slice C8c: services/workspace-lsp-agent-shapes.js). Every expectation below is written by
// hand from the contract; none is generated from the code under test.

const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { shapeAnswer, MAX_ITEMS, DEFAULT_LIMITS } = require('../services/workspace-lsp-agent-shapes');
const { createPathMapper } = require('../services/workspace-lsp-mapping');
const { pathToUri } = require('../services/workspace-lsp-protocol');

const ROOT = path.join(os.tmpdir(), 'jenny-lsp-shapes-project');
const OUTSIDE = path.join(os.tmpdir(), 'jenny-lsp-shapes-elsewhere');
const mapper = createPathMapper({ root: ROOT, realRoot: ROOT });
const uriOf = (relative) => pathToUri(path.join(ROOT, ...relative.split('/')));
const range = (line, from, to) => ({ start: { line, character: from }, end: { line, character: to } });
const rangeText = (line, from, to) => `{"start":{"line":${line},"character":${from}},"end":{"line":${line},"character":${to}}}`;
const shape = (action, answer, extra = {}) => shapeAnswer({
  action, relative: 'src/a.cpp', position: { line: 3, character: 7 }, limit: undefined, answer, mapper, ...extra,
});
const ready = (result) => ({ status: 'ready', server: 'clangd', language: 'cpp', result });

test('diagnostics: severities, bounded fields, an item with no usable range keeps its message', () => {
  const raw = [
    { range: range(0, 4, 9), severity: 1, message: 'expected )', source: 'clang', code: 'E1' },
    { range: range(2, 0, 3), severity: 2, message: 'unused variable', code: 42 },
    { severity: 9, message: 'odd' },
    { range: { start: { line: -1, character: 0 }, end: { line: 0, character: 0 } }, severity: 3, message: 'note' },
    { severity: 4, message: 'hint', source: '' },
    'junk', null, 7,
  ];
  const payload = shape('diagnostics', ready(raw));
  assert.deepEqual(payload, {
    status: 'ready', language: 'cpp', file: 'src/a.cpp',
    diagnostics: [
      { severity: 'error', message: 'expected )', source: 'clang', code: 'E1', range: range(0, 4, 9) },
      { severity: 'warning', message: 'unused variable', code: '42', range: range(2, 0, 3) },
      { severity: 'unknown', message: 'odd' },
      { severity: 'information', message: 'note' },
      { severity: 'hint', message: 'hint' },
    ],
    total_count: 5, truncated: false,
  });
  assert.equal(JSON.stringify(payload), `{"status":"ready","language":"cpp","file":"src/a.cpp","diagnostics":[`
    + `{"severity":"error","message":"expected )","source":"clang","code":"E1","range":${rangeText(0, 4, 9)}},`
    + `{"severity":"warning","message":"unused variable","code":"42","range":${rangeText(2, 0, 3)}},`
    + '{"severity":"unknown","message":"odd"},'
    + '{"severity":"information","message":"note"},'
    + '{"severity":"hint","message":"hint"}'
    + '],"total_count":5,"truncated":false}');
});

test('diagnostics: a multi-line 500-character message is one line of 200 with a trailing ellipsis; source and code are cut at 64', () => {
  const message = `line one\n\t${'x'.repeat(500)}`;
  const payload = shape('diagnostics', ready([{ severity: 1, message, source: 's'.repeat(100), code: 'c'.repeat(100) }]));
  const [item] = payload.diagnostics;
  assert.equal(item.message, `line one ${'x'.repeat(190)}…`);
  assert.equal(item.message.length, 200);
  assert.equal(item.source, 's'.repeat(63) + '…');
  assert.equal(item.code, 'c'.repeat(63) + '…');
});

test('diagnostics: the limit lists the first items and truncated says the rest was left out', () => {
  const raw = Array.from({ length: 7 }, (_, i) => ({ severity: 1, message: `m${i}` }));
  const payload = shape('diagnostics', ready(raw), { limit: 3 });
  assert.deepEqual(payload.diagnostics.map((item) => item.message), ['m0', 'm1', 'm2']);
  assert.equal(payload.total_count, 7);
  assert.equal(payload.truncated, true);
  assert.equal(shape('diagnostics', ready(raw), { limit: 7 }).truncated, false);
});

test('limits: a bad limit is the default, a large one is capped at 500', () => {
  assert.equal(MAX_ITEMS, 500);
  assert.deepEqual(DEFAULT_LIMITS, { diagnostics: 100, symbols: 200, definition: 20, references: 100 });
  const many = Array.from({ length: 650 }, (_, i) => ({ severity: 1, message: `m${i}` }));
  for (const bad of [undefined, null, 0, -4, 1.5, '9', NaN]) {
    assert.equal(shape('diagnostics', ready(many), { limit: bad }).diagnostics.length, 100, String(bad));
  }
  assert.equal(shape('diagnostics', ready(many), { limit: 9999 }).diagnostics.length, 500);
  assert.equal(shape('diagnostics', ready(many), { limit: 9999 }).total_count, 650);
  const symbols = Array.from({ length: 300 }, (_, i) => ({ name: `s${i}`, kind: 12, range: range(i, 0, 1), selectionRange: range(i, 0, 1) }));
  assert.equal(shape('symbols', ready(symbols)).symbols.length, 200);
  const places = Array.from({ length: 30 }, (_, i) => ({ uri: uriOf('src/a.cpp'), range: range(i, 0, 1) }));
  assert.equal(shape('definition', ready(places)).definitions.length, 20);
  assert.equal(shape('references', ready(places)).references_by_file[0].references.length, 30);
});

test('symbols: a nested DocumentSymbol tree is flattened depth first, a child names its parent as container', () => {
  const raw = [
    {
      name: 'Widget', kind: 5, range: range(0, 0, 9), selectionRange: range(0, 6, 12),
      children: [
        { name: 'draw', kind: 6, range: range(1, 2, 8), selectionRange: range(1, 4, 8), children: [{ name: 'tmp', kind: 13, range: range(2, 0, 1) }] },
        { name: 'size', kind: 8, range: range(3, 2, 6), selectionRange: range(3, 2, 6) },
      ],
    },
    { name: 'main', kind: 12, range: range(10, 0, 4), selectionRange: range(10, 4, 8) },
    { name: 'weird', kind: 99, range: range(12, 0, 1), selectionRange: range(12, 0, 1) },
  ];
  const payload = shape('symbols', ready(raw));
  assert.deepEqual(payload, {
    status: 'ready', language: 'cpp', file: 'src/a.cpp',
    symbols: [
      { name: 'Widget', kind: 'class', container_name: '', file: 'src/a.cpp', range: range(0, 0, 9), selection_range: range(0, 6, 12) },
      { name: 'draw', kind: 'method', container_name: 'Widget', file: 'src/a.cpp', range: range(1, 2, 8), selection_range: range(1, 4, 8) },
      { name: 'tmp', kind: 'variable', container_name: 'draw', file: 'src/a.cpp', range: range(2, 0, 1), selection_range: range(2, 0, 1) },
      { name: 'size', kind: 'field', container_name: 'Widget', file: 'src/a.cpp', range: range(3, 2, 6), selection_range: range(3, 2, 6) },
      { name: 'main', kind: 'function', container_name: '', file: 'src/a.cpp', range: range(10, 0, 4), selection_range: range(10, 4, 8) },
      { name: 'weird', kind: 'unknown', container_name: '', file: 'src/a.cpp', range: range(12, 0, 1), selection_range: range(12, 0, 1) },
    ],
    total_count: 6, truncated: false,
  });
  assert.equal(JSON.stringify(shape('symbols', ready(raw.slice(1, 2)))), '{"status":"ready","language":"cpp","file":"src/a.cpp","symbols":['
    + `{"name":"main","kind":"function","container_name":"","file":"src/a.cpp","range":${rangeText(10, 0, 4)},"selection_range":${rangeText(10, 4, 8)}}`
    + '],"total_count":1,"truncated":false}');
});

test('symbols: a flat SymbolInformation list keeps the server container name and its own file; one outside the project is dropped', () => {
  const raw = [
    { name: 'helper', kind: 12, containerName: 'util', location: { uri: uriOf('src/b.cpp'), range: range(4, 0, 6) } },
    { name: 'Color', kind: 10, location: { uri: uriOf('src/a.cpp'), range: range(1, 0, 5) } },
    { name: 'leak', kind: 12, location: { uri: pathToUri(path.join(OUTSIDE, 'x.cpp')), range: range(0, 0, 1) } },
  ];
  const payload = shape('symbols', ready(raw));
  assert.deepEqual(payload.symbols, [
    { name: 'helper', kind: 'function', container_name: 'util', file: 'src/b.cpp', range: range(4, 0, 6) },
    { name: 'Color', kind: 'enum', container_name: '', file: 'src/a.cpp', range: range(1, 0, 5) },
  ]);
  assert.equal(payload.total_count, 2);
  assert.equal(JSON.stringify(payload).includes('leak'), false);
});

test('symbols: a name is one line of at most 200 characters, and the limit marks truncation', () => {
  const raw = [
    { name: `a\n${'n'.repeat(300)}`, kind: 12, range: range(0, 0, 1), selectionRange: range(0, 0, 1) },
    { name: 'b', kind: 12, range: range(1, 0, 1), selectionRange: range(1, 0, 1) },
    { name: 'c', kind: 12, range: range(2, 0, 1), selectionRange: range(2, 0, 1) },
  ];
  const payload = shape('symbols', ready(raw), { limit: 2 });
  assert.equal(payload.symbols[0].name, `a ${'n'.repeat(197)}…`);
  assert.equal(payload.symbols[0].name.length, 200);
  assert.equal(payload.symbols.length, 2);
  assert.equal(payload.total_count, 3);
  assert.equal(payload.truncated, true);
});

test('definition: a Location, a LocationLink, one outside the project and malformed entries', () => {
  const raw = [
    { uri: uriOf('src/a.cpp'), range: range(10, 4, 9) },
    { targetUri: uriOf('include/w.h'), targetRange: range(0, 0, 30), targetSelectionRange: range(2, 6, 12), originSelectionRange: range(3, 7, 9) },
    { uri: pathToUri(path.join(OUTSIDE, 'lib.h')), range: range(1, 1, 2) },
    { uri: uriOf('src/a.cpp') },
    { range: range(0, 0, 1) },
    'text',
  ];
  const payload = shape('definition', ready(raw));
  assert.deepEqual(payload, {
    status: 'ready', language: 'cpp', file: 'src/a.cpp', position: { line: 3, character: 7 },
    definitions: [
      { file: 'src/a.cpp', range: range(10, 4, 9) },
      { file: 'include/w.h', range: range(2, 6, 12) },
    ],
    total_count: 2, omitted_external_count: 1, malformed_count: 3, truncated: false,
  });
  assert.equal(JSON.stringify(payload), '{"status":"ready","language":"cpp","file":"src/a.cpp","position":{"line":3,"character":7},"definitions":['
    + `{"file":"src/a.cpp","range":${rangeText(10, 4, 9)}},{"file":"include/w.h","range":${rangeText(2, 6, 12)}}`
    + '],"total_count":2,"omitted_external_count":1,"malformed_count":3,"truncated":false}');
  assert.equal(JSON.stringify(payload).includes('jenny-lsp-shapes'), false, 'no absolute path or URI leaves');
  assert.equal(JSON.stringify(payload).includes('file:'), false);
});

test('definition: null is empty, one object is a list of one, the limit marks truncation', () => {
  const none = shape('definition', ready(null));
  assert.deepEqual([none.definitions, none.total_count, none.omitted_external_count, none.malformed_count, none.truncated], [[], 0, 0, 0, false]);
  const one = shape('definition', ready({ uri: uriOf('src/z.cpp'), range: range(1, 2, 3) }));
  assert.deepEqual(one.definitions, [{ file: 'src/z.cpp', range: range(1, 2, 3) }]);
  const three = Array.from({ length: 3 }, (_, i) => ({ uri: uriOf('src/a.cpp'), range: range(i, 0, 1) }));
  const cut = shape('definition', ready(three), { limit: 2 });
  assert.equal(cut.definitions.length, 2);
  assert.equal(cut.total_count, 3);
  assert.equal(cut.truncated, true);
});

test('definition: at most 1000 entries of the answer are looked at', () => {
  const huge = Array.from({ length: 1200 }, (_, i) => ({ uri: uriOf('src/a.cpp'), range: range(i, 0, 1) }));
  assert.equal(shape('definition', ready(huge), { limit: 5 }).total_count, 1000);
});

test('references: grouped by file in first-seen order; outside and malformed entries are counted, not listed', () => {
  const raw = [
    { uri: uriOf('src/a.cpp'), range: range(3, 7, 10) },
    { uri: uriOf('src/b.cpp'), range: range(1, 0, 3) },
    { uri: uriOf('src/a.cpp'), range: range(8, 2, 5) },
    { uri: pathToUri(path.join(OUTSIDE, 'std.h')), range: range(1, 1, 2) },
    { uri: uriOf('src/c.cpp'), range: 'bad' },
  ];
  const payload = shape('references', ready(raw));
  assert.deepEqual(payload, {
    status: 'ready', language: 'cpp', file: 'src/a.cpp', position: { line: 3, character: 7 },
    references_by_file: [
      { file: 'src/a.cpp', references: [{ range: range(3, 7, 10) }, { range: range(8, 2, 5) }] },
      { file: 'src/b.cpp', references: [{ range: range(1, 0, 3) }] },
    ],
    total_count: 3, omitted_external_count: 1, malformed_count: 1, truncated: false,
  });
  assert.equal(JSON.stringify(payload), '{"status":"ready","language":"cpp","file":"src/a.cpp","position":{"line":3,"character":7},"references_by_file":['
    + `{"file":"src/a.cpp","references":[{"range":${rangeText(3, 7, 10)}},{"range":${rangeText(8, 2, 5)}}]},`
    + `{"file":"src/b.cpp","references":[{"range":${rangeText(1, 0, 3)}}]}`
    + '],"total_count":3,"omitted_external_count":1,"malformed_count":1,"truncated":false}');
});

test('references: under a limit only the first entries are listed and the groups follow them', () => {
  const raw = [
    { uri: uriOf('src/a.cpp'), range: range(1, 0, 1) },
    { uri: uriOf('src/b.cpp'), range: range(2, 0, 1) },
    { uri: uriOf('src/c.cpp'), range: range(3, 0, 1) },
  ];
  const payload = shape('references', ready(raw), { limit: 2 });
  assert.deepEqual(payload.references_by_file.map((group) => group.file), ['src/a.cpp', 'src/b.cpp']);
  assert.equal(payload.total_count, 3);
  assert.equal(payload.truncated, true);
});

test('the Windows spelling of the project is mapped like any other (a link target under the real folder)', () => {
  const real = path.join(os.tmpdir(), 'jenny-lsp-shapes-real');
  const linked = createPathMapper({ root: ROOT, realRoot: real });
  const raw = [{ uri: pathToUri(path.join(real, 'src', 'q.cpp')), range: range(0, 0, 1) }];
  const payload = shapeAnswer({ action: 'definition', relative: 'src/a.cpp', position: { line: 0, character: 0 }, answer: ready(raw), mapper: linked });
  assert.deepEqual(payload.definitions, [{ file: 'src/q.cpp', range: range(0, 0, 1) }]);
});

const EMPTY = {
  diagnostics: { diagnostics: [], total_count: 0, truncated: false },
  symbols: { symbols: [], total_count: 0, truncated: false },
  definition: { definitions: [], total_count: 0, omitted_external_count: 0, malformed_count: 0, truncated: false },
  references: { references_by_file: [], total_count: 0, omitted_external_count: 0, malformed_count: 0, truncated: false },
};

test('a not-ready answer keeps the action\'s empty list and zero counts (and the position for definition and references)', () => {
  const needsTrust = { status: 'needs_trust' };
  const sentence = 'Language tools are not allowed for this project. The user allows them from the language item in the Workspace status bar; you cannot.';
  assert.deepEqual(shape('diagnostics', needsTrust), {
    status: 'needs_trust', language: 'cpp', file: 'src/a.cpp', reason: sentence, ...EMPTY.diagnostics,
  });
  assert.equal(JSON.stringify(shape('diagnostics', needsTrust)),
    `{"status":"needs_trust","language":"cpp","file":"src/a.cpp","reason":${JSON.stringify(sentence)},"diagnostics":[],"total_count":0,"truncated":false}`);
  assert.deepEqual(shape('symbols', needsTrust), { status: 'needs_trust', language: 'cpp', file: 'src/a.cpp', reason: sentence, ...EMPTY.symbols });
  assert.deepEqual(shape('definition', needsTrust), {
    status: 'needs_trust', language: 'cpp', file: 'src/a.cpp', position: { line: 3, character: 7 }, reason: sentence, ...EMPTY.definition,
  });
  assert.deepEqual(shape('references', needsTrust), {
    status: 'needs_trust', language: 'cpp', file: 'src/a.cpp', position: { line: 3, character: 7 }, reason: sentence, ...EMPTY.references,
  });
});

test('every not-ready status has its fixed sentence', () => {
  const reasonOf = (answer, relative = 'src/a.cpp') => shape('diagnostics', answer, { relative }).reason;
  assert.equal(reasonOf({ status: 'needs_trust' }),
    'Language tools are not allowed for this project. The user allows them from the language item in the Workspace status bar; you cannot.');
  assert.equal(reasonOf({ status: 'editor_unsaved' }), 'This file has unsaved changes in the editor. Ask the user to save it, then ask again.');
  assert.equal(reasonOf({ status: 'servers_busy' }), 'Every language-server slot is in use by files open in the editor. Try again later.');
  assert.equal(reasonOf({ status: 'not_checked', server: 'clangd' }),
    'The language server did not report on this file in time. It was not checked; this is not "no problems".');
  assert.equal(reasonOf({ status: 'stale_content', reason: 'too_large' }), 'The file is too large for the language server.');
  assert.equal(reasonOf({ status: 'stale_content', reason: 'not_found' }), 'The file could not be read as UTF-8 text.');
  assert.equal(reasonOf({ status: 'stale_content', reason: 'unreadable' }), 'The file could not be read as UTF-8 text.');
  assert.equal(reasonOf({ status: 'cancelled' }), 'The request was cancelled.');
  assert.equal(reasonOf({ status: 'degraded', reason: 'timeout', server: 'clangd' }), 'The language server did not answer (timeout).');
  assert.equal(reasonOf({ status: 'degraded', reason: 'Bad Code!' }), 'The language server did not answer (failed).');
  assert.equal(reasonOf({ status: 'unavailable', reason: 'disabled' }), 'Language servers are turned off.');
  assert.equal(reasonOf({ status: 'unavailable', reason: 'no_server_for_language' }, 'notes.txt'), 'No language server handles this file type.');
  assert.equal(reasonOf({ status: 'unavailable', reason: 'not_found' }),
    'No language server for cpp was found on this PC. The user can set one in Settings > Editor > Language servers.');
  assert.equal(reasonOf({ status: 'unavailable', reason: 'not_found' }, 'lib/x.rs'),
    'No language server for rust was found on this PC. The user can set one in Settings > Editor > Language servers.');
  assert.equal(reasonOf({ status: 'unavailable', reason: 'helper_unavailable' }), 'Language servers are not available: the toolchain helper is missing.');
  assert.equal(reasonOf({ status: 'unavailable', reason: 'crash_limit' }), 'The language server is not available (crash_limit).');
  assert.equal(reasonOf({ status: 'unavailable', reason: 'C:\\secret\\path' }), 'The language server is not available (failed).');
  assert.equal(reasonOf({ status: 'unavailable' }), 'The language server is not available (failed).');
});

test('a not-ready payload of a file with no server has no language, and the language comes from the answer when it names one', () => {
  const none = shape('symbols', { status: 'unavailable', reason: 'no_server_for_language' }, { relative: 'notes.txt' });
  assert.deepEqual(none, {
    status: 'unavailable', file: 'notes.txt', reason: 'No language server handles this file type.', ...EMPTY.symbols,
  });
  assert.equal(shape('symbols', { status: 'cancelled', language: 'python' }).language, 'python');
});

test('a ready answer with a result that is not the expected shape is an empty list, never an error', () => {
  for (const action of ['diagnostics', 'symbols', 'definition', 'references']) {
    for (const result of [undefined, null, 'x', 5, {}, []]) {
      const payload = shape(action, ready(result));
      assert.equal(payload.status, 'ready');
      assert.equal(payload.total_count, 0, `${action} ${JSON.stringify(result)}`);
    }
  }
});
