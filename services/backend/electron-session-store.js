const crypto = require('crypto');
const { buildCreatedSession } = require('./session-store-create-record');
const { createConversationStorePort } = require('./conversation-store-port');
const {
  clipTitle,
  normalizeMessage,
  normalizeSession,
  nowIso,
} = require('./electron-session-store-normalize');
const { activeTurnMethods } = require('./electron-session-store-active-turn');
const { listSummaryMethods } = require('./electron-session-store-list-summary');
const { messageMethods } = require('./electron-session-store-messages');
const { installPrototypeMethods } = require('../shared/install-prototype-methods');
const {
  getLocalISODate,
  localIsoDateFromTimestamp,
  normalizeActiveTurn,
  normalizeActiveTurnStatus,
  normalizeSessionProjectId,
  normalizeSessionStartDate, sanitizePublicSessionSummary,
} = require('./session-normalizers');
const { normalizeProjectId } = require('../projects/project-schema');
const { buildSessionPreferencesPatch } = require('./session-preferences-patch');
const { changeBookmarks } = require('./session-bookmarks');
const { firstTaskRow, ownMessages } = require('./helper-session-list');
const { lastTurnId } = require('./session-report-records');
const { normalizeCompactionSnapshot } = require('./session-compaction-snapshot');
const { clearedToolTrimMark, normalizeSessionContextUsage } = require('./session-context-usage');
const { buildSessionSummary } = require('./session-summary-projection');
const {
  TURN_EVENT_LOG_VERSION, settleStalePlanDocumentsOnRead,
  appendTurnEventsToSession,
  compactTurnEventsToWholeTurns,
} = require('./session-turn-events');
const { settleInterruptedPluginOperationOnRead } = require('./plugin-session-settlement');
const {
  SessionStorageBackend,
  deriveSessionsDirectory,
} = require('./session-storage-backend');
const {
  normalizeHelperWriteState,
  normalizePromotedFrom,
  normalizeSessionType,
  sessionAllowsChatSend,
} = require('./session-type');
const {
  LEGACY_MONOLITHIC_MAX_SCHEMA_VERSION,
  STORE_SCHEMA_VERSION,
  migrateStorePayload,
  normalizeBranchOrigin,
  normalizeLinkedSessionIds,
} = require('./session-store-migrations');
const { settleSuggestedChangesOnRead } = require('./suggested-changes-store');
const { normalizeCoordinationFields, stripCoordinationFields } = require('./session-coordination-records');
// TURN_EVENT_LOG_VERSION and the turn-event append/persist helpers now live in
// ./session-turn-events (imported above and re-exported below); the constant is
// still surfaced from this module for backward compatibility with importers.
const DEFAULT_MAX_TURN_EVENTS_PER_SESSION = 5000;
const HELPER_REPORT_MAX_CHARS = 4000;
const DEFAULT_TURN_EVENT_COMPACTION_KEEP = 4000;
// Production opts into trailing-edge writes; tests stay immediate. The split
// layout keeps each write O(one session), while streaming bursts still benefit
// from coalescing. Debounced callers must flush or dispose before shutdown.
const DEFAULT_WRITE_DEBOUNCE_MS = 0;

function createSessionId() {
  return `sess_${Date.now()}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

// Final mutations share one helper for normalization, compaction, and persistence.
class ElectronSessionStore {
  constructor(filePath, {
    shellConfigService = null,
    logger = null,
    maxTurnEventsPerSession = DEFAULT_MAX_TURN_EVENTS_PER_SESSION,
    turnEventCompactionKeep = DEFAULT_TURN_EVENT_COMPACTION_KEEP,
    writeDebounceMs = DEFAULT_WRITE_DEBOUNCE_MS,
    sessionJournal,
  } = {}) {
    this.filePath = filePath;
    this._logger = typeof logger === 'function' ? logger : null;
    this._maxTurnEventsPerSession = DEFAULT_MAX_TURN_EVENTS_PER_SESSION;
    this._turnEventCompactionKeep = DEFAULT_TURN_EVENT_COMPACTION_KEEP;
    this.configureCompaction({ maxTurnEventsPerSession, turnEventCompactionKeep });
    const sessionsDir = deriveSessionsDirectory(filePath);
    this._backend = new SessionStorageBackend(sessionsDir, {
      legacyMonolithicPath: filePath,
      schemaVersion: STORE_SCHEMA_VERSION,
      legacyMaxSchemaVersion: LEGACY_MONOLITHIC_MAX_SCHEMA_VERSION,
      migratePayload: (payload) => migrateStorePayload(payload, { normalizeMessage }),
      normalizeSession: (id, record) => normalizeSession(id, record),
      summarizeSession: (session) => (session?.composer_draft ? { ...buildSessionSummary(session), composer_draft: session.composer_draft } : buildSessionSummary(session)),
      migrateSummary: (summary, version) => ({ ...summary,
        project_id: normalizeSessionProjectId(summary?.project_id, { legacyFallback: version < 21 }) }),
      writeDebounceMs,
      journal: { append: sessionJournal },
      logger: this._logger,
      storeName: 'session_store',
      activeTurnMarker: true,
    });
    this.turnEventLogVersion = TURN_EVENT_LOG_VERSION;
    this.conversationStore = createConversationStorePort(this, { kind: 'electron' });
    this.shellConfigService = shellConfigService;
  }

  // Test-injection seam: tests override `store.store.write` to simulate disk
  // failures. The legacy backend exposed a single FileJsonStore; the split
  // backend exposes the index store here so the same override pattern still
  // produces a `session_store.write_failed` log without updating the cache.
  get store() {
    return this._backend._indexStore;
  }

  configureCompaction({
    maxTurnEventsPerSession = DEFAULT_MAX_TURN_EVENTS_PER_SESSION,
    turnEventCompactionKeep = DEFAULT_TURN_EVENT_COMPACTION_KEEP,
  } = {}) {
    const maxEvents = Math.max(0, Math.floor(Number(maxTurnEventsPerSession) || 0));
    const keepEvents = Math.max(0, Math.floor(Number(turnEventCompactionKeep) || 0));
    this._maxTurnEventsPerSession = maxEvents || DEFAULT_MAX_TURN_EVENTS_PER_SESSION;
    this._turnEventCompactionKeep = Math.min(
      keepEvents || DEFAULT_TURN_EVENT_COMPACTION_KEEP,
      this._maxTurnEventsPerSession
    );
  }

  // Whole-index read for legacy callers (branching, persistSessionToStore). Summary values are shared by
  // reference; message and turn-event bodies remain in per-session files.
  _read() {
    return this._backend.getIndexSnapshot();
  }

  // Whole-index write: diff summary references so one insert stays O(1).
  _write(payload, { persist = true } = {}) {
    const incoming =
      payload && payload.sessions && typeof payload.sessions === 'object' && !Array.isArray(payload.sessions)
        ? payload.sessions
        : {};
    const indexSnapshot = this._backend.getIndexSnapshot();
    const currentSessions = indexSnapshot.sessions || {};

    for (const currentId of Object.keys(currentSessions)) {
      if (!Object.prototype.hasOwnProperty.call(incoming, currentId)) {
        this._backend.deleteSession(currentId);
      }
    }
    let success = true;
    for (const incomingId of Object.keys(incoming)) {
      const incomingValue = incoming[incomingId];
      const cachedValue = currentSessions[incomingId];
      if (incomingValue && cachedValue && incomingValue === cachedValue) {
        continue;
      }
      if (this._backend.upsertSession(incomingId, incomingValue, { persist }) === false) success = false;
    }
    return success;
  }

  _withSessionMutation(sessionId, patch, { bumpUpdatedAt = true, persist = true } = {}) {
    const current = this._backend.getSession(sessionId);
    if (!current) {
      return null;
    }
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return null;
    }
    // Reuse tagged messages so repeated active-turn patches stay incremental.
    const next = normalizeSession(sessionId, {
      ...current,
      ...patch,
      updated_at: bumpUpdatedAt ? nowIso() : current.updated_at,
    }, { reuseTaggedMessages: true });
    const ok = this._backend.upsertSession(sessionId, next, { persist, alreadyNormalized: true });
    if (!ok) {
      return null;
    }
    return this._toSummary(next);
  }

  flush() {
    return this._backend.flush();
  }

  getTranscriptCachePressure() { return this._backend.getCachePressure(); }

  onTranscriptCacheAvailable(listener) { return this._backend.onCacheAvailable(listener); }

  getTurnEventStamp(sessionId) { return this._backend.getTurnEventStamp(sessionId); }

  hasPendingWrites() {
    return this._backend.hasPendingWrites();
  }

  // Force one session durable before its crash-recovery journal is cleared.
  flushSession(sessionId) {
    return this._backend.flushSession(sessionId);
  }

  logTurnWriteVolume(sessionId) {
    return this._backend?.logTurnWriteVolume?.(sessionId) ?? null;
  }

  async flushAsync() {
    return this._backend.flushAsync();
  }

  purgeSessionRecoveryCopies(sessionId) {
    return this._backend.purgeSessionRecoveryCopies(sessionId);
  }

  // True when a newer on-disk schema froze writes.
  hasNewerSchema() {
    return this._backend.hasNewerSchema();
  }

  hasPendingMigrations() {
    return this._backend.hasPendingMigrations();
  }

  async runPendingMigrations(options = {}) {
    return this._backend.runPendingMigrations(options);
  }

  dispose() {
    this._backend.dispose();
  }

  async disposeAsync() {
    await this._backend.disposeAsync();
  }

  // Cache-neutral canonical record for read-only bulk scans; getSession() is
  // the mutation-isolated alternative.
  peekSession(sessionId) {
    return this._backend.peekSession(sessionId);
  }

  getSessionIds() {
    return this._backend.getSessionIds();
  }

  // `sessionType` / `imageConfig` retain the legacy schema-v17 image adapter.
  // Row 257: only createSessionWithId can create a helper; this IPC-facing path refuses the type.
  createSession({ title, preferences, sessionType, pluginSession, imageConfig, composerDraft, linkedTaskId, projectId, sessionRole } = {}) {
    if ((projectId !== undefined && !normalizeProjectId(projectId)) || normalizeSessionType(sessionType) === 'helper') return null;
    const sessionId = createSessionId();
    return this._createSessionRecord(sessionId, {
      title, preferences, sessionType, pluginSession, imageConfig, composerDraft, linkedTaskId, projectId, sessionRole,
    });
  }

  createSessionWithId(sessionId, {
    title, preferences, sessionType, pluginSession, imageConfig, composerDraft, linkedTaskId, projectId, sessionIncarnation, spawnedFrom, helperMeta, seed, helperWorktreePath,
  } = {}) {
    const normalizedSessionId = String(sessionId || '').trim();
    if (!normalizedSessionId || (projectId !== undefined && !normalizeProjectId(projectId))) return null;
    return this._createSessionRecord(normalizedSessionId, {
      title, preferences, sessionType, pluginSession, imageConfig, composerDraft, linkedTaskId, projectId, sessionIncarnation, spawnedFrom, helperMeta, seed, helperWorktreePath,
    });
  }

  _createSessionRecord(sessionId, options = {}) {
    const session = buildCreatedSession(sessionId, options, { normalizeSession, clipTitle });
    if (!session) return null;
    const ok = this._backend.upsertSession(sessionId, session, { persist: true });
    if (!ok) {
      // The backend refused the write (newer-schema read-only mode) and did
      // not cache the record: returning a summary here would fabricate a
      // session that getSession() cannot find.
      return null;
    }
    return this._toSummary(session);
  }

  getSession(sessionId) {
    const planSettled = settleStalePlanDocumentsOnRead({ backend: this._backend, logger: this._logger, sessionId, session: this._backend.getSession(sessionId), normalizeSession });
    const pluginSettled = settleInterruptedPluginOperationOnRead({ backend: this._backend, logger: this._logger, sessionId, session: planSettled, normalizeSession });
    const session = settleSuggestedChangesOnRead({ backend: this._backend, logger: this._logger, sessionId, session: pluginSettled, normalizeSession });
    return session ? normalizeSession(sessionId, session) : null;
  }

  getSessionMessages(sessionId) {
    const session = this.getSession(sessionId);
    return session ? [...session.messages] : [];
  }

  // Lookup-only message view. getSessionMessages() goes through
  // getSession(), re-normalizing every message and normalizing + sorting the
  // whole turn_events log just to hand back an array the caller scans for one
  // id. The backend cache is already canonical, so copying the array is enough
  // to isolate array identity; message objects are shared BY REFERENCE and must
  // only be read (write paths replace messages, never mutate them). Callers
  // needing mutation isolation or turn_events must use getSessionMessages().
  peekSessionMessages(sessionId) {
    const session = this._backend.getSession(sessionId);
    return session ? [...session.messages] : [];
  }

  getSessionTurnEvents(sessionId) {
    const session = this.getSession(sessionId);
    return session ? [...session.turn_events] : [];
  }

  renameSession(sessionId, title) {
    return this.updateSession(sessionId, { title: clipTitle(title) });
  }

  scrubLinkedSessionReferences(sessionId) {
    const failedSessionIds = [];
    const indexSessions = this._backend.getIndexSnapshot().sessions || {};
    for (const [currentSessionId, summary] of Object.entries(indexSessions)) {
      if (currentSessionId === sessionId) continue;
      const linkedIds = Array.isArray(summary.linked_session_ids)
        ? summary.linked_session_ids
        : [];
      if (!linkedIds.includes(sessionId)) continue;
      const session = this._backend.getSession(currentSessionId);
      if (!session) continue;
      const next = normalizeSession(currentSessionId, {
        ...session,
        linked_session_ids: normalizeLinkedSessionIds(
          session.linked_session_ids,
          currentSessionId
        ).filter((linkedSessionId) => linkedSessionId !== sessionId),
      });
      if (this._backend.upsertSession(currentSessionId, next, { persist: true }) !== true) {
        failedSessionIds.push(currentSessionId);
      }
    }
    return { ok: failedSessionIds.length === 0, failedSessionIds };
  }

  // JCA-003 manual-compaction snapshot: pass null to clear. History-rewrite
  // mutations below invalidate it eagerly via retainCompactionSnapshotForMessages.
  setCompactionSnapshot(sessionId, snapshot) {
    const compactionSnapshot = normalizeCompactionSnapshot(snapshot);
    const usage = compactionSnapshot && clearedToolTrimMark(this.peekSessionSummary(sessionId)?.context_usage);
    return this._updateSessionRecord(sessionId, { compaction_snapshot: compactionSnapshot, ...(usage ? { context_usage: usage } : {}) }, {
      bumpUpdatedAt: false,
    });
  }

  // Last authoritative terminal context reading (composer-ring cold-reopen
  // seed). Pass null to clear. History-rewrite mutations below drop it.
  setSessionContextUsage(sessionId, record) {
    return this._updateSessionRecord(sessionId, {
      context_usage: normalizeSessionContextUsage(record),
    }, {
      bumpUpdatedAt: false,
    });
  }

  setTurnIdentity(sessionId, { session_incarnation, turn_generation } = {}) {
    return this.updateSession(sessionId, {
      session_incarnation: String(session_incarnation || '').trim(),
      turn_generation: Number(turn_generation),
    });
  }

  deleteSession(sessionId, { scrubLinks = true } = {}) {
    if (!this._backend.hasSession(sessionId)) {
      return false;
    }
    // The backend now returns a non-boolean failure shape
    // (`{ ok: false, reason: 'delete_failed' }`) when the underlying file
    // removal genuinely failed, so a bare truthiness check would let that
    // object slip through as "removed". Require the literal success value.
    const removed = this._backend.deleteSession(sessionId);
    if (removed !== true) {
      return false;
    }
    if (scrubLinks) {
      const scrubbed = this.scrubLinkedSessionReferences(sessionId);
      if (!scrubbed.ok) {
        this._logger?.('WARN', 'session_store.link_scrub_degraded', {
          sessionId,
          failedCount: scrubbed.failedSessionIds.length,
        });
      }
    }
    if (
      this.shellConfigService
      && typeof this.shellConfigService.updateWorkspaceState === 'function'
      && typeof this.shellConfigService.getWorkspaceState === 'function'
    ) {
      const workspace = this.shellConfigService.getWorkspaceState();
      this.shellConfigService.updateWorkspaceState({
        activeSessionId: workspace.activeSessionId === sessionId ? null : workspace.activeSessionId,
        openSessionIds: workspace.openSessionIds.filter((openSessionId) => openSessionId !== sessionId),
      });
    }
    return true;
  }

  setSessionPreferences(sessionId, preferences = {}) {
    return this._updateSessionRecord(sessionId, this._preferencesPatch(preferences, this.getSession(sessionId) || {}));
  }

  // Whole-turn compaction rules live with the shared turn-event helpers.
  _compactTurnEvents(sessionId, turnEvents) {
    const result = compactTurnEventsToWholeTurns({
      sessionId,
      turnEvents,
      maxEvents: this._maxTurnEventsPerSession,
      keepEvents: Number(this._turnEventCompactionKeep) || DEFAULT_TURN_EVENT_COMPACTION_KEEP,
    });
    if (result.compacted && this._logger) {
      this._logger('WARN', 'session_store.turn_events_compacted', {
        sessionId,
        compactedCount: result.compactedEventCount,
        compactedTurnCount: result.compactedTurnCount,
        retainedCount: result.turnEvents.length - 1,
      });
    }
    return result.turnEvents;
  }

  // Returns { ok, appended, duplicateCount, reason } after its durable flush.
  appendTurnEvents(sessionId, events, options = {}) {
    return appendTurnEventsToSession(this, sessionId, events, options);
  }

  updateSession(sessionId, patch = {}, { bumpUpdatedAt = true } = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return null;
    const safePatch = { ...patch };
    // Only their own seams write these: the role (row 69), the team host's allowed nodes and row 172 fields (setSessionPreferences), row 223's status and pin.
    // Row 257: the session type and helper lineage are fixed at creation (createSessionWithId); no generic patch moves them.
    // 2F: nor the breadcrumb that makes an opened helper a chat everywhere (only promoteHelperToChat writes it).
    for (const key of ['runtime_continuations', 'suggested_changes', 'session_role', 'allowed_nodes', 'team_tool_switches', 'preference_log', 'team_status', 'team_pinned', 'team_queue', 'session_type', 'helper_meta', 'promoted_from', 'helper_pruned_at', 'helper_write_state', 'helper_paths', 'bookmarks']) delete safePatch[key];
    if (safePatch.worktree_path !== null) delete safePatch.worktree_path;
    stripCoordinationFields(safePatch);
    return this._updateSessionRecord(sessionId, safePatch, { bumpUpdatedAt });
  }

  // Pin/archive and automatic title metadata must not bump recency.
  setSessionMeta(sessionId, meta = {}) {
    const patch = {};
    if (Object.prototype.hasOwnProperty.call(meta, 'pinned')) {
      patch.pinned = meta.pinned === true;
    }
    if (Object.prototype.hasOwnProperty.call(meta, 'archived_at')) {
      patch.archived_at = meta.archived_at ? String(meta.archived_at) : null;
    }
    if (String(meta.title || '').trim()) {
      patch.title = clipTitle(meta.title);
    }
    if (!Object.keys(patch).length) {
      const session = this._backend.getSession(sessionId);
      return session ? this._toSummary(session) : null;
    }
    return this._updateSessionRecord(sessionId, patch, { bumpUpdatedAt: false });
  }

  // Row 278: the one writer of a chat's bookmarks. Not a change to the chat itself: its place in the list and the
  // message index stay as they are. -> { ok, session } or { ok: false, reason }.
  setMessageBookmark(sessionId, messageId, change = {}) {
    const session = this.getSession(String(sessionId || '').trim());
    if (!session) return { ok: false, reason: 'chat_not_found' };
    const next = changeBookmarks(session, String(messageId || ''), change);
    if (!next.ok) return next;
    const summary = this._updateSessionRecord(session.id, { bookmarks: next.bookmarks }, { bumpUpdatedAt: false });
    return summary ? { ok: true, session: summary } : { ok: false, reason: 'not_saved' };
  }

  _updateSessionRecord(sessionId, patch = {}, { bumpUpdatedAt = true, persist = true } = {}) {
    return this._withSessionMutation(sessionId, patch, { bumpUpdatedAt, persist });
  }

  // Trusted full-profile archive restore only (never reachable from IPC): the six coordination fields of a
  // just-imported chat, normalized, in one flushed write. Refuses a chat that already carries coordination.
  restoreSessionCoordination(sessionId, record) {
    const current = this._backend.peekSession(sessionId);
    if (!current || !record || typeof record !== 'object' || Array.isArray(record)) return false;
    if (JSON.stringify(normalizeCoordinationFields(current)) !== JSON.stringify(normalizeCoordinationFields({}))) return false;
    const patch = normalizeCoordinationFields(record);
    return Boolean(this._updateSessionRecord(sessionId, patch, { bumpUpdatedAt: false })) && this.flushSession(sessionId) === true;
  }

  // Row 257 2F: the one way a helper becomes a chat (no patch moves the type). One write made durable at once: the type,
  // the dropped helper_meta, the breadcrumb and lockdown (kept, or the parent's) change together, and a write that fails
  // or cannot be flushed puts the helper back. Title, project, model, messages and usage stay. -> the chat's summary or null.
  // Wave 4: `dropWorktree` unbinds a helper worktree that is gone, so the chat opens on the project folder.
  promoteHelperToChat(sessionId, { promotedFrom, lockdown = false, dropWorktree = false } = {}) {
    const current = this._backend.getSession(sessionId);
    const breadcrumb = normalizePromotedFrom(promotedFrom);
    if (!current || current.session_type !== 'helper' || !breadcrumb) return null;
    const indexBefore = this._backend.getIndexSnapshot();
    const { helper_meta: _lineage, ...record } = current;
    const next = normalizeSession(sessionId, { ...record, session_type: 'chat', promoted_from: breadcrumb,
      lockdown: current.lockdown === true || lockdown === true, ...(dropWorktree ? { worktree_path: null } : {}), updated_at: nowIso() }, { reuseTaggedMessages: true });
    const written = this._backend.upsertSession(sessionId, next, { persist: true, alreadyNormalized: true }) === true;
    if (written && this.flushSession(sessionId) === true) return this._toSummary(next);
    this._backend.restoreSessionSnapshot(sessionId, current, indexBefore); // a half-written file goes back too
    return null;
  }

  // Row 257 Wave 3 (section 8.2): a finished helper past the transcript caps keeps only its first task and a compact report
  // (at most 4,000 characters), in one write made durable at once. Refused (null) for a non-helper, an already pruned
  // helper, one with a live turn, or one that changed since the caller read it.
  // `turnId`: the attempt's own turn (its work's); without one, the turn the transcript ends in. `report` is the text kept, or a
  // function of the rows and that turn which returns it (one read of the record): an unanswered attempt keeps no report.
  pruneHelperTranscript(sessionId, { expectedUpdatedAt, turnId = null, report = '' } = {}) {
    const current = this._backend.getSession(sessionId);
    if (!current || current.session_type !== 'helper' || current.helper_pruned_at || current.updated_at !== expectedUpdatedAt
      || this.getActiveTurn(sessionId)) return null;
    const indexBefore = this._backend.getIndexSnapshot();
    const messages = ownMessages(current);
    const task = firstTaskRow(messages);
    const turn = turnId || lastTurnId(messages);
    const text = Array.from(String((typeof report === 'function' ? report(messages, turn) : report) || ''))
      .slice(0, HELPER_REPORT_MAX_CHARS).join('');
    const kept = [...(task ? [task] : []), ...(text.trim() ? [{ role: 'assistant', content: text, ...(turn ? { turn_id: turn } : {}) }] : [])];
    const at = nowIso();
    // A copy of the chat goes too; the helper still says it started with one.
    const meta = current.helper_meta?.fork ? { ...current.helper_meta, fork: { ...current.helper_meta.fork, rows: 0 } } : current.helper_meta;
    const next = normalizeSession(sessionId, { ...current, helper_meta: meta, messages: kept, message_count: kept.length, last_message_preview: '',
      turn_events: [], compaction_snapshot: null, helper_pruned_at: at, updated_at: at }, { reuseTaggedMessages: true });
    const written = this._backend.upsertSession(sessionId, next, { persist: true, alreadyNormalized: true }) === true;
    if (written && this.flushSession(sessionId) === true) return this._toSummary(next);
    this._backend.restoreSessionSnapshot(sessionId, current, indexBefore);
    return null;
  }

  // Row 257 Wave 4: merges a patch into a writing helper's `helper_write_state`, durable at once. An outcome is written
  // once. -> the summary, or null (not a writing helper, already decided, or not durable).
  setHelperWriteState(sessionId, patch = {}) {
    const current = this.peekSessionSummary(sessionId);
    if (!current?.helper_meta?.write || current.helper_write_state?.outcome) return null;
    const next = normalizeHelperWriteState({ ...current.helper_write_state, ...patch });
    const updated = next && this._updateSessionRecord(sessionId, { helper_write_state: next }, { bumpUpdatedAt: false });
    return updated && this.flushSession(sessionId) === true ? updated : null;
  }

  // What a helper wrote in the project, kept on its chat before the helper goes. -> true when kept.
  addHelperPaths(sessionId, { paths = [], pathsCut = false } = {}) {
    const current = this._backend.peekSession(sessionId);
    if (!current) return false;
    const kept = current.helper_paths || {};
    return Boolean(this._updateSessionRecord(sessionId, { helper_paths: { paths: [...new Set([...(kept.paths || []), ...paths])],
      ...(pathsCut || kept.paths_cut ? { paths_cut: true } : {}) } }, { bumpUpdatedAt: false })) && this.flushSession(sessionId) === true;
  }

  _preferencesPatch(preferences = {}, record = {}) {
    return buildSessionPreferencesPatch(preferences, record);
  }

  // Field allowlist lives in ./session-summary-projection.
  _toSummary(session) {
    const summary = sanitizePublicSessionSummary(buildSessionSummary(session));
    return session?.composer_draft ? { ...summary, composer_draft: session.composer_draft } : summary;
  }
}

// List/summary reads, active-turn guards and message-history mutations live in
// electron-session-store-*.js; installing them keeps the class surface unchanged.
installPrototypeMethods(ElectronSessionStore.prototype, listSummaryMethods, activeTurnMethods, messageMethods);

module.exports = {
  ElectronSessionStore,
  STORE_SCHEMA_VERSION,
  clipTitle,
  createSessionId,
  deriveSessionsDirectory,
  getLocalISODate,
  localIsoDateFromTimestamp,
  normalizeBranchOrigin,
  normalizeLinkedSessionIds,
  normalizeActiveTurn,
  normalizeActiveTurnStatus,
  normalizeCompactionSnapshot,
  normalizeMessage,
  normalizeSessionStartDate,
  normalizeSession,
  // Session-type surface re-exported for chat admission.
  normalizeSessionType,
  sessionAllowsChatSend,
  TURN_EVENT_LOG_VERSION,
};
