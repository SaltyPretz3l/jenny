'use strict';

/**
 * services/project-recap-service.js
 *
 * Main-process owner for Row 280 ("Where we left off" — personal project recap).
 * Desktop personal projects only (fail-closed on hosted/team servers and when
 * `project_recap` is disabled via JENNY_ENABLE_PROJECT_RECAP=0).
 *
 * Two operations, both strictly on demand (never scheduled or backgrounded):
 *   1. `getFacts(projectId)`: zero-inference snapshot of waiting items, Git
 *      changes, last Test Runner checks, debugging snags, tasks, recent chats,
 *      Project Notes metadata, and summary availability.
 *   2. `summarize(projectId, { requestId })`: one cancellable, off-transcript
 *      model generation (`project.generate_recap`) through
 *      `requestRuntimeInference`, enforcing Force local and the offline-lockdown
 *      boundary (locked chats never leave the machine).
 *   3. `cancelSummary(requestId)`: aborts an in-flight summary via `cancelSignal`.
 *
 * Nothing is written to disk, appended to a transcript, or logged in clear text.
 */

const { randomUUID } = require('node:crypto');
const { API_VERSION } = require('./backend/sidecar-client');
const { requestRuntimeInference } = require('./backend/backend-runtime-inference');
const {
  forceLocalBlocks,
  isLocalEngine,
  openAiCompatibleUrlFromService,
} = require('./backend/session-lockdown-gate');
const { liveTeamSelection } = require('./backend/team-engine-models');
const { createWorkspaceGitChangeSummary } = require('./workspace-git-change-summary');
const { assembleProjectFacts } = require('./project-recap-facts');

const RECAP_TIMEOUT_MS = 120_000;
const SCRIPTED_ENGINES = new Set(['mock', 'replay']);
const SIDECAR_ERROR_REASONS = new Set(['no_evidence', 'context_too_small', 'generation_failed', 'summary_invalid']);
const MAX_CHAT_EXCERPTS = 6;
const MAX_CHATS_OPENED = 20;
const MAX_MESSAGES_PER_CHAT = 8;
const MAX_MESSAGE_CHARS = 800;
const MAX_INFLIGHT = 8;

function isValidRequestId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,120}$/.test(value.trim());
}

function formatSnagLine(snag) {
  const detail = snag.kind === 'stuck_loop' ? 'stopped (repeated loop)'
    : snag.kind === 'refused' ? 'refused'
      : snag.exitCode !== null ? `exit ${snag.exitCode}`
        : snag.errorCode || 'error';
  const tests = snag.testCounts ? ` (${snag.testCounts.passed} passed, ${snag.testCounts.failed} failed)` : '';
  return `${snag.toolName}: ${detail}${tests} in "${snag.sessionTitle}"`;
}

function buildFactsLines(facts, excludedIds, maySendTask) {
  const lines = [];
  for (const item of facts.waiting || []) {
    if (excludedIds.has(item.sessionId)) continue;
    const label = item.kind === 'approval' ? `${item.count} approval waiting`
      : item.kind === 'plan' ? 'plan proposal waiting'
        : 'question waiting';
    lines.push(`Waiting: ${label} in "${item.sessionTitle}"`);
  }
  if (facts.folder?.folderMissing) {
    lines.push('Project folder is currently missing on disk.');
  } else if (facts.changes?.available) {
    const branch = facts.changes.branch || facts.changes.ref || 'HEAD';
    const counts = facts.changes.additions !== null && facts.changes.deletions !== null
      ? ` (+${facts.changes.additions} -${facts.changes.deletions})` : '';
    const files = facts.changes.files?.length ? `: ${facts.changes.files.join(', ')}` : '';
    lines.push(`Git (${branch}): ${facts.changes.fileCount} uncommitted file(s)${counts}${files}`);
  }
  if (facts.checks?.latestRuns?.length) {
    const run = facts.checks.latestRuns[0];
    const counts = run.passedCount !== null && run.failedCount !== null
      ? ` (${run.passedCount} passed, ${run.failedCount} failed)`
      : run.exitCode !== null ? ` (exit ${run.exitCode})` : '';
    lines.push(`Last test run (${run.configName || run.configId}): ${run.status}${counts}`);
  }
  for (const task of (facts.tasks?.open || []).filter(maySendTask).slice(0, 6)) {
    lines.push(`Open task${task.isDue ? ' (due)' : ''}: ${task.title}`);
  }
  for (const task of (facts.tasks?.recentDone || []).filter(maySendTask).slice(0, 3)) {
    lines.push(`Recently completed task: ${task.title}`);
  }
  return lines;
}

function chatTextOf(full) {
  const text = [];
  for (const row of Array.isArray(full?.messages) ? full.messages : []) {
    if (!row || typeof row !== 'object') continue;
    if (row.role !== 'user' && row.role !== 'assistant') continue;
    if (row.kind && row.kind !== 'chat') continue;
    const content = typeof row.content === 'string' ? row.content.trim() : '';
    if (!content) continue;
    text.push({
      role: row.role,
      content: content.length > MAX_MESSAGE_CHARS ? `${content.slice(0, MAX_MESSAGE_CHARS - 1)}…` : content,
    });
  }
  return text.slice(-MAX_MESSAGES_PER_CHAT);
}

/** The newest chats with text in them. Opens a bounded number: a project can hold many empty ones. */
async function readChatExcerpts(sessions, transcripts, { skipLocked }) {
  const chats = [];
  const worthOpening = sessions.filter((summary) => summary.message_count !== 0 && !(skipLocked && summary.lockdown === true));
  for (const summary of worthOpening.slice(0, MAX_CHATS_OPENED)) {
    if (chats.length >= MAX_CHAT_EXCERPTS) break;
    const messages = chatTextOf(await transcripts.read(summary.id));
    if (!messages.length) continue;
    chats.push({
      id: String(summary.id),
      excerpt: {
        title: String(summary.title || 'Chat').slice(0, 120),
        updated_at: String(summary.updated_at || summary.created_at || ''),
        messages,
      },
    });
  }
  return chats;
}

class ProjectRecapService {
  constructor({
    backendService,
    shellConfigService = null,
    testRunnerWiring = null,
    changeSummary = createWorkspaceGitChangeSummary(),
    requestInference = requestRuntimeInference,
    logger = () => {},
    now = () => new Date(),
  } = {}) {
    this._backend = backendService || null;
    this._shellConfig = shellConfigService;
    this._testRunner = testRunnerWiring;
    this._changeSummary = changeSummary;
    this._requestInference = requestInference;
    this._log = typeof logger === 'function' ? logger : () => {};
    this._now = typeof now === 'function' ? now : () => new Date();
    this._inFlight = new Map();
    this._disposed = false;
  }

  isEnabled() {
    if (this._disposed || !this._backend) return false;
    if (this._backend.hostMode === 'server') return false;
    return this._backend.featureFlags?.project_recap !== false;
  }

  _routeInfo() {
    const svc = this._backend;
    const engineType = String(svc?.currentEngineType || '').trim().toLowerCase();
    const model = String(svc?.currentModel || '').trim();
    const modelLoaded = svc?.currentStatus?.model_loaded === true || Boolean(model);
    const openAiUrl = openAiCompatibleUrlFromService(svc);
    const local = Boolean(engineType) && isLocalEngine(engineType, openAiUrl, model);
    return { engineType, model, modelLoaded, local };
  }

  _summaryAvailability(facts) {
    const svc = this._backend;
    if (facts.isEmpty) return { available: false, reason: 'empty_project' };
    const { engineType, model, modelLoaded, local } = this._routeInfo();
    if (SCRIPTED_ENGINES.has(engineType)) return { available: false, reason: 'scripted_engine' };
    if (!svc?.sidecarClient) return { available: false, reason: 'sidecar_not_ready' };
    const phase = typeof svc.sidecarManager?.getStatus === 'function'
      ? String(svc.sidecarManager.getStatus()?.phase || '').trim().toLowerCase()
      : 'ready';
    if (phase !== 'ready') return { available: false, reason: 'sidecar_not_ready' };
    if (svc.activeStreams && Number(svc.activeStreams.size) > 0) return { available: false, reason: 'chat_busy' };
    if (!modelLoaded) return { available: false, reason: 'no_model_loaded' };
    if (liveTeamSelection(svc)) return { available: false, reason: 'team_model_active' };
    if (forceLocalBlocks(svc, engineType, model)) {
      return { available: false, reason: 'force_local_blocked' };
    }
    if (!local && facts.totalChats > 0 && facts.lockedChatCount === facts.totalChats && !facts.notes?.hasContent
      && !(facts.tasks?.openCount > 0) && !(facts.changes?.available && facts.changes.fileCount > 0)) {
      return { available: false, reason: 'all_chats_locked' };
    }
    return {
      available: true,
      reason: null,
      model,
      engineType,
      isLocal: local,
      excludedLockedChats: local ? 0 : facts.lockedChatCount,
    };
  }

  _resolveGitServiceForRoot(rootPath, folder) {
    const svc = this._backend;
    if (!rootPath || typeof svc?.resolveProjectWorkspaceServices !== 'function') return null;
    try {
      const authority = svc.projectWorkspacePool?.capture?.(folder.projectId || '')?.authority
        || { project_id: folder.projectId || '', root_path: rootPath, root_id: folder.rootId || null };
      return svc.resolveProjectWorkspaceServices(authority)?.workspaceGitService || null;
    } catch (_error) {
      return null;
    }
  }

  async _assemble(projectId, { includeNotesText = false } = {}) {
    const svc = this._backend;
    return assembleProjectFacts({
      projectId,
      projectService: svc.projectService,
      projectWorkspacePool: svc.projectWorkspacePool,
      sessionStore: svc.sessionStore,
      projectNotesService: svc.projectNotesService,
      shellConfigService: this._shellConfig,
      resolveGitServiceForRoot: (rootPath, folder) => this._resolveGitServiceForRoot(rootPath, { ...folder, projectId }),
      changeSummary: this._changeSummary,
      testRunnerWiring: this._testRunner,
      listParkedApprovals: () => svc.listParkedApprovals?.({ exact: false })?.parked || [],
      hasActiveTurn: (sid) => Boolean(svc.sessionStore?.peekActiveTurn?.(sid)),
      now: this._now,
      includeNotesText,
    });
  }

  /**
   * What a cloud model may not be told, read in the same tick as the route: the locked chats, and
   * the tasks that one of them made (JB-663). A task of a chat that is gone counts as locked.
   */
  _lockedOut(routeIsLocal) {
    if (routeIsLocal) return { excludedIds: new Set(), maySendTask: () => true };
    const known = new Map(this._backend.sessionStore.listSessions()
      .map((summary) => [String(summary?.id), summary?.lockdown === true]));
    return {
      excludedIds: new Set([...known].filter(([, locked]) => locked).map(([id]) => id)),
      maySendTask: (task) => !task.sessionId || known.get(task.sessionId) === false,
    };
  }

  async getFacts(projectId) {
    if (!this.isEnabled()) return { ok: false, reason: 'feature_disabled' };
    try {
      const assembled = await this._assemble(projectId);
      if (!assembled.ok) return assembled;
      const summaryAvailability = this._summaryAvailability(assembled.facts);
      return { ok: true, facts: { ...assembled.facts, summaryAvailability } };
    } catch (_error) {
      return { ok: false, reason: 'facts_failed' };
    }
  }

  async summarize(projectId, options = {}) {
    if (this._disposed) return { ok: false, reason: 'cancelled' };
    if (!this.isEnabled()) return { ok: false, reason: 'feature_disabled' };
    const reqId = isValidRequestId(options?.requestId) ? options.requestId.trim() : `recap_${randomUUID()}`;
    if (this._inFlight.size >= MAX_INFLIGHT) return { ok: false, reason: 'too_many_requests' };
    if (this._inFlight.has(reqId)) return { ok: false, reason: 'request_in_flight' };

    const controller = new AbortController();
    this._inFlight.set(reqId, controller);
    try {
      let assembled;
      try {
        assembled = await this._assemble(projectId, { includeNotesText: true });
      } catch (_error) {
        return { ok: false, reason: 'facts_failed' };
      }
      if (controller.signal.aborted || this._disposed) return { ok: false, reason: 'cancelled' };
      if (!assembled.ok) return assembled;

      const sessions = assembled.sessions || [];
      const chats = await readChatExcerpts(sessions, assembled.transcripts, { skipLocked: !this._routeInfo().local });
      if (controller.signal.aborted || this._disposed) return { ok: false, reason: 'cancelled' };

      // From here to the request nothing waits, so the route decided on is the route used.
      const availability = this._summaryAvailability(assembled.facts);
      if (!availability.available) return { ok: false, reason: availability.reason };
      // The model that was named beside the button, not one chosen since (JB-665), and still where the button said it
      // runs: the same name can move from a local address to a cloud one (JB-690).
      if ((typeof options?.expectedModel === 'string' && options.expectedModel !== availability.model)
        || (typeof options?.expectedLocal === 'boolean' && options.expectedLocal !== (availability.isLocal === true))) {
        return { ok: false, reason: 'model_changed' };
      }

      const routeIsLocal = availability.isLocal === true;
      const { excludedIds, maySendTask } = this._lockedOut(routeIsLocal);
      const excerpts = chats.filter((chat) => !excludedIds.has(chat.id)).map((chat) => chat.excerpt);
      const excludedLockedChats = sessions.filter((summary) => excludedIds.has(String(summary.id))).length;
      const factsLines = buildFactsLines(assembled.facts, excludedIds, maySendTask);
      const snagLines = (assembled.facts.snags?.items || [])
        .filter((snag) => !excludedIds.has(snag.sessionId))
        .map(formatSnagLine);
      const notesText = assembled.notesText || '';

      if (excerpts.length === 0 && !notesText && factsLines.length === 0 && snagLines.length === 0) {
        return { ok: false, reason: excludedLockedChats > 0 ? 'all_chats_locked' : 'empty_project' };
      }

      const packet = {
        project_name: assembled.facts.projectName,
        facts_lines: factsLines,
        notes_text: notesText,
        chat_excerpts: excerpts,
        snag_lines: snagLines,
      };

      const result = await this._requestInference(this._backend, 'project.generate_recap', {
        accept_version: API_VERSION,
        packet,
      }, {
        preemptible: true,
        cancelSignal: controller.signal,
        timeoutMs: RECAP_TIMEOUT_MS,
      });
      if (controller.signal.aborted || this._disposed) return { ok: false, reason: 'cancelled' };
      const status = String(result?.status || '').trim();
      const markdown = status === 'ok' ? String(result?.summary || '').trim() : '';
      if (status === 'ok' && markdown) {
        this._log('INFO', 'project_recap.summary_result', {
          projectId: assembled.facts.projectId,
          status: 'ok',
          summary_chars: markdown.length,
          truncated: result?.truncated === true,
          excluded_locked: excludedLockedChats,
        });
        return {
          ok: true,
          requestId: reqId,
          summary: {
            markdown,
            sections: result.sections && typeof result.sections === 'object' ? result.sections : null,
          },
          model: availability.model,
          engineType: availability.engineType,
          isLocal: routeIsLocal,
          generatedAt: this._now().toISOString(),
          scope: {
            chatsRead: excerpts.length,
            chatsTotal: assembled.facts.totalChats,
            tasksCount: assembled.facts.tasks.openCount,
            includedNotes: Boolean(notesText),
            snagsCount: snagLines.length,
            excludedLockedChats,
            truncated: result?.truncated === true,
          },
        };
      }
      const rawReason = String(result?.reason || '').trim();
      const reason = SIDECAR_ERROR_REASONS.has(rawReason) ? rawReason : 'generation_failed';
      this._log('WARN', 'project_recap.summary_result', { projectId: assembled.facts.projectId, status: 'error', reason });
      return { ok: false, reason };
    } catch (error) {
      if (controller.signal.aborted || this._disposed) return { ok: false, reason: 'cancelled' };
      // A chat message took the model: nobody pressed Stop, so the rail says it (JB-672).
      if (error?.reason === 'auxiliary_preempted') return { ok: false, reason: 'preempted' };
      const reason = typeof error?.reason === 'string' && error.reason ? error.reason : 'request_failed';
      this._log('WARN', 'project_recap.summary_result', { projectId: String(projectId || ''), status: 'error', reason });
      return { ok: false, reason };
    } finally {
      this._inFlight.delete(reqId);
    }
  }

  cancelSummary(requestId) {
    if (!this.isEnabled()) return { ok: false, reason: 'feature_disabled' };
    const reqId = isValidRequestId(requestId) ? requestId.trim() : '';
    if (!reqId) return { ok: false, reason: 'invalid_request_id' };
    const controller = this._inFlight.get(reqId);
    if (!controller || controller.signal.aborted) return { ok: true, cancelled: false };
    // It counts until the generation has ended, or Summarize and Stop get past MAX_INFLIGHT (JB-671).
    try { controller.abort(); } catch (_error) { /* best effort */ }
    return { ok: true, cancelled: true };
  }

  dispose() {
    this._disposed = true;
    for (const controller of this._inFlight.values()) {
      try { controller.abort(); } catch (_error) { /* best effort */ }
    }
    this._inFlight.clear();
  }
}

module.exports = { ProjectRecapService };
