'use strict';

// The steps heading (row 192) in the Thinking and Everything views, and its
// notes-between-steps amendment (C15, docs/plans/CHAT_TURN_SPEC_2026-11-23.md):
// mid-turn text stays in place and the steps between two notes fold into one
// run line, in the render lane, the toggles and the live patch lane.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const toolCallUtils = require('../renderer/chat/tool-call-utils');
const { createTurnRowListUtils } = require('../renderer/chat/renderer-turn-row-list-utils');
const toolRenderUtils = require('../renderer/chat/renderer-turn-row-tool-render-utils');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

function toolRow(callId, toolName, extra = {}) {
  return {
    row_id: `row:${callId}`,
    turn_id: 'turn-1',
    kind: 'tool_call',
    tool_call_id: callId,
    payload: { tool_call_id: callId, tool_name: toolName, state: 'completed', input: extra.input || {}, ...(extra.payload || {}) },
  };
}

function createList() {
  return createTurnRowListUtils({
    buildRowId: (row) => `${row.turn_id}:${row.kind}:${row.tool_call_id || row.row_id}`,
    buildRowBodyMarkup(row) {
      if (row.kind === 'assistant_text') return `<p>${row.payload.text}</p>`;
      if (row.kind === 'reasoning') return `<div class="reasoning-row-stack" data-reasoning-status="${row.payload.status || 'complete'}">Thinking</div>`;
      if (row.kind === 'system_notice') return '<div class="error-card">Failed</div>';
      if (row.kind === 'approval_gap') {
        const resolved = row.payload.state === 'resolved';
        return `<div class="approval-gap-row" data-approval-status="${resolved ? 'resolved' : (row.payload.card_state || 'pending')}">${resolved ? '<span class="sr-only">Allowed once</span>' : 'Allow?'}</div>`;
      }
      const status = row.payload.state;
      const own = row.payload.own_content ? ' data-run-foldable="false"' : '';
      return `<div class="tool-call-row tool-call-row--minimal" data-tool-status="${status}" data-is-error="${status === 'errored'}"${own}>${row.payload.tool_name}</div>`;
    },
  });
}

const RUN_ROWS = [
  { row_id: 'row:intro', turn_id: 'turn-1', kind: 'assistant_text', payload: { text: 'Let me look.' } },
  toolRow('c1', 'grep_search', { input: { pattern: 'x' } }),
  { row_id: 'row:think', turn_id: 'turn-1', kind: 'reasoning', payload: {} },
  toolRow('c2', 'read_file', { input: { path: 'a.js' } }),
  toolRow('c3', 'run_command', { input: { command: 'npm test' }, payload: { state: 'errored' } }),
  { row_id: 'row:answer', turn_id: 'turn-1', kind: 'assistant_text', payload: { text: 'Found it.' } },
];

function ledgerDom(rows, options = {}) {
  const html = createList().buildTurnRowListMarkup(rows, [], {
    transcriptView: 'thinking', sessionId: 's1', turnId: 'turn-1', projectionContext: {}, ...options,
  });
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`);
  const document = dom.window.document;
  const heading = document.querySelector('.chat-row[data-row-kind="work_ledger"]');
  const row = (id) => document.querySelector(`.chat-row[data-row-id="${id}"]`);
  const shown = (id) => row(id).getAttribute('data-ledger-show') === 'true';
  const member = (id) => row(id).hasAttribute('data-ledger-member');
  const text = (selector) => heading?.querySelector(selector)?.textContent.replace(/\s+/g, ' ').trim();
  const runText = (id) => row(`turn-1:tool_run:${id}`).querySelector('.tool-run-toggle').textContent.replace(/\s+/g, ' ').trim();
  return { dom, document, html, heading, row, shown, member, text, runText };
}

const reads = (count, state = 'completed', from = 1) => Array.from({ length: count }, (_, index) => toolRow(`r${from + index}`, 'read_file', { input: { path: `f${from + index}.js` }, payload: { state } }));
const say = (id, phase = 'intermediate') => ({ row_id: `row:${id}`, turn_id: 'turn-1', kind: 'assistant_text', assistant_phase: phase, payload: { text: id } });
const ids = (prefix, list) => list.map((id) => `turn-1:${prefix}:${id}`);
function withToolGlobals(fn) {
  const previous = globalThis.rendererTurnRowToolRenderUtils;
  const previousUtils = globalThis.toolCallUtils;
  globalThis.rendererTurnRowToolRenderUtils = toolRenderUtils;
  globalThis.toolCallUtils = toolCallUtils;
  try {
    return fn();
  } finally {
    toolRenderUtils.clearToolRowExpansionOverrides();
    globalThis.rendererTurnRowToolRenderUtils = previous;
    globalThis.toolCallUtils = previousUtils;
  }
}

test('a turn with steps gets one heading row, after its opening note; a turn without steps or in Answers gets none', () => {
  for (const transcriptView of ['thinking', 'everything']) {
    const { dom, document, heading } = ledgerDom(RUN_ROWS, { transcriptView });
    const list = document.querySelector('.turn-row-list');
    assert.equal(document.querySelectorAll('.chat-row[data-row-kind="work_ledger"]').length, 1, transcriptView);
    assert.equal(list.children[1], heading, 'the heading is the row after the opening note');
    assert.equal(list.firstElementChild.getAttribute('data-row-id'), 'turn-1:assistant_text:row:intro');
    assert.equal(heading.getAttribute('data-row-id'), 'turn-1:work_ledger');
    assert.ok(heading.querySelector('.tool-run-row > .tool-run-toggle[data-tool-run-toggle="true"][role="button"][tabindex="0"]'));
    assert.equal(list.querySelectorAll('.chat-row').length, list.children.length, 'steps stay flat siblings');
    dom.window.close();
  }
  const none = ledgerDom([{ row_id: 'row:a', turn_id: 'turn-1', kind: 'assistant_text', payload: { text: 'Hi.' } }]);
  assert.equal(none.heading, null, 'no steps: no heading');
  assert.doesNotMatch(none.html, /data-ledger-/);
  none.dom.window.close();
  assert.doesNotMatch(createList().buildTurnRowListMarkup(RUN_ROWS, [], { transcriptView: 'answers', sessionId: 's1', turnId: 'turn-1', projectionContext: {} }), /work_ledger|data-ledger-/);
});

test('row 206 C37: the heading follows the opening note of a turn, in the markup, the segment order and the patch lane; thinking or a step first keeps it on top', () => {
  const { setOuterHtmlPreservingCodeScroll } = require('../renderer/chat/renderer-stream-dom-patch-utils');
  const order = (rows, options = {}) => {
    const segments = [];
    const { dom, document, html } = ledgerDom(rows, { ...options, rowListSegmentSink: segments });
    const dom_ids = [...document.querySelectorAll('.turn-row-list > .chat-row')].map((node) => node.getAttribute('data-row-id'));
    dom.window.close();
    assert.deepEqual(segments.filter((segment) => segment.kind === 'row').map((segment) => segment.id), dom_ids, 'the segments come in the DOM order');
    return { ids: dom_ids, segments, html };
  };
  const think = { row_id: 'row:th', turn_id: 'turn-1', kind: 'reasoning', payload: { status: 'complete' } };
  const noteRows = (state) => [say('n1'), toolRow('a', 'read_file', { payload: { state } }), toolRow('b', 'read_file', { payload: { state } }), say('ans', 'final_answer')];
  for (const turnLive of [true, false]) {
    const { ids: rowIds, html } = order(noteRows('completed'), { turnLive });
    assert.deepEqual(rowIds.slice(0, 3), ['turn-1:assistant_text:row:n1', 'turn-1:work_ledger', 'turn-1:tool_run:a'], `turnLive ${turnLive}: note, heading, run line`);
    assert.deepEqual(html.match(/data-ledger-lead="true"[^>]*row:n1"|data-ledger-lead/g)?.length, 1, 'only the note before the heading is marked');
  }
  assert.equal(order([think, step('a')('completed'), step('b')('completed')]).ids[0], 'turn-1:work_ledger', 'thinking first: the heading stays on top');
  assert.equal(order([step('a')('completed'), step('b')('completed'), say('ans', 'final_answer')]).ids[0], 'turn-1:work_ledger', 'a step first: the heading stays on top');
  assert.equal(order([say('n1'), think, step('a')('completed'), step('b')('completed')]).ids[0], 'turn-1:work_ledger', 'a note then thinking is not an opening note');
  assert.equal(order([say('n1'), step('a')('completed'), say('n2'), step('b')('completed')]).ids[1], 'turn-1:work_ledger', 'a lone first step counts as the first step');

  // The patch lane: the running turn becomes the one with its heading drawn; no stale heading is left on top.
  const shell = (segments) => `<div class="chat-thread-root"><article class="chat-entry assistant" data-message-id="a1"><div class="turn-row-list" data-turn-row-list="true" data-turn-live="true">${segments.map((segment) => segment.markup).join('')}</div></article></div>`;
  const dom = new JSDOM('<!doctype html><body></body>');
  try {
    const before = order(noteRows('running'), { turnLive: true });
    const after = order(noteRows('completed'), { turnLive: true });
    const host = dom.window.document.createElement('div');
    // A DOM left with the heading on top (an older render) is put right, with no second heading.
    host.innerHTML = shell([...before.segments.filter((segment) => segment.id === 'turn-1:work_ledger'), ...before.segments.filter((segment) => segment.id !== 'turn-1:work_ledger')]);
    const root = host.firstElementChild;
    dom.window.document.body.appendChild(root);
    const note = root.querySelector('[data-row-id="turn-1:assistant_text:row:n1"]');
    setOuterHtmlPreservingCodeScroll(root, shell(after.segments), { rowListSegments: after.segments, rowListHostId: 'a1' });
    const patched = [...root.querySelectorAll('.turn-row-list > .chat-row')].map((node) => node.getAttribute('data-row-id'));
    assert.deepEqual(patched, after.ids, 'the patch lane lands the rows in the full-render order');
    assert.equal(patched.filter((id) => id === 'turn-1:work_ledger').length, 1, 'one heading');
    assert.strictEqual(root.querySelector('[data-row-id="turn-1:assistant_text:row:n1"]'), note, 'the note keeps its node');
  } finally {
    dom.window.close();
  }
});

test('a finished turn keeps its text in view and folds the steps between notes into one run line', () => {
  const { dom, heading, shown, member, text, runText } = ledgerDom(RUN_ROWS);
  assert.equal(text('.tool-run-summary'), 'Searched once, read a file, ran a command');
  assert.equal(text('.tool-run-failed'), '1 failed');
  assert.equal(heading.querySelector('.status-dot'), null, 'the heading has no dot');
  assert.equal(heading.querySelector('[data-tool-run-toggle]').getAttribute('aria-expanded'), 'false');
  assert.ok(member('turn-1:assistant_text:row:intro') && shown('turn-1:assistant_text:row:intro'), 'the text before the steps stays in view');
  assert.ok(!shown('turn-1:tool_run:c1'), 'the only group: the heading says it, so its line is not drawn twice');
  assert.equal(runText('c1'), 'Searched once, read a file, ran a command 1 failed');
  for (const id of ['turn-1:tool_call:c1', 'turn-1:reasoning:row:think', 'turn-1:tool_call:c2', 'turn-1:tool_call:c3']) {
    assert.ok(member(id) && !shown(id), `${id} is folded into the run line`);
  }
  assert.equal(member('turn-1:assistant_text:row:answer'), false, 'the answer is not part of the steps');
  dom.window.close();
});

test('a finished turn with no text folds whole under the heading, as before', () => {
  const many = ledgerDom(reads(3));
  assert.equal(many.text('.tool-run-summary'), 'Read 3 files');
  assert.ok([...ids('tool_call', ['r1', 'r2', 'r3']), 'turn-1:tool_run:r1'].every((id) => !many.shown(id)));
  many.dom.window.close();
  const one = ledgerDom(reads(1));
  assert.equal(one.text('.tool-run-summary'), 'Read a file');
  assert.equal(one.heading.querySelector('.tool-run-failed'), null);
  assert.equal(one.shown('turn-1:tool_call:r1'), false);
  one.dom.window.close();
});

test('notes stay where they were written, live and settled; each stretch of steps is one line, a lone step its own row', () => {
  const rows = [say('n1', 'commentary'), ...reads(2), say('n2'), ...reads(2, 'completed', 3), say('n3'), ...reads(1, 'completed', 5), say('ans', 'final_answer')];
  for (const turnLive of [false, true]) {
    const { dom, document, shown, member, runText } = ledgerDom(rows, { turnLive });
    assert.ok(ids('assistant_text', ['row:n1', 'row:n2', 'row:n3']).every((id) => member(id) && shown(id)), `notes in view (live ${turnLive})`);
    assert.deepEqual([...document.querySelectorAll('.chat-row[data-row-kind="tool_run"]')].map((node) => node.getAttribute('data-run-id')), ['r1', 'r3']);
    assert.ok(shown('turn-1:tool_run:r1') && shown('turn-1:tool_run:r3'));
    assert.equal(runText('r3'), 'Read 2 files');
    assert.ok(ids('tool_call', ['r1', 'r2', 'r3', 'r4']).every((id) => !shown(id)), 'run members fold');
    assert.ok(shown('turn-1:tool_call:r5'), 'a one-step stretch is its own row');
    assert.equal(member('turn-1:assistant_text:row:ans'), false);
    dom.window.close();
  }
});

test('while the turn runs the heading names only finished steps; a turn with no note shows nothing but its heading', () => {
  const think = { row_id: 'row:think', turn_id: 'turn-1', kind: 'reasoning', payload: {} };
  const live = ledgerDom([think, ...reads(5), ...reads(1, 'running', 6)], { turnLive: true });
  assert.equal(live.text('.tool-run-summary'), 'Read 5 files', 'the step in flight is not named');
  assert.equal(live.heading.getAttribute('data-ledger-state'), 'live');
  assert.equal(live.heading.getAttribute('data-ledger-drawn'), 'true');
  assert.equal(live.heading.querySelector('.status-dot'), null);
  assert.ok([...ids('tool_call', ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']), 'turn-1:tool_run:r1', 'turn-1:reasoning:row:think'].every((id) => !live.shown(id)), 'no run line, step or thought');
  live.dom.window.close();

  const noted = ledgerDom([say('n1'), ...reads(5), ...reads(1, 'running', 6)], { turnLive: true });
  assert.ok(noted.shown('turn-1:tool_run:r1'), 'with a note the run line is in view');
  assert.equal(noted.row('turn-1:tool_run:r1').querySelector('.tool-run-row').getAttribute('data-tool-run-state'), 'live');
  assert.equal(noted.runText('r1'), 'Read 5 files', 'the run line reads its finished steps, not the live step');
  assert.equal(noted.row('turn-1:tool_run:r1').querySelector('.status-dot'), null);
  assert.ok(ids('tool_call', ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']).every((id) => !noted.shown(id)), 'no last-three list');
  noted.dom.window.close();

  const thinkingNow = { row_id: 'row:now', turn_id: 'turn-1', kind: 'reasoning', payload: {} };
  for (const turnLive of [true, false]) {
    const silent = ledgerDom([...reads(2), thinkingNow], { turnLive });
    assert.equal(silent.shown('turn-1:reasoning:row:now'), false, `silent turn folds thinking under heading (live ${turnLive})`);
    assert.equal(silent.text('.tool-run-thoughts'), '· 1 thought', `silent heading counts folded thought (live ${turnLive})`);
    silent.dom.window.close();
    const narrated = ledgerDom([say('n1'), ...reads(2), thinkingNow], { turnLive });
    assert.equal(narrated.shown('turn-1:reasoning:row:now'), true, `narrated turn keeps standalone finished thought visible (live ${turnLive})`);
    assert.equal(narrated.row('turn-1:reasoning:row:now').hasAttribute('data-ledger-nested'), false);
    assert.equal(narrated.heading.querySelector('.tool-run-thoughts'), null, 'narrated heading omits thought count');
    narrated.dom.window.close();
  }

  const gap = (callId) => ({ row_id: `gap:${callId}`, turn_id: 'turn-1', kind: 'approval_gap', tool_call_id: callId, payload: { tool_call_id: callId, state: 'awaiting_approval' } });
  const waitingStep = toolRow('c3', 'run_command', { input: { command: 'npm test' }, payload: { state: 'awaiting_approval', approval_requests: [{}] } });
  const waiting = ledgerDom([...reads(2), gap('c3'), waitingStep], { turnLive: true });
  assert.equal(waiting.text('.tool-run-summary'), 'Read 2 files', 'a waiting step is not named');
  assert.equal(waiting.heading.getAttribute('data-ledger-state'), 'waiting');
  assert.equal(waiting.heading.querySelector('.status-dot'), null);
  assert.ok(waiting.shown('turn-1:approval_gap:c3'), 'a card that is not docked stays in view');
  assert.equal(waiting.shown('turn-1:tool_call:c3'), false, 'the waiting step is not pinned in the chat: its card says what waits (row 206 C11)');
  const before = ledgerDom(reads(2), { turnLive: true });
  assert.equal(waiting.text('.tool-run-summary'), before.text('.tool-run-summary'), 'its words do not change because a step starts waiting');
  waiting.dom.window.close();
  before.dom.window.close();
  // Gates sweep 2026-12-08 (row 186): a card stored for the owner is never docked, so the chat keeps it in view.
  const parkedGap = { ...gap('c3'), payload: { ...gap('c3').payload, card_state: 'parked' } };
  const parked = ledgerDom([...reads(2), parkedGap, waitingStep], { turnLive: false });
  assert.ok(parked.shown('turn-1:approval_gap:c3'), 'a stored card waiting for the owner stays in view');
  parked.dom.window.close();

  const first = ledgerDom([gap('c1'), toolRow('c1', 'run_command', { payload: { state: 'awaiting_approval' } })], { turnLive: true });
  assert.equal(first.heading.getAttribute('data-ledger-drawn'), 'false', 'no step has ended');
  assert.equal(first.text('.tool-run-summary'), 'Run command', 'a heading not drawn yet carries the step in flight, for the view that shows it');
  first.dom.window.close();
  // Everything draws as it did: its heading is open and names the step from the first one.
  const everything = ledgerDom([toolRow('c1', 'run_command', { payload: { state: 'running' } })], { turnLive: true, transcriptView: 'everything' });
  assert.equal(everything.heading.getAttribute('data-ledger-expanded'), 'true');
  assert.equal(everything.text('.tool-run-summary'), 'Run command');
  everything.dom.window.close();
});

test('a turn that opens with finished thinking shows that one line until a step ends; streaming or later thinking is not in view', () => {
  const thought = (status, id = 'th') => ({ row_id: `row:${id}`, turn_id: 'turn-1', kind: 'reasoning', payload: { status } });
  const open = ledgerDom([thought('complete'), ...reads(1, 'running')], { turnLive: true });
  assert.equal(open.heading.getAttribute('data-ledger-drawn'), 'false');
  assert.equal(open.shown('turn-1:reasoning:row:th'), true, 'the first finished thought is one line in view');
  assert.equal(open.shown('turn-1:tool_call:r1'), false);
  open.dom.window.close();
  const streaming = ledgerDom([thought('streaming'), ...reads(1, 'running')], { turnLive: true });
  assert.equal(streaming.shown('turn-1:reasoning:row:th'), false, 'a thought still being written is on the steady line');
  streaming.dom.window.close();
  const ended = ledgerDom([thought('complete'), ...reads(1)], { turnLive: true });
  assert.equal(ended.heading.getAttribute('data-ledger-drawn'), 'true');
  assert.equal(ended.shown('turn-1:reasoning:row:th'), false, 'the heading takes its place when the step ends');
  ended.dom.window.close();
  const stepFirst = ledgerDom([...reads(1, 'running'), thought('complete')], { turnLive: true });
  assert.equal(stepFirst.shown('turn-1:reasoning:row:th'), false, 'a turn that opened with a step shows nothing of the work');
  stepFirst.dom.window.close();
});

test('text leading into a question or a plan stays outside the fold at full emphasis; other mid-turn text is a note in view', () => {
  const plan = { row_id: 'row:plan', turn_id: 'turn-1', kind: 'plan_document', payload: { plan_id: 'p1', state: 'superseded' } };
  const think = { row_id: 'row:t', turn_id: 'turn-1', kind: 'reasoning', payload: {} };
  const rows = [say('narrate'), ...reads(1), say('mock'), think, toolRow('q', 'ask_user'), say('why'), toolRow('x', 'exit_plan_mode'), say('mock2'), plan, ...reads(1, 'completed', 2)];
  for (const turnLive of [false, true]) {
    const { dom, document, member, shown } = ledgerDom(rows, { turnLive });
    const leadIn = (id) => document.querySelector(`.chat-row[data-row-id="turn-1:assistant_text:row:${id}"]`).getAttribute('data-assistant-lead-in');
    for (const id of ['mock', 'why', 'mock2']) assert.ok(leadIn(id) === 'true' && !member(`turn-1:assistant_text:row:${id}`), `${id} is outside the fold`);
    assert.ok(member('turn-1:assistant_text:row:narrate') && shown('turn-1:assistant_text:row:narrate') && leadIn('narrate') === null, 'narration is a note in view');
    dom.window.close();
  }
  assert.doesNotMatch(createList().buildTurnRowListMarkup([say('done', 'final_answer'), toolRow('q', 'ask_user')], [], {}), /data-assistant-lead-in/);
});

test('review fixes: a blank text row is not text; a hidden orphan result does not split a run', () => {
  // A preempted turn can leave a blank text row: it must not keep a no-text turn from folding whole.
  const blank = { row_id: 'row:blank', turn_id: 'turn-1', kind: 'assistant_text', assistant_phase: 'commentary', payload: { text: '<span class="sr-only">Commentary</span>' } };
  const folded = ledgerDom([...reads(1), blank, ...reads(2, 'completed', 2), say('ans', 'final_answer')]);
  assert.ok(folded.row('turn-1:assistant_text:row:blank').hasAttribute('data-row-visually-empty'));
  assert.ok(['turn-1:tool_run:r1', 'turn-1:assistant_text:row:blank'].every((id) => !folded.shown(id)), 'the turn folds whole');
  folded.dom.window.close();
  const orphan = { row_id: 'res:x', turn_id: 'turn-1', kind: 'tool_result', tool_call_id: 'x', payload: { tool_call_id: 'x' } };
  const split = ledgerDom([say('n1'), ...reads(2), orphan, ...reads(2, 'completed', 3)]);
  assert.deepEqual([...split.document.querySelectorAll('.chat-row[data-row-kind="tool_run"]')].map((node) => node.getAttribute('data-run-id')), ['r1'], 'one run line');
  assert.equal(split.shown('turn-1:tool_result:x'), false);
  split.dom.window.close();
});

test('review fix: Everything does not open every run; closing its heading shows folded run lines', () => {
  const { createMinimalToolRowToggles } = require('../renderer/chat/renderer-chat-tool-row-toggles');
  withToolGlobals(() => {
    const { dom, document, heading, row, shown } = ledgerDom([say('n1'), ...reads(3), say('n2'), ...reads(1, 'completed', 4)], { transcriptView: 'everything' });
    try {
      assert.equal(row('turn-1:tool_run:r1').getAttribute('data-run-expanded'), 'false', 'auto-expanded steps do not seed the run');
      createMinimalToolRowToggles({ chatTimeline: document.body, doc: document }).toggleToolRun(heading.querySelector('[data-tool-run-toggle]'));
      assert.ok(shown('turn-1:tool_run:r1') && ids('tool_call', ['r1', 'r2', 'r3']).every((id) => !shown(id)));
    } finally {
      dom.window.close();
    }
  });
});

test('a turn that fails before any answer: muted dot, folded steps, the error card outside the fold', () => {
  const notice = { row_id: 'row:err', turn_id: 'turn-1', kind: 'system_notice', payload: { subkind: 'assistant_error' } };
  const { dom, heading, shown, member, text } = ledgerDom([...reads(1), toolRow('c2', 'run_command', { payload: { state: 'errored' } }), notice]);
  assert.equal(heading.querySelector('.status-dot'), null);
  assert.equal(text('.tool-run-summary'), 'Read a file, ran a command');
  assert.equal(text('.tool-run-failed'), '1 failed');
  assert.equal(shown('turn-1:tool_call:c2'), false);
  assert.equal(member('turn-1:system_notice:row:err'), false, 'the error card is not part of the steps');
  dom.window.close();
});

test('Everything opens the heading flat; an opened heading stays open when a new step arrives', () => {
  const everything = ledgerDom(RUN_ROWS, { transcriptView: 'everything' });
  assert.equal(everything.heading.querySelector('[data-tool-run-toggle]').getAttribute('aria-expanded'), 'true');
  assert.ok(everything.shown('turn-1:tool_call:c1') && everything.shown('turn-1:reasoning:row:think'));
  assert.equal(everything.shown('turn-1:tool_run:c1'), false, 'an open heading lists the steps, not the run line');
  everything.dom.window.close();

  const key = toolCallUtils.buildToolRowKey({ sessionId: 's1', turnId: 'turn-1', rowId: 'work_ledger' });
  withToolGlobals(() => {
    const before = ledgerDom([...reads(4), ...reads(1, 'running', 5)], { turnLive: true });
    assert.equal(before.heading.querySelector('[data-tool-run-toggle]').getAttribute('data-tool-run-key'), key);
    before.dom.window.close();
    toolRenderUtils.setToolRowExpansion(key, true);
    const after = ledgerDom([...reads(5), ...reads(1, 'running', 6)], { turnLive: true });
    assert.equal(after.heading.getAttribute('data-ledger-expanded'), 'true');
    assert.ok(['r1', 'r2', 'r6'].every((id) => after.shown(`turn-1:tool_call:${id}`)), 'every step stays in view');
    after.dom.window.close();
  });
});

// Row 268: a shown row says itself that it sits on the turn's edge under a closed heading; no CSS rule looks for the heading.
const UNDER_CLOSED = ['[data-ledger-pin]:not([data-ledger-nested])', '[data-row-kind="tool_run"]', ':is([data-row-kind="reasoning"], [data-row-kind="tool_call"]):not([data-run-member])'].map((part) => `[data-ledger-expanded="false"] ~ [data-ledger-show]${part}`).join(', ');
const assertEdges = (document, label) => assert.deepEqual([...document.querySelectorAll('[data-ledger-show][data-ledger-edge]:not([data-ledger-lead])')], [...document.querySelectorAll(UNDER_CLOSED)], label);
test('the heading toggles the whole list on click and keyboard, aria-expanded follows and the choice is kept', () => {
  const { createMinimalToolRowToggles } = require('../renderer/chat/renderer-chat-tool-row-toggles');
  withToolGlobals(() => {
    const { dom, document, heading, shown } = ledgerDom([say('n1'), ...reads(5), ...reads(1, 'running', 6)], { turnLive: true });
    try {
      const { toggleToolRun } = createMinimalToolRowToggles({ chatTimeline: document.body, doc: document });
      const toggle = heading.querySelector('[data-tool-run-toggle]');
      toggleToolRun(toggle);
      assert.equal(toggle.getAttribute('aria-expanded'), 'true');
      assert.ok(['r1', 'r2', 'r6'].every((id) => shown(`turn-1:tool_call:${id}`)), 'open: every step');
      assert.equal(shown('turn-1:tool_run:r1'), false, 'open: no run line');
      assert.equal(toolRenderUtils.getToolRowExpansion(toggle.getAttribute('data-tool-run-key')), true, 'remembered for the turn');
      toggleToolRun(toggle);
      assert.equal(toggle.getAttribute('aria-expanded'), 'false');
      assert.deepEqual(['r1', 'r3', 'r6'].map((id) => shown(`turn-1:tool_call:${id}`)), [false, false, false], 'closed: back to the run line');
      assert.equal(shown('turn-1:tool_run:r1'), true);
    } finally {
      dom.window.close();
    }
  });
});

test('a run line under the heading opens on its own, one indent in; an open heading lists it flat', () => {
  const { createMinimalToolRowToggles } = require('../renderer/chat/renderer-chat-tool-row-toggles');
  withToolGlobals(() => {
    const { dom, document, heading, row, shown } = ledgerDom([say('n1'), ...reads(2), say('n2'), ...reads(1, 'completed', 3)]);
    try {
      const { toggleToolRun } = createMinimalToolRowToggles({ chatTimeline: document.body, doc: document });
      const runToggle = row('turn-1:tool_run:r1').querySelector('[data-tool-run-toggle]');
      toggleToolRun(runToggle);
      assert.equal(runToggle.getAttribute('aria-expanded'), 'true');
      assert.ok(ids('tool_call', ['r1', 'r2']).every((id) => shown(id) && row(id).getAttribute('data-ledger-nested') === 'true'), 'its steps, nested');
      assertEdges(document, 'opened run');
      toggleToolRun(heading.querySelector('[data-tool-run-toggle]'));
      assert.ok(ids('tool_call', ['r1', 'r2']).every((id) => shown(id) && !row(id).hasAttribute('data-ledger-nested')), 'flat under an open heading');
      assert.equal(shown('turn-1:tool_run:r1'), false);
      toggleToolRun(heading.querySelector('[data-tool-run-toggle]'));
      assert.ok(ids('tool_call', ['r1', 'r2']).every((id) => shown(id) && row(id).getAttribute('data-ledger-nested') === 'true'), 'the run is still open');
      toggleToolRun(runToggle);
      assert.ok(ids('tool_call', ['r1', 'r2']).every((id) => !shown(id)), 'closing the run folds its steps');
      assert.ok(shown('turn-1:assistant_text:row:n1') && shown('turn-1:assistant_text:row:n2'), 'the notes never move');
    } finally {
      dom.window.close();
    }
  });
});

test('the live patch updates the heading and the live run line in place, and a note keeps its place', () => {
  const { refreshToolRunSummary } = require('../renderer/chat/renderer-stream-tool-patch-utils');
  const { dom, document, heading, row, shown, text, runText } = ledgerDom([say('n1'), ...reads(3), toolRow('c4', 'run_command', { input: { command: 'npm test' }, payload: { state: 'running', running_started_at_ms: 1000 } })], { turnLive: true });
  try {
    assert.equal(text('.tool-run-summary'), 'Read 3 files', 'the step in flight is not named');
    assert.equal(runText('r1'), 'Read 3 files');
    const member = document.querySelector('.chat-row[data-tool-call-id="c4"]');
    member.querySelector('[data-tool-status]').setAttribute('data-tool-status', 'completed');
    refreshToolRunSummary(member, 2000);
    assert.equal(document.querySelector('.chat-row[data-row-kind="work_ledger"]'), heading, 'the heading node is kept');
    assert.equal(text('.tool-run-summary'), 'Read 3 files, ran a command');
    assert.equal(heading.hasAttribute('data-ledger-step'), false);
    assert.equal(runText('r1'), 'Read 3 files, ran a command 2.0s');
    assert.equal(row('turn-1:tool_run:r1').querySelector('.tool-run-row').getAttribute('data-tool-run-state'), 'ok');
    assert.ok(ids('tool_call', ['r1', 'r2', 'r3', 'c4']).every((id) => !shown(id)), 'the steps stay folded');
    assert.ok(shown('turn-1:assistant_text:row:n1') && shown('turn-1:tool_run:r1'), 'the note and the run line stay in view');
  } finally {
    dom.window.close();
  }
});

test('the heading is not drawn until a step has ended, and the patch lane flips it without a full render', () => {
  const { refreshToolRunSummary } = require('../renderer/chat/renderer-stream-tool-patch-utils');
  const { dom, document, heading, text, shown } = ledgerDom([toolRow('c1', 'run_command', { payload: { state: 'running' } })], { turnLive: true });
  try {
    assert.equal(heading.getAttribute('data-ledger-drawn'), 'false');
    assert.equal(shown('turn-1:tool_call:c1'), false, 'no step row is in view while the first step runs');
    const member = document.querySelector('.chat-row[data-tool-call-id="c1"]');
    member.querySelector('[data-tool-status]').setAttribute('data-tool-status', 'completed');
    refreshToolRunSummary(member, 900);
    assert.equal(document.querySelector('.chat-row[data-row-kind="work_ledger"]'), heading);
    assert.equal(heading.getAttribute('data-ledger-drawn'), 'true');
    assert.equal(text('.tool-run-summary'), 'Ran a command');
  } finally {
    dom.window.close();
  }
  for (const status of ['denied', 'blocked', 'cancelled', 'timed_out']) {
    const ended = ledgerDom([toolRow('c1', 'run_command', { payload: { state: status } })], { turnLive: true });
    assert.equal(ended.heading.getAttribute('data-ledger-drawn'), 'true', `a ${status} step has ended`);
    ended.dom.window.close();
  }
});

// A scripted turn: a function is a step (drawn running, then completed), anything else a row that arrives whole.
function turnSnapshots(items) {
  const snapshots = [];
  const rows = [];
  for (const item of items) {
    if (typeof item === 'function') {
      for (const state of ['running', 'completed']) snapshots.push([...rows, item(state)]);
      rows.push(item('completed'));
    } else {
      rows.push(item);
      snapshots.push(rows.slice());
    }
  }
  return { snapshots, final: rows };
}
const step = (id, tool = 'read_file') => (state) => toolRow(id, tool, { input: { path: `${id}.js` }, payload: { state } });
// The rows in view, in order. A run line stands in the place of its first step; thinking has no slot (it only ever stands in for the heading). The heading counts, in its place, once it is drawn (row 206 C37).
function inView(document) {
  return [...document.querySelectorAll('.chat-row[data-row-kind="work_ledger"][data-ledger-drawn="true"], .chat-row[data-ledger-member][data-ledger-show="true"]')]
    .filter((node) => node.getAttribute('data-row-kind') !== 'reasoning')
    .map((node) => node.getAttribute('data-row-id').replace(/^turn-1:tool_run:/, 'turn-1:tool_call:'));
}

test('rows in view only ever gain rows at the end, and a running turn shows what the finished turn shows', () => {
  const think = { row_id: 'row:th', turn_id: 'turn-1', kind: 'reasoning', payload: { status: 'complete' } };
  const shapes = {
    'no notes': [think, step('a'), step('b'), step('c', 'run_command'), say('ans', 'final_answer')],
    'a note first': [say('n1'), step('a'), step('b'), say('n2'), step('c'), step('d'), step('e', 'run_command'), say('ans', 'final_answer')],
    'steps then a note': [step('a'), step('b'), say('n1'), step('c'), say('ans', 'final_answer')],
    'thinking after the last step': [say('n1'), step('a'), step('b'), think, { ...think, row_id: 'row:th2' }, say('ans', 'final_answer')],
  };
  for (const [name, items] of Object.entries(shapes)) {
    const { snapshots, final } = turnSnapshots(items);
    let previous = [];
    let sawUndrawn = false;
    snapshots.forEach((rows, index) => {
      const { dom, document, heading } = ledgerDom(rows, { turnLive: true });
      const view = inView(document);
      assertEdges(document, `${name} #${index}`);
      assert.deepEqual(view.slice(0, previous.length), previous, `${name} #${index}: earlier rows stay where they are`);
      const drawn = heading ? heading.getAttribute('data-ledger-drawn') : null;
      const stepsEnded = rows.some((row) => row.kind === 'tool_call' && row.payload.state === 'completed');
      if (heading) {
        assert.equal(drawn, stepsEnded ? 'true' : 'false', `${name} #${index}: the heading is drawn once a step has ended`);
        if (!stepsEnded) {
          sawUndrawn = true;
          assert.equal(document.querySelectorAll('.chat-row[data-row-kind="tool_call"][data-ledger-show="true"]').length, 0, `${name} #${index}: no step in view before the first one ends`);
        }
      }
      previous = view;
      dom.window.close();
    });
    assert.ok(sawUndrawn, `${name}: the first step runs with the heading undrawn`);
    const running = ledgerDom(final, { turnLive: true });
    const finished = ledgerDom(final, { turnLive: false });
    const kept = (view) => view.filter((id) => name !== 'thinking after the last step' || id !== 'turn-1:tool_call:a'); // a sole run line goes at turn end
    assert.deepEqual(kept(inView(running.document)), inView(finished.document), `${name}: running and finished show the same rows`);
    assert.deepEqual(inView(finished.document), kept(previous), `${name}: finishing the turn moves nothing else`);
    const expectedThoughts = name === 'thinking after the last step' ? 2 : 0;
    assert.equal(finished.document.querySelectorAll('.chat-row[data-row-kind="reasoning"][data-ledger-show="true"]').length, expectedThoughts, `${name}: standalone thoughts in narrated turns stay visible; silent turns fold`);
    running.dom.window.close();
    finished.dom.window.close();
  }
});

test('steps that did not run are said in words after the sentence and are not counted; a turn in which nothing ran says so', () => {
  const states = { denied: '1 denied: Run command', blocked: '1 blocked: Run command', cancelled: '1 stopped', interrupted: '1 stopped', abandoned: '1 stopped', timed_out: '1 timed out' };
  for (const [state, words] of Object.entries(states)) {
    const rows = [...reads(2), toolRow('c3', 'run_command', { input: { command: 'npm test' }, payload: { state } })];
    const { dom, heading, text } = ledgerDom(rows);
    assert.equal(text('.tool-run-summary'), 'Read 2 files', `${state} is not counted`);
    assert.equal(text('.tool-run-notrun'), words, state);
    assert.equal(heading.querySelector('.tool-run-failed'), null, `${state} is not a failure`);
    assert.equal(heading.querySelector('.tool-run-summary .tool-run-notrun'), null, 'the words sit outside the sentence');
    dom.window.close();
  }
  const only = ledgerDom([toolRow('c1', 'run_command', { payload: { state: 'denied' } })]);
  assert.equal(only.text('.tool-run-summary'), 'Nothing ran');
  assert.equal(only.text('.tool-run-notrun'), '1 denied: Run command');
  assert.equal(only.heading.getAttribute('data-ledger-drawn'), 'true');
  only.dom.window.close();
  const mixed = ledgerDom([toolRow('c1', 'run_command', { payload: { state: 'denied' } }), toolRow('c2', 'run_command', { payload: { state: 'timed_out' } }), toolRow('c3', 'run_command', { payload: { state: 'denied' } })]);
  assert.deepEqual([...mixed.heading.querySelectorAll('.tool-run-notrun')].map((node) => `${node.getAttribute('data-not-run')}:${node.textContent}`), ['denied:2 denied: Run command', 'timedOut:1 timed out']);
  mixed.dom.window.close();
});

test('the heading has no step counter in any state, and its words stay one sentence', () => {
  const gap = { row_id: 'gap:c3', turn_id: 'turn-1', kind: 'approval_gap', tool_call_id: 'c3', payload: { tool_call_id: 'c3', state: 'awaiting_approval' } };
  const waitingStep = toolRow('c3', 'run_command', { payload: { state: 'awaiting_approval', approval_requests: [{}] } });
  const cases = [
    [reads(3), { turnLive: false }],
    [[...reads(2), ...reads(1, 'running', 3)], { turnLive: true }],
    [[...reads(2), gap, waitingStep], { turnLive: true }],
    [[...reads(1), toolRow('c2', 'run_command', { payload: { state: 'errored' } })], { turnLive: false }],
  ];
  for (const [rows, options] of cases) {
    const { dom, heading } = ledgerDom(rows, options);
    assert.doesNotMatch(heading.outerHTML, /work-ledger-lead|work-ledger-sep|data-ledger-step|status-dot|Step \d|\d+ steps? ·/);
    assert.equal(heading.querySelector('.tool-run-summary').getAttribute('title'), heading.querySelector('.tool-run-summary').textContent, 'the whole sentence is the tooltip');
    dom.window.close();
  }
});

test('lines changed ride after the sentence, outside it; one edit with no count leaves the total out', () => {
  const edit = (id, additions, deletions, state = 'completed') => [
    toolRow(id, 'edit_file', { input: { path: `${id}.js` }, payload: { state } }),
    { row_id: `res:${id}`, turn_id: 'turn-1', kind: 'tool_result', tool_call_id: id, payload: { tool_call_id: id, metadata: { diff: { additions, deletions } } } },
  ];
  const bare = (id) => toolRow(id, 'edit_file', { input: { path: `${id}.js` } });
  const { dom, heading, text, document } = ledgerDom([say('n1'), ...edit('e1', 12, 4), ...edit('e2', 5, 2), toolRow('c3', 'run_command', { payload: { state: 'errored' } })]);
  assert.equal(text('.tool-run-lines'), '+17 −6');
  assert.equal(text('.tool-run-lines-add'), '+17');
  assert.equal(text('.tool-run-lines-del'), '−6');
  assert.equal(heading.querySelector('.tool-run-summary .tool-run-lines'), null, 'outside the span that is cut when narrow');
  assert.equal(heading.querySelector('.tool-run-summary .tool-run-failed'), null);
  assert.equal(text('.tool-run-failed'), '1 failed');
  assert.deepEqual([...heading.querySelector('.tool-run-row .tool-run-toggle').children].map((node) => node.className), ['tool-run-summary', 'tool-run-lines', 'tool-run-failed', 'tool-call-status-cluster']);
  assert.equal(document.querySelector('.chat-row[data-tool-call-id="e1"]').getAttribute('data-ledger-lines'), '12,4');
  assert.equal(document.querySelector('.chat-row[data-tool-call-id="c3"]').hasAttribute('data-ledger-lines'), false, 'a step that is not an edit has no stamp');
  assert.equal(document.querySelector('.chat-row[data-row-kind="tool_run"] .tool-run-lines').textContent, '+17 −6', 'the run line carries its own total');
  dom.window.close();

  const short = ledgerDom([say('n1'), ...edit('e1', 12, 4), bare('e2')]);
  assert.equal(short.document.querySelector('.chat-row[data-tool-call-id="e2"]').getAttribute('data-ledger-lines'), '?');
  assert.equal(short.heading.querySelector('.tool-run-lines'), null, 'no total rather than a short sum');
  assert.equal(short.document.querySelector('.chat-row[data-row-kind="tool_run"] .tool-run-lines'), null);
  short.dom.window.close();
  const failed = ledgerDom([...edit('e1', 12, 4), toolRow('e2', 'edit_file', { payload: { state: 'errored' } })]);
  assert.equal(failed.text('.tool-run-lines'), '+12 −4', 'a failed edit is ignored');
  failed.dom.window.close();
  const zero = ledgerDom(edit('e1', 0, 0));
  assert.equal(zero.heading.querySelector('.tool-run-lines'), null, 'nothing to say for +0 −0');
  zero.dom.window.close();
});

test('the stylesheet shows a run line under a closed heading and nests an opened run', () => {
  const css = loadCascade();
  assertDeclares(css, '.chat-timeline:not([data-transcript-view="answers"]) .chat-row[data-row-kind="tool_run"][data-ledger-show="true"]', { display: 'flex' });
  // An opened run's steps are members too: one indent, the same as the rows under an open heading.
  assertDeclares(css, '.chat-row[data-ledger-member][data-ledger-show="true"]', { 'padding-inline-start': 'var(--tl-indent)' });
  const nested = css.rulesMatching((rule) => rule.selectors.some((selector) => selector.endsWith('[data-ledger-nested="true"]'))
    && rule.declarations.some(([prop]) => prop === 'padding-inline-start'));
  assert.deepEqual(nested.map((rule) => rule.selector), [], 'no second indent for nested rows');
});

test('narrated turns keep standalone thoughts visible while silent turns fold them with a live-synced heading count', () => {
  const { refreshToolRunSummary } = require('../renderer/chat/renderer-stream-tool-patch-utils');
  const th = (id, status = 'complete') => ({ row_id: `row:${id}`, turn_id: 'turn-1', kind: 'reasoning', payload: { status } });
  const narrated = ledgerDom([th('t0'), ...reads(1), th('t_in'), ...reads(1, 'completed', 2), say('n1'), th('t2'), ...reads(1, 'completed', 3), th('t_live', 'streaming')], { turnLive: true });
  assert.equal(narrated.shown('turn-1:reasoning:row:t0'), true, 'opening standalone thought stays visible');
  assert.equal(narrated.shown('turn-1:reasoning:row:t_in'), false, 'thought inside a multi-step run stays folded in that run');
  assert.equal(narrated.shown('turn-1:reasoning:row:t2'), true, 'thought beside lone step stays visible');
  assert.equal(narrated.shown('turn-1:reasoning:row:t_live'), false, 'streaming thought stays hidden for steady line');
  narrated.dom.window.close();

  const silent = ledgerDom([th('s1'), ...reads(1), th('s2'), ...reads(1, 'running', 2)], { turnLive: true });
  assert.equal(silent.text('.tool-run-thoughts'), '· 2 thoughts');
  const liveStep = silent.document.querySelector('.chat-row[data-tool-call-id="r2"]');
  liveStep.querySelector('[data-tool-status]').setAttribute('data-tool-status', 'completed');
  refreshToolRunSummary(liveStep, 400);
  assert.equal(silent.text('.tool-run-summary'), 'Read 2 files');
  assert.equal(silent.text('.tool-run-thoughts'), '· 2 thoughts', 'live patch keeps silent thought count');
  silent.dom.window.close();
});
