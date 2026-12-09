const { isDeepStrictEqual } = require('node:util');
const { createSessionId } = require('./electron-session-store');
const { validateAssetAttachmentsForManagedSend, createSessionWithImageAdmission } = require('./managed-sidecar-attachments');
const {
  collectAssetPaths,
} = require('../attachment-service');
const {
  collectDeletedSessionPayloadKeys,
  collectRemainingReferencedPayloadKeys,
  listCanonicalSessionIds,
  listShadowSessionIds,
  readStoreMessages,
} = require('./backend-session-reference-scan');
const { hydrateMessagesWithTerminalRepairs } = require('./terminal-repair-service');
const { viewWithCurrentAssetPaths } = require('./session-asset-path-view');
const { purgeSessionTodoList } = require('./session-todo-list-purge');
const { beginFreedTally, runSessionPurges } = require('./session-delete-purges');
const { resolveCanonicalTextMessageOwners } = require('./canonical-text-message-ownership');
const { editUserMessageAndTruncate } = require('./backend-session-truncate');
const { normalizeLinkedTaskId } = require('./session-store-migrations');
const { normalizeRunMode } = require('./session-preferences-patch');
const { inheritedToolCategoryOverrides } = require('./spawned-child-tool-switches');
const { resolveSessionToolDenyList } = require('./backend-service-utils');
const { resolveDefaultSessionProjectId } = require('../projects/workspace-project-provisioner');
const { createWorkspaceViewStore, normalizeSpawnedFrom } = require('./session-coordination-records');
const { updateLinkedSessionIds } = require('./session-branching');
const { PRIMARY_PROTECTED, PRIMARY_SESSION_ROLE, isPrimaryRole, isPrimarySession, normalizeSessionRole } = require('./primary-session');
const {
  MAX_FOLLOW_UP_BODY_CHARS,
  MAX_FOLLOW_UP_LABEL_CHARS,
} = require('../shell-config-followups-schema');

const INITIAL_PROMPT_CLIP_MARKER = '\n\n[clipped]';
const MAX_INITIAL_PROMPT_CHARS = MAX_FOLLOW_UP_LABEL_CHARS + 2 + MAX_FOLLOW_UP_BODY_CHARS;

function normalizeInitialPrompt(value) {
  if (typeof value !== 'string') return '';
  const normalized = value.replace(/\0/gu, '').trim();
  if (!normalized || normalized.length <= MAX_INITIAL_PROMPT_CHARS) return normalized;
  return `${normalized.slice(0, MAX_INITIAL_PROMPT_CHARS - INITIAL_PROMPT_CLIP_MARKER.length).trimEnd()}${INITIAL_PROMPT_CLIP_MARKER}`;
}

function normalizeLockdownPreferencePatch(preferences) {
  if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)
    || !Object.prototype.hasOwnProperty.call(preferences, 'lockdown')) return preferences;
  return { ...preferences, lockdown: preferences.lockdown === true };
}

async function listSessions(service) {
    const data = service.sessionStore.listSessions();
    return {
      object: 'list',
      data,
      total: data.length,
    };
}

// /handoff: the new, empty chat links to its source as a fork does (both sides'
// linked_session_ids) and carries a branch_origin so it reads "Continued from".
// Nothing is copied; an empty or unknown source id is ignored.
function linkHandoffSource(store, session, sourceId) {
  const source = typeof sourceId === 'string' && sourceId.trim() ? store.getSession(sourceId.trim()) : null;
  if (!source || !session?.id || source.id === session.id) return session;
  const messages = Array.isArray(source.messages) ? source.messages : [];
  const branchOrigin = {
    source_session_id: source.id,
    source_message_id: String(messages[messages.length - 1]?.id || '') || 'session_start',
    source_title: String(source.title || '').trim(),
    created_at: new Date().toISOString(),
  };
  const updated = store.updateSession(session.id, { branch_origin: branchOrigin, linked_session_ids: [source.id] });
  updateLinkedSessionIds(store, source.id, session.id);
  return updated || session;
}

// `sessionRole` comes only from the internal primary-session ensure path: BackendService.createSession
// (the sessions.create IPC entry) never forwards it, so no renderer payload can mint a primary chat.
async function createSession(service, {
  title, preferences, sessionType, providerAuthority, initialPrompt, linkedTaskId, projectId, draftImageAttachments,
  handoffFromSessionId, sessionRole,
} = {}) {
    // No explicit project: the configured Workspace folder's project (provisioned
    // on demand), General only when no folder is configured.
    const authority = service.projectAuthority.captureProject(
      projectId === undefined ? resolveDefaultSessionProjectId(service) : projectId
    );
    const composerDraft = normalizeInitialPrompt(initialPrompt);
    const normalizedLinkedTaskId = normalizeLinkedTaskId(linkedTaskId);
    let normalizedPreferences = normalizeLockdownPreferencePatch(preferences);
    // Keep null and other non-object callers from bypassing default seeding.
    if (!normalizedPreferences || typeof normalizedPreferences !== 'object') {
      normalizedPreferences = {};
    }
    if (!Object.prototype.hasOwnProperty.call(normalizedPreferences, 'run_mode')
      && !Object.prototype.hasOwnProperty.call(normalizedPreferences, 'plan_mode')) {
      const configuredMode = service.configService?.getState?.()?.defaultRunMode;
      if (typeof configuredMode === 'string' && ['ask', 'auto', 'plan'].includes(configuredMode.trim().toLowerCase())) {
        normalizedPreferences = { ...normalizedPreferences, run_mode: normalizeRunMode(configuredMode) };
      }
    }
    // Row 69: a handoff from the primary Jenny chat would carry its cross-project note into an
    // ordinary General chat; refused like a branch.
    if (typeof handoffFromSessionId === 'string' && handoffFromSessionId.trim()
      && isPrimaryRole(service.sessionStore.getSessionSummary?.(handoffFromSessionId.trim()))) {
      const error = new Error('The Jenny chat cannot hand off to a new chat.');
      error.code = PRIMARY_PROTECTED;
      throw error;
    }
    const wantsPluginSession = providerAuthority != null
      || ['plugin', 'image'].includes(String(sessionType || '').trim().toLowerCase());
    if (wantsPluginSession) {
      // Session providers are retired: saved plugin sessions stay readable but
      // no new one can be created.
      const error = new Error('Plugin sessions are no longer available.');
      error.code = 'session_provider_unavailable';
      throw error;
    }
    if (draftImageAttachments !== undefined && (!Array.isArray(draftImageAttachments)
      || draftImageAttachments.length > 8
      || draftImageAttachments.some(image => image?.kind !== 'image' && image?.kind !== 'audio'))) throw new TypeError('session_draft_images_invalid');
    const createOptions = {
      title,
      preferences: normalizedPreferences,
      sessionType: 'chat',
      ...(composerDraft ? { composerDraft } : {}),
      ...(normalizedLinkedTaskId ? { linkedTaskId: normalizedLinkedTaskId } : {}),
      projectId: authority.project_id,
      ...(normalizeSessionRole(sessionRole) ? { sessionRole: PRIMARY_SESSION_ROLE } : {}),
    };
    let session;
    if (draftImageAttachments?.length) {
      const sessionId = createSessionId();
      const admission = validateAssetAttachmentsForManagedSend(service, draftImageAttachments,
        { requestedSessionId: '', resolvedSessionId: sessionId });
      session = createSessionWithImageAdmission(admission,
        () => service.sessionStore.createSessionWithId(sessionId, createOptions), created => {
          const current = service.sessionStore.getSession(sessionId);
          if (current?.created_at !== created.created_at || current.messages.length
            || service.sessionStore.deleteSession(sessionId, { scrubLinks: false }) !== true) {
            const error = new Error('session_draft_images_cleanup_failed');
            error.code = 'session_draft_images_cleanup_failed';
            error.sessionId = sessionId;
            throw error;
          }
        });
    } else session = service.sessionStore.createSession(createOptions);
    if (!session) {
      throw new Error(
        'Session could not be created: session storage rejected the write '
        + '(a newer-schema session file is on disk; storage is read-only).'
      );
    }
    return {
      object: 'session',
      data: linkHandoffSource(service.sessionStore, session, handoffFromSessionId),
    };
}

// A new child expands its parent in the sidebar (spec: new children expand their parent); best effort,
// a failed view write only leaves the parent collapsed.
function expandParentOf(store, parentId) {
  try {
    const view = createWorkspaceViewStore(store);
    const read = view.read(parentId);
    if (read.ok && read.workspace_view.children_expanded === false) {
      view.write(parentId, { expected_revision: read.coordination_revision, patch: { children_expanded: true } });
    }
  } catch {
    // The child exists either way.
  }
}

function createLinkedChildSession(service, spec = {}) {
  const { childSessionId, childIncarnation, title, projectId, preferences, lockdown } = spec;
  const spawnedFrom = normalizeSpawnedFrom(spec.spawnedFrom);
  if (typeof childSessionId !== 'string' || !/^sess_[0-9]+_[0-9a-f]{12}$/.test(childSessionId)
    || typeof childIncarnation !== 'string' || !/^inc_[0-9a-f]{32}$/.test(childIncarnation)
    || spawnedFrom?.schema_version !== 1) return { ok: false, code: 'invalid_request' };
  const store = service.sessionStore;
  const existing = store.getSession(childSessionId);
  if (existing) {
    return existing.spawned_from?.child_creation_hash === spawnedFrom.child_creation_hash
      ? { ok: true, session_id: childSessionId, existed: true }
      : { ok: false, code: 'proof_mismatch' };
  }
  // A projectless source (D9) has no destination: the child takes the default project, as a new chat does.
  let authority;
  try {
    authority = service.projectAuthority.captureProject(projectId == null ? resolveDefaultSessionProjectId(service) : projectId);
  } catch {
    return { ok: false, code: 'project_unavailable' };
  }
  let created;
  try {
    created = store.createSessionWithId(childSessionId, {
      title, projectId: authority.project_id, sessionType: 'chat',
      sessionIncarnation: childIncarnation, spawnedFrom,
      preferences: {
        preferred_model: preferences?.preferred_model,
        reasoning_effort: preferences?.reasoning_effort,
        run_mode: preferences?.run_mode,
        lockdown: lockdown === true,
        tool_category_overrides: inheritedToolCategoryOverrides(store, spawnedFrom.parent_session_id),
      },
    });
    if (created && store.flushSession(childSessionId) === true) {
      expandParentOf(store, spawnedFrom.parent_session_id);
      return { ok: true, session_id: childSessionId };
    }
  } catch {
    // A failed flush may leave only the just-created in-memory record.
  }
  const current = store.getSession(childSessionId);
  if (current && current.session_incarnation === childIncarnation
    && current.spawned_from?.child_creation_hash === spawnedFrom.child_creation_hash && !current.messages.length) {
    if (store.deleteSession(childSessionId, { scrubLinks: false }) !== true) {
      service._emitServiceLog?.('WARN', 'session.linked_child_rollback_failed', { sessionId: childSessionId });
    }
  }
  return { ok: false, code: 'flush_failed' };
}

async function renameSession(service, sessionId, title) {
  const session = service.sessionStore.renameSession(sessionId, title);
  return {
    object: 'session',
    data: session,
  };
}

function collectMessageAssetPaths(messages) {
  return (Array.isArray(messages) ? messages : [])
    .flatMap((message) => collectAssetPaths(message?.attachments));
}

function collectDeletedSessionAssetPaths(service, sessionId) {
  const paths = [
    ...collectMessageAssetPaths(
      readStoreMessages(service.sessionStore, 'getSessionMessages', sessionId)
    ),
    ...collectMessageAssetPaths(
      readStoreMessages(service.shadowStore, 'getMessages', sessionId)
    ),
  ];
  return [...new Set(paths)];
}

function collectRemainingReferencedAssetPaths(service, deletedSessionId) {
  const referencedPaths = [];
  for (const sessionId of listCanonicalSessionIds(service)) {
    if (sessionId === deletedSessionId) {
      continue;
    }
    referencedPaths.push(...collectMessageAssetPaths(
      readStoreMessages(service.sessionStore, 'getSessionMessages', sessionId)
    ));
  }
  for (const sessionId of listShadowSessionIds(service)) {
    if (sessionId === deletedSessionId) {
      continue;
    }
    referencedPaths.push(...collectMessageAssetPaths(
      readStoreMessages(service.shadowStore, 'getMessages', sessionId)
    ));
  }
  return [...new Set(referencedPaths)];
}

function collectRemainingSessionIds(service, deletedSessionId) {
  return [...new Set([
    ...listCanonicalSessionIds(service),
    ...listShadowSessionIds(service),
  ])].filter((sessionId) => sessionId !== deletedSessionId);
}

function recordDeleteCleanupError(service, sessionId, cleanupErrors, step, code, error = null) {
  const cleanupError = { step, code };
  cleanupErrors.push(cleanupError);
  try {
    service._emitServiceLog?.('WARN', 'session.delete_cleanup_degraded', {
      sessionId,
      step,
      code,
      ...(error ? { errorName: String(error.name || 'Error').slice(0, 80) } : {}),
    });
  } catch (_) {
    // Data deletion already committed; diagnostic listeners cannot roll it back.
  }
}

async function runDeleteCleanupStep(service, sessionId, cleanupErrors, step, cleanup) {
  try {
    await cleanup();
  } catch (error) {
    recordDeleteCleanupError(
      service,
      sessionId,
      cleanupErrors,
      step,
      'cleanup_failed',
      error
    );
  }
}

function sessionSummaries(store) {
  if (typeof store?.listSessions === 'function') {
    const listed = store.listSessions();
    return Array.isArray(listed) ? listed : [];
  }
  if (typeof store?.summarize === 'function') {
    return Object.values(store.summarize() || {});
  }
  return [];
}

async function flushDeletedSessionStore(service, sessionId, cleanupErrors, step, store) {
  if (typeof store?.flush !== 'function') return;
  await runDeleteCleanupStep(service, sessionId, cleanupErrors, step, async () => {
    store.flush();
    if (store.hasPendingWrites?.() === true) {
      throw new Error('session store still has pending durability work');
    }
    if (store.getSession?.(sessionId)) {
      throw new Error('deleted session remains visible after flush');
    }
    const dangling = sessionSummaries(store).some((summary) => (
      String(summary?.id || '') === sessionId
      || (Array.isArray(summary?.linked_session_ids)
        && summary.linked_session_ids.includes(sessionId))
    ));
    if (dangling) throw new Error('deleted session or link remains after flush');
  });
}

async function cleanupDeletedSession(
  service,
  sessionId,
  deletedAssetPaths,
  attachmentPreparationError,
  deletedPayloadPaths,
  payloadPreparationError,
  { deleteShadow = false, artifactDeletion = null, artifactPreparationError = null } = {}
) {
  const cleanupErrors = [];
  const tally = await beginFreedTally(service, sessionId, { assetPaths: deletedAssetPaths, payloadPaths: deletedPayloadPaths });

  if (deleteShadow) {
    try {
      const shadowDeleted = service.shadowStore?.deleteSession?.(
        sessionId,
        { scrubLinks: false }
      );
      if (shadowDeleted !== true) {
        recordDeleteCleanupError(
          service,
          sessionId,
          cleanupErrors,
          'shadow_session',
          'delete_refused'
        );
      }
    } catch (error) {
      recordDeleteCleanupError(
        service,
        sessionId,
        cleanupErrors,
        'shadow_session',
        'delete_failed',
        error
      );
    }
  }

  for (const [step, store] of [
    ['canonical_links', service.sessionStore],
    ['shadow_links', service.shadowStore],
  ]) {
    if (typeof store?.scrubLinkedSessionReferences !== 'function') continue;
    await runDeleteCleanupStep(service, sessionId, cleanupErrors, step, async () => {
      const result = store.scrubLinkedSessionReferences(sessionId);
      if (result?.ok !== true) throw new Error('link scrub refused');
    });
  }

  await flushDeletedSessionStore(
    service,
    sessionId,
    cleanupErrors,
    'canonical_store_flush',
    service.sessionStore
  );
  await flushDeletedSessionStore(
    service,
    sessionId,
    cleanupErrors,
    'shadow_store_flush',
    service.shadowStore
  );

  if (typeof service.turnEventJournal?.purgeTurnsAfter === 'function') {
    await runDeleteCleanupStep(
      service,
      sessionId,
      cleanupErrors,
      'turn_event_journal',
      async () => {
        service.turnEventJournal.purgeTurnsAfter(sessionId, new Set());
        service.turnEventJournal.flush?.();
        const remaining = service.turnEventJournal.listAll?.()?.[sessionId];
        if (remaining && Object.keys(remaining.turns || {}).length) {
          throw new Error('journal purge remains visible after flush');
        }
      }
    );
  }

  if (attachmentPreparationError) {
    recordDeleteCleanupError(
      service,
      sessionId,
      cleanupErrors,
      'attachment_assets',
      'candidate_scan_failed',
      attachmentPreparationError
    );
  } else if (service.attachmentAssetStore && deletedAssetPaths.length) {
    await runDeleteCleanupStep(
      service,
      sessionId,
      cleanupErrors,
      'attachment_assets',
      async () => {
        const pruned = await service.attachmentAssetStore.pruneAssetPaths(
          deletedAssetPaths,
          collectRemainingReferencedAssetPaths(service, sessionId)
        );
        if (pruned?.failedCount > 0) throw new Error('attachment files could not be removed');
      }
    );
  }

  if (payloadPreparationError) {
    recordDeleteCleanupError(
      service,
      sessionId,
      cleanupErrors,
      'ipc_payloads',
      'candidate_scan_failed',
      payloadPreparationError
    );
  } else if (service.ipcPayloadStore && deletedPayloadPaths.length) {
    await runDeleteCleanupStep(service, sessionId, cleanupErrors, 'ipc_payloads', async () => (
      // graceMs: 0 -- the age grace exists to protect a payload written mid-turn
      // whose message is not persisted yet. These candidates came FROM persisted
      // messages of a session that has already been quiesced and deleted, so
      // that hazard cannot apply, and the default hour would strand the payloads
      // of any session deleted soon after its last turn.
      service.ipcPayloadStore.prunePayloadPaths(
        deletedPayloadPaths,
        collectRemainingReferencedPayloadKeys(service, sessionId),
        { graceMs: 0 }
      )
    ));
  }

  if (service.artifactService) {
    await runDeleteCleanupStep(service, sessionId, cleanupErrors, 'artifacts', async () => {
      if (artifactPreparationError) throw artifactPreparationError;
      if (artifactDeletion) await artifactDeletion.deleteSessionArtifacts();
      else await service.artifactService.deleteSessionArtifacts(sessionId);
      if (typeof service.artifactService.pruneOrphanedArtifacts === 'function') {
        // Provider form: re-resolved before each deletion so a fork that
        // persists a branch mid-prune is not swept on a stale snapshot.
        await service.artifactService.pruneOrphanedArtifacts(
          () => collectRemainingSessionIds(service, sessionId)
        );
      }
    });
  }

  if (service.options?.userDataPath) {
    await runDeleteCleanupStep(service, sessionId, cleanupErrors, 'todo_list', async () => {
      purgeSessionTodoList(service.options.userDataPath, sessionId);
    });
  }

  if (typeof service.sessionStore?.purgeSessionRecoveryCopies === 'function') {
    await runDeleteCleanupStep(service, sessionId, cleanupErrors, 'recovery_copies', async () => {
      const result = service.sessionStore.purgeSessionRecoveryCopies(sessionId);
      tally.add({ files: result?.removed });
      if (result?.failed > 0) throw new Error('recovery copies could not be removed');
    });
  }

  if (typeof service.terminalRepairStore?.deleteSession === 'function') {
    await runDeleteCleanupStep(service, sessionId, cleanupErrors, 'terminal_repairs', async () => {
      const result = service.terminalRepairStore.deleteSession(sessionId);
      if (result?.ok !== true || result?.durable !== true) {
        throw new Error('terminal repair deletion was not durable');
      }
    });
  }

  if (typeof service.usageHistory?.resetSession === 'function') {
    await runDeleteCleanupStep(
      service,
      sessionId,
      cleanupErrors,
      'usage',
      async () => {
        const result = await service.usageHistory.resetSession(sessionId);
        if (result?.ok !== true) {
          throw new Error('usage history reset failed');
        }
      }
    );
  }

  await runSessionPurges(service, sessionId, cleanupErrors, runDeleteCleanupStep, tally);

  return {
    cleanup_status: cleanupErrors.length ? 'degraded' : 'complete',
    cleanup_errors: cleanupErrors,
    freed: await tally.settle(),
  };
}

async function deleteSession(service, sessionId) {
  if (isPrimarySession(service.sessionStore, sessionId)) {
    return { object: 'session', id: sessionId, deleted: false, reason: PRIMARY_PROTECTED };
  }
  // A deleted chat's "Always for this chat" Python grant ends with it.
  service.chatPythonGrants?.clearSession?.(sessionId);
  let artifactDeletion = null;
  let artifactPreparationError = null;
  if (service.artifactService?.forSessionAuthority) {
    try {
      const authority = service.projectAuthority.captureSession(sessionId);
      artifactDeletion = service.artifactService.forSessionAuthority(authority, sessionId)
        .prepareSessionDeletion(sessionId);
    } catch (error) {
      // History deletion is still permitted; failed capture must never fall
      // back to a UI root or remove another session's scratch files.
      artifactPreparationError = error;
    }
  }
  let deletedAssetPaths = [];
  let attachmentPreparationError = null;
  if (service.attachmentAssetStore) {
    try {
      deletedAssetPaths = collectDeletedSessionAssetPaths(service, sessionId);
    } catch (error) {
      attachmentPreparationError = error;
    }
  }
  let deletedPayloadPaths = [];
  let payloadPreparationError = null;
  if (service.ipcPayloadStore) {
    try {
      deletedPayloadPaths = [...collectDeletedSessionPayloadKeys(service, sessionId)];
    } catch (error) {
      payloadPreparationError = error;
    }
  }

    const deleted = service.sessionStore.deleteSession(sessionId, { scrubLinks: false });
    if (deleted !== true) {
      return {
        object: 'session',
        id: sessionId,
        deleted: false,
      };
    }
    const cleanup = await cleanupDeletedSession(
      service,
      sessionId,
      deletedAssetPaths,
      attachmentPreparationError,
      deletedPayloadPaths,
      payloadPreparationError,
      { deleteShadow: Boolean(service.shadowStore?.getSession?.(sessionId)),
        artifactDeletion, artifactPreparationError }
    );
    return {
      object: 'session',
      id: sessionId,
      deleted: true,
      ...cleanup,
    };
}

async function getSessionMessages(service, sessionId) {
    const session = service.sessionStore.getSession(sessionId);
    const messages = Array.isArray(session?.messages) ? [...session.messages] : [];
    const turnEvents = Array.isArray(session?.turn_events) ? [...session.turn_events] : [];
    // Runtime state is a read-time view, never a rewrite of transcript history.
    // Page the scoped index so old paused turns receive the same authority.
    const runtimeStatuses = new Map();
    const runtimeStore = service.sessionRuntime?.store;
    if (session && typeof runtimeStore?.listSummaries === 'function') {
      let cursor = null;
      const activeTurnId = typeof session.active_turn?.turn_id === 'string'
        ? session.active_turn.turn_id.trim() : '';
      do {
        const page = runtimeStore.listSummaries({ sessionId, cursor, limit: 100 });
        for (const work of page.items) {
          // A terminal response clears active_turn before the scheduler settles its work.
          // Drop that gap's stale running label instead of persisting it in the UI.
          if (
            work.status === 'running'
            && (!session.active_turn || (activeTurnId && activeTurnId !== work.turn_id))
          ) continue;
          if (work.session_id === sessionId) runtimeStatuses.set(work.turn_id, work.status);
        }
        cursor = page.next_cursor;
      } while (cursor);
    }
    return {
      object: 'list',
      // Saved attachment paths from an older profile root read as current-root
      // paths (row 216), also a read-time view.
      data: viewWithCurrentAssetPaths(hydrateMessagesWithTerminalRepairs(
        service,
        sessionId,
        messages
      ).map(message => runtimeStatuses.has(message.turn_id)
        ? { ...message, runtime_status: runtimeStatuses.get(message.turn_id) }
        : message), service.attachmentAssetStore),
      turn_event_log_version: Number(session?.turn_event_log_version || 0),
      turn_events: viewWithCurrentAssetPaths(resolveCanonicalTextMessageOwners(turnEvents, messages), service.attachmentAssetStore),
      // Authoritative in-flight signal for the renderer's rehydrate gate: a
      // settled turn has active_turn === null (clearActiveTurn always persists),
      // so reopening it does not resurrect a phantom Active Turn deck
      // (session-persistence audit #2).
      active_turn: session?.active_turn || null,
      has_more: false,
    };
}

function pushSessionToolPreferences(service, sessionId, streamId, previous, stored) {
  if (typeof service.sessionExecutionAuthority?.disableToolsForSession !== 'function') return;
  const catalog = service.currentStatus?.tools_status;
  const denyList = resolveSessionToolDenyList(stored, catalog);
  const previousDenies = new Set(resolveSessionToolDenyList(previous, catalog));
  const deniedTools = new Set(denyList);
  service.sessionExecutionAuthority.disableToolsForSession(sessionId, denyList);
  let pendingApprovalsDenied = 0;
  for (const [approvalId, pending] of service.pendingToolApprovals || []) {
    if (pending.sessionId !== sessionId || !deniedTools.has(pending.toolName)) continue;
    if (service.denyToolCall(approvalId)) pendingApprovalsDenied += 1;
  }
  service._emitServiceLog?.('INFO', 'session.tool_preferences_pushed', {
    sessionId,
    streamId,
    newlyDeniedToolCount: denyList.filter(name => !previousDenies.has(name)).length,
    pendingApprovalsDenied,
  });
}

async function setSessionPreferences(service, sessionId, preferences = {}) {
  if (!sessionId) {
    return null;
  }
  const previous = service.sessionStore.getSession?.(sessionId) || null;
  const updated = service.sessionStore.setSessionPreferences(
    sessionId,
    normalizeLockdownPreferencePatch(preferences)
  );
  const stored = service.sessionStore.getSession?.(sessionId) || updated;
  if (updated) service.chatWorkspace?.notifyCoordinationChanged?.(sessionId);
  const changedKeys = stored
    ? ['run_mode', 'plan_mode'].filter((key) => stored[key] !== previous?.[key])
    : [];
  const modeChanged = changedKeys.length > 0;
  if (changedKeys.includes('run_mode')) service.primaryFullAuto?.noteRunMode?.(sessionId, stored.run_mode);
  const toolPreferencesChanged = stored && ['tool_category_overrides', 'tool_connection_overrides']
    .some(key => !isDeepStrictEqual(stored[key], previous?.[key]));
  const activeTurn = modeChanged || toolPreferencesChanged
    ? service.sessionStore.getActiveTurn?.(sessionId) : null;
  const streamId = String(activeTurn?.stream_id || activeTurn?.request_id || '').trim();
  const hasActiveStream = Boolean(streamId && service.activeStreams?.has?.(streamId));
  if (
    modeChanged && hasActiveStream
    && typeof service.sidecarClient?.notifySessionRunModeUpdated === 'function'
  ) {
    const runMode = String(stored.run_mode || '').trim().toLowerCase();
    const controller = service.activeStreams.get(streamId);
    if (controller) delete controller.unattendedPauseRequested;
    const approvalMode = runMode === 'auto' ? 'auto_run' : 'prompt';
    const readOnly = runMode === 'plan' || runMode === 'propose' || stored.plan_mode === true;
    service.sidecarClient.notifySessionRunModeUpdated({ sessionId, approvalMode, readOnly });
    // The execution authority fails the in-flight request on its next
    // revalidation (run_mode_changed), except Ask -> Auto, which it follows;
    // this line is the log's only cause.
    service._emitServiceLog?.('INFO', 'session.run_mode_pushed', {
      sessionId,
      streamId,
      changedKeys,
      approvalMode,
      readOnly,
    });
  } else if (modeChanged && !hasActiveStream) {
    service._emitServiceLog?.('INFO', 'session.run_mode_push_skipped', {
      sessionId,
      changedKeys,
    });
  }
  if (toolPreferencesChanged && hasActiveStream) {
    pushSessionToolPreferences(service, sessionId, streamId, previous, stored);
  }
  return updated;
}

function pauseSessionAutoRun(service, sessionId, {
  streamId,
  reason,
  idleSeconds,
} = {}) {
  const session = service.sessionStore.getSession?.(sessionId) || null;
  if (!session) {
    return { requested: false, reason: 'no_session' };
  }
  const activeTurn = service.sessionStore.getActiveTurn?.(sessionId);
  const activeStreamId = String(activeTurn?.stream_id || activeTurn?.request_id || '').trim();
  const requestedStreamId = String(streamId || '').trim();
  if (
    !activeStreamId
    || (requestedStreamId && activeStreamId !== requestedStreamId)
    || !service.activeStreams?.has?.(activeStreamId)
  ) {
    return { requested: false, reason: 'no_live_stream' };
  }
  const runMode = String(session.run_mode || '').trim().toLowerCase();
  if (runMode !== 'auto') {
    return { requested: false, reason: 'not_auto' };
  }
  if (typeof service.sidecarClient?.notifySessionRunModeUpdated !== 'function') {
    return { requested: false, reason: 'transport_unavailable' };
  }

  const readOnly = runMode === 'plan' || session.plan_mode === true;
  service.sidecarClient.notifySessionRunModeUpdated({
    sessionId,
    approvalMode: 'prompt',
    readOnly,
    reason,
  });
  const controller = service.activeStreams.get(activeStreamId);
  if (controller && reason === 'unattended_idle') {
    controller.unattendedPauseRequested = true;
    // Row 186: a card already waiting on this stream is stored for the owner at once, not held for 4 hours.
    service.parkWaitingApprovals?.(activeStreamId, 'away');
  }
  service._emitServiceLog('INFO', 'session.auto_run_pause_requested', {
    sessionId,
    streamId: activeStreamId,
    reason,
    idleSeconds,
  });
  return {
    requested: true,
    sessionId,
    streamId: activeStreamId,
    approvalMode: 'prompt',
    readOnly,
  };
}

async function setSessionMeta(service, sessionId, meta = {}) {
  if (!sessionId) {
    return null;
  }
  // Row 69: the primary chat is never archived (unarchive and pin changes stay allowed). No `id`
  // in the refusal, so the renderer's acknowledgement check reads it as a failed write.
  if (meta?.archived_at && isPrimarySession(service.sessionStore, sessionId)) {
    return { ok: false, session_id: sessionId, reason: PRIMARY_PROTECTED };
  }
  return service.sessionStore.setSessionMeta(sessionId, meta);
}

async function sweepEmptySessions(service, { dryRun = false, currentSessionId = null } = {}) {
  const candidates = service.sessionStore.sweepEmptySessions({
    dryRun: true,
    currentSessionId: currentSessionId ? String(currentSessionId) : null,
  });
  const candidateIds = Array.isArray(candidates?.candidateIds)
    ? candidates.candidateIds.map((id) => String(id || '').trim()).filter(Boolean)
    : [];
  const eligibleIds = candidateIds.filter((sessionId) => {
    let active = service.sessionTurnActors?.hasActiveLifecycle?.(sessionId) === true;
    try {
      active = active || Boolean(service.sessionStore.getActiveTurn?.(sessionId));
    } catch (error) {
      active = true;
      service._emitServiceLog?.('WARN', 'session.sweep_active_state_unavailable', {
        sessionId,
        errorName: String(error?.name || 'Error').slice(0, 80),
      });
    }
    if (active) {
      service._emitServiceLog?.('DEBUG', 'session.sweep_active_candidate_skipped', {
        sessionId,
      });
    }
    return !active;
  });
  const filteredCandidates = eligibleIds.length === candidateIds.length
    ? candidates
    : { ...candidates, candidateIds: eligibleIds };
  if (dryRun === true) return filteredCandidates;
  if (typeof service.deleteSession !== 'function') {
    throw new Error('Lifecycle-aware session deletion is unavailable.');
  }
  let deleted = 0;
  const failures = [];
  for (const sessionId of eligibleIds) {
    try {
      const result = await service.deleteSession(sessionId);
      if (result?.deleted === true) {
        deleted += 1;
      } else {
        failures.push({
          sessionId,
          reason: String(result?.reason || 'delete_refused').slice(0, 120),
        });
      }
    } catch (error) {
      const reason = String(error?.code || error?.reason || 'delete_failed').slice(0, 120);
      failures.push({ sessionId, reason });
      service._emitServiceLog?.('WARN', 'session.sweep_delete_failed', {
        sessionId,
        reason,
        errorName: String(error?.name || 'Error').slice(0, 80),
      });
    }
  }
  return {
    candidateIds: eligibleIds,
    deleted,
    ...(failures.length ? { failed: failures.length, failures } : {}),
  };
}

async function updateSessionMessage(service, sessionId, messageId, patch = {}) {
  if (!sessionId || !messageId) {
    return null;
  }
  return service.sessionStore.updateMessage(sessionId, messageId, patch);
}

module.exports = {
  listSessions,
  createSession,
  createLinkedChildSession,
  expandParentOf,
  renameSession,
  deleteSession,
  getSessionMessages,
  setSessionPreferences,
  pauseSessionAutoRun,
  setSessionMeta,
  sweepEmptySessions,
  updateSessionMessage,
  editUserMessageAndTruncate,
  normalizeLockdownPreferencePatch,
  normalizeInitialPrompt,
  MAX_INITIAL_PROMPT_CHARS,
};
