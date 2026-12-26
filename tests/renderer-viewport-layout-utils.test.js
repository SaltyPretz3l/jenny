const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const {
  createViewportLayoutUtils,
} = require('../renderer/shell/renderer-viewport-layout-utils');

function setRect(element, rect) {
  element.getBoundingClientRect = () => ({ ...rect });
}

test('viewport layout utils measure safe offset and gutter widths', () => {
  const dom = new JSDOM(`
    <main id="chatView">
      <div id="effects"><div id="left"></div><div id="right"></div></div>
      <section id="stage"><div id="column"></div></section>
      <form id="composer"></form>
    </main>
  `);
  const documentRef = dom.window.document;
  const chatView = documentRef.getElementById('chatView');
  const chatSurfaceEffects = documentRef.getElementById('effects');
  const chatSurfaceEffectLeft = documentRef.getElementById('left');
  const chatSurfaceEffectRight = documentRef.getElementById('right');
  const chatThreadStage = documentRef.getElementById('stage');
  const chatThreadColumn = documentRef.getElementById('column');
  const composerWrap = documentRef.getElementById('composer');
  setRect(chatView, { height: 600 });
  setRect(chatThreadStage, { top: 0, bottom: 400, height: 400 });
  setRect(composerWrap, { top: 420, height: 80 });
  setRect(chatSurfaceEffects, { left: 0, right: 800 });
  setRect(chatThreadColumn, { left: 160, right: 640 });
  const state = { currentSessionId: 's1', ui: { activeView: 'chat', chatMode: 'thread' } };
  const syncCalls = [];

  const layout = createViewportLayoutUtils({
    state,
    dom: {
      chatView,
      chatSurfaceEffects,
      chatSurfaceEffectLeft,
      chatSurfaceEffectRight,
      chatThreadStage,
      chatThreadColumn,
      composerWrap,
    },
    callbacks: {
      getCurrentSessionMessages() { return [{ id: 'm1' }]; },
      scheduleMessageViewportSync(messages, options) {
        syncCalls.push({ messages, options });
      },
    },
  });

  layout.initializeComposerLayoutObserver();
  assert.equal(layout.getComposerSafeOffset(), 48);
  assert.equal(chatView.style.getPropertyValue('--composer-safe-offset'), '48px');
  assert.equal(chatSurfaceEffects.style.getPropertyValue('--chat-surface-effect-left-width'), '160px');
  assert.equal(chatSurfaceEffects.style.getPropertyValue('--chat-surface-effect-right-width'), '160px');

  layout.updateComposerSafeOffset({ force: true, syncViewport: true });
  assert.equal(syncCalls.length, 1);
  assert.deepEqual(syncCalls[0].options, {
    preserveFollowLatest: true,
    preserveSurfaceEffectWidths: false,
  });
  // Opening a queue editor shrinks the timeline without changing its gap to the composer.
  setRect(chatThreadStage, { top: 0, bottom: 320, height: 320 });
  setRect(composerWrap, { top: 340, height: 160 });
  layout.updateComposerSafeOffset({ syncViewport: true });
  assert.equal(syncCalls.length, 2, 'timeline height changes must synchronize even with an unchanged safe offset');
  assert.equal(syncCalls[1].options.preserveFollowLatest, true);
  layout.updateComposerSafeOffset({ syncViewport: true });
  assert.equal(syncCalls.length, 2, 'unchanged layout does not reschedule scrolling');
});

function withFakeResizeObserverAndRaf(run) {
  let roCallback = null;
  const rafQueue = [];
  const originalRO = global.ResizeObserver;
  const originalRaf = global.requestAnimationFrame;
  const originalCancel = global.cancelAnimationFrame;
  global.ResizeObserver = class {
    constructor(cb) { roCallback = cb; }
    observe() {}
    disconnect() {}
  };
  global.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
  global.cancelAnimationFrame = (handle) => { if (handle) { rafQueue[handle - 1] = null; } };
  try {
    return run({
      fireResize(entries) { if (roCallback) { roCallback(entries); } },
      pendingFrames() { return rafQueue.filter(Boolean).length; },
      flushFrames() {
        for (let i = 0; i < rafQueue.length; i += 1) {
          const cb = rafQueue[i];
          rafQueue[i] = null;
          if (cb) { cb(); }
        }
      },
    });
  } finally {
    global.ResizeObserver = originalRO;
    global.requestAnimationFrame = originalRaf;
    global.cancelAnimationFrame = originalCancel;
  }
}

test('composer ResizeObserver coalesces a burst of callbacks into one frame', () => {
  withFakeResizeObserverAndRaf((raf) => {
    const layout = createViewportLayoutUtils({ state: { ui: {} }, dom: { composerWrap: {} } });
    layout.initializeComposerLayoutObserver();

    // A burst of observer callbacks within one frame must schedule exactly one rAF.
    raf.fireResize();
    raf.fireResize();
    raf.fireResize();
    assert.equal(raf.pendingFrames(), 1, 'three RO callbacks coalesce into a single pending frame');
    assert.ok(layout.composerLayoutRuntime.pendingResizeFrame, 'a frame handle is tracked for cancellation');

    raf.flushFrames();
    assert.equal(layout.composerLayoutRuntime.pendingResizeFrame, 0, 'the handle clears after the frame runs');

    // After the frame drains, a fresh burst schedules a new single frame.
    raf.fireResize();
    assert.equal(raf.pendingFrames(), 1, 'the next burst re-arms one frame');
  });
});

test('disposing the composer layout observer cancels a pending resize frame', () => {
  withFakeResizeObserverAndRaf((raf) => {
    const layout = createViewportLayoutUtils({ state: { ui: {} }, dom: { composerWrap: {} } });
    layout.initializeComposerLayoutObserver();

    raf.fireResize();
    assert.equal(raf.pendingFrames(), 1);

    layout.disposeComposerLayoutObserver();
    assert.equal(layout.composerLayoutRuntime.pendingResizeFrame, 0, 'dispose clears the tracked handle');
    assert.equal(raf.pendingFrames(), 0, 'dispose cancels the queued frame so it never fires post-dispose');
  });
});

test('with no chat surface on screen the safe offset measures nothing and writes nothing', () => {
  const dom = new JSDOM('<main class="chat-view"><div class="composer-wrap"></div></main>');
  const host = dom.window.document.querySelector('main');
  let reads = 0;
  host.getBoundingClientRect = () => { reads += 1; return { top: 0, bottom: 900, height: 900 }; };
  const state = { ui: { activeView: 'home' } };
  const layout = createViewportLayoutUtils({ state, dom: { chatView: host, composerWrap: host.querySelector('.composer-wrap'), chatThreadStage: host } });
  layout.updateComposerSafeOffset({ force: true });
  assert.equal(reads, 0, 'a hidden chat is not measured');
  assert.equal(host.style.getPropertyValue('--composer-safe-offset'), '');
  state.ui.activeView = 'chat';
  layout.updateComposerSafeOffset({ force: true });
  assert.ok(reads > 0, 'showing Chat measures again');
  dom.window.close();
});

test('entering Chat reads nothing while the view is still hidden or the composer measures next frame', () => {
  const dom = new JSDOM('<main class="chat-view hidden"><div class="composer-wrap"></div></main>');
  const host = dom.window.document.querySelector('main');
  let reads = 0;
  host.getBoundingClientRect = () => { reads += 1; return { top: 0, bottom: 900, height: 900 }; };
  const state = { ui: { activeView: 'chat' } };
  const layout = createViewportLayoutUtils({ state, dom: { chatView: host, composerWrap: host.querySelector('.composer-wrap'), chatThreadStage: host } });
  layout.updateComposerSafeOffset({ force: true });
  assert.equal(reads, 0, 'not unhidden yet: every rect would be zero');
  host.classList.remove('hidden');
  state.ui.composerMeasureAfterFrame = true;
  layout.updateComposerSafeOffset({ force: true });
  assert.equal(reads, 0, 'the next-frame pass measures instead');
  state.ui.composerMeasureAfterFrame = false;
  layout.updateComposerSafeOffset({ force: true });
  assert.ok(reads > 0, 'then it measures');
  dom.window.close();
});

// Row 206 C11: the permission dock is a row between the thread and the message box. Open, it is the
// thread's lower neighbour, so the thread's end padding does not grow by the dock's height.
test('an open permission dock is measured as the thread\'s lower neighbour; a hidden one is not', () => {
  const dom = new JSDOM('<main id="chatView"><section id="stage"></section><div id="dock" data-approval-dock></div><form id="composer"></form></main>');
  const byId = (id) => dom.window.document.getElementById(id);
  const [chatView, chatThreadStage, dock, composerWrap] = ['chatView', 'stage', 'dock', 'composer'].map(byId);
  setRect(chatView, { height: 600 });
  setRect(chatThreadStage, { top: 0, bottom: 300, height: 300 });
  setRect(dock, { top: 320, height: 100 });
  setRect(composerWrap, { top: 440, height: 80 });
  const layout = createViewportLayoutUtils({
    state: { currentSessionId: 's1', ui: { activeView: 'chat', chatMode: 'thread' } },
    dom: { chatView, chatThreadStage, composerWrap },
    callbacks: { getCurrentSessionMessages: () => [], scheduleMessageViewportSync() {} },
  });
  assert.equal(layout.measureComposerSafeOffset(), 48, 'the gap to the dock, plus the minimum');
  dock.hidden = true;
  assert.equal(layout.measureComposerSafeOffset(), 168, 'closed, the message box is the neighbour again');
});

// Owner, 2026-12-21: the script box on the permission card was sized from the thread's height, which the
// card itself shrinks, so it opened tall and stepped down over several frames.
test('opening the permission dock changes the thread height but not the room the card is sized from', () => {
  const dom = new JSDOM('<main id="chatView"><section id="stage"></section><div id="dock" data-approval-dock hidden></div><form id="composer"></form></main>');
  const byId = (id) => dom.window.document.getElementById(id);
  const [chatView, chatThreadStage, dock, composerWrap] = ['chatView', 'stage', 'dock', 'composer'].map(byId);
  setRect(chatView, { height: 1450 });
  setRect(chatThreadStage, { top: 50, bottom: 1290, height: 1240 });
  setRect(composerWrap, { top: 1300, height: 100 });
  const layout = createViewportLayoutUtils({
    state: { currentSessionId: 's1', ui: { activeView: 'chat', chatMode: 'thread' } },
    dom: { chatView, chatThreadStage, composerWrap },
    callbacks: { scheduleMessageViewportSync() {} },
  });
  const read = (name) => chatView.style.getPropertyValue(name);
  layout.updateComposerSafeOffset({ force: true });
  assert.deepEqual([read('--chat-thread-viewport-h'), read('--chat-dock-room-h')], ['1240px', '1250px']);
  dock.hidden = false;
  setRect(dock, { top: 910, height: 390 });
  setRect(chatThreadStage, { top: 50, bottom: 900, height: 850 });
  layout.updateComposerSafeOffset({ force: true });
  assert.deepEqual([read('--chat-thread-viewport-h'), read('--chat-dock-room-h')], ['850px', '1250px']);
});

// Owner, 2026-12-06: a side panel narrows the chat column and the transcript
// rewraps while the gaps the measurement watches stay the same. The width
// change alone forces the viewport sync that keeps a follower at the bottom.
test('a chat column width change forces a viewport sync; the first width and a hidden column do not', () => {
  const dom = new JSDOM('<main id="chatView"><section id="stage"><div id="column"></div></section><form id="composer"></form></main>');
  const documentRef = dom.window.document;
  const [chatView, chatThreadStage, chatThreadColumn, composerWrap] = ['chatView', 'stage', 'column', 'composer']
    .map((id) => documentRef.getElementById(id));
  setRect(chatView, { height: 600 });
  setRect(chatThreadStage, { top: 0, bottom: 400, height: 400 });
  setRect(composerWrap, { top: 420, height: 80 });
  const syncCalls = [];
  const layout = createViewportLayoutUtils({
    state: { currentSessionId: 's1', ui: { activeView: 'chat', chatMode: 'thread' } },
    dom: { chatView, chatThreadStage, chatThreadColumn, composerWrap },
    callbacks: { scheduleMessageViewportSync: (messages, options) => syncCalls.push(options) },
  });
  withFakeResizeObserverAndRaf(({ fireResize, flushFrames }) => {
    layout.initializeComposerLayoutObserver();
    const resizeColumn = (width) => {
      fireResize([{ target: chatThreadColumn, contentRect: { width } }]);
      flushFrames();
    };
    resizeColumn(700);
    resizeColumn(700);
    resizeColumn(0);
    assert.equal(syncCalls.length, 0, 'the first width, an unchanged width and a hidden column sync nothing');
    resizeColumn(540);
    assert.equal(syncCalls.length, 1, 'a narrower column syncs');
    assert.equal(syncCalls[0].preserveFollowLatest, true);
    resizeColumn(540);
    assert.equal(syncCalls.length, 1, 'the force is spent by one measurement');
  });
});

// Row 236: the three custom properties inherit into the whole chat subtree, so writing a new value
// restyles every descendant. A one-pixel move (hero layout to thread layout) is noise: it waits until
// the frame that paints a chat switch is done; a real move is written at once.
test('a one-pixel safe-offset change is written after the next paint; a larger one at once', () => {
  const dom = new JSDOM('<main id="chatView"><section id="stage"></section><form id="composer"></form></main>');
  const documentRef = dom.window.document;
  const [chatView, chatThreadStage, composerWrap] = ['chatView', 'stage', 'composer'].map((id) => documentRef.getElementById(id));
  setRect(chatView, { height: 600 });
  setRect(chatThreadStage, { top: 0, bottom: 400, height: 400 });
  const moveComposer = (top) => setRect(composerWrap, { top, height: 80 });
  const layout = createViewportLayoutUtils({
    state: { currentSessionId: 's1', ui: { activeView: 'chat', chatMode: 'thread' } },
    dom: { chatView, chatThreadStage, composerWrap },
    callbacks: { scheduleMessageViewportSync() {} },
  });
  const offsetProperty = () => chatView.style.getPropertyValue('--composer-safe-offset');
  const originalTimeout = global.setTimeout;
  const originalClear = global.clearTimeout;
  const timers = new Map();
  let nextTimer = 1;
  global.setTimeout = (callback) => { timers.set(nextTimer, callback); return nextTimer++; };
  global.clearTimeout = (handle) => { timers.delete(handle); };
  const runTimers = () => { for (const [handle, callback] of [...timers]) { timers.delete(handle); callback(); } };
  try {
    withFakeResizeObserverAndRaf((raf) => {
      moveComposer(420);
      layout.updateComposerSafeOffset({ force: true });
      assert.equal(offsetProperty(), '48px', 'the first measurement is written at once');

      moveComposer(421);
      layout.updateComposerSafeOffset({ force: true });
      assert.equal(layout.getComposerSafeOffset(), 49, 'the measured value is current');
      assert.equal(offsetProperty(), '48px', 'the write waits for the paint');
      raf.flushFrames();
      assert.equal(offsetProperty(), '48px', 'the paint frame is not the time to restyle');
      runTimers();
      assert.equal(offsetProperty(), '49px', 'it lands right after the paint');
      assert.equal(chatView.style.getPropertyValue('--empty-hero-stage-bottom'), '49px');

      moveComposer(441);
      layout.updateComposerSafeOffset({ force: true });
      assert.equal(offsetProperty(), '69px', 'a visible move is written at once');
      moveComposer(442);
      layout.updateComposerSafeOffset({ force: true });
      moveComposer(443);
      layout.updateComposerSafeOffset({ force: true });
      raf.flushFrames();
      runTimers();
      assert.equal(offsetProperty(), '71px', 'a burst of small moves ends on the latest value');

      moveComposer(444);
      layout.updateComposerSafeOffset({ force: true });
      layout.disposeComposerLayoutObserver();
      raf.flushFrames();
      runTimers();
      assert.equal(offsetProperty(), '71px', 'dispose drops the pending write');
    });
  } finally {
    layout.disposeComposerLayoutObserver();
    global.setTimeout = originalTimeout;
    global.clearTimeout = originalClear;
  }
});
