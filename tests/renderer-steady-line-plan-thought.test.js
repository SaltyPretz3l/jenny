// new-test-file: the settled thought's own row above a pending plan card (renderer-steady-line.js, renderer-steady-line-moment.js)
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createTurnRowListUtils } = require('../renderer/chat/renderer-turn-row-list-utils');
const { createTurnWordsClock } = require('../renderer/chat/renderer-turn-words-clock');
const { createSteadyLine } = require('../renderer/chat/renderer-steady-line');

const TURN = 'turn-1';
const think = (id, text, streaming = false) => ({
  row_id: `row:${id}`, turn_id: TURN, kind: 'reasoning', streaming, payload: { thinking_id: id, entries: [{ text }] },
});
const tool = (id, state) => ({
  row_id: `row:${id}`, turn_id: TURN, kind: 'tool_call', tool_call_id: id, payload: { tool_call_id: id, tool_name: 'run_command', state, input: { command: 'ls' } },
});
const plan = () => ({ row_id: 'row:plan', turn_id: TURN, kind: 'plan_document', payload: { plan_id: 'p1', state: 'pending' } });

function createRig(t) {
  const clock = createTurnWordsClock({ now: () => 1000, setTimeoutFn: () => 0, clearTimeoutFn() {} });
  const dom = new JSDOM('<!doctype html><body><div class="chat-timeline" data-transcript-view="thinking"><div id="c0"></div></div></body>', { pretendToBeVisual: true });
  const steady = createSteadyLine({
    clock, now: () => 1000, schedule() {}, documentRef: dom.window.document, MutationObserverRef: dom.window.MutationObserver,
  });
  const list = createTurnRowListUtils({
    buildRowId: (row) => `${row.turn_id}:${row.kind}:${row.tool_call_id || row.row_id}`,
    isStreamingRow: (row) => row.streaming === true,
    buildRowBodyMarkup(row) {
      if (row.kind === 'reasoning') return `<div class="reasoning-row-block"${row.streaming ? ' data-reasoning-live-tail="true"' : ''}><p>${row.payload.entries[0].text}</p></div>`;
      if (row.kind === 'plan_document') return '<div class="plan-document">The plan</div>';
      return `<div class="tool-call-row" data-tool-status="${row.payload.state}">${row.payload.tool_name}</div>`;
    },
  });
  t.after(() => { steady.dispose(); dom.window.close(); });
  const render = (rows) => {
    const previous = globalThis.rendererSteadyLine;
    globalThis.rendererSteadyLine = steady;
    try {
      return list.buildTurnRowListMarkup(rows, [], { transcriptView: 'thinking', sessionId: 's1', turnId: TURN, projectionContext: {}, turnLive: true });
    } finally { globalThis.rendererSteadyLine = previous; }
  };
  const paint = (rows) => { dom.window.document.getElementById('c0').innerHTML = render(rows); steady.mount(); };
  return { dom, steady, render, paint };
}

const childRows = (html) => [...JSDOM.fragment(html).firstElementChild.children];

test('a pending plan has the settled thought right above it; the line stays last and below', (t) => {
  const { render } = createRig(t);
  render([think('a', 'Plan it. More words.', true)]); // the thought streamed first
  const rows = childRows(render([think('a', 'Plan it. More words.'), plan()]));
  assert.deepEqual(rows.map((row) => row.getAttribute('data-row-kind')), ['reasoning', 'now_line', 'plan_document', 'now_line']);
  const [, thought, , line] = rows;
  assert.equal(thought.getAttribute('data-row-id'), 'turn-1:now_line:thought');
  assert.ok(thought.querySelector('.now-thought-shell .now-thought-header-name'), 'the Last thought header is up there');
  assert.equal(thought.querySelector('[data-steady-line]'), null);
  assert.equal(line.getAttribute('data-row-id'), 'turn-1:now_line');
  assert.equal(line.querySelector('.now-thought-shell'), null);
  assert.equal(line.querySelector('.turn-activity-label').textContent, 'Review the plan above');
});

test('any other moment keeps the thought in the line\'s own row', (t) => {
  const { render } = createRig(t);
  render([think('a', 'Done. More.', true)]);
  const rows = childRows(render([think('a', 'Done. More.'), tool('c1', 'running')]));
  assert.ok(rows[rows.length - 1].querySelector('.now-thought-shell'));
  assert.equal(rows.some((row) => row.getAttribute('data-row-id') === 'turn-1:now_line:thought'), false);
});

test('the Last thought header above a pending plan toggles the window and a repaint keeps it closed', (t) => {
  const { dom, steady, paint } = createRig(t);
  const doc = dom.window.document;
  doc.addEventListener('click', (event) => steady.handleToggle(event));
  paint([think('a', 'Plan it. More words.', true)]);
  paint([think('a', 'Plan it. More words.'), plan()]);
  const header = doc.querySelector('[data-row-id="turn-1:now_line:thought"] [data-thought-toggle="true"]');
  const win = () => doc.querySelector('[data-row-id="turn-1:now_line:thought"] .now-window');
  assert.ok(header && win());
  assert.equal(win().hidden, false);
  header.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.equal(win().hidden, true);
  assert.equal(header.getAttribute('aria-expanded'), 'false');
  paint([think('a', 'Plan it. More words.'), plan()]);
  assert.equal(win().hidden, true);
});

test('the chat workbench loads the moment module before the steady line that uses it', () => {
  const names = require('../renderer/shell/renderer-ide-script-manifest').chatWorkbench.map(([src]) => src);
  const moment = names.indexOf('renderer/chat/renderer-steady-line-moment.js');
  assert.ok(moment >= 0);
  assert.ok(moment < names.indexOf('renderer/chat/renderer-steady-line.js'));
});
