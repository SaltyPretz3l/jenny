'use strict';

/**
 * services/backend/session-evidence-summary.js
 *
 * The bounded session evidence summary the app hands `/insight` (session
 * review 2026-12-15, finding C). The skill reviews the harness from what the
 * model can see, and by the time it runs most earlier tool results have been
 * trimmed or compacted to placeholders, so it missed its strongest evidence.
 * The app still holds every persisted tool row; this module reduces them to
 * one line of closed facts each.
 *
 * Bounded and redaction-free by construction: it copies no tool argument, no
 * tool output and no free text. Every value is a tool name, a number, a
 * boolean, a closed-vocabulary word, an error code, a short hex HEAD, or a
 * count parsed out of a known test-runner summary line.
 */

const MAX_TOOL_ROWS = 150;
const MAX_SUMMARY_CHARS = 16000;
const TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const ERROR_CODE_RE = /^[A-Z][A-Z0-9-]{2,40}$/;
const HEAD_RE = /^[0-9a-f]{7,64}$/;
// Only command runners print test summaries; other outputs are never scanned.
const TEST_RUNNER_TOOLS = new Set(['run_command', 'run_temp_script', 'python_execute', 'terminal_run']);
const EFFECTS = new Set(['none', 'committed', 'partial', 'unknown']);
const APPROVAL_STATES = new Set([
  'auto', 'pending', 'approved', 'denied', 'cancelled', 'always', 'once', 'expired',
]);
// Counts only, re-rendered from numbers: the matched text itself is never copied.
const SAFE_RUNNER_SUMMARY_RE = /\[run-node-tests-safe\] summary: (\d+) passed, (\d+) failed(?:, (\d+) infrastructure failed)?, (\d+) timed out/;
// Anchored at a line start so a long run of '=' cannot backtrack quadratically.
const PYTEST_SUMMARY_RE = /^=+ (?:(\d+) failed, )?(\d+) passed(?:, (\d+) skipped)?[^=\n]* in [\d.]+s/m;
const NODE_TEST_SUMMARY_RE = /# pass (\d+)\s*\n# fail (\d+)(?:\s*\n# cancelled \d+)?(?:\s*\n# skipped (\d+))?/;

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function safeToolName(value) {
  const name = String(value || '').trim();
  return TOOL_NAME_RE.test(name) ? name : 'tool';
}

function nonNegativeInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : null;
}

function testSummary(outputText) {
  const text = typeof outputText === 'string' ? outputText.slice(-20000) : '';
  let match = SAFE_RUNNER_SUMMARY_RE.exec(text);
  if (match) {
    const infra = match[3] ? `, ${match[3]} infra-failed` : '';
    return `tests: ${match[1]} files passed, ${match[2]} failed${infra}, ${match[4]} timed out`;
  }
  match = PYTEST_SUMMARY_RE.exec(text);
  if (match) {
    return `tests: ${match[2]} passed, ${match[1] || 0} failed, ${match[3] || 0} skipped (pytest)`;
  }
  match = NODE_TEST_SUMMARY_RE.exec(text);
  if (match) {
    return `tests: ${match[1]} passed, ${match[2]} failed, ${match[3] || 0} skipped (node --test)`;
  }
  return '';
}

function toolLine(index, row, callsById) {
  const result = row.tool_result;
  const metadata = plainObject(result.metadata) || {};
  const call = callsById.get(String(result.call_id || '')) || null;
  const parts = [`#${index}`, safeToolName(result.tool_name)];
  const refused = metadata.status === 'refused' && result.is_error !== true;
  parts.push(result.is_error === true ? 'error' : (refused ? 'refused' : 'ok'));
  const code = String(result.error_code || '').trim();
  if (result.is_error === true && ERROR_CODE_RE.test(code)) parts.push(code);
  const elapsed = nonNegativeInt(metadata.elapsed_ms) ?? nonNegativeInt(result.duration_ms);
  if (elapsed) parts.push(`${elapsed}ms`);
  if (EFFECTS.has(metadata.effects)) parts.push(`effects=${metadata.effects}`);
  const approval = String(call?.approval_state || result.approval_state || '').trim();
  if (APPROVAL_STATES.has(approval) && approval !== 'auto') parts.push(`approval=${approval}`);
  if (metadata.approval === 'approved') parts.push('card-approved');
  if (typeof metadata.workspace_changed === 'boolean') {
    parts.push(metadata.workspace_changed
      ? 'workspace-changes=observed(origin-unknown)'
      : 'workspace-changes=none');
  }
  if (typeof metadata.git_head_moved_to === 'string' && HEAD_RE.test(metadata.git_head_moved_to)) {
    parts.push(`git-head-moved-to=${metadata.git_head_moved_to}`);
  }
  if (metadata.scan_complete === false) {
    const searched = nonNegativeInt(metadata.candidate_files);
    const why = metadata.aborted_by_runtime_budget === true ? 'runtime-budget' : 'stopped';
    parts.push(`PARTIAL-SEARCH(${why}${searched === null ? '' : `, ${searched} files searched`})`);
  }
  const exitCode = Number(result.exit_code ?? metadata.exit_code);
  // Any non-zero integer, signal exits (-9) included.
  if (Number.isInteger(exitCode) && exitCode !== 0) parts.push(`exit=${exitCode}`);
  const tests = TEST_RUNNER_TOOLS.has(result.tool_name) ? testSummary(result.output_text) : '';
  if (tests) parts.push(tests);
  return parts.join(' ');
}

function compactionLines(message) {
  const records = Array.isArray(message.context_compactions)
    ? message.context_compactions
    : (plainObject(message.context_compacted) ? [message.context_compacted] : []);
  return records.filter(plainObject).map((record) => {
    const strategy = /^[a-z_-]{1,40}$/.test(String(record.strategy || '')) ? record.strategy : 'unknown';
    const dropped = nonNegativeInt(record.droppedMessages) ?? 0;
    const before = nonNegativeInt(record.tokensBefore) ?? 0;
    const after = nonNegativeInt(record.tokensAfter) ?? 0;
    return `context compacted (${strategy}): ${dropped} messages dropped, ${before} -> ${after} tokens`;
  });
}

/**
 * @param {Array<object>} messages - the session's persisted rows, oldest first.
 * @param {{ toolTrimMark?: string }} [options] - the cold-chat trim mark (a call id), if any.
 * @returns {string} the block text, or '' when the session has no tool rows.
 */
function buildSessionEvidenceSummary(messages, options = {}) {
  const rows = Array.isArray(messages) ? messages.filter(plainObject) : [];
  const callsById = new Map();
  for (const row of rows) {
    const call = plainObject(row.tool_call);
    if (call && call.call_id) callsById.set(String(call.call_id), call);
  }
  const isToolRow = (row) => Boolean(plainObject(row.tool_result)?.call_id);
  const total = rows.filter(isToolRow).length;
  if (!total) return '';
  // Lines are built only for the newest MAX_TOOL_ROWS rows: the retrospective is
  // about the work just done, and older rows' outputs are never scanned.
  const omitted = Math.max(0, total - MAX_TOOL_ROWS);
  const lines = [];
  let toolIndex = 0;
  let trimmedThrough = 0;
  const trimMark = typeof options.toolTrimMark === 'string' ? options.toolTrimMark : '';
  for (const row of rows) {
    if (toolIndex >= omitted) lines.push(...compactionLines(row));
    if (!isToolRow(row)) continue;
    toolIndex += 1;
    if (trimMark && String(row.tool_result.call_id) === trimMark) trimmedThrough = toolIndex;
    if (toolIndex > omitted) lines.push(toolLine(toolIndex, row, callsById));
  }
  const header = [
    '[Session evidence summary, assembled by the app for /insight]',
    `Every persisted tool result in this chat, one line each (${total} total). It holds facts only:`
    + ' no tool arguments or outputs. Results you cannot see in full above were trimmed or compacted'
    + ' from your context; these lines still describe them. "workspace-changes=observed" means files'
    + ' changed while the call ran, not that the call changed them.',
  ];
  if (trimmedThrough) {
    header.push(`As of the previous turn, tool outputs #1-#${trimmedThrough} were stubbed in your context`
      + ' (cold-chat trim); later trims are not recorded here.');
  }
  if (omitted) header.push(`The oldest ${omitted} tool rows are omitted.`);
  // Over the size bound, drop the oldest lines: the newest rows matter most.
  const headText = header.join('\n');
  const kept = [];
  let size = headText.length + 60;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    size += lines[index].length + 1;
    if (size > MAX_SUMMARY_CHARS) break;
    kept.unshift(lines[index]);
  }
  const cut = kept.length < lines.length
    ? [`... (${lines.length - kept.length} older lines cut at the size bound)`]
    : [];
  return [headText, '', ...cut, ...kept].join('\n');
}

module.exports = {
  buildSessionEvidenceSummary,
  MAX_TOOL_ROWS,
  MAX_SUMMARY_CHARS,
};
