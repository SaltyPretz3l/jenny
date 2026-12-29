const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

// Scroll-program W0 red suite: this module is Wave 1a's deliverable — the single
// reveal path that replaces the three duplicate implementations and every raw
// scrollIntoView fallback (citation-jump, search-overlay, active-turn,
// unread-orientation). Red today because the module does not exist yet.
const {
  createViewportRevealUtils,
} = require('../renderer/shell/renderer-viewport-reveal-utils.js');

function buildHarness(options = {}) {
  const dom = new JSDOM(
    '<!doctype html><html><body>'
      + '<div id="chatTimeline">'
      + '<details id="wrap"><summary>tools</summary>'
      + '<article class="chat-entry" data-message-id="m1" tabindex="-1">'
      + '<div class="chat-row" data-row-id="row-1" tabindex="-1">row target</div>'
      + '</article>'
      + '</details>'
      + '<article class="chat-entry" data-message-id="m2" data-virtualized="true" tabindex="-1"></article>'
      + '</div>'
      + '</body></html>'
  );
  const scrollCalls = [];
  dom.window.HTMLElement.prototype.scrollIntoView = function scrollIntoView(scrollOptions) {
    scrollCalls.push({
      target: this.getAttribute('data-row-id') || this.getAttribute('data-message-id') || this.id || '',
      options: scrollOptions,
    });
  };
  let reducedMotion = options.reducedMotion === true;
  const state = { ui: { followLatest: true } };
  const followCalls = [];
  const navCalls = [];
  const coordinator = {
    noteExplicitNavigation(navOptions) { navCalls.push(navOptions); },
  };
  const reveal = createViewportRevealUtils({
    state,
    setFollowLatest(value) {
      followCalls.push(Boolean(value));
      state.ui.followLatest = Boolean(value);
    },
    getScrollCoordinator() { return coordinator; },
    reducedMotionQuery: { get matches() { return reducedMotion; } },
  });
  return {
    dom,
    reveal,
    state,
    followCalls,
    navCalls,
    scrollCalls,
    setReducedMotion(value) { reducedMotion = Boolean(value); },
  };
}

test('revealElement scrolls smooth to center by default and releases follow', () => {
  const harness = buildHarness();
  const row = harness.dom.window.document.querySelector('[data-row-id="row-1"]');

  const revealed = harness.reveal.revealElement(row, { reason: 'citation_jump' });

  assert.equal(revealed, true);
  assert.equal(harness.scrollCalls.length, 1);
  assert.equal(harness.scrollCalls[0].target, 'row-1');
  assert.equal(harness.scrollCalls[0].options.behavior, 'smooth');
  assert.equal(harness.scrollCalls[0].options.block, 'center');
  assert.equal(harness.state.ui.followLatest, false, 'followLatest defaults to false: navigation releases follow');
  assert.deepEqual(harness.followCalls, [false]);
  assert.deepEqual(harness.navCalls, [{ followLatest: false, reason: 'citation_jump', smooth: true }],
    'a smooth reveal tells the coordinator it is still animating (2026-09-27 gate F5)');
});

test('revealElement is instant under reduced motion', () => {
  const harness = buildHarness({ reducedMotion: true });
  const row = harness.dom.window.document.querySelector('[data-row-id="row-1"]');

  harness.reveal.revealElement(row, { reason: 'search_nav' });

  assert.equal(harness.scrollCalls.length, 1);
  assert.equal(harness.scrollCalls[0].options.behavior, 'auto');
  assert.equal(harness.navCalls[0].smooth, false, 'an instant reveal has already landed');
});

test('revealElement opens closed details ancestors before scrolling', () => {
  const harness = buildHarness();
  const wrap = harness.dom.window.document.getElementById('wrap');
  wrap.open = false;
  const row = harness.dom.window.document.querySelector('[data-row-id="row-1"]');

  harness.reveal.revealElement(row, { reason: 'citation_jump' });

  assert.equal(wrap.open, true, 'a target inside a collapsed details must be revealed');
  assert.equal(harness.scrollCalls.length, 1);
});

test('revealElement with followLatest true keeps follow and still notes the navigation', () => {
  const harness = buildHarness();
  const row = harness.dom.window.document.querySelector('[data-row-id="row-1"]');

  harness.reveal.revealElement(row, { followLatest: true, reason: 'unread_jump' });

  assert.equal(harness.state.ui.followLatest, true);
  assert.deepEqual(harness.followCalls, [true]);
  assert.deepEqual(harness.navCalls, [{ followLatest: true, reason: 'unread_jump', smooth: true }]);
});

test('reveal of a missing target returns false without scrolling, releasing, or noting', () => {
  const harness = buildHarness();

  assert.equal(harness.reveal.revealElement(null, { reason: 'citation_jump' }), false);
  assert.equal(harness.scrollCalls.length, 0);
  assert.equal(harness.state.ui.followLatest, true);
  assert.deepEqual(harness.followCalls, []);
  assert.deepEqual(harness.navCalls, []);
});

// F4: search navigation centred the whole message, so a match deep inside a
// long one stayed off-screen; an instant reveal now centres the range itself.
test('revealElement centres an off-screen range in its scroll container', () => {
  const { dom, reveal } = buildHarness();
  const doc = dom.window.document;
  const scroller = doc.createElement('div');
  scroller.style.overflowY = 'auto';
  const timeline = doc.getElementById('chatTimeline');
  timeline.parentNode.insertBefore(scroller, timeline);
  scroller.appendChild(timeline);
  Object.defineProperty(scroller, 'scrollHeight', { value: 9000 });
  Object.defineProperty(scroller, 'clientHeight', { value: 800 });
  scroller.getBoundingClientRect = () => ({ top: 100, bottom: 900, height: 800 });
  scroller.scrollTop = 4000;
  const entry = doc.querySelector('[data-message-id="m1"]');
  const rangeAt = (top) => ({ getBoundingClientRect: () => ({ top, bottom: top + 20, width: 60, height: 20 }) });

  reveal.revealElement(entry, { behavior: 'auto', range: rangeAt(3700) });
  // Range centre 3710 vs scroller centre 500: scroll down by 3210.
  assert.equal(scroller.scrollTop, 7210);

  scroller.scrollTop = 4000;
  reveal.revealElement(entry, { behavior: 'auto', range: rangeAt(400) });
  assert.equal(scroller.scrollTop, 4000, 'a visible range is left where it is');

  reveal.revealElement(entry, { behavior: 'smooth', range: rangeAt(3700) });
  assert.equal(scroller.scrollTop, 4000, 'a smooth reveal is not refined mid-animation');
});

test('citation_jump re-centres once after scrollend if content-visibility shifted the target off-centre', () => {
  const { dom, reveal, scrollCalls } = buildHarness();
  const doc = dom.window.document;
  const scroller = doc.createElement('div');
  scroller.style.overflowY = 'auto';
  const timeline = doc.getElementById('chatTimeline');
  timeline.parentNode.insertBefore(scroller, timeline);
  scroller.appendChild(timeline);
  Object.defineProperty(scroller, 'scrollHeight', { value: 9000 });
  Object.defineProperty(scroller, 'clientHeight', { value: 600 });
  scroller.getBoundingClientRect = () => ({ top: 100, bottom: 700, height: 600 });
  const entry = doc.querySelector('[data-message-id="m1"]');
  // Simulate first scrollIntoView landing below the viewport (content-visibility drift)
  entry.getBoundingClientRect = () => ({ top: 760, bottom: 820, height: 60 });

  reveal.revealElement(entry, { reason: 'citation_jump' });
  assert.equal(scrollCalls.length, 1);

  scroller.dispatchEvent(new dom.window.Event('scrollend'));
  assert.equal(scrollCalls.length, 2, 'scrollend refines an off-centre citation_jump target');
  assert.equal(scrollCalls[1].options.behavior, 'auto');
  assert.equal(scrollCalls[1].options.block, 'center');
});

test('citation_jump settle refinement cancels on user wheel input', () => {
  const { dom, reveal, scrollCalls } = buildHarness();
  const doc = dom.window.document;
  const scroller = doc.createElement('div');
  scroller.style.overflowY = 'auto';
  const timeline = doc.getElementById('chatTimeline');
  timeline.parentNode.insertBefore(scroller, timeline);
  scroller.appendChild(timeline);
  Object.defineProperty(scroller, 'scrollHeight', { value: 9000 });
  Object.defineProperty(scroller, 'clientHeight', { value: 600 });
  scroller.getBoundingClientRect = () => ({ top: 100, bottom: 700, height: 600 });
  const entry = doc.querySelector('[data-message-id="m1"]');
  entry.getBoundingClientRect = () => ({ top: 760, bottom: 820, height: 60 });

  reveal.revealElement(entry, { reason: 'citation_jump' });
  scroller.dispatchEvent(new dom.window.Event('wheel'));
  scroller.dispatchEvent(new dom.window.Event('scrollend'));
  assert.equal(scrollCalls.length, 1, 'user scroll cancels the settle pass');
});

test('JB-679: a scroll key and dispose cancel the settle pass, and a long smooth scroll is refined only once it is quiet', async () => {
  const mount = () => {
    const harness = buildHarness();
    const doc = harness.dom.window.document;
    const scroller = doc.createElement('div');
    scroller.style.overflowY = 'auto';
    const timeline = doc.getElementById('chatTimeline');
    timeline.parentNode.insertBefore(scroller, timeline);
    scroller.appendChild(timeline);
    Object.defineProperty(scroller, 'scrollHeight', { value: 9000 });
    Object.defineProperty(scroller, 'clientHeight', { value: 600 });
    scroller.getBoundingClientRect = () => ({ top: 100, bottom: 700, height: 600 });
    const entry = doc.querySelector('[data-message-id="m1"]');
    entry.getBoundingClientRect = () => ({ top: 760, bottom: 820, height: 60 });
    harness.reveal.revealElement(entry, { reason: 'citation_jump' });
    const send = (name) => scroller.dispatchEvent(new harness.dom.window.Event(name));
    const press = (key) => doc.body.dispatchEvent(new harness.dom.window.KeyboardEvent('keydown', { key, bubbles: true }));
    return { ...harness, send, press };
  };
  const keyed = mount();
  keyed.press('PageUp');
  keyed.send('scrollend');
  assert.equal(keyed.scrollCalls.length, 1, 'the reader scrolled with the keyboard');
  const typed = mount();
  typed.press('a');
  typed.send('scrollend');
  assert.equal(typed.scrollCalls.length, 2, 'any other key leaves it');
  const closed = mount();
  closed.reveal.dispose();
  closed.send('scrollend');
  assert.equal(closed.scrollCalls.length, 1);
  const long = mount();
  for (let step = 0; step < 6; step += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 90); });
    long.send('scroll');
  }
  assert.equal(long.scrollCalls.length, 1, 'still moving after 540 ms');
  await new Promise((resolve) => { setTimeout(resolve, 260); });
  assert.equal(long.scrollCalls.length, 2);
});
