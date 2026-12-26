'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const documentUi = require('../renderer/features/renderer-plan-document');
const { createPlanDocumentController } = require('../renderer/chat/renderer-plan-document-controller');
const actionButton = require('../renderer/inventory/action-button');
const textField = require('../renderer/inventory/text-field');

function mountPlan(plan, onApprove) {
  const dom = new JSDOM(`<!doctype html><body><main id="chatTimeline">${documentUi.fullDocumentMarkup(plan)}</main></body>`, { pretendToBeVisual: true });
  dom.window.jennyShell = { tools: { approve: async (...args) => { onApprove?.(args); return true; } } };
  const controller = createPlanDocumentController({ windowRef: dom.window, actionButton, textField });
  return { dom, controller, host: dom.window.document.querySelector('[data-plan-document]') };
}

async function rerender(dom, plan) {
  const timeline = dom.window.document.getElementById('chatTimeline');
  timeline.innerHTML = documentUi.fullDocumentMarkup(plan);
  await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  return timeline.querySelector('[data-plan-document]');
}

function editFirstStep(dom, host, value) {
  host.querySelector('[data-plan-step-text]').click();
  const input = host.querySelector('[data-plan-step-index="0"] input');
  input.value = value;
  return input;
}

test('a re-render keeps committed plan edits, and the decision sends them', async () => {
  const decisions = [];
  const plan = { tool_call_id: 'draft', title: 'T', steps: ['A', 'B', 'C'], state: 'pending' };
  const { dom, controller, host } = mountPlan(plan, (args) => decisions.push(args));
  editFirstStep(dom, host, 'A edited').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  host.querySelector('[data-plan-step-index="2"] [data-plan-remove-step]').click();
  host.querySelector('[data-plan-title]').click();
  const title = host.querySelector('[data-plan-title] input');
  title.value = 'T edited';
  title.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  const again = await rerender(dom, plan);
  assert.equal(again.querySelector('[data-plan-title]').textContent, 'T edited');
  assert.deepEqual([...again.querySelectorAll('[data-plan-step-text]')].map((step) => step.dataset.planStepRaw), ['A edited', 'B']);
  assert.equal(again.querySelector('[data-plan-edited]').hidden, false);
  assert.match(again.querySelector('.plan-document__meta').textContent, /^2 steps/);
  again.querySelector('[data-plan-decision="approved"]').click();
  await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  assert.deepEqual(decisions[0][1].plan, { title: 'T edited', steps: ['A edited', 'B'] });
  controller.dispose();
  dom.window.close();
});

test('a re-render commits an edit still open in its input', async () => {
  const plan = { tool_call_id: 'open', title: 'T', steps: ['A'], state: 'pending' };
  const { dom, controller, host } = mountPlan(plan);
  editFirstStep(dom, host, 'still typing');
  const again = await rerender(dom, plan);
  assert.equal(again.querySelector('[data-plan-step-text]').dataset.planStepRaw, 'still typing');
  controller.dispose();
  dom.window.close();
});

test('a draft never lands on a different plan that reuses the tool call id', async () => {
  const { dom, controller, host } = mountPlan({ tool_call_id: 'call_0', title: 'T', steps: ['A'], state: 'pending' });
  editFirstStep(dom, host, 'A edited').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  const other = await rerender(dom, { tool_call_id: 'call_0', title: 'Other', steps: ['X', 'Y'], state: 'pending' });
  assert.deepEqual([...other.querySelectorAll('[data-plan-step-text]')].map((step) => step.dataset.planStepRaw), ['X', 'Y']);
  assert.equal(other.querySelector('[data-plan-title]').textContent, 'Other');
  assert.equal(other.querySelector('[data-plan-edited]').hidden, true);
  controller.dispose();
  dom.window.close();
});

test('a settled decision clears the draft', async () => {
  const plan = { tool_call_id: 'done', title: 'T', steps: ['A'], state: 'pending' };
  const { dom, controller, host } = mountPlan(plan);
  editFirstStep(dom, host, 'A edited').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  host.querySelector('[data-plan-decision="approved"]').click();
  await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  const again = await rerender(dom, plan);
  assert.equal(again.querySelector('[data-plan-step-text]').dataset.planStepRaw, 'A');
  assert.equal(again.querySelector('[data-plan-edited]').hidden, true);
  controller.dispose();
  dom.window.close();
});

test('row 250: every plan disclosure shows exactly one shared chevron, leading on sections and trailing on receipts', () => {
  const plan = { plan_id: 'p1', title: 'Ship it', steps: ['Inspect', 'Run'], notes: 'Short note', verification: 'npm test', feedback: 'Cover rollback' };
  const markups = {
    pending: documentUi.fullDocumentMarkup({ ...plan, state: 'pending' }),
    receipt: documentUi.collapsedReceiptMarkup({ ...plan, state: 'accepted' }),
    version: documentUi.fullDocumentMarkup({ ...plan, state: 'superseded' }, { version: 1 }),
  };
  for (const [name, markup] of Object.entries(markups)) {
    const doc = new JSDOM(`<body>${markup}</body>`).window.document;
    for (const details of doc.querySelectorAll('details')) {
      const summary = details.querySelector(':scope > summary');
      const leading = details.classList.contains('inv-disclosure');
      const spans = summary.querySelectorAll('.inv-disclosure-chevron');
      assert.equal(leading ? 0 : spans.length, leading ? 0 : 1, `${name}: ${details.className} has one chevron`);
      assert.equal(leading ? spans.length : 0, 0, `${name}: a leading section has no extra span`);
      if (!leading) {
        assert.ok(spans[0].classList.contains('inv-disclosure-chevron--trailing'), `${name}: receipt chevron is trailing`);
        assert.equal(spans[0].getAttribute('aria-hidden'), 'true');
        assert.equal(spans[0].textContent, '', 'decorative: no text');
      }
      assert.doesNotMatch(summary.textContent, /[\u25B6-\u25BF\u2039\u203A\u276F]/, `${name}: no literal glyph`);
    }
  }
  const sections = new JSDOM(`<body>${markups.pending}</body>`).window.document.querySelectorAll('details.plan-document__section.inv-disclosure');
  assert.equal(sections.length, 2, 'Notes and How it gets checked both opt in');
});

// Live gates 2026-12-22: the text before a waiting plan stayed marked as live, so its mockup showed as raw HTML.
test('the text before a plan is drawn finished while the plan waits, and live otherwise', () => {
  const { createTurnRowListUtils } = require('../renderer/chat/renderer-turn-row-list-utils');
  const rowList = createTurnRowListUtils({ isStreamingRow: (row) => row.kind === 'assistant_text',
    buildRowBodyMarkup: (row, _messages, options) => `<p>${row.kind} ${options.isStreaming ? 'live' : 'finished'}</p>` });
  const text = { row_id: 'text', turn_id: 't', kind: 'assistant_text', payload: { text: 'Here is the page.' } };
  const plan = (state) => ({ row_id: 'plan', turn_id: 't', kind: 'plan_document', payload: { plan_id: 'p', state } });
  const markup = (rows) => rowList.buildTurnRowListMarkup(rows, [], { turnRows: rows });
  assert.match(markup([text]), /data-streaming-row="true"[\s\S]*assistant_text live/);
  const waiting = markup([text, plan('pending')]);
  assert.match(waiting, /assistant_text finished/);
  assert.doesNotMatch(waiting, /data-streaming-row/);
  assert.match(markup([text, plan('approved')]), /assistant_text live/);
});

test('a repaint that keeps the card but empties its buttons gets them back, with the edits', async () => {
  const plan = { tool_call_id: 'reload', title: 'T', steps: ['A', 'B'], state: 'pending' };
  const { dom, controller, host } = mountPlan(plan);
  editFirstStep(dom, host, 'A edited').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  const painted = new JSDOM(documentUi.fullDocumentMarkup(plan)).window.document.querySelector('[data-plan-document]');
  host.innerHTML = painted.innerHTML;
  await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  assert.equal(host.querySelectorAll('[data-plan-actions] [data-plan-decision]').length, 4);
  assert.equal(host.querySelector('[data-plan-step-text]').dataset.planStepRaw, 'A edited');
  host.querySelector('[data-plan-actions]').replaceChildren();
  await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  assert.equal(host.querySelectorAll('[data-plan-actions] [data-plan-decision]').length, 4);
  controller.dispose();
  dom.window.close();
});
