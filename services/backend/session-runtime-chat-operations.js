'use strict';

const { APPLICATION_TURN_DIGEST, narrowDigestToolPreferences } = require('./application-turns');
const { RuntimeOperations } = require('../session-runtime/operations');
const { captureSessionRuntimeProviderRoute, assertSessionRuntimeProviderRouteCurrent } = require('./session-runtime-provider-route');
const { assertNotNested, assertSpecialistOn, helperGate, narrowSpecialistPreferences } = require('../specialists/specialist-service');
const { PEER_MESSAGE_TOOL, offersPeerMessages } = require('../session-runtime/helper-peers');
const { bindRuntimeInferenceBudget, assertRuntimeWork, childAccess } = require('../session-runtime/runtime-work-authority');

// A row 86 digest turn's authority is read-only and limited to the digest's read tools.
// Row 257 Wave 5: a specialist's helper is held to its own tool list, and its gate is asked before every call.
function executionOptionsFor(request, cancellation, service = null) {
  const planMode = request.normalizedPreferences?.plan_mode === true;
  const digest = request.applicationTurn === APPLICATION_TURN_DIGEST;
  return {
    signal: cancellation?.signal || null,
    mode: planMode ? 'plan' : 'assist',
    readOnly: request.runtimeChildReadOnly === true || digest,
    toolPreferences: narrowSpecialistPreferences(digest ? narrowDigestToolPreferences(request.toolPreferences) : request.toolPreferences,
      request.runtimeHelperSpecialist),
    callGate: helperGate(service, request),
    keepsNotes: Boolean(request.runtimeHelperSpecialist?.memory),
    approvalMode: request.approvalMode,
    handoffPreparation: request.sessionHandoffPreparation,
    commitOnly: request.proposalDecision?.choice === 'commit',
  };
}

// Row 179: under a cloud turn, a ready local subagent engine is one more
// admission route for that turn's delegate children (the `local` lane).
function localHelperRoutes(service, route) {
  if (route?.resource_class !== 'cloud' || service?.getLocalSubagentEngineStatus?.()?.ready !== true) return [];
  try {
    const candidate = captureSessionRuntimeProviderRoute(service, { engineType: 'openai-compatible' });
    return candidate.resource_class === 'local' ? [candidate] : [];
  } catch (_error) {
    // An unavailable helper never blocks the cloud turn; its children are refused.
    return [];
  }
}

// Row 257 Wave 4: where a writing helper writes, from its own record, for its request; null for anything else.
function helperWriteOf(service, work) {
  if (work.input.kind !== 'child_chat' || childAccess(work.input.request) === 'read') return null;
  const write = service.sessionStore.getSessionSummary(work.session_id)?.helper_meta?.write;
  return write ? { schema_version: 1, kind: write.kind, branch: write.branch || '', parent_dirty: write.parent_dirty === true } : null;
}

// Row 257 Wave 6: the message tool is offered to a helper with others in its run, unless a specialist's list leaves it out.
function mayMessagePeers(service, work, request) {
  if (work.input.kind !== 'child_chat') return false;
  const list = request.runtimeHelperSpecialist?.tools;
  return (!list || list.includes(PEER_MESSAGE_TOOL)) && offersPeerMessages(service, work.session_id, request);
}

// Construct only inside the adapter's pre-start cleanup boundary: budget reads
// can fail after canonical claim, before any provider has acquired a worker.
function createRuntimeChatOperations(adapter, { work, route, context, assertCurrent, onSettled }) {
  const specialist = work.input.kind === 'child_chat' ? context.request.runtimeHelperSpecialist || null : null;
  assertNotNested(context.request);
  assertSpecialistOn(adapter.service, specialist);
  // Configured local fallback stays in the admitted turn's resource class.
  // Engine selection still belongs to the sidecar's trusted RuntimeConfig.
  const fallbackRoutes = route.resource_class === 'local'
    ? ['ollama', 'vllm', 'openai-compatible', 'mock'].filter(engine => engine !== route.engine_type)
      .flatMap(engineType => {
        try {
          const candidate = captureSessionRuntimeProviderRoute(adapter.service, { engineType });
          return candidate.resource_class === route.resource_class ? [candidate] : [];
        } catch (_error) {
          // An unavailable optional fallback cannot prevent the primary route.
          // Any later attempt to use that uncaptured route is refused by admission.
          return [];
        }
      }) : [];
  const helperRoutes = localHelperRoutes(adapter.service, route);
  const check = () => {
    assertCurrent();
    if (work.input.kind === 'child_chat') assertRuntimeWork(adapter.budgetStore, adapter.service, work, context);
  };
  const gateway = new RuntimeOperations({ helper: work.input.kind === 'child_chat' ? context.request.runtimeHelper || null : null,
    helperWrite: helperWriteOf(adapter.service, work), helperSpecialist: specialist,
    helperFork: context.request.runtimeHelperFork === true,
    helperPeers: mayMessagePeers(adapter.service, work, context.request),
    sharedEditAllowed: () => Boolean(adapter.service.sessionStore.peekSessionSummary(work.session_id)?.helper_write_state?.confirmed_at),
    children: adapter.service.sessionRuntime?.children?.bind({ work, context, assertCurrent }), inference: {
    lanes: adapter.lanes,
    initialLease: context.initialInferenceLease || null,
    fallbackRoutes,
    helperRoutes,
    assertRouteCurrent: candidate => assertSessionRuntimeProviderRouteCurrent(adapter.service, candidate),
    budget: bindRuntimeInferenceBudget(adapter.budgetStore, adapter.service, work, context),
    route,
    requestId: context.lease.identity.streamId,
    sessionId: work.session_id,
    background: () => adapter.service.sessionRuntime?.backgroundClass?.(work) || null,
    authorityRevision: context.trusted.authorityRevision,
    getAuthorityRevision: () => context.trusted.authorityRevision,
    assertCurrent: check,
  }, tools: {
    broker: adapter.resourceBroker,
    pathResolver: adapter.pathResolver,
    executionAuthority: adapter.service.sessionExecutionAuthority,
    binding: context.binding,
    sandboxCommands: adapter.service.commandSandbox?.enabled === true || adapter.service.hostMode === 'server',
    onSettled,
    log: (level, event, details) => adapter.service._emitServiceLog?.(level, event, details),
  } });
  return gateway;
}

module.exports = { createRuntimeChatOperations, executionOptionsFor, localHelperRoutes };
