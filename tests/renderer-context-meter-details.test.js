'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const details = require('../renderer/chat/renderer-context-meter-details');

test('ring click dismisses tooltip state before opening the details popover', (t) => {
  const dom = new JSDOM('<div id="wrap"><button data-inv-chip="composer-context-ring"></button>'
    + '<div id="composerContextDetailsPopover" hidden></div></div>');
  const calls = [];
  global.inventory = {
    tooltip: {
      unpin() { calls.push('unpin'); },
      hide() { calls.push('hide'); },
    },
    popover: {
      toggle(popover) {
        calls.push('toggle');
        popover.hidden = false;
      },
    },
  };
  t.after(() => {
    details.dispose();
    delete global.inventory;
  });

  const ring = dom.window.document.querySelector('[data-inv-chip="composer-context-ring"]');
  assert.equal(details.handleClick({
    event: { target: ring },
    composerWrap: dom.window.document.getElementById('wrap'),
    state: { currentSessionId: 'session-1' },
  }), true);
  assert.deepEqual(calls, ['unpin', 'hide', 'toggle']);
});

test('short viewports place the popover above the trigger with a scrollable height', () => {
  const layout = details.computePopoverLayout(
    { top: 240, bottom: 272, right: 788 },
    { width: 320, height: 360 },
    { left: 0, top: 0, width: 800, height: 300 },
  );

  assert.deepEqual(layout, {
    left: 468,
    top: 12,
    maxHeight: 220,
    placeAbove: true,
  });
});

test('positionPopover applies viewport-clamped coordinates and internal scrolling', (t) => {
  const dom = new JSDOM('<div id="slot"><button id="ring"></button><div id="popover"></div></div>', {
    pretendToBeVisual: true,
  });
  const document = dom.window.document;
  const slot = document.getElementById('slot');
  const ring = document.getElementById('ring');
  const popover = document.getElementById('popover');
  Object.defineProperty(dom.window, 'innerWidth', { configurable: true, value: 800 });
  Object.defineProperty(dom.window, 'innerHeight', { configurable: true, value: 300 });
  Object.defineProperty(popover, 'offsetParent', { configurable: true, value: slot });
  slot.getBoundingClientRect = () => ({ left: 400, top: 200 });
  ring.getBoundingClientRect = () => ({ top: 240, bottom: 272, right: 788 });
  popover.getBoundingClientRect = () => ({ width: 320, height: 360 });
  t.after(() => details.dispose());

  assert.equal(details.positionPopover(popover, ring), true);
  assert.equal(popover.style.left, '68px');
  assert.equal(popover.style.top, '-188px');
  assert.equal(popover.style.maxHeight, '220px');
  assert.equal(popover.style.overflowY, 'auto');

  Object.defineProperty(dom.window, 'innerHeight', { configurable: true, value: 600 });
  dom.window.dispatchEvent(new dom.window.Event('resize'));
  assert.equal(popover.style.top, '80px', 'resize flips below when that side has more room');
  assert.equal(popover.style.maxHeight, '308px');

  details.dispose();
  Object.defineProperty(dom.window, 'innerHeight', { configurable: true, value: 200 });
  dom.window.dispatchEvent(new dom.window.Event('resize'));
  assert.equal(popover.style.top, '80px', 'dispose removes viewport repositioning');
});

test('opened from the collapsed composer\'s open settings list, the details cover the list; closed, today\'s placement returns', (t) => {
  const dom = new JSDOM('<div class="composer" data-toolbar-compact data-settings-open><div class="composer-settings-group" id="group">'
    + '<div class="composer-context-usage-slot"><button id="ring"></button><div id="popover"></div></div></div></div>', {
    pretendToBeVisual: true,
  });
  const document = dom.window.document;
  const composer = document.querySelector('.composer');
  const group = document.getElementById('group');
  const ring = document.getElementById('ring');
  const popover = document.getElementById('popover');
  Object.defineProperty(dom.window, 'innerWidth', { configurable: true, value: 800 });
  Object.defineProperty(dom.window, 'innerHeight', { configurable: true, value: 600 });
  // The open group is the positioned box (its slots are static), so it is the offsetParent.
  Object.defineProperty(popover, 'offsetParent', { configurable: true, value: group });
  group.getBoundingClientRect = () => ({ left: 480, right: 760, top: 340, bottom: 560, width: 280, height: 220 });
  ring.getBoundingClientRect = () => ({ top: 500, bottom: 520, right: 740 });
  popover.getBoundingClientRect = () => ({ width: 320, height: 180 });
  t.after(() => details.dispose());

  assert.equal(details.positionPopover(popover, ring), true);
  assert.equal(popover.dataset.settingsCover, '1');
  assert.equal(popover.style.minWidth, '280px', 'at least as wide as the list');
  assert.equal(popover.style.minHeight, '220px', 'at least as tall as the list');
  // Bottom-end corner on the list's: viewport left 760 - 320 = 440, top 560 - 220 = 340; group-relative.
  assert.equal(popover.style.left, '-40px');
  assert.equal(popover.style.top, '0px');
  assert.equal(popover.style.right, 'auto');
  assert.equal(popover.style.bottom, 'auto');
  assert.equal(popover.style.maxHeight, '576px', 'the viewport less both margins');
  assert.equal(popover.style.overflowY, 'auto');

  composer.removeAttribute('data-settings-open');
  assert.equal(details.positionPopover(popover, ring), true);
  assert.equal(popover.dataset.settingsCover, undefined, 'the next ordinary placement clears the cover');
  assert.equal(popover.style.minWidth, '');
  assert.equal(popover.style.minHeight, '');
  // Today's layout: above the ring, right-aligned to it (740 - 320 = 420), group-relative.
  assert.equal(popover.style.left, '-60px');
  assert.equal(popover.style.top, String(500 - 8 - 180 - 340) + 'px');
});

// Row 230 C6: in the Chat room the ring routes to Session > Context (no popover, no preview request); docked panes,
// and a chat room that cannot show the Session column, get the three-line glance.
const contextPreview = require('../renderer/chat/renderer-context-preview');
const usageUtils = require('../renderer/chat/renderer-context-usage-utils');

const SID = 'glance-session';
const ESTIMATE = Object.freeze({
  status: 'estimated', scope: 'next_send', measurement: 'estimated',
  used_tokens: 288000, capacity_tokens: 400000, available_tokens: 112000, compact_at_tokens: 340000, compact_at_reason: 'setting',
  breakdown: Object.freeze({ messages: 200000, system_prompt: 88000 }), sampled_at: '2026-12-09T10:00:00.000Z',
});

// The hosted Session column's rail, as far as the ring reads it: the Context head, folded or open.
const RAIL = '<aside class="session-rail"><button id="contextHead" type="button" data-rail-section="context" aria-expanded="false">Context</button></aside>';

function mountRing(t, { room, controller, rail, hosted = true, compact = true }) {
  const html = room === 'chat'
    ? `<div id="chatView"><div class="chat-pane" data-session-rail="${hosted ? 'hosted' : 'hidden'}"><div id="wrap"><div id="slot"></div></div></div></div>${RAIL}<button id="outside">outside</button>`
    : `<div class="ide-chat-dock-body" data-session-rail="hidden"><div id="wrap"><div id="slot"></div></div></div>${RAIL}<button id="outside">outside</button>`;
  const dom = new JSDOM(html, { pretendToBeVisual: true });
  const doc = dom.window.document;
  const calls = [];
  const addEventListener = doc.addEventListener.bind(doc);
  const removeEventListener = doc.removeEventListener.bind(doc);
  doc.addEventListener = (type, fn, options) => { doc.__live = (doc.__live || []).concat([[type, fn, options]]); addEventListener(type, fn, options); };
  doc.removeEventListener = (type, fn, options) => { doc.__live = (doc.__live || []).filter((entry) => !(entry[0] === type && entry[1] === fn)); removeEventListener(type, fn, options); };
  global.inventory = {
    chip: require('../renderer/inventory/chip'),
    popover: require('../renderer/inventory/popover'),
    actionButton: require('../renderer/inventory/action-button'),
    tooltip: { unpin() { calls.push('unpin'); }, hide() { calls.push('hide'); } },
  };
  global.jennyShell = { chat: { getNextTurnContextSummary: () => { calls.push('preview-request'); return new Promise(() => {}); } } };
  if (controller) global.rendererChatWorkbenchController = controller(calls);
  if (rail) global.rendererSessionRail = rail(calls);
  const contextHead = doc.getElementById('contextHead');
  contextHead.scrollIntoView = () => calls.push('scroll');
  contextHead.addEventListener('click', () => { calls.push('toggle-head'); contextHead.setAttribute('aria-expanded', 'true'); });
  contextPreview.resetForTests();
  usageUtils.clearAllUsage();
  contextPreview.remember(SID, ESTIMATE);
  t.after(() => {
    details.dispose();
    delete global.inventory;
    delete global.jennyShell;
    delete global.rendererChatWorkbenchController;
    delete global.rendererSessionRail;
    contextPreview.resetForTests();
    usageUtils.clearAllUsage();
  });
  const slot = doc.getElementById('slot');
  const wrap = doc.getElementById('wrap');
  slot.innerHTML = usageUtils.renderContextUsage(SID, { autoCompactEnabled: true, manualCompactionEnabled: compact });
  const state = { currentSessionId: SID, attachments: { queued: [] }, compactionCoordinator: { invoke: (sid, options) => calls.push(['compact', sid, options.source]) } };
  wrap.addEventListener('click', (event) => details.handleClick({ event, composerWrap: wrap, state }));
  return { dom, doc, slot, wrap, calls, state, chip: doc.getElementById('composerContextRing'), popover: doc.getElementById('composerContextDetailsPopover'),
    listeners: () => (doc.__live || []).map((entry) => entry[0]).sort() };
}

const workbench = ({ visible = false, accepts = true } = {}) => (calls) => {
  let shown = visible;
  return {
    isMounted: () => true,
    isViewVisible: (id) => id === 'session' && shown,
    openView: (id, options) => { calls.push(['open', id, options && options.overlay]); if (accepts) shown = true; return accepts; },
  };
};
const sessionRail = () => (calls) => ({ syncHosts: () => calls.push('sync') });

test('Chat room: a ring click opens the Session column first, then Context; no popover, no preview request', (t) => {
  const h = mountRing(t, { room: 'chat', controller: workbench(), rail: sessionRail() });
  h.chip.click();
  assert.deepEqual(h.calls, ['unpin', 'hide', ['open', 'session', true], 'sync', 'toggle-head', 'scroll']);
  assert.equal(h.popover.hidden, true, 'no popover in the Chat room');
  assert.equal(h.doc.getElementById('contextHead').getAttribute('aria-expanded'), 'true', 'Context is expanded');
  assert.equal(h.doc.activeElement.id, 'contextHead', 'the Context head has the focus');
  assert.equal(h.calls.includes('preview-request'), false, 'the click makes no preview request');
  assert.equal(h.chip.tagName, 'BUTTON', 'a native button: Enter and Space click it');
});

test('Chat room, Session column already open: Context is revealed without opening it again', (t) => {
  const h = mountRing(t, { room: 'chat', controller: workbench({ visible: true }), rail: sessionRail() });
  h.chip.click();
  assert.deepEqual(h.calls, ['unpin', 'hide', 'sync', 'toggle-head', 'scroll']);
  assert.equal(h.popover.hidden, true);
  h.doc.getElementById('outside').focus();
  h.calls.length = 0;
  h.chip.click();
  assert.deepEqual(h.calls, ['unpin', 'hide', 'sync', 'scroll'], 'Context already open: no toggle, the head still takes the focus');
  assert.equal(h.doc.activeElement.id, 'contextHead');
});

test('docked pane: a ring click opens the three-line glance, not the Session column', (t) => {
  const h = mountRing(t, { room: 'docked', controller: workbench(), rail: sessionRail() });
  h.chip.click();
  assert.equal(h.calls.some((call) => Array.isArray(call) && call[0] === 'open') || h.calls.includes('toggle-head'), false);
  assert.equal(h.calls.includes('preview-request'), false, 'the glance reads what the ring already has');
  assert.equal(h.popover.hidden, false);
  assert.ok(h.popover.classList.contains('inv-context-glance'));
  assert.equal(h.popover.querySelector('.inv-context-details-percent').textContent, '72%');
  assert.equal(h.popover.querySelector('.inv-context-details-title').textContent, 'about 288k / 400k');
  assert.ok(h.popover.querySelector('.session-context-meter .session-context-marker'), 'the bar carries the tick');
  assert.equal(h.popover.querySelector('.inv-context-details-note').textContent, 'Compacts at 340k');
  const compact = h.popover.querySelector('[data-action="context-meter-compact"]');
  assert.equal(compact.textContent.trim(), 'Compact now');
  assert.equal(h.popover.querySelector('.session-context-table, .inv-context-details-spend, .inv-context-glance-link'), null, 'no table, no spend, no link');
  compact.click();
  assert.deepEqual(h.calls.at(-1), ['compact', SID, 'meter']);
});

test('Chat room that cannot show the Session column falls back to the glance', (t) => {
  const refused = mountRing(t, { room: 'chat', controller: workbench({ accepts: false }), rail: sessionRail() });
  refused.chip.click();
  assert.equal(refused.popover.hidden, false, 'the workbench refused the column');
  const missing = mountRing(t, { room: 'chat', controller: null, rail: null });
  missing.chip.click();
  assert.equal(missing.popover.hidden, false, 'no workbench at all');
  const other = mountRing(t, { room: 'chat', controller: workbench(), rail: sessionRail(), hosted: false });
  other.chip.click();
  assert.equal(other.popover.hidden, false, 'another pane\'s rail is the hosted one: this ring never opens its column');
  assert.equal(other.calls.some((call) => Array.isArray(call) && call[0] === 'open'), false);
});

test('glance: Escape closes it and returns focus to the ring; the listeners are gone', (t) => {
  const h = mountRing(t, { room: 'docked' });
  const before = h.listeners();
  h.chip.click();
  assert.notDeepEqual(h.listeners(), before, 'open: the glance listens for Escape and an outside click');
  h.doc.activeElement.dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(h.popover.hidden, true);
  assert.equal(h.doc.activeElement, h.chip);
  assert.deepEqual(h.listeners(), before, 'closed: nothing left on the document');
});

test('glance: an outside click closes it, leaves focus where the click put it, and leaves no listener', (t) => {
  const h = mountRing(t, { room: 'docked' });
  const before = h.listeners();
  h.chip.click();
  const outside = h.doc.getElementById('outside');
  outside.focus(); // a real click focuses its target on mousedown, before the click event
  outside.click();
  assert.equal(h.popover.hidden, true);
  assert.equal(h.doc.activeElement, outside, 'clicking into another control does not bounce focus to the ring');
  assert.deepEqual(h.listeners(), before);
  h.chip.click();
  h.chip.click();
  assert.equal(h.popover.hidden, true, 'the ring toggles it');
  assert.deepEqual(h.listeners(), before, 'toggling closed leaves no listener either');
});

test('glance: dispose removes the listeners of an open glance', (t) => {
  const h = mountRing(t, { room: 'docked' });
  const before = h.listeners();
  h.chip.click();
  details.dispose();
  assert.deepEqual(h.listeners(), before);
});

test('no output carries the retired scope note, the popover table or the popover spend block', (t) => {
  const h = mountRing(t, { room: 'docked' });
  assert.equal(h.slot.innerHTML.includes('data-next-turn-context-summary'), false);
  assert.doesNotMatch(h.slot.textContent, /Automatic narrowing|compacted snapshot|Next-turn estimate/);
  assert.equal(h.slot.querySelector('.session-context-table, .inv-context-details-spend, .inv-context-details-line'), null);
  assert.equal(typeof details.loadPreview, 'undefined', 'the popover preview fetch is gone');
  assert.equal(typeof details.formatSummary, 'undefined');
});

test('glance without a compact point or manual compaction names no point and offers no button', (t) => {
  contextPreview.resetForTests();
  const h = mountRing(t, { room: 'docked', compact: false });
  contextPreview.remember(SID, { ...ESTIMATE, compact_at_tokens: null });
  h.slot.innerHTML = usageUtils.renderContextUsage(SID, { autoCompactEnabled: true, manualCompactionEnabled: false });
  const popover = h.doc.getElementById('composerContextDetailsPopover');
  assert.equal(popover.querySelector('.inv-context-details-note'), null);
  assert.equal(popover.querySelector('[data-action="context-meter-compact"]'), null);
});
