'use strict';

/* Row 210 C4: the health popover's stable region shell (buildPopoverShell) and its in-place patcher
   (createPopoverPatcher / morphChildren): kept nodes, focus, folds, press guard, shell attributes. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const mod = require('../renderer/shell/renderer-health-pill-popover-patch.js');

const { REGIONS, buildPopoverShell, createPopoverPatcher, morphChildren } = mod;

const BASE = Object.freeze({ className: 'workbench-health-popover', tone: 'ok', ariaLabel: 'Engine health' });
const view = (regions = {}, extra = {}) => ({ ...BASE, ...extra, regions });
const bar = (width, legend) => '<section class="mem"><div class="mm-bar"><i class="mm-fill" style="width:' + width + '%"></i></div>'
  + '<div class="mm-legend">' + legend + '</div></section>';
const btn = (action, label, attrs = '') => '<button type="button" data-health-pill-action="' + action + '"' + attrs + '>' + label + '</button>';

function setup(regions, extra) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>', { pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  const first = view(regions, extra);
  const host = document.getElementById('host');
  host.innerHTML = buildPopoverShell(first);
  const node = host.firstElementChild;
  const patcher = createPopoverPatcher({ document, window });
  patcher.mount(node, first);
  const region = (name) => node.querySelector('[data-health-region="' + name + '"]');
  return { dom, window, document, node, patcher, region, first };
}

test('buildPopoverShell renders one wrapper per region in order, escaped attributes, fixed identity', () => {
  const html = buildPopoverShell({
    className: 'a"b', tone: 'x"y', ariaLabel: '<Engine> & "co"', regions: { head: '<b id="h">H</b>', tech: '<p>T</p>' },
  });
  const { document } = new JSDOM('<!doctype html><body></body>').window;
  document.body.innerHTML = html;
  const node = document.body.firstElementChild;
  assert.equal(node.getAttribute('class'), 'a"b');
  assert.equal(node.getAttribute('data-health-tone'), 'x"y');
  assert.equal(node.getAttribute('aria-label'), '<Engine> & "co"');
  assert.equal(node.id, 'workbenchHealthPopover');
  assert.equal(node.getAttribute('role'), 'dialog');
  assert.equal(node.getAttribute('tabindex'), '-1');
  const wrappers = Array.from(node.children);
  assert.deepEqual(wrappers.map((w) => w.getAttribute('data-health-region')), Array.from(REGIONS));
  assert.ok(wrappers.every((w) => w.className === 'workbench-health-popover-region'));
  assert.equal(node.querySelector('[data-health-region="head"]').innerHTML, '<b id="h">H</b>');
  assert.equal(node.querySelector('[data-health-region="tech"]').innerHTML, '<p>T</p>');
  assert.equal(node.querySelector('[data-health-region="memory"]').innerHTML, '');
  const fallback = buildPopoverShell({ ariaLabel: 'x', regions: {} });
  assert.match(fallback, /class="workbench-health-popover"/);
  assert.match(fallback, /data-health-tone="muted"/);
});

test('patching an identical view morphs nothing and keeps every element', () => {
  const regions = { head: '<span>One</span>', actions: btn('a', 'Go'), memory: bar(10, 'x'), tech: '<details><summary>T</summary><dl></dl></details>' };
  const { node, patcher } = setup(regions);
  const before = Array.from(node.querySelectorAll('*'));
  assert.deepEqual(patcher.patch(node, view(regions)), { morphed: [], held: [] });
  assert.deepEqual(Array.from(node.querySelectorAll('*')), before);
});

test('memory: the fill and legend keep their nodes while width and text change', () => {
  const { node, patcher, region } = setup({ memory: bar(10, '2 GB used') });
  const fill = node.querySelector('.mm-fill');
  const legend = node.querySelector('.mm-legend');
  const legendText = legend.firstChild;
  const result = patcher.patch(node, view({ memory: bar(60, '9 GB used') }));
  assert.deepEqual(result, { morphed: ['memory'], held: [] });
  assert.equal(node.querySelector('.mm-fill'), fill);
  assert.equal(fill.getAttribute('style'), 'width:60%');
  assert.equal(node.querySelector('.mm-legend'), legend);
  assert.equal(legend.textContent, '9 GB used');
  assert.equal(legend.firstChild, legendText);
  assert.ok(region('memory').contains(fill));
});

test('a busy-style change keeps the button element and its focus', () => {
  const { node, patcher, document } = setup({ actions: '<div>' + btn('load', 'Load') + '</div>' });
  const button = node.querySelector('button');
  button.focus();
  assert.equal(document.activeElement, button);
  patcher.patch(node, view({ actions: '<div>' + btn('load', 'Loading', ' disabled aria-busy="true"') + '</div>' }));
  assert.equal(node.querySelector('button'), button);
  assert.equal(button.textContent, 'Loading');
  assert.equal(button.disabled, true);
  assert.equal(button.getAttribute('aria-busy'), 'true');
  patcher.patch(node, view({ actions: '<div>' + btn('load', 'Load') + '</div>' }));
  assert.equal(button.disabled, false);
  assert.equal(button.hasAttribute('aria-busy'), false);
});

test('removing the focused button moves focus into the region, then to the shell', () => {
  const { node, patcher, document } = setup({ actions: '<div>' + btn('a', 'A') + btn('b', 'B') + '</div>' });
  node.querySelector('[data-health-pill-action="a"]').focus();
  // The focused button disappears: the first button of the same region takes focus.
  patcher.patch(node, view({ actions: '<div><span>x</span>' + btn('c', 'C') + '</div>' }));
  assert.notEqual(document.activeElement, document.body);
  assert.ok(node.querySelector('[data-health-region="actions"]').contains(document.activeElement));
  assert.equal(document.activeElement.tagName, 'BUTTON');
  assert.equal(document.activeElement.getAttribute('data-health-pill-action'), 'c');
  // The region empties: focus goes to the shell node.
  patcher.patch(node, view({ actions: '' }));
  assert.equal(document.activeElement, node);
});

test('removed focus returns to the same focus key elsewhere before falling back to the region', () => {
  const { node, patcher, document } = setup({ actions: btn('go', 'Go'), nav: '<nav>' + btn('x', 'X') + '</nav>' });
  node.querySelector('[data-health-pill-action="go"]').focus();
  patcher.patch(node, view({ actions: '', nav: '<nav>' + btn('go', 'Go') + '</nav>' }));
  assert.equal(document.activeElement.getAttribute('data-health-pill-action'), 'go');
  assert.ok(node.querySelector('[data-health-region="nav"]').contains(document.activeElement));
});

test('a closed details fold is held until it opens, then shows the pending markup', () => {
  const fold = (text) => '<details class="tech"><summary>Technical details</summary><dl class="grid"><dt>E</dt><dd>' + text + '</dd></dl></details>';
  const { node, patcher } = setup({ tech: fold('one') });
  const details = node.querySelector('details');
  const grid = node.querySelector('.grid');
  assert.deepEqual(patcher.patch(node, view({ tech: fold('two') })), { morphed: [], held: ['tech'] });
  assert.equal(node.querySelector('.grid'), grid);
  assert.equal(grid.textContent, 'Eone');
  details.open = true;
  details.dispatchEvent(new node.ownerDocument.defaultView.Event('toggle'));
  assert.equal(node.querySelector('.grid'), grid);
  assert.equal(grid.textContent, 'Etwo');
  assert.equal(details.open, true);
});

test('an open details fold keeps open when the markup lacks it and updates the grid', () => {
  const fold = (text, open = '') => '<details' + open + '><summary>T</summary><dl class="grid"><dd>' + text + '</dd></dl></details>';
  const { node, patcher } = setup({ tech: fold('one') });
  const details = node.querySelector('details');
  details.open = true;
  assert.deepEqual(patcher.patch(node, view({ tech: fold('two') })), { morphed: ['tech'], held: [] });
  assert.equal(node.querySelector('details'), details);
  assert.equal(details.open, true);
  assert.equal(node.querySelector('.grid').textContent, 'two');
  // A region that stops being a fold is patched even while closed.
  details.open = false;
  assert.deepEqual(patcher.patch(node, view({ tech: '<p>plain</p>' })), { morphed: ['tech'], held: [] });
  assert.equal(node.querySelector('[data-health-region="tech"]').innerHTML, '<p>plain</p>');
});

test('press guard holds a region while a control is pressed, lets the click through, then applies', async () => {
  const link = (action) => '<nav><a href="#" data-health-pill-action="' + action + '">Logs</a></nav>';
  const { node, patcher, window, document } = setup({ nav: link('open-logs') });
  const original = node.querySelector('a');
  const seen = [];
  node.addEventListener('click', (event) => {
    const target = event.target.closest('[data-health-pill-action]');
    seen.push(target && target.getAttribute('data-health-pill-action'));
  });
  original.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  const result = patcher.patch(node, view({ nav: '<nav><span>Logs gone</span></nav>' }));
  assert.deepEqual(result, { morphed: [], held: ['nav'] });
  assert.ok(node.contains(original));
  original.dispatchEvent(new window.Event('click', { bubbles: true }));
  assert.deepEqual(seen, ['open-logs']);
  document.dispatchEvent(new window.Event('pointerup', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(node.querySelector('a'), null);
  assert.equal(node.querySelector('[data-health-region="nav"]').textContent, 'Logs gone');
});

test('a secondary press holds nothing, and a release the document never sees ends the hold after 1.5 s', async (t) => {
  const { node, patcher, window } = setup({ actions: btn('unload-model', 'Unload') });
  const original = node.querySelector('button');
  original.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, button: 2 }));
  assert.deepEqual(patcher.patch(node, view({ actions: btn('load-default', 'Load default') })).held, [], 'a right-click is not a press');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  node.querySelector('button').dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
  assert.deepEqual(patcher.patch(node, view({ actions: btn('unload-model', 'Unload') })).held, ['actions']);
  t.mock.timers.tick(1500); // no pointerup: the safety release
  t.mock.timers.tick(1);
  assert.equal(node.querySelector('button').textContent, 'Unload', 'the held view lands');
});

test('a live number changes only its own characters, so a selection on the label beside it stays', () => {
  const { node, patcher, window, document } = setup({ tech: '<p>System CPU 12%</p>' });
  const text = node.querySelector('p').firstChild;
  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(text, 6); // "System"
  window.getSelection().addRange(range);
  patcher.patch(node, view({ tech: '<p>System CPU 64%</p>' }));
  assert.equal(node.querySelector('p').firstChild, text, 'the same text node');
  assert.equal(text.nodeValue, 'System CPU 64%');
  assert.equal(window.getSelection().toString(), 'System', 'the selection outside the changed digits is kept');
});

test('shell attributes follow the view; caller-owned attributes survive', () => {
  const { node, patcher } = setup({ head: 'h' });
  node.setAttribute('data-open', 'true');
  node.style.top = '12px';
  patcher.patch(node, view({ head: 'h' }, { className: 'workbench-health-popover workbench-health-popover--engine', tone: 'danger', ariaLabel: 'Engine failed' }));
  assert.equal(node.getAttribute('class'), 'workbench-health-popover workbench-health-popover--engine');
  assert.equal(node.getAttribute('data-health-tone'), 'danger');
  assert.equal(node.getAttribute('aria-label'), 'Engine failed');
  assert.equal(node.getAttribute('data-open'), 'true');
  assert.equal(node.style.top, '12px');
  assert.equal(node.id, 'workbenchHealthPopover');
  assert.equal(node.getAttribute('role'), 'dialog');
  assert.equal(node.getAttribute('tabindex'), '-1');
});

test('a region can go to empty and back; an unmounted node morphs every region', () => {
  const { node, patcher, dom } = setup({ head: '<b>H</b>' });
  assert.deepEqual(patcher.patch(node, view({})), { morphed: ['head'], held: [] });
  assert.equal(node.querySelector('[data-health-region="head"]').innerHTML, '');
  assert.deepEqual(patcher.patch(node, view({ head: '<b>H</b>' })), { morphed: ['head'], held: [] });
  assert.equal(node.querySelector('[data-health-region="head"]').innerHTML, '<b>H</b>');
  const { document } = dom.window;
  const host = document.createElement('div');
  host.innerHTML = buildPopoverShell(view({ head: 'old' }));
  const other = host.firstElementChild;
  document.body.appendChild(other);
  const result = patcher.patch(other, view({ head: 'new' }));
  assert.deepEqual(result.morphed, Array.from(REGIONS));
  assert.equal(other.querySelector('[data-health-region="head"]').innerHTML, 'new');
});

test('dispose removes the listeners: a press after dispose holds nothing', () => {
  const { node, patcher, window } = setup({ nav: '<nav><a href="#">L</a></nav>' });
  patcher.dispose();
  node.querySelector('a').dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  assert.deepEqual(patcher.patch(node, view({ nav: '<nav><b>B</b></nav>' })), { morphed: REGIONS.slice(), held: [] });
  assert.equal(node.querySelector('nav').innerHTML, '<b>B</b>');
});

test('morphChildren syncs attributes, text, extra nodes and removes surplus nodes', () => {
  const { document } = new JSDOM('<!doctype html><body></body>').window;
  const a = document.createElement('div');
  const b = document.createElement('div');
  a.innerHTML = '<p class="x" title="t">one</p><span>gone</span><em>E</em>';
  b.innerHTML = '<p class="y">two</p><strong>S</strong>';
  const p = a.firstElementChild;
  morphChildren(a, b);
  assert.equal(a.firstElementChild, p);
  assert.equal(p.getAttribute('class'), 'y');
  assert.equal(p.hasAttribute('title'), false);
  assert.equal(p.textContent, 'two');
  assert.equal(a.innerHTML, '<p class="y">two</p><strong>S</strong>');
});
