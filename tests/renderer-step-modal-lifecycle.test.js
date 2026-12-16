'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createOverlayManager } = require('../renderer/shell/renderer-overlay-manager');
const { createLifecycle, renderStepModal } = require('../renderer/inventory/step-modal');

function buildDom() {
  const dom = new JSDOM('<!doctype html><html><body>'
    + '<button id="trigger">Open setup</button>'
    + '<main id="appShell"></main>'
    + '<div id="modalRoot"></div>'
    + '</body></html>');
  return { dom, documentRef: dom.window.document };
}

test('renderStepModal exposes a focus fallback and associates its summary', () => {
  const html = renderStepModal({ id: 'endpoint', title: 'Endpoint', summary: 'Choose a local endpoint.' });
  assert.match(html, /tabindex="-1"/);
  assert.match(html, /aria-describedby="endpoint-summary"/);
  assert.match(html, /id="endpoint-summary"/);
  assert.doesNotMatch(renderStepModal({ id: 'blank', title: 'Blank', status: '  ' }), /inv-step-modal-status/, 'a blank status renders no pill');
  assert.match(renderStepModal({ id: 'paused', title: 'Paused', status: 'Paused' }), /<span class="inv-step-modal-status">Paused<\/span>/);
});

test('renderStepModal keeps only safe className tokens and renders footerLeadHtml before the actions', () => {
  const plain = renderStepModal({ id: 'plain', title: 'Plain', actions: [{ id: 'go', label: 'Go' }] });
  assert.equal(plain, renderStepModal({ id: 'plain', title: 'Plain', className: '', footerLeadHtml: '', actions: [{ id: 'go', label: 'Go' }] }),
    'empty options leave existing callers byte-for-byte the same');

  const html = renderStepModal({
    id: 'sheet',
    title: 'Sheet',
    className: 'first-run-sheet Bad_Token first-run-sheet--single "x 9lives',
    footerLeadHtml: '<p class="lead">Why</p>',
    actions: [{ id: 'go', label: 'Go', variant: 'primary' }],
  });
  assert.match(html, /<section class="inv-step-modal inv-step-modal--default first-run-sheet first-run-sheet--single"/);
  assert.doesNotMatch(html, /Bad_Token|9lives|&quot;x/);
  assert.match(html, /<footer class="inv-step-modal-actions"><p class="lead">Why<\/p><button/, 'the lead is the footer\'s first child');

  const leadOnly = renderStepModal({ id: 'lead', title: 'Lead', footerLeadHtml: '<p>Only</p>' });
  assert.match(leadOnly, /<footer class="inv-step-modal-actions"><p>Only<\/p><\/footer>/, 'a lead alone still renders the footer');
  assert.doesNotMatch(renderStepModal({ id: 'none', title: 'None' }), /<footer/);
});

test('managed lifecycle traps ownership in the overlay manager and restores background/focus', async () => {
  const { dom, documentRef } = buildDom();
  const trigger = documentRef.getElementById('trigger');
  const appShell = documentRef.getElementById('appShell');
  const modalRoot = documentRef.getElementById('modalRoot');
  modalRoot.innerHTML = renderStepModal({
    id: 'endpoint',
    title: 'Endpoint',
    actions: [{ id: 'save', label: 'Save', variant: 'primary' }],
  });
  trigger.focus();
  const manager = createOverlayManager({ documentRef });
  let lifecycle;
  lifecycle = createLifecycle({
    documentRef,
    mountRoot: modalRoot,
    overlayManager: manager,
    inertTargets: [appShell],
  });

  assert.equal(lifecycle.open({ id: 'setup-endpoint', onRequestClose: () => lifecycle.close() }), true);
  await Promise.resolve();
  assert.equal(manager.isOpen('setup-endpoint'), true);
  assert.equal(appShell.hasAttribute('inert'), true);
  assert.equal(documentRef.activeElement.getAttribute('data-step-modal-action'), 'save');

  documentRef.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
    key: 'Escape', bubbles: true, cancelable: true,
  }));
  assert.equal(lifecycle.isOpen(), false);
  assert.equal(manager.getDepth(), 0);
  assert.equal(appShell.hasAttribute('inert'), false);
  assert.equal(documentRef.activeElement, trigger);
  dom.window.close();
});

test('fallback lifecycle owns Escape, inert restoration, and disposal when the manager is missing', async () => {
  const { dom, documentRef } = buildDom();
  const appShell = documentRef.getElementById('appShell');
  const modalRoot = documentRef.getElementById('modalRoot');
  modalRoot.innerHTML = renderStepModal({
    id: 'workspace',
    title: 'Workspace',
    actions: [{ id: 'cancel', label: 'Cancel' }],
  });
  const logs = [];
  let closeRequests = 0;
  const lifecycle = createLifecycle({
    documentRef,
    mountRoot: modalRoot,
    inertTargets: () => [appShell],
    appendClientLog: (...args) => logs.push(args),
  });
  lifecycle.open({ id: 'setup-workspace', onRequestClose: () => { closeRequests += 1; lifecycle.close(); } });
  lifecycle.dispose();
  lifecycle.dispose();
  await Promise.resolve();

  documentRef.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
    key: 'Escape', bubbles: true, cancelable: true,
  }));
  assert.equal(closeRequests, 0, 'dispose removed the fallback listener');
  assert.equal(appShell.hasAttribute('inert'), false);
  assert.equal(lifecycle.open({ id: 'later' }), false);
  assert.ok(logs.some((entry) => entry[1] === 'step_modal.overlay_manager_unavailable'));
  dom.window.close();
});

test('row 250 (owner 2026-12-15): dialog actions are the shared .btn, and a danger dialog\'s primary is the danger variant', () => {
  const actions = [
    { id: 'cancel', label: 'Cancel' },
    { id: 'skip', label: 'Skip', variant: 'ghost' },
    { id: 'go', label: 'Go', variant: 'primary' },
  ];
  const classesOf = (html, id) => html.match(new RegExp(`class="([^"]+)" data-step-modal-action="${id}"`))[1].split(' ');
  const plain = renderStepModal({ id: 'plain', title: 'T', actions });
  assert.deepEqual(classesOf(plain, 'cancel').slice(0, 1), ['btn']);
  assert.deepEqual(classesOf(plain, 'skip').slice(0, 2), ['btn', 'btn--ghost']);
  assert.deepEqual(classesOf(plain, 'go').slice(0, 2), ['btn', 'btn--primary']);
  assert.ok(classesOf(plain, 'go').includes('inv-step-modal-action--primary'), 'the hook class stays');
  const danger = renderStepModal({ id: 'danger', tone: 'danger', title: 'T', actions });
  assert.deepEqual(classesOf(danger, 'go').slice(0, 2), ['btn', 'btn--danger']);
  const { loadCascade } = require('./helpers/css-cascade');
  const css = loadCascade();
  assert.deepEqual(css.rulesMatching(/\.inv-step-modal-action\b/).map((rule) => rule.selector), [], 'no private action look is left');
});
