'use strict';

// new-test-file: renderer-team-list-rail.js has no test of its own yet (row 221, the list spec's C1 and C2): the
// column's drag edge, and the hide and show buttons of the list.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

globalThis.inventory = { actionButton: require('../renderer/inventory/action-button') };
const prefs = require('../renderer/team/renderer-team-list-prefs');
const rail = require('../renderer/team/renderer-team-list-rail');

const TEAM = 'team_rail';

// A grip in a host of its own. `width` is the column's width the caller keeps; `calls` records set and commit.
function fixture(t, { side, base = 288, hostStyle = '', enabled, start = 300 } = {}) {
  const dom = new JSDOM(`<div id="host" style="${hostStyle}"></div>`);
  const state = { width: start, calls: [], enabled: true };
  const grip = rail.createGrip({
    host: dom.window.document.getElementById('host'), label: 'Resize the list', controls: 'list',
    side, min: 220, max: 420, base,
    measure: () => state.width,
    set: (px) => { state.calls.push(['set', px]); state.width = px === null ? 288 : px; },
    commit: (px) => { state.calls.push(['commit', px]); },
    enabled: enabled === undefined ? undefined : () => state.enabled,
  });
  const node = grip.element;
  let captured;
  node.setPointerCapture = (id) => { captured = id; };
  node.hasPointerCapture = (id) => captured === id;
  node.releasePointerCapture = () => { captured = undefined; };
  const pointer = (type, x, extra = {}) => {
    const event = new dom.window.Event(type, { cancelable: true });
    Object.assign(event, { button: 0, clientX: x, pointerId: 1 }, extra);
    node.dispatchEvent(event);
    return event;
  };
  const key = (name, init = {}) => {
    const event = new dom.window.KeyboardEvent('keydown', { key: name, cancelable: true, ...init });
    node.dispatchEvent(event);
    return event;
  };
  t.after(() => { grip.dispose(); dom.window.close(); });
  return { dom, grip, node, state, pointer, key, captured: () => captured, commits: () => state.calls.filter((c) => c[0] === 'commit'), sets: () => state.calls.filter((c) => c[0] === 'set') };
}

function storage(t, seed) {
  const data = new Map(seed ? [[prefs.KEY, JSON.stringify(seed)]] : []);
  const before = globalThis.window;
  globalThis.window = { localStorage: { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => { data.set(k, String(v)); } } };
  prefs.reset();
  t.after(() => { globalThis.window = before; prefs.reset(); rail.setWaiting(TEAM, 0); });
}

test('the edge is a vertical separator a keyboard can reach, with its name, tooltip, bounds, current width and side', (t) => {
  const f = fixture(t);
  assert.equal(f.node.className, 'team-rail-grip');
  assert.equal(f.node.getAttribute('role'), 'separator');
  assert.equal(f.node.getAttribute('aria-orientation'), 'vertical');
  assert.equal(f.node.getAttribute('tabindex'), '0');
  assert.equal(f.node.getAttribute('aria-label'), 'Resize the list');
  assert.equal(f.node.getAttribute('title'), 'Resize the list', 'the tooltip is the name');
  assert.equal(f.node.getAttribute('aria-controls'), 'list');
  assert.deepEqual([f.node.getAttribute('aria-valuemin'), f.node.getAttribute('aria-valuemax'), f.node.getAttribute('aria-valuenow')], ['220', '420', '300']);
  assert.equal(f.node.getAttribute('data-side'), 'start', 'the column is at the start by default');
  assert.equal(f.node.parentNode.id, 'host');
  f.state.width = 333.4;
  f.grip.sync();
  assert.equal(f.node.getAttribute('aria-valuenow'), '333', 'sync reads the column again, rounded');
  assert.equal(fixture(t, { side: 'end' }).node.getAttribute('data-side'), 'end');
});

test('a drag grows the column toward the inline end, clamps to 220..420, rounds, sets on each move and commits once', (t) => {
  const f = fixture(t);
  f.pointer('pointerdown', 100);
  assert.equal(f.node.hasAttribute('data-resizing'), true);
  assert.equal(f.captured(), 1);
  f.pointer('pointermove', 130.4);
  f.pointer('pointermove', 900);
  f.pointer('pointermove', -900);
  f.pointer('pointermove', 90);
  assert.deepEqual(f.sets(), [['set', 330], ['set', 420], ['set', 220], ['set', 290]]);
  assert.deepEqual(f.commits(), [], 'nothing is saved while the pointer is down');
  f.pointer('pointerup', 120);
  assert.deepEqual(f.commits(), [['commit', 320]]);
  assert.equal(f.node.hasAttribute('data-resizing'), false);
  assert.equal(f.captured(), undefined);
  assert.equal(f.node.getAttribute('aria-valuenow'), '320');
  f.pointer('pointermove', 500);
  assert.equal(f.state.width, 320, 'a move after the release does nothing');
  f.pointer('lostpointercapture', 500);
  assert.equal(f.commits().length, 1, 'losing capture after the release does not commit again');
  const click = fixture(t);
  click.pointer('pointerdown', 100);
  click.pointer('pointerup', 100);
  assert.deepEqual(click.commits(), [], 'a click that moved nothing saves nothing');
});

test('side end flips the direction, and so does a right-to-left host', (t) => {
  const end = fixture(t, { side: 'end' });
  end.pointer('pointerdown', 100); end.pointer('pointermove', 70); end.pointer('pointerup', 70);
  assert.deepEqual(end.commits(), [['commit', 330]], 'dragging toward the start widens a column at the end');
  const rtl = fixture(t, { hostStyle: 'direction: rtl' });
  rtl.pointer('pointerdown', 100); rtl.pointer('pointermove', 70); rtl.pointer('pointerup', 70);
  assert.deepEqual(rtl.commits(), [['commit', 330]], 'in a right-to-left host the inline end is on the left');
  const both = fixture(t, { side: 'end', hostStyle: 'direction: rtl' });
  both.pointer('pointerdown', 100); both.pointer('pointermove', 70); both.pointer('pointerup', 70);
  assert.deepEqual(both.commits(), [['commit', 270]]);
});

test('only the primary button starts a drag; another pointer is ignored during one; losing capture commits what was set', (t) => {
  const f = fixture(t);
  f.pointer('pointerdown', 100, { button: 2 });
  f.pointer('pointerdown', 100, { isPrimary: false });
  f.pointer('pointermove', 150);
  assert.deepEqual(f.state.calls, [], 'a non-primary press starts nothing');
  assert.equal(f.node.hasAttribute('data-resizing'), false);
  const down = f.pointer('pointerdown', 100);
  assert.equal(down.defaultPrevented, true);
  f.pointer('pointermove', 150, { pointerId: 2 });
  assert.deepEqual(f.state.calls, [], 'a second pointer is ignored');
  f.pointer('pointermove', 140);
  f.pointer('lostpointercapture', 140);
  assert.deepEqual(f.commits(), [['commit', 340]]);
  assert.equal(f.node.hasAttribute('data-resizing'), false);
});

test('a cancelled drag puts the starting width back and commits nothing', (t) => {
  for (const how of ['pointercancel', 'Escape']) {
    const f = fixture(t);
    f.pointer('pointerdown', 100); f.pointer('pointermove', 160);
    assert.equal(f.state.width, 360);
    if (how === 'Escape') assert.equal(f.key('Escape').defaultPrevented, true); else f.pointer(how, 160);
    assert.equal(f.state.width, 300, how);
    assert.deepEqual(f.commits(), [], how);
    assert.equal(f.node.hasAttribute('data-resizing'), false);
    assert.equal(f.captured(), undefined);
    f.pointer('pointerup', 160);
    assert.deepEqual(f.commits(), [], 'the pointerup after a cancel is ignored');
  }
});

test('ArrowLeft and ArrowRight move the edge 16px in that direction and save; Home returns to the base width', (t) => {
  const f = fixture(t);
  assert.equal(f.key('ArrowRight').defaultPrevented, true);
  assert.equal(f.state.width, 316);
  f.key('ArrowLeft'); f.key('ArrowLeft');
  assert.equal(f.state.width, 284);
  assert.deepEqual(f.state.calls.slice(0, 2), [['set', 316], ['commit', 316]], 'set, then commit, for each press');
  assert.equal(f.node.getAttribute('aria-valuenow'), '284');
  f.state.width = 415; f.key('ArrowRight');
  assert.equal(f.state.width, 420, 'a key press clamps too');
  assert.equal(f.key('Home').defaultPrevented, true);
  assert.deepEqual(f.state.calls.slice(-2), [['set', 288], ['commit', 288]]);
  const end = fixture(t, { side: 'end' });
  end.key('ArrowRight');
  assert.equal(end.state.width, 284, 'a column at the end narrows when the edge moves right');
  const rtl = fixture(t, { hostStyle: 'direction: rtl' });
  rtl.key('ArrowRight');
  assert.equal(rtl.state.width, 284, 'in a right-to-left host it narrows too');
  const own = fixture(t, { base: null });
  own.key('Home');
  assert.deepEqual(own.state.calls, [['set', null], ['commit', null]], 'no base: the column goes back to its own width');
});

test('a key with a modifier held, or another key, is left to the app; Escape with no drag does nothing', (t) => {
  const f = fixture(t);
  for (const modifier of ['ctrlKey', 'metaKey', 'altKey', 'shiftKey']) {
    assert.equal(f.key('ArrowRight', { [modifier]: true }).defaultPrevented, false, modifier);
  }
  for (const name of ['ArrowUp', 'End', 'Enter', 'Escape']) assert.equal(f.key(name).defaultPrevented, false, name);
  f.pointer('pointerdown', 100);
  f.key('ArrowRight');
  assert.deepEqual(f.state.calls, [], 'arrow keys do nothing while a drag runs');
});

test('a disabled edge ignores the pointer and the keys; a drag that gets disabled is cancelled', (t) => {
  const f = fixture(t, { enabled: true });
  f.state.enabled = false;
  f.pointer('pointerdown', 100); f.pointer('pointermove', 150); f.pointer('pointerup', 150);
  f.key('ArrowRight'); f.key('Home');
  assert.deepEqual(f.state.calls, []);
  assert.equal(f.node.hasAttribute('data-resizing'), false);
  f.state.enabled = true;
  f.pointer('pointerdown', 100); f.pointer('pointermove', 120);
  f.state.enabled = false;
  f.pointer('pointermove', 150);
  assert.equal(f.state.width, 300, 'the start width is back');
  assert.deepEqual(f.commits(), []);
});

test('dispose cancels a drag, removes the edge and its listeners, and can be called twice', (t) => {
  const f = fixture(t);
  f.pointer('pointerdown', 100); f.pointer('pointermove', 130);
  f.grip.dispose();
  assert.equal(f.state.width, 300, 'a drag in progress is cancelled');
  assert.equal(f.node.isConnected, false);
  f.state.calls.length = 0;
  f.pointer('pointerdown', 100); f.pointer('pointermove', 130); f.key('ArrowRight'); f.key('Home');
  assert.deepEqual(f.state.calls, [], 'the listeners are gone');
  assert.doesNotThrow(() => f.grip.dispose());
});

test('hideHtml is the list head\'s "Hide the list" button', () => {
  const html = rail.hideHtml();
  assert.match(html, /<button\b/);
  assert.match(html, /aria-label="Hide the list"/);
  assert.match(html, /title="Hide the list"/);
  assert.match(html, /data-team-tab-action="list-hide"/);
  assert.doesNotMatch(html, /status-dot/);
});

test('showHtml is empty while the list is shown; hidden, it is "Show the list", with the amber dot and a count while approvals wait', (t) => {
  storage(t);
  assert.equal(rail.showHtml(TEAM), '');
  prefs.write(TEAM, { hidden: true });
  const view = (html) => { const el = new JSDOM(html).window.document.querySelector('button'); return el ? { name: el.getAttribute('aria-label'), title: el.getAttribute('title'), action: el.getAttribute('data-team-tab-action'), dots: el.querySelectorAll('.status-dot--pending').length } : null; };
  assert.deepEqual(view(rail.showHtml(TEAM)), { name: 'Show the list', title: 'Show the list', action: 'list-show', dots: 0 });
  assert.equal(rail.setWaiting(TEAM, 1), true);
  assert.deepEqual(view(rail.showHtml(TEAM)), { name: 'Show the list, 1 approval waiting', title: 'Show the list', action: 'list-show', dots: 1 });
  assert.equal(rail.setWaiting(TEAM, 1), false, 'the same number is no change');
  assert.equal(rail.setWaiting(TEAM, 3), true);
  assert.deepEqual(view(rail.showHtml(TEAM)), { name: 'Show the list, 3 approvals waiting', title: 'Show the list', action: 'list-show', dots: 1 });
  assert.equal(rail.waitingOf(TEAM), 3);
  assert.equal(rail.setWaiting(TEAM, 0), true);
  assert.equal(rail.waitingOf(TEAM), 0);
  assert.equal(rail.setWaiting(TEAM, -2), false, 'a bad count reads as none');
  prefs.write(TEAM, { hidden: false });
  assert.equal(rail.showHtml(TEAM), '', 'shown again: no button');
});

test('the Team tab shell: applyWidths sets what was kept and leaves the default to the stylesheet; the side edge widens toward the start, saves, and Home gives the width back', (t) => {
  storage(t);
  const dom = new JSDOM('<div id="shell"><nav id="list"></nav><aside id="side"></aside></div>');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const shell = doc.getElementById('shell');
  const side = doc.getElementById('side');
  let shown = true;
  let width = 400;
  side.getBoundingClientRect = () => ({ width });
  const vars = () => [shell.style.getPropertyValue('--team-list-w'), shell.style.getPropertyValue('--team-side-w')];
  rail.applyWidths(shell, TEAM);
  assert.deepEqual([vars(), shell.getAttribute('style')], [['', ''], null], 'nothing kept: no inline style at all');
  prefs.write(TEAM, { width: 340, side: 500 });
  rail.applyWidths(shell, TEAM);
  assert.deepEqual(vars(), ['340px', '500px']);
  const list = rail.listGrip(shell, TEAM, doc.getElementById('list'));
  const grip = rail.sideGrip({ shell, host: shell, teamId: TEAM, column: () => (shown ? side : null) });
  t.after(() => { list.dispose(); grip.dispose(); });
  assert.deepEqual([list.element.getAttribute('aria-label'), list.element.getAttribute('aria-controls'), list.element.getAttribute('aria-valuemax')], ['Resize the list', 'list', '420']);
  assert.deepEqual([grip.element.getAttribute('aria-label'), grip.element.getAttribute('data-side'), grip.element.getAttribute('aria-valuemin'), grip.element.getAttribute('aria-valuemax')], ['Resize this panel', 'end', '320', '640']);
  const key = (el, name) => el.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: name, cancelable: true }));
  key(grip.element, 'ArrowLeft');
  assert.deepEqual([vars()[1], prefs.read(TEAM).side], ['416px', 416], 'toward the start is wider for a column at the end');
  width = 9000;
  key(grip.element, 'ArrowLeft');
  assert.deepEqual([vars()[1], prefs.read(TEAM).side], ['640px', 640], 'clamped');
  key(grip.element, 'Home');
  assert.deepEqual([vars()[1], prefs.read(TEAM).side], ['', 0], 'Home: the column goes back to its own width');
  // A drag that is cancelled puts back what was set before it (here: nothing), never the width it measured.
  width = 400;
  const pointer = (type, x) => { const event = new dom.window.Event(type, { cancelable: true }); Object.assign(event, { button: 0, clientX: x, pointerId: 1 }); grip.element.dispatchEvent(event); };
  pointer('pointerdown', 600);
  pointer('pointermove', 560);
  assert.equal(vars()[1], '440px', 'while it is dragged');
  key(grip.element, 'Escape');
  assert.deepEqual([vars()[1], prefs.read(TEAM).side], ['', 0], 'cancelled: the column keeps its own width');
  shown = false;
  key(grip.element, 'ArrowLeft');
  assert.deepEqual([vars()[1], prefs.read(TEAM).side], ['', 0], 'no column: the edge does nothing');
  key(list.element, 'Home');
  assert.deepEqual([vars()[0], prefs.read(TEAM).width], ['', 288], 'the list at its own width writes no style');
});
