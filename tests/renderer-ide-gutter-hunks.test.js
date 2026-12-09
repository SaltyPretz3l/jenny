'use strict';
// Row 82 G2: the gutter module's hunk API (renderer-ide-gutter-decorations.js): change
// blocks against the live buffer, a click on a change bar opening the peek, the caret
// feeding inline blame through the buffer-to-HEAD line map, Go to Next / Previous Change,
// and a git refresh invalidating both.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createIdeGutterDecorations } = require('../renderer/features/renderer-ide-gutter-decorations');

const LANE = 4; // stands in for monaco.editor.MouseTargetType.GUTTER_LINE_DECORATIONS
const headFound = (content) => ({ ok: true, available: true, isRepo: true, found: true, content });

function fakeEditor() {
  const handlers = {};
  const disposed = [];
  const on = (name) => (fn) => { (handlers[name] = handlers[name] || []).push(fn); return { dispose() { disposed.push(name); } }; };
  return {
    handlers,
    disposed,
    fire: (name, event) => (handlers[name] || []).forEach((fn) => fn(event)),
    onMouseDown: on('mouseDown'),
    onDidChangeCursorSelection: on('cursor'),
    onDidChangeModelContent: on('content'),
    onDidScrollChange: on('scroll'),
  };
}

function setup({ head = 'a\nb\nc\nd\ne\n', value = 'a\nB\nc\nd\nE\n', cursor = 1 } = {}) {
  const editor = fakeEditor();
  const state = { value, cursor, reveal: [] };
  const peekCalls = [];
  const blameCalls = { cursor: [], clear: 0, invalidate: 0 };
  const editorHost = {
    getActivePath: () => 'a.js',
    getDocumentKind: () => 'file',
    getValue: () => state.value,
    isLargeFile: () => false,
    setGutterDecorations: () => 0,
    editorFor: () => editor,
    getMonaco: () => ({ editor: { MouseTargetType: { GUTTER_LINE_DECORATIONS: LANE } } }),
    getCursorInfo: () => ({ lineNumber: state.cursor }),
    revealPosition: (path, line) => state.reveal.push(line),
  };
  const gutter = createIdeGutterDecorations({
    editorHost,
    windowRef: { addEventListener() {}, removeEventListener() {} },
    gitClient: { getFileAtHead: async () => headFound(head) },
    clientUtils: {},
    setTimeoutFn: () => 0,
    clearTimeoutFn: () => {},
    rendererIdeHunkPeek: { createIdeHunkPeek: () => ({ toggleAt: (path, line) => peekCalls.push([path, line]), close() { peekCalls.closed = (peekCalls.closed || 0) + 1; }, dispose() {} }) },
    rendererIdeInlineBlame: {
      createIdeInlineBlame: (deps) => {
        blameCalls.headLineFor = deps.headLineFor;
        return {
          handleCursor: (path, line) => blameCalls.cursor.push([path, line]),
          clear: () => { blameCalls.clear += 1; },
          invalidate: () => { blameCalls.invalidate += 1; },
          dispose() {},
        };
      },
    },
  });
  return { gutter, editor, state, peekCalls, blameCalls, editorHost };
}

const bar = { className: 'cldr ide-gutter-change ide-gutter-change--modified' };
const left = { leftButton: true };

test('the change blocks follow the live buffer and map lines to HEAD for blame', async () => {
  const { gutter, state, blameCalls } = setup();
  assert.equal(gutter.getChangeBlocks('a.js'), null, 'no HEAD baseline yet');
  await gutter.recompute('a.js');
  assert.deepEqual(gutter.getChangeBlocks('a.js').blocks.map((block) => block.anchorLine), [2, 5]);
  assert.equal(gutter.getChangeBlocks('a.js'), gutter.getChangeBlocks('a.js'), 'memoized per buffer state');
  assert.deepEqual([1, 2, 3].map((line) => blameCalls.headLineFor('a.js', line)), [1, null, 3]);
  state.value = 'new\na\nB\nc\nd\nE\n';
  assert.equal(blameCalls.headLineFor('a.js', 4), 3, 'an inserted line above shifts the HEAD line');
  assert.deepEqual(blameCalls.cursor, [['a.js', 1]], 'a recompute re-evaluates blame at the caret');
});

// The peek finds the block under the line itself (cleanup G8: no prefilter here; a line
// without a change opens nothing, pinned in renderer-ide-hunk-peek.test.js).
test('a left click on a change bar toggles the peek; other gutter clicks do not', async () => {
  const { gutter, editor, peekCalls } = setup();
  await gutter.recompute('a.js');
  editor.fire('mouseDown', { event: left, target: { type: LANE, element: bar, position: { lineNumber: 2 } } });
  editor.fire('mouseDown', { event: left, target: { type: 2, element: bar, position: { lineNumber: 5 } } });
  assert.deepEqual(peekCalls, [['a.js', 2]]);
  await gutter.recompute('a.js');
  editor.fire('mouseDown', { event: left, target: { type: LANE, element: bar, position: { lineNumber: 5 } } });
  assert.deepEqual(peekCalls, [['a.js', 2], ['a.js', 5]], 'the editor is hooked once');
  // A folding chevron (same lane), the empty lane, or a right / middle click opens nothing.
  editor.fire('mouseDown', { event: left, target: { type: LANE, element: { className: 'cldr codicon codicon-folding-expanded' }, position: { lineNumber: 2 } } });
  editor.fire('mouseDown', { event: left, target: { type: LANE, element: { className: 'margin-view-overlays' }, position: { lineNumber: 2 } } });
  editor.fire('mouseDown', { event: { leftButton: false, rightButton: true }, target: { type: LANE, element: bar, position: { lineNumber: 2 } } });
  assert.equal(peekCalls.length, 2);
});

test('split view: a group editor gets its own bars, clicks and caret, without clobbering the primary', async () => {
  const { gutter, editor, peekCalls, blameCalls, editorHost } = setup();
  const groupEditor = fakeEditor();
  const applied = [];
  const editors = { 'a.js': editor, 'b.js': groupEditor };
  let focused = 'a.js';
  let fire = null;
  Object.assign(editorHost, {
    getVisiblePaths: () => ['a.js', 'b.js'],
    showsPath: (path) => path in editors,
    editorFor: (path) => editors[path] || null,
    getFocusedPath: () => focused,
    setGutterDecorations: (path, decs) => applied.push([path, decs.length]),
  });
  // The debounce runs both pending paths on one timer: b.js does not replace a.js.
  const timed = createIdeGutterDecorations({
    editorHost, windowRef: { addEventListener() {}, removeEventListener() {} },
    gitClient: { getFileAtHead: async () => headFound('a\nb\nc\nd\ne\n') }, clientUtils: {},
    setTimeoutFn: (cb) => { fire = cb; return 1; }, clearTimeoutFn: () => {},
    rendererIdeHunkPeek: { createIdeHunkPeek: () => ({ toggleAt() {}, close() {}, dispose() {} }) },
    rendererIdeInlineBlame: { createIdeInlineBlame: () => ({ handleCursor() {}, clear() {}, invalidate() {}, dispose() {} }) },
  });
  timed.schedule('a.js');
  timed.schedule('b.js');
  fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(applied.map(([path]) => path).sort(), ['a.js', 'b.js']);
  timed.dispose();
  // The group editor is hooked: its bar click names its own file, its caret feeds blame
  // while it holds focus, and Go to Change moves in the focused group.
  await gutter.recompute('b.js');
  groupEditor.fire('mouseDown', { event: left, target: { type: LANE, element: bar, position: { lineNumber: 5 } } });
  assert.deepEqual(peekCalls.at(-1), ['b.js', 5]);
  focused = 'b.js';
  groupEditor.fire('cursor', { selection: { positionLineNumber: 3 } });
  assert.deepEqual(blameCalls.cursor.at(-1), ['b.js', 3]);
  const reveals = [];
  editorHost.revealPosition = (path, line) => reveals.push([path, line]);
  gutter.goToChange(1);
  assert.equal(reveals[0][0], 'b.js');
});

test('Go to Change counts deletion markers clamped to one line once', async () => {
  const { gutter, state } = setup({ head: 'a\nb\n', value: 'b', cursor: 1 });
  await gutter.recompute('a.js');
  assert.equal(gutter.getChangeBlocks('a.js').blocks.length, 2);
  gutter.goToChange(1);
  gutter.goToChange(-1);
  assert.deepEqual(state.reveal, [1, 1]);
});

test('caret moves feed inline blame and an edit clears it at once', async () => {
  const { gutter, editor, blameCalls } = setup();
  await gutter.recompute('a.js');
  editor.fire('cursor', { selection: { positionLineNumber: 3 } });
  editor.fire('content', {});
  assert.deepEqual(blameCalls.cursor.slice(1), [['a.js', 3]]);
  assert.equal(blameCalls.clear, 1);
});

test('Go to Next / Previous Change wraps around the file', async () => {
  const { gutter, state } = setup({ cursor: 3 });
  await gutter.recompute('a.js');
  assert.equal(gutter.goToChange(1), true);
  state.cursor = 5;
  gutter.goToChange(1);
  gutter.goToChange(-1);
  state.cursor = 1;
  gutter.goToChange(-1);
  assert.deepEqual(state.reveal, [5, 2, 2, 5]);
});

test('a git refresh drops the baseline, invalidates blame, closes the peek and clears hidden models', async () => {
  const { gutter, blameCalls, peekCalls, editorHost } = setup();
  const applied = [];
  let visible = ['a.js'];
  editorHost.setGutterDecorations = (path, decs) => applied.push([path, decs.length]);
  editorHost.getVisiblePaths = () => visible;
  await gutter.recompute('a.js');
  visible = ['other.js'];
  gutter.refreshActive();
  assert.equal(gutter.getChangeBlocks('a.js'), null);
  assert.equal(blameCalls.invalidate, 1);
  assert.equal(peekCalls.closed, 1);
  assert.deepEqual(applied, [['a.js', 2], ['a.js', 0]], 'a model no longer on screen loses its stale bars');
});

test('dispose releases the editor listeners', async () => {
  const { gutter, editor } = setup();
  await gutter.recompute('a.js');
  gutter.dispose();
  assert.deepEqual(editor.disposed.sort(), ['content', 'cursor', 'mouseDown', 'scroll']);
});

test('after a line-spanning edit or an undo the bars repaint even when the blocks look unchanged', async () => {
  const { gutter, editor, editorHost } = setup();
  let paints = 0;
  // A versioned model: each edit is a new buffer state with the same change blocks.
  const model = { version: 1, getVersionId() { return this.version; }, getLinesContent: () => ['a', 'B', 'c', 'd', 'E', ''] };
  editorHost.getModel = () => model;
  editorHost.setGutterDecorations = () => { paints += 1; };
  await gutter.recompute('a.js');
  editor.fire('content', { changes: [{ range: { startLineNumber: 2, endLineNumber: 2 }, text: 'x' }] });
  model.version += 1;
  await gutter.recompute('a.js');
  assert.equal(paints, 1, 'typing inside a line keeps the painted ranges');
  editor.fire('content', { isUndoing: true, changes: [{ range: { startLineNumber: 2, endLineNumber: 3 }, text: 'b\nc' }] });
  model.version += 1;
  await gutter.recompute('a.js');
  assert.equal(paints, 2);
});
