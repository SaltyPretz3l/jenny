'use strict';

const { randomUUID } = require('node:crypto');
const { t } = require('../i18n-main');
const { InferenceOperations } = require('../session-runtime/inference-operations');
const { agreedProtocolClient, assertRuntimeInferenceProtocol } = require('../session-runtime/inference-protocol');
const { captureSessionRuntimeProviderRoute, assertSessionRuntimeProviderRouteCurrent } = require('./session-runtime-provider-route');
const { assertChatTurnAdmissible } = require('./chat-turn-admission');
const { assertSessionAdmissible } = require('./chat-stream-admission');
const { getTrustedExecutionBinding } = require('./session-execution-authority');
const { retainRuntimeSettlementHandler } = require('./sidecar-client-request-rpc');
const { RUNTIME_ERROR_CODES } = require('./error-codes');
const { preemptAuxiliaryInference, registerPreemptibleAuxiliary } = require('./auxiliary-preemption');
const {
  assertForceLocalAllows, assertForceLocalServes, assertSessionLockdownAllowsEngine, isChatOrParentLocked, isLocalEngine, isSessionOfflineLockdownActive,
  openAiCompatibleUrlFromService,
} = require('./session-lockdown-gate');
const { liveTeamSelection, otherChatRefusal } = require('./team-engine-models');
const { SECOND_SLOT } = require('./turn-stack-slot');
const { takeAuxiliaryUsage } = require('../usage-auxiliary');
const { noteSecondStackMissing, secondStackHolds } = require('./second-model-stack');

const METHODS = new Set([
  'suggestions.generate', 'commit.generate_message', 'chat.compact', 'memory.reflect', 'handoff.generate_note',
  'session.generate_title', 'prompt.enhance', 'project.generate_recap', 'skills.draft_from_chat', 'approval.explain',
]);
// Session-scoped methods hold the session's turn lease and captured authority.
const SCOPED_METHODS = new Set(['chat.compact', 'memory.reflect', 'handoff.generate_note']);
// While a team model is loaded only the chat that chose it may use it (its compaction and handoff note,
// which check that themselves); reflection and naming are refused by the local-only route check below.
const TEAM_CHAT_METHODS = new Set(['chat.compact', 'handoff.generate_note', 'memory.reflect', 'session.generate_title']);
// What may run on a chat's own model instead of the loaded one.
const SECOND_STACK_METHODS = new Set(['chat.compact', 'handoff.generate_note', 'approval.explain']);
// Read one chat's text while that chat's own turn holds its lease, so they cannot be scoped (row 289). They must
// name the chat: its lock is checked as a scoped call's is, and the lanes count the request as that chat's.
const CHAT_READING_METHODS = new Set(['approval.explain']);
const unsettledRequests = new WeakMap();

function admissionError(reason) {
  const error = new Error(t('error.runtime.resourceLimitExceeded', 'Resource limit exceeded.'));
  error.code = RUNTIME_ERROR_CODES.RESOURCE_EXCEEDED;
  error.reason = reason;
  error.retryable = true;
  return error;
}

// A reply holds the chat or the engine: the request only has to wait. A running reply is refused by `code`
// (assertSessionAdmissible), a full lane by `reason`.
function isBusyRefusal(error) {
  return [error?.code, error?.reason].some(value => value === 'session_busy' || value === 'lane_capacity');
}

// Auxiliary requests consume inference capacity without manufacturing a session,
// project grant, transcript, or durable autonomous run. A `preemptible` request
// (background work) is cancelled by chat admission; see auxiliary-preemption.js.
// `cancelSignal` is a person's stop of a preemptible request: it asks the sidecar to stop and keeps the
// lane and the registration until it answers, so a send right after it waits instead of being refused.
async function requestRuntimeInference(service, method, params, {
  signal, cancelSignal = null, timeoutMs, sessionId = null, consumeResult = value => value, preemptible = false, engineType = null,
  stack = null, // { engineType, model }: a chat's own cloud model on the second stack (row 212)
  usageSessionId = '', // the chat an unscoped call's usage also counts in; grants nothing
} = {}) {
  if (!METHODS.has(method)) throw new TypeError('runtime_auxiliary_method_invalid');
  const scoped = SCOPED_METHODS.has(method);
  const readsChat = CHAT_READING_METHODS.has(method);
  // Reflection is the only caller that pins its route to a captured engine.
  const reflect = method === 'memory.reflect';
  // Background reflection and chat naming read a chat's text: it never leaves the machine.
  const localOnly = reflect || method === 'session.generate_title';
  if (typeof consumeResult !== 'function' || (engineType !== null && !reflect) || (stack && !SECOND_STACK_METHODS.has(method)) || (scoped
    ? typeof sessionId !== 'string' || !sessionId.trim() || params?.session_id !== sessionId
    : sessionId !== null) || (readsChat && !(typeof usageSessionId === 'string' && usageSessionId.trim()))) {
    throw new TypeError('runtime_auxiliary_scope_invalid');
  }
  if (stack && !service?.sessionRuntime) throw admissionError('runtime_unavailable');
  if (!TEAM_CHAT_METHODS.has(method) && liveTeamSelection(service)) throw otherChatRefusal();
  const runtime = service?.sessionRuntime;
  const client = service?.sidecarClient;
  if (!runtime) {
    // Reflection's consent re-check needs the session lease only the runtime grants,
    // and a local-only request needs the route check only the runtime can make.
    if (localOnly || readsChat || Object.hasOwn(service?.featureFlags || {}, 'session_runtime')) {
      throw admissionError('runtime_unavailable');
    }
    // Embedded legacy adapters without application composition retain their
    // existing request contract. Production declares the flag, even when OFF.
    const result = method === 'chat.compact'
      ? await client.chatCompact(sessionId, params.messages, { signal, timeoutMs })
      : await client.request(method, params, { signal, timeoutMs });
    return await consumeResult(takeAuxiliaryUsage(service, sessionId || usageSessionId, result));
  }
  if (!(client?.runtimeOperationHandlers instanceof Map) || !client.process || !runtime.lanes) {
    throw admissionError('runtime_bridge_unavailable');
  }
  // Compact and the handoff note are asked for by a person: background work gives way, as it does to a message.
  if (SECOND_STACK_METHODS.has(method)) await preemptAuxiliaryInference(service, { reason: method });
  const assertProtocol = () => assertRuntimeInferenceProtocol(stack ? agreedProtocolClient(client) : client);
  assertProtocol();
  const pending = unsettledRequests.get(service) || new Map();
  unsettledRequests.set(service, pending);
  if (pending.size >= 64) throw admissionError('runtime_unresolved_capacity');
  const route = captureSessionRuntimeProviderRoute(service, stack || (engineType === null ? {} : { engineType }));
  if (localOnly && (route.resource_class !== 'local'
    || !isLocalEngine(route.engine_type, openAiCompatibleUrlFromService(service), service.currentModel))) {
    throw admissionError('runtime_route_not_local');
  }
  const requestId = `aux_${randomUUID()}`;
  const sourceProcess = client.process;
  let binding;
  let trusted;
  let turnLease;
  let gateway;
  let unregister;
  let preemption;
  let responded = false;
  let sessionIdentity;
  const readSessionIdentity = () => {
    const session = service.sessionStore?.getSession?.(sessionId);
    if (!session) throw admissionError('runtime_session_unavailable');
    return JSON.stringify([session.session_incarnation || '', session.created_at || '']);
  };
  // Lockdown may have gone on since the caller chose the route (JB-682).
  const assertLockAllows = (active) => assertSessionLockdownAllowsEngine({
    active,
    engineType: route.engine_type, openAiCompatibleApiUrl: openAiCompatibleUrlFromService(service),
    model: stack?.model || service.currentModel,
  });
  const assertCurrent = () => {
    if (runtime.scheduler?.closing === true || runtime.shutdownRequest) throw admissionError('runtime_closing');
    if (signal?.aborted || client.process !== sourceProcess) throw admissionError('runtime_request_stale');
    assertProtocol();
    assertSessionRuntimeProviderRouteCurrent(service, route);
    trusted?.assertCurrent();
    if (scoped && readSessionIdentity() !== sessionIdentity) throw admissionError('runtime_session_stale');
    assertChatTurnAdmissible(service, sessionId, route);
    // The route names the engine only; Ollama can have a hosted model loaded.
    const loaded = { engineType: route.engine_type, model: stack?.model || service.currentModel };
    assertForceLocalAllows(service, loaded);
    assertForceLocalServes(service, loaded);
    if (readsChat) {
      const chat = service.sessionStore.peekSessionSummary(usageSessionId);
      if (!chat) throw admissionError('runtime_session_unavailable');
      assertLockAllows(isChatOrParentLocked(service, chat));
    }
    if (scoped) {
      assertLockAllows(isSessionOfflineLockdownActive(service.featureFlags, service.sessionStore.getSession(sessionId)));
      assertSessionAdmissible(service, { sessionId, store: service.sessionStore });
    }
  };
  const releaseConfirmed = () => {
    unregister?.();
    pending.delete(requestId);
    const lease = turnLease;
    turnLease = null;
    if (lease) runtime.lanes.release(lease, { producerSettled: true });
  };
  const handler = value => {
    const result = gateway.handle(value);
    const state = gateway.snapshot();
    if (state.closed && !state.active && !state.reserved && !state.quarantined) releaseConfirmed();
    return result;
  };
  try {
    if (scoped) {
      if (!service.sessionExecutionAuthority) throw admissionError('runtime_authority_unavailable');
      sessionIdentity = readSessionIdentity();
      binding = service.sessionExecutionAuthority.captureSession(sessionId, {
        requestId, signal, mode: 'chat', readOnly: true,
      });
      trusted = getTrustedExecutionBinding(binding);
      if (!trusted) throw admissionError('runtime_authority_unavailable');
      assertCurrent();
      const turn = runtime.lanes.tryAcquireTurn({ sessionId, route, signal });
      if (turn.status !== 'granted') throw admissionError(turn.reason);
      turnLease = turn.lease;
      assertCurrent();
    }
    const authorityRevision = trusted?.authorityRevision || randomUUID();
    gateway = new InferenceOperations({ lanes: runtime.lanes, route, requestId,
      sessionId, authorityRevision, assertCurrent, holderSessionId: readsChat ? usageSessionId : null });
    assertCurrent();
    const reservation = gateway.reserveInitial();
    if (reservation.status !== 'granted') throw admissionError(reservation.reason);
    const inferenceContext = Object.freeze({ schema_version: 1, request_id: requestId,
      session_id: sessionId, authority_revision: authorityRevision, engine_type: route.engine_type });
    unregister = retainRuntimeSettlementHandler(client, requestId, handler);
    client.runtimeOperationHandlers.set(requestId, handler);
    pending.set(requestId, gateway);
    assertCurrent();
    // Another chat may have loaded its model there since: this chat's text goes to its own model or nowhere.
    if (stack && !secondStackHolds(service, stack)) throw admissionError('runtime_model_switched');
    if (preemptible) preemption = registerPreemptibleAuxiliary(service, { requestId, method, sessionId, signal });
    cancelSignal?.addEventListener('abort', () => preemption?.cancelProducer('user_cancel'), { once: true });
    // Recorded before the checks below: a result this chat may no longer use was still paid for.
    const result = takeAuxiliaryUsage(service, sessionId || usageSessionId, await client.request(method, {
      ...params, ...(stack ? { stack_slot: SECOND_SLOT } : {}), request_id: requestId, inference_context: inferenceContext,
    }, {
      signal: preemption?.signal || signal, timeoutMs, requestKey: requestId,
    }));
    responded = true;
    assertCurrent();
    // Canonical compaction writes execute while this session's lane and captured
    // authority are still held; releasing capacity may invoke synchronous observers.
    if (scoped && (gateway.snapshot().active || gateway.snapshot().quarantined)) {
      throw admissionError('runtime_cleanup_uncertain');
    }
    preemption?.assertNotPreempted();
    return await consumeResult(result, { assertNotPreempted: () => preemption?.assertNotPreempted() });
  } catch (error) {
    if (stack) noteSecondStackMissing(service, error); // the next try loads it again
    // No sidecar answer (`rpc` is its error reply): the producer may still run.
    if (preemption && !responded && !error?.rpc) {
      preemption.cancelProducer(signal?.aborted ? 'transport_abort' : 'timeout');
    }
    throw preemption ? preemption.mapError(error) : error;
  } finally {
    if (client.runtimeOperationHandlers.get(requestId) === handler) client.runtimeOperationHandlers.delete(requestId);
    // A returned RPC is not proof that every provider reader has stopped.
    // Confirmed per-attempt settlements release capacity; unresolved leases stay.
    if (binding) service.sessionExecutionAuthority.close(binding);
    const outcome = gateway?.close();
    if (!outcome?.quarantined) {
      releaseConfirmed();
    } else {
      if (turnLease) runtime.lanes.release(turnLease, { producerSettled: false });
      service._emitServiceLog?.('ERROR', 'session_runtime.inference_cleanup_uncertain', {
        request_id: requestId, method, quarantined: outcome.quarantined,
      });
    }
    // Only after the lease is released or quarantined: preemption waits on this.
    preemption?.settle();
  }
}

// Auxiliary operations still unsettled for this service: the chat GPU handoff
// refuses to evict the chat engine while any is in flight (an evicted engine
// would strand a suggestion/compaction request mid-generation).
function pendingRuntimeInferenceCount(service) {
  return unsettledRequests.get(service)?.size || 0;
}

module.exports = { isBusyRefusal, pendingRuntimeInferenceCount, requestRuntimeInference };
