'use strict';

// The phone page's shared movement: animations that never strand a caller, keyed lists, sheets and layers, the phone's
// own Back, screens that leave only once out of sight, and waking after sleep (row 229).
// new-test-file: new shared modules (remote-motion, remote-list, remote-overlay, remote-history, remote-screens).

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { animate, collapse } = require('../../renderer/remote/remote-motion');
const { reconcileList } = require('../../renderer/remote/remote-list');
const {
  openSheet, openLayer, overlayOpen, closeTopOverlay,
} = require('../../renderer/remote/remote-overlay');
const { createBackGuard } = require('../../renderer/remote/remote-history');
const { createScreens } = require('../../renderer/remote/remote-screens');
const { createHttpTransport } = require('../../renderer/remote/remote-transport-http');

function page({ motion = false, reduced = false, wide = false } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><main id="app" class="rp-app"><div id="shell"><button id="opener">Open</button></div></main></body></html>', { pretendToBeVisual: true });
  const { window } = dom;
  const doc = window.document;
  window.matchMedia = (query) => ({ matches: query.includes('reduced-motion') ? reduced : (query.includes('min-width') ? wide : false) });
  const runs = [];
  if (motion) {
    window.Element.prototype.animate = function play(frames, options) {
      const run = { node: this, frames, options, cancelled: false, cancel() { this.cancelled = true; } };
      runs.push(run);
      return run;
    };
  }
  return { window, doc, runs, app: doc.getElementById('app'), opener: doc.getElementById('opener') };
}

function make(doc, text) {
  const node = doc.createElement('li');
  node.textContent = text;
  return node;
}

test('an animation finishes its work once: at its end, on demand, or at once when nothing may move', () => {
  for (const world of [page(), page({ motion: true, reduced: true })]) {
    let done = 0;
    animate(world.opener, [{ opacity: 0 }, { opacity: 1 }], {}, () => { done += 1; });
    assert.equal(done, 1, 'no motion: done in the same call');
    assert.equal(world.runs.length, 0);
  }
  const moving = page({ motion: true });
  let done = 0;
  const run = animate(moving.opener, [{ opacity: 0 }, { opacity: 1 }], {}, () => { done += 1; });
  assert.equal(done, 0, 'still playing');
  run.finish();
  run.finish();
  moving.runs[0].oncancel?.();
  assert.equal(done, 1);
  assert.equal(moving.runs[0].cancelled, true, 'the node keeps its own styles afterwards');
});

test('a hidden page never waits for an animation it cannot paint', () => {
  const w = page({ motion: true });
  Object.defineProperty(w.doc, 'visibilityState', { configurable: true, value: 'hidden' });
  let done = 0;
  animate(w.opener, [{ opacity: 0 }], {}, () => { done += 1; });
  assert.equal(done, 1);
});

test('a leaving node is out of reach from the first frame and gone at the end', () => {
  const w = page({ motion: true });
  collapse(w.opener);
  assert.equal(w.opener.hasAttribute('inert'), true);
  assert.equal(w.opener.getAttribute('aria-hidden'), 'true');
  assert.equal(w.opener.isConnected, true);
  w.runs[0].onfinish();
  assert.equal(w.opener.isConnected, false);
});

test('a keyed list keeps unchanged rows, swaps changed ones, orders the rest, and ignores a repeated key', () => {
  const { doc } = page();
  const host = doc.createElement('ul');
  const spec = { key: (row) => row.id, signature: (row) => row.text, build: (row) => make(doc, row.text) };
  const texts = () => [...host.children].map((node) => node.textContent);
  assert.equal(reconcileList(host, [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }, { id: 'c', text: 'C' }], spec), true);
  const [a, b, c] = host.children;
  assert.equal(reconcileList(host, [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }, { id: 'c', text: 'C' }], spec), false, 'nothing changed');
  reconcileList(host, [{ id: 'c', text: 'C' }, { id: 'a', text: 'A2' }, { id: 'd', text: 'D' }, { id: 'c', text: 'again' }], spec);
  assert.deepEqual(texts(), ['C', 'A2', 'D']);
  assert.equal(host.children[0], c, 'the same node moved');
  assert.notEqual(host.children[1], a, 'a changed row is rebuilt');
  assert.equal(b.isConnected, false);
});

test('a few new rows open one by one, a whole page of them fades in, and only a new order measures the old places', () => {
  const w = page({ motion: true });
  const host = w.app.appendChild(w.doc.createElement('ul'));
  let measured = 0;
  const box = w.window.Element.prototype.getBoundingClientRect;
  w.window.Element.prototype.getBoundingClientRect = function count() { measured += 1; return box.call(this); };
  const rows = (count) => Array.from({ length: count }, (_, id) => ({ id }));
  const spec = { key: (row) => row.id, signature: () => '', build: (row) => make(w.doc, String(row.id)) };
  const opened = () => w.runs.splice(0).filter((run) => 'blockSize' in run.frames[0]).length;
  reconcileList(host, rows(3), spec);
  reconcileList(host, rows(3), spec);
  assert.equal(measured, 0, 'nothing changed, nothing measured');
  reconcileList(host, rows(5), spec);
  assert.equal(opened(), 2);
  reconcileList(host, rows(35), spec);
  assert.equal(w.runs.length, 30);
  assert.equal(opened(), 0, 'thirty at once only fade');
  measured = 0;
  reconcileList(host, rows(35).reverse(), spec);
  assert.ok(measured >= 35);
});

test('a row that is still closing never disturbs the order of the rows that stay', () => {
  const w = page({ motion: true });
  const host = w.doc.createElement('ul');
  w.app.appendChild(host);
  const spec = { key: (row) => row, signature: (row) => row, build: (row) => make(w.doc, row) };
  reconcileList(host, ['a', 'b', 'c'], spec);
  assert.equal(w.runs.length, 0, 'the first fill does not animate');
  reconcileList(host, ['b', 'c'], spec);
  assert.deepEqual([...host.children].map((node) => node.textContent), ['a', 'b', 'c'], 'a is on its way out');
  reconcileList(host, ['b', 'c', 'd'], spec);
  const staying = () => [...host.children].filter((node) => !node.hasAttribute('data-leaving')).map((node) => node.textContent);
  assert.deepEqual(staying(), ['b', 'c', 'd']);
  w.runs[0].onfinish();
  assert.deepEqual([...host.children].map((node) => node.textContent), ['b', 'c', 'd']);
});

test('a sheet takes focus, fences what is behind it, closes on Escape or outside, and gives focus back', () => {
  const w = page();
  const shell = w.doc.getElementById('shell');
  for (const how of ['escape', 'outside', 'close']) {
    w.opener.focus();
    let closed = 0;
    const sheet = openSheet(w.doc, shell, { title: 'Mode', children: [], onClose: () => { closed += 1; } });
    assert.equal(sheet.node.parentNode, w.app, 'beside the shell, not inside the screen');
    assert.equal(w.doc.activeElement, sheet.panel);
    assert.equal(sheet.panel.getAttribute('aria-label'), 'Mode');
    assert.equal(shell.hasAttribute('inert'), true);
    assert.equal(overlayOpen(w.doc), true);
    sheet.panel.click();
    assert.equal(closed, 0, 'a tap on the sheet itself does nothing');
    if (how === 'escape') sheet.panel.dispatchEvent(new w.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    else if (how === 'outside') sheet.node.click();
    else sheet.close();
    sheet.close();
    assert.equal(closed, 1, how);
    assert.equal(sheet.node.isConnected, false);
    assert.equal(shell.hasAttribute('inert'), false);
    assert.equal(w.doc.activeElement, w.opener);
    assert.equal(overlayOpen(w.doc), false);
  }
});

test('layers stack: the top one closes first and the page stays fenced until the last is gone', () => {
  const w = page();
  const shell = w.doc.getElementById('shell');
  openSheet(w.doc, shell, { title: 'One' });
  const photo = w.doc.createElement('div');
  openLayer({ doc: w.doc, host: shell, node: photo });
  assert.equal(closeTopOverlay(w.doc), true);
  assert.equal(photo.isConnected, false);
  assert.equal(shell.hasAttribute('inert'), true);
  assert.equal(closeTopOverlay(w.doc), true);
  assert.equal(shell.hasAttribute('inert'), false);
  assert.equal(closeTopOverlay(w.doc), false);
});

function touch(w, node, type, y, at, x = 100) {
  const event = new w.window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : [{ clientX: x, clientY: y }] });
  Object.defineProperty(event, 'timeStamp', { value: at });
  node.dispatchEvent(event);
  return event;
}

test('dragging a sheet down closes it, a short drag springs back, and a scroll or a sideways move is left alone', () => {
  const w = page();
  const shell = w.doc.getElementById('shell');
  const open = () => {
    const sheet = openSheet(w.doc, shell, { title: 'Files' });
    Object.defineProperty(sheet.panel, 'offsetHeight', { value: 400 });
    return sheet;
  };
  const short = open();
  touch(w, short.panel, 'touchstart', 100, 0);
  assert.equal(touch(w, short.panel, 'touchmove', 140, 400).defaultPrevented, true);
  assert.equal(short.panel.style.transform, 'translateY(40px)');
  touch(w, short.panel, 'touchend', 140, 400);
  assert.equal(short.node.isConnected, true);
  assert.equal(short.panel.style.transform, '');
  assert.equal(touch(w, short.panel, 'touchstart', 100, 500).defaultPrevented, false);
  assert.equal(touch(w, short.panel, 'touchmove', 60, 520).defaultPrevented, false, 'up is a scroll');
  touch(w, short.panel, 'touchend', 60, 520);
  touch(w, short.panel, 'touchstart', 100, 600);
  assert.equal(touch(w, short.panel, 'touchmove', 110, 620, 180).defaultPrevented, false, 'sideways belongs to the diff');
  touch(w, short.panel, 'touchend', 110, 620);
  touch(w, short.panel, 'touchstart', 100, 700);
  touch(w, short.panel, 'touchmove', 260, 1400);
  touch(w, short.panel, 'touchend', 260, 1400);
  assert.equal(short.node.isConnected, false, 'far enough');
  const flicked = open();
  touch(w, flicked.panel, 'touchstart', 100, 0);
  touch(w, flicked.panel, 'touchmove', 160, 60);
  touch(w, flicked.panel, 'touchend', 160, 60);
  assert.equal(flicked.node.isConnected, false, 'fast enough');
});

// A browser's history: pushState drops what is ahead, back() answers later with popstate.
function fakeHistory(window) {
  const entries = [null];
  let at = 0;
  const log = [];
  return {
    log,
    get state() { return entries[at]; },
    get depth() { return at; },
    pushState(...args) { log.push(args); entries.length = at + 1; entries.push(args[0]); at += 1; },
    back() { at -= 1; setTimeout(() => window.dispatchEvent(new window.Event('popstate')), 0); },
    press(transition) {
      at -= 1;
      const event = new window.Event('popstate');
      if (transition) event.hasUAVisualTransition = true;
      window.dispatchEvent(event);
    },
  };
}
const later = () => new Promise((resolve) => { setTimeout(resolve, 15); });

test('the phone Back closes one open thing at a time, then leaves; the entry carries no chat and no address', async () => {
  const { window } = page();
  const history = fakeHistory(window);
  const open = ['chat', 'sheet'];
  const seen = [];
  const guard = createBackGuard({ win: window, history, isOpen: () => open.length > 0, onBack: (options) => { seen.push([open.pop(), options.animated]); } });
  guard.sync();
  guard.sync();
  await later();
  assert.equal(history.depth, 1, 'one entry however many things are open');
  assert.deepEqual(history.log[0], [{ jennyBack: true }, ''], 'a marker and nothing else');
  history.press();
  await later();
  assert.deepEqual(seen, [['sheet', true]]);
  assert.equal(history.depth, 1, 'the chat is still open, so Back still works');
  history.press(true);
  await later();
  assert.deepEqual(seen[1], ['chat', false], 'the browser already slid the page');
  assert.equal(history.depth, 0, 'nothing open: the next Back leaves Jenny');
  guard.dispose();
});

test('closing by hand gives the history entry back, and closing one thing to open the next costs nothing', async () => {
  const { window } = page();
  const history = fakeHistory(window);
  let open = true;
  let backs = 0;
  const guard = createBackGuard({ win: window, history, isOpen: () => open, onBack: () => { backs += 1; } });
  guard.sync();
  await later();
  open = false; guard.sync();
  open = true; guard.sync();
  await later();
  assert.equal(history.log.length, 1);
  assert.equal(history.depth, 1);
  open = false;
  guard.sync();
  await later();
  assert.equal(history.depth, 0);
  assert.equal(backs, 0, 'our own step back is not the person pressing Back');
  guard.dispose();
});

test('a page that goes back to pairing takes its history entry with it', async () => {
  const { window } = page();
  const history = fakeHistory(window);
  const guard = createBackGuard({ win: window, history, isOpen: () => true, onBack: () => {} });
  guard.sync();
  await later();
  guard.dispose();
  await later();
  assert.equal(history.depth, 0);
});

function screensWorld(options) {
  const w = page(options);
  const column = () => { const node = w.doc.createElement('section'); const stage = w.doc.createElement('div'); node.appendChild(stage); return { node, stage }; };
  const shell = { root: w.doc.getElementById('shell'), list: column(), detail: column() };
  shell.root.append(shell.list.node, shell.detail.node);
  const log = [];
  const view = (name, onMount = () => {}) => ({ mount(host) { log.push(`+${name}`); host.setAttribute('data-name', name); onMount(); }, unmount() { log.push(`-${name}`); } });
  return { ...w, shell, log, view, screens: createScreens({ doc: w.doc, shell }) };
}

test('a closing screen is unmounted when it is out of sight, or at once when the next move starts', () => {
  const w = screensWorld({ motion: true });
  w.screens.showList(w.view('chats'));
  w.screens.openDetail(w.view('a'), {});
  assert.equal(w.shell.root.getAttribute('data-moving'), 'true');
  w.runs.at(-1).onfinish();
  assert.equal(w.shell.root.hasAttribute('data-moving'), false);
  w.screens.closeDetail();
  assert.deepEqual(w.log, ['+chats', '+a'], 'still sliding away');
  assert.equal(w.shell.root.getAttribute('data-detail'), 'closed');
  w.screens.openDetail(w.view('b'), {});
  assert.deepEqual(w.log, ['+chats', '+a', '-a', '+b'], 'the old one is gone before the new one starts');
  w.screens.dispose();
  assert.deepEqual(w.log.slice(-2), ['-b', '-chats']);
});

test('without motion, or side by side on a tablet, a closed screen goes at once', () => {
  for (const options of [{}, { motion: true, reduced: true }, { motion: true, wide: true }]) {
    const w = screensWorld(options);
    w.screens.openDetail(w.view('a'), {});
    w.screens.closeDetail();
    assert.deepEqual(w.log, ['+a', '-a'], JSON.stringify(options));
    assert.equal(w.shell.root.hasAttribute('data-moving'), false);
  }
});

test('a screen that closes itself while mounting leaves nothing behind', () => {
  const w = screensWorld({ motion: true });
  w.screens.openDetail(w.view('answered', () => w.screens.closeDetail({ animated: false })), {});
  assert.deepEqual(w.log, ['+answered', '-answered']);
  assert.equal(w.shell.root.getAttribute('data-detail'), 'closed');
  assert.equal(w.shell.detail.stage.children.length, 0);
});

test('waking the page retries at once, replaces a stream that may be dead, and leaves a healthy one alone', () => {
  const sources = [];
  class Source {
    constructor() { this.readyState = 0; sources.push(this); }

    addEventListener() {}

    close() { this.closed = true; }
  }
  const timers = [];
  const events = [];
  const transport = createHttpTransport({
    fetchImpl: async () => { throw new Error('offline'); }, EventSourceImpl: Source, setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: (id) => { timers[id - 1].cleared = true; },
  });
  const stream = transport.openEvents({ onEvent: (event) => events.push(event.type), onState() {} });
  sources[0].onopen();
  stream.wake();
  assert.equal(sources.length, 1, 'a short look away changes nothing');
  stream.wake({ stale: true });
  assert.equal(sources.length, 2);
  assert.equal(sources[0].closed, true);
  sources[1].onopen();
  assert.deepEqual(events, ['resync_required'], 'what happened meanwhile is read again');
  sources[1].readyState = 2;
  sources[1].onerror();
  assert.equal(timers.length, 1);
  stream.wake();
  assert.equal(timers[0].cleared, true);
  assert.equal(sources.length, 3, 'no waiting out the delay');
  stream.close();
  stream.wake({ stale: true });
  assert.equal(sources.length, 3);
});
