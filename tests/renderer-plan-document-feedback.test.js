'use strict';

// Plan card: Keep planning's field (Cancel, Escape, Enter, kept words) and the 400-character step cap.
// Split from renderer-plan-document.test.js at its line cap.
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const documentUi = require('../renderer/features/renderer-plan-document');
const { createPlanDocumentController } = require('../renderer/chat/renderer-plan-document-controller');
const actionButton = require('../renderer/inventory/action-button');
const textField = require('../renderer/inventory/text-field');

test('a plan step keeps up to 400 characters', () => {
  const long = `Cap the header: ${'x'.repeat(374)}`; // 390 characters
  assert.equal(documentUi.normalizePlanDocument({ title: 'T', steps: [long] }).steps[0], long);
  assert.equal(documentUi.normalizePlanDocument({ title: 'T', steps: ['y'.repeat(450)] }).steps[0].length, 400);
});

test('Keep planning opens a two-row field that Cancel, Escape and a redraw keep; Enter sends, Shift+Enter does not', async () => {
  const markup = documentUi.fullDocumentMarkup({ tool_call_id: 'call-k', title: 'Ship it', steps: ['Build'], state: 'pending' });
  const dom = new JSDOM(`<!doctype html><body><main id="chatTimeline">${markup}</main></body>`, { pretendToBeVisual: true });
  const decisions = [];
  dom.window.jennyShell = { tools: { approve: async (...args) => { decisions.push(args); return true; } } };
  const controller = createPlanDocumentController({ windowRef: dom.window, actionButton, textField });
  const doc = dom.window.document;
  const tick = () => new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  const host = () => doc.querySelector('[data-plan-document]');
  const decisionsShown = () => [...host().querySelectorAll('[data-plan-decision]')].map((node) => node.dataset.planDecision);
  const type = (text) => {
    const field = host().querySelector('[data-plan-feedback]');
    field.value = text;
    field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    return field;
  };
  const key = (field, keyName, extra = {}) => field.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: keyName, bubbles: true, cancelable: true, ...extra }));

  host().querySelector('[data-plan-decision="feedback"]').click();
  let field = host().querySelector('[data-plan-feedback]');
  assert.equal(field.tagName, 'TEXTAREA');
  assert.equal(field.getAttribute('rows'), '2');
  assert.equal(doc.activeElement, field);
  assert.deepEqual(decisionsShown(), ['cancel', 'rejected']);
  assert.equal(host().querySelector('[data-plan-decision="cancel"]').textContent.trim(), 'Cancel');
  type('Add rollback.');

  host().querySelector('[data-plan-decision="cancel"]').click();
  assert.deepEqual(decisionsShown(), ['feedback', 'accepted', 'approved_auto', 'approved'], 'Cancel brings the four buttons back');
  assert.equal(doc.activeElement.dataset.planDecision, 'feedback');
  host().querySelector('[data-plan-decision="feedback"]').click();
  field = host().querySelector('[data-plan-feedback]');
  assert.equal(field.value, 'Add rollback.', 'the typed words survive a Cancel');

  key(field, 'Escape');
  assert.deepEqual(decisionsShown(), ['feedback', 'accepted', 'approved_auto', 'approved'], 'Escape goes back too');
  host().querySelector('[data-plan-decision="feedback"]').click();

  // A redraw with the field open reopens it with the words.
  doc.getElementById('chatTimeline').innerHTML = markup;
  await tick();
  field = host().querySelector('[data-plan-feedback]');
  assert.ok(field, 'the field is still open after a redraw');
  assert.equal(field.value, 'Add rollback.');
  // A reused tool call id with another plan does not inherit the words.
  doc.getElementById('chatTimeline').innerHTML = documentUi.fullDocumentMarkup({ tool_call_id: 'call-k', title: 'Other', steps: ['Else'], state: 'pending' });
  await tick();
  assert.equal(host().querySelector('[data-plan-feedback]'), null);
  doc.getElementById('chatTimeline').innerHTML = markup;
  await tick();
  field = host().querySelector('[data-plan-feedback]');
  assert.equal(field.value, 'Add rollback.');
  assert.equal(key(field, 'Enter', { repeat: true }), true, 'a held Enter from the button does not send');

  field = type('Add rollback and a test.');
  assert.equal(key(field, 'Enter', { shiftKey: true }), true, 'Shift+Enter is left to the textarea');
  await tick();
  assert.equal(decisions.length, 0);
  assert.equal(key(field, 'Enter'), false, 'Enter is taken');
  await tick();
  assert.deepEqual(decisions, [['call-k', { decision: 'rejected', feedback: 'Add rollback and a test.' }]]);
  controller.dispose();
  dom.window.close();
});

// JB-506: only #chatTimeline was watched, so a plan in the second pane had no buttons at all.
test('a plan in the second pane gets its buttons, takes no focus from the first, and is let go with its pane', async () => {
  const markup = (id, state) => documentUi.fullDocumentMarkup({ tool_call_id: id, title: `Plan ${id}`, steps: ['Build'], state, plan_id: `plan-${id}` });
  const dom = new JSDOM(`<!doctype html><body><section id="chatView"><div class="chat-pane" data-pane-id="0">`
    + `<main id="chatTimeline" data-chat-node="chatTimeline">${markup('zero', 'accepted')}</main><textarea id="chatInput"></textarea></div></section></body>`,
  { pretendToBeVisual: true });
  const decisions = [];
  dom.window.jennyShell = { tools: { approve: async (...args) => { decisions.push(args); return true; } } };
  const doc = dom.window.document;
  const tick = () => new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  const controller = createPlanDocumentController({ windowRef: dom.window, actionButton, textField });
  const box = doc.getElementById('chatInput');
  box.focus();
  const openPane = (html) => {
    const pane = doc.createElement('div');
    pane.className = 'chat-pane';
    pane.dataset.paneId = '1';
    pane.dataset.paneFocused = 'false';
    pane.innerHTML = `<main data-chat-node="chatTimeline">${html}</main>`;
    doc.getElementById('chatView').append(pane);
    return pane;
  };
  const buttons = (rootNode) => [...rootNode.querySelectorAll('[data-plan-decision]')].map((node) => node.dataset.planDecision);

  let side = openPane('');
  await tick();
  side.firstChild.innerHTML = markup('side', 'pending');
  await tick();
  assert.deepEqual(buttons(side), ['feedback', 'accepted', 'approved_auto', 'approved']);
  assert.equal(doc.activeElement, box, 'the box the person types in keeps the caret');
  assert.ok(doc.querySelector('#chatTimeline [data-action="plan-build-accepted"]'), 'each chat has its own latest plan');
  side.querySelector('[data-plan-decision="approved"]').click();
  await tick();
  assert.deepEqual(decisions.map(([ref, payload]) => [ref, payload.decision]), [['side', 'approved']]);

  // Closed and opened again with its plan already drawn.
  side.remove();
  await tick();
  side = openPane(markup('again', 'pending'));
  await tick();
  assert.deepEqual(buttons(side), ['feedback', 'accepted', 'approved_auto', 'approved']);
  controller.dispose();
  side.querySelector('[data-plan-decision="approved"]').click();
  await tick();
  assert.equal(decisions.length, 1, 'nothing is left listening');
  dom.window.close();
});
