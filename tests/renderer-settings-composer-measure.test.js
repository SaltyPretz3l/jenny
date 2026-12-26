const test = require('node:test');
const assert = require('node:assert/strict');

const { createComposerMeasure } = require('../renderer/shell/renderer-settings-composer-measure.js');

function createChatInput(scrollHeight, value) {
  return {
    value: typeof value === 'string' ? value : '',
    clientWidth: 400,
    scrollHeight,
    style: {},
  };
}

// The composer is measured only while a chat surface is on screen.
const CHAT_VIEW_STATE = { ui: { activeView: 'chat' } };

const MULTILINE = 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\nline 10';

test('pretext branch keeps the composer scrollable when multi-line content exceeds the cap', (t) => {
  const previous = global.rendererPretextUtils;
  t.after(() => {
    global.rendererPretextUtils = previous;
  });

  let receivedOptions = null;
  // Mimics the pretext library: 'normal' whitespace collapses newlines and
  // under-predicts multi-line content; 'pre-wrap' preserves hard breaks and
  // reports the true (tall) height.
  global.rendererPretextUtils = {
    isEnabled() {
      return true;
    },
    resolveFontString() {
      return 'normal normal 400 15px sans-serif';
    },
    predictTextHeight(_cacheKey, _text, _font, _maxWidth, _lineHeight, options) {
      receivedOptions = options;
      const preWrap = options && options.whiteSpace === 'pre-wrap';
      return { height: preWrap ? 320 : 60 };
    },
  };

  const chatInput = createChatInput(320, MULTILINE);
  const { syncComposerInputHeight } = createComposerMeasure({ state: CHAT_VIEW_STATE, chatInput });

  syncComposerInputHeight();

  assert.deepEqual(receivedOptions, { whiteSpace: 'pre-wrap' });
  assert.equal(chatInput.style.height, '144px', 'height clamped to the 144px cap');
  assert.equal(chatInput.style.overflowY, 'auto', 'tall content stays scrollable');
});

test('pretext branch lets the browser determine overflow for short content', (t) => {
  const previous = global.rendererPretextUtils;
  t.after(() => {
    global.rendererPretextUtils = previous;
  });

  global.rendererPretextUtils = {
    isEnabled() {
      return true;
    },
    resolveFontString() {
      return 'normal normal 400 15px sans-serif';
    },
    predictTextHeight() {
      return { height: 40 };
    },
  };

  const chatInput = createChatInput(40, 'hi');
  const { syncComposerInputHeight } = createComposerMeasure({ state: CHAT_VIEW_STATE, chatInput });

  syncComposerInputHeight();

  assert.equal(chatInput.style.height, '40px');
  assert.equal(chatInput.style.overflowY, 'auto');
});

test('fallback branch leaves scrolling available at every measured height', (t) => {
  const previous = global.rendererPretextUtils;
  t.after(() => {
    global.rendererPretextUtils = previous;
  });

  // Pretext disabled -> fallback scrollHeight path.
  global.rendererPretextUtils = {
    isEnabled() {
      return false;
    },
  };

  const tall = createChatInput(500, MULTILINE);
  createComposerMeasure({ state: CHAT_VIEW_STATE, chatInput: tall }).syncComposerInputHeight();
  assert.equal(tall.style.height, '144px');
  assert.equal(tall.style.overflowY, 'auto', 'fallback keeps tall content scrollable');

  const short = createChatInput(50, 'hi');
  createComposerMeasure({ state: CHAT_VIEW_STATE, chatInput: short }).syncComposerInputHeight();
  assert.equal(short.style.height, '50px');
  assert.equal(short.style.overflowY, 'auto');
});

test('CSS-capped and underestimated drafts remain scrollable below the JS height cap', (t) => {
  const previous = global.rendererPretextUtils;
  t.after(() => { global.rendererPretextUtils = previous; });

  for (const pretextEnabled of [false, true]) {
    global.rendererPretextUtils = {
      isEnabled: () => pretextEnabled,
      resolveFontString: () => 'normal normal 400 15px sans-serif',
      predictTextHeight: () => ({ height: 130 }),
    };
    // The dock's CSS caps the actual box at 120px, below the 144px JS cap.
    // A prediction can also underestimate the real content height.
    const input = createChatInput(pretextEnabled ? 200 : 130, MULTILINE);
    input.clientHeight = 120;
    const measure = createComposerMeasure({ state: CHAT_VIEW_STATE, chatInput: input });
    measure.syncComposerInputHeight();

    assert.equal(input.style.height, '130px');
    assert.ok(input.scrollHeight > input.clientHeight);
    assert.equal(input.style.overflowY, 'auto', `scrolling available with pretext=${pretextEnabled}`);
  }
});

test('a composer with no chat surface on screen is not measured; on Chat it is', () => {
  const state = { ui: { activeView: 'board' } };
  const input = createChatInput(50, 'draft');
  let safeOffsetCalls = 0;
  const { syncComposerInputHeight } = createComposerMeasure({ state, chatInput: input, updateComposerSafeOffset: () => { safeOffsetCalls += 1; } });
  syncComposerInputHeight();
  assert.equal(input.style.height, undefined, 'no height written while hidden');
  assert.equal(safeOffsetCalls, 0);
  state.ui.activeView = 'chat';
  syncComposerInputHeight();
  assert.equal(input.style.height, '50px');
  assert.equal(safeOffsetCalls, 1);
});

test('just after Chat is shown the composer measures once in the next frame; an empty box skips the style read', (t) => {
  const previous = { pretext: global.rendererPretextUtils, raf: global.requestAnimationFrame };
  t.after(() => { global.rendererPretextUtils = previous.pretext; global.requestAnimationFrame = previous.raf; });
  let fontReads = 0;
  global.rendererPretextUtils = { isEnabled: () => true, resolveFontString: () => { fontReads += 1; return '15px sans-serif'; }, predictTextHeight: () => null };
  const frames = [];
  global.requestAnimationFrame = (fn) => { frames.push(fn); return frames.length; };
  const state = { ui: { activeView: 'chat', composerMeasureAfterFrame: true } };
  const chatInput = createChatInput(30, '');
  const offsets = [];
  const measure = createComposerMeasure({ state, chatInput, updateComposerSafeOffset: (o) => offsets.push(o) });
  measure.syncComposerInputHeight();
  measure.syncComposerInputHeight();
  assert.equal(chatInput.style.height, undefined, 'nothing measured inside the click');
  assert.equal(frames.length, 1, 'one frame queued for both calls');
  frames[0]();
  assert.equal(state.ui.composerMeasureAfterFrame, false);
  assert.equal(chatInput.style.height, '30px');
  assert.equal(fontReads, 0, 'an empty box has nothing to predict');
  assert.deepEqual(offsets, [{ force: true, syncViewport: true }]);
});

test('a render with the same draft and width skips the forced measure; a changed draft or width measures (row 239 live gate)', (t) => {
  const previous = global.ResizeObserver;
  let notify = null;
  global.ResizeObserver = class { constructor(cb) { notify = cb; } observe() {} };
  t.after(() => { global.ResizeObserver = previous; });
  let reads = 0;
  const chatInput = { value: '', clientWidth: 400, style: {}, get scrollHeight() { reads += 1; return 40; } };
  const { syncComposerInputHeight } = createComposerMeasure({ state: CHAT_VIEW_STATE, chatInput });
  syncComposerInputHeight({ ifChanged: true });
  notify([{ target: chatInput, contentRect: { width: 400 } }]);
  syncComposerInputHeight({ ifChanged: true });
  const settled = reads;
  syncComposerInputHeight({ ifChanged: true });
  syncComposerInputHeight({ ifChanged: true });
  assert.equal(reads, settled, 'an unchanged composer is not measured again on each render');
  syncComposerInputHeight();
  assert.equal(reads, settled + 1, 'a plain call (typing, a text-size change) always measures');
  chatInput.value = 'hello';
  syncComposerInputHeight({ ifChanged: true });
  assert.equal(reads, settled + 2, 'a changed draft measures');
  notify([{ target: chatInput, contentRect: { width: 300 } }]);
  syncComposerInputHeight({ ifChanged: true });
  assert.equal(reads, settled + 3, 'a changed width measures');
});

test('a new width measures once by itself after a drag ends; dispose cancels it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const previous = global.ResizeObserver;
  let notify = null;
  global.ResizeObserver = class { constructor(cb) { notify = cb; } observe() {} disconnect() {} };
  t.after(() => { global.ResizeObserver = previous; });
  const input = createChatInput(144, '');
  const measure = createComposerMeasure({ state: CHAT_VIEW_STATE, chatInput: input });
  notify([{ contentRect: { width: 20 } }]);
  measure.syncComposerInputHeight();
  assert.equal(input.style.height, '144px', 'taken while the box was narrow');
  input.scrollHeight = 58;
  notify([{ contentRect: { width: 300 } }]);
  notify([{ contentRect: { width: 400 } }]);
  assert.equal(input.style.height, '144px', 'not during the drag');
  t.mock.timers.tick(120);
  assert.equal(input.style.height, '58px');
  input.scrollHeight = 90;
  notify([{ contentRect: { width: 200 } }]);
  measure.dispose();
  t.mock.timers.tick(120);
  assert.equal(input.style.height, '58px');
});

test('a scrollbar that a measure shows or hides does not set off another measure', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const previous = global.ResizeObserver;
  let notify = null;
  global.ResizeObserver = class { constructor(cb) { notify = cb; } observe() {} disconnect() {} };
  t.after(() => { global.ResizeObserver = previous; });
  const input = createChatInput(60, '');
  createComposerMeasure({ state: CHAT_VIEW_STATE, chatInput: input }).syncComposerInputHeight();
  const entry = (width, box) => [{ contentRect: { width }, borderBoxSize: [{ inlineSize: box }] }];
  notify(entry(400, 420));
  input.scrollHeight = 90;
  notify(entry(390, 420));
  t.mock.timers.tick(500);
  assert.equal(input.style.height, '60px', 'only the scrollbar came: the box is as wide as before');
  notify(entry(290, 320));
  t.mock.timers.tick(120);
  assert.equal(input.style.height, '90px', 'a narrower box measures');
});

// A text size change that leaves the box's width alone still measures again; dispose stops the observer.
test('the measured height is kept per width, draft and text size; dispose disconnects the width observer', (t) => {
  const previousObserver = global.ResizeObserver;
  const previousPretext = global.rendererPretextUtils;
  const observers = [];
  global.ResizeObserver = class {
    constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this); }
    observe() { this.callback([{ contentRect: { width: 400 } }]); }
    disconnect() { this.disconnected = true; }
  };
  global.rendererPretextUtils = { isEnabled: () => false };
  t.after(() => { global.ResizeObserver = previousObserver; global.rendererPretextUtils = previousPretext; });
  const state = { ui: { activeView: 'chat', appearance: { fontScaleId: 'default', typographyId: 'system' } } };
  const input = createChatInput(60, MULTILINE);
  const measure = createComposerMeasure({ state, chatInput: input });
  measure.syncComposerInputHeight({ ifChanged: true });
  assert.equal(input.style.height, '60px');
  input.scrollHeight = 90;
  measure.syncComposerInputHeight({ ifChanged: true });
  assert.equal(input.style.height, '60px', 'same width, draft and text size: kept');
  state.ui.appearance = { fontScaleId: 'large', typographyId: 'system' };
  measure.syncComposerInputHeight({ ifChanged: true });
  assert.equal(input.style.height, '90px', 'a larger text size measures again');
  measure.dispose();
  assert.equal(observers[0].disconnected, true);
});
