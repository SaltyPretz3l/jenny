'use strict';

// Desktop-only opaque live-binding broker for per-attempt subagent controls (row 257).
// Renderer row IDs and clipped metadata never authorize a command: Electron mints an
// opaque `scref_...` handle per live (streamId, attemptId), re-checks session, project,
// root, sidecar process, live stream, mode, feature flags, and negotiated capabilities
// on every action, and retires bindings on settlement, stream end, session delete,
// sidecar replacement, or shutdown. Never falls back to cancelChatStream.

const { EMPTY_SUBAGENT_CONTROL_CAPABILITIES, SUBAGENT_CONTROL_FLAGS, isCapabilityEnabledByFlags } = require('./subagent-control-capabilities');
const { sendSubagentControl } = require('./subagent-control-rpc');
const {
  LIST_LIVE_KEYS, LIST_MESSAGES_KEYS, MAX_ACTION_CACHE, MAX_MESSAGES_PER_ATTEMPT, MAX_MESSAGE_BYTES,
  HELPER_STOP_KEYS, MAX_RECEIPT_ATTEMPTS, RECEIPT_STATUS_SET, STOP_KEYS, authorityMatches, captureSessionAuthority, cleanId,
  cloneReceipts, digestOf, hasClosedKeys, mirrorStoppingToActiveTurn, newControlRef, sanitizeExcerpt,
  setLru, validateMessagePayload,
} = require('./subagent-control-helpers');
const { negotiatedSubagentControlCapabilities } = require('../session-runtime/inference-protocol');
const { cancelOwnerStopped, createBackgroundHelpers, liveHelperWork, stoppedByOwnerInRuntime } = require('./subagent-background-helpers');
const { createCompletionNotices, watchReportMail } = require('./subagent-completion-notices');
const { createHelperMail } = require('./subagent-helper-mail');
const { acceptedCount, createHelperDirectory } = require('./subagent-helper-directory');
const { createOwnerLaunch } = require('./subagent-owner-launch');
const { createHelperResume } = require('./subagent-helper-resume');
const { createOpenAsChat } = require('./subagent-open-as-chat');
const { isRecord } = require('../value-utils');

const STOP_BACKGROUND_KEYS = new Set(['sessionId', 'helperSessionIds']);
const PROMOTE_KEYS = new Set(['sessionId', 'controlRef']);
const NOTICE_KEYS = new Set(['sessionId', 'attemptId']);
const REASON_RE = /^[a-z][a-z0-9_]{0,63}$/;
// A runtime child work id (lineage-contracts.js): a unified helper, as opposed to the sidecar's `hlp_` placeholder.
const isRuntimeChildWorkId = (id) => typeof id === 'string' && /^childwork_[0-9a-f]{64}$/.test(id);
// Row 257 1E: the bound of each per-helper or per-chat record below, and the held-wake notice's pace.
const MAX_TRACKED = 256;
const WAKE_NOTICE_WINDOW_MS = 60000;
const HELD_REASONS = new Set(['rate_limited', 'budget_exhausted', 'depth_exceeded']);
const MAX_HELD_COUNT = 64;
// The delegate task id ends `:task:<ordinal>`; '0' stands for the whole call.
const taskOrdinal = (childTaskId) => /:task:(\d{1,2})$/.exec(String(childTaskId || ''))?.[1] || '0';
const stoppedCallKey = (parentRequestId, callId, ordinal) => `${parentRequestId}|${callId}|${ordinal}`;

function createSubagentControlService({ backendService, emit = () => {}, log = () => {}, now = Date.now } = {}) {
  const bindingsByRef = new Map();
  const refByAttemptKey = new Map();
  const streamAuthorityByStream = new Map();
  const invalidatedStreams = new Map();
  const receiptsByAttempt = new Map();
  // attemptId -> Map(actionId -> { digest, promise }): owner messages accepted by the gate and still being delivered.
  // They hold their place under the per-attempt cap, so concurrent sends cannot all pass it before any receipt lands.
  const sendingByAttempt = new Map();
  const receiptSessionByAttempt = new Map();
  const pendingMessageStatuses = new Map();
  const settledAttempts = new Map();
  const actionCache = new Map();
  let disposed = false;
  // Row 257 1E: owner Stops, in memory and bounded; wake policy and completion notices read them.
  const ownerStops = new Set();
  const stoppedCalls = new Map(); // `${parentRequestId}|${toolCallId}|${ordinal}` -> true: a Stop that may beat its spawn
  const wakeHeldAt = new Map(); // parent session id -> when its last held-wake notice went out
  // Row 257 1D: owner messages to unified helpers travel as mail; their receipts follow it.
  const helperMail = createHelperMail(backendService, {
    log,
    onStatus: (link, { status, reason }) => (status === 'queued' ? landedAfterUnknown(link)
      : observeMessageStatus({}, {
        session_id: link.parentSessionId, attempt_id: link.attemptId, status, action_ids: [link.actionId],
        ...(reason ? { reason } : {}),
      })),
  });
  // A helper message reported as delivery_unknown that has since landed in the helper's inbox.
  function landedAfterUnknown(link) {
    const list = receiptsByAttempt.get(link.attemptId);
    const item = list?.find((entry) => entry.action_id === link.actionId);
    if (item?.status !== 'delivery_unknown') return;
    item.status = 'queued';
    item.counted = true;
    delete item.reason;
    emitChanged({ kind: 'messages', sessionId: link.parentSessionId, attemptId: link.attemptId, messages: cloneReceipts(list) });
  }

  const isHosted = () => backendService?.hostMode === 'server';
  const emitChanged = (payload) => {
    if (disposed) return;
    try { emit(payload); } catch { /* advisory bridge push */ }
  };
  const stopCapabilityOn = () => !disposed && !isHosted() && isCapabilityEnabledByFlags('stop', backendService?.featureFlags);

  function recordOwnerStop(helperSessionId) {
    ownerStops.delete(helperSessionId);
    ownerStops.add(helperSessionId);
    while (ownerStops.size > MAX_TRACKED) ownerStops.delete(ownerStops.values().next().value);
  }
  const forgetOwnerStop = (helperSessionId) => { ownerStops.delete(helperSessionId); };
  // True once the owner stopped this helper: a Stop recorded here, or an owner_stopped cancel in the runtime's
  // own record (the Stop sent through the delegate call leaves no record here).
  const wasOwnerStopped = (helperSessionId) => typeof helperSessionId === 'string' && (ownerStops.has(helperSessionId)
    || stoppedByOwnerInRuntime(backendService, helperSessionId));
  const background = createBackgroundHelpers({ backendService, stopEnabled: stopCapabilityOn, recordOwnerStop, forgetOwnerStop, log });
  const notices = createCompletionNotices({
    emit: emitChanged, log,
    ownerStopped: wasOwnerStopped,
  });
  let unwatchMail = null;
  let watchedMessages = null;
  function ensureNoticeFeed() {
    const messages = backendService?.chatMessages;
    if (disposed || isHosted() || !messages || watchedMessages === messages) return;
    try { unwatchMail?.(); } catch { /* the old service is gone */ }
    unwatchMail = watchReportMail(backendService, notices);
    watchedMessages = messages;
  }
  ensureNoticeFeed();

  function capabilitiesFor() {
    if (disposed || isHosted()) return EMPTY_SUBAGENT_CONTROL_CAPABILITIES;
    const negotiated = negotiatedSubagentControlCapabilities(backendService?.sidecarClient);
    const flags = backendService?.featureFlags || {};
    const out = { schema_version: 1 };
    for (const key of SUBAGENT_CONTROL_FLAGS) {
      out[key] = isCapabilityEnabledByFlags(key, flags) && negotiated[key] === true;
    }
    return out;
  }

  const backgroundOn = () => backendService?.featureFlags?.subagent_unified_runtime === true
    && backendService?.featureFlags?.subagent_background === true;

  function computeEligibility(binding) {
    const caps = capabilitiesFor();
    // A writing helper that runs inside the sidecar cannot be steered; a helper session (Wave 4) can.
    const isWrite = binding.mode === 'write' && !isRuntimeChildWorkId(binding.helperId);
    const stopping = binding.status === 'stopping';
    const uncertain = binding.uncertain === true;
    const routeReady = binding.status === 'running' || binding.routeBound === true;
    const stopReason = isHosted() ? 'host_not_allowed'
      : isWrite ? 'write_helper_unsupported'
      : uncertain ? 'connection_uncertain'
      : stopping ? 'stopping'
      : !caps.stop ? 'capability_disabled' : '';
    const messageReason = isHosted() ? 'host_not_allowed'
      : isWrite ? 'write_helper_unsupported'
      : uncertain ? 'connection_uncertain'
      : stopping ? 'stopping'
      : !caps.message ? 'capability_disabled'
      : !routeReady ? 'route_unbound' : '';
    // Row 257: moving a helper to the background needs the background switch as well as the unified runtime.
    const canPromote = !isHosted() && !isWrite && !stopping && backgroundOn();
    return { canStop: !stopReason, canMessage: !messageReason, canPromote, stopReason, messageReason };
  }

  function serializeBinding(binding) {
    return {
      controlRef: binding.controlRef,
      sessionId: binding.sessionId,
      streamId: binding.streamId,
      turnId: binding.turnId,
      toolCallId: binding.toolCallId,
      childTaskId: binding.childTaskId,
      childAgentId: binding.childAgentId,
      attemptId: binding.attemptId,
      helperId: binding.helperId,
      mode: binding.mode,
      status: binding.status,
      provider: binding.provider,
      model: binding.model,
      reasoningEffort: binding.reasoningEffort,
      routeBound: binding.routeBound,
      label: binding.label,
      uncertain: binding.uncertain === true,
      ...computeEligibility(binding),
      messages: cloneReceipts(receiptsByAttempt.get(binding.attemptId)),
    };
  }

  function dropBinding(controlRef, reason) {
    const binding = bindingsByRef.get(controlRef);
    if (!binding) return null;
    bindingsByRef.delete(controlRef);
    refByAttemptKey.delete(`${binding.streamId}:${binding.attemptId}`);
    if (reason) {
      emitChanged({ kind: 'removed', reason, sessionId: binding.sessionId, controlRef, attemptId: binding.attemptId });
    }
    return binding;
  }

  // `keep`: action ids that can still land (a background helper's mail), left queued.
  function markPendingReceipts(attemptId, status, reason, keep = null) {
    const list = receiptsByAttempt.get(attemptId);
    if (!list?.length) return false;
    let changed = false;
    for (const item of list) {
      if (item.status === 'queued' && !keep?.has(item.action_id)) {
        item.status = status;
        if (reason) item.reason = reason;
        changed = true;
      }
    }
    return changed;
  }

  function lookupCachedAction(attemptId, actionId, digest) {
    const entry = actionCache.get(`${attemptId}:${actionId}`);
    if (!entry) return null;
    return entry.digest === digest
      ? { ...entry.result }
      : { ok: false, status: 'rejected', reason: 'action_id_conflict' };
  }

  function rememberAction(attemptId, actionId, digest, result) {
    setLru(actionCache, `${attemptId}:${actionId}`, { digest, result: { ...result } }, MAX_ACTION_CACHE);
    return result;
  }

  function validateLiveBinding(sessionId, controlRef) {
    if (disposed || isHosted()) return { error: { ok: false, status: 'rejected', reason: 'host_not_allowed' } };
    const binding = bindingsByRef.get(controlRef);
    if (!binding) return { error: { ok: false, status: 'rejected', reason: 'stale_or_unknown_target' } };
    if (binding.sessionId !== sessionId) return { error: { ok: false, status: 'rejected', reason: 'session_mismatch' } };
    const currentAuthority = captureSessionAuthority(backendService, sessionId);
    if (!currentAuthority) {
      dropBinding(controlRef, 'session_missing');
      return { error: { ok: false, status: 'rejected', reason: 'session_missing' } };
    }
    if (!authorityMatches(binding.authority, currentAuthority)) {
      dropBinding(controlRef, 'authority_changed');
      return { error: { ok: false, status: 'rejected', reason: 'authority_changed' } };
    }
    if (binding.process && backendService?.sidecarClient?.process !== binding.process) {
      dropBinding(controlRef, 'producer_replaced');
      return { error: { ok: false, status: 'rejected', reason: 'producer_replaced' } };
    }
    const streams = backendService?.activeStreams;
    if (streams instanceof Map && !streams.has(binding.streamId)) {
      dropBinding(controlRef, 'stream_not_live');
      return { error: { ok: false, status: 'already_settled', reason: 'stream_not_live' } };
    }
    return { binding };
  }

  function registerStream(streamId, sessionId) {
    const sid = String(streamId || '').trim();
    const sess = String(sessionId || '').trim();
    if (disposed || isHosted() || !sid || !sess) return null;
    const authority = captureSessionAuthority(backendService, sess);
    if (!authority) return null;
    invalidatedStreams.delete(sid);
    const entry = { sessionId: sess, authority, process: backendService?.sidecarClient?.process || null };
    setLru(streamAuthorityByStream, sid, entry, MAX_ACTION_CACHE);
    return authority;
  }

  function resolveImmutableStreamAuthority(ctx, streamId, sessionId) {
    if (invalidatedStreams.has(streamId)) return null;
    const currentAuthority = captureSessionAuthority(backendService, sessionId);
    if (!currentAuthority) return null;
    const currentProcess = backendService?.sidecarClient?.process || null;
    const recorded = streamAuthorityByStream.get(streamId);
    if (recorded) {
      if (recorded.sessionId !== sessionId
        || !authorityMatches(recorded.authority, currentAuthority)
        || (recorded.process && recorded.process !== currentProcess)) {
        setLru(invalidatedStreams, streamId, 'authority_invalidated', MAX_ACTION_CACHE);
        return null;
      }
      return recorded;
    }
    const startAuthority = (ctx?.subagentStartAuthority && authorityMatches(ctx.subagentStartAuthority, currentAuthority))
      ? ctx.subagentStartAuthority
      : (ctx?.subagentStartAuthority ? null : currentAuthority);
    if (!startAuthority) {
      setLru(invalidatedStreams, streamId, 'authority_invalidated', MAX_ACTION_CACHE);
      return null;
    }
    const entry = { sessionId, authority: startAuthority, process: currentProcess };
    setLru(streamAuthorityByStream, streamId, entry, MAX_ACTION_CACHE);
    return entry;
  }

  function upsertBinding(ctx, event) {
    const streamId = String(ctx?.streamId || event.streamId || '').trim();
    const sessionId = String(ctx?.resolvedSessionId || event.sessionId || '').trim();
    const attemptId = String(event.attemptId || '').trim();
    if (!streamId || !sessionId || !attemptId) return null;
    const streamRecord = resolveImmutableStreamAuthority(ctx, streamId, sessionId);
    if (!streamRecord) return null;
    const key = `${streamId}:${attemptId}`;
    let controlRef = refByAttemptKey.get(key);
    let binding = controlRef ? bindingsByRef.get(controlRef) : null;
    if (!binding) {
      controlRef = newControlRef();
      binding = {
        controlRef,
        process: streamRecord.process,
        sessionId,
        streamId,
        turnId: String(ctx?.turnId || event.turnId || streamId).trim(),
        toolCallId: String(event.toolCallId || '').trim(),
        childTaskId: String(event.childTaskId || '').trim(),
        childAgentId: String(event.childAgentId || '').trim(),
        attemptId,
        helperId: String(event.helperId || '').trim(),
        mode: event.childMode === 'write' ? 'write' : 'read',
        status: event.status === 'stopping' ? 'stopping' : (event.status === 'running' ? 'running' : 'queued'),
        provider: String(event.provider || '').trim(),
        model: String(event.model || '').trim(),
        reasoningEffort: String(event.reasoningEffort || '').trim(),
        routeBound: event.routeBound === true,
        label: String(event.childLabel || '').trim().slice(0, 80),
        uncertain: false,
        authority: streamRecord.authority,
      };
      bindingsByRef.set(controlRef, binding);
      refByAttemptKey.set(key, controlRef);
      settledAttempts.delete(attemptId);
      setLru(receiptSessionByAttempt, attemptId, sessionId, MAX_ACTION_CACHE);
      emitChanged({ kind: 'added', sessionId, binding: serializeBinding(binding) });
      return binding;
    }
    const before = binding.status;
    if (binding.status !== 'stopping' && ['running', 'queued', 'stopping'].includes(event.status)) {
      binding.status = event.status;
    }
    if (event.provider) binding.provider = String(event.provider).trim();
    if (event.model) binding.model = String(event.model).trim();
    if (event.reasoningEffort) binding.reasoningEffort = String(event.reasoningEffort).trim();
    if (typeof event.routeBound === 'boolean') binding.routeBound = event.routeBound;
    if (event.childLabel) binding.label = String(event.childLabel).trim().slice(0, 80);
    // The first frames name a placeholder id; a unified helper's runtime id arrives after its spawn.
    if (event.helperId) binding.helperId = String(event.helperId).trim();
    binding.uncertain = false;
    // Queued to running: the composer's helper count reads it, and nothing else would tell it.
    if (binding.status !== before) emitChanged({ kind: 'updated', sessionId, binding: serializeBinding(binding) });
    return binding;
  }

  function observeAgentStatus(ctx, event) {
    if (disposed || isHosted() || !event || (!event.childTaskId && !event.childAgentId)) return event;
    const attemptId = String(event.attemptId || '').trim();
    const streamId = String(ctx?.streamId || event.streamId || '').trim();
    const sessionId = String(ctx?.resolvedSessionId || event.sessionId || '').trim();
    if (!attemptId || !streamId) return event;
    if (event.childTerminal === true || event.terminal === true) {
      const ref = refByAttemptKey.get(`${streamId}:${attemptId}`);
      if (ref) dropBinding(ref, '');
      const dropReason = event.terminalReason === 'owner_stopped' ? 'owner_stopped' : 'settled_before_inclusion';
      setLru(settledAttempts, attemptId, dropReason, MAX_ACTION_CACHE);
      markPendingReceipts(attemptId, 'not_delivered', dropReason, helperMail.settle(attemptId));
      if (resolveImmutableStreamAuthority(ctx, streamId, sessionId)) {
        emitChanged({
          kind: 'settled', sessionId, controlRef: ref || '', attemptId,
          status: event.status, terminalReason: event.terminalReason || '',
          messages: cloneReceipts(receiptsByAttempt.get(attemptId)),
        });
      }
      return { ...event, canStop: false, canMessage: false, uncertain: false };
    }
    const binding = upsertBinding(ctx, event);
    if (!binding) return { ...event, canStop: false, canMessage: false };
    const elig = computeEligibility(binding);
    return {
      ...event,
      status: binding.status === 'stopping' ? 'stopping' : event.status,
      controlRef: binding.controlRef,
      routeBound: binding.routeBound,
      uncertain: binding.uncertain,
      canStop: elig.canStop,
      canMessage: elig.canMessage,
    };
  }

  function observeMessageStatus(ctx, params) {
    if (disposed || isHosted() || !isRecord(params)) return false;
    const streamId = String(ctx?.streamId || '').trim();
    const sessionId = String(ctx?.resolvedSessionId || params.session_id || '').trim();
    if (streamId && invalidatedStreams.has(streamId)) return false;
    if (streamId && sessionId && !resolveImmutableStreamAuthority(ctx, streamId, sessionId)) return false;
    const attemptId = cleanId(params.attempt_id);
    const status = String(params.status || '').trim().toLowerCase();
    const ids = Array.isArray(params.action_ids) ? params.action_ids.filter((id) => typeof id === 'string') : [];
    const list = attemptId ? receiptsByAttempt.get(attemptId) : null;
    if (!attemptId || !RECEIPT_STATUS_SET.has(status) || !ids.length) return false;
    const reason = typeof params.reason === 'string' ? params.reason.trim().slice(0, 64) : '';
    const iteration = Number.isSafeInteger(params.iteration) && params.iteration > 0 ? params.iteration : null;
    let updated = false;
    const isOverflowDowngrade = status === 'not_delivered' && reason === 'truncated_from_prompt';
    for (const id of ids) {
      const item = list ? list.find((entry) => entry.action_id === id) : null;
      if (!item) {
        const key = `${attemptId}:${id}`;
        const prev = pendingMessageStatuses.get(key);
        if (!prev || prev.status !== 'included' || status === 'included' || isOverflowDowngrade) {
          setLru(pendingMessageStatuses, key, { status, reason, iteration, sessionId }, MAX_ACTION_CACHE);
        }
        continue;
      }
      if (item.status === 'included' && status !== 'included' && !isOverflowDowngrade) continue;
      if (item.status === status && reason === (item.reason || '')) continue;
      item.status = status;
      if (reason) item.reason = reason; else delete item.reason;
      if (iteration != null) item.iteration = iteration;
      item.counted = status === 'included' || status === 'queued';
      updated = true;
    }
    if (updated) emitChanged({ kind: 'messages', sessionId, attemptId, messages: cloneReceipts(list) });
    return updated;
  }

  function attachReceiptsToReport(report) {
    const attemptId = isRecord(report) && typeof report.attempt_id === 'string' ? report.attempt_id.trim() : '';
    const list = attemptId ? receiptsByAttempt.get(attemptId) : null;
    if (list?.length) report.messages = cloneReceipts(list);
  }

  function enrichToolResultMetadata(_ctx, metadata) {
    if (!isRecord(metadata)) return metadata;
    if (isRecord(metadata.subagent_batch_report) && Array.isArray(metadata.subagent_batch_report.tasks)) {
      for (const task of metadata.subagent_batch_report.tasks) attachReceiptsToReport(task);
    }
    if (isRecord(metadata.subagent_report)) attachReceiptsToReport(metadata.subagent_report);
    return metadata;
  }

  async function stopHelper(raw) {
    if (!hasClosedKeys(raw, STOP_KEYS)) return { ok: false, status: 'rejected', reason: 'invalid_params' };
    const sessionId = cleanId(raw.sessionId, 256);
    const controlRef = cleanId(raw.controlRef);
    const actionId = cleanId(raw.actionId);
    if (!sessionId || !controlRef || !actionId) return { ok: false, status: 'rejected', reason: 'invalid_params' };
    const check = validateLiveBinding(sessionId, controlRef);
    if (check.error) return check.error;
    const { binding } = check;
    if (!capabilitiesFor().stop) {
      return { ok: false, status: 'rejected', reason: 'capability_disabled', attemptId: binding.attemptId };
    }
    const digest = digestOf({ action: 'stop', sessionId, controlRef, attemptId: binding.attemptId });
    const cached = lookupCachedAction(binding.attemptId, actionId, digest);
    if (cached) return cached;
    if (binding.mode === 'write' && !isRuntimeChildWorkId(binding.helperId)) {
      return rememberAction(binding.attemptId, actionId, digest, {
        ok: false, status: 'rejected', reason: 'write_helper_unsupported', attemptId: binding.attemptId,
      });
    }
    // A spawn still in flight for this call must not outlive the Stop (see wasHelperCallStopped).
    const callKey = stoppedCallKey(binding.streamId, binding.toolCallId, taskOrdinal(binding.childTaskId));
    setLru(stoppedCalls, callKey, true, MAX_TRACKED);
    const res = await sendSubagentControl(backendService.sidecarClient, {
      action: 'stop', actionId, sessionId, parentRequestId: binding.streamId,
      toolCallId: binding.toolCallId, taskId: binding.childTaskId,
      agentId: binding.childAgentId, attemptId: binding.attemptId,
    });
    if (disposed || bindingsByRef.get(controlRef) !== binding) {
      return { ok: false, status: 'already_settled', reason: 'already_settled', attemptId: binding.attemptId };
    }
    if (res.status === 'unknown') {
      binding.uncertain = true;
      emitChanged({ kind: 'updated', sessionId, binding: serializeBinding(binding) });
      return { ok: false, status: 'unknown', reason: res.reason || 'transport_unavailable', controlRef, attemptId: binding.attemptId };
    }
    const wasUncertain = binding.uncertain === true;
    binding.uncertain = false;
    if (res.ok === true && res.status === 'stopping') {
      binding.status = 'stopping';
      mirrorStoppingToActiveTurn(backendService, binding);
      const outcome = rememberAction(binding.attemptId, actionId, digest, {
        ok: true, status: 'stopping', controlRef, attemptId: binding.attemptId,
      });
      emitChanged({ kind: 'updated', sessionId, binding: serializeBinding(binding) });
      log('INFO', 'subagent.stop_requested', { sessionId, attemptId: binding.attemptId });
      return outcome;
    }
    if (!(res.ok === true && res.status === 'stopping')) stoppedCalls.delete(callKey);
    if (res.status === 'already_settled') {
      dropBinding(controlRef, 'already_settled');
      return rememberAction(binding.attemptId, actionId, digest, {
        ok: false, status: 'already_settled', reason: 'already_settled', attemptId: binding.attemptId,
        terminalStatus: res.terminal_status || '', terminalReason: res.terminal_reason || '',
      });
    }
    if (wasUncertain) emitChanged({ kind: 'updated', sessionId, binding: serializeBinding(binding) });
    return rememberAction(binding.attemptId, actionId, digest, {
      ok: false, status: String(res.status || 'rejected'), reason: String(res.reason || 'rejected'),
      attemptId: binding.attemptId,
    });
  }


  // Owner action behind the wait line's "Stop helper": the renderer names only the helper's session. It checks no
  // parent chat on purpose (JB-312): the chat that waits is often not the one whose helper holds the model.
  async function stopHelperSession(raw) {
    if (!hasClosedKeys(raw, HELPER_STOP_KEYS) || !cleanId(raw.helperSessionId, 256)) return { ok: false, reason: 'invalid_request' };
    if (!stopCapabilityOn()) return { ok: false, reason: 'disabled' };
    let workId = '';
    try {
      workId = liveHelperWork(backendService, raw.helperSessionId)?.work_id || '';
      if (!workId) return { ok: false, reason: 'not_found' };
      // A refusal (the work went away) is not a stop; a failed write still stops a live producer.
      const result = cancelOwnerStopped(backendService, raw.helperSessionId, workId, { recordOwnerStop, forgetOwnerStop });
      if (result.status === 'refused') return { ok: false, reason: 'not_found' };
      return { ok: true, status: 'stopping' };
    } catch (error) {
      const code = typeof error?.code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(error.code) ? error.code : 'error';
      log('WARN', 'subagent.helper_stop_failed', { workId, code });
      return { ok: false, reason: 'unavailable' };
    }
  }

  function recordReceipt(attemptId, receipt, sessionId) {
    let list = receiptsByAttempt.get(attemptId);
    if (!list) { list = []; setLru(receiptsByAttempt, attemptId, list, MAX_RECEIPT_ATTEMPTS); }
    if (sessionId) setLru(receiptSessionByAttempt, attemptId, sessionId, MAX_ACTION_CACHE);
    const existing = list.find((entry) => entry.action_id === receipt.action_id);
    if (existing) {
      if (existing.status === 'delivery_unknown' && receipt.status !== 'delivery_unknown') {
        existing.status = receipt.status; existing.counted = receipt.counted === true;
        if (receipt.reason) existing.reason = receipt.reason; else delete existing.reason;
        if (Number.isSafeInteger(receipt.sequence)) existing.sequence = receipt.sequence;
      }
      return existing;
    }
    list.push(receipt);
    return receipt;
  }

  function messageGateError(binding, expectedProvider, expectedModel) {
    if (binding.mode === 'write' && !isRuntimeChildWorkId(binding.helperId)) return { ok: false, status: 'not_delivered', reason: 'write_helper_unsupported' };
    if (!capabilitiesFor().message) return { ok: false, status: 'not_delivered', reason: 'capability_disabled' };
    if (binding.status === 'stopping') return { ok: false, status: 'not_delivered', reason: 'stopping' };
    if (binding.status === 'queued' && !binding.routeBound) return { ok: false, status: 'not_delivered', reason: 'route_unbound' };
    if ((expectedProvider && expectedProvider !== binding.provider) || (expectedModel && expectedModel !== binding.model)) {
      return { ok: false, status: 'not_delivered', reason: 'route_mismatch', provider: binding.provider, model: binding.model };
    }
    if (acceptedCount(receiptsByAttempt, sendingByAttempt, binding.attemptId) >= MAX_MESSAGES_PER_ATTEMPT) return { ok: false, status: 'not_delivered', reason: 'queue_full' };
    return null;
  }

  async function sendMessage(raw, { sender = 'owner' } = {}) {
    const parsed = validateMessagePayload(raw);
    if (parsed.reason) return { ok: false, status: 'not_delivered', reason: parsed.reason };
    const { sessionId, controlRef, actionId, text, expectedProvider, expectedModel } = parsed;
    const check = validateLiveBinding(sessionId, controlRef);
    if (check.error) return { ...check.error, status: 'not_delivered' };
    const { binding } = check;
    const digest = digestOf({ action: 'message', sessionId, controlRef, attemptId: binding.attemptId, text, expectedProvider, expectedModel });
    const cached = lookupCachedAction(binding.attemptId, actionId, digest);
    if (cached) return cached;
    // The same action already being delivered answers with that delivery: one message, charged once.
    const sending = sendingByAttempt.get(binding.attemptId)?.get(actionId);
    if (sending) return sending.digest === digest ? sending.promise : { ok: false, status: 'rejected', reason: 'action_id_conflict' };
    const gate = messageGateError(binding, expectedProvider, expectedModel);
    if (gate) return gate;
    // Reserved before the first await; released once the receipt (or a refusal) is recorded.
    let inFlight = sendingByAttempt.get(binding.attemptId);
    if (!inFlight) { inFlight = new Map(); sendingByAttempt.set(binding.attemptId, inFlight); }
    const promise = deliverMessage(binding, { sessionId, controlRef, actionId, text, digest, sender });
    inFlight.set(actionId, { digest, promise });
    try {
      return await promise;
    } finally {
      inFlight.delete(actionId);
      if (!inFlight.size && sendingByAttempt.get(binding.attemptId) === inFlight) sendingByAttempt.delete(binding.attemptId);
    }
  }

  async function deliverMessage(binding, { sessionId, controlRef, actionId, text, digest, sender }) {
    // Row 257 1D: a unified helper reads the owner's message as mail in its own session. Row 257 1F: the
    // sidecar's queue serves only helpers that run in the sidecar; a unified helper whose session cannot be
    // proved gets a refusal, never the queue its turn never reads (the sidecar refuses one it spawned too).
    const helper = helperMail.unifiedHelperFor(binding);
    const res = helper ? await helperMail.send(binding, helper.sessionId, actionId, text)
      : isRuntimeChildWorkId(binding.helperId) ? { ok: false, status: 'not_delivered', reason: 'helper_unavailable' }
      : await sendSubagentControl(backendService.sidecarClient, {
        action: 'message', actionId, sessionId, parentRequestId: binding.streamId,
        toolCallId: binding.toolCallId, taskId: binding.childTaskId, agentId: binding.childAgentId,
        attemptId: binding.attemptId, text, expectedProvider: binding.provider, expectedModel: binding.model,
      });
    if (disposed) return { ok: false, status: 'not_delivered', reason: 'host_not_allowed', attemptId: binding.attemptId, actionId };
    const stillLive = bindingsByRef.get(controlRef) === binding;
    const { excerpt, truncated } = sanitizeExcerpt(text);
    let receiptStatus = res.ok === true && res.status === 'queued' ? 'queued'
      : res.status === 'unknown' ? 'delivery_unknown' : 'not_delivered';
    let receiptReason = res.reason ? String(res.reason).slice(0, 64) : '';
    let receiptIteration = null;
    const pendingKey = `${binding.attemptId}:${actionId}`;
    const early = pendingMessageStatuses.get(pendingKey);
    if (early) {
      pendingMessageStatuses.delete(pendingKey);
      const earlyDowngrade = early.status === 'not_delivered' && early.reason === 'truncated_from_prompt';
      if (early.status === 'included' || earlyDowngrade || receiptStatus === 'queued') {
        receiptStatus = early.status; receiptReason = early.reason || receiptReason; receiptIteration = early.iteration;
      }
    } else if (!stillLive && receiptStatus === 'queued') {
      receiptStatus = 'not_delivered'; receiptReason = settledAttempts.get(binding.attemptId) || 'settled_before_inclusion';
    }
    const entry = {
      action_id: actionId, status: receiptStatus, sender: sender === 'parent' ? 'parent' : 'owner',
      excerpt, counted: receiptStatus === 'queued' || receiptStatus === 'included',
      ...(truncated ? { truncated: true } : {}), ...(receiptReason ? { reason: receiptReason } : {}),
      ...(receiptIteration != null ? { iteration: receiptIteration } : {}),
      ...(Number.isSafeInteger(res.sequence) ? { sequence: res.sequence } : {}),
      provider: binding.provider, model: binding.model,
    };
    const sessionAlive = Boolean(captureSessionAuthority(backendService, sessionId));
    const receipt = sessionAlive ? recordReceipt(binding.attemptId, entry, sessionId) : entry;
    if (stillLive) {
      const nextUncertain = res.status === 'unknown';
      if (binding.uncertain !== nextUncertain) {
        binding.uncertain = nextUncertain;
        emitChanged({ kind: 'updated', sessionId, binding: serializeBinding(binding) });
      }
    }
    if (sessionAlive) emitChanged({ kind: 'messages', sessionId, attemptId: binding.attemptId, messages: cloneReceipts(receiptsByAttempt.get(binding.attemptId)) });
    const { counted: _c, ...publicReceipt } = receipt;
    const outcome = {
      ok: receiptStatus === 'queued' || receiptStatus === 'included', status: receiptStatus,
      ...(receiptReason ? { reason: receiptReason } : {}),
      attemptId: binding.attemptId, actionId, receipt: publicReceipt,
      provider: binding.provider, model: binding.model,
    };
    if (receiptStatus !== 'delivery_unknown') rememberAction(binding.attemptId, actionId, digest, outcome);
    return outcome;
  }

  // Row 257 1D: the runtime finished a helper's work; owner messages its turn never read are final.
  function noteHelperEnded(helperSessionId) {
    ensureNoticeFeed();
    if (!disposed && typeof helperSessionId === 'string' && helperSessionId) helperMail.helperEnded(helperSessionId);
  }

  // ---- row 257 1E: background helpers, promotion, notices --------------------------------------

  const unavailable = () => disposed || isHosted();
  const disabled = () => ({ ok: false, reason: 'disabled' });
  const invalid = () => ({ ok: false, reason: 'invalid' });

  function listBackground(raw) {
    if (unavailable()) return disabled();
    return hasClosedKeys(raw, LIST_LIVE_KEYS) ? background.list(raw) : invalid();
  }

  function stopBackground(raw) {
    if (unavailable()) return disabled();
    return hasClosedKeys(raw, STOP_BACKGROUND_KEYS) ? background.stop(raw) : invalid();
  }

  // Row 257 2A: a chat's helpers listed, read and messaged by helper session (the monitor's reads once the live binding is gone).
  const directory = createHelperDirectory({ backendService, log, unavailable, capabilitiesFor, helperMail,
    receipts: { byAttempt: receiptsByAttempt, sending: sendingByAttempt, pending: pendingMessageStatuses,
      lookup: lookupCachedAction, remember: rememberAction, record: recordReceipt, emit: emitChanged } });
  const listHelpers = (raw) => (unavailable() ? disabled() : directory.list(raw));
  const getHelperDetail = (raw) => (unavailable() ? disabled() : directory.detail(raw));
  const messageHelper = async (raw) => (unavailable() ? disabled() : directory.message(raw));
  // Row 257 2G: the owner launches a read-only background helper of a chat (no model involved).
  const ownerLaunch = createOwnerLaunch({ backendService, log, emit: emitChanged, unavailable });
  const launchHelper = async (raw) => (unavailable() ? disabled() : ownerLaunch.launch(raw));
  // Row 257 Wave 3: Follow up with a finished helper as its next attempt.
  const helperResume = createHelperResume({ backendService, log, emit: emitChanged, unavailable, hold: ownerLaunch.hold });
  const previewResume = async (raw) => (unavailable() ? disabled() : helperResume.preview(raw));
  const resumeHelper = async (raw) => (unavailable() ? disabled() : helperResume.resume(raw));

  // Row 257 Wave 4: the owner reviews a writing helper's worktree and merges, keeps or discards its edits.
  const helperWrite = (method) => async (raw) => {
    const port = unavailable() ? null : backendService?.helperWorktrees;
    return port ? port[method](raw) : disabled();
  };
  const noteHelperWorktree = ({ sessionId, helperSessionId } = {}) => emitChanged({ kind: 'helper_worktree', sessionId, helperSessionId });

  // A Stop that landed before its helper was created (publication cancels such a helper at once).
  function wasHelperCallStopped({ parentRequestId, callId, ordinal } = {}) {
    return stoppedCalls.has(stoppedCallKey(parentRequestId, callId, String(ordinal)))
      || stoppedCalls.has(stoppedCallKey(parentRequestId, callId, '0'));
  }

  // Moves a running foreground helper to the background through the runtime's own commit.
  function promote(raw) {
    if (unavailable()) return disabled();
    if (!hasClosedKeys(raw, PROMOTE_KEYS)) return { ok: false, status: 'rejected', reason: 'invalid' };
    const sessionId = cleanId(raw.sessionId, 256);
    const controlRef = cleanId(raw.controlRef);
    if (!sessionId || !controlRef) return { ok: false, status: 'rejected', reason: 'invalid' };
    const check = validateLiveBinding(sessionId, controlRef);
    if (check.error) return { ok: false, status: 'rejected', reason: check.error.reason };
    const { binding } = check;
    if (!backgroundOn()) return { ok: false, status: 'rejected', reason: 'disabled' };
    // Only a unified helper can move (found by its call and task while the binding has the placeholder id).
    const helper = helperMail.unifiedHelperFor(binding);
    if (!helper) return { ok: false, status: 'rejected', reason: 'unavailable' };
    try {
      const result = backendService.sessionRuntime?.children?.detach?.(helper.workId);
      if (result?.status === 'detached') return { ok: true, status: 'detached' };
      return { ok: false, status: 'rejected', reason: String(result?.reason || 'unavailable').slice(0, 64) };
    } catch (error) {
      log('WARN', 'subagent.promote_failed', { attemptId: binding.attemptId, code: typeof error?.code === 'string' ? error.code.slice(0, 64) : 'error' });
      return { ok: false, status: 'rejected', reason: 'unavailable' };
    }
  }

  function noticeAction(raw, apply) {
    if (unavailable()) return disabled();
    if (!hasClosedKeys(raw, NOTICE_KEYS)) return invalid();
    const sessionId = cleanId(raw.sessionId, 256);
    const attemptId = cleanId(raw.attemptId);
    if (!sessionId || !attemptId) return invalid();
    return apply(attemptId, sessionId) ? { ok: true } : { ok: false, reason: 'not_found' };
  }
  const markNotified = (raw) => noticeAction(raw, notices.markNotified);
  const dismissNotice = (raw) => noticeAction(raw, notices.dismiss);

  // The wake policy held reports back: one notice per chat per minute, nothing for any other reason. A larger
  // burst still gets its notice, with the count clamped.
  function noteWakeHeld({ sessionId, reason, count: rawCount } = {}) {
    if (unavailable() || !cleanId(sessionId, 256) || !HELD_REASONS.has(reason)
      || !Number.isSafeInteger(rawCount) || rawCount < 1) return false;
    const count = Math.min(rawCount, MAX_HELD_COUNT);
    const at = now();
    const last = wakeHeldAt.get(sessionId);
    if (last !== undefined && at - last < WAKE_NOTICE_WINDOW_MS) return false;
    setLru(wakeHeldAt, sessionId, at, MAX_TRACKED);
    emitChanged({ kind: 'wake_held', sessionId, reason, count });
    return true;
  }

  // A project's root changed or it was deleted: its helpers' live work ends. -> how many were asked to stop.
  // Stops the live work of a project's helpers. A deleted project's helpers have already moved to General, so the
  // delete names them.
  function cancelProjectHelpers(projectId, reason, helperSessionIds = null) {
    const id = cleanId(projectId, 256);
    if (unavailable() || !id) return 0;
    return background.cancelForProject(id, REASON_RE.test(reason) ? reason : 'project_changed', helperSessionIds);
  }

  function listLive(raw = {}) {
    if (raw !== undefined && !hasClosedKeys(raw, LIST_LIVE_KEYS)) return { ok: false, reason: 'invalid_params' };
    const filterSession = raw?.sessionId ? cleanId(raw.sessionId, 256) : '';
    if (raw?.sessionId !== undefined && !filterSession) return { ok: false, reason: 'invalid_params' };
    const bindings = [];
    for (const binding of bindingsByRef.values()) {
      if (!filterSession || binding.sessionId === filterSession) bindings.push(serializeBinding(binding));
    }
    return { ok: true, capabilities: capabilitiesFor(), bindings };
  }

  function listMessages(raw) {
    if (!hasClosedKeys(raw, LIST_MESSAGES_KEYS)) return { ok: false, reason: 'invalid_params' };
    const sessionId = cleanId(raw.sessionId, 256);
    const attemptId = cleanId(raw.attemptId);
    if (!sessionId || !attemptId) return { ok: false, reason: 'invalid_params' };
    const owner = receiptSessionByAttempt.get(attemptId);
    if (owner && owner !== sessionId) return { ok: false, reason: 'session_mismatch' };
    return { ok: true, attemptId, messages: owner === sessionId ? cloneReceipts(receiptsByAttempt.get(attemptId)) : [] };
  }

  function invalidateWhere(predicate, receiptStatus, reason) {
    for (const [ref, binding] of [...bindingsByRef.entries()]) {
      if (!predicate(binding)) continue;
      markPendingReceipts(binding.attemptId, receiptStatus, reason);
      dropBinding(ref, reason);
    }
  }

  function invalidateStream(streamId, reason = 'stream_ended') {
    const id = String(streamId || '').trim();
    if (!id) return;
    setLru(invalidatedStreams, id, reason, MAX_ACTION_CACHE);
    streamAuthorityByStream.delete(id);
    invalidateWhere((b) => b.streamId === id, 'not_delivered', reason);
  }

  function invalidateSession(sessionId, reason = 'session_invalidated') {
    const id = String(sessionId || '').trim();
    if (!id) return;
    for (const [sid, entry] of [...streamAuthorityByStream.entries()]) {
      if (entry.sessionId === id) { setLru(invalidatedStreams, sid, reason, MAX_ACTION_CACHE); streamAuthorityByStream.delete(sid); }
    }
    invalidateWhere((b) => b.sessionId === id, 'not_delivered', reason);
    for (const [att, owner] of [...receiptSessionByAttempt.entries()]) {
      if (owner === id) { receiptsByAttempt.delete(att); receiptSessionByAttempt.delete(att); }
    }
    for (const [k, entry] of [...pendingMessageStatuses.entries()]) if (entry.sessionId === id) pendingMessageStatuses.delete(k);
    if (reason === 'session_deleted') notices.dropSession(id);
    emitChanged({ kind: 'session_cleared', sessionId: id, reason });
  }

  function invalidateProject(projectId, reason = 'project_changed') {
    const id = String(projectId || '').trim();
    if (!id) return;
    for (const [sid, entry] of [...streamAuthorityByStream.entries()]) {
      if (entry.authority?.projectId === id) { setLru(invalidatedStreams, sid, reason, MAX_ACTION_CACHE); streamAuthorityByStream.delete(sid); }
    }
    invalidateWhere((b) => b.authority?.projectId === id, 'not_delivered', reason);
    emitChanged({ kind: 'project_cleared', projectId: id, reason });
  }

  function invalidateAll(reason = 'sidecar_reset') {
    for (const sid of [...streamAuthorityByStream.keys()]) setLru(invalidatedStreams, sid, reason, MAX_ACTION_CACHE);
    streamAuthorityByStream.clear();
    invalidateWhere(() => true, 'delivery_unknown', reason);
    actionCache.clear();
  }

  function handleProcessChanged(nextProcess) {
    for (const [sid, entry] of [...streamAuthorityByStream.entries()]) {
      if (entry.process && entry.process !== nextProcess) {
        setLru(invalidatedStreams, sid, 'producer_replaced', MAX_ACTION_CACHE);
        streamAuthorityByStream.delete(sid);
      }
    }
    invalidateWhere((b) => Boolean(b.process && b.process !== nextProcess), 'delivery_unknown', 'producer_replaced');
  }

  function markAllUncertain(reason = 'transport_unavailable') {
    for (const binding of bindingsByRef.values()) {
      binding.uncertain = true;
      emitChanged({ kind: 'updated', sessionId: binding.sessionId, binding: serializeBinding(binding) });
    }
    if (reason) log('WARN', 'subagent.control_uncertain', { reason, count: bindingsByRef.size });
  }

  function getBindingByRef(controlRef) {
    return bindingsByRef.get(controlRef) || null;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    helperMail.dispose();
    try { unwatchMail?.(); } catch { /* nothing to release */ }
    unwatchMail = null;
    watchedMessages = null;
    ownerStops.clear(); stoppedCalls.clear(); wakeHeldAt.clear();
    bindingsByRef.clear(); refByAttemptKey.clear(); streamAuthorityByStream.clear(); invalidatedStreams.clear();
    receiptsByAttempt.clear(); receiptSessionByAttempt.clear(); pendingMessageStatuses.clear();
    settledAttempts.clear(); actionCache.clear();
  }

  return {
    capabilitiesFor, captureSessionAuthority: (sessionId) => captureSessionAuthority(backendService, sessionId),
    dispose, enrichToolResultMetadata, getBindingByRef, handleProcessChanged, invalidateAll,
    invalidateProject, invalidateSession, invalidateStream, listLive, listMessages, noteHelperEnded,
    markAllUncertain, observeAgentStatus, observeMessageStatus, registerStream, sendMessage, stopHelper,
    stopHelperSession, listBackground, stopBackground, promote, markNotified, dismissNotice, noteWakeHeld,
    cancelProjectHelpers, wasOwnerStopped, wasHelperCallStopped, listHelpers, getHelperDetail, messageHelper, launchHelper, previewResume, resumeHelper,
    noteHelperWorktree, reviewHelperEdits: helperWrite('review'), mergeHelperEdits: helperWrite('merge'),
    keepHelperEdits: helperWrite('keep'), discardHelperEdits: helperWrite('discard'),
    openAsChat: createOpenAsChat({ backendService, log, emit: emitChanged, unavailable }), // row 257 2F: the owner's "Open as full chat"
  };
}

module.exports = { MAX_MESSAGES_PER_ATTEMPT, MAX_MESSAGE_BYTES, createSubagentControlService };
