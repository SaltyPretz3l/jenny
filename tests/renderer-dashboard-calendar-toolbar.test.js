const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const toolbar = require('../renderer/features/renderer-dashboard-calendar-toolbar.js');
const grid = require('../renderer/features/renderer-dashboard-calendar-grid.js');
const month = require('../renderer/features/renderer-dashboard-calendar-month.js');
const actionButton = require('../renderer/inventory/action-button.js');
const popover = require('../renderer/inventory/popover.js');
const segmentedControl = require('../renderer/inventory/segmented-control.js');

test('calendar header owns the range and exposes an accessible overflow dialog', () => {
  const root = JSDOM.fragment(toolbar.buildToolbarMarkup({
    weekStart: new Date(2026, 5, 8), now: new Date(2026, 5, 11), mode: 'agenda',
    feeds: [{ id: 'team', name: 'Team', warning: 'offline', ok: false }],
    actionButton, popover, gridModule: grid, monthModule: month,
  }));
  assert.equal(root.querySelectorAll('.cal-toolbar__range').length, 1);
  assert.match(root.querySelector('.cal-toolbar__heading').textContent, /Calendar.*Jun 8.*14/s);
  assert.equal(root.querySelector('[data-inv-segmented="cal-view"] [data-value="agenda"]').getAttribute('aria-checked'), 'true');
  const trigger = root.querySelector('[data-cal-overflow-toggle]');
  assert.equal(trigger.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(trigger.getAttribute('aria-controls'), 'calToolbarOverflow');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  const dialog = root.querySelector('#calToolbarOverflow');
  assert.ok(dialog.hidden);
  assert.equal(dialog.getAttribute('role'), 'dialog');
  assert.match(dialog.querySelector('[data-cal-feeds-toggle]').getAttribute('aria-label'), /1 warning/);
});

test('the calendar view switch is the shared segmented control and a pick announces the view', () => {
  const dom = new JSDOM('<section id="host"></section>');
  const host = dom.window.document.getElementById('host');
  host.innerHTML = toolbar.buildToolbarMarkup({
    weekStart: new Date(2026, 5, 8), now: new Date(2026, 5, 11), mode: 'agenda', feeds: [],
    actionButton, popover, gridModule: grid, monthModule: month,
  });
  segmentedControl.initSegmentedHandlers(dom.window.document);
  const group = host.querySelector('[data-inv-segmented="cal-view"]');
  assert.equal(group.getAttribute('role'), 'radiogroup');
  assert.equal(group.getAttribute('aria-label'), 'Calendar view');
  assert.ok(group.classList.contains('inv-segmented--compact'));
  const options = [...group.querySelectorAll('[role="radio"]')];
  assert.deepEqual(options.map((o) => o.dataset.value), ['agenda', 'week', 'month']);
  assert.deepEqual(options.map((o) => o.getAttribute('aria-checked')), ['true', 'false', 'false']);
  const picked = [];
  host.addEventListener('inv-segmented-change', (event) => picked.push(event.detail));
  group.querySelector('[data-value="month"]').click();
  assert.deepEqual(picked, [{ id: 'cal-view', value: 'month' }]);
  assert.equal(group.querySelector('[data-value="month"]').getAttribute('aria-checked'), 'true');
  assert.equal(group.querySelector('[data-value="agenda"]').getAttribute('aria-checked'), 'false');
});

test('bindViewSwitch hands a picked view and its focus selector to the controller, from the keyboard too', () => {
  const dom = new JSDOM('<section id="host"></section>');
  const host = dom.window.document.getElementById('host');
  host.innerHTML = toolbar.buildToolbarMarkup({
    weekStart: new Date(2026, 5, 8), now: new Date(2026, 5, 11), mode: 'week', feeds: [],
    actionButton, popover, gridModule: grid, monthModule: month,
  });
  const picks = [];
  toolbar.bindViewSwitch(host, (view, focusSelector) => picks.push([view, focusSelector]));
  const first = host.querySelector('[data-inv-segmented="cal-view"] [data-value="week"]');
  first.focus();
  first.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  assert.deepEqual(picks, [['month', '[data-inv-segmented="cal-view"] [data-value="month"]']]);
  host.dispatchEvent(new dom.window.CustomEvent('inv-segmented-change', { bubbles: true, detail: { id: 'other', value: 'week' } }));
  assert.equal(picks.length, 1, 'another switch is ignored');
});
