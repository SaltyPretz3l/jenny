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
  MAX_RECEIPT_ATTEMPTS, RECEIPT_STATUS_SET, STOP_KEYS, authorityMatches, captureSessionAuthority, cleanId,
  cloneReceipts, digestOf, hasClosedKeys, mirrorStoppingToActiveTurn, newControlRef, sanitizeExcerpt,
  setLru, validateMessagePayload,
} = require('./subagent-control-helpers');
const { negotiatedSubagentControlCapabilities } = require('../session-runtime/inference-protocol');
const { isRecord } = require('../value-utils');

function createSubagentControlService({ backendService, emit = () => {}, log = () => {} } = {}) {
  const bindingsByRef = new Map();
  const refByAttemptKey = new Map();
  const streamAuthorityByStream = new Map();
  const invalidatedStreams = new Map();
  const receiptsByAttempt = new Map();
  const receiptSessionByAttempt = new Map();
  const pendingMessageStatuses = new Map();
  const settledAttempts = new Map();
  const actionCache = new Map();
  let disposed = false;

  const isHosted = () => backendService?.hostMode === 'server';
  const emitChanged = (payload) => {
    if (disposed) return;
    try { emit(payload); } catch { /* advisory bridge push */ }
  };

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

  function computeEligibility(binding) {
    const caps = capabilitiesFor();
    const isWrite = binding.mode === 'write';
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
    return { canStop: !stopReason, canMessage: !messageReason, stopReason, messageReason };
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

  function markPendingReceipts(attemptId, status, reason) {
    const list = receiptsByAttempt.get(attemptId);
    if (!list?.length) return false;
    let changed = false;
    for (const item of list) {
      if (item.status === 'queued') {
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
    if (binding.status !== 'stopping' && ['running', 'queued', 'stopping'].includes(event.status)) {
      binding.status = event.status;
    }
    if (event.provider) binding.provider = String(event.provider).trim();
    if (event.model) binding.model = String(event.model).trim();
    if (event.reasoningEffort) binding.reasoningEffort = String(event.reasoningEffort).trim();
    if (typeof event.routeBound === 'boolean') binding.routeBound = event.routeBound;
    if (event.childLabel) binding.label = String(event.childLabel).trim().slice(0, 80);
    if (event.helperId && !binding.helperId) binding.helperId = String(event.helperId).trim();
    binding.uncertain = false;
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
      markPendingReceipts(attemptId, 'not_delivered', dropReason);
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
    if (binding.mode === 'write') {
      return rememberAction(binding.attemptId, actionId, digest, {
        ok: false, status: 'rejected', reason: 'write_helper_unsupported', attemptId: binding.attemptId,
      });
    }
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
    if (binding.mode === 'write') return { ok: false, status: 'not_delivered', reason: 'write_helper_unsupported' };
    if (!capabilitiesFor().message) return { ok: false, status: 'not_delivered', reason: 'capability_disabled' };
    if (binding.status === 'stopping') return { ok: false, status: 'not_delivered', reason: 'stopping' };
    if (binding.status === 'queued' && !binding.routeBound) return { ok: false, status: 'not_delivered', reason: 'route_unbound' };
    if ((expectedProvider && expectedProvider !== binding.provider) || (expectedModel && expectedModel !== binding.model)) {
      return { ok: false, status: 'not_delivered', reason: 'route_mismatch', provider: binding.provider, model: binding.model };
    }
    const prior = receiptsByAttempt.get(binding.attemptId) || [];
    const accepted = prior.filter((r) => r.counted === true || r.status === 'queued' || r.status === 'included').length;
    if (accepted >= MAX_MESSAGES_PER_ATTEMPT) return { ok: false, status: 'not_delivered', reason: 'queue_full' };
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
    const gate = messageGateError(binding, expectedProvider, expectedModel);
    if (gate) return gate;
    const res = await sendSubagentControl(backendService.sidecarClient, {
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
    bindingsByRef.clear(); refByAttemptKey.clear(); streamAuthorityByStream.clear(); invalidatedStreams.clear();
    receiptsByAttempt.clear(); receiptSessionByAttempt.clear(); pendingMessageStatuses.clear();
    settledAttempts.clear(); actionCache.clear();
  }

  return {
    capabilitiesFor, captureSessionAuthority: (sessionId) => captureSessionAuthority(backendService, sessionId),
    dispose, enrichToolResultMetadata, getBindingByRef, handleProcessChanged, invalidateAll,
    invalidateProject, invalidateSession, invalidateStream, listLive, listMessages,
    markAllUncertain, observeAgentStatus, observeMessageStatus, registerStream, sendMessage, stopHelper,
  };
}

module.exports = { MAX_MESSAGES_PER_ATTEMPT, MAX_MESSAGE_BYTES, createSubagentControlService };
