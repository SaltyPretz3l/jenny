/* renderer/chat/tool-call-status.js owns the tool-call status vocabulary:
 * the status words and their labels, how a tool_result payload maps to a row
 * status and outcome, the shell exit-code and time-out readers, the collapsed
 * header's one-line failure text, the severity / status-dot palette, and the
 * fixed-word row labels (createToolRowLabels: browser, scheduled checks, data files), and the tool row header
 * model (toolRowHeaderModel, row 249).
 * Loaded before tool-call-utils.js, which binds it at factory time (its i18n
 * reader and label clip) and re-exports it so consumers keep calling
 * toolCallUtils.normalizeToolStatus and related APIs. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
    return;
  }
  root.toolCallStatus = api;
  root.toolRowHeaderModel = api.toolRowHeaderModel;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function createToolCallStatus(deps) {
    const { normalizeString, jt, clipLabel } = deps || {};
    if (typeof normalizeString !== 'function' || typeof jt !== 'function' || typeof clipLabel !== 'function') {
      throw new TypeError('normalizeString, jt and clipLabel must be functions');
    }

    const DENIED_TOOL_CODES = new Set([
      'CMP-TOOL-0001',
      'CMP-TOOL-0007',
      'CMP-TOOL-0017',
      'CMP-TOOL-0039',
      'CMP-APPROVAL-REJECTED',
    ]);

    const COMMAND_BLOCKED_CODE = 'CMP-TOOL-0007';
    // Calls that never failed on their own: the user's Stop ("aborted by user
    // cancellation", F3) and a batched call the approval window dropped before it
    // ran, which the model re-issues (F16). Both read Cancelled, not Error.
    const NOT_RUN_TOOL_CODES = new Set(['CMP-TOOL-0041', 'CMP-TOOL-0042']);

    // The sidecar's shell tool reports exit_code (wire casing); exitCode is the
    // older Electron-run shape. Either names the command's own exit status.
    function readToolExitCode(metadata) {
      const m = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
      const raw = m.exitCode != null ? m.exitCode : (m.exit_code != null ? m.exit_code : readSandboxExitCode(m.execution));
      const code = raw != null ? Number(raw) : NaN;
      return Number.isInteger(code) ? code : null;
    }

    // A Docker sandbox receipt carries the command's exit status under
    // execution; a run the sandbox itself stopped has no exit status to show.
    const SANDBOX_NO_EXIT_STATUSES = new Set(['timed_out', 'cancelled', 'interrupted', 'output_limit', 'running', 'preparing']);
    function readSandboxExitCode(execution) {
      if (!execution || typeof execution !== 'object' || Array.isArray(execution)) return null;
      if (SANDBOX_NO_EXIT_STATUSES.has(normalizeString(execution.status).toLowerCase())) return null;
      return execution.exit_code ?? execution.exitCode ?? null;
    }

    // The shell tool stopped the command at its time limit (sidecar timed_out,
    // older Electron-run timedOut, a Docker sandbox receipt's status); the row reads
    // Timed out, not Errored.
    function readToolTimedOut(metadata) {
      const m = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
      return m.timed_out === true || m.timedOut === true || normalizeString(m.execution?.status).toLowerCase() === 'timed_out';
    }

    const GRANULAR_TOOL_STATUSES = new Set([
      'denied', 'cancelled', 'blocked', 'timed_out', 'interrupted', 'abandoned',
    ]);

    const FILE_OPERATION_NON_TERMINAL_STATUSES = new Set([
      'running', 'executing', 'requested', 'approved', 'awaiting_approval',
    ]);

    // No row opens itself. A call waiting on the user is in the permission dock and on the steady
    // line (row 206 C11); finished rows, failures included, stay collapsed like every other tool
    // row: the status label and severity tint already flag them, and a self-opening row reflows
    // the transcript under the reader.
    const TOOL_AUTO_EXPAND_STATUSES = new Set();

    const TOOL_STATUS_SEVERITY = Object.freeze({
      errored: 'danger',
      timed_out: 'caution',
      interrupted: 'caution',
      abandoned: 'caution',
      denied: 'calm',
      cancelled: 'calm',
      blocked: 'calm',
    });

    /**
     * Status label for display.
     */
    function getStatusLabel(status) {
      switch (status) {
        case 'requested': return jt('chat.toolCall.requested', 'Requested');
        case 'awaiting_approval':
        case 'pending_approval': return jt('chat.toolCall.awaitingApproval', 'Awaiting approval');
        case 'approved': return jt('chat.toolCall.approved', 'Approved');
        case 'running': return jt('chat.toolCall.running', 'Running');
        case 'completed': return jt('chat.toolCall.success', 'Success');
        case 'errored':
        case 'error': return jt('chat.toolCall.error', 'Error');
        case 'denied': return jt('chat.toolCall.denied', 'Denied');
        case 'blocked': return jt('chat.toolCall.blocked', 'Blocked');
        case 'timed_out': return jt('chat.toolCall.timedOut', 'Timed out');
        case 'cancelled': return jt('chat.toolCall.cancelled', 'Cancelled');
        case 'abandoned': return jt('chat.toolCall.noResult', 'No result');
        case 'interrupted': return jt('chat.toolCall.interrupted', 'Interrupted');
        default: return status || jt('chat.toolCall.unknown', 'Unknown');
      }
    }

    // A command that ran and exited non-zero reports its own result: the row
    // reads "exit N", not Error (dogfood HB-035). `result` is the tool_result
    // payload or its metadata; either may carry the exit code.
    function getResultStatusLabel(status, result) {
      const normalized = normalizeToolStatus(status);
      // Row 87: a Jenny-chat rule refused the call before any card (metadata.rule_denied from the backend).
      if (normalized === 'denied' && result && result.metadata && result.metadata.rule_denied === true) {
        return jt('chat.toolCall.ruleDenied', 'Blocked by your rule');
      }
      if (normalized === 'errored') {
        const r = result && typeof result === 'object' && !Array.isArray(result) ? result : {};
        const exitCode = readToolExitCode(r.metadata) ?? readToolExitCode(r);
        if (exitCode != null && exitCode !== 0) {
          return jt('chat.toolShell.exitCode', 'exit {code}', { code: exitCode });
        }
      }
      return getStatusLabel(normalized === 'errored' ? 'errored' : status);
    }

    function normalizeToolStatus(value) {
      const status = normalizeString(value).toLowerCase();
      if (!status) return 'requested';
      if (status === 'pending_approval') return 'awaiting_approval';
      if (status === 'error') return 'errored';
      if (status === 'timeout') return 'timed_out';
      if (status === 'preempted') return 'cancelled';
      return status;
    }

    function isFileOperationSettledStatus(status) {
      return !FILE_OPERATION_NON_TERMINAL_STATUSES.has(normalizeToolStatus(status));
    }

    function classifyToolResultOutcome(payload) {
      const p = payload && typeof payload === 'object' ? payload : {};
      const code = normalizeString(p.error_code).toUpperCase();
      const status = normalizeToolStatus(p.status || p.state || p.terminal_status || p.approval_state);
      if (DENIED_TOOL_CODES.has(code) || NOT_RUN_TOOL_CODES.has(code)
        || status === 'denied' || status === 'cancelled' || status === 'blocked') {
        return 'stopped';
      }
      if (status === 'timed_out' || status === 'interrupted' || status === 'abandoned') {
        return 'interrupted';
      }
      return 'failure';
    }

    // The sidecar's per-chat budget guidance (tool_loop._quota_block_guidance);
    // "session's" is the wording rows persisted before TR-008 carry.
    const SESSION_TOOL_BUDGET_TEXT_RE = /(?:chat|session)'s tool budget \(\d+/u;

    /* TR-008: a call the per-chat tool budget refused (CMP-TOOL-0013 is shared
     * with the per-turn caps, so the quota scope or the guidance text decides). */
    function isSessionToolBudgetBlock(result) {
      const r = result && typeof result === 'object' ? result : {};
      if (normalizeString(r.errorCode).toUpperCase() !== 'CMP-TOOL-0013') return false;
      const metadata = r.metadata && typeof r.metadata === 'object' ? r.metadata : {};
      return metadata.quota_scope === 'session_tool_budget'
        || SESSION_TOOL_BUDGET_TEXT_RE.test(String(r.outputText || ''));
    }

    const JSON_OPENER_RE = /^[{[]$/u;
    // "...[truncated]" and the capture-limit note are the tool's markers, not output.
    const TRUNCATION_MARKER_RE = /^\.\.\.\[[^\]]*\]$/u;

    // The shell tool's output is a JSON object, so its first line is "{". The
    // line worth showing is the command's own last word: the tool's message,
    // else the last line of stderr, else of stdout (dogfood HB-035).
    function commandFailureLine(outputText) {
      const text = String(outputText || '').trim();
      if (!text.startsWith('{')) return '';
      let parsed;
      try { parsed = JSON.parse(text); } catch (_error) { return ''; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
      // Row 145 C8: a Team command's result has no `command` key; its words are the exit (or the time limit), never its raw first line.
      if (!('command' in parsed)) {
        if (parsed.timed_out === true) return jt('chat.toolCall.commandTimedOut', 'timed out');
        return Number.isInteger(parsed.exit_code) ? jt('chat.toolCall.commandFailedExit', 'failed, exit {code}', { code: parsed.exit_code }) : '';
      }
      for (const key of ['message', 'stderr', 'stdout']) {
        const lines = String(typeof parsed[key] === 'string' ? parsed[key] : '').split(/\r?\n/u)
          .map((line) => line.trim()).filter((line) => line && !TRUNCATION_MARKER_RE.test(line));
        if (lines.length) return lines[lines.length - 1];
      }
      return '';
    }

    /**
     * One bounded line of a failed call's own failure text for the collapsed
     * header, so the reason a row went red is in the DOM (find-in-page, the
     * accessibility tree) before the reader opens it. Mirrors the detail body's
     * precedence: the tool's output first, then the result summary. Only a
     * genuine failure gets a line; denied / cancelled / timed-out rows already
     * say so in their status word.
     */
    function summarizeToolFailure(result) {
      const r = result && typeof result === 'object' ? result : {};
      if (r.isError !== true) return '';
      if (classifyToolResultOutcome({ error_code: r.errorCode, is_error: true, status: r.status }) !== 'failure') {
        return '';
      }
      if (r.errorCode === 'CMP-TOOL-0047') {
        return /^The PDF reading add-on is installed/u.test(String(r.outputText || '').trim())
          ? jt('chat.toolCall.pdfAddonLoadFailed', 'PDF reading add-on could not be loaded')
          : jt('chat.toolCall.pdfAddonMissing', 'PDF reading add-on not installed');
      }
      if (isSessionToolBudgetBlock(r)) {
        return jt('chat.toolCall.sessionToolBudgetUsed', 'This chat used its tool budget. Start a new chat to keep working.');
      }
      const firstOutputLine = commandFailureLine(r.outputText) || String(r.outputText || '').split(/\r?\n/u)
        .map((line) => line.trim()).find((line) => line && !JSON_OPENER_RE.test(line)) || '';
      const text = (firstOutputLine || normalizeString(r.resultSummary) || jt('chat.toolCall.toolFailed', 'Tool failed'))
        .replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/gu, ' ').trim();
      return clipLabel(text);
    }

    function statusForToolResult(payload) {
      const p = payload && typeof payload === 'object' ? payload : {};
      const status = normalizeToolStatus(p.status || p.state || p.terminal_status || p.approval_state);
      if (GRANULAR_TOOL_STATUSES.has(status)) return status;
      // An approved terminal command that was then refused (its folder changed, no free terminal) never ran.
      if (p.metadata?.result_kind === 'terminal_run' && p.metadata.status === 'refused') return 'blocked';
      if (p.is_error !== true && p.result_is_error !== true) return 'completed';
      const outcome = classifyToolResultOutcome(p);
      // A guard refused the command before it ran; nobody denied anything.
      if (normalizeString(p.error_code).toUpperCase() === COMMAND_BLOCKED_CODE) return 'blocked';
      if (outcome === 'failure' && readToolTimedOut(p.metadata)) return 'timed_out';
      if (NOT_RUN_TOOL_CODES.has(normalizeString(p.error_code).toUpperCase())) return 'cancelled';
      if (outcome === 'stopped') return 'denied';
      if (outcome === 'interrupted') return 'interrupted';
      return 'errored';
    }

    function getToolStatusSeverity(status) {
      return TOOL_STATUS_SEVERITY[normalizeToolStatus(status)] || '';
    }

    // Transcript view 'everything' opens every tool card by default; the other
    // views keep the status rule (approval rows still open in 'answers').
    function shouldAutoExpandToolDetails(status, { transcriptView = '' } = {}) {
      if (transcriptView === 'everything') return true;
      return TOOL_AUTO_EXPAND_STATUSES.has(normalizeToolStatus(status));
    }

    /*
     * Map a tool-call status to a foundation .status-dot--* tone modifier.
     * Shared by the compact shell renderer and the generic transcript path
     * so both header treatments agree on a single dot palette.
     */
    function statusToneFor(status, isRunning) {
      if (isRunning) return 'active';
      if (!normalizeString(status)) return 'muted';
      switch (normalizeToolStatus(status)) {
        case 'completed':
        case 'approved': return 'ok';
        case 'errored': return 'error';
        case 'timed_out':
        case 'interrupted':
        case 'abandoned': return 'warn';
        case 'denied':
        case 'cancelled':
        case 'blocked': return 'muted';
        case 'awaiting_approval':
        case 'requested': return 'pending';
        default: return 'muted';
      }
    }

    return {
      readToolExitCode, readToolTimedOut, getStatusLabel, getResultStatusLabel, normalizeToolStatus,
      isFileOperationSettledStatus, classifyToolResultOutcome, isSessionToolBudgetBlock, summarizeToolFailure,
      statusForToolResult, getToolStatusSeverity, shouldAutoExpandToolDetails, statusToneFor,
    };
  }

  // Fixed-word transcript labels: the words come from an action enum or a count; the only model text shown is a file name.
  function createToolRowLabels(deps) {
    const { jt, jtn, normalizeString, clipLabel, showInvisible, getToolDisplayName, getToolRowDisplayName } = deps || {};
    if ([jt, jtn, normalizeString, clipLabel, showInvisible, getToolDisplayName, getToolRowDisplayName].some((fn) => typeof fn !== 'function')) {
      throw new TypeError('tool-row-labels dependencies must be functions');
    }

    // The action enum alone picks the words: every other input field can hold untrusted page text.
    function browserRowLabel(action) {
      switch (action) {
        case 'navigate': return jt('browserUse.row.navigate', 'Opened a page');
        case 'read': return jt('browserUse.row.read', 'Read the page');
        case 'find': return jt('browserUse.row.find', 'Searched the page');
        case 'click': return jt('browserUse.row.click', 'Clicked');
        case 'type': return jt('browserUse.row.type', 'Typed');
        case 'select': return jt('browserUse.row.select', 'Chose an option');
        case 'scroll': return jt('browserUse.row.scroll', 'Scrolled');
        case 'press': return jt('browserUse.row.press', 'Pressed a key');
        case 'screenshot': return jt('browserUse.row.screenshot', 'Looked at the page');
        case 'wait': return jt('browserUse.row.wait', 'Watched the page');
        default: return getToolDisplayName('browser');
      }
    }

    function scheduleChangeLabel(action) { // Row 215: fixed words chosen by the action enum alone, never model text.
      switch (action) {
        case 'create': return jt('chat.toolCall.scheduleAdded', 'Added a check');
        case 'update': return jt('chat.toolCall.scheduleChanged', 'Changed a check');
        case 'enable': return jt('chat.toolCall.scheduleTurnedOn', 'Turned a check on');
        case 'disable': return jt('chat.toolCall.scheduleTurnedOff', 'Turned a check off');
        case 'cancel': return jt('chat.toolCall.scheduleDeleted', 'Deleted a check');
        default: return getToolRowDisplayName('schedule_change');
      }
    }

    // Row 238: one file reads as its name (a glob keeps its pattern), several as a count.
    // A model-written name shows hidden and direction characters as markers, as a command preview does.
    function dataFilesSubject(paths) {
      const list = (Array.isArray(paths) ? paths : []).filter((entry) => typeof entry === 'string').map(normalizeString).filter(Boolean);
      if (list.length === 1) return clipLabel(showInvisible(list[0].split(/[\\/]/).pop() || list[0]), 120);
      return list.length ? jtn('chat.toolCall.dataFiles', list.length, null, '1 data file', '{count} data files') : '';
    }

    // "Inspect sales.parquet", "Query 3 data files"; the row count is the header's result meta (datasetResultMeta).
    function datasetRowLabel(toolName, input) {
      if (toolName === 'dataset_inspect') {
        const subject = dataFilesSubject(input.paths);
        return subject ? jt('chat.toolCall.inspectData', 'Inspect {subject}', { subject }) : jt('chat.toolCall.inspectDataFiles', 'Inspect data files');
      }
      const subject = dataFilesSubject((Array.isArray(input.sources) ? input.sources : []).map((source) => source?.path));
      return subject ? jt('chat.toolCall.queryData', 'Query {subject}', { subject }) : jt('chat.toolCall.queryDataFiles', 'Query data files');
    }

    // "42 rows" or "first 50 rows" from a dataset_query result's count-only metadata; '' for anything else.
    function datasetResultMeta(meta) {
      const rows = meta?.row_count;
      if (meta?.result_kind !== 'dataset' || !Number.isSafeInteger(rows) || rows < 0) return '';
      return meta.truncated === true
        ? jtn('chat.toolCall.dataFirstRows', rows, null, 'first row', 'first {count} rows')
        : jtn('chat.toolCall.dataRows', rows, null, '1 row', '{count} rows');
    }

    return { browserRowLabel, scheduleChangeLabel, datasetRowLabel, datasetResultMeta };
  }

  /* Row 249: the tool row header model (what one tool step's header says, as data), shared by Local Chat's tool rows
   * (renderer-turn-row-tool-render-utils.js) and Team Project Chat's step lines (renderer-team-turn-steps.js), both
   * drawing through tool-call-utils.js `buildToolHeaderInner`; plus call/result pairing (orphans stay unpaired), the
   * CMP-LOOP-0016 retried-slip rule and the live-turn guard. Pure and zero-DOM; global toolRowHeaderModel. An
   * exit_plan_mode call with a plan document has no header (its plan card owns it): the model is null. */
  function createToolRowHeaderModel() {

    const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
    const norm = (value) => String(value || '').trim();
    const plain = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : null);
    // Resolved per call: index.html loads these before or after this file, and tests install globals late.
    const lazy = (name, path) => () => (typeof globalThis !== 'undefined' && globalThis[name])
      || (typeof require === 'function' ? (() => { try { return require(path); } catch (_error) { return null; } })() : null);
    const sharedToolCallUtils = lazy('toolCallUtils', './tool-call-utils');
    const elapsedClock = lazy('rendererTurnElapsedClock', './renderer-turn-elapsed-clock');
    const testSummary = lazy('rendererToolTestSummary', './renderer-tool-test-summary');
    const computerStepDisplay = lazy('rendererComputerStepDisplay', './renderer-computer-step-display');

    // Call verdicts a completed result does not overwrite.
    const TERMINAL_VERDICTS = new Set(['denied', 'cancelled', 'blocked', 'timed_out', 'abandoned']);

    // One tool call = one row. Pair each tool_call row with the first tool_result row (of `resultCandidates`) that shares
    // its call id; the paired result is consumed. A result with no call row stays an orphan (its own standalone row).
    function pairToolResultRows(sourceRows, resultCandidates = sourceRows) {
      const pairedResultRowByCallRow = new Map();
      const consumedResultRows = new Set();
      const resultRowByCallId = new Map();
      const callIdOf = (row) => norm(row && (row.tool_call_id || (row.payload && row.payload.tool_call_id)));
      for (const row of resultCandidates) {
        if (norm(row && row.kind) !== 'tool_result') continue;
        const callId = callIdOf(row);
        if (callId && !resultRowByCallId.has(callId)) resultRowByCallId.set(callId, row);
      }
      if (resultRowByCallId.size) {
        for (const row of sourceRows) {
          if (norm(row && row.kind) !== 'tool_call') continue;
          const callId = callIdOf(row);
          const resultRow = callId ? resultRowByCallId.get(callId) : null;
          if (resultRow && !consumedResultRows.has(resultRow)) {
            pairedResultRowByCallRow.set(row, resultRow);
            consumedResultRows.add(resultRow);
          }
        }
      }
      return { pairedResultRowByCallRow, consumedResultRows };
    }

    // A CMP-LOOP-0016 slip (a tool_result row) is retried when a call of the same tool issued after it in the
    // turn, on the same path or command when both name one, succeeded. A parallel sibling never counts.
    const toolTarget = (payload) => {
      let input = payload.input;
      if (!input && typeof payload.input_json === 'string') {
        try { input = JSON.parse(payload.input_json); } catch (_error) { input = null; }
      }
      return input && typeof input === 'object' ? String(input.path || input.file_path || input.command || '') : '';
    };
    const LOOP_SLIP = 'CMP-LOOP-0016';
    const isValidationSlip = (row) => Boolean(row && row.kind === 'tool_result' && row.payload && row.payload.is_error === true && row.payload.error_code === LOOP_SLIP);
    // `index` (optional, built once per read by the caller): Map(call id -> { callRow, resultRow, at }), the first call row, the first result row and its position in `rows`.
    function isRetriedValidationSlip(rows, slip, index) {
      const p = slip && slip.payload;
      if (!p || p.is_error !== true || p.error_code !== LOOP_SLIP || !p.tool_name || !Array.isArray(rows)) return false;
      const idOf = (row) => row.tool_call_id || row.payload.tool_call_id;
      const isCall = (row) => row && row.payload && /^tool_(call|step)$/.test(row.kind);
      const mine = index && index.get(idOf(slip));
      const slipCall = index ? mine && mine.callRow : rows.find((row) => isCall(row) && idOf(row) === idOf(slip));
      const target = slipCall ? toolTarget(slipCall.payload) : '';
      for (let i = (mine && mine.resultRow === slip ? mine.at : rows.indexOf(slip)) + 1; i > 0 && i < rows.length; i += 1) {
        const row = rows[i];
        if (!isCall(row) || row.turn_id !== slip.turn_id || row.payload.tool_name !== p.tool_name) continue;
        const next = toolTarget(row.payload);
        if (target && next && next !== target) continue;
        const done = index ? (index.get(idOf(row)) || {}).resultRow : rows.find((entry) => entry && entry.payload && entry.kind === 'tool_result' && idOf(entry) === idOf(row));
        return Boolean(done && done.payload.is_error !== true);
      }
      return false;
    }

    // While a turn runs, a tool_call row the projector sealed `interrupted` (no result yet) is running. A copy when
    // anything changes, else the same array.
    function guardLiveToolRows(rows, live) {
      const list = Array.isArray(rows) ? rows : [];
      if (!live) return list;
      let changed = false;
      const out = list.map((row) => {
        const payload = plain(row && row.payload);
        if (!row || row.kind !== 'tool_call' || !payload || payload.state !== 'interrupted') return row;
        changed = true;
        return { ...row, payload: { ...payload, state: 'running' } };
      });
      return changed ? out : list;
    }

    function parseInput(payload) {
      if (plain(payload.input)) return payload.input;
      const inputJson = String(payload.input_json || '').trim();
      if (!inputJson.startsWith('{')) return null;
      try { return JSON.parse(inputJson); } catch (_error) { return null; }
    }

    /**
     * The header model of one projected tool_call (or tool_step) row, or null when its plan card owns it.
     * `options`: the row list's render options (pairedToolResultRow, messageById, turnRows, siblingRows).
     * `deps` (all optional): toolCallUtils, normalizeId, formatDurationMs, getNow, readApprovalCardState(row, callId, options).
     */
    function resolveToolCallHeaderModel(row, messages, options, deps) {
      const o = options || {};
      const d = deps || {};
      const tcu = d.toolCallUtils || sharedToolCallUtils();
      const normalizeId = typeof d.normalizeId === 'function' ? d.normalizeId : norm;
      const payload = plain(row && row.payload) || {};
      const callId = tcu.resolveProjectedRowCallId(row);
      const rawToolName = normalizeId(payload.tool_name);
      const toolName = String(payload.tool_name || jt('chat.toolRow.toolCall', 'Tool call'));
      if (tcu.hasPlanDocumentForTool(toolName, callId, messages)) return null;
      const pairedResultRow = plain(o.pairedToolResultRow);
      const resultPayload = plain(pairedResultRow && pairedResultRow.payload);
      const resultMessageId = normalizeId(pairedResultRow && pairedResultRow.primary_message_id);
      const resultMessage = resultMessageId
        ? (o.messageById?.get?.(resultMessageId) || (Array.isArray(messages) ? messages.find((m) => normalizeId(m?.id) === resultMessageId) : null))
        : null;
      const canonicalResult = plain(resultMessage?.tool_result);
      const summaryInput = parseInput(payload);
      // A tool whose row names what happened puts the words in its result metadata; the call's input alone cannot say them.
      const resultRowSummary = String(canonicalResult?.metadata?.row_summary || resultPayload?.metadata?.row_summary || '').trim();
      const rowSummary = resultRowSummary || tcu.formatToolCallSummary(toolName, summaryInput);
      const pathTarget = tcu.getToolPathTarget(toolName, summaryInput);
      const primaryPath = pathTarget ? String(pathTarget.path || '') : '';
      let status = normalizeId(payload.state || payload.status || 'requested');
      let isError = false;
      let durationLabel = '';
      if (resultPayload) {
        isError = resultPayload.is_error === true || resultPayload.result_is_error === true;
        const callState = normalizeId(payload.state || payload.status).toLowerCase();
        const resultStatus = tcu.statusForToolResult(resultPayload);
        status = resultStatus === 'completed' && TERMINAL_VERDICTS.has(callState) ? callState : resultStatus;
        durationLabel = (typeof d.formatDurationMs === 'function' ? d.formatDurationMs : tcu.formatToolDurationMs)(resultPayload.duration_ms);
      }
      const statusKey = String(status || '').toLowerCase();
      // A retried slip reads superseded (warn), not failed; its error text stays in the details.
      const shownStatus = isRetriedValidationSlip(o.turnRows?.length ? o.turnRows : o.siblingRows, pairedResultRow, o.slipIndex) ? 'abandoned' : status;
      // The header says Paused or Withdrawn, muted, when the runtime no longer waits on the approval (display only).
      const approvalCardState = (statusKey === 'awaiting_approval' || statusKey === 'pending_approval') && typeof d.readApprovalCardState === 'function'
        ? d.readApprovalCardState(row, callId, o) : null;
      const headerStatus = { paused: 'paused', inactive: 'withdrawn' }[approvalCardState && approvalCardState.state] || shownStatus;
      const isRunning = statusKey === 'running' || statusKey === 'executing';
      // Live per-tool elapsed while the call executes and no result settled it (the transcript clock ticks it in place).
      const startedAtMs = Number(payload.running_started_at_ms);
      const now = typeof d.getNow === 'function' ? d.getNow() : Date.now();
      const formatElapsed = elapsedClock()?.formatElapsedLabel;
      const liveElapsed = !resultPayload && isRunning && Number.isFinite(startedAtMs) && startedAtMs > 0
        ? { startedAtMs, label: typeof formatElapsed === 'function' ? formatElapsed(Math.max(0, now - startedAtMs)) : '' } : null;
      // The stored result message holds the full metadata; the projected row keeps a bounded subset, so it refines the message's.
      const rowMetadata = plain(resultPayload?.metadata);
      const messageMetadata = plain(canonicalResult?.metadata);
      const metadata = rowMetadata && messageMetadata ? { ...messageMetadata, ...rowMetadata } : (rowMetadata || messageMetadata || {});
      const errorCode = String(resultPayload && resultPayload.error_code || '');
      const outputText = String(resultPayload && resultPayload.output_text || '');
      const resultSummary = String(resultPayload && (resultPayload.result_summary || resultPayload.summary) || '');
      const toolKind = tcu.normalizeToolKind(toolName);
      const rowName = tcu.getToolRowDisplayName || tcu.getToolDisplayName;
      const displayToolName = rowName(toolName, payload.tool_display_name, isRunning);
      const isFileOperation = /^(Write|Edit|Move)$/.test(toolKind);
      const computerStep = normalizeId(toolName) === 'computer' && !isError ? computerStepDisplay()?.computerStepDisplay?.(metadata) : null;
      const failureSummary = isError
        ? tcu.summarizeToolFailure({ isError: true, status, errorCode, outputText, resultSummary, metadata })
        : (computerStep?.failureSummary || '');
      return {
        callId, rawToolName, toolName, toolKind, displayToolName, summaryInput, rowSummary, pathTarget, primaryPath,
        status, statusKey, shownStatus, headerStatus, isError, isRunning, isFileOperation,
        tone: computerStep?.tone, icon: tcu.getToolIcon(toolName),
        lineCounts: tcu.getToolLineCounts(toolName, metadata, status, isError),
        statusLabel: headerStatus === 'paused' ? jt('approval.block.paused', 'Paused')
          : (headerStatus === 'withdrawn' ? jt('chat.toolCall.withdrawn', 'Withdrawn')
            : tcu.getResultStatusLabel(normalizeId(status).toLowerCase(), { exit_code: resultPayload?.exit_code, metadata })),
        failureSummary, durationLabel, liveElapsed,
        secondaryMeta: testSummary()?.headerMeta?.(toolName, metadata) || tcu.formatToolResultMeta(toolName, metadata),
        metadata, errorCode, outputText, resultSummary, resultPayload, canonicalResult, payload,
        rowClassName: ['tool-call-row', 'tool-call-row--minimal'].join(' ') + (isFileOperation // tokens joined: a spaced literal reads as prose to the i18n ledger
          ? ' tool-call-file-operation' + (isRunning ? ' tool-call-file-composing' : (tcu.isFileOperationSettledStatus(status) ? ' tool-call-file-settled' : '')) : ''),
      };
    }

    // One step as the tool-run summarizer's member (tool-run-utils.js summarizeToolRun), for Local's run summarizer and
    // Team's step lines. The status, error and start time are the caller's (Local reads them off the row's open tag).
    function runMemberOf({ toolName, payload, status, isError, metadata, durationMs, startedAtMs }, tcu) {
      return {
        tool: toolName, toolLabel: tcu.getToolDisplayName(toolName, payload.tool_display_name), status, isError,
        // The file an edit wrote, so a run counts files; other steps carry none.
        ...(/^(Edit|Write)$/.test(tcu.normalizeToolKind(toolName)) ? { path: String(parseInput(payload)?.file_path || parseInput(payload)?.path || '') } : {}),
        lines: tcu.toolRunMemberLines(toolName, status, isError, tcu.getToolLineCounts(toolName, metadata, status, isError)),
        durationMs: Number(durationMs) || 0,
        // The command itself ran out of time: unlike an approval card nobody answered, it ran.
        ran: tcu.readToolTimedOut(metadata),
        label: tcu.formatToolCallSummary(toolName, parseInput(payload), { live: true }),
        startedAtMs,
      };
    }

    /**
     * The header's words with its path taken apart: { summaryText, path, pathTakenOut, words, hasSummary }.
     * `path` is the path the header shows beside the words ('' when none): the summary named it, or a search
     * names a pattern and its directory rides beside. `words` is what the summary span says once the path is
     * out (the verb drops: "Read a.rs lines 1-9" reads "lines 1-9"). `hasSummary`: the summary is not the name.
     */
    function summaryPartsOf(model) {
      const summary = String(model.rowSummary || '');
      const path = String(model.primaryPath || '');
      const name = String(model.displayToolName || '');
      let summaryText = summary;
      let shown = '';
      let pathTakenOut = false;
      if (path) {
        const index = summary.indexOf(path);
        if (index === -1) shown = model.pathTarget && model.pathTarget.appendChip ? path : '';
        else {
          summaryText = (summary.slice(0, index) + ' ' + summary.slice(index + path.length)).replace(/\s+/g, ' ').trim();
          shown = path;
          pathTakenOut = true;
        }
      }
      const lead = name + ' ';
      const words = summaryText === name ? '' : pathTakenOut && summaryText.startsWith(lead) ? summaryText.slice(lead.length) : summaryText;
      return { summaryText, path: shown, pathTakenOut, words, hasSummary: summary !== name };
    }

    // The header model's fields buildToolHeaderInner reads (`reviewableChange` is the caller's own).
    function headerInnerFields(model, extra) {
      return {
        tone: model.tone, displayToolName: model.displayToolName, lineCounts: model.lineCounts,
        summary: model.rowSummary === model.displayToolName ? '' : model.rowSummary,
        status: model.headerStatus, isRunning: model.isRunning, isFileOperation: model.isFileOperation, icon: model.icon,
        statusLabel: model.statusLabel, failureSummary: model.failureSummary,
        durationLabel: model.liveElapsed ? model.liveElapsed.label : model.durationLabel,
        secondaryMeta: model.secondaryMeta, reviewableChange: null, ...(extra || {}),
      };
    }

    // The live elapsed node's anchor attributes (renderer-turn-elapsed-clock.js scans [data-turn-elapsed]).
    const liveElapsedAttrs = (model) => (model.liveElapsed
      ? ` data-turn-elapsed="true" data-elapsed-started-at="${model.liveElapsed.startedAtMs}" data-elapsed-running="true"` : '');

    // The header's icon and duration markup, the same on Local's rows and Team's step lines.
    const headerInnerHelpers = (model, escapeHtml) => ({
      renderIcon: (icon) => (model.isFileOperation && icon ? '<span class="tool-call-file-icon" aria-hidden="true">' + icon + '</span>' : ''),
      renderDuration: (label) => (label ? ' <span class="tool-result-duration"' + liveElapsedAttrs(model) + '>' + escapeHtml(label) + '</span>' : ''),
    });

    return Object.freeze({ pairToolResultRows, isValidationSlip, isRetriedValidationSlip, guardLiveToolRows, resolveToolCallHeaderModel, runMemberOf, parseInput, plain, summaryPartsOf, headerInnerFields, headerInnerHelpers, liveElapsedAttrs });
  }

  return { createToolCallStatus, createToolRowLabels, toolRowHeaderModel: createToolRowHeaderModel() };
});
