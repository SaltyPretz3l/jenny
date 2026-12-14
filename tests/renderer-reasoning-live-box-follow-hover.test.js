'use strict';

// new-test-file: the sibling test file is at 569 lines (soft cap 600); the Row 206 hover pause and
// requestChase cases need their own now-window harness, so they get a file of their own.

// Row 206 C6/C7: hovering the open thinking window pauses its damped follow, leaving resumes it, and
// the steady line asks the follow to chase through the module-level requestChase.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const liveBox = require('../renderer/chat/renderer-reasoning-live-box-follow');

const { createReasoningLiveBoxFollow, capturePatchState, isAnyReaderAway, isAnyBodyPaused, isBodyPaused, requestChase } = liveBox;

const NOW_WINDOW_HTML = '<div class="turn-row-list" data-turn-live="true"><div class="chat-row" data-row-id="turn-1:now_line" data-row-kind="now_line">'
  + '<div class="turn-activity-row now-line" data-steady-line="true"></div><div class="now-window">text</div></div></div>';
const PANEL_HTML = '<div class="reasoning-row-stack"><div class="reasoning-row-block" data-reasoning-status="streaming">'
  + '<div class="reasoning-row-panel expanded" data-thinking-id="t1" data-phase-key="p1">'
  + '<div class="reasoning-row-panel-body"><p>thinking</p></div></div></div></div>';

function stubBody(win, body, metrics) {
  let top = 0;
  const max = () => Math.max(0, metrics.scrollHeight - metrics.clientHeight);
  Object.defineProperty(body, 'scrollHeight', { configurable: true, get: () => metrics.scrollHeight });
  Object.defineProperty(body, 'clientHeight', { configurable: true, get: () => metrics.clientHeight });
  Object.defineProperty(body, 'scrollTop', {
    configurable: true,
    get: () => Math.min(top, max()),
    set: (value) => {
      const previous = Math.min(top, max());
      top = Math.min(Math.max(0, Number(value) || 0), max());
      if (top !== previous) body.dispatchEvent(new win.Event('scroll'));
    },
  });
  return metrics;
}

function setup(html, { reduced = false } = {}) {
  const dom = new JSDOM('<!doctype html><body><div class="chat-timeline" data-transcript-view="thinking"><article id="a">'
    + `${html}</article></div></body>`);
  const win = dom.window;
  const document = win.document;
  const clock = { t: 1000 };
  let frames = [];
  const follow = createReasoningLiveBoxFollow({
    isEnabled: () => true,
    reducedMotionQuery: { matches: reduced },
    requestFrame: (cb) => { frames.push(cb); return frames.length; },
    cancelFrame: (handle) => { frames[handle - 1] = null; },
    now: () => clock.t,
    setTimer: () => ({}),
    clearTimer: () => {},
  });
  const body = document.querySelector('.now-window, .reasoning-row-panel-body');
  const metrics = stubBody(win, body, { scrollHeight: 900, clientHeight: 100 });
  const timeline = document.querySelector('.chat-timeline');
  const h = {
    dom, win, document, clock, follow, body, metrics, timeline,
    pendingFrames: () => frames.filter(Boolean).length,
    runFrames(limit = 2000) {
      let ts = 5000;
      let count = 0;
      while (h.pendingFrames() > 0 && count < limit) {
        const queue = frames;
        frames = [];
        queue.forEach((cb) => { if (cb) cb(ts); });
        ts += 16;
        count += 1;
      }
      return count;
    },
    fire(type) { body.dispatchEvent(new win.Event(type)); },
  };
  return h;
}

function withCleanup(t, h) {
  t.after(() => { h.follow.dispose(); h.dom.window.close(); });
  return h;
}

test('hover pause: entering a following thinking window stops the chase and leaving resumes it', (t) => {
  const h = withCleanup(t, setup(NOW_WINDOW_HTML));
  h.follow.sync(h.timeline);
  assert.equal(h.body.scrollTop, 800);
  h.fire('pointerenter');
  h.metrics.scrollHeight = 1100;
  h.follow.sync(h.timeline);
  h.runFrames();
  assert.equal(h.body.scrollTop, 800, 'hovering holds the window where it is');
  assert.equal(h.pendingFrames(), 0, 'no frame loop spins while hovering');
  h.fire('pointerleave');
  h.runFrames();
  assert.equal(h.body.scrollTop, 1000, 'leaving glides to the end');
});

test('hover pause: a hover is not reader intent, so the window still follows after leaving', (t) => {
  const h = withCleanup(t, setup(NOW_WINDOW_HTML));
  h.follow.sync(h.timeline);
  h.fire('pointerenter');
  h.fire('pointerleave');
  assert.equal(isAnyReaderAway(), false);
  assert.equal(capturePatchState(h.body).following, true);
  h.metrics.scrollHeight = 1000;
  h.follow.sync(h.timeline);
  h.runFrames();
  assert.equal(h.body.scrollTop, 900, 'still follows the next growth');
});

test('hover pause: a reader scroll-away during a hover still releases follow', (t) => {
  const h = withCleanup(t, setup(NOW_WINDOW_HTML));
  h.follow.sync(h.timeline);
  h.fire('pointerenter');
  h.clock.t += 1000;
  h.fire('wheel');
  h.body.scrollTop = 300;
  assert.equal(capturePatchState(h.body).following, false);
  assert.equal(isAnyReaderAway(), true);
  h.fire('pointerleave');
  h.runFrames();
  assert.equal(h.body.scrollTop, 300, 'leaving does not drag a released reader back');
});

test('hover pause: reduced motion jumps to the end on leave', (t) => {
  const h = withCleanup(t, setup(NOW_WINDOW_HTML, { reduced: true }));
  h.follow.sync(h.timeline);
  h.fire('pointerenter');
  h.metrics.scrollHeight = 1500;
  h.follow.sync(h.timeline);
  h.runFrames();
  assert.equal(h.body.scrollTop, 800);
  h.fire('pointerleave');
  h.runFrames();
  assert.equal(h.body.scrollTop, 1400);
});

test('hover pause: a streaming reasoning live box ignores pointerenter and keeps chasing while the pointer is over it', (t) => {
  const h = withCleanup(t, setup(PANEL_HTML));
  h.follow.sync(h.timeline);
  h.runFrames();
  h.fire('pointerenter');
  h.metrics.scrollHeight = 1100;
  h.follow.sync(h.timeline);
  h.runFrames();
  assert.equal(h.body.scrollTop, 1000, 'a reasoning-row live box is not paused by hover');
});

test('requestChase: a held following window chases its growth', (t) => {
  const h = withCleanup(t, setup(NOW_WINDOW_HTML));
  h.follow.sync(h.timeline);
  h.runFrames();
  h.metrics.scrollHeight = 1000;
  requestChase(h.body);
  assert.equal(h.pendingFrames(), 1);
  h.runFrames();
  assert.equal(h.body.scrollTop, 900);
});

test('requestChase: does nothing for a released window, a hovered window or an unknown element', (t) => {
  const h = withCleanup(t, setup(NOW_WINDOW_HTML));
  h.follow.sync(h.timeline);
  h.runFrames();
  h.fire('pointerenter');
  h.metrics.scrollHeight = 1000;
  requestChase(h.body);
  h.runFrames();
  assert.equal(h.body.scrollTop, 800, 'hovered');
  h.fire('pointerleave');
  h.runFrames();
  h.clock.t += 1000;
  h.fire('wheel');
  h.body.scrollTop = 300;
  assert.equal(capturePatchState(h.body).following, false);
  h.metrics.scrollHeight = 1200;
  requestChase(h.body);
  assert.equal(h.pendingFrames(), 0, 'released');
  h.runFrames();
  assert.equal(h.body.scrollTop, 300);
  assert.doesNotThrow(() => requestChase(h.document.createElement('div')));
  assert.doesNotThrow(() => requestChase(null));
});

test('hover pause: after the window is released, pointer events neither throw nor schedule frames', (t) => {
  const h = withCleanup(t, setup(NOW_WINDOW_HTML));
  h.follow.sync(h.timeline);
  h.runFrames();
  h.document.querySelector('.turn-row-list').setAttribute('data-turn-live', 'false');
  h.follow.sync(h.timeline);
  assert.equal(capturePatchState(h.body), null, 'released');
  assert.doesNotThrow(() => { h.fire('pointerenter'); h.fire('pointerleave'); });
  assert.equal(h.pendingFrames(), 0);
  assert.doesNotThrow(() => requestChase(h.body));
  assert.equal(h.pendingFrames(), 0);
});

test('hover pause: sync does not spin frames while hovered, mouseenter/mouseleave work, and paused helpers reflect hover', (t) => {
  const h = withCleanup(t, setup(NOW_WINDOW_HTML));
  h.follow.sync(h.timeline);
  assert.equal(h.body.scrollTop, 800);
  assert.equal(isBodyPaused(h.body), false);
  assert.equal(isAnyBodyPaused(), false);

  h.fire('mouseenter');
  assert.equal(isBodyPaused(h.body), true);
  assert.equal(isAnyBodyPaused(), true);
  assert.equal(isAnyReaderAway(), false, 'hover is not a reader release');

  h.metrics.scrollHeight = 1200;
  h.follow.sync(h.timeline);
  assert.equal(h.pendingFrames(), 0, 'sync schedules no chase frame while hovered');
  assert.equal(h.body.scrollTop, 800);

  h.fire('mouseleave');
  assert.equal(isBodyPaused(h.body), false);
  assert.equal(isAnyBodyPaused(), false);
  h.runFrames();
  assert.equal(h.body.scrollTop, 1100, 'leaving glides to the end');
});

test('hover pause: attaching or rebuilding under a resting :hover pointer keeps scrollTop instead of snapping to the bottom', (t) => {
  const h = withCleanup(t, setup(NOW_WINDOW_HTML));
  // Simulate a window already hovered before liveBoxFollow first attaches (e.g. just opened and hovered).
  h.body.scrollTop = 450;
  const origMatches = h.body.matches.bind(h.body);
  let hovered = true;
  h.body.matches = (sel) => (sel === ':hover' ? hovered : origMatches(sel));
  h.follow.sync(h.timeline);
  assert.equal(h.body.scrollTop, 450, 'attach under live :hover keeps existing scrollTop');
  assert.equal(h.pendingFrames(), 0);

  // Rebuild replaces the DOM node while still hovered: the paused scrollTop survives without releasing follow.
  const article = h.document.getElementById('a');
  article.innerHTML = NOW_WINDOW_HTML;
  const rebuilt = article.querySelector('.now-window');
  stubBody(h.win, rebuilt, { scrollHeight: 1200, clientHeight: 100 });
  const origRebuiltMatches = rebuilt.matches.bind(rebuilt);
  rebuilt.matches = (sel) => (sel === ':hover' ? hovered : origRebuiltMatches(sel));
  h.follow.sync(h.timeline);
  assert.equal(rebuilt.scrollTop, 450, 'rebuilt hovered window restores its paused position');
  assert.equal(capturePatchState(rebuilt).following, true, 'still following after hovered rebuild');

  hovered = false;
  rebuilt.dispatchEvent(new h.win.Event('pointerleave'));
  h.runFrames();
  assert.equal(rebuilt.scrollTop, 1100, 'leaving the rebuilt window glides to the end');
});
