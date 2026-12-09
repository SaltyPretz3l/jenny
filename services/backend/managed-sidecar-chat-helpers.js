// Stateless helpers for the managed-sidecar chat orchestrator. They depend only
// on Node globals and leaf helpers, never on the orchestrator, so the import
// direction stays one-way (managed-sidecar-chat.js -> this module).

const {
  recordServicePhasePercentile,
} = require('./phase-percentiles-aggregator');
const {
  CHAT_STREAM_SETTLEMENT_MARGIN_MS,
  CHAT_STREAM_IDLE_ACTIVITY_CEILING_MS,
  MANAGED_LOCAL_MAX_LOOP_WALL_SECONDS,
} = require('./chat-stream-admission');
const {
  applyCompactionSnapshotForChatSend,
  fingerprintCompactionPrefix,
} = require('./session-compaction-snapshot');
const { buildPreparedMessages } = require('./chat-stream-reasoning');
const { teamSpeakersFor } = require('./team-speakers');
const { buildResumePayload } = require('../session-recovery-service');
const { requestToolPreferences } = require('./backend-service-utils');
const { withDirectoryToolGate } = require('./session-directory-tool-gate');
const { withPrimarySettingsToolGate } = require('./primary-settings-tool-gate');
const { withRunViewToolGate } = require('./run-view-tool-gate');
const { withComputerToolGate } = require('./computer-use-tool-gate');
const { withLspToolGate } = require('./lsp-tool-gate');
const { APPLICATION_TURN_DIGEST, narrowDigestToolPreferences } = require('./application-turns');
const { admitSessionHandoffForTurn } = require('./session-handoff-context');
const { admitSessionMailForTurn } = require('./session-mail-admission');
const { supportsSessionHandoffContext, supportsSessionMessageContext } = require('../session-runtime/inference-protocol');

// Electron-side stream ceilings, keyed by engine type to mirror the sidecar's
// cloud loop profile (sidecar/ai/routing/iteration_limits.py). The sidecar
// grants cloud frontier engines a 28,800s turn wall clock and 1,800s silent
// tool calls; the Electron ceilings must stay strictly WIDER than those so the
// sidecar's graceful wind-down/timeout always fires before Electron's hard
// abort (which also forces a sidecar restart). The local idle ceiling is
// derived from the configured working-time limit plus a 60s settlement margin.
// The absolute backstop remains finite and expands when that margin exceeds it.
const CLOUD_ENGINE_TYPES = new Set(['chatgpt', 'codex-cli', 'api-provider']);
const CHAT_STREAM_ABSOLUTE_TIMEOUT_MS = 1_800_000;
// 1,800s cloud per-tool timeout + 60s margin: a silent (non-streaming) tool
// call may legitimately produce no stream events for its full budget.
const CLOUD_CHAT_STREAM_IDLE_TIMEOUT_MS = 1_860_000;
// 28,800s cloud wall clock + 600s margin.
const CLOUD_CHAT_STREAM_ABSOLUTE_TIMEOUT_MS = 29_400_000;

function resolveChatStreamCeilings(
  engineType,
  localMaxLoopWallSeconds = MANAGED_LOCAL_MAX_LOOP_WALL_SECONDS
) {
  const cloud = CLOUD_ENGINE_TYPES.has(String(engineType || '').trim().toLowerCase());
  const localWallMs = Math.max(Number(localMaxLoopWallSeconds) || 0, 1) * 1_000;
  // 2026-08-30: idle is capped independently of the working-time budget so the
  // hang detector still fires in minutes (a healthy turn's silent stretches
  // are bounded by tool timeouts / chunk-inactivity, and human waits pause the
  // clock); only the absolute backstop scales with the full wall budget.
  const localIdleTimeoutMs = Math.min(localWallMs, CHAT_STREAM_IDLE_ACTIVITY_CEILING_MS)
    + CHAT_STREAM_SETTLEMENT_MARGIN_MS;
  const localAbsoluteFloorMs = localWallMs + CHAT_STREAM_SETTLEMENT_MARGIN_MS;
  return {
    idleTimeoutMs: cloud ? CLOUD_CHAT_STREAM_IDLE_TIMEOUT_MS : localIdleTimeoutMs,
    absoluteTimeoutMs: cloud
      ? CLOUD_CHAT_STREAM_ABSOLUTE_TIMEOUT_MS
      : Math.max(CHAT_STREAM_ABSOLUTE_TIMEOUT_MS, localAbsoluteFloorMs),
  };
}

// Per-turn stream watchdog: an idle timer re-armed on every observable stream
// event (a healthy turn that keeps producing output runs indefinitely) plus an
// absolute wall-clock backstop so a pathological tight-loop event stream can't
// keep a turn alive forever. Starts on the local ceilings; applyEngineType()
// re-resolves them (and re-arms both timers) once the turn's engine is known.
// pauseForApproval() pauses both clocks; human response time is not model work.
// Its resume({ freshBudget: true }) renews the absolute backstop to a full
// budget for a plan-build approval, mirroring the sidecar's _fresh_build_budget
// (dogfood HB-026: the build leg outlived a backstop armed at the original send).
function createChatStreamWatchdog({
  isAborted,
  onTimeout,
  localMaxLoopWallSeconds = MANAGED_LOCAL_MAX_LOOP_WALL_SECONDS,
}) {
  let idleTimer = null;
  let absoluteTimer = null;
  let absoluteRemainingMs = 0;
  let absoluteStartedAt = 0;
  // Depth counter, not a boolean: an approval request can arrive while an
  // ask_user wait already holds the clocks, and the inner resume must not
  // restart them while the outer human wait is still pending.
  let approvalPauseDepth = 0;
  let freshBudgetOnResume = false;
  let ceilings = resolveChatStreamCeilings('', localMaxLoopWallSeconds);
  function pauseIdle() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }
  // Stream activity must NOT end an approval pause. Notifications keep arriving
  // while a human decides -- a monitor started earlier in the turn emits, say --
  // and treating those as "the turn resumed" re-armed both clocks mid-decision,
  // so a slow approval aborted the turn on an idle timeout it never earned.
  // Only resumeAfterApproval(), handed out by pauseForApproval(), ends the pause.
  function noteActivity() {
    if (isAborted() || approvalPauseDepth > 0) {
      return;
    }
    pauseIdle();
    idleTimer = setTimeout(() => {
      onTimeout(`Managed chat stream idle for ${ceilings.idleTimeoutMs}ms with no activity.`);
    }, ceilings.idleTimeoutMs);
    if (typeof idleTimer.unref === 'function') {
      idleTimer.unref();
    }
  }
  function armAbsolute({ reset = true } = {}) {
    if (absoluteTimer) {
      clearTimeout(absoluteTimer);
    }
    if (reset || absoluteRemainingMs <= 0) {
      absoluteRemainingMs = ceilings.absoluteTimeoutMs;
    }
    absoluteStartedAt = Date.now();
    absoluteTimer = setTimeout(() => {
      onTimeout(`Managed chat stream exceeded absolute cap of ${ceilings.absoluteTimeoutMs}ms.`);
    }, absoluteRemainingMs);
    if (typeof absoluteTimer.unref === 'function') {
      absoluteTimer.unref();
    }
  }
  function applyEngineType(engineType) {
    ceilings = resolveChatStreamCeilings(engineType, localMaxLoopWallSeconds);
    armAbsolute();
    noteActivity();
  }
  // Returns its own resume so the two cannot be wired up apart. Each resume is
  // idempotent, and the clocks restart only when every outstanding pause has
  // resumed (see approvalPauseDepth above).
  function pauseForApproval() {
    pauseIdle();
    if (absoluteTimer) {
      clearTimeout(absoluteTimer);
      absoluteTimer = null;
      absoluteRemainingMs = Math.max(
        absoluteRemainingMs - Math.max(Date.now() - absoluteStartedAt, 0),
        1
      );
    }
    approvalPauseDepth += 1;
    let resumed = false;
    return function resumeAfterApproval({ freshBudget = false } = {}) {
      if (resumed || isAborted()) {
        return;
      }
      resumed = true;
      freshBudgetOnResume = freshBudgetOnResume || freshBudget === true;
      if (approvalPauseDepth > 0) {
        approvalPauseDepth -= 1;
      }
      if (approvalPauseDepth > 0) {
        return;
      }
      // A full reset never shortens: the leftover is at most the full ceiling.
      armAbsolute({ reset: freshBudgetOnResume });
      freshBudgetOnResume = false;
      noteActivity();
    };
  }
  function clear() {
    pauseIdle();
    if (absoluteTimer) {
      clearTimeout(absoluteTimer);
      absoluteTimer = null;
    }
    approvalPauseDepth = 0;
    freshBudgetOnResume = false;
  }
  return {
    noteActivity,
    pauseIdle,
    pauseForApproval,
    armAbsolute,
    applyEngineType,
    clear,
    getCeilings: () => ceilings,
  };
}

// Row 136. A model request that waits for the lane (another chat's request, or a chat that was put
// first) is neither hung nor working, and behind a first chat the wait can be long. The sidecar
// re-asks about once a second: the first `waiting` answer parks the turn's clocks through
// `suspend()` (which returns the resume), and the next admit answer that is not a wait resumes
// them. If the asking stops for `livenessMs` the clocks resume by themselves, so a sidecar that
// died or gave up is still caught by the idle watchdog.
// A wait that lasts MODEL_WAIT_NOTICE_MS is also announced to the chat: `announce(wait)` with
// what `describe()` says it waits behind, again when that changes, and `announce(null)` when it
// ends. `describe()` answers null for a wait that is not behind another chat (the reply's own
// helper has the model): that one is not announced.
const MODEL_WAIT_LIVENESS_MS = 15_000;
// An ordinary handover between two chats takes a moment and is not worth a line.
const MODEL_WAIT_NOTICE_MS = 3_000;
// The reasons the sidecar polls through (sidecar/runtime/inference_admission.py).
const MODEL_WAIT_REASONS = new Set(['lane_capacity', 'downstream_capacity']);
function createModelWaitClock({
  suspend, livenessMs = MODEL_WAIT_LIVENESS_MS, setTimer = setTimeout, clearTimer = clearTimeout,
  describe = null, announce = null, now = Date.now,
}) {
  let resume = null;
  let timer = null;
  let closed = false;
  let waitingSince = null;
  let announced = null;
  function tell(wait) {
    try { announce(wait); } catch (_error) { /* a notice never costs the admission answer */ }
  }
  // Clock bookkeeping never changes or loses the admission answer it rides on.
  function end() {
    if (timer) clearTimer(timer);
    timer = null;
    const resumeClocks = resume;
    resume = null;
    try { if (typeof resumeClocks === 'function') resumeClocks(); } catch (_error) { /* the watchdog keeps its own state */ }
    waitingSince = null;
    if (announced !== null) { announced = null; tell(null); }
  }
  function note(params, result) {
    if (closed || params?.kind !== 'inference' || params?.phase !== 'admit') return result;
    if (result?.status !== 'waiting' || !MODEL_WAIT_REASONS.has(result.reason)) {
      end();
      return result;
    }
    try { if (!resume) resume = suspend(); } catch (_error) { return result; }
    if (timer) clearTimer(timer);
    timer = setTimer(end, livenessMs);
    if (typeof timer?.unref === 'function') timer.unref();
    waitingSince ??= now();
    if (typeof announce === 'function' && now() - waitingSince >= MODEL_WAIT_NOTICE_MS) {
      let wait = null;
      try { wait = describe?.() || null; } catch (_error) { /* a wait that cannot be described is not announced */ }
      const key = wait ? JSON.stringify(wait) : null;
      if (key !== announced) { announced = key; tell(wait); }
    }
    return result;
  }
  // The request is over: resume once (which also ends an announced wait: a reply that pauses
  // gets no terminal event), and a late answer parks nothing on a finished turn.
  function close() {
    end();
    closed = true;
  }
  return { note, close };
}

// The chat-stream event behind the wait line (renderer-stream-waiting-line.js). Presentation
// only: `gateway.inferenceWait()` is what the lanes answered, the lanes say who chose.
function createModelWaitNotice(service, runtime, gateway) {
  return {
    describe() {
      const wait = gateway?.inferenceWait?.();
      if (!wait) return null;
      const first = wait.held_for_first ? service.sessionRuntime?.lanes?.firstSession?.() : null;
      return { blockingSessionId: wait.blocking_session_id || '', heldForFirst: wait.held_for_first === true,
        firstSetBy: first?.set_by || '' };
    },
    announce(wait) {
      service.emit('chat-stream', { type: 'model_waiting', waitState: wait ? 'waiting' : 'granted',
        ...(wait || {}), ...runtime.getEventBase() });
    },
  };
}

function normalizeDebugOptions(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const normalized = {
    disable_thinking: source.disableThinking === true || source.disable_thinking === true,
    lean_context: source.leanContext === true || source.lean_context === true,
  };
  return Object.values(normalized).some(Boolean) ? normalized : null;
}

function _finiteNonNegativeNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : null;
}

function recordProviderDiagnosticPhases(service, providerDiagnostics) {
  if (!providerDiagnostics || typeof providerDiagnostics !== 'object') {
    return;
  }
  const toProviderStart = _finiteNonNegativeNumber(
    providerDiagnostics.time_to_provider_request_start_ms
  );
  if (toProviderStart != null) {
    recordServicePhasePercentile(
      service,
      'sidecar_request_sent_to_provider_request_start',
      toProviderStart
    );
  }
  const toFirstChunk = _finiteNonNegativeNumber(providerDiagnostics.time_to_first_chunk_ms);
  if (toFirstChunk != null) {
    recordServicePhasePercentile(
      service,
      'provider_request_start_to_first_chunk',
      toFirstChunk
    );
  }
  const toFirstVisibleToken = _finiteNonNegativeNumber(
    providerDiagnostics.time_to_first_visible_token_ms
  );
  if (toFirstChunk != null && toFirstVisibleToken != null) {
    recordServicePhasePercentile(
      service,
      'first_chunk_to_first_visible_token',
      Math.max(toFirstVisibleToken - toFirstChunk, 0)
    );
  }
}

function buildLeanContextPreferences() {
  return {
    include_personality: false,
    include_memory: false,
    include_git_context: false,
    include_codebase_context: false,
    include_active_file_context: false,
  };
}

// `narrowedHistory` is the narrowing this turn chose before frame fitting (a resumed checkpoint's
// recorded scope, the lean debug option), or null for the whole session.
function buildAutomaticCompactionSendContext({
  narrowedHistory = null,
  featureFlags,
  frameOutcome,
  canonicalSessionMessages,
  userMessageId,
}) {
  const messages = Array.isArray(canonicalSessionMessages) ? canonicalSessionMessages : [];
  const historyScopeFallback = frameOutcome?.historyScopeFallback || null;
  // No prior-history requirement here: a session's first turn has none, yet its
  // tool loop can still write a summary worth keeping (its boundary is the covered
  // call, not this prefix). The preflight path, which replaces only this prefix,
  // checks for an empty one itself (compaction-midturn-snapshot.js).
  return {
    eligible: !narrowedHistory
      && featureFlags?.context_compaction === true
      && !historyScopeFallback,
    boundaryMessageId: String(messages.at(-1)?.id || '').trim(),
    boundaryMessageCount: messages.length,
    boundaryFingerprint: fingerprintCompactionPrefix(messages),
    currentUserMessageId: userMessageId,
    historyScopeFallback,
  };
}

function emitManagedHistoryScopeNarrowing(service, frameOutcome, eventBase) {
  if (!frameOutcome?.historyScopeFallback) return;
  service.emit('chat-stream', {
    type: 'context_compacted',
    strategy: 'narrowed',
    phase: 'preflight',
    summaryStatus: 'not_created',
    reasonCode: 'transport_frame_limit',
    inputComplete: false,
    historyScopeFallback: frameOutcome.historyScopeFallback,
    ...eventBase,
  });
}

function imageSendEntry(entry) {
  return {
    id: String(entry.id || '').trim(),
    kind: 'image',
    displayName: String(entry.displayName || '').trim(),
    mimeType: String(entry.mimeType || '').trim(),
    sizeBytes: Math.max(Number(entry.sizeBytes || 0), 0),
    width: Math.max(Number(entry.width || 0), 0),
    height: Math.max(Number(entry.height || 0), 0),
    assetPath: String(entry.assetPath || '').trim(),
    sourceKind: String(entry.sourceKind || 'file').trim() || 'file',
  };
}

// Audio carries no transcript text on the wire: the sidecar reads the managed WAV itself.
function audioSendEntry(entry) {
  return {
    id: String(entry.id || '').trim(),
    kind: 'audio',
    displayName: String(entry.displayName || '').trim(),
    mimeType: String(entry.mimeType || 'audio/wav').trim() || 'audio/wav',
    sizeBytes: Math.max(Number(entry.sizeBytes || 0), 0),
    durationMs: Math.max(Number(entry.durationMs || 0), 0),
    assetPath: String(entry.assetPath || '').trim(),
    sourceKind: String(entry.sourceKind || 'file').trim() || 'file',
  };
}

function buildMediaAttachmentSendParams(imageAttachments, audioAttachments) {
  const images = Array.isArray(imageAttachments) ? imageAttachments : [];
  const audio = Array.isArray(audioAttachments) ? audioAttachments : [];
  if (!images.length && !audio.length) {
    return {};
  }
  return { attachments: [...images.map(imageSendEntry), ...audio.map(audioSendEntry)] };
}

function buildImageAttachmentSendParams(imageAttachments) {
  return buildMediaAttachmentSendParams(imageAttachments, []);
}

// Emits the per-turn preflight summary and context-assembly percentile. Its
// field set is pinned by tests/backend-service-inject.test.js.
function emitManagedTurnPerformanceSummary(service, {
  resolvedSessionId,
  streamId,
  requestTraceId,
  canonicalSessionMessages,
  effectiveMode,
  engineType,
  model,
  contextPreferences,
  contextAssemblyBreakdown,
  preparedMessages,
  textAttachments,
  imageAttachments,
  audioAttachments = [],
  requestToolPreferences,
  normalizedDebugOptions,
  sessionTimingStartedAt,
  contextAssemblyStartedAt,
  contextAssemblyCompletedAt,
  performanceSummaryEmittedAt,
}) {
  recordServicePhasePercentile(
    service,
    contextPreferences.include_memory === false && contextPreferences.include_git_context === false
      ? 'context_assembly_elapsed_no_memory_git'
      : 'context_assembly_elapsed_memory_git',
    Math.max(contextAssemblyCompletedAt - contextAssemblyStartedAt, 0)
  );
  service._emitServiceLog('INFO', 'chat.performance_turn_summary', {
    sessionId: resolvedSessionId,
    streamId,
    traceId: requestTraceId,
    fresh_turn: canonicalSessionMessages.length === 0,
    mode: effectiveMode,
    engineType,
    model,
    include_personality: contextAssemblyBreakdown?.includedPersonality === true,
    include_memory: contextPreferences.include_memory !== false,
    include_git_context: contextPreferences.include_git_context !== false,
    message_count: preparedMessages.length,
    system_message_count: preparedMessages.filter((message) => message?.role === 'system').length,
    text_attachment_count: textAttachments.length,
    image_attachment_count: imageAttachments.length,
    audio_attachment_count: audioAttachments.length,
    tool_preferences_present: Boolean(requestToolPreferences),
    debug_options: normalizedDebugOptions || {},
    ms_pre_flight_total: Math.max(performanceSummaryEmittedAt - sessionTimingStartedAt, 0),
    ms_context_assembly_elapsed: Math.max(contextAssemblyCompletedAt - contextAssemblyStartedAt, 0),
    ms_assembly_completed_to_summary_emit: Math.max(
      performanceSummaryEmittedAt - contextAssemblyCompletedAt,
      0
    ),
  });
}

function summarizePromptMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let charCount = 0;
  for (const message of list) {
    charCount += String(message?.content || '').length;
  }
  return {
    message_count: list.length,
    char_count: charCount,
    approx_tokens: charCount > 0 ? Math.max(1, Math.ceil(charCount / 4)) : 0,
  };
}

function prepareResumedHistory(service, resumePayload) {
  const messages = resumePayload.resumeMessage
    ? resumePayload.messages.concat(resumePayload.resumeMessage) : resumePayload.messages;
  return service.options?.hostMode === 'server'
    ? service.options.historyAttachmentHydrator(messages) : messages;
}

// The context kinds the live sidecar process acknowledged, in the option names the history builders take.
function wireContextKinds(client) {
  return { sessionMessages: supportsSessionMessageContext(client), sessionHandoff: supportsSessionHandoffContext(client) };
}

const sameWireKinds = (a, b) => a.sessionMessages === b.sessionMessages && a.sessionHandoff === b.sessionHandoff;

// The tool-preference input of a turn. The handoff-only preparation turn (cp5a) is restricted to
// complete_session_handoff by its own path: a stored or requested preference can neither widen nor
// narrow it, and requestToolPreferences (whose normalizer drops enabled_tools) is not involved.
// With a `service`, any other turn also gets the session-directory tool gate (primary and linked chats only)
// and the settings tool gate (primary chat only), and the Live tab's tools only with a confirmed run command (row 197;
// its engine check runs after the model is resolved, in managed-sidecar-chat.js). A row 86 digest turn is then narrowed to the digest's read tools
// (never an empty list, which the sidecar reads as "no restriction"); the execution authority enforces the same
// allowlist at call time.
function managedToolPreferenceInput(toolPreferences, {
  catalog, handoffPreparation = null, service = null, sessionId = '', session = null, applicationTurn = '',
} = {}) {
  if (handoffPreparation) return { enabled_tools: ['complete_session_handoff'], disabled_tools: [], disabled_tool_families: [] };
  const normalized = requestToolPreferences(toolPreferences, { catalog, session, applicationTurn });
  const target = { sessionId, session };
  const gated = service ? withLspToolGate(service, target, withComputerToolGate(service, withRunViewToolGate(service, target,
    withPrimarySettingsToolGate(service, target, withDirectoryToolGate(service, target, normalized)), { engine: false }))) : normalized;
  return applicationTurn === APPLICATION_TURN_DIGEST ? narrowDigestToolPreferences(gated) : gated;
}

// Context rows that join a model turn just before its user anchor: the first turn's handoff
// (cp5a, fail-closed: throws a coded error, the turn never runs without it) then queued addressed
// session mail (cp4, best-effort). Only a brand-new turn inserts a handoff; an edit or resume reuses the
// rows already before its anchor. Mail also joins a failure retry (`mailRetry`): the failed attempt may
// have died before admission (a wake turn whose model load hit model_busy, 2026-10-27), and admission
// takes only still-queued records, so rows a first attempt placed are never duplicated. A linked
// child's terminal-report slot is reserved earlier, before the model loads (managed-sidecar-chat.js),
// so a load failure still reports. `rebuild` says the history must be derived again (rows were placed
// or the negotiated kinds changed since `previousKinds`).
function admitTurnContextRows(service, {
  sessionHandoff = null, brandNew, mailRetry = false, sessionId, turnId, userMessageId, preparedMessages, lease, previousKinds,
}) {
  const handoffRow = sessionHandoff
    ? admitSessionHandoffForTurn({ service, sessionId, turnId, userMessageId, handoff: sessionHandoff, brandNew, lease }) : null;
  const mail = brandNew || mailRetry ? admitSessionMailForTurn({
    service, sessionId, turnId, userMessageId, preparedMessages, lease,
  }) : null;
  // Row 87: another chat's words are in this turn now, so the Jenny chat's allow rules must not be spent in it.
  if (mail?.rows.length) service.chatMessages?.noteMailTurn?.(turnId, mail.rows);
  const kinds = wireContextKinds(service.sidecarClient);
  return { kinds, rebuild: Boolean(handoffRow || mail?.rows.length) || !sameWireKinds(kinds, previousKinds) };
}

// Canonical history -> provider messages for one managed turn. Runs again after context rows
// are published (they sit just before the user anchor) or after the sidecar's negotiated
// context kinds change; a checkpoint resume reuses its captured history and only loses
// context rows the sidecar did not negotiate. `wireKinds` ({sessionMessages, sessionHandoff})
// wins over the legacy per-kind flags.
function deriveManagedTurnHistory(service, {
  sessionId, sessionMessages, userMessageId, sessionSummary, checkpointHistory, prompt,
  textAttachments, skillInvocation, imagePromptPin, narrowedHistory, sessionMessageContext, sessionHandoffContext, wireKinds,
}) {
  const kinds = wireKinds || { sessionMessages: sessionMessageContext === true, sessionHandoff: sessionHandoffContext === true };
  const canonicalSessionMessages = checkpointHistory?.canonicalHistoryMessages || sessionMessages
    .filter((message) => String(message?.id || '').trim() !== userMessageId);
  // JCA-003: a valid manual-compaction snapshot replaces the summarized prefix in the PROMPT history only.
  const compactedHistory = checkpointHistory?.compactedHistory
    || applyCompactionSnapshotForChatSend(service, sessionId, canonicalSessionMessages);
  const resumePayload = buildResumePayload({
    ...sessionSummary,
    messages: compactedHistory.messages,
    // The actor already terminalized any orphan; never resume that generation.
    active_turn: null,
  });
  const preparedHistoryMessages = prepareResumedHistory(service, resumePayload);
  const preparedMessages = checkpointHistory?.preparedMessages
    ? checkpointHistory.preparedMessages.filter((message) => message?.role !== 'context'
      || (message.kind === 'session_handoff' ? kinds.sessionHandoff : kinds.sessionMessages))
    : buildPreparedMessages(preparedHistoryMessages, prompt, {
      attachments: textAttachments, skillInvocation, imagePromptPin, historyScopeFallback: narrowedHistory, ...kinds,
      // Row 223: on a team host every earlier message carries its speaker (team-speakers.js).
      speakers: teamSpeakersFor(service, sessionSummary?.project_id),
    });
  return { canonicalSessionMessages, compactedHistory, preparedHistoryMessages, preparedMessages };
}

function captureManagedExecutionAuthority(service, sessionId, options) {
  if (!service.sessionExecutionAuthority?.captureSession) {
    throw new Error('Session execution authority is unavailable.');
  }
  return service.sessionExecutionAuthority.captureSession(sessionId, options);
}

module.exports = {
  admitTurnContextRows,
  captureManagedExecutionAuthority,
  deriveManagedTurnHistory,
  prepareResumedHistory,
  CLOUD_ENGINE_TYPES,
  buildAutomaticCompactionSendContext,
  buildImageAttachmentSendParams,
  buildMediaAttachmentSendParams,
  buildLeanContextPreferences,
  createChatStreamWatchdog,
  createModelWaitClock,
  createModelWaitNotice,
  emitManagedHistoryScopeNarrowing,
  emitManagedTurnPerformanceSummary,
  managedToolPreferenceInput,
  normalizeDebugOptions,
  recordProviderDiagnosticPhases,
  resolveChatStreamCeilings,
  summarizePromptMessages,
  wireContextKinds,
};
