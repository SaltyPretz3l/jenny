const test = require('node:test');
const assert = require('node:assert/strict');

const toolShellUtils = require('../renderer/chat/renderer-tool-shell-utils');
const toolCallUtils = require('../renderer/chat/tool-call-utils');
const { escapeHtml } = require('../shared/string-utils');
const { withInventory } = require('./helpers/inventory-harness');
const { createToolDetailBody } = require('../renderer/chat/renderer-tool-detail-body');

// Every tool but Mermaid renders its detail through the detail body.
function detailBody(t, model) {
  withInventory(t);
  return createToolDetailBody({ toolCallUtils }).buildDetailBodyMarkup(model);
}

/* Phase 7 §4a: focused unit coverage for the shared helpers exposed by
 * createToolShellRenderer — status-dot tone derivation, kv-grid markup,
 * and the kicker/status-dot emission baked into shell headers. */

function setupRenderer(t) {
  withInventory(t);
  return toolShellUtils.createToolShellRenderer({
    escapeHtml,
    toolCallUtils,
    sanitizeHtmlFragment: null,
  });
}

test('canonical result status keeps specific stop outcomes ahead of generic errors', () => {
  const expected = new Map([
    ['denied', 'denied'],
    ['cancelled', 'cancelled'],
    ['blocked', 'blocked'],
    ['timed_out', 'timed_out'],
    ['interrupted', 'interrupted'],
    ['abandoned', 'abandoned'],
  ]);
  expected.forEach((visible, status) => {
    assert.equal(toolCallUtils.statusForToolResult({ status, is_error: true }), visible);
  });
  assert.equal(toolCallUtils.statusForToolResult({ is_error: true }), 'errored');
  assert.equal(toolCallUtils.statusForToolResult({ is_error: false }), 'completed');
  // Live gate 2.41: an approved terminal command that was refused (its folder changed) never ran.
  assert.equal(toolCallUtils.statusForToolResult({ metadata: { result_kind: 'terminal_run', status: 'refused' } }), 'blocked');
  assert.equal(toolCallUtils.statusForToolResult({ metadata: { result_kind: 'terminal_run', status: 'unconfirmed' } }), 'completed');
  assert.equal(toolCallUtils.statusForToolResult({ error_code: 'CMP-APPROVAL-REJECTED', is_error: true }), 'denied');
});

// Dogfood HB-035: a guard refused the command before it ran. Nobody denied
// anything, so the row must not say Denied.
test('a command a guard refused before it ran reads as blocked, not denied', () => {
  assert.equal(toolCallUtils.statusForToolResult({ error_code: 'CMP-TOOL-0007', is_error: true }), 'blocked');
  assert.equal(toolCallUtils.statusForToolResult({ error_code: 'cmp-tool-0007', is_error: true }), 'blocked');
  assert.equal(toolCallUtils.getStatusLabel('blocked'), 'Blocked');
  // An explicit status and a real denial keep their own word.
  assert.equal(toolCallUtils.statusForToolResult({ error_code: 'CMP-TOOL-0007', status: 'cancelled', is_error: true }), 'cancelled');
  assert.equal(toolCallUtils.statusForToolResult({ error_code: 'CMP-TOOL-0001', is_error: true }), 'denied');
});

// F3: the sidecar's "aborted by user cancellation" result is the user's Stop.
test('a tool the user stopped reads as cancelled, with no failure line', () => {
  const stopped = { error_code: 'CMP-TOOL-0041', is_error: true };
  assert.equal(toolCallUtils.statusForToolResult(stopped), 'cancelled');
  assert.equal(toolCallUtils.statusForToolResult({ ...stopped, status: 'error' }), 'cancelled');
  assert.equal(toolCallUtils.summarizeToolFailure({
    isError: true, status: 'errored', errorCode: 'CMP-TOOL-0041',
    outputText: 'python execution aborted by user cancellation',
  }), '');
  // Opened, the row says it once, as output: a stop is no red Error block.
  const { buildDetailBodyMarkup } = require('../renderer/chat/renderer-tool-detail-body');
  const opened = buildDetailBodyMarkup({ toolName: 'run_command', toolKind: 'run_command', callId: 'call_stop', isError: true, status: 'cancelled',
    errorCode: 'CMP-TOOL-0041', input: { command: 'sleep 45' }, outputText: 'Stopped before it finished.' });
  assert.equal(opened.split('Stopped before it finished.').length, 2);
  assert.doesNotMatch(opened, /tool-call-output-error|CMP-TOOL-0041/);
});

test('a sandboxed command cut off at its time limit reads as timed out', () => {
  assert.equal(toolCallUtils.statusForToolResult({ error_code: 'CMP-TOOL-0008', is_error: true,
    metadata: { execution: { backend: 'docker', status: 'timed_out' } } }), 'timed_out');
});

// Dogfood HB-035: the sidecar shell tool reports exit_code; the row label read
// only the older exitCode, so a failed command never showed its exit status.
test('a command row shows the exit status from either metadata casing', () => {
  const input = { command: 'pytest -q' };
  assert.equal(toolCallUtils.formatToolCallSummary('run_command', input, { metadata: { exit_code: 1 } }), 'Run pytest -q (exit 1)');
  assert.equal(toolCallUtils.formatToolCallSummary('run_command', input, { metadata: { exitCode: 2 } }), 'Run pytest -q (exit 2)');
  assert.equal(toolCallUtils.formatToolCallSummary('run_command', input, { metadata: {} }), 'Run pytest -q');
  assert.equal(toolCallUtils.readToolExitCode({ exit_code: 0 }), 0);
  assert.equal(toolCallUtils.readToolExitCode({ exit_code: 'nope' }), null);
  assert.equal(toolCallUtils.readToolExitCode(null), null);
});

test('composite tool row keys escape component delimiters without collisions', () => {
  const first = toolCallUtils.buildToolRowKey({ sessionId: 'a|turn=b', turnId: 'c', rowId: 'r', callId: 'x' });
  const second = toolCallUtils.buildToolRowKey({ sessionId: 'a', turnId: 'b|turn=c', rowId: 'r', callId: 'x' });
  assert.notEqual(first, second);
  assert.doesNotMatch(first, /a\|turn=b/);
});

test('phase 7: statusToneFor maps every documented status to a foundation dot tone', () => {
  /* Active wins over status. */
  assert.equal(toolCallUtils.statusToneFor('completed', true), 'active');
  assert.equal(toolCallUtils.statusToneFor('errored', true), 'active');

  /* Terminal-success states share the ok dot. */
  assert.equal(toolCallUtils.statusToneFor('completed', false), 'ok');
  assert.equal(toolCallUtils.statusToneFor('approved', false), 'ok');

  /* Only genuine execution failures use the error dot. */
  assert.equal(toolCallUtils.statusToneFor('errored', false), 'error');

  /* Interrupted terminal states use the warn dot. */
  assert.equal(toolCallUtils.statusToneFor('timed_out', false), 'warn');
  assert.equal(toolCallUtils.statusToneFor('interrupted', false), 'warn');
  assert.equal(toolCallUtils.statusToneFor('abandoned', false), 'warn');

  /* User/policy stops stay calm. */
  assert.equal(toolCallUtils.statusToneFor('denied', false), 'muted');
  assert.equal(toolCallUtils.statusToneFor('cancelled', false), 'muted');
  assert.equal(toolCallUtils.statusToneFor('blocked', false), 'muted');

  /* Pre-action states (waiting on user / not-yet-issued) use the pending dot. */
  assert.equal(toolCallUtils.statusToneFor('awaiting_approval', false), 'pending');
  assert.equal(toolCallUtils.statusToneFor('requested', false), 'pending');

  /* Anything unrecognized degrades quietly to muted. */
  assert.equal(toolCallUtils.statusToneFor('unknown_state_xyz', false), 'muted');
  assert.equal(toolCallUtils.statusToneFor('', false), 'muted');
});

/* buildToolHeaderInner (tool-call-utils) is the single source for the
 * one-liner header anatomy — both the shell header and the generic
 * transcript fallback render it. */
function headerInner(model) {
  return toolCallUtils.buildToolHeaderInner(
    { displayToolName: 'Bash', summary: 'echo hi', ...model },
    { escapeHtml }
  );
}

test('buildToolHeaderInner renders the label sr-only on plain success (dot carries the signal)', () => {
  const html = headerInner({ status: 'completed', statusLabel: 'Completed', isRunning: false, durationLabel: '1.5s' });
  // Quiet grammar: the leading row dot carries the settled-success signal;
  // the textual label is a11y-only on settled success.
  assert.match(html, /status-dot status-dot--ok/);
  assert.match(html, /class="tool-call-status-label sr-only">Completed</);
  assert.match(html, /class="tool-call-duration">1\.5s</);
});

test('buildToolHeaderInner keeps the label visible for states that need words', () => {
  const html = headerInner({ status: 'errored', statusLabel: 'Errored', isRunning: false, durationLabel: '' });
  assert.match(html, /class="tool-call-status-label">Errored</);
  assert.doesNotMatch(html, /tool-call-duration/);
  const running = headerInner({ status: 'completed', statusLabel: 'Running', isRunning: true, durationLabel: '' });
  assert.match(running, /class="tool-call-status-label">Running</);
  assert.match(running, /status-dot status-dot--active/);
});

test('buildToolHeaderInner accepts trusted summary and duration render hooks without changing shared anatomy', () => {
  const html = toolCallUtils.buildToolHeaderInner({
    displayToolName: 'Read', summary: 'README.md', status: 'running',
    statusLabel: 'Running', isRunning: true, durationLabel: '0:07',
  }, {
    escapeHtml,
    renderSummary: (summary) => `<span class="custom-summary">${escapeHtml(summary)}</span>`,
    renderDuration: (duration) => `<span class="custom-duration" data-live="true">${escapeHtml(duration)}</span>`,
  });
  assert.match(html, /status-dot status-dot--active/);
  assert.match(html, /tool-call-name">Read/);
  assert.match(html, /custom-summary">README\.md/);
  assert.match(html, /tool-call-status-label">Running/);
  assert.match(html, /custom-duration" data-live="true">0:07/);
  assert.match(html, /tool-call-disclosure/);
});

test('phase 7: kvGrid renders three-column rows with mono-discipline labels', (t) => {
  const renderer = setupRenderer(t);
  const html = renderer.kvGrid({ file_path: 'notes.md', line: 42, write: true });
  assert.ok(html, 'expected non-empty grid markup');
  assert.match(html, /class="tool-kv-grid"/);
  /* Each scalar value gets its own row with label / value / meta cells. */
  assert.match(html, /class="tool-kv-row">[\s\S]*?tool-kv-label">file_path/);
  assert.match(html, /tool-kv-value">notes\.md/);
  assert.match(html, /tool-kv-value">42/);
  assert.match(html, /tool-kv-value">true/);
  /* Meta describes the value shape. */
  assert.match(html, /tool-kv-meta">8 chars/);
  assert.match(html, /tool-kv-meta">num/);
  assert.match(html, /tool-kv-meta">bool/);
});

test('phase 7: kvGrid stacks complex values as a code block under the row', (t) => {
  const renderer = setupRenderer(t);
  const html = renderer.kvGrid({
    nested: { a: 1, b: 2 },
    items: [1, 2, 3],
  });
  assert.match(html, /class="tool-kv-row tool-kv-row--block"/);
  assert.match(html, /class="tool-kv-pre">/);
  /* Object meta reports key count; array meta reports item count. */
  assert.match(html, /tool-kv-meta">2 keys/);
  assert.match(html, /tool-kv-meta">3 items/);
});

test('phase 7: kvGrid returns empty string for non-objects, arrays, and empty objects', (t) => {
  const renderer = setupRenderer(t);
  assert.equal(renderer.kvGrid(null), '');
  assert.equal(renderer.kvGrid(undefined), '');
  assert.equal(renderer.kvGrid('not an object'), '');
  assert.equal(renderer.kvGrid([1, 2, 3]), '');
  assert.equal(renderer.kvGrid({}), '');
});

test('phase 7: kvRow renders metadata for common value shapes', (t) => {
  const renderer = setupRenderer(t);
  for (const [value, meta] of [
    [null, 'null'], [undefined, ''], [true, 'bool'], [0, 'num'],
    ['', '0 chars'], ['a', '1 char'], ['hello', '5 chars'],
    [[], '0 items'], [['only'], '1 item'], [[1, 2, 3], '3 items'],
    [{}, '0 keys'], [{ a: 1 }, '1 key'], [{ a: 1, b: 2 }, '2 keys'],
  ]) {
    assert.match(renderer.kvRow('value', value), new RegExp(`tool-kv-meta">${meta.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}<`));
  }
});

test('phase 7: the mermaid shell header emits the status-dot and call-id data hook', (t) => {
  const renderer = setupRenderer(t);
  const html = renderer.renderToolShell({
    toolKind: 'mermaid_generate',
    callId: 'phase7_bash_call',
    displayToolName: 'Mermaid',
    summary: 'flowchart',
    status: 'completed',
    statusLabel: 'Completed',
    isRunning: false,
    durationLabel: '0.4s',
    defaultExpanded: false,
    metadata: {},
    outputText: 'graph TD\nA-->B',
  });
  assert.ok(html, 'shell renderer should produce markup for Mermaid');
  /* Quiet one-liner grammar: no uppercase "Tool" kicker; a leading status
   * dot opens the row and the success label is screen-reader-only. */
  assert.doesNotMatch(html, /tool-call-kicker/);
  assert.match(html, /class="status-dot status-dot--ok"/);
  assert.match(html, /class="tool-call-status-label sr-only">Completed</);
  assert.match(html, /class="tool-call-duration">0\.4s</);
  /* Header carries the call-id so the toggle handler can persist state. */
  assert.match(html, /data-call-id="phase7_bash_call"/);
  /* Disclosure chevron is present for the click affordance. */
  assert.match(html, /class="tool-call-disclosure inv-disclosure-chevron inv-disclosure-chevron--trailing"/);
});

test('phase 7: a running mermaid shell renders the active dot regardless of stored status', (t) => {
  const renderer = setupRenderer(t);
  const html = renderer.renderToolShell({
    toolKind: 'mermaid_generate',
    callId: 'phase7_bash_running',
    displayToolName: 'Mermaid',
    summary: 'flowchart',
    status: 'completed',
    statusLabel: 'Running',
    isRunning: true,
    durationLabel: '',
    defaultExpanded: true,
    metadata: {},
    outputText: '',
  });
  assert.ok(html);
  assert.match(html, /class="status-dot status-dot--active"/);
  assert.match(html, /class="tool-call-status-label">Running</);
});

test('the Read detail prefers canonical path and accepts legacy file_path', (t) => {
  const base = {
    toolKind: 'Read', callId: 'read-path', domToken: 'read-path-token',
    displayToolName: 'Read', summary: 'Read canonical.md', status: 'completed',
    statusLabel: 'Success', isRunning: false, durationLabel: '', defaultExpanded: true,
    metadata: {}, outputText: 'contents',
  };
  const canonical = detailBody(t, {
    ...base,
    input: { path: 'canonical.md', file_path: 'legacy.md' },
  });
  const legacy = detailBody(t, {
    ...base,
    input: { file_path: 'legacy.md' },
  });
  assert.match(canonical, /tool-call-output-meta">canonical\.md</);
  assert.match(legacy, /tool-call-output-meta">legacy\.md</);
});

test('Edit and Write details share the bare single-file diff presentation', (t) => {
  const base = {
    callId: 'call-edit', sessionId: 'session-a', displayToolName: 'Edit', summary: 'src/a.js',
    status: 'completed', statusLabel: 'Completed', isRunning: false, defaultExpanded: true,
    input: { path: 'src/a.js' }, outputText: '{"raw":true}',
    metadata: { diff: { diff_id: 'diff:live', additions: 1, deletions: 1, hunks: [{ oldStart: 1, newStart: 1, lines: ['-old', '+new'] }] } },
  };
  const edit = detailBody(t, { ...base, toolKind: 'Edit', toolName: 'edit_file' });
  const write = detailBody(t, { ...base, toolKind: 'Write', toolName: 'write_file' });
  for (const html of [edit, write]) {
    assert.match(html, /class="file-diff file-diff--bare"/);
    assert.match(html, /data-file-diff-materialized/);
    assert.match(html, /diff-line-remove/);
    assert.doesNotMatch(html, /file-diff-head|&quot;raw&quot;|diff-hunk-header/);
  }
});

test('B3: the monitor detail renders the rich-normalized panel byte-identically', (t) => {
  const html = detailBody(t, {
    toolKind: 'monitor',
    toolName: 'monitor',
    callId: 'call_monitor',
    summary: 'Monitoring',
    status: 'running',
    metadata: {
      monitor: {
        monitor_id: 'mon_1',
        description: 'Watching build output',
        state: 'running',
        persistent: true,
        timeout_ms: 30000,
        event_count: 2,
        dropped_event_count: 1,
        terminal_reason: '',
        exit_code: null,
        events: [
          { sequence: 1, stream: 'stdout', text: 'building...', timestamp: 't', elapsed_ms: 100 },
          { stream: 'stderr', text: 'warning: x' },
        ],
      },
    },
  });
  assert.ok(html, 'monitor shell should render');
  /* Pinned byte-for-byte against the pre-B3 (lean normalize) output. renderMonitorShell
   * now sources its monitor object from the rich renderer-monitor-tool-utils copy (the lean
   * duplicate was deleted); the rich copy must produce identical markup for every field the
   * shell reads. This is the regression gate for the previously-untested shell monitor path. */
  const expectedPanel = '<div class="tool-monitor-panel" data-monitor-state="running"><div class="tool-monitor-heading"><div class="tool-monitor-description">Watching build output</div><div class="tool-monitor-meta">running | timeout 30s | persistent | 2 events | 1 dropped</div></div><div class="tool-monitor-events"><div class="tool-monitor-event" data-monitor-stream="stdout"><span class="tool-monitor-event-stream">stdout</span><span class="tool-monitor-event-text">building...</span></div><div class="tool-monitor-event" data-monitor-stream="stderr"><span class="tool-monitor-event-stream">stderr</span><span class="tool-monitor-event-text">warning: x</span></div></div></div>';
  assert.ok(html.replace(/>\s+</g, '><').includes(expectedPanel), 'monitor panel markup must match the pre-B3 lean output');
});


/* Verification gate Wave 3: the `verify` verdict rides the tool-row header's
 * meta slot straight from the result metadata -- no second call. */
test('formatToolResultMeta renders a verify verdict and nothing for other tools', () => {
  const f = toolCallUtils.formatToolResultMeta;
  assert.equal(f('verify', {
    result_kind: 'verify', status: 'failed', action: 'gate',
    passed_count: 138, failed_count: 4, duration_ms: 21400, attempt: 2,
  }), 'Gate · Failed · 4 of 142 · 21.4s · attempt 2');
  assert.equal(f('verify', {
    result_kind: 'verify', status: 'passed', action: 'run', passed_count: 142, failed_count: 0, duration_ms: 21400,
  }), 'Passed · 142 · 21.4s');
  assert.equal(f('verify', { result_kind: 'verify', status: 'failed', action: 'run' }), 'Failed', 'no counts, no duration: still a verdict');
  assert.equal(f('verify', { result_kind: 'verify', status: 'skipped', action: 'gate', reason: 'already_running' }), 'Gate · Skipped · a run was in progress');
  assert.equal(f('verify', { result_kind: 'verify', status: 'skipped', action: 'gate', reason: 'no_gate_configured' }), 'Gate · Skipped');
  assert.equal(f('verify', { result_kind: 'verify', status: 'ok', action: 'list', configs: [] }), '', 'a listing has no verdict');
  assert.equal(f('verify', { result_kind: 'verify', status: 'failed', reason: 'config_not_found' }), 'Failed');
  assert.equal(f('verify', { result_kind: 'other', status: 'failed' }), '', 'foreign metadata is ignored');
  assert.equal(f('run_command', { result_kind: 'verify', status: 'failed' }), '', 'only the verify tool');
  assert.equal(f('verify', null), '');
});

test('buildToolHeaderInner shows the verify verdict in the meta slot, escaped', () => {
  const html = toolCallUtils.buildToolHeaderInner(
    { displayToolName: 'Verify', summary: 'Run the verification gate', status: 'completed', statusLabel: 'Completed', isRunning: false, durationLabel: '', secondaryMeta: 'Gate · Failed · 4 of 142 <b>' },
    { escapeHtml }
  );
  assert.match(html, /class="tool-call-meta">Gate · Failed · 4 of 142 &lt;b&gt;</);
});


// Dogfood B11: the shell tool stopped a command at its time limit
// (CMP-TOOL-0006 with timed_out). The row read Errored, like a crash.
test('a command stopped at its time limit reads as timed out, not errored', () => {
  const timedOut = { error_code: 'CMP-TOOL-0006', is_error: true, metadata: { timed_out: true, timeout_seconds: 10 } };
  assert.equal(toolCallUtils.statusForToolResult(timedOut), 'timed_out');
  assert.equal(toolCallUtils.getStatusLabel('timed_out'), 'Timed out');
  assert.equal(toolCallUtils.statusForToolResult({ ...timedOut, metadata: { timedOut: true } }), 'timed_out');
  // The same code without the flag is still an error; a stop keeps its word.
  assert.equal(toolCallUtils.statusForToolResult({ error_code: 'CMP-TOOL-0006', is_error: true }), 'errored');
  assert.equal(toolCallUtils.statusForToolResult({ ...timedOut, status: 'cancelled' }), 'cancelled');
  assert.equal(toolCallUtils.statusForToolResult({ ...timedOut, is_error: false }), 'completed');
});

test('a command detail stopped at its time limit says timed out from the sidecar casing', (t) => {
  const html = detailBody(t, {
    toolKind: 'Bash',
    toolName: 'run_command',
    callId: 'b11_bash_timeout',
    displayToolName: 'Bash',
    summary: 'ping -n 40 127.0.0.1',
    status: 'timed_out',
    statusLabel: 'Timed out',
    isRunning: false,
    durationLabel: '10.4s',
    defaultExpanded: true,
    input: { command: 'ping -n 40 127.0.0.1' },
    inputJson: '{"command":"ping -n 40 127.0.0.1"}',
    metadata: { timed_out: true, timeout_seconds: 10 },
    outputText: '',
  });
  assert.ok(html);
  assert.match(html, />timed out</);
});

// Dogfood HB-035 (B12): the B10 "(exit N)" text lived on a path the row
// header never used. The header label itself now names the exit status.
test('a command that exited non-zero is labelled with its exit status', () => {
  assert.equal(toolCallUtils.getResultStatusLabel('errored', { metadata: { exit_code: 1 } }), 'exit 1');
  assert.equal(toolCallUtils.getResultStatusLabel('error', { exit_code: 2, metadata: {} }), 'exit 2');
  assert.equal(toolCallUtils.getResultStatusLabel('errored', { metadata: { exitCode: 3 } }), 'exit 3');
  // No exit status, or a zero one, keeps the plain word; other states are untouched.
  assert.equal(toolCallUtils.getResultStatusLabel('errored', { metadata: {} }), 'Error');
  assert.equal(toolCallUtils.getResultStatusLabel('errored', { exit_code: null, metadata: { exit_code: 0 } }), 'Error');
  assert.equal(toolCallUtils.getResultStatusLabel('errored', null), 'Error');
  assert.equal(toolCallUtils.getResultStatusLabel('timed_out', { metadata: { exit_code: 1 } }), 'Timed out');
  assert.equal(toolCallUtils.getResultStatusLabel('completed', { metadata: { exit_code: 0 } }), 'Success');
});

test('a failed command row shows the command\'s last output line, not the JSON brace', () => {
  const output = (fields) => JSON.stringify({ command: 'pytest -q', exit_code: 1, ok: false, ...fields }, null, 2);
  const line = (outputText) => toolCallUtils.summarizeToolFailure({
    isError: true, status: 'errored', errorCode: 'CMP-TOOL-0008', outputText,
  });
  assert.equal(line(output({ stdout: '..F\n1 failed, 116 passed in 13.39s\n', stderr: '' })), '1 failed, 116 passed in 13.39s');
  assert.equal(line(output({ stdout: 'collected 3 items\n', stderr: 'Traceback\nValueError: bad row\n' })), 'ValueError: bad row');
  // Output that is not a whole JSON object never shows a bare brace.
  assert.equal(line('{\n  "command": "pytest -q",\n  "stdout": "..F'), '"command": "pytest -q",');
  assert.equal(line('{'), 'Tool failed');
  assert.equal(line('plain failure text\nmore'), 'plain failure text');
});

// B12 review: a Docker sandbox receipt keeps the exit status under execution,
// and the shell's truncation markers are not the command's last word.
test('a sandboxed command that exited non-zero is labelled too; a run the sandbox stopped is not', () => {
  const sandbox = (execution) => ({ metadata: { execution: { backend: 'docker', ...execution } } });
  assert.equal(toolCallUtils.getResultStatusLabel('errored', sandbox({ status: 'completed', exit_code: 2 })), 'exit 2');
  assert.equal(toolCallUtils.getResultStatusLabel('errored', sandbox({ status: 'failed', exit_code: 1 })), 'exit 1');
  assert.equal(toolCallUtils.getResultStatusLabel('errored', sandbox({ status: 'timed_out', exit_code: 137 })), 'Error');
  assert.equal(toolCallUtils.getResultStatusLabel('errored', sandbox({ status: 'cancelled', exit_code: 1 })), 'Error');
});

test('the failure line skips the tool\'s truncation markers', () => {
  const line = (fields) => toolCallUtils.summarizeToolFailure({
    isError: true, status: 'errored', errorCode: 'CMP-TOOL-0008',
    outputText: JSON.stringify({ command: 'pytest -q', exit_code: 1, ok: false, ...fields }, null, 2),
  });
  assert.equal(line({ stdout: 'FAILED tests/test_a.py::test_x\n...[truncated]', stderr: '' }), 'FAILED tests/test_a.py::test_x');
  assert.equal(
    line({ stdout: '', stderr: 'boom\n...[512 output bytes discarded after the bounded capture limit]' }),
    'boom',
  );
  // Nothing but a marker: fall through to the next stream, then to the plain fallback.
  assert.equal(line({ stderr: '...[truncated]', stdout: 'last real line\n' }), 'last real line');
});

test('python detail images with a trusted ref id open the image viewer; legacy images stay plain', (t) => {
  const html = detailBody(t, {
    toolKind: 'python_execute', toolName: 'python_execute', callId: 'py-1', status: 'completed', metadata: {}, inputJson: '{}',
    outputText: JSON.stringify({ images: ['file:///C:/legacy.png'] }),
    trustedAttachmentImages: [{ src: 'file:///C:/stored/chart.png', id: 'chart-1' }, { src: 'https://example.invalid/x.png', id: 'remote' }],
  });
  assert.equal((html.match(/data-image-viewer-open=/g) || []).length, 1);
  assert.match(html, /<button type="button" class="inv-artifact-figure-frame" data-image-viewer-open="tool" data-image-id="chart-1" data-session-id="" aria-label="View Python output image 2 of 2" title="View Python output image 2 of 2"><img class="inv-artifact-figure-image" src="file:\/\/\/C:\/stored\/chart\.png"/);
  assert.match(html, /<span class="inv-artifact-figure-frame"><img class="inv-artifact-figure-image" src="file:\/\/\/C:\/legacy\.png"/);
  assert.doesNotMatch(html, /example\.invalid/);
});

// Chat tool diff rows: status notes, real reasons, and the bare single file.
function diffRowDeps(extra) {
  const fileDiffBindings = require('../renderer/chat/renderer-file-diff-bindings');
  return {
    fileDiffView: require('../renderer/chat/renderer-file-diff-view'), fileDiffBindings,
    codeHighlight: require('../renderer/chat/renderer-code-highlight'),
    escapeHtml, actionButton: require('../renderer/inventory/action-button'),
    resolveExpanded: () => false, ...extra,
  };
}

test('diff rows note created and deleted files and give the real reason for a summary-only file', () => {
  const html = toolShellUtils.buildFileDiffRowsMarkup({ sessionId: 's', callId: 'c', metadata: { diffs: [
    { diff_id: 'd:new', path: 'src/new.js', status: 'created', additions: 2, deletions: 0, hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, lines: ['+a', '+b'] }] },
    { diff_id: 'd:gone', path: 'src/gone.js', status: 'deleted', additions: 0, deletions: 1, hunks: [{ oldStart: 1, oldLines: 1, newStart: 0, newLines: 0, lines: ['-a'] }] },
    { diff_id: 'd:bin', path: 'assets/logo.png', status: 'modified', truncated: true, truncation_reason: 'binary', hunks: [] },
  ] } }, diffRowDeps());
  assert.match(html, /file-diff-note">new file</);
  assert.match(html, /file-diff-note">deleted</);
  assert.match(html, /file-diff-truncated">binary file</);
  assert.doesNotMatch(html, /too large to show inline/);
  assert.equal((html.match(/file-diff-open--text/g) || []).length, 3, 'chat rows open with a word');
  assert.equal((html.match(/class="file-diff-head"/g) || []).length, 3);
});

test('bareSingle turns exactly one diff with hunks into the bare body; two diffs keep their rows', () => {
  const one = { diff_id: 'd:1', path: 'src/a.js', status: 'modified', additions: 1, deletions: 1, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-x', '+y'] }] };
  const bare = toolShellUtils.buildFileDiffRowsMarkup({ sessionId: 's', callId: 'c', metadata: { diff: one } }, diffRowDeps({ bareSingle: true }));
  assert.match(bare, /file-diff--bare/);
  assert.doesNotMatch(bare, /file-diff-head/);
  assert.match(bare, /Open diff in editor/);
  const plain = toolShellUtils.buildFileDiffRowsMarkup({ sessionId: 's', callId: 'c', metadata: { diff: one } }, diffRowDeps());
  assert.match(plain, /file-diff-head/);
  const two = toolShellUtils.buildFileDiffRowsMarkup({ sessionId: 's', callId: 'c', metadata: { diffs: [one, { ...one, diff_id: 'd:2', path: 'src/b.js' }] } }, diffRowDeps({ bareSingle: true }));
  assert.equal((two.match(/class="file-diff-head"/g) || []).length, 2);
  assert.doesNotMatch(two, /file-diff--bare/);
  const summary = toolShellUtils.buildFileDiffRowsMarkup({ sessionId: 's', callId: 'c', metadata: { diff: { diff_id: 'd:3', path: 'big.js', truncated: true, truncation_reason: 'line_limit', hunks: [] } } }, diffRowDeps({ bareSingle: true }));
  assert.match(summary, /file-diff-head/);
  assert.match(summary, /too long to show here/);
});
