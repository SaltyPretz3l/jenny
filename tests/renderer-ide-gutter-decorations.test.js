const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createIdeGutterDecorations,
  computeGutterDecorations,
  GUTTER_CLASS,
} = require('../renderer/features/renderer-ide-gutter-decorations');

// ── Pure diff -> decoration mapping ──

test('computeGutterDecorations maps regions to Monaco line decorations with palette classes', () => {
  const decorations = computeGutterDecorations('line1\nline2\nline3\n', 'line1\nCHANGED\nline3\nADDED\n');
  assert.equal(decorations.length, 2);

  const [modified, added] = decorations;
  assert.equal(modified.options.linesDecorationsClassName, GUTTER_CLASS.modified);
  assert.deepEqual(modified.range, { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 1 });
  assert.equal(modified.options.description, 'jenny-gutter-change');
  // Whole-line (a wrapped line keeps its bar on every row), never growing at the edges,
  // with a tooltip and matching scrollbar (left lane) and minimap (gutter) marks.
  assert.equal(modified.options.isWholeLine, true);
  assert.equal(modified.options.stickiness, 1);
  assert.match(modified.options.linesDecorationsTooltip, /Modified lines/);
  assert.deepEqual(modified.options.overviewRuler, { color: { id: 'editorGutter.modifiedBackground' }, position: 1 });
  assert.deepEqual(modified.options.minimap, { color: { id: 'editorGutter.modifiedBackground' }, position: 2 });
  assert.equal(added.options.overviewRuler.color.id, 'editorGutter.addedBackground');

  assert.equal(added.options.linesDecorationsClassName, GUTTER_CLASS.added);
  assert.deepEqual(added.range, { startLineNumber: 4, startColumn: 1, endLineNumber: 4, endColumn: 1 });
});

test('the deleted class is distinct from added/modified and paints once on the first visual row', () => {
  const decorations = computeGutterDecorations('a\nb\nc\n', 'a\n');
  assert.equal(decorations.length, 1);
  assert.equal(decorations[0].options.firstLineDecorationClassName, GUTTER_CLASS.deleted);
  assert.equal(decorations[0].options.linesDecorationsClassName, undefined);
  assert.equal(decorations[0].options.overviewRuler.color.id, 'editorGutter.deletedBackground');
  assert.notEqual(GUTTER_CLASS.deleted, GUTTER_CLASS.added);
  assert.notEqual(GUTTER_CLASS.deleted, GUTTER_CLASS.modified);
});

test('a deletion at the top or past the last line marks that edge of the line', () => {
  const [top] = computeGutterDecorations('gone\na\nb\n', 'a\nb\n');
  assert.match(top.options.firstLineDecorationClassName, /ide-gutter-change--deleted-top/);
  const [below] = computeGutterDecorations('a\nb', 'a');
  assert.match(below.options.firstLineDecorationClassName, /ide-gutter-change--deleted-below/);
  assert.equal(below.range.startLineNumber, 1);
  const [seam] = computeGutterDecorations('a\nb\nc\n', 'a\nc\n');
  assert.equal(seam.options.firstLineDecorationClassName, GUTTER_CLASS.deleted);
});

// ── Factory: recompute lifecycle ──

function makeEditorHost(initial) {
  const state = {
    activePath: 'a.js',
    kind: 'file',
    value: '',
    large: false,
    ...(initial || {}),
  };
  const calls = [];
  return {
    state,
    calls,
    getActivePath: () => state.activePath,
    getDocumentKind: () => state.kind,
    getValue: () => state.value,
    isLargeFile: () => state.large === true,
    setGutterDecorations: (path, decs) => {
      calls.push({ path, decs });
      return Array.isArray(decs) ? decs.length : 0;
    },
  };
}

function makeWindow() {
  const listeners = {};
  return {
    addEventListener: (name, fn) => { (listeners[name] = listeners[name] || []).push(fn); },
    removeEventListener: (name, fn) => {
      listeners[name] = (listeners[name] || []).filter((cb) => cb !== fn);
    },
    dispatch: (name, detail) => { (listeners[name] || []).forEach((cb) => cb({ detail })); },
    listenerCount: (name) => (listeners[name] || []).length,
  };
}

function makeGitClient(responses) {
  const calls = [];
  return {
    calls,
    getFileAtHead: async ({ path }) => {
      calls.push(path);
      const value = responses[path];
      return typeof value === 'function' ? value() : value;
    },
  };
}

function setup(initial, responses) {
  const editorHost = makeEditorHost(initial);
  const windowRef = makeWindow(editorHost);
  const gitClient = makeGitClient(responses || {});
  const gutter = createIdeGutterDecorations({
    editorHost,
    windowRef,
    gitClient,
    clientUtils: {},
    setTimeoutFn: (cb) => cb, // not used by direct recompute() tests
    clearTimeoutFn: () => {},
  });
  return { editorHost, windowRef, gitClient, gutter };
}

const headFound = (content) => ({ ok: true, available: true, isRepo: true, found: true, content });
const headMissing = () => ({ ok: true, available: true, isRepo: true, found: false, reason: 'not_in_head' });

test('recompute applies computed decorations for the active tracked file', async () => {
  const { editorHost, gutter } = setup(
    { activePath: 'a.js', value: 'line1\nCHANGED\n' },
    { 'a.js': headFound('line1\nline2\n') }
  );
  await gutter.recompute('a.js');
  assert.equal(editorHost.calls.length, 1);
  assert.equal(editorHost.calls[0].path, 'a.js');
  assert.equal(editorHost.calls[0].decs.length, 1);
  assert.equal(editorHost.calls[0].decs[0].options.linesDecorationsClassName, GUTTER_CLASS.modified);
});

test('a file with no HEAD version renders as all-added', async () => {
  const { editorHost, gutter } = setup(
    { activePath: 'new.js', value: 'a\n\nb' },
    { 'new.js': headMissing() }
  );
  await gutter.recompute('new.js');
  assert.equal(editorHost.calls.length, 1);
  assert.equal(editorHost.calls[0].decs.length, 1, 'one block despite the blank line and no final newline');
  assert.equal(editorHost.calls[0].decs[0].options.linesDecorationsClassName, GUTTER_CLASS.added);
  assert.equal(gutter.getChangeBlocks('new.js').untracked, true);
});

test('a git-ignored file missing from HEAD gets no bars (and no peek)', async () => {
  const { editorHost, gitClient, gutter } = setup({ activePath: '.env', value: 'SECRET=1\n' }, { '.env': headMissing() });
  const asked = [];
  gitClient.checkIgnored = async ({ paths }) => { asked.push(paths); return { ok: true, ignored: paths }; };
  await gutter.recompute('.env');
  assert.deepEqual(asked, [['.env']]);
  assert.deepEqual(editorHost.calls.at(-1).decs, []);
  assert.equal(gutter.getChangeBlocks('.env'), null);
});

test('a non-repository answer stops HEAD reads until the next git refresh', async () => {
  const notRepo = () => ({ ok: true, available: true, isRepo: false, found: false });
  const { editorHost, gitClient, gutter } = setup({ activePath: 'a.js', value: 'x\n' }, { 'a.js': () => ({ ...notRepo(), ok: false }), 'b.js': notRepo });
  await gutter.recompute('a.js');
  editorHost.state.activePath = 'b.js';
  await gutter.recompute('b.js');
  assert.deepEqual(gitClient.calls, ['a.js'], 'no second read in a non-repository root');
  gutter.refreshActive();
  await gutter.recompute('b.js');
  assert.deepEqual(gitClient.calls, ['a.js', 'b.js']);
});

test('HEAD content is cached per path (one getFileAtHead across repeated recomputes)', async () => {
  const { gitClient, gutter } = setup(
    { activePath: 'a.js', value: 'x\n' },
    { 'a.js': headFound('y\n') }
  );
  await gutter.recompute('a.js');
  await gutter.recompute('a.js');
  assert.equal(gitClient.calls.length, 1);
});

test('refreshActive drops the HEAD cache so the next recompute refetches', async () => {
  const { gitClient, gutter } = setup(
    { activePath: 'a.js', value: 'x\n' },
    { 'a.js': headFound('y\n') }
  );
  await gutter.recompute('a.js');
  assert.equal(gitClient.calls.length, 1);
  gutter.refreshActive(); // clears the cache (and schedules, but the fake timer is inert here)
  await gutter.recompute('a.js');
  assert.equal(gitClient.calls.length, 2);
});

test('a pre-refresh HEAD read cannot overwrite the refreshed cache after resolving late', async () => {
  let resolveOld;
  let resolveCurrent;
  const reads = [
    new Promise((resolve) => { resolveOld = resolve; }),
    new Promise((resolve) => { resolveCurrent = resolve; }),
  ];
  let gitCalls = 0;
  const editorHost = makeEditorHost({ activePath: 'a.js', value: 'current\n' });
  const gutter = createIdeGutterDecorations({
    editorHost,
    windowRef: makeWindow(editorHost),
    gitClient: { getFileAtHead: async () => reads[gitCalls++] },
    clientUtils: {},
    setTimeoutFn: () => 1,
    clearTimeoutFn: () => {},
  });

  const stale = gutter.recompute('a.js');
  gutter.refreshActive();
  const fresh = gutter.recompute('a.js');
  resolveCurrent(headFound('current\n'));
  await fresh;
  resolveOld(headFound('old\n'));
  await stale;
  await gutter.recompute('a.js');

  assert.equal(gitCalls, 2);
  assert.deepEqual(editorHost.calls.at(-1).decs, []);
});

test('a busy or aborted read (bridge unavailable) does not switch the bars off for other files', async () => {
  const { editorHost, gitClient, gutter } = setup({ activePath: 'a.js', value: 'x\n' }, {
    'a.js': () => ({ ok: false, available: false, isRepo: false, reason: 'aborted' }),
    'b.js': headFound('y\n'),
  });
  await gutter.recompute('a.js');
  editorHost.state.activePath = 'b.js';
  await gutter.recompute('b.js');
  assert.deepEqual(gitClient.calls, ['a.js', 'b.js']);
  assert.equal(editorHost.calls.at(-1).decs.length, 1);
});

test('a HEAD read that throws is not left in flight', async () => {
  let calls = 0;
  const { gutter, editorHost } = setup({ activePath: 'a.js', value: 'x\n' }, {});
  const gutterWithThrow = createIdeGutterDecorations({
    editorHost, windowRef: makeWindow(), clientUtils: {}, setTimeoutFn: () => 1, clearTimeoutFn: () => {},
    gitClient: { getFileAtHead: () => { calls += 1; if (calls === 1) throw new Error('boom'); return headFound('y\n'); } },
  });
  await gutterWithThrow.recompute('a.js'); // resolves (no unhandled rejection) and clears
  assert.deepEqual(editorHost.calls.at(-1).decs, []);
  gutterWithThrow.refreshActive();
  await gutterWithThrow.recompute('a.js');
  assert.equal(calls, 2);
  assert.equal(editorHost.calls.at(-1).decs.length, 1);
  gutter.dispose();
  gutterWithThrow.dispose();
});

test('concurrent recomputes of one path share a single HEAD read', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { gitClient, gutter } = setup({ activePath: 'a.js', value: 'x\n' }, { 'a.js': () => gate.then(() => headFound('y\n')) });
  const first = gutter.recompute('a.js');
  const second = gutter.recompute('a.js');
  release();
  await Promise.all([first, second]);
  assert.equal(gitClient.calls.length, 1);
});

test('an unchanged buffer and baseline re-applies no decorations', async () => {
  const { editorHost, gutter } = setup({ activePath: 'a.js', value: 'x\n' }, { 'a.js': headFound('y\n') });
  await gutter.recompute('a.js');
  await gutter.recompute('a.js');
  assert.equal(editorHost.calls.length, 1);
  editorHost.state.value = 'z\n'; // the same one-line change: Monaco already shows it
  await gutter.recompute('a.js');
  assert.equal(editorHost.calls.length, 1);
  editorHost.state.value = 'z\nnew\n';
  await gutter.recompute('a.js');
  assert.equal(editorHost.calls.length, 2, 'a moved hunk repaints');
});

test('a Monaco model is diffed by version off its lines: no full-text read per ask', async () => {
  const { editorHost, gutter } = setup({ activePath: 'a.js' }, { 'a.js': headFound('a\nb\n') });
  const model = { version: 1, lines: ['a', 'B', ''], getVersionId() { return this.version; }, getLinesContent() { return this.lines; } };
  let textReads = 0;
  editorHost.getModel = () => model;
  editorHost.getValue = () => { textReads += 1; return model.lines.join('\n'); };
  await gutter.recompute('a.js');
  const memo = gutter.getChangeBlocks('a.js');
  assert.equal(gutter.headLineAt('a.js', 1), 1);
  assert.equal(gutter.getChangeBlocks('a.js'), memo, 'one diff per model version');
  assert.equal(textReads, 0);
  model.version = 2;
  model.lines = ['a', 'b', ''];
  assert.deepEqual(gutter.getChangeBlocks('a.js').blocks, []);
});

test('the HEAD cache is LRU: a re-read entry survives eviction', async () => {
  const responses = { 'keep.js': headFound('k\n') };
  for (let i = 0; i < 64; i += 1) { responses[`f${i}.js`] = headFound(`v${i}\n`); }
  const { editorHost, gitClient, gutter } = setup({ activePath: 'keep.js', value: 'x\n' }, responses);
  await gutter.recompute('keep.js');
  for (let i = 0; i < 64; i += 1) {
    editorHost.state.activePath = `f${i}.js`;
    await gutter.recompute(`f${i}.js`);
    if (i === 40) { editorHost.state.activePath = 'keep.js'; await gutter.recompute('keep.js'); }
  }
  editorHost.state.activePath = 'keep.js';
  await gutter.recompute('keep.js');
  assert.equal(gitClient.calls.filter((path) => path === 'keep.js').length, 1, 'recently used, so never evicted');
});

test('the HEAD cache is bounded: oldest-unused eviction past the cap', async () => {
  const responses = {};
  for (let i = 0; i < 70; i += 1) { responses[`f${i}.js`] = headFound(`v${i}\n`); }
  const { editorHost, gitClient, gutter } = setup({ activePath: 'f0.js', value: 'x\n' }, responses);
  for (let i = 0; i < 70; i += 1) {
    editorHost.state.activePath = `f${i}.js`;
    await gutter.recompute(`f${i}.js`);
  }
  assert.equal(gitClient.calls.length, 70, 'each distinct path fetched HEAD once');
  // The earliest entries were evicted (cap 64) -> refetching f0 hits git again.
  editorHost.state.activePath = 'f0.js';
  await gutter.recompute('f0.js');
  assert.equal(gitClient.calls.length, 71, 'an evicted path refetches HEAD');
});

test('large files are skipped: decorations are cleared, no diff computed', async () => {
  const { editorHost, gitClient, gutter } = setup(
    { activePath: 'big.min.js', value: 'x\n', large: true },
    { 'big.min.js': headFound('y\n') }
  );
  await gutter.recompute('big.min.js');
  assert.equal(gitClient.calls.length, 0, 'never reads HEAD for a large file');
  assert.equal(editorHost.calls.length, 1);
  assert.deepEqual(editorHost.calls[0].decs, []);
});

test('non-file documents (diff/image/preview) are cleared, not diffed', async () => {
  const { editorHost, gitClient, gutter } = setup(
    { activePath: 'diff://x', kind: 'diff', value: 'x\n' },
    {}
  );
  await gutter.recompute('diff://x');
  assert.equal(gitClient.calls.length, 0);
  assert.deepEqual(editorHost.calls[0].decs, []);
});

test('when git is unavailable, decorations clear and the negative result is cached', async () => {
  const { editorHost, gitClient, gutter } = setup(
    { activePath: 'a.js', value: 'x\n' },
    { 'a.js': () => ({ ok: false, available: false, reason: 'bridge_unavailable' }) }
  );
  await gutter.recompute('a.js');
  await gutter.recompute('a.js');
  assert.equal(gitClient.calls.length, 1, 'no-git result is cached, not retried each edit');
  assert.deepEqual(editorHost.calls[editorHost.calls.length - 1].decs, []);
});

test('recompute is a no-op when the requested path is no longer active', async () => {
  const { editorHost, gitClient, gutter } = setup(
    { activePath: 'a.js', value: 'x\n' },
    { 'b.js': headFound('y\n') }
  );
  await gutter.recompute('b.js');
  assert.equal(gitClient.calls.length, 0);
  assert.equal(editorHost.calls.length, 0);
});

// ── Factory: debounce + event lifecycle ──

test('schedule debounces: a re-schedule clears the prior timer', () => {
  const editorHost = makeEditorHost({ activePath: 'a.js' });
  const windowRef = makeWindow(editorHost);
  let sets = 0;
  let clears = 0;
  const gutter = createIdeGutterDecorations({
    editorHost,
    windowRef,
    gitClient: makeGitClient({}),
    clientUtils: {},
    setTimeoutFn: () => { sets += 1; return sets; },
    clearTimeoutFn: () => { clears += 1; },
  });
  gutter.schedule('a.js');
  gutter.schedule('a.js');
  assert.equal(sets, 2);
  assert.equal(clears, 1);
  gutter.dispose();
});

test('schedule honors maxWait: the debounce delay shrinks as the window drains and forces a run past it', () => {
  const editorHost = makeEditorHost({ activePath: 'a.js' });
  const windowRef = makeWindow(editorHost);
  const delays = [];
  let nowVal = 1000;
  const gutter = createIdeGutterDecorations({
    editorHost,
    windowRef,
    gitClient: makeGitClient({}),
    clientUtils: {},
    debounceMs: 200,
    maxWaitMs: 2000,
    nowFn: () => nowVal,
    setTimeoutFn: (_cb, delay) => { delays.push(delay); return delays.length; },
    clearTimeoutFn: () => {},
  });
  gutter.schedule('a.js');                 // elapsed 0 → full debounce
  assert.equal(delays[0], 200);
  nowVal = 2900;                           // elapsed 1900 → only 100 of the window left
  gutter.schedule('a.js');
  assert.equal(delays[1], 100, 'delay is capped to the remaining maxWait window');
  nowVal = 3100;                           // elapsed 2100 ≥ maxWait → fire immediately
  gutter.schedule('a.js');
  assert.equal(delays[2], 0, 'past the window the recompute is forced now');
  gutter.dispose();
});

test('the maxWait window resets after the timer fires so the next burst gets a full debounce', () => {
  const editorHost = makeEditorHost({ activePath: 'a.js' });
  const windowRef = makeWindow(editorHost);
  const delays = [];
  let nowVal = 1000;
  const gutter = createIdeGutterDecorations({
    editorHost,
    windowRef,
    gitClient: makeGitClient({}),
    clientUtils: {},
    debounceMs: 200,
    maxWaitMs: 2000,
    nowFn: () => nowVal,
    // Run the timer body synchronously so firstScheduledAt resets in-line.
    setTimeoutFn: (cb, delay) => { delays.push(delay); cb(); return delays.length; },
    clearTimeoutFn: () => {},
  });
  gutter.schedule('a.js');                 // fires → window resets
  nowVal = 9000;                           // far past the old window start
  gutter.schedule('a.js');
  assert.equal(delays[delays.length - 1], 200, 'a fresh burst starts a new full debounce window');
  gutter.dispose();
});

test('the ide:active-file-changed event schedules a recompute and dispose detaches it', () => {
  const editorHost = makeEditorHost({ activePath: 'a.js' });
  const windowRef = makeWindow(editorHost);
  let sets = 0;
  const gutter = createIdeGutterDecorations({
    editorHost,
    windowRef,
    gitClient: makeGitClient({}),
    clientUtils: {},
    setTimeoutFn: () => { sets += 1; return sets; },
    clearTimeoutFn: () => {},
  });
  assert.equal(windowRef.listenerCount('ide:active-file-changed'), 1);
  windowRef.dispatch('ide:active-file-changed', { path: 'a.js' });
  assert.equal(sets, 1);
  gutter.dispose();
  assert.equal(windowRef.listenerCount('ide:active-file-changed'), 0);
  windowRef.dispatch('ide:active-file-changed', { path: 'a.js' });
  assert.equal(sets, 1, 'no scheduling after dispose');
});

// Merged from tests/renderer-ide-gutter-decorations-head-cache.test.js (row 235 W4.6)
(() => {
  const test = require('node:test');
  const assert = require('node:assert/strict');
  const {
    computeGutterDecorations,
    createIdeGutterDecorations,
  } = require('../renderer/features/renderer-ide-gutter-decorations');
  const { splitLines } = require('../renderer/features/renderer-ide-gutter-diff');

  test('computeGutterDecorations accepts the cached pre-split HEAD lines', () => {
    const head = 'one\r\ntwo\nthree\n';
    const buffer = 'one\nTWO\nthree\nfour\n';
    assert.deepEqual(computeGutterDecorations(splitLines(head), buffer), computeGutterDecorations(head, buffer));
  });

  test('large-file skip reads editorHost.isLargeFile(path), not the window reader', async () => {
    const calls = [];
    const gutter = createIdeGutterDecorations({
      editorHost: {
        getActivePath: () => 'big.js',
        getDocumentKind: () => 'file',
        getValue: () => 'x',
        isLargeFile: (path) => { calls.push(path); return true; },
        setGutterDecorations: (path, decs) => calls.push(decs.length),
      },
      windowRef: { rendererIdeActiveEditorReader: { isLargeFile: () => false }, addEventListener() {}, removeEventListener() {} },
      gitClient: { getFileAtHead: async () => { throw new Error('must not read HEAD'); } },
      clientUtils: {},
    });
    await gutter.recompute('big.js');
    assert.deepEqual(calls, ['big.js', 0]);
    gutter.dispose();
  });
})();
