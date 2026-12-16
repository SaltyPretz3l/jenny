'use strict';

// Row 250: a host that rewrites a segmented group in its own change handler keeps the slide going; select()
// watches for the redraw for the slide's length. The core fill cases live in renderer-inventory-segmented-control.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const segmentedControl = require('../renderer/inventory/segmented-control');

const OPTIONS = [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }, { value: 'c', label: 'Gamma' }];
const BOXES = { a: [2, 60], b: [62, 90], c: [152, 46] };
const markup = (value, id = 'view') => segmentedControl({ id, ariaLabel: 'View mode', value, options: OPTIONS });
const settle = () => new Promise((resolve) => setImmediate(resolve)); // MutationObserver callbacks are microtasks

// JSDOM does no layout: give each option a fixed box so the fill has bounds to follow.
function lay(group) {
  Object.defineProperty(group, 'clientWidth', { configurable: true, get: () => 200 });
  for (const [value, [left, width]] of Object.entries(BOXES)) {
    const option = group.querySelector(`[data-value="${value}"]`);
    for (const [prop, number] of [['offsetLeft', left], ['offsetWidth', width], ['offsetTop', 2], ['offsetHeight', 24]]) {
      Object.defineProperty(option, prop, { configurable: true, get: () => number });
    }
  }
  return group;
}

// A host that redraws the group from fresh markup on every change, as the Team project page and the task rail do.
function page(value = 'a', { redraw = true } = {}) {
  const dom = new JSDOM(`<!doctype html><html><body><div id="root">${markup(value)}</div></body></html>`, { pretendToBeVisual: true });
  const root = dom.window.document.getElementById('root');
  if (redraw) {
    root.addEventListener('inv-segmented-change', (event) => {
      root.innerHTML = markup(event.detail.value);
      lay(root.querySelector('.inv-segmented'));
    });
  }
  segmentedControl.initSegmentedHandlers(root);
  return { dom, root, group: lay(root.querySelector('.inv-segmented')) };
}

test('a group rewritten by its own change handler starts its fill where the old one was and slides on', async () => {
  const { root, group } = page('a');
  group.querySelector('[data-value="c"]').click();
  await settle();
  const fresh = root.querySelector('.inv-segmented');
  assert.notEqual(fresh, group, 'the host did replace the group');
  const fill = fresh.querySelector('.inv-segmented-fill');
  assert.ok(fill, 'the rewritten group has a fill, not the option painting itself');
  assert.ok(fresh.classList.contains('inv-segmented--fill'));
  assert.equal(fill.style.transform, 'translate(152px, 2px)', 'it ends under the new selection');
  assert.equal(fill.style.width, '46px');
  assert.equal(fill.style.transition, '', 'the move animates (the start was placed without one)');
});

test('a group left in place keeps its own slide and gains no second fill', async () => {
  const { group } = page('a', { redraw: false });
  group.querySelector('[data-value="b"]').click();
  const fill = group.querySelector('.inv-segmented-fill');
  await settle();
  assert.deepEqual([...group.querySelectorAll('.inv-segmented-fill')], [fill]);
  assert.equal(fill.style.transform, 'translate(62px, 2px)');
});

test('the watch ends with the slide: a later redraw of the same group is left to paint its own selection', async () => {
  const { root, group } = page('a', { redraw: false });
  group.querySelector('[data-value="b"]').click();
  await new Promise((resolve) => setTimeout(resolve, 260));
  root.innerHTML = markup('b');
  lay(root.querySelector('.inv-segmented'));
  await settle();
  assert.equal(root.querySelector('.inv-segmented-fill'), null);
});

test('sync() (a programmatic restore) arms no watch', async () => {
  const { root, group } = page('a', { redraw: false });
  segmentedControl.sync(group, 'b');
  root.innerHTML = markup('b');
  lay(root.querySelector('.inv-segmented'));
  await settle();
  assert.equal(root.querySelector('.inv-segmented-fill'), null);
});

test('an option icon is trusted markup drawn before the label and hidden from readers', () => {
  const html = segmentedControl({ id: 'mode', ariaLabel: 'Mode', value: 'a', options: [
    { value: 'a', label: 'Ask <b>', iconHtml: '<svg data-probe="1"></svg>' }, { value: 'b', label: 'Plan' }] });
  const { document } = new JSDOM(`<!doctype html><body>${html}</body>`).window;
  const [first, second] = document.querySelectorAll('.inv-segmented-option');
  assert.equal(first.firstElementChild.className, 'inv-segmented-icon');
  assert.equal(first.firstElementChild.getAttribute('aria-hidden'), 'true');
  assert.ok(first.querySelector('.inv-segmented-icon svg[data-probe="1"]'));
  assert.equal(first.querySelector('.inv-segmented-option-label').textContent, 'Ask <b>', 'the label stays escaped text');
  assert.equal(second.querySelector('.inv-segmented-icon'), null);
});

test('handlers on a host inside document move one key once', () => {
  const html = segmentedControl({ id: 'nest', ariaLabel: 'Nest', value: 'a', options: [
    { value: 'a', label: 'A' }, { value: 'b', label: 'B' }, { value: 'c', label: 'C' }] });
  const { window } = new JSDOM(`<!doctype html><body><div id="host">${html}</div></body>`);
  const { document } = window;
  const host = document.getElementById('host');
  segmentedControl.initSegmentedHandlers(document);
  const uninstall = segmentedControl.initSegmentedHandlers(host);
  const seen = [];
  document.addEventListener('inv-segmented-change', (event) => seen.push(event.detail.value));
  const first = host.querySelector('[data-value="a"]');
  first.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  assert.deepEqual(seen, ['b']);
  host.querySelector('[data-value="c"]').click();
  assert.deepEqual(seen, ['b', 'c']);
  uninstall();
  assert.equal(host.__invSegmentedHandlersInstalled, false);
});
