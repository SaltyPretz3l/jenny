'use strict';

// Row 257 checkpoint 1B: the private `runtime.operation` kind `helper_batch` on a parent's
// request (modelled on `helper_worktree`; not a model tool). `spawn` publishes one durable
// helper of the parent turn, `wait` long-polls up to three of the parent's own helpers, and
// `cancel` stops them. Ids, routes and authority come from the parent's work, never the request.
const { createHash } = require('node:crypto');
const { validId } = require('./contracts');
const { exact, fail } = require('./lineage-contracts');
const { classifyRuntimeChildError, readRuntimeChildResult } = require('./child-capabilities');
const { TERMINAL } = require('./terminal-retention-contract');
const { turnRootsEnabled, publishedTurnRootId, stopReasonOf } = require('./helper-root');
const { RUNTIME_ERROR_CODES, TOOL_ERROR_CODES } = require('../backend/error-codes');
const { SPECIALIST_MESSAGES } = require('../specialists/specialist-service');
const { MODEL_RE, SPECIALIST_PICK_RE } = require('../specialists/specialist-definition');
const { forkEnabled } = require('./context-fork');
const { guidanceCount } = require('../backend/subagent-helper-mail');
const { createSessionMailStore } = require('../backend/session-mail-store');
const { buildReportBody, findReservation, reportOutcome } = require('../backend/session-report-records');
const { helperReportText } = require('../backend/session-report-admission');
const { AUTOMATIC_REASONING_EFFORT, CANONICAL_REASONING_EFFORTS } = require('../../shared/reasoning-effort-profiles');

const HELPER_BATCH_KIND = 'helper_batch';
const API_VERSION = '2026-10-15';
const COMMON_KEYS = ['action', 'api_version', 'authority_revision', 'kind', 'operation_id', 'request_id',
  'schema_version', 'session_id'];
const MAX_TASK_BYTES = 16000;
// Row 257 1F: a helper's own model (1 to 200 characters of a model id) and effort. Untrusted model text: it only
// ever names a model or an effort on the parent's own route, never an engine, provider or URL.
const validModel = value => typeof value === 'string' && MODEL_RE.test(value);
// An effort is a canonical one or 'default' (the provider's own), never anything the model invents.
const validEffort = value => typeof value === 'string'
  && (value === AUTOMATIC_REASONING_EFFORT || CANONICAL_REASONING_EFFORTS.includes(value));
const MAX_WAIT_MS = 20000;
const CANCEL_REASONS = ['parent_cancelled', 'deadline_exceeded', 'owner_stopped'];
// Cancel reasons a wait reports as they are; any other ending reports its status word.
const PASSED_REASONS = new Set(['owner_stopped', 'parent_cancelled', 'session_cancelled', 'user', 'service_stop',
  'recovered_cancellation', 'deadline_exceeded', 'restart_interrupted']);
// Row 257 Wave 4: why a writing helper was refused.
const WRITE_MESSAGES = Object.freeze({
  runtime_child_write_backlog: '9 helper worktrees are waiting to be merged or deleted; the owner must clean them up first.',
  runtime_child_write_capacity: 'At most 3 writing helpers can work at once.',
  runtime_child_write_disabled: 'Writing helpers are turned off here.',
  runtime_child_write_mode: 'Writing helpers are unavailable in Plan and Propose mode and in a read-only request.',
  runtime_child_write_no_folder: 'The chat has no project folder to write in.',
  runtime_child_write_unavailable: 'A worktree for the helper could not be made.',
});
const ERROR_FAMILIES = Object.freeze({
  invalid: ['helper_batch_invalid', 'helper_batch_wait_conflict', 'runtime_child_option_unavailable'],
  policy: ['runtime_child_grant_expanded', 'runtime_child_lineage_unavailable', 'runtime_child_ancestor_unavailable',
    'lineage_root_conflict', 'runtime_child_resume_refused', 'runtime_child_storage_low', ...Object.keys(WRITE_MESSAGES), ...Object.keys(SPECIALIST_MESSAGES)],
});
// Row 257 Wave 3: why Jenny's resume of a helper was refused, in the app's own words (never model text).
const RESUME_NOT_EXACT = 'That helper cannot be continued exactly. Start a new helper instead.';
const RESUME_MESSAGES = Object.freeze({
  settings_changed: 'That helper cannot be resumed exactly: its provider, model or settings changed. Start a new helper instead.',
  owner_stopped: 'The owner stopped that helper; only the owner can resume it.',
  busy: 'That helper is still running or is already being resumed.',
  not_latest: 'That helper has a newer attempt; resume the newest one.',
  not_found: 'No finished helper of this chat has that id.',
  too_many_attempts: 'That helper has reached its attempt limit.',
  storage_low: 'Disk space is low, so no helper can start until space is freed.',
});
// JB-301: this chat's earlier background helpers still hold every slot.
const CHAT_CAPACITY_MESSAGE = 'This chat already has as many unfinished helpers as it may have. Wait for some to finish before starting more.';
const MESSAGES = Object.freeze({
  [RUNTIME_ERROR_CODES.RESOURCE_EXCEEDED]: 'The helper limit for this turn is reached.',
  [RUNTIME_ERROR_CODES.INVALID_REQUEST]: 'The helper batch request is invalid.',
  [TOOL_ERROR_CODES.POLICY_DENIED]: 'The helper batch request is not allowed for this turn.',
  [TOOL_ERROR_CODES.EXECUTION_FAILED]: 'The helper batch operation failed.',
});

function plain(value) {
  return Boolean(value) && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}
function token(value) { return typeof value === 'string' && value.length > 0 && value.length <= 256; }
// The sidecar's own operation and tool-call ids (`delegate:<request>:<call>:task:1:spawn`, provider call ids):
// printable ASCII without spaces. They are compared or hashed here, never used as a path or a work id.
function wireId(value) { return typeof value === 'string' && /^[\x21-\x7e]{1,256}$/u.test(value); }
function childIds(value) {
  return Array.isArray(value) && value.length >= 1 && value.length <= 3 && value.every(validId)
    && new Set(value).size === value.length;
}
// The request when its key set and values are exact for its action, else null. `background` is whether the
// background-helper switch is on: with it off a spawn may not name `background` at all. `resume` likewise gates
// `continue_from` (Wave 3), which never comes with `model` or `effort`, `write` a writing helper (Wave 4) and `fork` a
// copy of the chat (Wave 6). `in_turn` says the call runs its helpers one after the other, this one alone.
const HELPER_SESSION_RE = /^sess_child_[0-9a-f]{64}$/u;
function readRequest(params, { background, resume, write, specialists, fork }) {
  if (!plain(params)) return null;
  const optional = ['background', 'continue_from', 'effort', 'fork', 'in_turn', 'model', 'specialist', 'title', 'write'].filter(key => Object.hasOwn(params, key));
  const actions = { spawn: ['call_id', 'count', 'ordinal', 'task', ...optional],
    wait: ['child_work_ids', 'timeout_ms'], cancel: ['child_work_ids', 'reason'] };
  const extra = typeof params.action === 'string' && Object.hasOwn(actions, params.action) ? actions[params.action] : null;
  if (!extra || !exact(params, [...COMMON_KEYS, ...extra])
    || params.schema_version !== 1 || params.api_version !== API_VERSION || params.kind !== HELPER_BATCH_KIND
    || ![params.request_id, params.session_id, params.authority_revision].every(token)
    || !wireId(params.operation_id)) return null;
  if (params.action === 'spawn') {
    return typeof params.task === 'string' && params.task.trim() && Buffer.byteLength(params.task, 'utf8') <= MAX_TASK_BYTES
      && (params.background === undefined || (params.background === true && background))
      && (params.write === undefined || (params.write === true && write && params.continue_from === undefined))
      && (params.fork === undefined || (params.fork === true && fork && params.continue_from === undefined))
      && (params.in_turn === undefined || (params.in_turn === true && params.background === undefined))
      && (params.specialist === undefined || (specialists && params.continue_from === undefined
        && typeof params.specialist === 'string' && SPECIALIST_PICK_RE.test(params.specialist)))
      && (params.model === undefined || validModel(params.model)) && (params.effort === undefined || validEffort(params.effort))
      && (params.continue_from === undefined || (resume && typeof params.continue_from === 'string'
        && HELPER_SESSION_RE.test(params.continue_from) && params.model === undefined && params.effort === undefined))
      && wireId(params.call_id) && Number.isSafeInteger(params.ordinal) && Number.isSafeInteger(params.count)
      && params.ordinal >= 1 && params.ordinal <= params.count && params.count <= 3 ? params : null;
  }
  if (!childIds(params.child_work_ids)) return null;
  if (params.action === 'cancel') return CANCEL_REASONS.includes(params.reason) ? params : null;
  return Number.isSafeInteger(params.timeout_ms) && params.timeout_ms >= 0 && params.timeout_ms <= MAX_WAIT_MS
    ? params : null;
}
function rejected(operationId, error) {
  const { reason, code } = classifyRuntimeChildError(error, ERROR_FAMILIES);
  const message = reason === 'runtime_child_resume_refused' ? RESUME_MESSAGES[error.detail] || RESUME_NOT_EXACT
    : reason === 'runtime_child_storage_low' ? RESUME_MESSAGES.storage_low
      : reason === 'runtime_child_chat_capacity' ? CHAT_CAPACITY_MESSAGE : WRITE_MESSAGES[reason] || SPECIALIST_MESSAGES[reason] || MESSAGES[code];
  return { schema_version: 1, status: 'rejected', operation_id: operationId, error: { code, reason, message } };
}
// The reason a failed or cancelled child ended with: a requested cancel keeps its reason on
// `control_request`; a pending or paused child cancelled outright carries it on `transition`.
function terminalReason(child) {
  if (!['failed', 'cancelled'].includes(child.status)) return null;
  const reason = child.control_request?.kind === 'cancel' ? child.control_request.reason : child.transition?.reason;
  return PASSED_REASONS.has(reason) ? reason : child.status;
}

// Proves every id is a helper of this parent work and turn before any of them is read or changed. `stop` reads
// each as a wait reports it: its own report, `partial` and `failure`.
function proveChildren(runtime, work, ids, { stop = false } = {}) {
  return ids.map(id => {
    try { return readRuntimeChildResult({ runtime, work }, id, { stop }); }
    catch (_error) { return fail('runtime_child_result_unavailable'); }
  });
}
function childStates(runtime, service, work, ids) {
  return proveChildren(runtime, work, ids, { stop: true }).map(read => {
    const child = runtime.store.get(read.child_work_id);
    // A detached helper reports to the parent chat by mail (1C): its answer never passes through a wait.
    const detached = runtime.children.isDetached(child);
    if (detached || read.status === 'pending') {
      return { child_work_id: read.child_work_id,
        state: detached ? 'detached' : ['pending', 'paused'].includes(child.status) ? 'queued' : 'running',
        status: null, result: '', truncated: false, terminal_reason: null, guidance_received: 0, partial: false,
        failure: null };
    }
    return { child_work_id: read.child_work_id, state: 'settled', status: read.status, result: read.result,
      truncated: read.truncated, terminal_reason: terminalReason(child),
      // A completed helper that said it did not finish, or whose turn ended on its step budget (row 257 1F).
      partial: read.partial,
      failure: read.failure,
      // Row 257 1D: the owner messages the helper's own turn read.
      guidance_received: guidanceCount(service?.sessionStore, child.session_id, work.session_id, child.turn_id) };
  });
}

const left = child => child.state === 'settled' || child.state === 'detached';
// `waits` (parent work id -> pending wait) is shared with noteHelperWorkChange.
function createHelperBatch({ runtime, service, work, context, check, spawn, waits }) {
  const current = () => check().work;
  // Read once per turn: the switch the sidecar was told about (runtime_helpers_background) is the one spawns obey.
  const background = service?.featureFlags?.subagent_background === true;
  // Row 257 Wave 3: Jenny may resume a helper exactly (both flags and the owner's Settings switch).
  const resume = modelResumeEnabled(service);
  // Wave 4: the writing-helper switch. A turn that may not write is refused at the spawn, with its own reason.
  const write = service?.helperWorktrees?.offered?.() === true;
  // Wave 6: a copy of the chat.
  const fork = forkEnabled(service);
  // Wave 5: the approved specialists this turn was told about. A pick is checked again at the spawn.
  const specialists = service?.specialists?.offered?.(context.authority?.project_id, context.request?.toolPreferences) || [];
  async function spawnOne(request) {
    const callId = `hb_${createHash('sha256').update(request.call_id).digest('hex').slice(0, 40)}.${request.ordinal}`;
    const receipt = await spawn({ task: request.task, options: { schema_version: 2,
      batch: { call_id: request.call_id, ordinal: request.ordinal, count: request.count },
      ...(request.title !== undefined ? { title: request.title } : {}),
      ...(request.background ? { background: true } : {}),
      ...(request.write ? { write: true } : {}),
      ...(request.fork ? { fork: true } : {}),
      ...(request.in_turn ? { in_turn: true } : {}),
      ...(request.specialist !== undefined ? { specialist_ref: request.specialist } : {}),
      ...(request.model !== undefined ? { model: request.model } : {}),
      ...(request.effort !== undefined ? { effort: request.effort } : {}),
      ...(request.continue_from !== undefined ? { continue_from: request.continue_from } : {}) } }, callId);
    return { child_work_id: receipt.child_work_id, session_id: receipt.session_id, turn_id: receipt.turn_id,
      ...(receipt.model ? { model: receipt.model } : {}), ...(receipt.effort ? { reasoning_effort: receipt.effort } : {}),
      ...(receipt.write ? { write: receipt.write } : {}) };
  }
  function cancelChildren(request) {
    const parent = current();
    const reads = proveChildren(runtime, parent, request.child_work_ids);
    return { children: reads.map(read => {
      const child = runtime.store.get(read.child_work_id);
      // The parent's deadline or interrupt no longer owns a detached helper; the owner's Stop still does.
      const spared = request.reason !== 'owner_stopped' && runtime.children.isDetached(child);
      if (TERMINAL.has(child.status) || spared) return { child_work_id: read.child_work_id, cancelled: false };
      runtime.cancel(read.child_work_id, { reason: request.reason });
      return { child_work_id: read.child_work_id, cancelled: true };
    }) };
  }
  function waitChildren(request) {
    const ids = request.child_work_ids;
    const read = () => childStates(runtime, service, current(), ids);
    const first = read();
    // A wait answers as soon as any helper it names has settled or detached; the caller waits again for the rest.
    if (request.timeout_ms === 0 || first.some(left)) return { children: first };
    if (waits.has(work.work_id)) fail('helper_batch_wait_conflict');
    return new Promise((resolve, reject) => {
      let scheduled = false;
      const finish = (error = null, states = null) => {
        clearTimeout(timer);
        if (waits.get(work.work_id) === entry) waits.delete(work.work_id);
        if (error) { reject(error); return; }
        try { resolve({ children: states || read() }); } catch (readError) { reject(readError); }
      };
      const timer = setTimeout(() => finish(), request.timeout_ms);
      timer.unref?.();
      // Re-read after the notifying transition has finished (fences and active entries cleared).
      const entry = { ids: new Set(ids), finish, wake: () => {
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (waits.get(work.work_id) !== entry) return;
          try {
            const states = read();
            if (states.some(left)) finish(null, states);
          } catch (error) { finish(error); }
        });
      } };
      waits.set(work.work_id, entry);
    });
  }
  async function handle(params) {
    const operationId = wireId(params?.operation_id) ? params.operation_id : '';
    try {
      const request = readRequest(params, { background, resume, write, fork, specialists: specialists.length > 0 });
      if (!request) fail('helper_batch_invalid');
      if (!turnRootsEnabled(service)) fail('runtime_child_capability_required');
      if (request.request_id !== work.attempt?.stream_id || request.session_id !== work.session_id
        || request.authority_revision !== context.trusted.authorityRevision) fail('runtime_child_parent_not_current');
      current();
      const result = request.action === 'spawn' ? await spawnOne(request)
        : request.action === 'cancel' ? cancelChildren(request) : await waitChildren(request);
      return { schema_version: 1, status: 'ok', operation_id: request.operation_id, helper_batch: result };
    } catch (error) {
      const answer = rejected(operationId, error);
      try { service._emitServiceLog?.('WARN', 'runtime.helper_batch_rejected', { work_id: work.work_id,
        action: ['spawn', 'wait', 'cancel'].includes(params?.action) ? params.action : null,
        reason: answer.error.reason, errorCode: answer.error.code }); } catch (_error) { /* Diagnostics only. */ }
      return answer;
    }
  }
  return { handle, background, resume, write, fork, specialists, close: () => waits.get(work.work_id)?.finish(Object.assign(new Error('runtime_child_parent_not_current'),
    { code: 'runtime_child_parent_not_current' })) };
}

function modelResumeEnabled(service) {
  const flags = service?.featureFlags;
  if (flags?.subagent_resume !== true || flags.subagent_model_resume !== true) return false;
  try { return service.configService?.getChatUiState?.()?.helpersModelResume !== false; } catch (_error) { return false; }
}

// The rejection for a request whose gateway has no helper capability (flag off, hosted, or
// a helper: no helper starts another).
function helperBatchUnavailable(params) {
  return rejected(wireId(params?.operation_id) ? params.operation_id : '',
    { code: 'runtime_child_capability_required' });
}

// From the runtime's work-change notification: wakes a wait that names the work or belongs to
// it, and cancels the live helpers of an ordinary turn that ended while they were live.
function noteHelperWorkChange(runtime, waits, work) {
  if (waits.size) {
    for (const [parentId, entry] of waits) if (parentId === work.work_id || entry.ids.has(work.work_id)) entry.wake();
  }
  if (!TERMINAL.has(work.status)) return;
  const rootId = publishedTurnRootId(runtime, work);
  if (!rootId) return;
  queueMicrotask(() => {
    try {
      const live = runtime.lineageStore.get(rootId).children.some(row => {
        const child = runtime.store.get(row.work_id);
        return child && !TERMINAL.has(child.status) && child.control_request?.kind !== 'cancel'
          && !runtime.scheduler.cancellationFences.has(row.work_id) && !runtime.children.isDetached(child);
      });
      if (live) runtime.cancel(work.work_id, { reason: 'parent_cancelled' });
    } catch (error) {
      runtime.store?.logger?.('WARN', 'runtime.helper_parent_cleanup_failed', { work_id: work.work_id,
        reason: String(error?.code || 'unavailable').slice(0, 80) });
    }
  });
}

// Row 257 1E: a promoted helper can reserve its report slot after its turn already looked for one, and then
// nothing converts the slot until the next start. When the helper's work ends with its slot still unconverted,
// convert it now with the same outcome table the settle uses. Runs a tick later so the settle's own conversion
// (queued before the work went terminal) goes first and an already-converted slot is left alone.
// Also used for a linked chat's turn that was cancelled while paused, which has no settle at all.
const TERMINAL_KIND = { completed: 'complete', failed: 'error', cancelled: 'cancelled' };
// The helper went with its chat: there is no parent left to tell.
const SILENT_REASONS = new Set(['session_deleted', 'session_delete']);
const lateChecked = new Set(); // work ids already looked at: a terminal work can change again (retention)
function settleLateReport(runtime, service, work) {
  if (!TERMINAL.has(work?.status) || lateChecked.has(work.work_id)
    || typeof service?.chatMessages?.convertReport !== 'function') return;
  lateChecked.add(work.work_id);
  if (lateChecked.size > 512) lateChecked.delete(lateChecked.values().next().value);
  const timer = setTimeout(() => {
    try {
      const read = createSessionMailStore(service.sessionStore).read(work.session_id);
      if (!read.ok || read.frozen || !findReservation(read.mail, work.turn_id)) return;
      const reason = stopReasonOf(work);
      const outcome = SILENT_REASONS.has(reason) ? null : reportOutcome(TERMINAL_KIND[work.status], { cancelReason: reason });
      if (!outcome || outcome === 'defer') return;
      const page = runtime.conversationStore.getSession(work.session_id);
      const visibleText = helperReportText(page?.messages, work.turn_id, outcome);
      const { body, clipped } = buildReportBody({ outcome, visibleText });
      Promise.resolve(service.chatMessages.convertReport({ sessionId: work.session_id, turnId: work.turn_id, outcome,
        body, clipped, errorCode: null })).catch(() => {});
    } catch (error) {
      try { service._emitServiceLog?.('WARN', 'runtime.helper_late_report_failed', { work_id: work.work_id,
        reason: String(error?.code || 'unavailable').slice(0, 80) }); } catch (_error) { /* Diagnostics only. */ }
    }
  }, 0);
  timer.unref?.();
}

module.exports = { HELPER_BATCH_KIND, validModel, validEffort, createHelperBatch, helperBatchUnavailable, noteHelperWorkChange, settleLateReport };
