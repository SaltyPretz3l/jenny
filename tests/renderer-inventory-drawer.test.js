'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createDrawer } = require('../renderer/inventory/drawer');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

test('drawer traps focus, closes on Escape, restores focus, and disposes its host', () => {
  const dom = new JSDOM('<!doctype html><body><button id="origin">Open</button></body>',
    { pretendToBeVisual: true });
  const documentRef = dom.window.document;
  const origin = documentRef.getElementById('origin');
  origin.focus();
  const drawer = createDrawer({ documentRef, id: 'testDrawer' });
  assert.equal(drawer.open({ title: 'Details', bodyHtml: '<button id="first">First</button><details><summary id="last">Last</summary></details>',
    restoreFocusTo: origin }), true);
  assert.equal(documentRef.activeElement.getAttribute('aria-label'), 'Close details');
  assert.equal(documentRef.activeElement.getAttribute('title'), 'Close details');
  documentRef.getElementById('last').focus();
  documentRef.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true,
    cancelable: true }));
  assert.equal(documentRef.activeElement.getAttribute('aria-label'), 'Close details');
  documentRef.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true,
    cancelable: true }));
  assert.equal(drawer.isOpen(), false);
  assert.equal(documentRef.activeElement, origin);
  drawer.dispose();
  assert.equal(documentRef.getElementById('testDrawer'), null);
});

test('drawer integrates with the overlay manager close contract', () => {
  const dom = new JSDOM('<!doctype html><body><button id="origin">Open</button></body>',
    { pretendToBeVisual: true });
  const calls = [];
  let requestClose;
  const overlayManager = { open(config) { calls.push(['open', config.id]); requestClose = config.onRequestClose;
    return true; }, close(id) { calls.push(['close', id]); } };
  const drawer = createDrawer({ documentRef: dom.window.document, overlayManager, id: 'managedDrawer' });
  drawer.open({ title: 'Managed', bodyHtml: '<p>Body</p>',
    restoreFocusTo: dom.window.document.getElementById('origin') });
  assert.deepEqual(calls, [['open', 'managedDrawer']]);
  requestClose();
  assert.deepEqual(calls, [['open', 'managedDrawer'], ['close', 'managedDrawer']]);
  drawer.dispose();
});

// Scoped to the drawer's own sheet.
const drawerCss = () => loadCascade({ sheets: ['renderer/inventory/inventory-drawer.css'] });

test('the drawer panel starts below the title bar, clear of the window controls that stack above it', () => {
  const css = drawerCss();
  assertDeclares(css, '.inv-drawer-panel', {
    'margin-top': 'var(--titlebar-height, 0px)',
    height: 'calc(100% - var(--titlebar-height, 0px))',
  });
  // the scrim leaves the title bar evenly undimmed instead of dimming only its left part
  assertDeclares(css, '.inv-drawer-scrim', { 'margin-top': 'var(--titlebar-height, 0px)' });
  // the drawer stays below the window controls tier this offset accounts for
  assertDeclares(css, '.inv-drawer-host', { 'z-index': 'calc(var(--z-popover) - 1)' });
});

test('drawer content never widens the panel: one shrinkable column and no sideways scroll', () => {
  const css = drawerCss();
  // an implicit auto track grows to the widest unwrapped line
  assertDeclares(css, '.inv-drawer-body', { 'grid-template-columns': 'minmax(0, 1fr)' });
  // the panel scrolls down only
  assertDeclares(css, '.inv-drawer-panel', { overflow: 'hidden auto' });
});

test('API provider model rows wrap their details under the ID instead of one wide line', () => {
  const css = loadCascade();
  assertDeclares(css, '.api-providers-model', { 'grid-template-columns': 'auto minmax(0, 1fr)' });
  assertDeclares(css, '.api-providers-model-meta', { 'grid-column': '2' });
  // one unwrapped details line pushed the drawer past its panel
  const unwrapped = css.rulesFor('.api-providers-model-meta').flatMap((rule) => rule.declarations).filter(([, value]) => /nowrap/.test(value));
  assert.deepEqual(unwrapped, []);
  assertDeclares(css, '.api-providers-models-foot', { 'flex-wrap': 'wrap' });
});

test('closeAll shuts every open drawer and leaves a closed one alone', () => {
  const { closeAll } = require('../renderer/inventory/drawer');
  const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true });
  let closes = 0;
  const make = (id) => createDrawer({ documentRef: dom.window.document, id, onClose: () => { closes += 1; } });
  const first = make('firstDrawer');
  const second = make('secondDrawer');
  first.open({ title: 'A' });
  second.open({ title: 'B' });
  closeAll();
  assert.equal(first.isOpen(), false);
  assert.equal(second.isOpen(), false);
  assert.equal(closes, 2);
  closeAll();
  assert.equal(closes, 2);
});
