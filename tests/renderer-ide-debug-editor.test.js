'use strict';

// new-test-file: row 224 C6, gutter breakpoints and the paused line (a new surface)

/* The debugger's part of the Monaco editor: breakpoint glyphs in the gutter, the tint on the
 * line where the program is paused, glyph clicks and F9 toggles, and the line drift that
 * follows an edit. Pure module: a fake Monaco, fake models, a fake editor host that records its
 * lane calls, a fake session and an injected timer stand in for the real ones. */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  createIdeDebugEditor,
  DEBUG_LANGUAGES,
  BREAKPOINT_DESCRIPTION,
  DEBUG_LINE_DESCRIPTION,
} = require('../renderer/features/renderer-ide-debug-editor');

class FakeRange {
  constructor(startLineNumber, startColumn, endLineNumber, endColumn) {
    Object.assign(this, { startLineNumber, startColumn, endLineNumber, endColumn });
  }
}

function fakeMonaco({ withLane = true } = {}) {
  const editor = { TrackedRangeStickiness: { NeverGrowsWhenTypingAtEdges: 1 } };
  if (withLane) editor.GlyphMarginLane = { Left: 1, Center: 2, Right: 3 };
  return { Range: FakeRange, editor };
}

function fakeModel(languageId) {
  const model = {
    languageId,
    decorations: [],
    contentListeners: [],
    disposeListeners: [],
    getLanguageId: () => languageId,
    getAllDecorations: () => model.decorations,
    onDidChangeContent(cb) {
      model.contentListeners.push(cb);
      return { dispose() { model.contentListeners = model.contentListeners.filter((item) => item !== cb); } };
    },
    onWillDispose(cb) {
      model.disposeListeners.push(cb);
      return { dispose() { model.disposeListeners = model.disposeListeners.filter((item) => item !== cb); } };
    },
    edit() { for (const cb of [...model.contentListeners]) cb({}); },
    // Moves the glyph decorations to the given lines (what Monaco does when text is typed above them).
    moveBreakpoints(lines) {
      const mine = model.decorations.filter((item) => item.options.description === BREAKPOINT_DESCRIPTION);
      mine.forEach((item, index) => {
        const line = lines[index];
        item.range = new FakeRange(line, 1, line, 1);
      });
    },
    dispose() { for (const cb of [...model.disposeListeners]) cb(); },
  };
  return model;
}

function fakeHost(models, state) {
  const calls = { breakpoints: [], debugLine: [] };
  const apply = (path, decorations, lane) => {
    const model = models[path];
    if (!model) return 0;
    const others = model.decorations.filter((item) => item.options.description !== lane);
    model.decorations = [...others, ...decorations.map((item) => ({ range: item.range, options: item.options }))];
    return decorations.length;
  };
  return {
    calls,
    setBreakpointDecorations(path, decorations) {
      calls.breakpoints.push({ path, decorations });
      return apply(path, decorations, BREAKPOINT_DESCRIPTION);
    },
    setDebugLineDecorations(path, decorations) {
      calls.debugLine.push({ path, decorations });
      return apply(path, decorations, DEBUG_LINE_DESCRIPTION);
    },
    getModel: (path) => models[path] || null,
    getActivePath: () => state.active,
    getCursorInfo: () => ({ lineNumber: state.cursor, column: 1 }),
  };
}

function fakeSession() {
  const listeners = new Set();
  const session = {
    state: 'idle',
    paused: null,
    files: new Map(),
    toggles: [],
    sets: [],
    getBreakpoints: (path) => session.files.get(path) || [],
    breakpointPaths: () => [...session.files.keys()],
    toggleBreakpoint(path, line) { session.toggles.push({ path, line }); return Promise.resolve({ ok: true }); },
    setFileBreakpoints(path, list) { session.sets.push({ path, list }); return Promise.resolve({ ok: true }); },
    getState: () => ({ state: session.state, paused: session.paused }),
    onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    emit(why) { for (const listener of [...listeners]) listener(why); },
    listenerCount: () => listeners.size,
  };
  return session;
}

function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeout(fn, ms) { const id = nextId++; pending.set(id, { fn, at: now + ms }); return id; },
    clearTimeout(id) { pending.delete(id); },
    advance(ms) {
      now += ms;
      for (const [id, item] of [...pending]) {
        if (item.at <= now) { pending.delete(id); item.fn(); }
      }
    },
    count: () => pending.size,
  };
}

function setup(options = {}) {
  const models = {
    'src/a.py': fakeModel('python'),
    'src/b.py': fakeModel('python'),
    'README.md': fakeModel('markdown'),
  };
  const state = { active: 'src/a.py', cursor: 5 };
  const host = fakeHost(models, state);
  const session = fakeSession();
  const timers = fakeTimers();
  const monaco = options.monaco === undefined ? fakeMonaco() : options.monaco;
  let enabled = options.enabled !== false;
  const openPaths = options.openPaths || ['src/a.py', 'src/b.py', 'README.md'];
  const debugEditor = createIdeDebugEditor({
    editorHost: host,
    session,
    getMonaco: () => monaco,
    isEnabled: () => enabled,
    getOpenPaths: () => openPaths,
    jt: (key, text) => text,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    windowRef: null,
  });
  return { models, state, host, session, timers, debugEditor, setEnabled: (value) => { enabled = value; } };
}

const lastBreakpoints = (ctx, path) => [...ctx.host.calls.breakpoints].reverse().find((call) => call.path === path);
const lastDebugLine = (ctx, path) => [...ctx.host.calls.debugLine].reverse().find((call) => call.path === path);

test('the module exports its constants', () => {
  assert.deepEqual([...DEBUG_LANGUAGES], ['python', 'javascript', 'typescript', 'javascriptreact', 'typescriptreact', 'c', 'cpp', 'rust']);
  assert.ok(Object.isFrozen(DEBUG_LANGUAGES));
  assert.equal(BREAKPOINT_DESCRIPTION, 'jenny-breakpoint');
  assert.equal(DEBUG_LINE_DESCRIPTION, 'jenny-debug-line');
});

test('syncPath draws one filled glyph per breakpoint while idle, in the left lane', () => {
  const ctx = setup();
  ctx.session.files.set('src/a.py', [{ line: 3 }, { line: 9, condition: 'x > 1' }]);
  assert.equal(ctx.debugEditor.syncPath('src/a.py'), 2);
  const { decorations } = lastBreakpoints(ctx, 'src/a.py');
  assert.equal(decorations.length, 2);
  const [first, second] = decorations;
  assert.deepEqual({ ...first.range }, { startLineNumber: 3, startColumn: 1, endLineNumber: 3, endColumn: 1 });
  assert.equal(second.range.startLineNumber, 9);
  assert.equal(first.options.description, BREAKPOINT_DESCRIPTION);
  assert.equal(first.options.glyphMarginClassName, 'ide-breakpoint-glyph');
  assert.deepEqual(first.options.glyphMarginHoverMessage, { value: 'Breakpoint' });
  assert.equal(first.options.stickiness, 1);
  assert.deepEqual(first.options.glyphMargin, { position: 1 });
});

test('syncPath leaves out the lane when this Monaco has no glyph lanes', () => {
  const ctx = setup({ monaco: fakeMonaco({ withLane: false }) });
  ctx.session.files.set('src/a.py', [{ line: 3 }]);
  ctx.debugEditor.syncPath('src/a.py');
  const [decoration] = lastBreakpoints(ctx, 'src/a.py').decorations;
  assert.equal('glyphMargin' in decoration.options, false);
});

test('while running or paused an unaccepted breakpoint is drawn hollow', () => {
  const ctx = setup();
  ctx.session.files.set('src/a.py', [{ line: 3, verified: false }, { line: 9, verified: true }, { line: 12 }]);
  ctx.session.state = 'running';
  ctx.debugEditor.syncPath('src/a.py');
  let classes = lastBreakpoints(ctx, 'src/a.py').decorations.map((item) => item.options.glyphMarginClassName);
  assert.deepEqual(classes, [
    'ide-breakpoint-glyph ide-breakpoint-glyph--unverified',
    'ide-breakpoint-glyph',
    'ide-breakpoint-glyph ide-breakpoint-glyph--unverified',
  ]);
  ctx.session.state = 'paused';
  ctx.debugEditor.syncPath('src/a.py');
  classes = lastBreakpoints(ctx, 'src/a.py').decorations.map((item) => item.options.glyphMarginClassName);
  assert.equal(classes[0], 'ide-breakpoint-glyph ide-breakpoint-glyph--unverified');
  assert.equal(classes[1], 'ide-breakpoint-glyph');
  ctx.session.state = 'idle';
  ctx.debugEditor.syncPath('src/a.py');
  classes = lastBreakpoints(ctx, 'src/a.py').decorations.map((item) => item.options.glyphMarginClassName);
  assert.deepEqual(new Set(classes), new Set(['ide-breakpoint-glyph']));
});

test('the paused line is tinted, moves with the stop and clears when the program runs', () => {
  const ctx = setup();
  ctx.session.state = 'paused';
  ctx.session.paused = { path: 'src/a.py', line: 7, name: 'main', top: true };
  ctx.session.emit('paused');
  const tint = lastDebugLine(ctx, 'src/a.py').decorations;
  assert.equal(tint.length, 1);
  assert.equal(tint[0].range.startLineNumber, 7);
  assert.deepEqual(
    { ...tint[0].options },
    { description: DEBUG_LINE_DESCRIPTION, isWholeLine: true, className: 'ide-debug-current-line', marginClassName: 'ide-debug-current-line-margin' },
  );

  ctx.session.paused = { path: 'src/b.py', line: 2, name: 'helper', top: true };
  ctx.session.emit('paused');
  assert.deepEqual(lastDebugLine(ctx, 'src/a.py').decorations, []);
  assert.equal(lastDebugLine(ctx, 'src/b.py').decorations[0].range.startLineNumber, 2);

  ctx.session.state = 'running';
  ctx.session.paused = null;
  ctx.session.emit('state');
  assert.deepEqual(lastDebugLine(ctx, 'src/b.py').decorations, []);
});

test('a paused file opened later gets the tint when it becomes active', () => {
  const ctx = setup();
  const listeners = {};
  const windowRef = {
    addEventListener(type, fn) { listeners[type] = fn; },
    removeEventListener(type) { delete listeners[type]; },
  };
  const debugEditor = createIdeDebugEditor({
    editorHost: ctx.host,
    session: ctx.session,
    getMonaco: () => fakeMonaco(),
    isEnabled: () => true,
    getOpenPaths: () => [],
    setTimeout: ctx.timers.setTimeout,
    clearTimeout: ctx.timers.clearTimeout,
    windowRef,
  });
  ctx.session.state = 'paused';
  ctx.session.paused = { path: 'src/b.py', line: 4, name: 'f', top: true };
  ctx.session.files.set('src/b.py', [{ line: 4 }]);
  assert.equal(typeof listeners['ide:active-file-changed'], 'function');
  listeners['ide:active-file-changed']({ detail: { path: 'src/b.py' } });
  assert.equal(lastDebugLine(ctx, 'src/b.py').decorations[0].range.startLineNumber, 4);
  assert.equal(lastBreakpoints(ctx, 'src/b.py').decorations.length, 1);
  debugEditor.dispose();
  assert.equal(listeners['ide:active-file-changed'], undefined);
});

test('toggleAtLine toggles through the session for a debuggable file only', () => {
  const ctx = setup();
  assert.equal(ctx.debugEditor.toggleAtLine('src/a.py', 12), true);
  assert.deepEqual(ctx.session.toggles, [{ path: 'src/a.py', line: 12 }]);

  assert.equal(ctx.debugEditor.toggleAtLine('README.md', 1), false);
  assert.equal(ctx.debugEditor.toggleAtLine('src/a.py', 0), false);
  assert.equal(ctx.debugEditor.toggleAtLine('missing.py', 3), false);
  assert.equal(ctx.session.toggles.length, 1);

  ctx.setEnabled(false);
  assert.equal(ctx.debugEditor.toggleAtLine('src/a.py', 12), false);
  assert.equal(ctx.session.toggles.length, 1);
});

test('toggleAtLine uses the language lookup when the file has no model', () => {
  const ctx = setup();
  const debugEditor = createIdeDebugEditor({
    editorHost: ctx.host,
    session: ctx.session,
    getMonaco: () => fakeMonaco(),
    isEnabled: () => true,
    getLanguageId: (path) => (path === 'lib/x.rs' ? 'rust' : 'plaintext'),
    windowRef: null,
  });
  assert.equal(debugEditor.toggleAtLine('lib/x.rs', 2), true);
  assert.equal(debugEditor.toggleAtLine('notes.txt', 2), false);
  debugEditor.dispose();
});

test('handleGlyphClick and toggleAtCursor use the active file and the cursor line', () => {
  const ctx = setup();
  assert.equal(ctx.debugEditor.handleGlyphClick(21), true);
  assert.equal(ctx.debugEditor.toggleAtCursor(), true);
  ctx.state.active = 'src/b.py';
  ctx.state.cursor = 8;
  assert.equal(ctx.debugEditor.toggleAtCursor(), true);
  assert.deepEqual(ctx.session.toggles, [
    { path: 'src/a.py', line: 21 },
    { path: 'src/a.py', line: 5 },
    { path: 'src/b.py', line: 8 },
  ]);
  ctx.state.active = 'README.md';
  assert.equal(ctx.debugEditor.handleGlyphClick(2), false);
  assert.equal(ctx.debugEditor.toggleAtCursor(), false);
  ctx.state.active = '';
  assert.equal(ctx.debugEditor.handleGlyphClick(2), false);
  assert.equal(ctx.session.toggles.length, 3);
});

test('breakpoints that moved with an edit are written back after 400 ms, once', () => {
  const ctx = setup();
  ctx.session.files.set('src/a.py', [{ line: 3, condition: 'i == 2' }, { line: 9 }]);
  ctx.debugEditor.syncPath('src/a.py');
  const model = ctx.models['src/a.py'];

  model.moveBreakpoints([4, 9]);
  model.edit();
  ctx.timers.advance(300);
  model.edit();
  ctx.timers.advance(300);
  assert.equal(ctx.session.sets.length, 0, 'a burst of edits waits for the last one');
  ctx.timers.advance(100);
  assert.deepEqual(ctx.session.sets, [{ path: 'src/a.py', list: [{ line: 4, condition: 'i == 2' }, { line: 9 }] }]);
});

test('breakpoints that did not move call nothing', () => {
  const ctx = setup();
  ctx.session.files.set('src/a.py', [{ line: 3 }, { line: 9 }]);
  ctx.debugEditor.syncPath('src/a.py');
  ctx.models['src/a.py'].edit();
  ctx.timers.advance(400);
  assert.deepEqual(ctx.session.sets, []);
});

test('two breakpoints that now share a line become one', () => {
  const ctx = setup();
  ctx.session.files.set('src/a.py', [{ line: 3, condition: 'a' }, { line: 4, condition: 'b' }, { line: 9 }]);
  ctx.debugEditor.syncPath('src/a.py');
  ctx.models['src/a.py'].moveBreakpoints([3, 3, 8]);
  ctx.models['src/a.py'].edit();
  ctx.timers.advance(400);
  assert.deepEqual(ctx.session.sets, [{ path: 'src/a.py', list: [{ line: 3, condition: 'a' }, { line: 8 }] }]);
});

test('a model is subscribed once and dropped when it is disposed', () => {
  const ctx = setup();
  ctx.session.files.set('src/a.py', [{ line: 3 }]);
  const model = ctx.models['src/a.py'];
  ctx.debugEditor.syncPath('src/a.py');
  ctx.debugEditor.syncPath('src/a.py');
  assert.equal(model.contentListeners.length, 1);
  assert.equal(model.disposeListeners.length, 1);

  model.edit();
  model.dispose();
  assert.equal(model.contentListeners.length, 0);
  assert.equal(model.disposeListeners.length, 0);
  assert.equal(ctx.timers.count(), 0, 'a pending drift check goes with the model');
});

test('a breakpoints change re-syncs open files, including one that lost its last breakpoint', () => {
  const ctx = setup();
  ctx.session.files.set('src/a.py', [{ line: 3 }]);
  ctx.session.files.set('src/b.py', [{ line: 6 }]);
  ctx.session.emit('breakpoints');
  assert.equal(lastBreakpoints(ctx, 'src/a.py').decorations.length, 1);
  assert.equal(lastBreakpoints(ctx, 'src/b.py').decorations.length, 1);
  assert.equal(ctx.host.calls.breakpoints.some((call) => call.path === 'README.md'), false);

  ctx.session.files.delete('src/b.py');
  ctx.session.emit('breakpoints');
  assert.deepEqual(lastBreakpoints(ctx, 'src/b.py').decorations, []);
  assert.equal(lastBreakpoints(ctx, 'src/a.py').decorations.length, 1);
});

test('syncOpenFiles syncs every open file', () => {
  const ctx = setup();
  ctx.session.files.set('src/a.py', [{ line: 1 }]);
  ctx.debugEditor.syncOpenFiles();
  assert.deepEqual(
    [...new Set(ctx.host.calls.breakpoints.map((call) => call.path))].sort(),
    ['README.md', 'src/a.py', 'src/b.py'],
  );
});

test('a state change redraws the glyphs because hollow depends on the state', () => {
  const ctx = setup();
  ctx.session.files.set('src/a.py', [{ line: 3, verified: false }]);
  ctx.debugEditor.syncPath('src/a.py');
  assert.equal(lastBreakpoints(ctx, 'src/a.py').decorations[0].options.glyphMarginClassName, 'ide-breakpoint-glyph');
  ctx.session.state = 'running';
  ctx.session.emit('state');
  assert.match(lastBreakpoints(ctx, 'src/a.py').decorations[0].options.glyphMarginClassName, /--unverified/);
});

test('turning debugging off clears the glyphs and the tint', () => {
  const ctx = setup();
  ctx.session.files.set('src/a.py', [{ line: 3 }]);
  ctx.session.state = 'paused';
  ctx.session.paused = { path: 'src/a.py', line: 3, name: 'f', top: true };
  ctx.session.emit('state');
  assert.equal(lastDebugLine(ctx, 'src/a.py').decorations.length, 1);
  ctx.setEnabled(false);
  ctx.session.emit('state');
  assert.deepEqual(lastDebugLine(ctx, 'src/a.py').decorations, []);
  ctx.debugEditor.syncPath('src/a.py');
  assert.deepEqual(lastBreakpoints(ctx, 'src/a.py').decorations, []);
});

test('dispose clears what it set and drops every subscription', () => {
  const ctx = setup();
  ctx.session.files.set('src/a.py', [{ line: 3 }]);
  ctx.session.state = 'paused';
  ctx.session.paused = { path: 'src/a.py', line: 3, name: 'f', top: true };
  ctx.session.emit('state');
  ctx.debugEditor.syncPath('src/a.py');
  const model = ctx.models['src/a.py'];
  model.edit();
  assert.equal(model.contentListeners.length, 1);
  assert.equal(ctx.session.listenerCount(), 1);

  ctx.debugEditor.dispose();
  assert.deepEqual(lastBreakpoints(ctx, 'src/a.py').decorations, []);
  assert.deepEqual(lastDebugLine(ctx, 'src/a.py').decorations, []);
  assert.equal(model.contentListeners.length, 0);
  assert.equal(model.disposeListeners.length, 0);
  assert.equal(ctx.session.listenerCount(), 0);
  assert.equal(ctx.timers.count(), 0);

  const before = ctx.host.calls.breakpoints.length;
  ctx.session.emit('breakpoints');
  assert.equal(ctx.host.calls.breakpoints.length, before);
  assert.equal(ctx.debugEditor.toggleAtLine('src/a.py', 3), false);
});

test('with no Monaco nothing is set and nothing throws', () => {
  const ctx = setup({ monaco: null });
  ctx.session.files.set('src/a.py', [{ line: 3 }]);
  ctx.session.state = 'paused';
  ctx.session.paused = { path: 'src/a.py', line: 3, name: 'f', top: true };
  assert.equal(ctx.debugEditor.syncPath('src/a.py'), 0);
  ctx.debugEditor.syncOpenFiles();
  ctx.session.emit('breakpoints');
  ctx.session.emit('state');
  ctx.session.emit('paused');
  assert.deepEqual(ctx.host.calls.breakpoints, []);
  assert.deepEqual(ctx.host.calls.debugLine, []);
  ctx.debugEditor.dispose();
});
