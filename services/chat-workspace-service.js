'use strict';

/* services/chat-workspace-service.js - main-process owner of the chat workspace
 * summary, rail view state and working-tree Changes reads (row 59 checkpoint 2).
 *
 * It composes facts the application already owns (session store, project
 * authority, session-scoped Git service, artifact metadata, Test Runner
 * activity) into the closed `chatWorkspace.*` bridge shapes. It owns no state
 * of record: the rail view persists through the coordination-record store
 * (C1), everything else is read. IDs received from the renderer select
 * resources inside the profile; they never grant filesystem access.
 *
 * Invalidations (`onChanged`) come from existing main-process signals only:
 * setView writes, terminal chat-stream events (context usage is persisted at
 * the terminal boundary), a tool result that registered artifacts, Test Runner
 * activity for the session and the Workspace IDE fs/git-meta watcher. They are
 * coalesced per session; nothing here polls.
 */

const {
  fail,
  section,
  succeed,
  validateListChangesRequest,
  validateSessionRequest,
  validateSetViewRequest,
} = require('./chat-workspace-contract');
const changeReads = require('./chat-workspace-change-reads');
const { getLinkedChatDetail } = require('./chat-workspace-linked-detail');
const instructions = require('./chat-workspace-instructions');
const worktrees = require('./chat-workspace-worktrees');
const { ChangesCache, boundedSet } = require('./chat-workspace-changes-cache');
const { createChangeNotifier } = require('./chat-workspace-change-notifier');
const {
  buildBackgroundTasksSection,
  buildChangesSection,
  buildContextSection,
  buildEnvironmentSection,
  buildOutputsSection,
  collectOutputs,
} = require('./chat-workspace-summary-sections');
const { createWorkspaceGitBranchCompare, registryBaseRef } = require('./workspace-git-branch-compare');
const { createWorkspaceGitChangeSummary } = require('./workspace-git-change-summary');
const { isChange } = require('./run-view/restart-after-changes');

const CHANGES_FRESH_MS = 2000;
const CHANGES_BUDGET_MS = 1500;
const PREVIEW_BUDGET_MS = 1500;
const PREVIEW_PENDING = Object.freeze({ status: 'unavailable', reason: 'preview_pending' });
const WORKTREE_CACHE_MS = 5000;
const WATCH_TTL_MS = 10 * 60 * 1000;
const TERMINAL_STREAM_TYPES = new Set(['complete', 'error', 'question_batch', 'plan_proposal']);
const NO_STALE_REASONS = new Set(['feature_disabled', 'no_workspace', 'not_a_git_repository']);
// A child's chat-stream start or terminal event moves its parent's Background tasks.
const LINKED_STREAM_TYPES = new Set(['started', ...TERMINAL_STREAM_TYPES]);
const MAX_LINKED_CHILDREN = 32;
const LINKED_WORKS_PER_CHILD = 50;
const PARENT_CACHE_LIMIT = 512;

class ChatWorkspaceService {
  constructor({
    viewStore,
    getStore,
    getContextPreview = null,
    captureAuthority,
    resolveGitService,
    getProject = () => null,
    getWorktreeEntries = () => [],
    getWorktreeService = () => null,
    getHelperWorktrees = () => null,
    isSessionBusy = null,
    captureProject = null,
    getExecutionEnvironment = () => 'local',
    getWorkspaceTestSource = () => null,
    getBackgroundJobTracker = () => null,
    getRunView = () => null,
    getRuntimeStore = () => null,
    isActivityEnabled = () => false,
    changeSummary = createWorkspaceGitChangeSummary(),
    branchCompare = createWorkspaceGitBranchCompare(),
    emit = () => {},
    log = () => {},
    now = () => new Date(),
    changesBudgetMs = CHANGES_BUDGET_MS,
    previewBudgetMs = PREVIEW_BUDGET_MS,
    changesFreshMs = CHANGES_FRESH_MS,
    notifierOptions = {},
  } = {}) {
    if (!viewStore || typeof viewStore.read !== 'function' || typeof viewStore.write !== 'function') {
      throw new TypeError('ChatWorkspaceService requires a workspace view store.');
    }
    this._viewStore = viewStore;
    this._getStore = getStore;
    this._getContextPreview = getContextPreview;
    this._captureAuthority = captureAuthority;
    this._resolveGitService = resolveGitService;
    this._getProject = getProject;
    this._getWorktreeEntries = getWorktreeEntries;
    this._getWorktreeService = getWorktreeService;
    this._getHelperWorktrees = getHelperWorktrees;
    this._isSessionBusy = isSessionBusy;
    this._captureProject = captureProject;
    this._getExecutionEnvironment = getExecutionEnvironment;
    this._getWorkspaceTestSource = getWorkspaceTestSource;
    this._getBackgroundJobTracker = getBackgroundJobTracker;
    this._getRunView = getRunView;
    this._getRuntimeStore = getRuntimeStore;
    this._isActivityEnabled = isActivityEnabled;
    this._changeSummary = changeSummary;
    this._branchCompare = branchCompare;
    this._log = log;
    this._now = now;
    this._changesBudgetMs = changesBudgetMs;
    this._previewBudgetMs = previewBudgetMs;
    this._previews = new Map(); // sessionId -> last estimated preview
    const cacheOptions = {
      now, freshMs: changesFreshMs, noStaleReasons: NO_STALE_REASONS, notify: (id) => this._notifier.notify(id), isDisposed: () => this._disposed,
    };
    this._changes = new ChangesCache(cacheOptions); // working-tree reads
    this._branchChanges = new ChangesCache(cacheOptions); // whole-branch reads, never mixed with the above
    this._outputs = new Map(); // sessionId -> { key, outputs }
    this._watched = new Map(); // sessionId -> { rootId, seenAt } (sessions a renderer has read)
    this._parents = new Map(); // sessionId -> parent session id | null (spawned_from is immutable)
    this._worktrees = { at: 0, entries: [] };
    this._activity = { unsubscribe: null, signatures: new Map(), source: null };
    this._notifier = createChangeNotifier({
      emit,
      getRevision: (sessionId) => {
        const view = this._viewStore.read(sessionId);
        return view.ok ? view.coordination_revision : 0;
      },
      ...notifierOptions,
    });
    this._disposed = false;
  }

  // ---- bridge methods -----------------------------------------------------

  async getSummary(raw) {
    const checked = validateSessionRequest(raw);
    if (!checked.ok) return fail(checked.reason);
    const sessionId = checked.value.session_id;
    const known = this._readSession(sessionId);
    if (!known.ok) return fail(known.reason);
    const { view, session } = known;
    const sampledAt = this._iso();
    this._ensureActivitySubscription();
    const captured = this._authority(sessionId);
    const authority = captured.ok ? captured.authority : null;
    if (authority) this._touch(sessionId, authority);
    const [changes, preview] = await Promise.all([
      this._changesForSummary(sessionId, authority),
      this._previewForSummary(sessionId),
    ]);
    const hasWorkspace = Boolean(authority?.root_path);
    const changesData = changes?.state === 'available' || changes?.state === 'stale' ? changes.data : null;
    const environment = captured.ok ? this._safeSection('environment', () => buildEnvironmentSection({
      sampledAt, session, authority, project: this._getProject(authority.project_id),
      branch: changesData?.branch ?? null, ref: changesData?.ref ?? null, head: changesData?.head ?? null,
      detached: Boolean(changesData && !changesData.branch && (changesData.head || changesData.ref)),
      gitChecking: changes?.state === 'checking',
      worktreeEntries: this._worktreeEntries(), executionEnvironment: this._getExecutionEnvironment(),
    })) : (captured.reason === 'session_worktree_missing'
      ? this._safeSection('environment', () => worktrees.buildMissingWorktreeEnvironment(this, { sampledAt, session, sessionId }))
      : section('unavailable', { reason: captured.reason }));
    const summary = {
      session_id: sessionId,
      session_incarnation: view.session_incarnation,
      revision: view.coordination_revision,
      environment,
      context: this._safeSection('context', () => buildContextSection({ sampledAt, session, preview })),
      outputs: this._safeSection('outputs', () => buildOutputsSection({
        sampledAt, outputs: this._outputsFor(sessionId, session),
      })),
      changes: captured.ok
        ? this._safeSection('changes', () => buildChangesSection({
          changes, workspaceId: authority.root_id, hasWorkspace,
        }))
        : section('unavailable', { reason: captured.reason }),
      background_tasks: this._safeSection('background_tasks', () => this._backgroundTasks(sessionId, authority, sampledAt)),
    };
    return succeed({
      summary,
      workspace_view: view.workspace_view,
      coordination_revision: view.coordination_revision,
    });
  }

  async setView(raw) {
    const checked = validateSetViewRequest(raw);
    if (!checked.ok) return fail(checked.reason);
    const { session_id: sessionId, expected_revision: expectedRevision, patch } = checked.value;
    let result;
    try {
      result = this._viewStore.write(sessionId, { expected_revision: expectedRevision, patch });
    } catch {
      result = { ok: false, reason: 'io_failed', retryable: true };
    }
    if (!result || result.ok !== true) {
      return fail(result?.reason, { currentRevision: result?.current_revision, retryable: result?.retryable });
    }
    this._notifier.notify(sessionId);
    return succeed({
      workspace_view: result.workspace_view,
      coordination_revision: result.coordination_revision,
    });
  }

  async listChanges(raw) {
    const checked = validateListChangesRequest(raw);
    if (!checked.ok) return fail(checked.reason);
    const sessionId = checked.value.session_id;
    const known = this._readSession(sessionId);
    if (!known.ok) return fail(known.reason);
    const captured = this._authority(sessionId);
    if (!captured.ok) return this._changesEnvelope({ state: 'unavailable', reason: captured.reason });
    if (!captured.authority.root_path) return this._changesEnvelope({ state: 'unavailable', reason: 'no_workspace' });
    this._touch(sessionId, captured.authority);
    try {
      return this._changesEnvelope(await this._changesFor(sessionId, captured.authority, checked.value.scope));
    } catch {
      return this._changesEnvelope({ state: 'unavailable', reason: 'git_failed' });
    }
  }

  // One file's diff, and a range of its unchanged lines (chat-workspace-change-reads.js).
  getChangeDiff(raw) { return changeReads.getChangeDiff(this, raw); }
  getFileRange(raw) { return changeReads.getFileRange(this, raw); }

  // One linked chat's model, first prompt and latest steps for its page in Background tasks (chat-workspace-linked-detail.js).
  getLinkedChatDetail(raw) { return getLinkedChatDetail(this, raw); }

  // The folder's instruction files for the Instructions dialog; agentj.md alone may be written (chat-workspace-instructions.js).
  getInstructionFile(raw) { return instructions.getInstructionFile(this, raw); }
  writeInstructionFile(raw) { return instructions.writeInstructionFile(this, raw); }

  // Desktop-only per-chat Git worktree list, idle-session switcher and delete of a helper's copy (chat-workspace-worktrees.js).
  listWorktrees(raw) { return worktrees.listWorktrees(this, raw); }
  selectWorktree(raw) { return worktrees.selectWorktree(this, raw); }
  deleteHelperWorktree(raw) { return worktrees.deleteHelperWorktree(this, raw); }

  // ---- invalidation sources (existing main-process hooks only) -------------

  // backendService 'chat-stream' events. Hot path: one set lookup per event.
  handleChatStreamEvent(event) {
    const sessionId = event && typeof event.sessionId === 'string' ? event.sessionId : '';
    if (!sessionId) return;
    const type = event.type;
    if (LINKED_STREAM_TYPES.has(type)) {
      const parentId = this._parentOf(sessionId);
      if (parentId) this._notifier.notify(parentId);
    }
    if (TERMINAL_STREAM_TYPES.has(type)) {
      this._expireChanges(sessionId);
      this._notifier.notify(sessionId);
    } else if (type === 'tool_result') { // a write, edit, patch or command with changed paths moves Changes mid-turn
      const artifacts = Array.isArray(event.generatedArtifacts) && event.generatedArtifacts.length > 0;
      const changed = isChange({ toolName: event.toolName, success: event.isError !== true, metadata: event.metadata });
      if (artifacts) this._outputs.delete(sessionId);
      if (changed) this._expireChanges(sessionId);
      if (artifacts || changed) this._notifier.notify(sessionId);
    }
  }

  // A coordination record other than the rail view changed (inline proposals,
  // row 59 checkpoint 3): the revision moved, so the rail refetches.
  notifyCoordinationChanged(sessionId) {
    this._notifier.notify(sessionId);
  }

  // Row 237: switching a chat's bound worktree invalidates cached git diffs & worktree list.
  notifyWorktreeChanged(sessionId) {
    this._expireChanges(sessionId);
    this._worktrees = { at: 0, entries: [] };
    this._notifier.notify(sessionId);
  }

  // Workspace IDE fs / git-meta watcher payload `{ context: { rootId } }`.
  handleWorkspaceChange(payload) {
    try {
      this._handleWorkspaceChange(payload);
    } catch {
      // Observational only: a watcher callback must never throw into the watcher.
    }
  }

  _handleWorkspaceChange(payload) {
    const rootId = typeof payload?.context?.rootId === 'string' ? payload.context.rootId : null;
    const cutoff = this._now().getTime() - WATCH_TTL_MS;
    for (const [sessionId, entry] of this._watched) {
      if (entry.seenAt < cutoff) {
        this._watched.delete(sessionId);
      } else if (!rootId || entry.rootId === rootId) {
        this._expireChanges(sessionId);
        this._notifier.notify(sessionId);
      }
    }
  }

  dispose() {
    this._disposed = true;
    this._notifier.dispose();
    try { this._activity.unsubscribe?.(); } catch { /* observational */ }
    this._activity = { unsubscribe: null, signatures: new Map(), source: null };
    this._changes.clear();
    this._branchChanges.clear();
    this._outputs.clear();
    this._watched.clear();
    this._parents.clear();
  }

  // ---- internals ----------------------------------------------------------

  _iso() {
    return this._now().toISOString();
  }

  _readSession(sessionId) {
    const view = this._viewStore.read(sessionId);
    if (!view || view.ok !== true) return { ok: false, reason: view?.reason === 'not_found' ? 'not_found' : 'unavailable' };
    let session;
    try {
      session = this._getStore()?.getSessionSummary?.(sessionId) || null;
    } catch {
      session = null;
    }
    return session ? { ok: true, view, session } : { ok: false, reason: 'not_found' };
  }

  _authority(sessionId) {
    try {
      const authority = this._captureAuthority(sessionId);
      return authority && typeof authority === 'object'
        ? { ok: true, authority } : { ok: false, reason: 'project_unavailable' };
    } catch (error) {
      const reason = error?.reason === 'session_not_found'
        ? 'not_found'
        : (error?.reason === 'session_worktree_missing' ? 'session_worktree_missing' : 'project_unavailable');
      return { ok: false, reason };
    }
  }

  _safeSection(name, build) {
    try {
      return build();
    } catch {
      this._log('WARN', 'chat_workspace.section_failed', { section: name });
      return section('unavailable', { reason: 'section_failed' });
    }
  }

  _touch(sessionId, authority) {
    boundedSet(this._watched, sessionId, {
      rootId: typeof authority.root_id === 'string' ? authority.root_id : null,
      seenAt: this._now().getTime(),
    });
  }

  _worktreeEntries() {
    const nowMs = this._now().getTime();
    if (nowMs - this._worktrees.at > WORKTREE_CACHE_MS) {
      let entries;
      try { entries = this._getWorktreeEntries() || []; } catch { entries = []; }
      this._worktrees = { at: nowMs, entries };
    }
    return this._worktrees.entries;
  }

  _outputsFor(sessionId, session) {
    const key = `${session.updated_at || ''}|${session.message_count ?? ''}`;
    const cached = this._outputs.get(sessionId);
    if (cached && cached.key === key) return cached.outputs;
    let messages;
    try {
      messages = this._getStore().peekSessionMessages(sessionId);
    } catch {
      return null;
    }
    const outputs = collectOutputs(messages);
    boundedSet(this._outputs, sessionId, { key, outputs });
    return outputs;
  }

  _backgroundTasks(sessionId, authority, sampledAt) {
    // A switched-off activity monitor is not a broken source: it lists no runs and still counts as read.
    let rows = [];
    const failedSources = [];
    if (this._isActivityEnabled()) {
      rows = null;
      try {
        const all = this._getWorkspaceTestSource()?.getActivityRuns?.();
        if (Array.isArray(all)) {
          rows = all.filter((row) => row?.scope?.session_id === sessionId
            && (!authority || row.scope.project_id === authority.project_id));
        }
      } catch {
        rows = null;
        failedSources.push('workspace_test');
      }
    }
    return buildBackgroundTasksSection({
      sampledAt,
      sessionId,
      rows: rows || [],
      workspaceTestSupported: rows !== null,
      linkedRows: this._linkedWorkRows(sessionId, failedSources),
      jobRows: this._getBackgroundJobTracker()?.getSessionJobs?.(sessionId) ?? null,
      liveRows: this._liveRunRows(sessionId, authority, failedSources),
      failedSources,
    });
  }

  // The Live tab's run for this chat in this chat's project. No holder (a
  // composition without the Live tab) lists none; a failed read is a failed source.
  _liveRunRows(sessionId, authority, failedSources) {
    try {
      const all = this._getRunView()?.runsForChat?.(sessionId);
      return Array.isArray(all) && authority ? all.filter((row) => row?.projectId === authority.project_id) : [];
    } catch {
      failedSources.push('live_run');
      return [];
    }
  }

  // The session that spawned `sessionId`, from its summary's spawned_from (read
  // defensively: a summary without it, or a store without summaries, is a root).
  // A summary that cannot be read yet is not cached.
  _parentOf(sessionId) {
    if (this._parents.has(sessionId)) return this._parents.get(sessionId);
    let summary;
    try {
      summary = this._getStore()?.getSessionSummary?.(sessionId) || null;
    } catch {
      return null;
    }
    if (!summary) return null;
    const parent = summary.spawned_from?.parent_session_id;
    const parentId = typeof parent === 'string' && parent && parent !== sessionId ? parent : null;
    boundedSet(this._parents, sessionId, parentId, PARENT_CACHE_LIMIT);
    return parentId;
  }

  // Runtime work summaries of this session's direct linked children, or null
  // when the source cannot be read (no runtime store, no session listing, a
  // failed read): unsupported is not zero.
  _linkedWorkRows(sessionId, failedSources = []) {
    let store;
    let runtimeStore;
    try {
      store = this._getStore();
      runtimeStore = this._getRuntimeStore();
    } catch {
      failedSources.push('linked_chat_turn');
      return null;
    }
    if (typeof store?.listSessions !== 'function' || typeof runtimeStore?.listSummaries !== 'function') return null;
    try {
      const children = (store.listSessions() || [])
        .filter((child) => typeof child?.id === 'string' && child.id !== sessionId
          && child.spawned_from?.parent_session_id === sessionId)
        .slice(0, MAX_LINKED_CHILDREN);
      const rows = [];
      for (const child of children) {
        const page = runtimeStore.listSummaries({ sessionId: child.id, limit: LINKED_WORKS_PER_CHILD });
        for (const work of Array.isArray(page?.items) ? page.items : []) {
          if (work?.session_id !== child.id || typeof work.work_id !== 'string') continue;
          rows.push({
            work_id: work.work_id,
            status: work.status,
            created_at: work.created_at,
            updated_at: work.updated_at,
            child_session_id: child.id,
            title: child.title,
          });
        }
      }
      return rows;
    } catch {
      this._log('WARN', 'chat_workspace.linked_tasks_failed', {});
      failedSources.push('linked_chat_turn');
      return null;
    }
  }

  _changesEnvelope(result) {
    return succeed({
      state: result.state,
      reason: result.reason || null,
      sampled_at: result.sampled_at || null,
      data: result.state === 'available' || result.state === 'stale' ? result.data : null,
    });
  }

  // Shared, single-flight, briefly cached Changes read for one session and scope.
  _changesFor(sessionId, authority, scope = 'working_tree') {
    const branch = scope === 'branch';
    const key = `${authority.root_id}|${authority.root_revision}`;
    return (branch ? this._branchChanges : this._changes).read(sessionId, key, () => {
      const gitService = this._resolveGitService(authority, sessionId);
      const request = { gitService, root: authority.root_path, workspaceId: authority.root_id || null };
      return branch
        ? this._branchCompare.listBranchChanges({
          ...request, registryBase: registryBaseRef(this._worktreeEntries(), authority.root_path),
        })
        : this._changeSummary.listChanges(request);
    });
  }

  // Summary budget: a slow Git read reports `checking` and invalidates the
  // session when it lands, so the rail refetches a warm cache instead of the
  // whole summary waiting on a repository scan.
  // The estimate never holds the other sections: past the budget the last
  // estimate shows stale (or Checking) and a changed late result re-notifies.
  async _previewForSummary(sessionId) {
    if (!this._getContextPreview) return null;
    const last = this._previews.get(sessionId);
    let changed = false;
    const pending = Promise.resolve().then(() => this._getContextPreview(sessionId))
      .catch(() => ({ status: 'unavailable' }))
      .then((value) => {
        if (value?.status !== 'estimated') return value;
        const previous = this._previews.get(sessionId);
        changed = !previous || previous.used_tokens !== value.used_tokens || previous.compact_at_tokens !== value.compact_at_tokens
          || previous.auto_compact_ratio !== value.auto_compact_ratio
          || JSON.stringify([previous.breakdown, previous.breakdown_detail]) !== JSON.stringify([value.breakdown, value.breakdown_detail]);
        boundedSet(this._previews, sessionId, value);
        return value;
      });
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), this._previewBudgetMs);
    });
    const result = await Promise.race([pending, timeout]);
    clearTimeout(timer);
    if (result) return result;
    pending.then(() => { if (changed && !this._disposed) this._notifier.notify(sessionId); }, () => {});
    return last ? { ...last, stale: true } : PREVIEW_PENDING;
  }

  async _changesForSummary(sessionId, authority) {
    if (!authority?.root_path) return null;
    let pending;
    try {
      pending = this._changesFor(sessionId, authority);
    } catch {
      return { state: 'unavailable', reason: 'git_failed', sampled_at: this._iso(), data: null };
    }
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), this._changesBudgetMs); // cleared as soon as the race settles
    });
    const result = await Promise.race([pending.catch(() => ({
      state: 'unavailable', reason: 'git_failed', sampled_at: this._iso(), data: null,
    })), timeout]);
    clearTimeout(timer);
    if (result) return result;
    pending.then(() => { if (!this._disposed) this._notifier.notify(sessionId); }, () => {});
    return { state: 'checking', reason: 'sampling', sampled_at: null, data: null };
  }

  _expireChanges(sessionId) {
    this._changes.expire(sessionId);
    this._branchChanges.expire(sessionId);
  }

  // Test Runner activity is the one source with per-session rows. A change of
  // any session's row signature invalidates that session only.
  _ensureActivitySubscription() {
    if (this._disposed || !this._isActivityEnabled()) return;
    let source = null;
    try { source = this._getWorkspaceTestSource(); } catch { source = null; }
    if (!source || typeof source.subscribeActivity !== 'function' || this._activity.source === source) return;
    try { this._activity.unsubscribe?.(); } catch { /* observational */ }
    this._activity = { unsubscribe: null, signatures: new Map(), source };
    try {
      this._activity.unsubscribe = source.subscribeActivity(() => this._onActivity(source));
    } catch {
      this._activity.source = null;
    }
  }

  _onActivity(source) {
    if (this._disposed) return;
    let rows;
    try { rows = source.getActivityRuns(); } catch { return; }
    const next = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
      const sessionId = row?.scope?.session_id;
      if (typeof sessionId !== 'string' || !sessionId) continue;
      next.set(sessionId, `${next.get(sessionId) || ''}${row.runId}:${row.state}:${row.updatedAt};`);
    }
    const previous = this._activity.signatures;
    this._activity.signatures = next;
    for (const sessionId of new Set([...previous.keys(), ...next.keys()])) {
      if (previous.get(sessionId) !== next.get(sessionId)) this._notifier.notify(sessionId);
    }
  }
}

module.exports = { ChatWorkspaceService };
