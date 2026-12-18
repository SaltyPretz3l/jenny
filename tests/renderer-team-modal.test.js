'use strict';
// new-test-file: shared Team modal host (renderer/team/renderer-team-modal.js, C1) is a new surface.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { createModalHost } = require('../renderer/team/renderer-team-modal');
const { createOverlayManager } = require('../renderer/shell/renderer-overlay-manager');
const stepModal = require('../renderer/inventory/step-modal');

function makeEnv(t, { managed = true } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="appShell"><button id="trigger">Open</button><button id="next">Next</button></div></body>',
    { url: 'https://jenny.invalid/', pretendToBeVisual: true });
  const { window } = dom;
  const doc = window.document;
  const manager = managed ? createOverlayManager({ documentRef: doc }) : null;
  t.after(() => { if (manager) manager.dispose(); });
  return { window, doc, manager, trigger: doc.getElementById('trigger'), next: doc.getElementById('next') };
}

test('open mounts inv-step-modal with wide class, inert background, and danger-defaults focus to Cancel', (t) => {
  const { doc, manager, trigger } = makeEnv(t);
  trigger.focus();
  const host = createModalHost({ id: 'tm-one', doc, stepModal, overlayManager: manager });
  t.after(() => host.dispose());

  host.open({
    title: 'Remove member?',
    summary: 'They lose access right away.',
    tone: 'danger',
    wide: true,
    actions: [{ id: 'cancel', label: 'Cancel' }, { id: 'remove', label: 'Remove', variant: 'primary' }],
  });

  const dialog = doc.querySelector('[data-step-modal="tm-one"] [role="dialog"][aria-modal="true"]');
  assert.ok(dialog);
  assert.ok(dialog.classList.contains('inv-step-modal--wide'));
  assert.ok(dialog.classList.contains('inv-step-modal--danger'));
  assert.equal(doc.getElementById('appShell').hasAttribute('inert'), true);
  assert.equal(doc.activeElement.dataset.stepModalAction, 'cancel');
});

test('update preserves focused input selection, open details, and [data-team-secret] values across redraws', (t) => {
  const { doc, manager } = makeEnv(t);
  const host = createModalHost({ id: 'tm-upd', doc, stepModal, overlayManager: manager });
  t.after(() => host.dispose());

  const body = (note) => '<div class="team-modal-form">'
    + '<input id="nameField" type="text" value="Studio" />'
    + '<input id="pwField" type="password" data-team-secret="export-pw" value="" />'
    + '<details data-disclosure="more"><summary>Details</summary><p>Extra</p></details>'
    + `<p class="team-set-note">${note}</p>`
    + '</div>';

  host.open({ key: 'export', title: 'Export', bodyHtml: body('Counting…'), actions: [{ id: 'cancel', label: 'Cancel' }] });
  const name = doc.getElementById('nameField');
  const pw = doc.getElementById('pwField');
  const details = doc.querySelector('details[data-disclosure="more"]');
  pw.value = 'top-secret-pass';
  details.open = true;
  name.focus();
  name.setSelectionRange(2, 5);

  host.update({ key: 'export', title: 'Export', bodyHtml: body('4 messages'), actions: [{ id: 'cancel', label: 'Cancel' }] });

  assert.equal(doc.getElementById('pwField').value, 'top-secret-pass');
  assert.equal(doc.querySelector('details[data-disclosure="more"]').open, true);
  assert.equal(doc.activeElement, doc.getElementById('nameField'));
  assert.equal(doc.activeElement.selectionStart, 2);
  assert.equal(doc.activeElement.selectionEnd, 5);

  // Switching to a different step key refocuses and drops prior step secrets.
  host.open({ key: 'delete', title: 'Delete', tone: 'danger', bodyHtml: '<input id="pwField" type="password" data-team-secret="export-pw" value="" />',
    actions: [{ id: 'cancel', label: 'Cancel' }] });
  assert.equal(doc.getElementById('pwField').value, '');
  assert.equal(doc.activeElement.dataset.stepModalAction, 'cancel');
});

test('backdrop drag-out does not close; direct backdrop down+click closes unless canClose is false', (t) => {
  const { window, doc, manager } = makeEnv(t);
  let locked = false;
  const closes = [];
  const host = createModalHost({ id: 'tm-bd', doc, stepModal, overlayManager: manager, canClose: () => !locked, onClose: (r) => closes.push(r) });
  t.after(() => host.dispose());

  host.open({ title: 'Edit', bodyHtml: '<input id="f" type="text" />', actions: [{ id: 'cancel', label: 'Cancel' }] });
  const backdrop = host.mount();
  const input = doc.getElementById('f');

  // Dragging text selection from inside input onto backdrop must stay open.
  input.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  backdrop.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(host.isOpen(), true);
  assert.deepEqual(closes, []);

  // Direct backdrop click blocked while canClose() is false.
  locked = true;
  backdrop.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  backdrop.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(host.isOpen(), true);
  assert.deepEqual(closes, []);

  // Unlocked direct backdrop click closes.
  locked = false;
  backdrop.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  backdrop.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(host.isOpen(), false);
  assert.deepEqual(closes, ['backdrop']);
});

test('Escape and Cancel restore focus via callback (including neighbor) and Enter/Ctrl+Enter submit', (t) => {
  const { window, doc, manager, trigger, next } = makeEnv(t, { managed: false });
  trigger.focus();
  const actions = [];
  let removed = false;
  const host = createModalHost({
    id: 'tm-key', doc, stepModal, overlayManager: manager,
    onAction: (id) => actions.push(id),
    restoreFocus: () => (removed ? next : trigger),
  });
  t.after(() => host.dispose());

  host.open({
    title: 'Rename',
    bodyHtml: '<input id="r" type="text" value="alpha" /><textarea id="notes"></textarea>',
    selectText: true,
    submitAction: 'save',
    actions: [{ id: 'cancel', label: 'Cancel' }, { id: 'save', label: 'Save', variant: 'primary' }],
  });
  const input = doc.getElementById('r');
  assert.equal(doc.activeElement, input);
  assert.equal(input.selectionStart, 0);
  assert.equal(input.selectionEnd, 5);

  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.deepEqual(actions, ['save']);

  const area = doc.getElementById('notes');
  area.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.deepEqual(actions, ['save'], 'plain Enter in textarea does not submit');
  area.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
  assert.deepEqual(actions, ['save', 'save']);

  doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(host.isOpen(), false);
  assert.equal(doc.getElementById('appShell').hasAttribute('inert'), false);
  assert.equal(doc.activeElement, trigger);

  // When trigger is gone, restoreFocus moves to neighbor.
  removed = true;
  host.open({ title: 'Remove', actions: [{ id: 'cancel', label: 'Cancel' }] });
  host.mount().querySelector('[data-step-modal-action="cancel"]').click();
  assert.equal(host.isOpen(), false);
  assert.equal(doc.activeElement, next);
});

test('sync(null) closes without firing onClose, and dispose removes mount without restoring focus', (t) => {
  const { doc, manager, trigger } = makeEnv(t);
  trigger.focus();
  let closeCalls = 0;
  let restoreCalls = 0;
  const host = createModalHost({
    id: 'tm-disp', doc, stepModal, overlayManager: manager,
    onClose: () => { closeCalls += 1; },
    restoreFocus: () => { restoreCalls += 1; return trigger; },
  });

  host.sync({ title: 'One', actions: [{ id: 'close', label: 'Close' }] });
  assert.equal(host.isOpen(), true);
  host.sync(null);
  assert.equal(host.isOpen(), false);
  assert.equal(closeCalls, 0);
  assert.equal(restoreCalls, 1);

  host.sync({ title: 'Two', actions: [{ id: 'close', label: 'Close' }] });
  host.dispose();
  assert.equal(host.isOpen(), false);
  assert.equal(doc.querySelector('[data-step-modal="tm-disp"]'), null);
  assert.equal(closeCalls, 0);
  assert.equal(restoreCalls, 1);
  assert.equal(host.open({ title: 'After dispose' }), false);
});

test('review guards: disabled-focus fallback, spec.sig skip, sanitizeId, and same-tick step refocus', async (t) => {
  const { doc, manager } = makeEnv(t);
  const host = createModalHost({ id: 'tm:bad.id', doc, stepModal, overlayManager: manager });
  t.after(() => host.dispose());

  host.open({
    key: 'form',
    sig: 'idle',
    title: 'Save',
    bodyHtml: '<input id="sigInput" value="a" />',
    actions: [{ id: 'cancel', label: 'Cancel' }, { id: 'save', label: 'Save', variant: 'primary' }],
  });
  assert.equal(host.mount().getAttribute('data-step-modal'), 'team-modal');
  const input = doc.getElementById('sigInput');
  input.value = 'abc';
  host.open({ key: 'form', sig: 'idle', title: 'Save', bodyHtml: '<input id="sigInput" value="abc" />', actions: [{ id: 'cancel', label: 'Cancel' }, { id: 'save', label: 'Save', variant: 'primary' }] });
  assert.equal(doc.getElementById('sigInput'), input, 'matching spec.sig skips DOM replacement');

  // Disabling the currently focused button falls back to [role="dialog"] instead of document.body.
  const save = doc.querySelector('[data-step-modal-action="save"]');
  save.focus();
  host.open({ key: 'form', sig: 'busy', title: 'Save', bodyHtml: '<input id="sigInput" value="abc" />', actions: [{ id: 'cancel', label: 'Cancel' }, { id: 'save', label: 'Save', variant: 'primary', disabled: true }] });
  assert.equal(doc.activeElement, doc.querySelector('[role="dialog"]'));

  // Same-tick step transition beats step-modal.js initial open microtask.
  const stepHost = createModalHost({ id: 'tm-step', doc, stepModal, overlayManager: manager });
  t.after(() => stepHost.dispose());
  stepHost.open({ key: 'delete', tone: 'danger', title: 'Delete', actions: [{ id: 'cancel', label: 'Cancel' }] });
  stepHost.open({ key: 'export', title: 'Export', bodyHtml: '<input id="expField" />', initialFocus: 'field', actions: [{ id: 'cancel', label: 'Cancel' }] });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(doc.activeElement, doc.getElementById('expField'));
});
