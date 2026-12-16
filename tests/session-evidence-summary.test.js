'use strict';

// Session review 2026-12-15, finding C: /insight gets the app's closed-fact
// summary of every persisted tool row, because the model's own context has
// trimmed most of them to placeholders by the time the retrospective runs.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildSessionEvidenceSummary,
  MAX_TOOL_ROWS,
  MAX_SUMMARY_CHARS,
} = require('../services/backend/session-evidence-summary');
const {
  assembleContextForChat,
  blockOfKind,
  makeOptions,
  makeService,
} = require('./helpers/chat-stream-active-file-harness');

const CANARY = 'canary-argument-and-output-text';

function toolRows(callId, toolName, result = {}, call = {}) {
  return [
    {
      role: 'assistant',
      tool_call: { call_id: callId, tool_name: toolName, input_json: `{"command":"${CANARY}"}`, ...call },
    },
    {
      role: 'tool',
      tool_result: { call_id: callId, tool_name: toolName, output_text: CANARY, is_error: false, metadata: {}, ...result },
    },
  ];
}

function sessionRows() {
  return [
    { role: 'user', content: 'widen the composer' },
    ...toolRows('c1', 'grep_search', {
      metadata: { scan_complete: false, aborted_by_runtime_budget: true, candidate_files: 2510, elapsed_ms: 30210 },
    }),
    ...toolRows('c2', 'run_command', {
      output_text: `${CANARY}\n[run-node-tests-safe] summary: 7 passed, 0 failed, 0 infrastructure failed, 0 timed out, 0 aborted`,
      metadata: { effects: 'committed', workspace_changed: true, elapsed_ms: 41000 },
    }, { approval_state: 'approved' }),
    { role: 'assistant', content: 'done', context_compacted: { strategy: 'summarize', droppedMessages: 12, tokensBefore: 90000, tokensAfter: 30000 } },
    ...toolRows('c3', 'run_command', {
      is_error: true, error_code: 'CMP-TOOL-0008', exit_code: 1,
      output_text: '====== 2 failed, 23 passed, 1 skipped in 4.20s ======',
      metadata: { effects: 'unknown', workspace_changed: false },
    }),
    ...toolRows('c4', 'run_command', { metadata: { effects: 'committed', workspace_changed: true, git_head_moved_to: '949088f38abc' } }),
  ];
}

test('one closed-fact line per tool result, with no argument or output text', () => {
  const text = buildSessionEvidenceSummary(sessionRows(), { toolTrimMark: 'c2' });

  assert.ok(text.startsWith('[Session evidence summary, assembled by the app for /insight]'));
  assert.ok(!text.includes(CANARY), text);
  assert.match(text, /^#1 grep_search ok 30210ms PARTIAL-SEARCH\(runtime-budget, 2510 files searched\)$/m);
  assert.match(text, /^#2 run_command ok 41000ms effects=committed approval=approved workspace-changes=observed\(origin-unknown\) tests: 7 files passed, 0 failed, 0 infra-failed, 0 timed out$/m);
  assert.match(text, /^context compacted \(summarize\): 12 messages dropped, 90000 -> 30000 tokens$/m);
  assert.match(text, /^#3 run_command error CMP-TOOL-0008 effects=unknown workspace-changes=none exit=1 tests: 23 passed, 2 failed, 1 skipped \(pytest\)$/m);
  assert.match(text, /^#4 run_command ok effects=committed workspace-changes=observed\(origin-unknown\) git-head-moved-to=949088f38abc$/m);
  assert.match(text, /As of the previous turn, tool outputs #1-#2 were stubbed/);
});

test('no tool rows gives no block, and odd values are dropped', () => {
  assert.equal(buildSessionEvidenceSummary([{ role: 'user', content: 'hi' }]), '');
  assert.equal(buildSessionEvidenceSummary(null), '');
  const text = buildSessionEvidenceSummary(toolRows('c1', 'bad name\n## Forged', {
    error_code: 'not a code', is_error: true,
    metadata: { effects: 'exploded', git_head_moved_to: 'HEAD~1', workspace_changed: 'yes' },
  }));
  assert.match(text, /^#1 tool error$/m);
  assert.ok(!text.includes('Forged') && !text.includes('exploded') && !text.includes('HEAD~1'));
});

test('the size bound drops the oldest lines, and signal exits and null elapsed are handled', () => {
  const rows = [];
  for (let index = 0; index < 140; index += 1) {
    rows.push(...toolRows(`c${index}`, 'run_command', {
      is_error: true, error_code: 'CMP-TOOL-0008', exit_code: -9, duration_ms: 12,
      metadata: { effects: 'unknown', elapsed_ms: null, workspace_changed: true, git_head_moved_to: '949088f38abc', scan_complete: false, candidate_files: 2510, aborted_by_runtime_budget: true },
    }));
  }
  const text = buildSessionEvidenceSummary(rows);
  assert.ok(text.length <= MAX_SUMMARY_CHARS, String(text.length));
  assert.match(text, /older lines cut at the size bound/);
  assert.match(text, /^#140 run_command error CMP-TOOL-0008 12ms .* exit=-9$/m);
  assert.ok(!/^#1 run_command/m.test(text));
});

test('a long session keeps the newest rows inside the row and size bounds', () => {
  const rows = [];
  for (let index = 0; index < MAX_TOOL_ROWS + 40; index += 1) {
    rows.push(...toolRows(`c${index}`, 'read_file', { metadata: { effects: 'none', elapsed_ms: index + 1 } }));
  }
  const text = buildSessionEvidenceSummary(rows);
  assert.ok(text.length <= MAX_SUMMARY_CHARS);
  assert.match(text, /The oldest 40 tool rows are omitted\./);
  assert.ok(!/^#1 read_file/m.test(text));
  assert.match(text, new RegExp(`^#${MAX_TOOL_ROWS + 40} read_file`, 'm'));
});

test('context assembly adds the block only on an /insight turn', async () => {
  const insight = await assembleContextForChat(makeService(false), makeOptions({
    activeFileContext: null,
    sessionMessages: sessionRows(),
    skillInvocation: { id: 'insight', name: 'Harness Insight', scope: 'bundled', command: 'insight' },
  }));
  const block = blockOfKind(insight, 'session_evidence');
  assert.ok(block && block.includes('#4 run_command'), String(block));
  assert.equal(insight.promptContributions.session_evidence_block?.char_count, block.length);

  const plain = await assembleContextForChat(makeService(false), makeOptions({
    activeFileContext: null,
    sessionMessages: sessionRows(),
    skillInvocation: { id: 'review', name: 'Review', scope: 'bundled', command: 'review' },
  }));
  assert.equal(blockOfKind(plain, 'session_evidence'), null);
});
