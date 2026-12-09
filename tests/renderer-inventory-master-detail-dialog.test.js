// new-test-file: the master-detail dialog is a new inventory surface
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createMasterDetailDialog } = require('../renderer/inventory/master-detail-dialog');
const { createOverlayManager } = require('../renderer/shell/renderer-overlay-manager');

function build({ withManager = true } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body>'
    + '<div id="appShell"><button id="opener" type="button">Open</button>'
    + '<h2 id="sessionHeading" tabindex="-1">Session</h2></div>'
    + '</body></html>');
  const { document } = dom.window;
  // jsdom has no layout; the manager's trap needs a client rect to see an element as visible.
  dom.window.HTMLElement.prototype.getClientRects = function getClientRects() { return [{}]; };
  const overlayManager = withManager ? createOverlayManager({ documentRef: document }) : null;
  const dialog = createMasterDetailDialog({ document, hostId: 'test-md', overlayManager });
  return { dom, document, dialog, overlayManager };
}

const GROUPS = [
  { id: 'g1', label: 'Project', items: [
    { id: 'a', label: 'Alpha', meta: 'about 1.1k' },
    { id: 'b', label: 'Beta', disabled: true, title: 'Not available' },
    { id: 'c', label: 'Gamma', meta: '3 Dec' },
  ] },
  { id: 'g2', label: 'Empty group', items: [] },
  { id: 'g3', label: null, items: [{ id: 'd', label: 'Delta' }] },
];

function openDialog(ctx, extra = {}) {
  const calls = [];
  const ok = ctx.dialog.open({
    title: 'Memory',
    subtitle: 'What Jenny remembers',
    closeLabel: 'Close memory',
    listLabel: 'Memory files',
    onSelect: (id, detailEl) => calls.push({ id, detailEl }),
    ...extra,
  });
  return { ok, calls };
}

function key(ctx, target, name) {
  const event = new ctx.dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

const options = (ctx) => Array.from(ctx.document.querySelectorAll('[role="option"]'));
const closeButton = (ctx) => ctx.document.querySelector('[data-help-overlay-close]');
const dialogEl = (ctx) => ctx.document.querySelector('[role="dialog"]');
const mdRoot = (ctx) => ctx.document.querySelector('.inv-md-dialog');
// A press is a mousedown then a mouseup on the scrim host.
function pressHost(ctx, host) {
  host.dispatchEvent(new ctx.dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  host.dispatchEvent(new ctx.dom.window.MouseEvent('mouseup', { bubbles: true, cancelable: true }));
}
const isInert = (el) => el.inert === true || el.hasAttribute('inert');

test('open builds title, subtitle, listbox, detail and footer', () => {
  const ctx = build();
  const { ok } = openDialog(ctx);
  assert.equal(ok, true);
  const { document } = ctx;
  const dialogEl = document.querySelector('[role="dialog"]');
  assert.equal(dialogEl.getAttribute('aria-modal'), 'true');
  assert.equal(document.querySelector('.inv-help-overlay-title').textContent, 'Memory');
  const subtitle = document.querySelector('.inv-help-overlay-subtitle');
  assert.equal(subtitle.textContent, 'What Jenny remembers');
  assert.equal(dialogEl.getAttribute('aria-describedby'), subtitle.id);
  const listbox = document.querySelector('[role="listbox"]');
  assert.equal(listbox.getAttribute('aria-label'), 'Memory files');
  assert.ok(ctx.dialog.detailEl().classList.contains('inv-md-dialog__detail'));
  assert.equal(ctx.dialog.detailEl().getAttribute('tabindex'), '-1');
  assert.equal(ctx.dialog.detailEl().hasAttribute('aria-live'), false);
  assert.ok(ctx.dialog.footerEl().classList.contains('inv-md-dialog__footer'));
  assert.equal(ctx.dialog.isOpen(), true);
  assert.equal(createMasterDetailDialog({ document: null, helpOverlayFactory: () => ({}) }).open({}), false);
});

test('title, subtitle, labels and item text are drawn as text, never markup', () => {
  const ctx = build();
  openDialog(ctx, { title: '<b>T</b>', subtitle: '<i>S</i>' });
  ctx.dialog.setList({ groups: [{ id: 'g', label: '<u>H</u>', items: [{ id: 'x', label: '<img src=x>', meta: '<s>m</s>' }] }] });
  assert.equal(ctx.document.querySelector('.inv-help-overlay-title').textContent, '<b>T</b>');
  assert.equal(ctx.document.querySelector('.inv-help-overlay-subtitle').textContent, '<i>S</i>');
  assert.equal(ctx.document.querySelector('[role="dialog"] img'), null);
  assert.equal(options(ctx)[0].textContent.includes('<img src=x>'), true);
  assert.equal(ctx.document.querySelector('[role="dialog"] u, [role="dialog"] s, [role="dialog"] i'), null);
});

test('setList draws groups, skips an empty group and marks a disabled item', () => {
  const ctx = build();
  openDialog(ctx);
  ctx.dialog.setList({ groups: GROUPS });
  const groups = ctx.document.querySelectorAll('[role="listbox"] > *');
  assert.equal(groups.length, 2, 'the empty group is not drawn');
  assert.equal(groups[0].getAttribute('aria-label'), 'Project');
  assert.equal(groups[1].getAttribute('role'), 'presentation', 'a group without a label has no heading');
  assert.deepEqual(options(ctx).map((el) => el.querySelector('.inv-md-dialog__option-label').textContent), ['Alpha', 'Beta', 'Gamma', 'Delta']);
  assert.equal(options(ctx)[0].querySelector('.inv-md-dialog__option-meta').textContent, 'about 1.1k');
  assert.equal(options(ctx)[3].querySelector('.inv-md-dialog__option-meta'), null);
  const disabled = options(ctx)[1];
  assert.equal(disabled.getAttribute('aria-disabled'), 'true');
  assert.equal(disabled.getAttribute('title'), 'Not available');
  assert.equal(disabled.hasAttribute('tabindex'), false);
});

test('an item’s className is added to its row as class tokens only, and the row stays selectable', () => {
  const ctx = build();
  openDialog(ctx);
  ctx.dialog.setList({ groups: [{ id: 'g', label: null, items: [
    { id: 'm', label: 'No agentj.md in this folder', className: 'instr-row-missing' },
    { id: 'x', label: 'Odd', className: 'ok "><b>bad</b> fine' },
  ] }] });
  const [missing, odd] = options(ctx);
  assert.equal(missing.className, 'inv-md-dialog__option instr-row-missing');
  assert.equal(odd.className, 'inv-md-dialog__option ok fine');
  assert.equal(ctx.dialog.select('m'), true);
});

test('selection follows selectedId, then the kept selection, then the first enabled item', () => {
  const ctx = build();
  const { calls } = openDialog(ctx);
  ctx.dialog.setList({ groups: GROUPS });
  assert.equal(ctx.dialog.selectedId(), 'a', 'first enabled item');
  assert.deepEqual(calls.map((c) => c.id), ['a']);
  assert.equal(calls[0].detailEl, ctx.dialog.detailEl());

  ctx.dialog.setList({ groups: GROUPS, selectedId: 'b' });
  assert.equal(ctx.dialog.selectedId(), 'a', 'a disabled id is never selected');
  ctx.dialog.setList({ groups: GROUPS, selectedId: 'c' });
  assert.equal(ctx.dialog.selectedId(), 'c');
  ctx.dialog.setList({ groups: GROUPS });
  assert.equal(ctx.dialog.selectedId(), 'c', 'the selection is kept');
  ctx.dialog.setList({ groups: GROUPS, selectedId: 'nope' });
  assert.equal(ctx.dialog.selectedId(), 'c', 'an unknown id keeps the selection');
  ctx.dialog.setList({ groups: [GROUPS[2]] });
  assert.equal(ctx.dialog.selectedId(), 'd', 'a removed selection falls to the first enabled item');
  assert.deepEqual(calls.map((c) => c.id), ['a', 'c', 'd'], 'onSelect fires once per change');

  const selected = options(ctx).filter((el) => el.getAttribute('aria-selected') === 'true');
  assert.equal(selected.length, 1);
  assert.equal(selected[0].getAttribute('tabindex'), '0');
});

test('select() selects an enabled item only; a first setList of a disabled-only list selects nothing', () => {
  const ctx = build();
  const { calls } = openDialog(ctx);
  ctx.dialog.setList({ groups: GROUPS });
  assert.equal(ctx.dialog.select('b'), false);
  assert.equal(ctx.dialog.select('missing'), false);
  assert.equal(ctx.dialog.select('c'), true);
  assert.equal(ctx.dialog.select('c'), true);
  assert.deepEqual(calls.map((c) => c.id), ['a', 'c']);
  ctx.dialog.setList({ groups: [{ id: 'g', label: 'G', items: [{ id: 'x', label: 'X', disabled: true }] }] });
  assert.equal(ctx.dialog.selectedId(), null);
  assert.equal(ctx.dialog.detailEl().childNodes.length, 0);
});

test('an empty list shows emptyText and empties the detail pane; the next list selects again', () => {
  const ctx = build();
  const { calls } = openDialog(ctx);
  ctx.dialog.setList({ groups: GROUPS });
  ctx.dialog.detailEl().textContent = 'old detail';
  ctx.dialog.setList({ groups: [{ id: 'g', label: 'G', items: [] }], emptyText: 'Nothing here' });
  assert.equal(ctx.dialog.selectedId(), null);
  assert.equal(ctx.dialog.detailEl().childNodes.length, 0);
  assert.equal(ctx.document.querySelector('.inv-md-dialog__empty').textContent, 'Nothing here');
  assert.equal(options(ctx).length, 0);
  ctx.dialog.setList({ groups: GROUPS });
  assert.equal(ctx.document.querySelector('.inv-md-dialog__empty'), null);
  assert.deepEqual(calls.map((c) => c.id), ['a', 'a']);
});

test('initial focus is the dialog, then the selected option; it never stops on the close button', () => {
  for (const withManager of [true, false]) {
    const ctx = build({ withManager });
    const seen = [];
    ctx.document.addEventListener('focusin', (event) => seen.push(event.target));
    openDialog(ctx);
    assert.equal(ctx.document.activeElement, dialogEl(ctx));
    ctx.dialog.setList({ groups: GROUPS });
    assert.equal(ctx.document.activeElement, options(ctx)[0]);
    assert.equal(seen.includes(closeButton(ctx)), false, 'focus never stopped on the close button');
    ctx.dialog.close();

    openDialog(ctx);
    ctx.dialog.setList({ groups: [], emptyText: 'none' });
    assert.equal(ctx.document.activeElement, dialogEl(ctx), 'an empty list leaves focus on the dialog');
    ctx.dialog.setList({ groups: GROUPS });
    assert.equal(ctx.document.activeElement, options(ctx)[0], 'the first list with items takes it');
  }
});

test('a user who moved focus elsewhere in the dialog is not pulled to the list', () => {
  const ctx = build();
  openDialog(ctx);
  const footerButton = ctx.document.createElement('button');
  footerButton.type = 'button';
  ctx.dialog.footerEl().appendChild(footerButton);
  footerButton.focus();
  ctx.dialog.setList({ groups: GROUPS });
  assert.equal(ctx.document.activeElement, footerButton);
  ctx.dialog.detailEl().focus();
  ctx.dialog.setList({ groups: GROUPS, selectedId: 'c' });
  assert.equal(ctx.document.activeElement, ctx.dialog.detailEl());
});

test('the list is a single pane while it has no items: class, hidden detail and the empty text', () => {
  const ctx = build();
  const { calls } = openDialog(ctx);
  assert.equal(mdRoot(ctx).classList.contains('inv-md-dialog--single'), true, 'single from open() on');
  assert.equal(ctx.dialog.detailEl().hidden, true);
  ctx.dialog.setList({ groups: [], emptyText: 'Loading' });
  assert.equal(mdRoot(ctx).classList.contains('inv-md-dialog--single'), true);
  assert.equal(ctx.document.querySelector('.inv-md-dialog__empty').textContent, 'Loading');
  ctx.dialog.setList({ groups: GROUPS });
  assert.equal(mdRoot(ctx).classList.contains('inv-md-dialog--single'), false);
  assert.equal(ctx.dialog.detailEl().hidden, false);
  assert.equal(ctx.dialog.selectedId(), 'a');
  ctx.dialog.detailEl().textContent = 'old detail';
  ctx.dialog.setList({ groups: [], emptyText: 'Gone' });
  assert.equal(mdRoot(ctx).classList.contains('inv-md-dialog--single'), true);
  assert.equal(ctx.dialog.detailEl().hidden, true);
  assert.equal(ctx.dialog.detailEl().childNodes.length, 0);
  ctx.dialog.setList({ groups: GROUPS });
  assert.equal(mdRoot(ctx).classList.contains('inv-md-dialog--single'), false);
  assert.equal(ctx.dialog.detailEl().hidden, false);
  assert.deepEqual(calls.map((c) => c.id), ['a', 'a']);
  ctx.dialog.close();
  openDialog(ctx);
  assert.equal(mdRoot(ctx).classList.contains('inv-md-dialog--single'), true, 'a reopened dialog starts single again');
});

test('listNote draws one wrapped line above the listbox that is not an option; omitted removes it', () => {
  const ctx = build();
  openDialog(ctx);
  ctx.dialog.setList({ groups: GROUPS, listNote: '<b>No folder</b> is open' });
  const notes = ctx.document.querySelectorAll('.inv-md-dialog__list-note');
  assert.equal(notes.length, 1);
  const note = notes[0];
  assert.equal(note.tagName, 'P');
  assert.equal(note.textContent, '<b>No folder</b> is open');
  assert.equal(note.querySelector('b'), null);
  const listbox = ctx.document.querySelector('[role="listbox"]');
  assert.equal(listbox.contains(note), false);
  assert.equal(note.nextElementSibling, listbox, 'directly above the listbox');
  assert.equal(note.getAttribute('role'), null);
  assert.equal(note.hasAttribute('tabindex'), false);
  assert.equal(options(ctx).length, 4);
  ctx.dialog.setList({ groups: GROUPS, listNote: 'Changed' });
  assert.equal(ctx.document.querySelectorAll('.inv-md-dialog__list-note').length, 1);
  assert.equal(ctx.document.querySelector('.inv-md-dialog__list-note').textContent, 'Changed');
  ctx.dialog.setList({ groups: GROUPS });
  assert.equal(ctx.document.querySelector('.inv-md-dialog__list-note'), null);
  ctx.dialog.setList({ groups: GROUPS, listNote: '' });
  assert.equal(ctx.document.querySelector('.inv-md-dialog__list-note'), null, 'an empty string draws nothing');
});

test('listNote shows without items, above the empty text, in the single state', () => {
  const ctx = build();
  openDialog(ctx);
  ctx.dialog.setList({ groups: [], emptyText: 'Nothing to list', listNote: 'Open a folder first' });
  const note = ctx.document.querySelector('.inv-md-dialog__list-note');
  const empty = ctx.document.querySelector('.inv-md-dialog__empty');
  assert.equal(note.textContent, 'Open a folder first');
  assert.equal(mdRoot(ctx).classList.contains('inv-md-dialog--single'), true);
  assert.equal(note.compareDocumentPosition(empty) & ctx.dom.window.Node.DOCUMENT_POSITION_FOLLOWING, ctx.dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
  ctx.dialog.setList({ groups: [], emptyText: 'Nothing to list' });
  assert.equal(ctx.document.querySelector('.inv-md-dialog__list-note'), null);
});

test('a changed selection scrolls the detail pane back to the top before onSelect runs', () => {
  const ctx = build();
  const log = [];
  openDialog(ctx, { onSelect: (id) => log.push('select:' + id) });
  let top = 0;
  Object.defineProperty(ctx.dialog.detailEl(), 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value) => { top = value; log.push('scrollTop:' + value); },
  });
  ctx.dialog.setList({ groups: GROUPS });
  top = 120;
  ctx.dialog.select('c');
  assert.equal(top, 0);
  assert.deepEqual(log, ['scrollTop:0', 'select:a', 'scrollTop:0', 'select:c']);
  log.length = 0;
  ctx.dialog.select('c');
  assert.deepEqual(log, [], 'selecting the same item changes nothing');
});

test('select() brings the row into view (nearest) and works where scrollIntoView is missing', () => {
  const ctx = build();
  openDialog(ctx);
  ctx.dialog.setList({ groups: GROUPS });
  assert.equal(ctx.dialog.select('c'), true, 'jsdom has no scrollIntoView');
  const scrolled = [];
  const [, , c, d] = options(ctx);
  c.scrollIntoView = (arg) => scrolled.push(['c', arg]);
  d.scrollIntoView = (arg) => scrolled.push(['d', arg]);
  assert.equal(ctx.dialog.select('d'), true);
  assert.deepEqual(scrolled, [['d', { block: 'nearest' }]]);
  assert.equal(ctx.dialog.select('missing'), false);
  assert.equal(scrolled.length, 1);
});

test('an enabled row gets its label as a title only while the label is cut off', () => {
  const ctx = build();
  openDialog(ctx);
  ctx.dialog.setList({ groups: GROUPS });
  const [a, b, c] = options(ctx);
  const label = (row) => row.querySelector('.inv-md-dialog__option-label');
  const size = (row, scrollWidth, clientWidth) => {
    Object.defineProperty(label(row), 'scrollWidth', { configurable: true, value: scrollWidth });
    Object.defineProperty(label(row), 'clientWidth', { configurable: true, value: clientWidth });
  };
  const enter = (row) => row.dispatchEvent(new ctx.dom.window.Event('pointerenter'));
  assert.equal(a.hasAttribute('title'), false, 'no title before the pointer arrives');
  size(a, 300, 120);
  enter(a);
  assert.equal(a.getAttribute('title'), 'Alpha');
  size(a, 100, 120);
  enter(a);
  assert.equal(a.hasAttribute('title'), false, 'removed once the label fits');
  size(c, 120, 120);
  enter(c);
  assert.equal(c.hasAttribute('title'), false);
  enter(b);
  assert.equal(b.getAttribute('title'), 'Not available', 'a disabled row keeps its own title');
  size(b, 300, 120);
  enter(b);
  assert.equal(b.getAttribute('title'), 'Not available');
});

test('a close button asks beforeClose with close and stays open on false; true or a throw closes', () => {
  for (const withManager of [true, false]) {
    const ctx = build({ withManager });
    const reasons = [];
    let answer = false;
    openDialog(ctx, { beforeClose: (reason) => { reasons.push(reason); if (answer === 'throw') throw new Error('boom'); return answer; } });
    ctx.dialog.setList({ groups: GROUPS });
    closeButton(ctx).click();
    assert.equal(ctx.dialog.isOpen(), true);
    answer = true;
    closeButton(ctx).click();
    assert.equal(ctx.dialog.isOpen(), false);
    answer = 'throw';
    openDialog(ctx, { beforeClose: (reason) => { reasons.push(reason); throw new Error('boom'); } });
    closeButton(ctx).click();
    assert.equal(ctx.dialog.isOpen(), false);
    assert.deepEqual(reasons, ['close', 'close', 'close']);
    openDialog(ctx, { beforeClose: (reason) => { reasons.push(reason); return false; } });
    ctx.dialog.close();
    assert.equal(ctx.dialog.isOpen(), false, 'close() never asks');
    assert.equal(reasons.length, 3);
  }
});

test('reopening after another overlay host joined the body puts this one last', () => {
  const ctx = build();
  openDialog(ctx);
  ctx.dialog.close();
  const other = ctx.document.createElement('div');
  ctx.document.body.appendChild(other);
  openDialog(ctx);
  assert.equal(ctx.document.body.lastElementChild, ctx.document.getElementById('test-md'));
});

test('with a real overlay manager the shell is inert while open and not after close', () => {
  const ctx = build();
  const shell = ctx.document.getElementById('appShell');
  openDialog(ctx);
  assert.equal(isInert(shell), true);
  ctx.dialog.close();
  assert.equal(isInert(shell), false);
  assert.equal(ctx.dialog.isOpen(), false);
  assert.equal(ctx.dialog.selectedId(), null);
  assert.equal(ctx.dialog.detailEl(), null);
});

test('Tab wraps inside the dialog and the page behind is unreachable', () => {
  const ctx = build();
  openDialog(ctx);
  ctx.dialog.setList({ groups: GROUPS });
  const footerButton = ctx.document.createElement('button');
  footerButton.type = 'button';
  footerButton.textContent = 'Save';
  ctx.dialog.footerEl().appendChild(footerButton);
  footerButton.focus();
  const event = key(ctx, footerButton, 'Tab');
  assert.equal(event.defaultPrevented, true);
  assert.equal(ctx.document.activeElement, ctx.document.querySelector('[data-help-overlay-close]'));
  const back = key(ctx, ctx.document.querySelector('[data-help-overlay-close]'), 'Tab');
  assert.equal(back.defaultPrevented, false, 'a middle tab stop is left to the browser');
});

test('Escape closes and focus returns to the opener', () => {
  const ctx = build();
  const opener = ctx.document.getElementById('opener');
  opener.focus();
  let closed = 0;
  openDialog(ctx, { onClose: () => { closed += 1; } });
  ctx.dialog.setList({ groups: GROUPS });
  key(ctx, ctx.document.activeElement, 'Escape');
  assert.equal(ctx.dialog.isOpen(), false);
  assert.equal(closed, 1);
  assert.equal(ctx.document.activeElement, opener);
  assert.equal(ctx.document.getElementById('test-md').hidden, true);
});

test('focus goes to fallbackFocusTo when the opener was removed while open', () => {
  const ctx = build();
  const opener = ctx.document.getElementById('opener');
  opener.focus();
  const fallback = ctx.document.getElementById('sessionHeading');
  openDialog(ctx, { fallbackFocusTo: fallback });
  ctx.dialog.setList({ groups: GROUPS });
  opener.remove();
  key(ctx, ctx.document.activeElement, 'Escape');
  assert.equal(ctx.dialog.isOpen(), false);
  assert.equal(ctx.document.activeElement, fallback);
});

test('beforeClose returning false keeps the dialog open on Escape and on an outside press', () => {
  const ctx = build();
  const reasons = [];
  let allow = false;
  openDialog(ctx, { beforeClose: (reason) => { reasons.push(reason); return allow; } });
  ctx.dialog.setList({ groups: GROUPS });
  key(ctx, ctx.document.activeElement, 'Escape');
  assert.equal(ctx.dialog.isOpen(), true);
  const host = ctx.document.getElementById('test-md');
  pressHost(ctx, host);
  assert.equal(ctx.dialog.isOpen(), true);
  assert.deepEqual(reasons, ['escape', 'outside']);
  closeButton(ctx).click();
  assert.equal(ctx.dialog.isOpen(), true, 'the close button asks');
  assert.deepEqual(reasons, ['escape', 'outside', 'close']);
  allow = true;
  closeButton(ctx).click();
  assert.equal(ctx.dialog.isOpen(), false);

  openDialog(ctx, { beforeClose: () => true });
  pressHost(ctx, host);
  assert.equal(ctx.dialog.isOpen(), false, 'an outside click closes when allowed');
});

test('a selection drag that ends on the scrim does not close the dialog', () => {
  const ctx = build();
  openDialog(ctx);
  ctx.dialog.setList({ groups: GROUPS });
  const host = ctx.document.getElementById('test-md');
  ctx.dialog.detailEl().dispatchEvent(new ctx.dom.window.MouseEvent('mousedown', { bubbles: true }));
  host.dispatchEvent(new ctx.dom.window.MouseEvent('mouseup', { bubbles: true }));
  assert.equal(ctx.dialog.isOpen(), true);
});

test('reopening after close gives a fresh list and selection', () => {
  const ctx = build();
  openDialog(ctx);
  ctx.dialog.setList({ groups: GROUPS, selectedId: 'c' });
  ctx.dialog.close();
  const { calls } = openDialog(ctx);
  assert.equal(options(ctx).length, 0);
  assert.equal(ctx.dialog.selectedId(), null);
  ctx.dialog.setList({ groups: GROUPS });
  assert.equal(ctx.dialog.selectedId(), 'a');
  assert.deepEqual(calls.map((c) => c.id), ['a']);
  ctx.dialog.destroy();
  assert.equal(ctx.document.getElementById('test-md'), null);
});

test('without a manager the shell is inert while open, restored after, and Escape closes', () => {
  const ctx = build({ withManager: false });
  const shell = ctx.document.getElementById('appShell');
  shell.setAttribute('inert', '');
  const second = ctx.document.createElement('div');
  second.id = 'other';
  ctx.document.body.appendChild(second);
  const opener = ctx.document.getElementById('opener');
  opener.focus();
  openDialog(ctx, { inertTargets: () => [shell, second] });
  assert.equal(isInert(second), true);
  assert.equal(isInert(shell), true);
  key(ctx, ctx.document.activeElement, 'Escape');
  assert.equal(ctx.dialog.isOpen(), false);
  assert.equal(isInert(second), false);
  assert.equal(isInert(shell), true, 'a prior inert state is restored, not cleared');
  shell.removeAttribute('inert');
  assert.equal(ctx.document.activeElement, opener);
});

test('without a manager the default inert target is #appShell', () => {
  const ctx = build({ withManager: false });
  const shell = ctx.document.getElementById('appShell');
  openDialog(ctx);
  assert.equal(isInert(shell), true);
  ctx.dialog.close();
  assert.equal(isInert(shell), false);
});

test('arrow keys, Home and End move selection and focus over enabled options only', () => {
  const ctx = build();
  const { calls } = openDialog(ctx);
  ctx.dialog.setList({ groups: GROUPS });
  const [a, b, c, d] = options(ctx);
  assert.equal(ctx.document.activeElement, a);
  key(ctx, a, 'ArrowDown');
  assert.equal(ctx.dialog.selectedId(), 'c', 'the disabled option is skipped');
  assert.equal(ctx.document.activeElement, c);
  assert.equal(c.getAttribute('tabindex'), '0');
  assert.equal(a.getAttribute('tabindex'), '-1');
  key(ctx, c, 'ArrowDown');
  assert.equal(ctx.dialog.selectedId(), 'd');
  key(ctx, d, 'ArrowDown');
  assert.equal(ctx.dialog.selectedId(), 'd', 'no wrap past the last option');
  key(ctx, d, 'Home');
  assert.equal(ctx.dialog.selectedId(), 'a');
  key(ctx, a, 'ArrowUp');
  assert.equal(ctx.dialog.selectedId(), 'a');
  key(ctx, a, 'End');
  assert.equal(ctx.dialog.selectedId(), 'd');
  assert.equal(ctx.document.activeElement, d);
  key(ctx, d, 'ArrowUp');
  assert.equal(ctx.dialog.selectedId(), 'c');
  assert.deepEqual(calls.map((x) => x.id), ['a', 'c', 'd', 'a', 'd', 'c']);
  assert.notEqual(b, ctx.document.activeElement);
});

test('click, Enter and Space select an option; a disabled option cannot be selected', () => {
  const ctx = build();
  const { calls } = openDialog(ctx);
  ctx.dialog.setList({ groups: GROUPS });
  const [, b, c, d] = options(ctx);
  b.click();
  assert.equal(ctx.dialog.selectedId(), 'a');
  c.click();
  assert.equal(ctx.dialog.selectedId(), 'c');
  assert.equal(ctx.document.activeElement, c);
  d.focus();
  const space = key(ctx, d, ' ');
  assert.equal(space.defaultPrevented, true);
  assert.equal(ctx.dialog.selectedId(), 'd');
  c.focus();
  key(ctx, c, 'Enter');
  assert.equal(ctx.dialog.selectedId(), 'c');
  assert.deepEqual(calls.map((x) => x.id), ['a', 'c', 'd', 'c']);
});
