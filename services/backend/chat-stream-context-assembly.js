const path = require('node:path');
const { buildMemoryPolicy } = require('./backend-memory');
const { isHelperSession } = require('./session-type');
const { chatToolOffNotes } = require('./browser-off-note');
const { turnView } = require('./turn-stack-slot');
const { visibleChatPredicate } = require('./memory-reflection-eligibility');
const { GENERAL_PROJECT_ID, normalizeProjectId } = require('../projects/project-schema');

const {
  buildLinkedSessionContext,
} = require('./linked-session-recall');
const {
  getGitContextForChat,
} = require('./git-context-utils');
const {
  getCodebaseContext,
  isGroundableChatQuery,
} = require('./codebase-context-utils');
const {
  buildActiveFileContextBlock,
} = require('./active-file-context-utils');
const {
  computeEffectiveContextBudget,
  estimateMessagesTokens,
  trimContextBlocks,
  DEFAULT_SYSTEM_RESERVE_TOKENS,
} = require('./context-budget-trimmer');
const {
  normalizeContextBlocksForSend,
} = require('./chat-send-context-blocks');
const { getTrustedExecutionBinding } = require('./session-execution-authority');
const { isPrimaryChatTurn } = require('./chat-send-optional-fields');
const { composeProfileOverviewContextBlock } = require('./profile-overview-block');
const { buildSessionEvidenceSummary } = require('./session-evidence-summary');

// The bundled harness retrospective (skills/insight/SKILL.md, `command: insight`).
function isInsightInvocation(skillInvocation) {
  return String(skillInvocation?.command || '').trim().toLowerCase() === 'insight';
}
const { isSensitiveProjectPath, sensitiveGuardEnabled } = require('../tools/sensitive-write-input');

const SENSITIVE_MENTION_NOTE = 'Not attached: this is a credentials or key file, and Jenny keeps those out of the conversation.';

function isAuthorizedRelativePath(value) {
  const candidate = typeof value === 'string' ? value.trim() : '';
  if (!candidate || path.isAbsolute(candidate)) return false;
  const normalized = path.normalize(candidate);
  return normalized !== '..'
    && !normalized.startsWith(`..${path.sep}`)
    && !normalized.includes('\0');
}

function scopeAutomaticFileContext(activeFileContext, mentionContents, authority, { env = process.env } = {}) {
  const rootId = String(authority?.root_id || '');
  if (!rootId || !authority?.root_path) return { activeFileContext: null, mentionContents: [] };
  const guard = sensitiveGuardEnabled(env);
  const rootPath = authority.root_path;
  const active = activeFileContext && typeof activeFileContext === 'object'
    && activeFileContext.workspace_id === rootId
    && isAuthorizedRelativePath(activeFileContext.path)
    && !(guard && isSensitiveProjectPath(activeFileContext.path, rootPath, env))
    ? activeFileContext
    : null;
  // A credential file the owner @-mentioned stays listed so the model can say why it is missing.
  const mentions = Array.isArray(mentionContents)
    ? mentionContents.filter((entry) => entry && typeof entry === 'object'
      && entry.workspace_id === rootId && isAuthorizedRelativePath(entry.path))
      .map((entry) => (guard && isSensitiveProjectPath(entry.path, rootPath, env)
        ? { path: entry.path, workspace_id: entry.workspace_id, content: SENSITIVE_MENTION_NOTE }
        : entry))
    : [];
  return { activeFileContext: active, mentionContents: mentions };
}

function recentChatCandidates(service, sessionId, projectId) {
  const project = normalizeProjectId(projectId) || GENERAL_PROJECT_ID;
  const candidates = [];
  let visibleChat = null;
  for (const summary of service.sessionStore?.listSessions?.() || []) {
    if (typeof summary?.id !== 'string' || !summary.id.trim() || summary.id === sessionId
      || !(summary.message_count > 0)
      || (normalizeProjectId(summary.project_id) || GENERAL_PROJECT_ID) !== project) continue;
    visibleChat ??= visibleChatPredicate(service);
    if (!visibleChat(summary)) continue;
    candidates.push({ session_id: summary.id, title: typeof summary.title === 'string' ? summary.title.slice(0, 200) : '' });
    if (candidates.length === 6) break;
  }
  return candidates;
}

function summarizeTextBlock(text) {
  const normalized = String(text || '');
  if (!normalized) {
    return null;
  }
  return {
    message_count: 1,
    char_count: normalized.length,
    approx_tokens: Math.max(1, Math.ceil(normalized.length / 4)),
  };
}

async function assembleContextForChat(service, options) {
  const {
    resolvedSessionId,
    streamId,
    engineType,
    contextPreferences,
    narrowedHistory = null,
    sessionSummary,
    prompt,
    recentUserTurns,
    preparedMessages,
    recallQuery,
    hasImageAttachments,
    logTiming,
    activeFileContext,
    mentionContents,
    executionAuthority,
    boardId = null,
    sessionMessages = null,
    skillInvocation = null,
    remoteControl = false,
    signal = null,
    env = process.env,
  } = options;
  const trustedExecution = getTrustedExecutionBinding(executionAuthority);
  if (!trustedExecution || trustedExecution.sessionId !== resolvedSessionId) {
    throw new Error('Trusted session execution authority is required for context assembly.');
  }
  const projectAuthority = trustedExecution.authority;
  const projectRoot = String(projectAuthority.root_path || '');
  const scopedAutomaticContext = scopeAutomaticFileContext(
    activeFileContext,
    mentionContents,
    projectAuthority,
    { env }
  );

  const usesMinimalSystemPrompt =
    ['chatgpt', 'api-provider'].includes(String(engineType || service.currentEngineType || '').trim().toLowerCase());
  const shouldIncludePersonality =
    !usesMinimalSystemPrompt
    && contextPreferences.include_personality !== false
    && service.personalityWorkspace
    && typeof service.personalityWorkspace.getCompiledContext === 'function';
  const memoryPolicy = buildMemoryPolicy(service, {
    includeMemory: contextPreferences.include_memory !== false,
    memoryOptOut: contextPreferences.memory_opt_out === true || isHelperSession(sessionSummary), // row 257: a helper is opted out
    projectId: projectAuthority.project_id,
  });
  // Row 58 W3 recap lines; the memory_v2 kill switch turns them off with the rest.
  // A send narrowed to the current turn ('fresh': the lean debug option, a checkpoint recorded so) takes
  // no other chat's content: no recap lines and no linked-session recall.
  const currentTurnOnly = narrowedHistory === 'fresh';
  if (memoryPolicy.recall && !currentTurnOnly && service.featureFlags?.memory_v2_enabled === true) {
    const candidates = recentChatCandidates(service, resolvedSessionId, memoryPolicy.project_id);
    if (candidates.length) memoryPolicy.recent_chats = candidates;
  }
  const shouldIncludeMemory = memoryPolicy.recall;
  const shouldIncludeGitContext =
    contextPreferences.include_git_context !== false && Boolean(projectRoot);
  // Codebase grounding ("local RAG-lite") is a fallback for turns where
  // filesystem search is turned off: when a project root is bound and the
  // session's `files` surface family (mapping to sidecar `filesystem`) is not
  // disabled (`tool_category_overrides.files === false`), the model has
  // `grep_search`/`read_file` directly so heuristic scanning only adds disk
  // I/O and prompt noise. Sidecar also drops redundant codebase blocks
  // authoritatively whenever `grep_search` is callable this turn.
  const codebaseQuery = recallQuery || prompt || '';
  const filesystemFamilyDisabled = sessionSummary?.tool_category_overrides?.files === false;
  const shouldIncludeCodebaseContext =
    service.featureFlags?.workspace_codebase_context === true
    && contextPreferences.include_codebase_context !== false
    && Boolean(projectRoot)
    && filesystemFamilyDisabled
    && hasImageAttachments !== true
    && isGroundableChatQuery(codebaseQuery);
  // Implicit active-file context + @-mentions (Tier-3): gated behind the
  // default-ON workspace_active_file_context flag AND the
  // include_active_file_context preference. Unlike codebase grounding the
  // backend does NOT self-fetch — the renderer supplies the cursor-region slice
  // (activeFileContext) and the resolved @-mention contents (mentionContents)
  // on the per-turn payload, having already deduped them against each other and
  // any composer attachments.
  // A PDF page with no text layer (scanned) or not yet extracted (pending)
  // carries no slice: its block is a read_file pointer.
  const active = scopedAutomaticContext.activeFileContext;
  const activeCarriesContext = Boolean(active?.slice)
    || (active?.kind === 'pdf' && (active.scanned === true || active.pending === true));
  const shouldIncludeActiveFileContext =
    service.featureFlags?.workspace_active_file_context === true
    && contextPreferences.include_active_file_context !== false
    && (activeCarriesContext || scopedAutomaticContext.mentionContents.length > 0);
  // Cross-source dedupe (codebase vs active-file): when the active-file block
  // will actually carry the open file's slice, exclude that path from the
  // codebase keyword search so the same file is never grounded twice (active
  // file at its cursor range PLUS a codebase snippet at another range). Only the
  // active file is excluded — @-mentions are out of scope. When active-file
  // context is off there is no double-send, so the exclude stays empty.
  const activeFileExcludePath =
    shouldIncludeActiveFileContext && activeCarriesContext
      ? String(active.path || '').trim()
      : '';
  const codebaseExcludePaths = activeFileExcludePath ? [activeFileExcludePath] : [];
  const promptContributions = {};

  // Each parallel task records its own elapsed time so context-assembly latency
  // can be attributed to the specific sub-step.
  async function timed(fn) {
    const startedAt = Date.now();
    try {
      const value = await fn();
      return { value, elapsedMs: Math.max(Date.now() - startedAt, 0) };
    } catch (error) {
      // Preserve the elapsed-until-error measurement so we can still
      // attribute slow failures (e.g., a timed-out memory recall).
      const elapsedMs = Math.max(Date.now() - startedAt, 0);
      const wrapped = new Error(error?.message || String(error));
      wrapped.cause = error;
      wrapped.elapsedMs = elapsedMs;
      throw wrapped;
    }
  }
  const parallelStartedAt = Date.now();
  const [
    personalityResult,
    gitResult,
    codebaseResult,
    activeFileResult,
  ] = await Promise.allSettled([
    timed(() =>
      shouldIncludePersonality
        ? service.personalityWorkspace.getCompiledContext({ projectId: projectAuthority.project_id })
        : Promise.resolve('')
    ),
    timed(() =>
      shouldIncludeGitContext
        ? getGitContextForChat(projectRoot).catch(() => null)
        : Promise.resolve(null)
    ),
    timed(() =>
      shouldIncludeCodebaseContext
        ? getCodebaseContext(projectRoot, codebaseQuery, {
          excludePaths: codebaseExcludePaths,
          env,
        }).catch(() => null)
        : Promise.resolve(null)
    ),
    // Synchronous pure builder (no I/O — the renderer already resolved the
    // content); wrapped in timed()/Promise.resolve to keep the uniform
    // {value,elapsedMs} shape the splice/timing code below relies on.
    timed(() =>
      shouldIncludeActiveFileContext
        ? Promise.resolve(buildActiveFileContextBlock(
          scopedAutomaticContext.activeFileContext,
          scopedAutomaticContext.mentionContents
        ))
        : Promise.resolve(null)
    ),
  ]);
  trustedExecution.assertCurrent();
  // elapsedFor pulls the per-task duration from the timed() wrapper; on
  // rejection we still captured elapsedMs before rethrowing.
  function elapsedFor(settled) {
    if (settled.status === 'fulfilled') {
      return Number(settled.value?.elapsedMs) || 0;
    }
    return Number(settled.reason?.elapsedMs) || 0;
  }
  function fakeStartedAt(settled) {
    // logTiming computes elapsedMs as (Date.now() - startedAt); passing
    // (Date.now() - elapsedFor(settled)) reproduces the task-specific
    // duration without changing logTiming's signature.
    return Date.now() - elapsedFor(settled);
  }
  logTiming('chat.personality_compiled', fakeStartedAt(personalityResult), {
    eligible: shouldIncludePersonality,
    hasContext:
      personalityResult.status === 'fulfilled'
      && Boolean(String(personalityResult.value?.value || '').trim()),
  });
  if (personalityResult.status === 'rejected') {
    const cause = personalityResult.reason?.cause || personalityResult.reason;
    service._emitServiceLog('WARN', 'chat.personality_compile_failed', {
      sessionId: resolvedSessionId,
      streamId,
      errorCode: String(cause?.code || 'PERSONALITY_COMPILE_FAILED').slice(0, 80),
      errorName: String(cause?.name || 'Error').slice(0, 80),
    });
  }
  logTiming('chat.memory_policy_forwarded', Date.now(), {
    included: shouldIncludeMemory,
  });
  logTiming('chat.git_context_resolved', fakeStartedAt(gitResult), {
    included: shouldIncludeGitContext,
    hasContext:
      gitResult.status === 'fulfilled'
      && Boolean(gitResult.value?.value),
  });
  logTiming('chat.codebase_context_resolved', fakeStartedAt(codebaseResult), {
    included: shouldIncludeCodebaseContext,
    hasContext:
      codebaseResult.status === 'fulfilled'
      && Boolean(codebaseResult.value?.value),
  });
  logTiming('chat.active_file_context_resolved', fakeStartedAt(activeFileResult), {
    included: shouldIncludeActiveFileContext,
    hasContext:
      activeFileResult.status === 'fulfilled'
      && Boolean(activeFileResult.value?.value),
  });
  // Summary marker: when the parallel block settled, plus a breakdown
  // of each task's elapsed time. This single DEBUG line makes it trivial
  // to see which of the four was the critical-path task for this turn.
  // The memory fields stay 0: memory recall runs inside the sidecar from the
  // memory_policy this function returns, not in this parallel block.
  const contextAssemblyBreakdown = {
    parallelElapsedMs: Math.max(Date.now() - parallelStartedAt, 0),
    personalityMs: elapsedFor(personalityResult),
    memoryMs: 0,
    memoryRecallMs: 0,
    memoryRecentMs: 0,
    gitMs: elapsedFor(gitResult),
    codebaseMs: elapsedFor(codebaseResult),
    activeFileMs: elapsedFor(activeFileResult),
    includedPersonality: false,
    includedMemory: shouldIncludeMemory,
    includedGitContext: shouldIncludeGitContext,
    includedCodebaseContext: shouldIncludeCodebaseContext,
    includedActiveFileContext: shouldIncludeActiveFileContext,
  };

  // NOTE: each Promise.allSettled entry is now wrapped by timed(), so the
  // raw task result lives at .value.value (outer `.value` = {value,
  // elapsedMs}, inner `.value` = the actual payload).
  // ── Build every candidate context block, then deterministically trim them to
  // the model's effective budget BEFORE splicing (see context-budget-trimmer.js
  // for the seam rationale: block identity is free here, the trim is pure and
  // zero-model). This is a general per-turn safety net — it runs regardless of
  // the workspace_active_file_context flag and is INERT unless the measured
  // budget is exceeded (so large-window models are untouched); on small local
  // windows it drops/shrinks the lowest-priority blocks so a turn never
  // overflows ("Conversation too long") on the very first message. NB: the
  // Most contextAssemblyBreakdown.included* flags report eligibility/build
  // state; includedPersonality is corrected after normalization to report the
  // block actually sent. The chat.context_budget_trimmed log carries the full
  // drop/shrink decisions. ──
  const personalityContext = personalityResult.status === 'fulfilled'
    ? String(personalityResult.value?.value || '').trim() : '';
  const gitContext = gitResult.status === 'fulfilled'
    ? String(gitResult.value?.value || '').trim() : '';
  const codebaseContext = codebaseResult.status === 'fulfilled'
    ? String(codebaseResult.value?.value || '').trim() : '';
  const activeFileContextBlock = activeFileResult.status === 'fulfilled'
    ? String(activeFileResult.value?.value || '').trim() : '';

  const linkedSessionEligible = !currentTurnOnly
    && Array.isArray(sessionSummary?.linked_session_ids)
    && sessionSummary.linked_session_ids.length > 0;
  const linkedSessionTimingStartedAt = Date.now();
  let linkedSessionContext = null;
  if (linkedSessionEligible) {
    linkedSessionContext = buildLinkedSessionContext(
      service.sessionStore,
      resolvedSessionId,
      prompt,
      recentUserTurns
    );
  }

  // Priority: higher kept longer, lowest dropped/shrunk first. Mirrors the
  // suggested order over the real block set — what the user is actively looking
  // at (or @-mentioned) ranks highest; auxiliary linked-session recall lowest.
  const candidateBlocks = [
    { kind: 'active_file', content: activeFileContextBlock, priority: 100, shrinkable: true },
    { kind: 'git', content: gitContext, priority: 80, shrinkable: true },
    // Never tail-shrunk: the trimmer drops whole `### ` sections (Notes first).
    { kind: 'personality', content: personalityContext, priority: 70, shrinkable: false },
    { kind: 'codebase', content: codebaseContext, priority: 60, shrinkable: true },
    {
      kind: 'linked_session',
      content: String(linkedSessionContext?.content || '').trim(),
      priority: 50,
      shrinkable: true,
    },
  ];
  const effectiveBudget = computeEffectiveContextBudget(
    turnView(service, streamId).currentStatus?.effective_context_length
  );
  const consumedTokens = estimateMessagesTokens(preparedMessages);
  const availableForBlocks = effectiveBudget == null
    ? null
    : Math.max(0, effectiveBudget - consumedTokens - DEFAULT_SYSTEM_RESERVE_TOKENS);
  const { kept: keptBlocks, decisions: trimDecisions } = trimContextBlocks(
    candidateBlocks,
    availableForBlocks
  );
  if (trimDecisions.some((d) => d.action !== 'keep')) {
    service._emitServiceLog('INFO', 'chat.context_budget_trimmed', {
      sessionId: resolvedSessionId,
      streamId,
      effectiveBudget,
      consumedTokens,
      availableForBlocks,
      decisions: trimDecisions,
    });
  }

  // Accumulate survivors as TYPED context blocks instead of splicing them into
  // preparedMessages as {role:'system'} rows. Request history is untrusted on
  // the sidecar — its semantic gate drops every system row it carries — so a
  // spliced block never reached the model at all. They now ride
  // `chat.send params.context_blocks` and the sidecar folds them into the
  // trusted system tier. Order is preserved as the old splice order read
  // top→bottom: personality, git, codebase, linked-session, and finally
  // active-file closest to the conversation (highest salience).
  const contextBlocks = [];
  function appendContextBlock(kind, content) {
    contextBlocks.push({ kind, content });
  }
  const personalityKept = keptBlocks.get('personality');
  if (personalityKept) {
    appendContextBlock('personality', personalityKept.content);
    promptContributions.personality_block = summarizeTextBlock(personalityKept.content);
  }
  // Session-level Browser/Computer off-notes ride their own leading block (`chat_tool_notes`)
  // instead of trailing `workspace_presentation`: they stay in the leading system run so they
  // never reappear between turns as a fresh `## Turn Context` row (sess_1797024830763_010d1a2300ab).
  const toolOffNotes = chatToolOffNotes(service, resolvedSessionId, {
    planMode: sessionSummary?.plan_mode === true,
    remoteControl: remoteControl === true,
  });
  if (toolOffNotes) {
    appendContextBlock('chat_tool_notes', toolOffNotes);
    promptContributions.chat_tool_notes_block = summarizeTextBlock(toolOffNotes);
  }
  const gitKept = keptBlocks.get('git');
  if (gitKept) {
    appendContextBlock('git', gitKept.content);
    promptContributions.git_block = summarizeTextBlock(gitKept.content);
  }
  const codebaseKept = keptBlocks.get('codebase');
  if (codebaseKept) {
    appendContextBlock('codebase', codebaseKept.content);
    promptContributions.codebase_block = summarizeTextBlock(codebaseKept.content);
  }
  const linkedKept = keptBlocks.get('linked_session');
  if (linkedKept && linkedSessionContext) {
    appendContextBlock('linked_session', linkedKept.content);
    promptContributions.linked_session_block = summarizeTextBlock(linkedKept.content);
  }
  logTiming('chat.linked_session_recall_completed', linkedSessionTimingStartedAt, {
    eligible: linkedSessionEligible,
    included: Boolean(linkedKept),
    linkedSessionCount: linkedSessionEligible ? sessionSummary.linked_session_ids.length : 0,
    charCount: String(linkedKept?.content || '').length,
  });
  const activeFileKept = keptBlocks.get('active_file');
  if (activeFileKept) {
    appendContextBlock('active_file', activeFileKept.content);
    promptContributions.active_file_block = summarizeTextBlock(activeFileKept.content);
  }
  // What the IDE did with earlier workspace_present requests. Small and
  // self-bounded (services/workspace-presentation-service.js), so it bypasses
  // the budget trimmer; consumed here because this is the one per-request
  // assembly point.
  // Row 94 P3: app_view outcomes ride the same block, so the protocol's block vocabulary stays closed.
  const presentationNote = [service.workspacePresentationService?.consumeOutcomeNote?.(resolvedSessionId),
    service.appView?.consumeOutcomeNote?.(resolvedSessionId)].filter(Boolean).join('\n\n');
  if (presentationNote) {
    appendContextBlock('workspace_presentation', presentationNote);
    promptContributions.workspace_presentation_block = summarizeTextBlock(presentationNote);
  }
  // Row 69: the primary chat's profile overview (self-bounded at 1,500 chars,
  // so it bypasses the trimmer); last, so it rides the trailing turn context.
  if (isPrimaryChatTurn(service, sessionSummary)) {
    const overview = await composeProfileOverviewContextBlock(service, resolvedSessionId);
    trustedExecution.assertCurrent();
    if (overview) {
      appendContextBlock(overview.kind, overview.content);
      promptContributions.profile_overview_block = summarizeTextBlock(overview.content);
    }
  }
  // A host composition may describe where this conversation runs (`service.hostTurnContext`, absent on
  // desktop; a team host: server/team/turn-context.js, which reads the project brain). Self-bounded, so it bypasses the trimmer.
  const hostBlock = await service.hostTurnContext?.build?.({
    sessionId: resolvedSessionId, projectId: projectAuthority.project_id || null, hasProjectFolder: Boolean(projectRoot),
  });
  trustedExecution.assertCurrent();
  if (hostBlock) {
    appendContextBlock(hostBlock.kind, hostBlock.content);
    promptContributions.host_block = summarizeTextBlock(hostBlock.content);
  }
  // Row 244: what the project's own session_start hooks said, on a chat's first request since start-up.
  // Bounded by the hook runner, so it bypasses the trimmer.
  const hookBlock = await service.projectHookEvents?.sessionStart({ sessionId: resolvedSessionId, signal });
  trustedExecution.assertCurrent();
  if (hookBlock) {
    appendContextBlock(hookBlock.kind, hookBlock.content);
    promptContributions.project_hooks_block = summarizeTextBlock(hookBlock.content);
  }
  // Row 150: a turn sent from the chat docked beside a board (its stamp already checked) carries how to
  // propose changes and the board as text. Self-bounded (board-text.js), so it bypasses the trimmer; last,
  // so it sits nearest the user's message. An unstamped turn loads nothing and gets nothing.
  if (boardId) {
    const boardBlock = await require('../boards/board-turn-context')
      .buildBoardContextBlock(service, { boardId, sessionId: resolvedSessionId, streamId });
    trustedExecution.assertCurrent();
    if (boardBlock) {
      appendContextBlock(boardBlock.kind, boardBlock.content);
      promptContributions.board_block = summarizeTextBlock(boardBlock.content);
    }
  }
  // /insight reviews the harness, and most earlier tool results are trimmed or
  // compacted by the time it runs: hand it the app's closed-fact summary of every
  // persisted tool row (session review 2026-12-15). Self-bounded, so it bypasses the trimmer.
  if (isInsightInvocation(skillInvocation)) {
    const evidence = buildSessionEvidenceSummary(sessionMessages, {
      toolTrimMark: sessionSummary?.context_usage?.tool_trim_mark || '',
    });
    if (evidence) {
      appendContextBlock('session_evidence', evidence);
      promptContributions.session_evidence_block = summarizeTextBlock(evidence);
    }
  }
  const normalizedContextBlocks = normalizeContextBlocksForSend(contextBlocks, {
    onDrop: (info) => {
      service._emitServiceLog('WARN', 'chat.context_block_dropped', {
        sessionId: resolvedSessionId,
        streamId,
        ...info,
      });
    },
  });
  contextAssemblyBreakdown.includedPersonality = normalizedContextBlocks.some(
    (block) => block.kind === 'personality' && Boolean(String(block.content || '').trim())
  );
  service._emitServiceLog('DEBUG', 'chat.context_assembly_parallel_settled', {
    sessionId: resolvedSessionId,
    streamId,
    ...contextAssemblyBreakdown,
  });
  if (!shouldIncludeMemory) {
    service._emitServiceLog('INFO', 'memory.recall_skipped', {
      sessionId: resolvedSessionId,
      streamId,
      reason: contextPreferences.include_memory === false
        ? 'context_preferences_include_memory_disabled'
        : 'memory_settings_use_in_chats_disabled',
    });
  }

  return {
    memoryPolicy,
    promptContributions,
    contextAssemblyBreakdown,
    contextBlocks: normalizedContextBlocks,
  };
}

module.exports = {
  assembleContextForChat,
};
