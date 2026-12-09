// new-test-file: the frame's group counts, list search and header switcher (Wave B) would take the main test file past its 600-line cap
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createMasterDetailDialog } = require('../renderer/inventory/master-detail-dialog');
const { createOverlayManager } = require('../renderer/shell/renderer-overlay-manager');

function build() {
  const dom = new JSDOM('<!DOCTYPE html><html><body>'
    + '<div id="appShell"><button id="opener" type="button">Open</button></div></body></html>');
  const { document } = dom.window;
  dom.window.HTMLElement.prototype.getClientRects = function getClientRects() { return [{}]; };
  const overlayManager = createOverlayManager({ documentRef: document });
  const dialog = createMasterDetailDialog({ document, hostId: 'test-md', overlayManager });
  return { dom, document, dialog };
}

const SEARCH = { label: 'Search memory', placeholder: 'Search memory…', noneText: 'No memory matches.' };
const GROUPS = [
  { id: 'g1', label: 'Project', items: [
    { id: 'a', label: 'Alpha', meta: 'about 1.1k' },
    { id: 'b', label: 'Beta', disabled: true, title: 'Not available' },
    { id: 'c', label: 'Gamma', meta: '3 Dec' },
  ] },
  { id: 'g3', label: 'Global', items: [{ id: 'd', label: 'Delta', searchText: 'Hidden words zebra' }] },
];

function openDialog(ctx, extra = {}) {
  const calls = [];
  ctx.dialog.open({
    title: 'Memory',
    closeLabel: 'Close memory',
    listLabel: 'Memory files',
    onSelect: (id) => calls.push(id),
    ...extra,
  });
  return calls;
}

function key(ctx, target, name) {
  const event = new ctx.dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

const rows = (ctx) => Array.from(ctx.document.querySelectorAll('[role="option"]'));
const shown = (ctx) => rows(ctx).filter((el) => !el.hidden).map((el) => el.getAttribute('data-md-id'));
const field = (ctx) => ctx.document.querySelector('.inv-md-dialog__search input');
const counts = (ctx) => Array.from(ctx.document.querySelectorAll('.inv-md-dialog__group-heading .inv-md-dialog__count')).map((el) => el.textContent);
function type(ctx, text) {
  const input = field(ctx);
  input.value = text;
  input.dispatchEvent(new ctx.dom.window.Event('input', { bubbles: true }));
}

test('each labelled group heading shows how many rows it holds; the group name stays the label alone', () => {
  const ctx = build();
  openDialog(ctx);
  ctx.dialog.setList({ groups: GROUPS });
  assert.deepEqual(counts(ctx), ['3', '1']);
  const count = ctx.document.querySelector('.inv-md-dialog__group-heading .inv-md-dialog__count');
  assert.equal(count.getAttribute('aria-hidden'), 'true');
  const heading = count.parentNode;
  assert.equal(heading.firstChild.nodeType, 3);
  assert.equal(heading.firstChild.textContent, 'Project');
  assert.equal(heading.parentNode.getAttribute('aria-label'), 'Project');
  ctx.dialog.setList({ groups: [{ id: 'x', label: null, items: [{ id: 'z', label: 'Z' }] }] });
  assert.equal(ctx.document.querySelector('.inv-md-dialog__count'), null, 'no heading, no count');
});

test('the search block is drawn only when asked for and only while the list has items', () => {
  const ctx = build();
  openDialog(ctx);
  ctx.dialog.setList({ groups: GROUPS });
  assert.equal(ctx.document.querySelector('.inv-md-dialog__search'), null, 'no search option, no field');
  ctx.dialog.close();

  openDialog(ctx, { search: SEARCH });
  assert.equal(ctx.document.querySelector('.inv-md-dialog__search'), null, 'single pane: not shown');
  ctx.dialog.setList({ groups: GROUPS });
  const block = ctx.document.querySelector('.inv-md-dialog__search');
  assert.equal(block.parentNode.firstElementChild, block, 'first in the list pane');
  const input = block.querySelector('input.inv-text-field-control');
  assert.equal(input.getAttribute('type'), 'search');
  assert.equal(input.getAttribute('aria-label'), 'Search memory');
  assert.equal(input.getAttribute('placeholder'), 'Search memory…');
  assert.equal(input.getAttribute('autocomplete'), 'off');
  const none = ctx.document.querySelector('.inv-md-dialog__search-none');
  assert.equal(none.getAttribute('role'), 'status');
  assert.ok(none.classList.contains('inv-md-dialog__list-note'));
  assert.equal(none.hidden, true);
  ctx.dialog.setList({ groups: [], emptyText: 'Nothing' });
  assert.equal(ctx.document.querySelector('.inv-md-dialog__search'), null);
});

test('typing filters rows by label and meta, or by searchText when given; groups and counts follow', () => {
  const ctx = build();
  openDialog(ctx, { search: SEARCH });
  ctx.dialog.setList({ groups: GROUPS });
  type(ctx, '  GAMMA ');
  assert.deepEqual(shown(ctx), ['c']);
  assert.deepEqual(Array.from(ctx.document.querySelectorAll('.inv-md-dialog__group')).map((el) => el.hidden), [false, true]);
  assert.deepEqual(counts(ctx), ['1', '0']);
  type(ctx, '1.1k');
  assert.deepEqual(shown(ctx), ['a'], 'meta is searched');
  type(ctx, 'zebra');
  assert.deepEqual(shown(ctx), ['d'], 'searchText is searched');
  type(ctx, 'delta');
  assert.deepEqual(shown(ctx), [], 'searchText replaces label and meta');
  assert.equal(ctx.document.querySelector('.inv-md-dialog__search-none').hidden, false);
  assert.equal(ctx.document.querySelector('.inv-md-dialog__search-none').textContent, 'No memory matches.');
  type(ctx, '');
  assert.deepEqual(shown(ctx), ['a', 'b', 'c', 'd']);
  assert.deepEqual(counts(ctx), ['3', '1']);
  assert.equal(ctx.document.querySelector('.inv-md-dialog__search-none').hidden, true);
});

test('a filtered-out selected row keeps the selection and the detail', () => {
  const ctx = build();
  const calls = openDialog(ctx, { search: SEARCH });
  ctx.dialog.setList({ groups: GROUPS, selectedId: 'a' });
  type(ctx, 'gamma');
  assert.equal(ctx.dialog.selectedId(), 'a');
  assert.deepEqual(calls, ['a']);
});

test('setList applies the current query again and keeps the same field and focus', () => {
  const ctx = build();
  openDialog(ctx, { search: SEARCH });
  ctx.dialog.setList({ groups: GROUPS });
  const input = field(ctx);
  input.focus();
  type(ctx, 'gamma');
  ctx.dialog.setList({ groups: [GROUPS[0], { id: 'g3', label: 'Global', items: [{ id: 'e', label: 'Gamma ray' }] }] });
  assert.equal(field(ctx), input, 'the field is not re-created');
  assert.equal(ctx.document.activeElement, input);
  assert.equal(input.value, 'gamma');
  assert.deepEqual(shown(ctx), ['c', 'e']);
  assert.deepEqual(counts(ctx), ['1', '1']);
});

test('Arrow Down in the field goes to the first shown row; Arrow Up on the first shown row comes back', () => {
  const ctx = build();
  openDialog(ctx, { search: SEARCH });
  ctx.dialog.setList({ groups: GROUPS });
  type(ctx, 'gam');
  assert.deepEqual(shown(ctx), ['c']);
  field(ctx).focus();
  assert.equal(key(ctx, field(ctx), 'ArrowDown').defaultPrevented, true);
  assert.equal(ctx.document.activeElement.getAttribute('data-md-id'), 'c');
  key(ctx, ctx.document.activeElement, 'ArrowDown');
  assert.equal(ctx.document.activeElement.getAttribute('data-md-id'), 'c', 'no shown row below');
  key(ctx, ctx.document.activeElement, 'ArrowUp');
  assert.equal(ctx.document.activeElement, field(ctx));
});

test('list arrows step over hidden and disabled rows, and the first shown enabled row sends Up to the field', () => {
  const ctx = build();
  openDialog(ctx, { search: SEARCH });
  ctx.dialog.setList({ groups: GROUPS });
  type(ctx, 'e');
  assert.deepEqual(shown(ctx), ['b', 'c', 'd'], 'Beta is shown but disabled');
  field(ctx).focus();
  key(ctx, field(ctx), 'ArrowDown');
  assert.equal(ctx.document.activeElement.getAttribute('data-md-id'), 'c', 'the disabled Beta is skipped');
  key(ctx, ctx.document.activeElement, 'ArrowDown');
  assert.equal(ctx.dialog.selectedId(), 'd');
  key(ctx, ctx.document.activeElement, 'ArrowUp');
  assert.equal(ctx.dialog.selectedId(), 'c');
  key(ctx, ctx.document.activeElement, 'ArrowUp');
  assert.equal(ctx.document.activeElement, field(ctx));
});

test('with the selected row filtered out a shown row is the list tab stop', () => {
  const ctx = build();
  openDialog(ctx, { search: SEARCH });
  ctx.dialog.setList({ groups: GROUPS, selectedId: 'a' });
  type(ctx, 'gamma');
  const tabStops = rows(ctx).filter((el) => el.getAttribute('tabindex') === '0').map((el) => el.getAttribute('data-md-id'));
  assert.deepEqual(tabStops, ['c']);
});

test('Esc clears typed text and keeps the dialog open without asking beforeClose; Esc in an empty field closes', () => {
  const ctx = build();
  const asked = [];
  openDialog(ctx, { search: SEARCH, beforeClose: (reason) => { asked.push(reason); } });
  ctx.dialog.setList({ groups: GROUPS });
  field(ctx).focus();
  type(ctx, 'gamma');
  key(ctx, field(ctx), 'Escape');
  assert.equal(ctx.dialog.isOpen(), true);
  assert.equal(field(ctx).value, '');
  assert.deepEqual(shown(ctx), ['a', 'b', 'c', 'd']);
  assert.deepEqual(asked, []);
  assert.equal(ctx.document.activeElement, field(ctx));
  key(ctx, field(ctx), 'Escape');
  assert.equal(ctx.dialog.isOpen(), false);
  assert.deepEqual(asked, ['escape']);
});

test('Esc with text typed but focus on a row closes as usual', () => {
  const ctx = build();
  openDialog(ctx, { search: SEARCH });
  ctx.dialog.setList({ groups: GROUPS });
  type(ctx, 'gamma');
  rows(ctx).find((el) => el.getAttribute('data-md-id') === 'c').focus();
  key(ctx, ctx.document.activeElement, 'Escape');
  assert.equal(ctx.dialog.isOpen(), false);
});

test('the query is cleared on close; a new open starts empty and listeners do not stack', () => {
  const ctx = build();
  openDialog(ctx, { search: SEARCH });
  ctx.dialog.setList({ groups: GROUPS });
  type(ctx, 'gamma');
  ctx.dialog.close();
  openDialog(ctx, { search: SEARCH });
  ctx.dialog.setList({ groups: GROUPS });
  assert.equal(field(ctx).value, '');
  assert.deepEqual(shown(ctx), ['a', 'b', 'c', 'd']);
  type(ctx, 'alpha');
  assert.deepEqual(shown(ctx), ['a']);
});

test('a switcher option is drawn in the header and onChange is called once; focus can start on it', () => {
  const ctx = build();
  const seen = [];
  const calls = openDialog(ctx, {
    subtitle: 'This chat',
    switcher: { label: 'Show', options: [{ value: 'instructions', label: 'Instructions' }, { value: 'memory', label: 'Memory' }], value: 'memory', onChange: (value) => seen.push(value) },
    initialFocus: 'switcher',
    instant: true,
  });
  const radios = Array.from(ctx.document.querySelectorAll('.inv-help-overlay-switcher [role="radio"]'));
  assert.equal(radios.length, 2);
  assert.equal(ctx.document.activeElement, radios[1], 'focus on the selected option');
  assert.ok(ctx.document.getElementById('test-md').classList.contains('inv-help-overlay-host--instant'));
  ctx.dialog.setList({ groups: GROUPS });
  assert.equal(ctx.document.activeElement, radios[1], 'the first list does not pull focus away');
  assert.deepEqual(calls, ['a']);
  radios[0].dispatchEvent(new ctx.dom.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(seen, ['instructions']);
  assert.equal(radios[1].getAttribute('aria-checked'), 'true');
  assert.equal(ctx.dialog.isOpen(), true);
});

test('without a switcher the header and the initial focus are as before', () => {
  const ctx = build();
  openDialog(ctx, { initialFocus: 'switcher' });
  assert.equal(ctx.document.querySelector('.inv-help-overlay-switcher'), null);
  assert.equal(ctx.document.activeElement, ctx.document.querySelector('[role="dialog"]'));
  assert.equal(ctx.document.getElementById('test-md').classList.contains('inv-help-overlay-host--instant'), false);
});

test('when the selected row is gone, the next choice is a row the search still shows', () => {
  const ctx = build();
  const calls = openDialog(ctx, { search: SEARCH });
  ctx.dialog.setList({ groups: GROUPS, selectedId: 'c' });
  type(ctx, 'zebra');
  assert.deepEqual(shown(ctx), ['d']);
  ctx.dialog.setList({ groups: [{ id: 'g1', label: 'Project', items: [GROUPS[0].items[0]] }, GROUPS[1]] });
  assert.equal(calls.at(-1), 'd', 'not Alpha, which the search hides');
  assert.equal(ctx.document.querySelector('[aria-selected="true"]').getAttribute('data-md-id'), 'd');
});

test('a declined switch is one onChange even where the document also handles segmented clicks; Tab skips the unselected option', () => {
  const ctx = build();
  ctx.dom.window.inventorySegmentedControl = undefined;
  require('../renderer/inventory/segmented-control').initSegmentedHandlers(ctx.document);
  const seen = [];
  openDialog(ctx, { switcher: { label: 'Show', options: [{ value: 'instructions', label: 'Instructions' }, { value: 'memory', label: 'Memory' }], value: 'memory', onChange: (value) => seen.push(value) } });
  ctx.dialog.setList({ groups: GROUPS });
  const radios = Array.from(ctx.document.querySelectorAll('.inv-help-overlay-switcher [role="radio"]'));
  radios[0].dispatchEvent(new ctx.dom.window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(seen, ['instructions']);
  assert.deepEqual(radios.map((el) => el.getAttribute('aria-checked')), ['false', 'true']);
  radios[1].focus();
  const back = new ctx.dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
  radios[1].dispatchEvent(back);
  assert.equal(back.defaultPrevented, true, 'the selected option is the first stop, so Shift+Tab wraps inside the dialog');
  assert.notEqual(ctx.document.activeElement, radios[1]);
});
