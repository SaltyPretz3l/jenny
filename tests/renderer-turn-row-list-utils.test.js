'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { createTurnRowListUtils } = require('../renderer/chat/renderer-turn-row-list-utils');
const { createTurnRowRenderUtils } = require('../renderer/chat/renderer-turn-row-render-utils');
const toolRenderUtils = require('../renderer/chat/renderer-turn-row-tool-render-utils');
const toolCallUtils = require('../renderer/chat/tool-call-utils');
const {
  applyTurnStreamEvent,
  buildTurnEventFromStreamPayload,
  createTurnReducerState,
} = require('../renderer/chat/renderer-turn-reducer');

test('turn row list pairs a visible tool call with its full-turn result candidate', () => {
  const toolCall = {
    row_id: 'row:call',
    turn_id: 'turn-cross-bucket',
    kind: 'tool_call',
    tool_call_id: 'call-cross-bucket',
    payload: { tool_call_id: 'call-cross-bucket', tool_name: 'mermaid_generate' },
  };
  const toolResult = {
    row_id: 'row:result',
    turn_id: 'turn-cross-bucket',
    kind: 'tool_result',
    tool_call_id: 'call-cross-bucket',
    payload: { tool_call_id: 'call-cross-bucket', tool_name: 'mermaid_generate', output_text: '{}' },
  };
  let pairedResult = null;
  const rowList = createTurnRowListUtils({
    buildRowBodyMarkup(_row, _messages, options) {
      pairedResult = options.pairedToolResultRow;
      return '<div>tool call</div>';
    },
  });

  const html = rowList.buildTurnRowListMarkup([toolCall], [], {
    turnRows: [
      { row_id: 'row:answer', turn_id: 'turn-cross-bucket', kind: 'assistant_text', payload: { text: 'Done.' } },
      toolCall,
      toolResult,
    ],
  });

  assert.strictEqual(pairedResult, toolResult);
  assert.match(html, /tool call/);
});

test('chat-rail reasoning preview markup stays decoupled from transcript disclosure state', () => {
  const rowList = createTurnRowListUtils({
    buildTimelineV2Presentation() {
      return {
        summary: 'Inspecting the reasoning-bearing fixture',
        tone: 'active',
        state: 'streaming',
        target: { kind: 'none' },
      };
    },
    buildRowBodyMarkup() {
      return '<span>Reasoning preview</span>';
    },
  });
  const html = rowList.buildTurnRowListMarkup([{
    row_id: 'row:reasoning',
    turn_id: 'turn:reasoning',
    kind: 'reasoning',
    payload: {
      phase_id: 'phase:reasoning',
      summary: 'Inspecting the reasoning-bearing fixture',
      status: 'streaming',
    },
  }], []);

  assert.match(html, /data-chat-row-v2-summary-kind="reasoning"/);
  assert.doesNotMatch(html, /data-reasoning-status/);
  assert.doesNotMatch(html, /aria-expanded/);
});

function createDividerAwareRowList() {
  return createTurnRowListUtils({
    buildRowBodyMarkup(row) {
      return row.bodyMarkup;
    },
    buildTimeDividerMarkup(divider) {
      return `<div data-divider-id="${divider.beforeMessageId}"></div>`;
    },
  });
}

test('turn row list emits a target divider before its first non-empty row', () => {
  const rowList = createDividerAwareRowList();
  const html = rowList.buildTurnRowListMarkup([
    {
      row_id: 'empty',
      turn_id: 'turn-divider',
      kind: 'assistant_text',
      render_message_id: 'message-target',
      bodyMarkup: '',
    },
    {
      row_id: 'visible',
      turn_id: 'turn-divider',
      kind: 'assistant_text',
      render_message_id: 'message-target',
      bodyMarkup: '<span>Painted content</span>',
    },
  ], [], {
    timelineDividerByMessageId: new Map([[
      'message-target',
      { beforeMessageId: 'message-target' },
    ]]),
  });

  assert.equal(html.indexOf('data-divider-id="message-target"') < html.indexOf('Painted content'), true);
  assert.equal((html.match(/data-divider-id="message-target"/g) || []).length, 1);
});

test('turn row list suppresses a divider owned by the host article message', () => {
  const rowList = createDividerAwareRowList();
  const html = rowList.buildTurnRowListMarkup([{
    row_id: 'host-row',
    turn_id: 'turn-divider',
    kind: 'assistant_text',
    primary_message_id: 'message-host',
    bodyMarkup: '<span>Host content</span>',
  }], [], {
    timelineDividerByMessageId: new Map([[
      'message-host',
      { beforeMessageId: 'message-host' },
    ]]),
    dividerHostMessageId: 'message-host',
  });

  assert.doesNotMatch(html, /data-divider-id=/);
  assert.match(html, /Host content/);
});

test('turn row list emits at most one divider per target across multiple rows', () => {
  const rowList = createDividerAwareRowList();
  const rows = ['first', 'second'].map((rowId) => ({
    row_id: rowId,
    turn_id: 'turn-divider',
    kind: 'assistant_text',
    source_message_ids: ['message-target'],
    bodyMarkup: `<span>${rowId}</span>`,
  }));
  const html = rowList.buildTurnRowListMarkup(rows, [], {
    timelineDividerByMessageId: new Map([[
      'message-target',
      { beforeMessageId: 'message-target' },
    ]]),
  });

  assert.equal((html.match(/data-divider-id="message-target"/g) || []).length, 1);
  assert.equal(html.indexOf('data-divider-id="message-target"') < html.indexOf('first'), true);
});

test('turn row list never emits a divider before an empty-wrapper row', () => {
  const rowList = createDividerAwareRowList();
  const html = rowList.buildTurnRowListMarkup([{
    row_id: 'empty-only',
    turn_id: 'turn-divider',
    kind: 'assistant_text',
    primary_message_id: 'message-empty',
    bodyMarkup: '',
  }], [], {
    timelineDividerByMessageId: new Map([[
      'message-empty',
      { beforeMessageId: 'message-empty' },
    ]]),
  });

  assert.equal(html, '<div class="turn-row-list" data-turn-row-list="true"></div>');
});

test('turn row list output remains byte-identical when no divider map is supplied', () => {
  const rowList = createDividerAwareRowList();
  const html = rowList.buildTurnRowListMarkup([{
    row_id: 'row',
    turn_id: 'turn',
    kind: 'assistant_text',
    primary_message_id: 'message',
    bodyMarkup: '<span>Body</span>',
  }], []);

  assert.equal(
    html,
    '<div class="turn-row-list" data-turn-row-list="true"><div class="chat-row" data-row-id="turn:assistant_text:row" data-row-kind="assistant_text" data-source-message-id="message" data-render-message-id="message" data-source-message-ids="message"><span>Body</span></div></div>'
  );
});

test('turn row list segment sink splits the list body per child, dividers before their row, byte-identical when joined', () => {
  const rowList = createDividerAwareRowList();
  const rows = [
    { row_id: 'empty', turn_id: 'turn-divider', kind: 'assistant_text', render_message_id: 'message-target', bodyMarkup: '' },
    { row_id: 'visible', turn_id: 'turn-divider', kind: 'assistant_text', render_message_id: 'message-target', bodyMarkup: '<span>Painted content</span>' },
    { row_id: 'second', turn_id: 'turn-divider', kind: 'assistant_text', render_message_id: 'message-other', bodyMarkup: '<span>More</span>' },
  ];
  const options = { timelineDividerByMessageId: new Map([['message-target', { beforeMessageId: 'message-target' }]]) };
  const html = rowList.buildTurnRowListMarkup(rows, [], options);
  const sink = [];
  const withSink = rowList.buildTurnRowListMarkup(rows, [], { ...options, rowListSegmentSink: sink });
  assert.equal(withSink, html, 'the sink never changes the returned markup');
  assert.deepEqual(sink.map((segment) => [segment.kind, segment.id]), [
    ['divider', 'message-target'],
    ['row', 'turn-divider:assistant_text:visible'],
    ['row', 'turn-divider:assistant_text:second'],
  ], 'one segment per emitted child in document order (row ids as rendered); the empty row emits nothing');
  assert.match(html, /data-row-id="turn-divider:assistant_text:visible"/, 'the segment id is the rendered data-row-id');
  const body = html.slice(html.indexOf('>') + 1, html.lastIndexOf('</div>'));
  assert.equal(sink.map((segment) => segment.markup).join(''), body, 'joined segments are the list body');
});

// Row 206 C3: the steady line is a row the builder emits, last in a running turn's list.
test('the steady line is the last row of a running turn in the Thinking view, absent when settled and in Answers and Everything', () => {
  const steadyLine = require('../renderer/chat/renderer-steady-line');
  const previous = globalThis.rendererSteadyLine;
  globalThis.rendererSteadyLine = steadyLine;
  try {
    const rowList = createTurnRowListUtils({
      buildRowBodyMarkup: (row) => `<div class="tool-call-row" data-tool-status="${row.payload.state}">${row.payload.tool_name}</div>`,
    });
    const rows = [{
      row_id: 'r1', turn_id: 'turn-live', kind: 'tool_call', tool_call_id: 'c1',
      payload: { tool_call_id: 'c1', tool_name: 'read_file', state: 'running', input: { path: 'a.js' } },
    }];
    const options = { sessionId: 's-list', turnId: 'turn-live', projectionContext: {}, turnLive: true };
    const lastRowKind = (html) => [...html.matchAll(/<div class="chat-row" data-row-id="[^"]*" data-row-kind="([^"]*)"/g)].map((match) => match[1]).pop();
    const live = rowList.buildTurnRowListMarkup(rows, [], { ...options, transcriptView: 'thinking' });
    assert.equal(lastRowKind(live), 'now_line');
    assert.match(live, /data-row-id="turn-live:now_line"/);
    assert.doesNotMatch(rowList.buildTurnRowListMarkup(rows, [], { ...options, transcriptView: 'thinking', turnLive: false }), /now_line/);
    for (const transcriptView of ['answers', 'everything']) {
      assert.doesNotMatch(rowList.buildTurnRowListMarkup(rows, [], { ...options, transcriptView }), /now_line/, transcriptView);
    }
  } finally {
    globalThis.rendererSteadyLine = previous;
    steadyLine.dispose();
  }
});

// F3c hides the handoff preparation row only while it runs or once it worked.
// A handoff stopped, abandoned or timed out (the projector's own words) is a
// failure, and a failure keeps its ordinary row in every view.
test('a stopped, abandoned or timed-out handoff preparation keeps its row', () => {
  const rowList = createTurnRowListUtils({ buildRowBodyMarkup: () => '<div>handoff</div>' });
  const handoffRow = (state) => ({
    row_id: `row:handoff:${state}`, turn_id: 'turn-handoff', kind: 'tool_call', tool_call_id: `call-${state}`,
    payload: { tool_call_id: `call-${state}`, tool_name: 'complete_session_handoff', state },
  });
  for (const view of ['thinking', 'answers']) {
    for (const state of ['interrupted', 'abandoned', 'timed_out', 'errored']) {
      const html = rowList.buildTurnRowListMarkup([handoffRow(state)], [], { transcriptView: view });
      assert.equal((html.match(/data-row-id=/gu) || []).length, 1, `${state} handoff row is drawn in ${view}`);
    }
    const running = rowList.buildTurnRowListMarkup([handoffRow('running')], [], { transcriptView: view });
    assert.equal((running.match(/data-row-id=/gu) || []).length, 0, 'a running handoff still draws no row');
  }
});

// Follow-up cards (owner, 2026-12-14): a suggest_next_step or propose_session card is drawn after the
// whole reply and outside the steps heading, wherever the model called it; the text that led into it
// keeps full emphasis; a failed call keeps its row where it ran.
test('a follow-up card is docked after the reply, outside the steps heading; a failed one stays in place', () => {
  const rowList = createTurnRowListUtils({
    buildRowBodyMarkup: (row) => (row.kind === 'assistant_text'
      ? `<p>${row.text}</p>`
      : `<div class="tool-call-row" data-tool-status="${row.payload.state}">${row.payload.tool_name}</div>`),
  });
  const text = (id, phase) => ({ row_id: id, turn_id: 'turn-dock', kind: 'assistant_text', assistant_phase: phase, text: id });
  const tool = (id, name, state) => ({ row_id: id, turn_id: 'turn-dock', kind: 'tool_call', tool_call_id: id,
    payload: { tool_call_id: id, tool_name: name, state, input: { path: 'a.js' } } });
  const order = (html) => [...html.matchAll(/<div class="chat-row" ([^>]*)>/g)]
    .map((match) => /data-row-id="turn-dock:[a-z_]+:([^"]+)"/.exec(match[1])?.[1] || /data-row-kind="([^"]*)"/.exec(match[1])[1]);
  const openTag = (html, id) => new RegExp(`<div class="chat-row" [^>]*data-row-id="turn-dock:[a-z_]+:${id}"[^>]*>`).exec(html)[0];
  const options = { sessionId: 's-dock', turnId: 'turn-dock', projectionContext: {}, transcriptView: 'thinking' };

  for (const name of ['suggest_next_step', 'propose_session']) {
    const rows = [tool('read', 'read_file', 'completed'), text('reply', 'intermediate'), tool('card', name, 'completed'), text('filler', 'final_answer')];
    const sink = [];
    const html = rowList.buildTurnRowListMarkup(rows, [], { ...options, rowListSegmentSink: sink });
    assert.deepEqual(order(html), ['work_ledger', 'read', 'reply', 'filler', 'card'], `${name}: the card is the last row`);
    assert.match(openTag(html, 'card'), /data-turn-docked="true"/);
    assert.doesNotMatch(openTag(html, 'card'), /data-ledger-member|data-run-member/, `${name}: the card is not a step`);
    assert.match(openTag(html, 'reply'), /data-assistant-lead-in="true"/, `${name}: the reply keeps full emphasis`);
    assert.doesNotMatch(openTag(html, 'reply'), /data-ledger-member/, `${name}: the reply is not a note under the heading`);
    const body = html.slice(html.indexOf('>') + 1, html.lastIndexOf('</div>'));
    assert.equal(sink.map((segment) => segment.markup).join(''), body, 'segments follow the docked order');
  }

  const failed = rowList.buildTurnRowListMarkup([text('reply', 'commentary'), tool('card', 'suggest_next_step', 'errored'), text('filler', 'final_answer')], [], options);
  assert.deepEqual(order(failed).filter((id) => id !== 'work_ledger'), ['reply', 'card', 'filler'], 'a failed call keeps its place');
  assert.doesNotMatch(failed, /data-turn-docked|data-assistant-lead-in/, 'not docked, and the text before it is not the reply');
});

// Row 239 F2: settled-row wrapper memo for live turns.
test('live-turn row memo is byte-identical to uncached build across adds, result pairing, runs, expansion toggles, view switches, lead-in, approval notes, and validation-slip retries', (t) => {
  t.after(() => {
    toolRenderUtils.clearToolRowExpansionOverrides();
  });
  const cachedRenderer = createTurnRowRenderUtils();
  const buildUncached = (rows, messages, opts) => createTurnRowRenderUtils().buildTurnRowListMarkup(rows, messages, opts);
  const turnId = 'turn-f2-parity';
  const sessionId = 'session-f2-parity';
  const baseOpts = {
    sessionId,
    turnId,
    projectionContext: { liveTurnId: turnId },
    turnLive: true,
    transcriptView: 'thinking',
  };

  const makeCall = (index, toolName, input, state = 'running') => ({
    row_id: `row-call-${index}`, turn_id: turnId, kind: 'tool_call', tool_call_id: `call-${index}`,
    primary_message_id: `msg-call-${index}`, render_message_id: `msg-call-${index}`, source_message_ids: [`msg-call-${index}`],
    payload: { tool_call_id: `call-${index}`, tool_name: toolName, input, input_json: JSON.stringify(input), state },
  });
  const makeResult = (index, toolName, extra = {}) => ({
    row_id: `row-result-${index}`, turn_id: turnId, kind: 'tool_result', tool_call_id: `call-${index}`,
    primary_message_id: `msg-result-${index}`, render_message_id: `msg-result-${index}`, source_message_ids: [`msg-result-${index}`],
    payload: { tool_call_id: `call-${index}`, tool_name: toolName, output_text: `output ${index}`, is_error: false, duration_ms: 25 + index, state: 'completed', metadata: {}, ...extra },
  });

  const assertParity = (label, rows, messages, extraOpts = {}) => {
    const opts = { ...baseOpts, turnRows: rows, ...extraOpts };
    const cachedHtml = cachedRenderer.buildTurnRowListMarkup(rows, messages, opts);
    const freshHtml = buildUncached(rows, messages, opts);
    assert.equal(cachedHtml, freshHtml, label);
    return cachedHtml;
  };

  const messages = [];
  const call1 = makeCall(1, 'read_file', { path: 'src/a.js' }, 'running');
  const note1 = {
    row_id: 'row-note-1',
    turn_id: turnId,
    kind: 'assistant_text',
    assistant_phase: 'commentary',
    primary_message_id: 'msg-note-1',
    render_message_id: 'msg-note-1',
    source_message_ids: ['msg-note-1'],
    payload: { text: 'Checking files first.' },
  };
  let rows = [note1, call1];
  assertParity('step 1: commentary + running call', rows, messages);

  // Step 2: pair call 1 with its result and add a second running call.
  const settledCall1 = makeCall(1, 'read_file', { path: 'src/a.js' }, 'completed');
  const result1 = makeResult(1, 'read_file');
  const call2 = makeCall(2, 'grep_search', { pattern: 'foo', path: 'src' }, 'running');
  rows = [note1, settledCall1, result1, call2];
  assertParity('step 2: call 1 paired + call 2 running', rows, messages);

  // Step 3: call 2 settles -> forms a 2-step tool run under the work ledger.
  const settledCall2 = makeCall(2, 'grep_search', { pattern: 'foo', path: 'src' }, 'completed');
  const result2 = makeResult(2, 'grep_search');
  rows = [note1, settledCall1, result1, settledCall2, result2];
  const runHtml = assertParity('step 3: 2-step run formed', rows, messages);
  assert.match(runHtml, /data-row-kind="tool_run"/);

  // Step 4: third settled tool call joins the run.
  const settledCall3 = makeCall(3, 'edit_file', { path: 'src/a.js', old_string: 'x', new_string: 'y' }, 'completed');
  const result3 = makeResult(3, 'edit_file');
  rows = [...rows, settledCall3, result3];
  assertParity('step 4: 3rd settled step joins run', rows, messages);

  // Step 5: toggle expansion on call 2 open, then closed again, and switch transcript views.
  const call2Key = toolCallUtils.buildToolRowKey({
    sessionId, turnId, rowId: settledCall2.row_id, messageId: settledCall2.primary_message_id, callId: 'call-2',
  });
  toolRenderUtils.setToolRowExpansion(call2Key, true);
  const expandedHtml = assertParity('step 5a: expand call 2', rows, messages);
  assert.match(expandedHtml, /data-tool-call-id="call-2"[^>]*data-expanded="true"/);

  toolRenderUtils.setToolRowExpansion(call2Key, false);
  const collapsedHtml = assertParity('step 5b: collapse call 2', rows, messages);
  assert.match(collapsedHtml, /data-tool-call-id="call-2"[^>]*data-expanded="false"/);

  assertParity('step 5c: switch to everything view', rows, messages, { transcriptView: 'everything' });
  assertParity('step 5d: switch to answers view', rows, messages, { transcriptView: 'answers' });
  assertParity('step 5e: back to thinking view', rows, messages, { transcriptView: 'thinking' });

  // Step 6: approval_gap resolves for call 3 -> approval note appears on settled call 3.
  const gap3 = {
    row_id: 'row-gap-3',
    turn_id: turnId,
    kind: 'approval_gap',
    tool_call_id: 'call-3',
    payload: { tool_call_id: 'call-3', tool_name: 'edit_file', state: 'resolved', decision: 'allow_once', approval_scope: 'once' },
  };
  rows = [...rows, gap3];
  assertParity('step 6: approval gap resolved for call 3', rows, messages);

  // Step 7: CMP-LOOP-0016 validation slip followed by successful retry flips call 4 to abandoned.
  const slipCall = makeCall(4, 'edit_file', { path: 'src/b.js' }, 'errored');
  const slipResult = makeResult(4, 'edit_file', { is_error: true, error_code: 'CMP-LOOP-0016', state: 'errored' });
  rows = [...rows, slipCall, slipResult];
  assertParity('step 7a: validation slip before retry', rows, messages);
  const retryCall = makeCall(5, 'edit_file', { path: 'src/b.js' }, 'completed');
  const retryResult = makeResult(5, 'edit_file');
  rows = [...rows, retryCall, retryResult];
  const retriedHtml = assertParity('step 7b: validation slip retried by later call', rows, messages);
  assert.match(retriedHtml, /data-tool-call-id="call-4"[^>]*data-tool-status="abandoned"/);

  // Step 8: commentary before an ask_user flips data-assistant-lead-in="true".
  const preDecisionNote = {
    row_id: 'row-note-2',
    turn_id: turnId,
    kind: 'assistant_text',
    assistant_phase: 'commentary',
    primary_message_id: 'msg-note-2',
    render_message_id: 'msg-note-2',
    source_message_ids: ['msg-note-2'],
    payload: { text: 'Need a quick pick.' },
  };
  rows = [...rows, preDecisionNote];
  const beforeLeadIn = assertParity('step 8a: commentary before decision arrives', rows, messages);
  assert.doesNotMatch(beforeLeadIn, /data-row-id="turn-f2-parity:assistant_text:row-note-2"[^>]*data-assistant-lead-in="true"/);
  const askRow = makeCall(6, 'ask_user', { questions: [{ id: 'q1', prompt: 'Pick?' }] }, 'pending_user_input');
  rows = [...rows, askRow];
  const afterLeadIn = assertParity('step 8b: ask_user flips earlier commentary to lead-in', rows, messages);
  assert.match(afterLeadIn, /data-row-id="turn-f2-parity:assistant_text:row-note-2"[^>]*data-assistant-lead-in="true"/);

  // Step 9: turn settles -> byte-identical and evicts memo.
  assertParity('step 9: settled turn', rows, messages, { turnLive: false });
});

test('live-turn row memo stays byte-identical across every timeline-replay fixture turn as events arrive', (t) => {
  t.after(() => {
    toolRenderUtils.clearToolRowExpansionOverrides();
  });
  const fixtureRoot = path.join(__dirname, 'fixtures', 'timeline-replay');
  const scenarios = fs.readdirSync(fixtureRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.ok(scenarios.length > 0, 'timeline-replay fixture scenarios exist');

  for (const scenario of scenarios) {
    const streamEventsPath = path.join(fixtureRoot, scenario, 'stream-events.json');
    const finalMessagesPath = path.join(fixtureRoot, scenario, 'final-messages.json');
    if (!fs.existsSync(streamEventsPath) || !fs.existsSync(finalMessagesPath)) continue;
    const streamEvents = JSON.parse(fs.readFileSync(streamEventsPath, 'utf8'));
    const messages = JSON.parse(fs.readFileSync(finalMessagesPath, 'utf8'));
    const reducerState = createTurnReducerState({ deterministicRowId: true });
    const cachedRenderer = createTurnRowRenderUtils();

    for (let i = 0; i < streamEvents.length; i += 1) {
      const turnEvent = buildTurnEventFromStreamPayload(streamEvents[i]);
      if (turnEvent) applyTurnStreamEvent(reducerState, turnEvent);
      const turn = reducerState.active_turn_id ? reducerState.turns_by_id[reducerState.active_turn_id] : null;
      if (!turn || !Array.isArray(turn.rows) || !turn.rows.length) continue;
      const opts = {
        sessionId: `replay-${scenario}`,
        turnId: turn.turn_id,
        projectionContext: { liveTurnId: turn.turn_id },
        turnLive: true,
        transcriptView: 'thinking',
        turnRows: turn.rows,
      };
      const cachedHtml = cachedRenderer.buildTurnRowListMarkup(turn.rows, messages, opts);
      const freshHtml = createTurnRowRenderUtils().buildTurnRowListMarkup(turn.rows, messages, opts);
      assert.equal(cachedHtml, freshHtml, `${scenario} event #${i}`);
    }
    const finalTurn = reducerState.active_turn_id ? reducerState.turns_by_id[reducerState.active_turn_id] : null;
    if (finalTurn && finalTurn.rows.length) {
      const settleOpts = {
        sessionId: `replay-${scenario}`,
        turnId: finalTurn.turn_id,
        projectionContext: { liveTurnId: '' },
        turnLive: false,
        transcriptView: 'thinking',
        turnRows: finalTurn.rows,
      };
      assert.equal(
        cachedRenderer.buildTurnRowListMarkup(finalTurn.rows, messages, settleOpts),
        createTurnRowRenderUtils().buildTurnRowListMarkup(finalTurn.rows, messages, settleOpts),
        `${scenario} settled`
      );
    }
  }
});

test('live-turn row memo reuses settled rows, never caches live rows, survives surgical patches, and drops on settle', () => {
  const buildCalls = [];
  const rowList = createTurnRowListUtils({
    buildRowBodyMarkup(row, _messages, options) {
      buildCalls.push(row.row_id);
      const status = options.pairedToolResultRow?.payload?.state || row.payload?.state || 'unknown';
      return `<div class="tool-call-row" data-tool-status="${status}">${row.payload?.tool_name || row.kind}</div>`;
    },
  });

  const makeSettledPair = (i, fpSuffix = 'v1') => [
    {
      row_id: `call-${i}`, turn_id: 'turn-memo', kind: 'tool_call', tool_call_id: `tc-${i}`,
      primary_message_id: `m-call-${i}`, projection_fingerprint: `fp-call-${i}-${fpSuffix}`,
      payload: { tool_call_id: `tc-${i}`, tool_name: 'read_file', state: 'completed', input: { path: `f${i}.js` } },
    },
    {
      row_id: `res-${i}`, turn_id: 'turn-memo', kind: 'tool_result', tool_call_id: `tc-${i}`,
      primary_message_id: `m-res-${i}`, projection_fingerprint: `fp-res-${i}-${fpSuffix}`,
      payload: { tool_call_id: `tc-${i}`, tool_name: 'read_file', state: 'completed', output_text: 'ok', duration_ms: 10 },
    },
  ];
  const runningCall = {
    row_id: 'call-live', turn_id: 'turn-memo', kind: 'tool_call', tool_call_id: 'tc-live', primary_message_id: 'm-live',
    payload: { tool_call_id: 'tc-live', tool_name: 'run_command', state: 'running', input: { command: 'npm test' } },
  };

  const [c1, r1] = makeSettledPair(1);
  const [c2, r2] = makeSettledPair(2);
  const liveOpts = { sessionId: 's-memo', turnId: 'turn-memo', turnLive: true };

  // Patch 1: c1 (settled) + call-live (running). Both build once.
  rowList.buildTurnRowListMarkup([c1, r1, runningCall], [], liveOpts);
  assert.deepEqual(buildCalls, ['call-1', 'call-live']);

  // Patch 2: c2 settles + canonical re-projection clones c1/r1 with matching projection_fingerprint.
  // Only c2 and call-live should build; c1 must hit the memo!
  buildCalls.length = 0;
  const [c1Clone, r1Clone] = makeSettledPair(1);
  rowList.buildTurnRowListMarkup([c1Clone, r1Clone, c2, r2, runningCall], [], liveOpts);
  assert.deepEqual(buildCalls, ['call-2', 'call-live']);

  // Surgical single-row streaming patch (omits turnLive, carries streamingRowId) must NOT evict turn-memo.
  buildCalls.length = 0;
  rowList.buildTurnRowListMarkup([runningCall], [], { sessionId: 's-memo', streamingRowId: 'turn-memo:tool_call:call-live' });
  assert.deepEqual(buildCalls, ['call-live']);

  buildCalls.length = 0;
  rowList.buildTurnRowListMarkup([c1Clone, r1Clone, c2, r2, runningCall], [], liveOpts);
  assert.deepEqual(buildCalls, ['call-live'], 'surgical patch did not evict settled rows');

  // Settling the turn (turnLive: false) drops the memo map.
  buildCalls.length = 0;
  rowList.buildTurnRowListMarkup([c1Clone, r1Clone, c2, r2], [], { sessionId: 's-memo', turnId: 'turn-memo', turnLive: false });
  assert.deepEqual(buildCalls, ['call-1', 'call-2'], 'settled turn builds uncached and drops memo');

  // A subsequent live build for the same turnId starts cold (proving eviction happened on settle).
  buildCalls.length = 0;
  rowList.buildTurnRowListMarkup([c1Clone, r1Clone, c2, r2], [], liveOpts);
  assert.deepEqual(buildCalls, ['call-1', 'call-2'], 'memo was dropped when turn settled');
});

test('live-turn row memo bypasses report_findings, image artifacts, promoted observations, and checks reconciled overlay fields', (t) => {
  t.after(() => {
    toolRenderUtils.clearToolRowExpansionOverrides();
  });
  const buildCalls = [];
  const rowList = createTurnRowListUtils({
    buildRowBodyMarkup(row, _messages, options) {
      buildCalls.push(row.row_id);
      const status = options.pairedToolResultRow?.payload?.state || row.payload?.state || 'completed';
      return `<div class="tool-call-row" data-tool-status="${status}">${row.payload?.tool_name}:${options.pairedToolResultRow?.payload?.output_text || ''}</div>`;
    },
  });
  const liveOpts = { sessionId: 's-bypass', turnId: 'turn-bypass', turnLive: true };
  const makePair = (id, toolName, resultExtra = {}, rowExtra = {}) => [
    {
      row_id: `call-${id}`,
      turn_id: 'turn-bypass',
      kind: 'tool_call',
      tool_call_id: `tc-${id}`,
      primary_message_id: `m-${id}`,
      payload: { tool_call_id: `tc-${id}`, tool_name: toolName, state: 'completed', input: {} },
      ...rowExtra,
    },
    {
      row_id: `res-${id}`,
      turn_id: 'turn-bypass',
      kind: 'tool_result',
      tool_call_id: `tc-${id}`,
      primary_message_id: `mr-${id}`,
      payload: { tool_call_id: `tc-${id}`, tool_name: toolName, state: 'completed', output_text: 'ok', ...resultExtra },
      ...rowExtra,
    },
  ];

  const [rfCall, rfRes] = makePair('rf', 'report_findings');
  const [imgCall, imgRes] = makePair('img', 'run_command', { generated_artifacts: [{ artifact_id: 'a1', artifact_kind: 'image' }] });
  const [obsCall, obsRes] = makePair('obs', 'read_file', { promoted_observations: [{ kind: 'warning', text: 'note' }] });
  const [recCallA, recResA] = makePair('rec', 'read_file', { output_text: 'v1' }, { _dedup_source: 'reconciled', projection_fingerprint: 'same-fp' });

  rowList.buildTurnRowListMarkup([rfCall, rfRes, imgCall, imgRes, obsCall, obsRes, recCallA, recResA], [], liveOpts);
  assert.deepEqual(buildCalls, ['call-rf', 'call-img', 'call-obs', 'call-rec']);

  // Second build: report_findings, image artifact, and promoted_observations always rebuild;
  // reconciled overlay with changed output_text under same fingerprint also invalidates.
  buildCalls.length = 0;
  const [recCallB, recResB] = makePair('rec', 'read_file', { output_text: 'v2' }, { _dedup_source: 'reconciled', projection_fingerprint: 'same-fp' });
  const html = rowList.buildTurnRowListMarkup([rfCall, rfRes, imgCall, imgRes, obsCall, obsRes, recCallB, recResB], [], liveOpts);
  assert.deepEqual(buildCalls, ['call-rf', 'call-img', 'call-obs', 'call-rec']);
  assert.match(html, /read_file:v2/);
});
