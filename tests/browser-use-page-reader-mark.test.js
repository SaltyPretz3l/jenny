'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { buildReaderCall } = require('../services/browser-use/page-reader-script');

const PAGE_HTML = `<body><button id="go">Add to cart</button><input id="name" aria-label="Name">
<select id="size" aria-label="Size"><option>S</option><option>L</option></select></body>`;
const tick = (ms = 0) => new Promise((resolve) => { setTimeout(resolve, ms); });

function makePage(html = PAGE_HTML) {
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.com/' });
  const { window } = dom;
  window.Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
    return { x: 10, y: 40, left: 10, top: 40, right: 110, bottom: 60, width: 100, height: 20 };
  };
  window.document.elementFromPoint = () => null;
  const timers = [];
  let lastId = 0;
  window.setTimeout = (fn, ms) => { lastId += 1; timers.push({ fn, ms, id: lastId }); return lastId; };
  window.clearTimeout = (id) => { const found = timers.find((timer) => timer.id === id); if (found) found.fn = null; };
  const run = (op, args) => JSON.parse(JSON.stringify(window.eval(buildReaderCall(op, args))));
  const target = (pattern) => {
    const found = run('find', { query: pattern });
    assert.ok(found.total >= 1, `nothing matches ${pattern}`);
    const { ref } = found.matches[0];
    return { ref, fingerprint: run('probe', { ref }).fingerprint };
  };
  const cue = () => window.__jennyPageReader.cue;
  const fireTimers = () => timers.splice(0).forEach((timer) => timer.fn?.());
  // For the ops that answer with a promise.
  const call = (op, args) => window.eval(buildReaderCall(op, args));
  return { window, doc: window.document, run, call, target, cue, timers, fireTimers };
}

function spyListeners(window) {
  const added = [];
  const real = window.addEventListener;
  window.addEventListener = function addEventListener(type, handler, capture) {
    // jsdom's selector engine adds its own, with an options object.
    if (capture === true) added.push({ type, handler, capture });
    return real.call(this, type, handler, capture);
  };
  return added;
}

test('a press counts only once a real one arrives, and each verify starts over', () => {
  const page = makePage();
  const added = spyListeners(page.window);
  const button = page.target('Add to cart');
  page.run('verify', { ...button, watchPress: true });
  assert.equal(page.run('pressSeen', {}).seen, false);
  page.window.dispatchEvent(new page.window.MouseEvent('mousedown'));
  assert.equal(page.run('pressSeen', {}).seen, false, 'a press made by a script does not count');
  added.find((entry) => entry.type === 'mousedown').handler({ isTrusted: true });
  assert.equal(page.run('pressSeen', {}).seen, true);
  page.run('verify', { ...button, watchPress: true });
  assert.equal(page.run('pressSeen', {}).seen, false);
  added.find((entry) => entry.type === 'pointerdown').handler({ isTrusted: true });
  assert.equal(page.run('pressSeen', {}).seen, true);
  assert.deepEqual(added.map(({ type, capture }) => [type, capture]), [['pointerdown', true], ['mousedown', true]]);
});

test('a new document has no press to wait for', () => {
  assert.equal(makePage().run('pressSeen', {}).seen, true);
});

test('a plain verify starts no watch', () => {
  const page = makePage();
  const added = spyListeners(page.window);
  page.run('verify', page.target('Add to cart'));
  assert.equal(page.run('pressSeen', {}).seen, true);
  assert.equal(added.length, 0);
});

test('a disabled control sees no press, so none is waited for', () => {
  const page = makePage('<body><button id="go" disabled>Add to cart</button></body>');
  const answer = page.run('verify', { ...page.target('Add to cart'), watchPress: true });
  assert.equal(answer.status, 'ready');
  assert.equal(page.run('pressSeen', {}).seen, true);
});

function withFrames(page) {
  const frames = [];
  page.window.requestAnimationFrame = (fn) => { frames.push(fn); return frames.length; };
  return frames;
}

test('a page paints only after two frames, and the cap stops counting', async () => {
  const page = makePage();
  const frames = withFrames(page);
  const running = page.call('paints', {});
  assert.equal(page.timers.at(-1).ms, 120);
  frames.shift()();
  assert.equal(frames.length, 1, 'one frame is not proof');
  frames.shift()();
  assert.deepEqual({ ...(await running) }, { status: 'ok', paints: true });
  assert.equal(page.timers.at(-1).fn, null, 'the cap is cleared');
});

test('a page with no frames does not paint', async () => {
  const page = makePage();
  withFrames(page);
  const running = page.call('paints', {});
  page.fireTimers();
  assert.equal((await running).paints, false);
});

test('a longer wait can be asked for, within a limit', () => {
  const page = makePage();
  withFrames(page);
  page.call('paints', { capMs: 500 });
  assert.equal(page.timers.at(-1).ms, 500);
  page.call('paints', { capMs: 99999 });
  assert.equal(page.timers.at(-1).ms, 1000);
});

test('a page with no frame callback at all does not paint', async () => {
  assert.equal((await makePage().call('paints', {})).paints, false);
});

const hostsOf = (page) => [...page.doc.documentElement.querySelectorAll('jenny-cues')];
const inRoot = (page, selector) => [...page.cue().root.querySelectorAll(selector)];
const MOVE = { label: 'Clicking', tone: 'cyan', ring: true, reducedMotion: false };

test('the first cue mounts one hidden host that later cues reuse and that no read shows', () => {
  const page = makePage();
  const button = page.target('Add to cart');
  assert.equal(hostsOf(page).length, 0);
  assert.equal(page.run('cueMove', { ref: button.ref, ...MOVE }).status, 'ok');
  assert.equal(page.run('cueMove', { ref: button.ref, ...MOVE }).status, 'ok');
  const [host, ...others] = hostsOf(page);
  assert.equal(others.length, 0);
  assert.equal(host.getAttribute('aria-hidden'), 'true');
  assert.equal(host.shadowRoot, null, 'the root is closed');
  assert.equal(page.cue().host, host);
  assert.equal(inRoot(page, '.pill')[0].textContent, 'Clicking');
  assert.equal(page.run('read', { scope: 'full' }).text.includes('Clicking'), false);
  host.remove();
  page.run('cueMove', { ref: button.ref, ...MOVE });
  assert.ok(hostsOf(page).length === 1 && hostsOf(page)[0] === host, 'a page that removed the host gets the same one back');
});

test('drawing every cue does not make the page look busy', async () => {
  const page = makePage();
  page.run('status', {});
  const button = page.target('Add to cart');
  page.doc.getElementById('name').focus();
  await tick(40);
  const quiet = () => page.run('status', {}).msSinceMutation;
  page.run('cueMove', { ref: button.ref, ...MOVE });
  assert.ok(quiet() >= 35, 'mounting the host reset the quiet clock');
  for (const args of [
    { kind: 'keycap', key: 'Enter' }, { kind: 'scan', label: 'Reading' }, { kind: 'findMatches', label: 'Searching', refs: [button.ref] },
    { kind: 'shutter', label: 'Looking' }, { kind: 'waitStart', label: 'Watching', durationMs: 2000 }, { kind: 'waitEnd' },
    { kind: 'askPage', label: 'Waiting' }, { kind: 'askEnd' }, { kind: 'opening', label: 'Opening' },
  ]) assert.equal(page.run('cueAction', args).status, 'ok');
  page.run('cueIdle', { label: 'Jenny' });
  page.run('verify', { ...button, cue: { label: 'Clicking', reducedMotion: false } });
  page.fireTimers();
  page.run('cueClear', { immediate: false });
  await tick();
  assert.ok(quiet() >= 35, 'drawing inside the root reset the quiet clock');
  assert.equal(page.run('cueAction', { kind: 'nope' }).status, 'invalid');
});

test('a change the page made just before a cue still counts as page activity', async () => {
  const page = makePage();
  page.run('status', {});
  const button = page.target('Add to cart');
  await tick(40);
  page.doc.body.appendChild(page.doc.createElement('span'));
  page.run('cueMove', { ref: button.ref, ...MOVE });
  await tick();
  assert.ok(page.run('status', {}).msSinceMutation < 30);
});

test('the glide is distance scaled, absent without a start point or under reduced motion', () => {
  const page = makePage();
  const { ref } = page.target('Add to cart');
  const first = page.run('cueMove', { ref, ...MOVE });
  assert.deepEqual([first.status, first.x, first.y, first.glideMs], ['ok', 60, 50, 0]);
  assert.equal(page.run('cueMove', { x: 2000, y: 50, ...MOVE, ring: false }).glideMs, 240, 'a long way is capped');
  assert.ok(page.run('cueMove', { ref, ...MOVE }).glideMs >= 140, 'the cursor is where it was left');
  const reduced = makePage();
  const from = { x: 0, y: 0 };
  assert.equal(reduced.run('cueMove', { ref: reduced.target('Add to cart').ref, from, ...MOVE, reducedMotion: true }).glideMs, 0);
  const fresh = makePage();
  const glide = fresh.run('cueMove', { ref: fresh.target('Add to cart').ref, from, ...MOVE }).glideMs;
  assert.ok(glide >= 140 && glide <= 240, `glide ${glide}`);
  assert.deepEqual(fresh.run('cueMove', { ref: 'r999', ...MOVE }), { status: 'stale' });
  assert.deepEqual(fresh.run('cueMove', { label: 'x' }), { status: 'invalid' });
});

test('the target ring is drawn only when asked for, in the tone asked for', () => {
  const page = makePage();
  const { ref } = page.target('Add to cart');
  page.run('cueMove', { ref, ...MOVE, tone: 'amber' });
  const [ring] = inRoot(page, '.ring');
  assert.ok(ring.classList.contains('on') && ring.classList.contains('amber'));
  assert.deepEqual([ring.style.left, ring.style.top, ring.style.width, ring.style.height], ['7px', '37px', '106px', '26px']);
  page.run('cueMove', { ref, ...MOVE, ring: false });
  assert.equal(ring.classList.contains('on'), false);
  assert.equal(ring.classList.contains('amber'), false);
});

test('a screenshot hides every cue at once and restores them after', () => {
  const page = makePage();
  page.run('cueMove', { ref: page.target('Add to cart').ref, ...MOVE });
  assert.equal(page.run('secretMask', { on: true }).status, 'ok');
  assert.ok(page.cue().wrap.classList.contains('hidden'));
  assert.equal(hostsOf(page).length, 1);
  page.run('secretMask', { on: false });
  assert.equal(page.cue().wrap.classList.contains('hidden'), false);
  assert.equal(makePage().run('secretMask', { on: true }).status, 'ok');
});

test('clearing forgets the cursor, and idle and clear never install the reader', () => {
  const page = makePage();
  const { ref } = page.target('Add to cart');
  page.run('cueMove', { ref, ...MOVE });
  page.run('cueAction', { kind: 'waitStart', label: 'Watching', durationMs: 3000 });
  page.run('cueAction', { kind: 'keycap', key: 'Tab' });
  assert.equal(page.run('cueClear', { immediate: true }).status, 'ok');
  const { cursor, ring, root } = page.cue();
  assert.equal(cursor.classList.contains('on'), false);
  assert.equal(ring.classList.contains('on'), false);
  assert.equal(root.querySelectorAll('.wp, .kc').length, 0);
  assert.equal(page.cue().pos, null);
  assert.equal(page.run('cueMove', { ref, ...MOVE }).glideMs, 0);
  const fresh = makePage();
  assert.deepEqual(fresh.run('cueClear', { immediate: false }), { status: 'none' });
  assert.deepEqual(fresh.run('cueIdle', { label: 'Jenny' }), { status: 'none' });
  assert.equal(fresh.window.__jennyPageReader, undefined);
});

test('an idle cursor dims, drops its ring and can be placed when there is none', () => {
  const page = makePage();
  page.run('status', {});
  assert.deepEqual(page.run('cueIdle', { label: 'Jenny' }), { status: 'ok', shown: false });
  assert.equal(hostsOf(page).length, 0);
  assert.deepEqual(page.run('cueIdle', { label: 'Jenny', at: { x: 30, y: 30 } }), { status: 'ok', shown: true });
  assert.ok(page.cue().cursor.classList.contains('idle'));
  page.run('cueMove', { ref: page.target('Add to cart').ref, ...MOVE });
  assert.equal(page.cue().cursor.classList.contains('idle'), false);
  page.run('cueIdle', { label: 'Jenny' });
  assert.ok(page.cue().cursor.classList.contains('idle'));
  assert.equal(page.cue().ring.classList.contains('on'), false);
  assert.equal(page.cue().pill.textContent, 'Jenny');
});

test('the cursor pill flips away from the right and bottom edges', () => {
  const page = makePage();
  page.run('status', {});
  page.run('cueIdle', { label: 'x', at: { x: 1, y: 1 } });
  const side = (...args) => ({ ...page.cue().pillSide(...args) });
  assert.deepEqual(side(500, 300, 1024, 768), { left: false, up: false });
  assert.deepEqual(side(900, 300, 1024, 768), { left: true, up: false });
  assert.deepEqual(side(500, 740, 1024, 768), { left: false, up: true });
  assert.deepEqual(side(884, 720, 1024, 768), { left: false, up: false });
  page.run('cueMove', { x: 1000, y: 760, ...MOVE, ring: false });
  assert.ok(page.cue().cursor.classList.contains('fl') && page.cue().cursor.classList.contains('fu'));
});

test('keycaps name the key, sit by the focused field and are capped', () => {
  const page = makePage();
  page.doc.getElementById('name').focus();
  page.run('cueAction', { kind: 'keycap', key: 'Enter' });
  const [cap] = inRoot(page, '.kc');
  assert.equal(cap.textContent, '↵ Enter');
  assert.equal(cap.style.top, '66px');
  page.doc.getElementById('name').blur();
  page.run('cueAction', { kind: 'keycap', key: ' ' });
  page.run('cueAction', { kind: 'keycap', key: 'F12-with-a-very-long-name-indeed' });
  assert.deepEqual(inRoot(page, '.kc').map((el) => el.textContent), ['↵ Enter', 'Space', 'F12-with-a-very-']);
  assert.ok(inRoot(page, '.kc.c').length >= 1, 'nothing focused: bottom centre');
  for (let i = 0; i < 30; i += 1) page.run('cueAction', { kind: 'keycap', key: 'a' });
  assert.equal(page.cue().tr.length, 16);
  page.fireTimers();
  assert.equal(inRoot(page, '.kc').length, 0);
});

test('scan, matches, shutter and the waits draw their pieces and take them away', () => {
  const page = makePage();
  const { ref } = page.target('Add to cart');
  page.run('cueAction', { kind: 'scan', label: 'Reading' });
  assert.equal(inRoot(page, '.scan').length, 1);
  assert.equal(inRoot(page, '.col .pill')[0].textContent, 'Reading', 'no cursor yet: a corner pill');
  page.run('cueMove', { ref, ...MOVE });
  page.run('cueAction', { kind: 'scan', label: 'Reading', reducedMotion: true });
  assert.equal(inRoot(page, '.scan').length, 1, 'no sweep under reduced motion');
  assert.equal(page.cue().pill.textContent, 'Reading');
  page.fireTimers();
  assert.equal(page.cue().pill.textContent, 'Clicking', 'the cursor pill goes back');
  page.run('cueAction', { kind: 'findMatches', label: 'Searching', refs: [ref, 'r998', ...Array(12).fill(ref)] });
  assert.equal(inRoot(page, '.tick').length, 8);
  page.run('cueAction', { kind: 'shutter', label: 'Looking' });
  assert.equal(inRoot(page, '.brk i').length, 4);
  page.run('cueAction', { kind: 'waitStart', label: 'Watching', durationMs: 99999 });
  assert.equal(inRoot(page, '.wp').length, 1);
  assert.equal(inRoot(page, '.wp')[0].style.getPropertyValue('--d'), '15000ms');
  page.run('cueAction', { kind: 'waitStart', label: 'Watching', durationMs: 500 });
  assert.equal(inRoot(page, '.wp').length, 1, 'a second wait replaces the first');
  assert.ok(page.timers.some((timer) => timer.ms === 1500));
  page.run('cueAction', { kind: 'waitEnd' });
  assert.equal(inRoot(page, '.wp').length, 0);
});

test('row 227: the Opening pill goes once the navigation settles, and an end with no overlay draws nothing', () => {
  const bare = makePage();
  bare.run('cueAction', { kind: 'openingEnd' });
  assert.ok(!bare.cue().host, 'nothing to clear: no overlay is built for it');
  const page = makePage();
  page.run('cueAction', { kind: 'opening', label: 'Opening shop.example…' });
  assert.equal(inRoot(page, '.col .pill').length, 1);
  page.run('cueAction', { kind: 'openingEnd' });
  assert.equal(inRoot(page, '.col .pill').length, 0, 'gone without waiting out its 8 s timer');
});

test('the approval pill stays until it ends, is cleared, or the cursor moves on', () => {
  const page = makePage();
  const { ref } = page.target('Add to cart');
  page.run('cueAction', { kind: 'askPage', label: 'Waiting for approval' });
  page.fireTimers();
  assert.equal(inRoot(page, '.ask').length, 1);
  assert.ok(inRoot(page, '.ask')[0].classList.contains('amber'));
  page.run('cueMove', { ref, ...MOVE, tone: 'amber' });
  assert.equal(inRoot(page, '.ask').length, 0);
  page.run('cueAction', { kind: 'askPage', label: 'Waiting for approval' });
  page.run('cueAction', { kind: 'askEnd' });
  assert.equal(inRoot(page, '.ask').length, 0);
  assert.equal(page.cue().cursor.classList.contains('amber'), false);
  page.run('cueAction', { kind: 'askPage', label: 'Waiting for approval' });
  page.run('cueClear', { immediate: false });
  assert.equal(inRoot(page, '.ask').length, 0);
});

test('a verify with a cue draws the ring and ripple, and one without draws nothing', () => {
  const page = makePage();
  const button = page.target('Add to cart');
  const plain = page.run('verify', button);
  assert.equal(hostsOf(page).length, 0);
  const drawn = page.run('verify', { ...button, cue: { label: 'Clicking', reducedMotion: false } });
  assert.deepEqual(drawn, plain);
  assert.equal(inRoot(page, '.ring.on').length, 1);
  assert.equal(inRoot(page, '.rip').length, 1);
  assert.equal(page.cue().pill.textContent, 'Clicking');
  assert.deepEqual([page.cue().pos.x, page.cue().pos.y], [60, 50]);
  page.fireTimers();
  assert.equal(inRoot(page, '.ring.on').length, 0, 'the ring goes, the cursor stays');
  assert.equal(inRoot(page, '.rip').length, 0);
  assert.ok(page.cue().cursor.classList.contains('on'));
  assert.equal(page.run('verify', { ref: button.ref, fingerprint: 'not-the-same', cue: { label: 'x' } }).status, 'changed');
});

test('typing and choosing an option are cued too, and a refused choice is not', () => {
  const page = makePage();
  assert.equal(page.run('focusForTyping', { ...page.target('Name'), clear: true, cue: { label: 'Typing', reducedMotion: false } }).status, 'ready');
  assert.ok(inRoot(page, '.ring.on.glow').length === 1);
  assert.equal(page.cue().pill.textContent, 'Typing');
  page.fireTimers();
  const size = page.target('Size');
  assert.equal(page.run('select', { ...size, value: 'XXL', cue: { label: 'Selected' } }).status, 'no_such_option');
  assert.equal(inRoot(page, '.ring.on').length, 0);
  assert.equal(page.run('select', { ...size, value: 'L', cue: { label: 'Selected' } }).status, 'selected');
  assert.equal(inRoot(page, '.ring.on').length, 1);
  assert.equal(page.cue().pill.textContent, 'Selected');
  page.fireTimers();
  assert.equal(page.cue().pill.textContent, 'Typing');
});

function withScroll(page, { pageHeight = 4200, innerHeight = 900 } = {}) {
  const state = { y: 0 };
  const define = (target, name, descriptor) => Object.defineProperty(target, name, { configurable: true, ...descriptor });
  define(page.window, 'innerHeight', { value: innerHeight });
  define(page.window, 'scrollY', { get: () => state.y });
  define(page.doc.documentElement, 'scrollHeight', { get: () => pageHeight });
  const clamp = (top) => Math.max(0, Math.min(pageHeight - innerHeight, top));
  page.window.scrollBy = ({ top }) => { state.y = clamp(state.y + top); };
  page.window.scrollTo = ({ top }) => { state.y = clamp(top); };
  return state;
}

test('a smooth scroll lands on the exact clamped target and resolves once', async () => {
  const page = makePage();
  const state = withScroll(page);
  const frames = withFrames(page);
  state.y = 3000;
  const running = page.call('scroll', { direction: 'down', smooth: true, cue: { label: '↓ Scrolling down', direction: 'down', reducedMotion: false } });
  assert.equal(typeof running.then, 'function');
  assert.equal(inRoot(page, '.sp.d')[0].textContent, '↓ Scrolling down', 'the pill is drawn before the scroll starts');
  assert.equal(state.y, 3000);
  const seen = [];
  let at = 0;
  while (frames.length && at < 20) {
    frames.shift()(at * 60);
    seen.push(state.y);
    at += 1;
  }
  assert.ok(seen.some((y) => y > 3000 && y < 3300), 'it passed through the middle');
  assert.deepEqual({ ...(await running) }, { status: 'scrolled', moved: 300, atEnd: true });
  assert.equal(state.y, 3300);
  page.fireTimers();
  assert.equal(state.y, 3300, 'the fallback timer does nothing once finished');
});

test('a smooth scroll whose frames never come is finished by its timer', async () => {
  const page = makePage();
  const state = withScroll(page);
  withFrames(page);
  const running = page.call('scroll', { direction: 'down', smooth: true });
  assert.equal(state.y, 0);
  assert.ok(page.timers.some((timer) => timer.ms === 370));
  page.fireTimers();
  assert.deepEqual({ ...(await running) }, { status: 'scrolled', moved: 765, atEnd: false });
  assert.equal(state.y, 765);
});

test('without animation frames a smooth scroll is the instant one, and an instant scroll answers at once', async () => {
  const page = makePage();
  const state = withScroll(page);
  assert.deepEqual({ ...(await page.call('scroll', { direction: 'down', smooth: true })) }, { status: 'scrolled', moved: 765, atEnd: false });
  assert.equal(state.y, 765);
  const plain = page.call('scroll', { direction: 'up', smooth: false });
  assert.equal(typeof plain.then, 'undefined');
  assert.deepEqual({ ...plain }, { status: 'scrolled', moved: 765, atEnd: true });
});

test('a smooth scroll inside a scroller moves the cursor into it', async () => {
  const page = makePage('<body><div id="pane" style="overflow-y:auto"><button>Inside</button></div></body>');
  const pane = page.doc.getElementById('pane');
  let top = 0;
  Object.defineProperties(pane, {
    clientHeight: { value: 200 },
    scrollHeight: { value: 1000 },
    scrollTop: { get: () => top, set: (v) => { top = Math.max(0, Math.min(800, v)); } },
  });
  const frames = withFrames(page);
  const { ref } = page.target('Inside');
  page.run('cueIdle', { label: 'Jenny', at: { x: 5, y: 5 } });
  const running = page.call('scroll', { direction: 'down', ref, smooth: true, cue: { label: 'Down', direction: 'down', reducedMotion: false } });
  assert.deepEqual([page.cue().pos.x, page.cue().pos.y], [60, 50]);
  for (let at = 0; frames.length && at < 20; at += 1) frames.shift()(at * 100);
  page.fireTimers();
  assert.deepEqual({ ...(await running) }, { status: 'scrolled', moved: 170, atEnd: false });
  assert.equal(top, 170);
});

test('a page that passes the focus on stops the typing, and focusIs says where the focus is', () => {
  const page = makePage('<body><input id="i" aria-label="Name"><input id="s" type="password" aria-label="Pass"></body>');
  const name = page.target('Name');
  const input = page.doc.getElementById('i');
  const secret = page.doc.getElementById('s');
  const steal = () => secret.focus();
  input.addEventListener('focus', steal);
  assert.equal(page.run('focusForTyping', { ...name, clear: true }).status, 'changed');
  assert.equal(page.doc.activeElement, secret);
  assert.equal(page.run('focusIs', { ref: name.ref }).status, 'changed');
  input.removeEventListener('focus', steal);
  secret.blur();
  assert.equal(page.run('focusForTyping', { ...name, clear: true }).status, 'ready');
  assert.equal(page.run('focusIs', { ref: name.ref }).status, 'ready');
  input.remove();
  assert.equal(page.run('focusIs', { ref: name.ref }).status, 'stale');
});

test('row 227: a call that draws nothing carries no overlay, and the reader works without one', () => {
  assert.ok(buildReaderCall('status').length + 10000 < buildReaderCall('cueMove', {}).length, 'the overlay rides only with drawing calls');
  const page = makePage();
  page.run('verify', page.target('Add to cart'));
  assert.equal(page.window.__jennyPageReader.cue, undefined);
  assert.equal(page.run('secretMask', { on: true }).status, 'ok');
  assert.equal(page.run('secretMask', { on: false }).status, 'ok');
  assert.equal(page.run('cueClear', { immediate: true }).status, 'unknown_op', 'a clear does not ship the overlay to a page that has none');
  assert.equal(page.window.document.querySelector('jenny-cues'), null, 'a clear draws nothing');
});

test('row 227: an overlay built during a screenshot is built hidden, and a static scroll pill draws under reduced motion', () => {
  const page = makePage();
  page.run('verify', page.target('Add to cart'));
  page.run('secretMask', { on: true });
  page.run('cueAction', { kind: 'scan', label: 'Reading', reducedMotion: true });
  assert.ok(page.window.__jennyPageReader.cue.wrap.classList.contains('hidden'));
  assert.equal(page.run('secretMask', { on: false }).cues, true);
  assert.equal(page.window.__jennyPageReader.cue.wrap.classList.contains('hidden'), false);
  page.run('scroll', { direction: 'down', smooth: false, cue: { label: '↓ Scrolling down', direction: 'down', reducedMotion: true } });
  assert.ok(page.window.__jennyPageReader.cue.root.querySelector('.sp'), 'the pill drew with no smooth scroll');
});
