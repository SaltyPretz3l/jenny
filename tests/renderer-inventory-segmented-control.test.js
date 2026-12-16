const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const segmentedControl = require('../renderer/inventory/segmented-control');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const TWO_OPTIONS = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta' },
];

const THREE_OPTIONS = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta' },
  { value: 'c', label: 'Gamma' },
];

/* ── Rendering ── */

test('segmentedControl renders a radiogroup with one aria-checked=true and roving tabindex', () => {
  const html = segmentedControl({ id: 'view', ariaLabel: 'View mode', value: 'b', options: THREE_OPTIONS });
  assert.ok(html.includes('role="radiogroup"'));
  assert.ok(html.includes('data-inv-segmented="view"'));
  assert.ok(html.includes('aria-label="View mode"'));

  const dom = new JSDOM(`<div>${html}</div>`);
  const options = [...dom.window.document.querySelectorAll('[role="radio"]')];
  assert.equal(options.length, 3);

  const checked = options.filter((el) => el.getAttribute('aria-checked') === 'true');
  assert.equal(checked.length, 1, 'exactly one option is checked');
  assert.equal(checked[0].getAttribute('data-value'), 'b');
  assert.ok(checked[0].classList.contains('inv-segmented-option--on'));
  assert.equal(checked[0].getAttribute('tabindex'), '0');

  const others = options.filter((el) => el.getAttribute('data-value') !== 'b');
  for (const el of others) {
    assert.equal(el.getAttribute('aria-checked'), 'false');
    assert.equal(el.getAttribute('tabindex'), '-1');
  }
});

test('segmentedControl only sets a title attribute for an explicit escaped tooltip', () => {
  const html = segmentedControl({
    value: 'a',
    options: [
      { value: 'a', label: 'A very long option label that might overflow' },
      { value: 'b', label: 'Short', tooltip: 'Short & "helpful"' },
    ],
  });
  const dom = new JSDOM(`<div>${html}</div>`);
  const options = [...dom.window.document.querySelectorAll('[role="radio"]')];
  assert.equal(options[0].hasAttribute('title'), false);
  assert.equal(options[1].getAttribute('title'), 'Short & "helpful"');
});

test('segmentedControl marks the disabled group and disabled option', () => {
  const html = segmentedControl({
    value: 'a',
    disabled: true,
    options: [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B', disabled: true },
    ],
  });
  assert.ok(html.includes('inv-segmented--disabled'));
  const dom = new JSDOM(`<div>${html}</div>`);
  const disabledOption = dom.window.document.querySelector('[data-value="b"]');
  assert.equal(disabledOption.disabled, true);
  assert.equal(disabledOption.getAttribute('aria-disabled'), 'true');
});

test('segmentedControl closed-enum guard: fewer than 2 or more than 4 options renders nothing', () => {
  assert.equal(segmentedControl({ value: 'a', options: [{ value: 'a', label: 'A' }] }), '');
  assert.equal(segmentedControl({ value: 'a', options: [] }), '');
  const fiveOptions = [1, 2, 3, 4, 5].map((n) => ({ value: String(n), label: 'Opt ' + n }));
  assert.equal(segmentedControl({ value: '1', options: fiveOptions }), '');
});

test('segmentedControl maxOptions opts into up to 7 options and is capped there', () => {
  const make = (count) => Array.from({ length: count }, (_, index) => ({ value: String(index + 1), label: 'Opt ' + (index + 1) }));
  const countOptions = (html) => (html.match(/role="radio"/g) || []).length;
  assert.equal(countOptions(segmentedControl({ value: '1', maxOptions: 6, options: make(6) })), 6);
  assert.equal(segmentedControl({ value: '1', options: make(5) }), '', 'without maxOptions five still renders nothing');
  assert.equal(segmentedControl({ value: '1', options: make(6) }), '');
  assert.equal(countOptions(segmentedControl({ value: '1', maxOptions: 9, options: make(7) })), 7);
  assert.equal(segmentedControl({ value: '1', maxOptions: 9, options: make(8) }), '', 'maxOptions is capped at 7');
  assert.equal(segmentedControl({ value: '1', maxOptions: 2, options: make(4) }) === '', false, 'maxOptions never lowers the default ceiling of 4');
});

test('an option count is drawn after its label, hidden from readers; ariaLabel names the option; 0 and junk draw nothing', () => {
  const html = segmentedControl({ value: 'a', options: [{ value: 'a', label: 'Alpha' },
    { value: 'b', label: 'Beta', count: 2, ariaLabel: 'Beta, 2 requests wait' }, { value: 'c', label: 'Gamma', count: 0 }] });
  const doc = new JSDOM('<div>' + html + '</div>').window.document;
  const [a, b, c] = doc.querySelectorAll('.inv-segmented-option');
  assert.equal(b.querySelector('.inv-segmented-count').textContent, '2');
  assert.equal(b.querySelector('.inv-segmented-count').getAttribute('aria-hidden'), 'true');
  assert.equal(b.querySelector('.inv-segmented-option-label').nextElementSibling.className, 'inv-segmented-count');
  assert.equal(b.getAttribute('aria-label'), 'Beta, 2 requests wait');
  assert.equal(c.querySelector('.inv-segmented-count'), null);
  assert.equal(a.hasAttribute('aria-label'), false);
  for (const count of [-1, 1.5, '3', NaN]) {
    assert.doesNotMatch(segmentedControl({ value: 'a', options: [{ value: 'a', label: 'A', count }, { value: 'b', label: 'B' }] }), /inv-segmented-count/);
  }
});

test('segmentedControl accepts the boundary sizes 2 and 4', () => {
  assert.notEqual(segmentedControl({ value: 'a', options: TWO_OPTIONS }), '');
  const fourOptions = [1, 2, 3, 4].map((n) => ({ value: String(n), label: 'Opt ' + n }));
  assert.notEqual(segmentedControl({ value: '1', options: fourOptions }), '');
});

/* ── select() imperative helper ── */

function buildDom(options, value) {
  const html = segmentedControl({ id: 'view', ariaLabel: 'View mode', value, options });
  const dom = new JSDOM(`<!doctype html><html><body><div id="root">${html}</div></body></html>`, { pretendToBeVisual: true });
  const { document } = dom.window;
  return { dom, document, group: document.querySelector('.inv-segmented') };
}

test('value matching a disabled option: stays checked, but the tab stop moves to the first enabled option', () => {
  const html = segmentedControl({
    id: 'view',
    value: 'b',
    options: [
      { value: 'a', label: 'Alpha' },
      { value: 'b', label: 'Beta', disabled: true },
      { value: 'c', label: 'Gamma' },
    ],
  });
  const dom = new JSDOM(`<div>${html}</div>`);
  const options = [...dom.window.document.querySelectorAll('[role="radio"]')];
  const checked = options.filter((el) => el.getAttribute('aria-checked') === 'true');
  assert.equal(checked.length, 1);
  assert.equal(checked[0].getAttribute('data-value'), 'b');
  assert.equal(checked[0].getAttribute('tabindex'), '-1', 'disabled option must not hold the tab stop');
  const stops = options.filter((el) => el.getAttribute('tabindex') === '0');
  assert.equal(stops.length, 1, 'group keeps exactly one tab stop');
  assert.equal(stops[0].getAttribute('data-value'), 'a');
});

test('value matching nothing: no option is checked; first enabled option holds the tab stop', () => {
  const html = segmentedControl({ id: 'view', value: 'zzz', options: THREE_OPTIONS });
  const dom = new JSDOM(`<div>${html}</div>`);
  const options = [...dom.window.document.querySelectorAll('[role="radio"]')];
  assert.equal(options.filter((el) => el.getAttribute('aria-checked') === 'true').length, 0);
  assert.equal(options.filter((el) => el.classList.contains('inv-segmented-option--on')).length, 0);
  const stops = options.filter((el) => el.getAttribute('tabindex') === '0');
  assert.equal(stops.length, 1);
  assert.equal(stops[0].getAttribute('data-value'), 'a');
});

test('select() with an unknown or disabled value is a strict no-op (tab stops untouched)', () => {
  const html = segmentedControl({
    id: 'view',
    value: 'a',
    options: [
      { value: 'a', label: 'Alpha' },
      { value: 'b', label: 'Beta', disabled: true },
      { value: 'c', label: 'Gamma' },
    ],
  });
  const dom = new JSDOM(`<div>${html}</div>`);
  const group = dom.window.document.querySelector('.inv-segmented');
  const events = [];
  group.addEventListener('inv-segmented-change', (event) => events.push(event.detail));

  const before = [...group.querySelectorAll('[role="radio"]')].map((el) => el.outerHTML).join('');
  segmentedControl.select(group, 'zzz');
  segmentedControl.select(group, 'b');
  const after = [...group.querySelectorAll('[role="radio"]')].map((el) => el.outerHTML).join('');
  assert.equal(after, before, 'no attribute/class mutation on no-op selects');
  assert.deepEqual(events, [], 'no inv-segmented-change dispatched');
});

test('select() updates aria-checked/tabindex/--on classes and dispatches inv-segmented-change', () => {
  const { document, group } = buildDom(THREE_OPTIONS, 'a');
  const events = [];
  document.addEventListener('inv-segmented-change', (event) => events.push(event.detail));

  segmentedControl.select(group, 'c');

  const optC = group.querySelector('[data-value="c"]');
  const optA = group.querySelector('[data-value="a"]');
  assert.equal(optC.getAttribute('aria-checked'), 'true');
  assert.equal(optC.getAttribute('tabindex'), '0');
  assert.ok(optC.classList.contains('inv-segmented-option--on'));
  assert.equal(optA.getAttribute('aria-checked'), 'false');
  assert.equal(optA.getAttribute('tabindex'), '-1');
  assert.ok(!optA.classList.contains('inv-segmented-option--on'));

  assert.deepEqual(events, [{ id: 'view', value: 'c' }]);
});

/* ── initSegmentedHandlers: click ── */

test('initSegmentedHandlers: click on an enabled option selects it', () => {
  const { document, group } = buildDom(THREE_OPTIONS, 'a');
  segmentedControl.initSegmentedHandlers(document);

  const optB = group.querySelector('[data-value="b"]');
  optB.dispatchEvent(new document.defaultView.MouseEvent('click', { bubbles: true }));

  assert.equal(optB.getAttribute('aria-checked'), 'true');
});

test('initSegmentedHandlers: re-clicking the already-selected option does not re-fire inv-segmented-change', () => {
  const { document, group } = buildDom(THREE_OPTIONS, 'a');
  segmentedControl.initSegmentedHandlers(document);
  const events = [];
  document.addEventListener('inv-segmented-change', (event) => events.push(event.detail));

  const optA = group.querySelector('[data-value="a"]');
  optA.dispatchEvent(new document.defaultView.MouseEvent('click', { bubbles: true }));

  assert.deepEqual(events, [], 'no redundant change event for an unchanged value');
  assert.equal(optA.getAttribute('aria-checked'), 'true', 'selection untouched');
});

test('initSegmentedHandlers: click on a disabled option is a no-op', () => {
  const html = segmentedControl({
    value: 'a',
    options: [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B', disabled: true },
    ],
  });
  const dom = new JSDOM(`<!doctype html><html><body><div id="root">${html}</div></body></html>`, { pretendToBeVisual: true });
  const { document } = dom.window;
  segmentedControl.initSegmentedHandlers(document);

  const optB = document.querySelector('[data-value="b"]');
  optB.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));

  assert.equal(optB.getAttribute('aria-checked'), 'false');
});

test('initSegmentedHandlers: click inside a disabled group is a no-op', () => {
  const html = segmentedControl({ value: 'a', disabled: true, options: TWO_OPTIONS });
  const dom = new JSDOM(`<!doctype html><html><body><div id="root">${html}</div></body></html>`, { pretendToBeVisual: true });
  const { document } = dom.window;
  segmentedControl.initSegmentedHandlers(document);

  const optB = document.querySelector('[data-value="b"]');
  optB.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));

  assert.equal(optB.getAttribute('aria-checked'), 'false');
});

/* ── initSegmentedHandlers: keyboard ── */

function dispatchKeydown(el, key) {
  const view = el.ownerDocument.defaultView;
  el.dispatchEvent(new view.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

test('ArrowRight moves selection and focus to the next option, wrapping at the end', () => {
  const { document, group } = buildDom(THREE_OPTIONS, 'c');
  segmentedControl.initSegmentedHandlers(document);

  const optC = group.querySelector('[data-value="c"]');
  optC.focus();
  dispatchKeydown(optC, 'ArrowRight');

  const optA = group.querySelector('[data-value="a"]');
  assert.equal(optA.getAttribute('aria-checked'), 'true', 'wraps from last to first');
  assert.equal(document.activeElement, optA, 'focus moved with selection');
});

test('ArrowDown and ArrowUp move like ArrowRight and ArrowLeft (radio group keys)', () => {
  const { document, group } = buildDom(THREE_OPTIONS, 'a');
  segmentedControl.initSegmentedHandlers(document);

  const optA = group.querySelector('[data-value="a"]');
  const optB = group.querySelector('[data-value="b"]');
  optA.focus();
  dispatchKeydown(optA, 'ArrowDown');
  assert.equal(optB.getAttribute('aria-checked'), 'true', 'Down selects the next option');
  assert.equal(document.activeElement, optB, 'focus moved with selection');
  dispatchKeydown(optB, 'ArrowUp');
  assert.equal(optA.getAttribute('aria-checked'), 'true', 'Up selects the previous option');
  assert.equal(document.activeElement, optA);
});

test('ArrowLeft moves selection and focus to the previous option, wrapping at the start', () => {
  const { document, group } = buildDom(THREE_OPTIONS, 'a');
  segmentedControl.initSegmentedHandlers(document);

  const optA = group.querySelector('[data-value="a"]');
  optA.focus();
  dispatchKeydown(optA, 'ArrowLeft');

  const optC = group.querySelector('[data-value="c"]');
  assert.equal(optC.getAttribute('aria-checked'), 'true', 'wraps from first to last');
  assert.equal(document.activeElement, optC);
});

test('Home and End jump to the first and last option', () => {
  const { document, group } = buildDom(THREE_OPTIONS, 'b');
  segmentedControl.initSegmentedHandlers(document);

  const optB = group.querySelector('[data-value="b"]');
  optB.focus();
  dispatchKeydown(optB, 'End');
  const optC = group.querySelector('[data-value="c"]');
  assert.equal(optC.getAttribute('aria-checked'), 'true');
  assert.equal(document.activeElement, optC);

  dispatchKeydown(optC, 'Home');
  const optA = group.querySelector('[data-value="a"]');
  assert.equal(optA.getAttribute('aria-checked'), 'true');
  assert.equal(document.activeElement, optA);
});

test('keyboard navigation skips disabled options', () => {
  const html = segmentedControl({
    value: 'a',
    options: [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B', disabled: true },
      { value: 'c', label: 'C' },
    ],
  });
  const dom = new JSDOM(`<!doctype html><html><body><div id="root">${html}</div></body></html>`, { pretendToBeVisual: true });
  const { document } = dom.window;
  segmentedControl.initSegmentedHandlers(document);

  const optA = document.querySelector('[data-value="a"]');
  optA.focus();
  dispatchKeydown(optA, 'ArrowRight');

  const optC = document.querySelector('[data-value="c"]');
  assert.equal(optC.getAttribute('aria-checked'), 'true', 'skipped the disabled middle option');
  assert.equal(document.activeElement, optC);
});

test('isComposing keydown is ignored', () => {
  const { document, group } = buildDom(THREE_OPTIONS, 'a');
  segmentedControl.initSegmentedHandlers(document);

  const optA = group.querySelector('[data-value="a"]');
  optA.focus();
  const view = document.defaultView;
  const event = new view.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
  Object.defineProperty(event, 'isComposing', { value: true });
  optA.dispatchEvent(event);

  assert.equal(optA.getAttribute('aria-checked'), 'true', 'selection unchanged during composition');
});

test('initSegmentedHandlers installs once per root', () => {
  const { document } = buildDom(THREE_OPTIONS, 'a');
  segmentedControl.initSegmentedHandlers(document);
  segmentedControl.initSegmentedHandlers(document);
  assert.equal(document.__invSegmentedHandlersInstalled, true);
});

/* ── Barrel wiring ── */

test('inventory barrel exposes segmentedControl with select/initSegmentedHandlers and installs handlers once', () => {
  const prevInventory = global.inventory;
  const prevDocument = global.document;
  const prevHandlersInstalled = global.__inventoryHandlersInstalled;
  const prevSegmented = global.inventorySegmentedControl;

  const dom = new JSDOM('<div></div>', { pretendToBeVisual: true });
  global.document = dom.window.document;
  global.__inventoryHandlersInstalled = false;
  global.inventorySegmentedControl = segmentedControl;

  delete require.cache[require.resolve('../renderer/inventory/index')];
  const inventory = require('../renderer/inventory/index');

  assert.equal(typeof inventory.segmentedControl, 'function', 'segmentedControl reachable via barrel');
  assert.equal(typeof inventory.segmentedControl.select, 'function');
  assert.equal(typeof inventory.segmentedControl.initSegmentedHandlers, 'function');
  assert.equal(dom.window.document.__invSegmentedHandlersInstalled, true, 'segmented delegation installed once');

  global.inventory = prevInventory;
  global.document = prevDocument;
  global.__inventoryHandlersInstalled = prevHandlersInstalled;
  global.inventorySegmentedControl = prevSegmented;
});

/* ── Swatch options (palette picker) ── */

test('swatch options render the swatch layout with label, title and both colour properties', () => {
  const options = [
    { value: 'a', label: 'Alpha', swatch: ['#0b0d14', '#6d82ff'] },
    { value: 'b', label: 'Beta', swatch: ['#fff', '#3568f0'], groupStart: true },
    { value: 'c', label: 'Gamma' },
  ];
  const html = segmentedControl({ id: 'theme', ariaLabel: 'Theme', value: 'b', options });
  const doc = new JSDOM(`<div>${html}</div>`).window.document;
  const group = doc.querySelector('[role="radiogroup"]');
  assert.ok(group.classList.contains('inv-segmented--swatch'));
  const radios = [...doc.querySelectorAll('[role="radio"]')];
  assert.equal(radios.length, 3);
  assert.equal(radios[0].getAttribute('aria-label'), 'Alpha');
  assert.equal(radios[0].getAttribute('title'), 'Alpha');
  assert.equal(radios[0].getAttribute('data-value'), 'a');
  const swatch = radios[0].querySelector('.inv-segmented-swatch');
  assert.ok(swatch);
  assert.equal(swatch.getAttribute('aria-hidden'), 'true');
  assert.match(swatch.getAttribute('style'), /--inv-swatch-bg:#0b0d14/);
  assert.match(swatch.getAttribute('style'), /--inv-swatch-accent:#6d82ff/);
  assert.equal(radios[0].querySelector('.inv-segmented-option-label'), null, 'the name lives in aria-label, not hidden text');
  assert.equal(radios[1].getAttribute('data-group-start'), 'true');
  assert.equal(radios[0].hasAttribute('data-group-start'), false);
  assert.equal(radios[1].getAttribute('aria-checked'), 'true');
  assert.equal(radios[2].querySelector('.inv-segmented-swatch'), null, 'an option without a swatch keeps the text layout');
});

test('a swatch control may hold a full palette list (more than the plain ceiling)', () => {
  const options = Array.from({ length: 13 }, (_, index) => ({ value: 'p' + index, label: 'P' + index, swatch: ['#000000', '#ffffff'] }));
  const html = segmentedControl({ value: 'p0', options });
  assert.equal((html.match(/role="radio"/g) || []).length, 13);
});

test('a swatch that is not hex colours is ignored', () => {
  const options = [
    { value: 'a', label: 'Alpha', swatch: ['red', '#fff'] },
    { value: 'b', label: 'Beta', swatch: ['url(javascript:x)', '#abcdef'] },
    { value: 'c', label: 'Gamma', swatch: ['#12345', '#ffffff'] },
  ];
  const html = segmentedControl({ value: 'a', options });
  assert.ok(!html.includes('inv-segmented--swatch'));
  assert.ok(!html.includes('inv-segmented-swatch'));
  assert.equal(html, segmentedControl({ value: 'a', options: options.map(({ value, label }) => ({ value, label })) }));
});

test('options without swatches render the same markup as before', () => {
  const html = segmentedControl({ id: 'view', ariaLabel: 'View', value: 'b', options: THREE_OPTIONS });
  assert.ok(!html.includes('inv-segmented--swatch'));
  assert.ok(!html.includes('aria-label="Alpha"'));
  assert.ok(!html.includes('data-group-start'));
  assert.ok(html.includes('<button type="button" role="radio" class="inv-segmented-option" data-value="a" data-label="Alpha" aria-checked="false" tabindex="-1"><span class="inv-segmented-option-label">Alpha</span></button>'));
});

test('swatch options keep arrow-key navigation and the change event', () => {
  const dom = new JSDOM(`<div id="root">${segmentedControl({
    id: 'theme', value: 'a',
    options: [
      { value: 'a', label: 'Alpha', swatch: ['#000000', '#111111'] },
      { value: 'b', label: 'Beta', swatch: ['#222222', '#333333'] },
      { value: 'c', label: 'Gamma', swatch: ['#444444', '#555555'] },
    ],
  })}</div>`, { pretendToBeVisual: true });
  const { document, KeyboardEvent } = dom.window;
  segmentedControl.initSegmentedHandlers(document);
  const seen = [];
  document.addEventListener('inv-segmented-change', (event) => seen.push(event.detail.value));
  const first = document.querySelector('[data-value="a"]');
  first.focus();
  first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  assert.deepEqual(seen, ['b']);
  assert.equal(document.activeElement.getAttribute('data-value'), 'b');
  document.querySelector('[data-value="c"]').click();
  assert.deepEqual(seen, ['b', 'c']);
});

/* ── The sliding selection fill (row 250) ── */

// JSDOM does no layout: give each option a fixed box so the fill has bounds to follow.
function lay(group, boxes, clientWidth = 200) {
  const view = group.ownerDocument.defaultView;
  Object.defineProperty(group, 'clientWidth', { configurable: true, get: () => clientWidth });
  for (const [value, [left, width, top = 2, height = 24]] of Object.entries(boxes)) {
    const option = group.querySelector(`[data-value="${value}"]`);
    for (const [prop, number] of [['offsetLeft', left], ['offsetWidth', width], ['offsetTop', top], ['offsetHeight', height]]) {
      Object.defineProperty(option, prop, { configurable: true, get: () => number });
    }
  }
  return view;
}
const BOXES = { a: [2, 60], b: [62, 90], c: [152, 46] };
const fills = (group) => [...group.querySelectorAll('.inv-segmented-fill')];

test('a click slides one fill to the selected option and fires the change event once, at once', () => {
  const { document, group } = buildDom(THREE_OPTIONS, 'a');
  lay(group, BOXES);
  segmentedControl.initSegmentedHandlers(document);
  const seen = [];
  document.addEventListener('inv-segmented-change', (event) => seen.push(event.detail.value));
  group.querySelector('[data-value="b"]').click();
  assert.deepEqual(seen, ['b'], 'the value commits in the click, not after the slide');
  assert.equal(fills(group).length, 1, 'one fill element per group');
  assert.equal(fills(group)[0].getAttribute('aria-hidden'), 'true');
  assert.equal(fills(group)[0].style.width, '90px');
  assert.equal(fills(group)[0].style.height, '24px', 'its height follows the option too, so a restyled or wrapped group still lines up');
  assert.equal(fills(group)[0].style.transform, 'translate(62px, 2px)');
  group.querySelector('[data-value="c"]').click();
  assert.equal(fills(group).length, 1, 'reversing or moving on reuses the same fill');
  assert.equal(fills(group)[0].style.width, '46px', 'unequal labels resize it');
  assert.equal(fills(group)[0].style.transform, 'translate(152px, 2px)');
  group.querySelector('[data-value="a"]').click();
  assert.equal(fills(group)[0].style.transform, 'translate(2px, 2px)', 'a reversal retargets the same fill');
  assert.deepEqual(seen, ['b', 'c', 'a']);
});

test('the first fill is placed without an animation from zero and hands the selection paint over', () => {
  const { group } = buildDom(THREE_OPTIONS, 'a');
  lay(group, BOXES);
  segmentedControl.select(group, 'c');
  const fill = fills(group)[0];
  assert.ok(group.classList.contains('inv-segmented--fill'), 'the options stop painting their own selection');
  assert.equal(fill.style.transform, 'translate(152px, 2px)');
  assert.equal(fill.style.transition, '', 'the no-animation override is released after the first placement');
});

test('sync() restores a value without a change event and without an option left over', () => {
  const { group } = buildDom(THREE_OPTIONS, 'a');
  lay(group, BOXES);
  const seen = [];
  group.addEventListener('inv-segmented-change', (event) => seen.push(event.detail));
  segmentedControl.sync(group, 'b');
  assert.deepEqual(seen, [], 'a restore is not a change');
  assert.equal(group.querySelector('[aria-checked="true"]').dataset.value, 'b');
  assert.equal(fills(group)[0].style.transform, 'translate(62px, 2px)');
  segmentedControl.sync(group, 'custom');
  assert.equal(group.querySelectorAll('[aria-checked="true"]').length, 0, 'a value that is no option clears the selection');
  assert.equal(fills(group)[0].hidden, true, 'and the fill');
  assert.equal(group.querySelector('[tabindex="0"]').dataset.value, 'a', 'the group stays reachable by Tab');
  assert.deepEqual(seen, []);
});

test('RTL: the fill is measured from the inline-start edge', () => {
  const { group } = buildDom(THREE_OPTIONS, 'a');
  group.style.direction = 'rtl';
  lay(group, BOXES);
  segmentedControl.select(group, 'b');
  // 200 wide, option b spans 62..152 from the left, so it starts 200 - 152 = 48 from the right edge.
  assert.equal(fills(group)[0].style.transform, 'translate(-48px, 2px)');
});

test('a hidden group starts no observer (nothing could drop it), and a shown one is watched until it leaves', () => {
  const { dom, group } = buildDom(THREE_OPTIONS, 'a');
  const observers = [];
  dom.window.ResizeObserver = class { constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this); } observe() {} disconnect() { this.disconnected = true; } };
  lay(group, { a: [0, 0], b: [0, 0], c: [0, 0] }, 0);
  segmentedControl.select(group, 'b');
  assert.equal(fills(group).length, 0, 'nothing to measure while it is hidden');
  assert.equal(group.querySelector('[data-value="b"]').classList.contains('inv-segmented-option--on'), true, 'the option still paints its own selection');
  assert.equal(observers.length, 0, 'no observer for a group without layout');
  lay(group, BOXES);
  segmentedControl.select(group, 'c');
  assert.equal(fills(group)[0].style.transform, 'translate(152px, 2px)');
  assert.equal(observers.length, 1);
  group.remove();
  observers[0].callback();
  assert.equal(observers[0].disconnected, true);
});

test('markup written with the value already selected paints it without a fill or an event', () => {
  const { document, group } = buildDom(THREE_OPTIONS, 'b');
  const seen = [];
  document.addEventListener('inv-segmented-change', () => seen.push('change'));
  document.getElementById('root').innerHTML = segmentedControl({ id: 'view', value: 'c', options: THREE_OPTIONS });
  assert.deepEqual(seen, [], 'replacing the markup is not a change');
  assert.equal(document.querySelector('.inv-segmented-option--on').dataset.value, 'c', 'the persisted choice stays selected');
  assert.equal(fills(group).length, 0);
  assert.equal(group.querySelector('.inv-segmented-option--on').dataset.value, 'b');
  assert.equal(group.querySelector('.inv-segmented-option').getAttribute('data-label'), 'Alpha', 'the bold width is reserved from the label');
});

test('the segmented stylesheet slides one fill in 220 ms with 8 px tracks and 6 px selections', () => {
  const css = loadCascade({ sheets: ['renderer/inventory/inventory-segmented.css'] });
  assertDeclares(css, '.inv-segmented', { 'border-radius': 'var(--radius-base)' });
  assertDeclares(css, '.inv-segmented-option', { 'border-radius': 'var(--radius-sm)' });
  assertDeclares(css, '.inv-segmented-fill', { 'border-radius': 'var(--radius-sm)', transition: /220ms cubic-bezier\(\.3, ?0, ?\.15, ?1\)/ });
  assertDeclares(css, '.inv-segmented-fill', { transition: 'none' }, { at: '(prefers-reduced-motion: reduce)' });
});

test('code that toggles --on itself still moves the fill', async () => {
  const { dom, group } = buildDom(THREE_OPTIONS, 'a');
  lay(group, BOXES);
  segmentedControl.select(group, 'b');
  assert.equal(fills(group)[0].style.transform, 'translate(62px, 2px)');
  group.querySelector('[data-value="b"]').classList.remove('inv-segmented-option--on');
  group.querySelector('[data-value="c"]').classList.add('inv-segmented-option--on');
  await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  assert.equal(fills(group)[0].style.transform, 'translate(152px, 2px)', 'a rolled-back choice does not leave the fill behind');
  assert.equal(fills(group).length, 1);
});

test('re-selecting the current value measures nothing (a per-render caller forces no layout)', () => {
  const { document, group } = buildDom(THREE_OPTIONS, 'a');
  lay(group, BOXES);
  segmentedControl.select(group, 'b');
  lay(group, { b: [70, 99] }); // a re-measure would move the fill; the observers own later size changes
  segmentedControl.select(group, 'b');
  assert.equal(fills(group)[0].style.transform, 'translate(62px, 2px)');
  assert.equal(document.querySelectorAll('.inv-segmented-option--on').length, 1);
});
