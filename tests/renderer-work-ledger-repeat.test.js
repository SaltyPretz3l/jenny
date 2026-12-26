// new-test-file: renderer-work-ledger.test.js and renderer-tool-runs.test.js are at the 600-line cap.
'use strict';

// A step summary shows once (owner 2026-12-25): a finished turn's run line is left out when the steps heading
// over it already says every word of it.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const toolCallUtils = require('../renderer/chat/tool-call-utils');
const { createTurnRowListUtils } = require('../renderer/chat/renderer-turn-row-list-utils');
const toolRenderUtils = require('../renderer/chat/renderer-turn-row-tool-render-utils');

function toolRow(callId, toolName, extra = {}) {
  return {
    row_id: `row:${callId}`, turn_id: 'turn-1', kind: 'tool_call', tool_call_id: callId,
    payload: { tool_call_id: callId, tool_name: toolName, state: extra.state || 'completed', input: extra.input || {} },
  };
}
const reads = (count, from = 1) => Array.from({ length: count }, (_, i) => toolRow(`r${from + i}`, 'read_file', { input: { path: `f${from + i}.js` } }));
const say = (id) => ({ row_id: `row:${id}`, turn_id: 'turn-1', kind: 'assistant_text', assistant_phase: 'intermediate', payload: { text: id } });
const answer = { row_id: 'row:answer', turn_id: 'turn-1', kind: 'assistant_text', assistant_phase: 'final_answer', payload: { text: 'Done.' } };

function render(rows, options = {}) {
  const list = createTurnRowListUtils({
    buildRowId: (row) => `${row.turn_id}:${row.kind}:${row.tool_call_id || row.row_id}`,
    buildRowBodyMarkup: (row) => (row.kind === 'assistant_text' ? `<p>${row.payload.text}</p>`
      : `<div class="tool-call-row tool-call-row--minimal" data-tool-status="${row.payload.state}" data-is-error="${row.payload.state === 'errored'}">${row.payload.tool_name}</div>`),
  });
  const previous = [globalThis.rendererTurnRowToolRenderUtils, globalThis.toolCallUtils];
  globalThis.rendererTurnRowToolRenderUtils = toolRenderUtils;
  globalThis.toolCallUtils = toolCallUtils;
  try {
    const html = list.buildTurnRowListMarkup(rows, [], {
      transcriptView: 'thinking', sessionId: 's-repeat', turnId: 'turn-1', projectionContext: {}, ...options,
    });
    const { document } = new JSDOM(`<!doctype html><body>${html}</body>`).window;
    return [...document.querySelectorAll('.chat-row[data-ledger-member][data-row-kind="tool_run"], .chat-row[data-row-kind="work_ledger"]')]
      .filter((node) => node.getAttribute('data-row-kind') === 'work_ledger' || node.getAttribute('data-ledger-show') === 'true')
      .map((node) => node.querySelector('.tool-run-summary').textContent);
  } finally {
    [globalThis.rendererTurnRowToolRenderUtils, globalThis.toolCallUtils] = previous;
  }
}

test('a finished turn with one group of steps says its summary once', () => {
  const edits = ['a', 'b'].map((name) => toolRow(name, 'edit_file', { input: { path: `${name}.js` } }));
  assert.deepEqual(render([say('n1'), ...edits, answer]), ['Edited 2 files']);
  assert.deepEqual(render([...edits, say('n1'), answer]), ['Edited 2 files']);
});

test('a first group directly under a heading that already says its words draws no line of its own', () => {
  const rows = [...reads(6), say('n1'), toolRow('s1', 'grep_search'), toolRow('s2', 'grep_search'), toolRow('c1', 'run_command'), answer];
  assert.deepEqual(render(rows), ['Read 6 files, searched 2 times, ran a command', 'Searched 2 times, ran a command']);
});

test('a group line stays when it says something the heading does not', () => {
  // The heading's count differs.
  assert.deepEqual(render([...reads(2), say('n1'), ...reads(2, 3), answer]), ['Read 4 files', 'Read 2 files', 'Read 2 files']);
  // A failure belongs to this group.
  const failing = [toolRow('c1', 'run_command', { state: 'errored' }), toolRow('c2', 'run_command'), say('n1'), ...reads(2), answer];
  assert.deepEqual(render(failing), ['Ran 2 commands, read 2 files', 'Ran 2 commands', 'Read 2 files']);
  // The turn is still running: rows must not come and go under the reader.
  assert.deepEqual(render([say('n1'), ...reads(2)], { turnLive: true }), ['Read 2 files', 'Read 2 files']);
});
