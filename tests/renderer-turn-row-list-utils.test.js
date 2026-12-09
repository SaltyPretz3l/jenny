'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createTurnRowListUtils } = require('../renderer/chat/renderer-turn-row-list-utils');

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
