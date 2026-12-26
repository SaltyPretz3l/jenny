'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const model = require('../renderer/chat/renderer-subagent-monitor-model');

function liveStep(overrides = {}) {
  return {
    source: 'subagent_batch',
    toolCallId: 'call-1',
    childTaskId: 'child-1',
    childAgentId: 'research@request:call:1',
    childOrdinal: 1,
    childCount: 2,
    childLabel: 'Inspect persistence',
    status: 'running',
    startedAt: 1_000,
    updatedAt: 1_500,
    ...overrides,
  };
}

test('live monitor ignores the batch aggregate frame and models sequential children', () => {
  const result = model.buildMonitorViewModel({
    now: 5_000,
    steps: [
      { source: 'subagent_batch', toolCallId: 'call-1', taskId: 'batch-1', status: 'running' },
      liveStep(),
      liveStep({ childTaskId: 'child-2', childOrdinal: 2, childLabel: 'Inspect renderer', status: 'queued' }),
    ],
  });
  assert.equal(result.childCount, 2);
  assert.equal(result.children[0].label, 'Inspect persistence');
  assert.equal(result.parentState, 'Waiting on child');
  assert.equal(result.elapsedMs, 4_000);
});

test('live monitor also ignores the delegate aggregate frame', () => {
  const result = model.buildMonitorViewModel({
    steps: [
      { source: 'delegate', toolCallId: 'call-1', taskId: 'batch-1', status: 'running' },
      liveStep({ source: 'delegate' }),
    ],
  });

  assert.equal(result.childCount, 1);
});

test('queued delegate siblings keep the aggregate live after one task settles', () => {
  const result = model.buildMonitorViewModel({
    steps: [
      { source: 'delegate', toolCallId: 'call-1', taskId: 'batch-1', status: 'running' },
      liveStep({
        source: 'delegate', childTaskId: 'child-1', childOrdinal: 1,
        childCount: 3, status: 'completed', childTerminal: true,
      }),
      liveStep({
        source: 'delegate', childTaskId: 'child-2', childOrdinal: 2,
        childCount: 3, status: 'queued', childTerminal: false,
      }),
      liveStep({
        source: 'delegate', childTaskId: 'child-3', childOrdinal: 3,
        childCount: 3, status: 'queued', childTerminal: false,
      }),
    ],
  });

  assert.equal(result.childCount, 3);
  assert.equal(result.status, 'running');
  assert.equal(result.terminal, false);
  assert.equal(result.parentState, 'Waiting on child');
});

test('live selection keeps separate delegate calls in separate monitor groups', () => {
  const selected = model.selectLiveDelegationSteps([
    liveStep({
      toolCallId: 'call-older', childTaskId: 'older-child', childCount: 1,
      status: 'completed', childTerminal: true, updatedAt: 1_500,
    }),
    liveStep({
      toolCallId: 'call-newer', childTaskId: 'newer-child', childCount: 1,
      status: 'running', updatedAt: 2_000,
    }),
  ]);

  assert.equal(selected.length, 1);
  assert.equal(selected[0].toolCallId, 'call-newer');
});

test('terminal evidence preserves tool provenance and line ranges', () => {
  const terminal = {
    kind: 'batch',
    report: {
      status: 'completed',
      tasks: [{
        task_id: 'child-1', status: 'completed', summary: 'Done.', tools_used: [],
        evidence: [{
          source_tool: 'read_file', relative_path: 'package.json', line_start: 8,
          line_end: 8, quote: 'npm test', provenance: 'tool_observed',
        }],
      }],
    },
  };

  const result = model.buildMonitorViewModel({ terminal });
  assert.equal(result.selected.evidence[0].provenance, 'tool_observed');
  assert.equal(result.selected.evidence[0].line_start, 8);
});

test('validated terminal report takes precedence over stale advisory progress', () => {
  const terminal = {
    kind: 'single',
    report: {
      task_id: 'child-1',
      label: 'Inspect persistence',
      status: 'completed',
      summary: 'Canonical persistence is verified.',
      evidence: [{ relative_path: 'services/backend/store.js', summary: 'Writer.' }],
      tools_used: ['read_file'],
      budget: { elapsed_ms: 3_200 },
      usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
    },
  };
  const result = model.buildMonitorViewModel({ steps: [liveStep()], terminal });
  assert.equal(result.authoritative, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.selected.summary, 'Canonical persistence is verified.');
  assert.equal(result.elapsedMs, 3_200);
  assert.equal(result.usage.total_tokens, 120);
});

test('plain-language terminal copy covers timeout, work limit, and capacity', () => {
  assert.equal(model.terminalCopy('deadline_exceeded', 'failed'), 'Ran out of time');
  assert.equal(model.terminalCopy('budget_exhausted', 'partial'), 'Reached its work limit');
  assert.equal(model.terminalCopy('capacity_unavailable', 'rejected'), 'Did not start — no subagent slot was available');
});

test('message reconciliation associates live and terminal state by tool call id', () => {
  const messages = [{ agent_status_steps: [liveStep()] }, {
    tool_result: {
      call_id: 'call-1',
      metadata: { subagent_report: { task_id: 'child-1', label: 'Inspect persistence', status: 'completed', summary: 'Done.' } },
    },
  }, { role: 'assistant', content: 'Here is the synthesized result.' }];
  const result = model.buildMonitorFromMessages(messages, 'call-1');
  assert.equal(result.authoritative, true);
  assert.equal(result.childCount, 1);
  assert.equal(result.selected.summary, 'Done.');
  assert.equal(result.parentStateKey, 'done', 'a settled answer after the report: the delegation is done');
  assert.equal(result.parentState, 'Completed');
});

test('the report maps a bounded step log, the full answer and a step count that survives unrecorded steps', () => {
  const steps = Array.from({ length: 45 }, (_, index) => ({
    tool: 'read_file', display: `Read ${index}`, ok: index !== 3, target: `src/file-${index}.js`,
    ...(index === 3 ? { error_code: 'CMP-TOOL-0001', detail: 'File not found' } : {}),
    secret: 'dropped',
  }));
  const child = model.buildMonitorViewModel({
    terminal: { kind: 'single', report: {
      task_id: 'child-1', status: 'completed', summary: 'Short.', answer: 'A'.repeat(4_500), steps,
      budget: { tool_results_used: 50, elapsed_ms: 41_000 },
      usage: { total_tokens: 2_400, model: 'qwen-test' },
    } },
  }).selected;
  assert.equal(child.steps.length, 40, 'steps are capped at 40');
  assert.equal(child.answer.length, 4_000, 'the answer is capped at 4000');
  assert.equal(child.stepCount, 50, 'the step count is the larger of the log and tool_results_used');
  assert.equal(child.steps[3].ok, false);
  assert.equal(child.steps[3].detail, 'File not found');
  assert.equal(Object.hasOwn(child.steps[3], 'errorCode'), false, 'a step-level code is not surfaced');
  assert.equal(Object.hasOwn(child.steps[0], 'secret'), false, 'unknown step keys are dropped');
  assert.equal(child.model, 'qwen-test');
  assert.equal(child.elapsedMs, 41_000);
});

test('an old report without steps or an answer still maps', () => {
  const child = model.buildMonitorViewModel({
    terminal: { kind: 'single', report: { task_id: 'child-1', status: 'completed', summary: 'Done.', tools_used: ['grep'] } },
  }).selected;
  assert.deepEqual(child.steps, []);
  assert.equal(child.answer, '');
  assert.equal(child.stepCount, 0);
});

test('the chat row keeps the helper\'s title once it is done, and says when it was sent to the background', () => {
  const batch = (...statuses) => model.buildMonitorViewModel({ key: 'c', terminal: { kind: 'batch', report: { status: 'completed',
    tasks: statuses.map((status, i) => ({ task_id: `t${i}`, label: `Helper ${i}`, status })) } } });
  const row = (view) => [view.summaryLabel, view.statusCopy, view.terminal];
  assert.deepEqual(row(batch('completed')), ['Helper 0', 'Completed', true]);
  assert.deepEqual(row(batch('background')), ['Helper 0', 'Sent to the background', true]);
  assert.deepEqual(row(batch('completed', 'background')), ['Delegated research', 'Completed', true]);
});

test('a background helper never shows the note written for the model', () => {
  const note = `Running in the background as helper childwork_${'a'.repeat(64)}. Its result will arrive in this chat.`;
  const child = model.buildMonitorViewModel({
    terminal: { kind: 'single', report: { task_id: 'child-1', status: 'background', summary: note, answer: note } },
  }).selected;
  assert.equal(child.summary, 'Working on it.');
  assert.equal(child.answer, '');
});

test('the parent state is i18n copy with a stable key, and tokens read "Tokens not reported"', () => {
  const responding = model.buildMonitorViewModel({
    terminal: { kind: 'single', report: { task_id: 'c', status: 'completed', summary: 'Done.' } },
    parentResponding: true,
  });
  assert.equal(responding.parentState, 'Responding');
  assert.equal(responding.parentStateKey, 'responding');
  const waiting = model.buildMonitorViewModel({ steps: [liveStep(), liveStep({ childTaskId: 'child-2', childOrdinal: 2, status: 'completed', childTerminal: true })] });
  assert.equal(waiting.parentStateKey, 'waiting');
  assert.equal(waiting.runningCount, 1);
  assert.equal(model.formatTokens(undefined), 'Tokens not reported');
  assert.equal(model.formatTokens(2_400), '2.4k');
});

test('live children carry their own elapsed time; the totals sum steps and tokens', () => {
  const live = model.buildMonitorViewModel({ now: 5_000, steps: [liveStep({ startedAt: 2_000 })] });
  assert.equal(live.children[0].elapsedMs, 3_000);
  const batch = model.buildMonitorViewModel({ terminal: { kind: 'batch', report: { status: 'completed', tasks: [
    { task_id: 'a', status: 'completed', summary: 'A', budget: { tool_results_used: 7 }, usage: { total_tokens: 100 } },
    { task_id: 'b', status: 'completed', summary: 'B', budget: { tool_results_used: 5 }, usage: { total_tokens: 300 } },
  ] } } });
  assert.equal(batch.totalSteps, 12);
  assert.equal(batch.totalTokens, 400);
  assert.equal(batch.children[0].statusLabel, 'Completed');
});

test('terminalCopy is the status word unless the report names a reason', () => {
  assert.equal(model.terminalCopy('', 'failed'), 'Failed');
  assert.equal(model.terminalCopy('deadline_exceeded', 'failed'), 'Ran out of time');
  assert.equal(model.terminalCopy('', 'running'), 'Running');
  assert.equal(model.terminalCopy(undefined, 'partial'), 'Partly done');
});

test('HB-019: the parent reads Responding only while its answer streams, then the status copy', () => {
  const report = { subagent_batch_report: { status: 'completed', tasks: [
    { task_id: 'a', status: 'completed', summary: 'A' },
    { task_id: 'b', status: 'completed', summary: 'B' },
  ] } };
  const toolRow = { role: 'assistant', tool_result: { call_id: 'call-1', metadata: report } };
  const streaming = model.buildMonitorFromMessages([toolRow, { role: 'assistant', content: 'Both lists', status: 'streaming' }], 'call-1');
  assert.equal(streaming.parentStateKey, 'responding');
  assert.equal(streaming.parentState, 'Responding');
  const settled = model.buildMonitorFromMessages([toolRow, { role: 'assistant', content: 'Both lists' }], 'call-1');
  assert.equal(settled.parentStateKey, 'done');
  assert.equal(settled.parentState, 'Completed');
  const noAnswerYet = model.buildMonitorFromMessages([toolRow], 'call-1');
  assert.equal(noAnswerYet.parentStateKey, 'synthesizing');
});

test('settled advisory child duration freezes while another child continues', () => {
  const steps = [liveStep({ status: 'completed', childTerminal: true, updatedAt: 2_000 }),
    liveStep({ childTaskId: 'child-2', childOrdinal: 2, updatedAt: 3_000 })];
  const first = model.buildMonitorViewModel({ steps, now: 5_000, selectedKey: 'child-1' });
  const later = model.buildMonitorViewModel({ steps, now: 9_000, selectedKey: 'child-1' });
  assert.equal(first.children[0].elapsedMs, 1_000);
  assert.equal(later.children[0].elapsedMs, 1_000);
  assert.equal(later.children[1].elapsedMs, 8_000);
});

const modelUtils = model;

test('report children carry the prompt, the cut flag and a step limit; step range and path survive, path only on ok', () => {
  const model = modelUtils.buildMonitorViewModel({ terminal: { kind: 'batch', report: { status: 'completed', tasks: [{
    task_id: 'a', status: 'completed', summary: 'S', prompt: '  Do the thing.  ', answer_truncated: true,
    budget: { max_steps: 4, iterations_used: 4 },
    steps: [
      { tool: 'read_file', display: 'Read File', ok: true, target: 'x.md', range: 'lines 1–20', path: 'x.md' },
      { tool: 'read_file', display: 'Read File', ok: false, path: 'y.md', detail: 'nope' },
    ],
  }] } } });
  const child = model.children[0];
  assert.equal(child.prompt, 'Do the thing.');
  assert.equal(child.answerTruncated, true);
  assert.deepEqual(child.stepLimit, { used: 4, max: 4 });
  assert.equal(child.steps[0].range, 'lines 1–20');
  assert.equal(child.steps[0].path, 'x.md');
  assert.equal(child.steps[1].path, undefined);
  const old = modelUtils.buildMonitorViewModel({ terminal: { kind: 'single', report: { task_id: 'b', status: 'completed', summary: 'S' } } }).children[0];
  assert.equal(old.prompt, '');
  assert.equal(old.answerTruncated, false);
  assert.equal(old.stepLimit, null);
});

test('a failed child shows no step-limit note', () => {
  const report = (status) => modelUtils.buildMonitorViewModel({ terminal: { kind: 'single', report: {
    task_id: 'a', status, summary: 'S', budget: { max_steps: 4, iterations_used: 4 },
  } } }).children[0];
  assert.equal(report('failed').stepLimit, null);
  assert.equal(report('cancelled').stepLimit, null);
  assert.deepEqual(report('partial').stepLimit, { used: 4, max: 4 });
});

test('report and live children carry a normalized transcript; unknown kinds and fields drop', () => {
  const report = modelUtils.buildMonitorViewModel({ terminal: { kind: 'single', report: { task_id: 'a', status: 'completed', summary: 'S',
    transcript_dropped: 2,
    transcript: [
      { kind: 'tool', call_id: 'c', tool: 'read_file', display: 'Read File', status: 'weird', input: 'x'.repeat(1_500), output: 'o', output_chars: 9_000, extra: 1 },
      { kind: 'text', text: '   ' },
      { kind: 'nope', text: 'dropped' },
      { kind: 'thought', text: 'Why.', ms: 12, live: 'yes' },
    ] } } }).children[0];
  assert.equal(report.transcript.length, 2);
  assert.equal(report.transcript[0].status, 'completed');
  assert.equal(report.transcript[0].input.length, 1_000);
  assert.equal(report.transcript[0].outputChars, 9_000);
  assert.equal(Object.hasOwn(report.transcript[0], 'extra'), false);
  assert.deepEqual(report.transcript[1], { kind: 'thought', text: 'Why.', live: false, truncated: false, ms: 12 });
  assert.equal(report.transcriptDropped, 2);
  const activity = modelUtils.normalizeChildActivity({ sequence: 1, transcript: [{ kind: 'text', text: 'Note.' }], transcript_version: 3 });
  assert.equal(activity.transcript_version, 3);
  assert.equal(Object.hasOwn(modelUtils.normalizeChildActivity({ sequence: 2 }), 'transcript'), false, 'a frame without one leaves the key out');
});

test('hasDelegationData names only messages that carry something the monitor renders', () => {
  const { hasDelegationData } = model;
  assert.equal(hasDelegationData({ id: 'a', reasoning: { entries: [{ text: 'long thinking' }] } }), false);
  assert.equal(hasDelegationData({ agent_status_steps: [] }), false);
  assert.equal(hasDelegationData({ agent_status_steps: [{ id: 's' }] }), true);
  assert.equal(hasDelegationData({ agent_progress_snapshot: [{ id: 'p' }] }), true);
  assert.equal(hasDelegationData({ tool_result: { metadata: { subagent_report: { status: 'done' } } } }), true);
  assert.equal(hasDelegationData({ tool_result: { metadata: { other: 1 } } }), false);
  assert.equal(hasDelegationData(null), false);
});

test('a tool result whose report was externalized settles the delegation and keeps the live children', () => {
  const live = { agent_status_steps: [
    liveStep({ childCount: 2 }),
    liveStep({ childTaskId: 'child-2', childOrdinal: 2, childLabel: 'Inspect renderer', childCount: 2 }),
  ] };
  const tooLarge = { role: 'assistant', tool_result: {
    call_id: 'call-1', metadata: { _externalized: true, preview: '{"result_kind":"subagent_batch_report"' },
  } };
  const monitor = model.buildMonitorFromMessages([live, tooLarge], 'call-1', '', 5_000);
  assert.equal(monitor.detailsUnavailable, true);
  assert.equal(monitor.terminal, true);
  assert.equal(monitor.status, 'completed');
  assert.equal(monitor.childCount, 2);
  assert.ok(monitor.children.every((child) => child.terminal && child.status === 'completed'));
  assert.equal(monitor.runningCount, 0);
  const failed = model.buildMonitorFromMessages(
    [live, { ...tooLarge, tool_result: { ...tooLarge.tool_result, is_error: true } }], 'call-1',
  );
  assert.equal(failed.status, 'failed');
  // Another delegation's oversized result does not settle this one.
  const other = model.buildMonitorFromMessages(
    [live, { tool_result: { call_id: 'call-2', metadata: { _externalized: true } } }], 'call-1',
  );
  assert.equal(other.detailsUnavailable, false);
  assert.equal(other.terminal, false);
});

test('an externalized result with no live steps left carries the children the monitor already showed', () => {
  const shown = model.buildMonitorViewModel({ steps: [liveStep()], key: 'call-1' });
  const tooLarge = { tool_result: { call_id: 'call-1', metadata: { _externalized: true } } };
  const monitor = model.buildMonitorFromMessages([tooLarge], 'call-1', '', 5_000, shown.children);
  assert.equal(monitor.detailsUnavailable, true);
  assert.equal(monitor.childCount, 1);
  assert.equal(monitor.children[0].terminal, true);
  assert.equal(model.buildMonitorFromMessages([tooLarge], 'call-1').childCount, 0, 'nothing to carry, nothing shown');
});

test('a full terminal report keeps every child answer and is never marked unavailable', () => {
  const live = { agent_status_steps: [liveStep({ childCount: 2 })] };
  const done = { tool_result: { call_id: 'call-1', metadata: { subagent_batch_report: { status: 'completed', tasks: [
    { task_id: 'a', label: 'A', status: 'completed', summary: 'A.', answer: 'Answer from A.' },
    { task_id: 'b', label: 'B', status: 'completed', summary: 'B.', answer: 'Answer from B.' },
  ] } } } };
  const monitor = model.buildMonitorFromMessages([live, done], 'call-1');
  assert.equal(monitor.detailsUnavailable, false);
  assert.equal(monitor.terminal, true);
  assert.deepEqual(monitor.children.map((child) => child.answer), ['Answer from A.', 'Answer from B.']);
});

test('a write child carries its worktree; a read child has none', () => {
  const build = (worktree) => modelUtils.buildMonitorViewModel({ terminal: { kind: 'single', report: {
    task_id: 'w', status: 'completed', summary: 'S', worktree,
  } } }).children[0].worktree;
  assert.deepEqual(build({ branch: 'jenny-helper/x', path: 'C:/wt/x', kept: true, files_changed: 1, insertions: 2, deletions: 0, commits: 0 }), {
    branch: 'jenny-helper/x', path: 'C:/wt/x', kept: true, filesChanged: 1, insertions: 2, deletions: 0, commits: 0,
  });
  assert.equal(build({ branch: 'b', path: 'p', kept: false, files_changed: null }).filesChanged, null);
  assert.equal(build(undefined), null);
  assert.equal(build({ branch: 'b', kept: 'yes' }), null);
});

// Row 206 C32: a running helper's prompt and access come from the delegate call's own input.
const delegateCall = (input, extra = {}) => ({ kind: 'tool_use', tool_call: { call_id: 'call-1', tool_name: 'delegate', ...input, ...extra } });
const liveOf = (call, overrides) => model.buildMonitorFromMessages(
  [call, { agent_status_steps: [liveStep({ childCount: 1, ...overrides })] }], 'call-1', '', 5_000,
).children[0];

test('a running helper takes its prompt from the delegate call: tasks list, a string task, input_json only', () => {
  const prompt = 'Survey the repo and list its tests';
  assert.equal(liveOf(delegateCall({ input: { tasks: [prompt] } })).prompt, prompt);
  assert.equal(liveOf(delegateCall({ input: { task: `  ${prompt}  ` } })).prompt, prompt, 'trimmed');
  assert.equal(liveOf(delegateCall({ input: { prompt } })).prompt, prompt);
  assert.equal(liveOf(delegateCall({ input_json: JSON.stringify({ tasks: ['Other', { task: 'Second one' }] }) }), { childOrdinal: 2 }).prompt, 'Second one', 'item ordinal - 1');
  assert.equal(liveOf(delegateCall({ input: { tasks: [{ prompt: 'From object' }] } })).prompt, 'From object');
  assert.equal(liveOf(delegateCall({ input: { tasks: ['x'.repeat(2500)] } })).prompt.length, 2000, 'cut at 2000');
  assert.equal(liveOf(delegateCall({ input_json: '{not json' })).prompt, '', 'bad JSON: no prompt');
  assert.equal(liveOf(delegateCall({ input: { tasks: [prompt] } }, { tool_name: 'read_file' })).prompt, '', 'only a delegate call');
  assert.equal(liveOf({ kind: 'tool_use', tool_call: { call_id: 'other', tool_name: 'delegate', input: { tasks: [prompt] } } }).prompt, '', 'only this delegation');
  assert.equal(liveOf(delegateCall({ input: { tasks: [prompt] } }), { childOrdinal: 3 }).prompt, '', 'no item for the ordinal');
});

test('the access line comes from the task mode while running, the worktree once settled, and is left out when unknown', () => {
  const mode = (value) => liveOf(delegateCall({ input: { tasks: [{ task: 'Do it now please', mode: value }] } })).access;
  assert.equal(mode('write'), 'write');
  assert.equal(mode('read'), 'read');
  assert.equal(mode(undefined), 'read', 'absent is read');
  assert.equal(liveOf(delegateCall({ input: { tasks: ['plain'] } })).access, 'read');
  assert.equal(liveOf({ agent_status_steps: [] }).access, '', 'no delegate call: unknown');
  const settled = (worktree, input) => model.buildMonitorFromMessages([
    ...(input ? [delegateCall({ input })] : []),
    { tool_result: { call_id: 'call-1', metadata: { subagent_batch_report: { status: 'completed', tasks: [{ task_id: 'a', label: 'A', status: 'completed', worktree }] } } } },
  ], 'call-1').children[0].access;
  const kept = { branch: 'jenny-helper/a', path: 'C:/wt/a', kept: true };
  assert.equal(settled(kept, { tasks: ['read item'] }), 'write', 'a worktree means write');
  assert.equal(settled(null, { tasks: [{ task: 'a write one', mode: 'write' }] }), 'write', 'null worktree falls back to the call');
  assert.equal(settled(null, { tasks: ['a read one'] }), 'read');
  assert.equal(settled(null, null), '', 'nothing known: no line');
});

test('splitReport takes the PARTIAL line off the report, with or without Markdown emphasis', () => {
  assert.deepEqual(model.splitReport('PARTIAL: two files left\n\nBody.'), { left: 'two files left', body: 'Body.' });
  assert.deepEqual(model.splitReport('**Partial:** `my_file.js` unread\n    code'), { left: 'my_file.js unread', body: '    code' });
  assert.deepEqual(model.splitReport('__PARTIAL__: x'), { left: 'x', body: '' });
  assert.deepEqual(model.splitReport('Nothing partial: here'), { left: '', body: 'Nothing partial: here' });
  assert.deepEqual(model.splitReport(undefined), { left: '', body: '' });
});

test('workSummary counts by kind from toolCounts, else the transcript, else the steps', () => {
  const tool = (name) => ({ kind: 'tool', tool: name, status: 'completed' });
  assert.equal(model.workSummary({ toolCounts: { grep_search: 1, edit_file: 2, web_search: 1 }, transcript: [], steps: [] }), '1 search, 2 file edits, 1 web page');
  assert.equal(model.workSummary({ toolCounts: null, transcript: [tool('read_file'), { kind: 'text', text: 'x' }], steps: [] }), '1 file read');
  assert.equal(model.workSummary({ transcript: [], steps: [{ tool: 'odd' }] }), '1 other step');
  assert.equal(model.workSummary({ transcript: [], steps: [], toolCounts: {} }), '');
});

test('saved and live children carry the new fields; a repaint signature sees them', () => {
  const transcript = [{ kind: 'text', text: 'First.' }, { kind: 'text', text: 'Last.' },
    { kind: 'tool', call_id: 'c', tool: 'grep_search', status: 'running', hint: { kind: 'matches', count: 2 } }];
  const saved = model.buildMonitorViewModel({ terminal: { kind: 'single', report: { task_id: 'a', status: 'completed', transcript } } }).selected;
  assert.deepEqual([saved.failure, saved.lastNote, saved.toolCounts, saved.transcriptDroppedFrom], [null, 'Last.', null, 'end']);
  assert.deepEqual(saved.transcript[2].hint, { kind: 'matches', count: 2 });
  const live = model.buildMonitorViewModel({ steps: [liveStep({ childActivity: { sequence: 1, transcript, transcript_version: 1 } })] });
  assert.deepEqual([live.selected.failure, live.selected.lastNote, live.selected.transcriptDroppedFrom], [null, 'Last.', 'end']);
  const signature = () => JSON.stringify(model.signatureState(live));
  for (const change of [{ lastNote: 'New.' }, { readFailed: true }, { toolCounts: { a: 1 } }, { failure: { kind: 'error' } }]) {
    const before = signature();
    Object.assign(live.children[0], change);
    assert.notEqual(signature(), before, Object.keys(change)[0]);
  }
  const before = signature();
  live.children[0].transcript = live.children[0].transcript.map((entry) => (entry.kind === 'tool' ? { ...entry, status: 'completed' } : entry));
  assert.notEqual(signature(), before, 'a step that settles repaints');
});
