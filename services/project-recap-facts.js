'use strict';

/**
 * services/project-recap-facts.js
 *
 * Deterministic, zero-inference project fact assembler for Row 280 ("Where we
 * left off", JEN-001 + JEN-003). Reads only state Jenny already owns on disk
 * and in memory — never spawns model inference, never mutates Workspace state,
 * and never copies raw tool arguments or stdout/stderr into snags.
 */

const { GENERAL_PROJECT_ID, normalizeProjectId } = require('./projects/project-schema');
const { isHelperSession, PLUGIN_SESSION_TYPE, readSessionType } = require('./backend/session-type');

const MAX_RECENT_CHATS = 8;
const MAX_SNAG_CHATS = 6;
const MAX_TOOL_ROWS_PER_CHAT = 80;
const MAX_SNAGS = 10;
const MAX_WAITING = 10;
const MAX_OPEN_TASKS = 8;
const MAX_DONE_TASKS = 3;
const MAX_CHANGED_FILES = 8;
const DEFAULT_GIT_BUDGET_MS = 1500;

const TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const ERROR_CODE_RE = /^[A-Z][A-Z0-9-]{2,40}$/;
const TEST_RUNNER_TOOLS = new Set(['run_command', 'run_temp_script', 'python_execute', 'terminal_run']);
const SAFE_RUNNER_SUMMARY_RE = /\[run-node-tests-safe\] summary: (\d+) passed, (\d+) failed(?:, (\d+) infrastructure failed)?, (\d+) timed out/;
const PYTEST_SUMMARY_RE = /^=+ (?:(\d+) failed, )?(\d+) passed(?:, (\d+) skipped)?[^=\n]* in [\d.]+s/m;
const NODE_TEST_SUMMARY_RE = /# pass (\d+)\s*\n# fail (\d+)(?:\s*\n# cancelled \d+)?(?:\s*\n# skipped (\d+))?/;

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function safeToolName(value) {
  const name = String(value || '').trim();
  return TOOL_NAME_RE.test(name) ? name : 'tool';
}

function parseTestCounts(outputText) {
  const text = typeof outputText === 'string' ? outputText.slice(-20000) : '';
  let match = SAFE_RUNNER_SUMMARY_RE.exec(text);
  if (match) return { passed: Number(match[1]), failed: Number(match[2]), runner: 'safe-runner' };
  match = PYTEST_SUMMARY_RE.exec(text);
  if (match) return { passed: Number(match[2]), failed: Number(match[1] || 0), runner: 'pytest' };
  match = NODE_TEST_SUMMARY_RE.exec(text);
  if (match) return { passed: Number(match[1]), failed: Number(match[2]), runner: 'node-test' };
  return null;
}

function isoStamp(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  return raw && Number.isFinite(Date.parse(raw)) ? raw : null;
}

function clipText(value, max = 140) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function projectSessionsOf(sessionStore, projectId) {
  const all = typeof sessionStore?.listSessions === 'function' ? sessionStore.listSessions() : [];
  const matching = [];
  for (const summary of Array.isArray(all) ? all : []) {
    if (!summary || !summary.id) continue;
    if (isHelperSession(summary) || readSessionType(summary) === PLUGIN_SESSION_TYPE) continue;
    if (summary.archived_at) continue;
    const sidProject = normalizeProjectId(summary.project_id) || GENERAL_PROJECT_ID;
    if (sidProject !== projectId) continue;
    matching.push(summary);
  }
  matching.sort((a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')));
  return matching;
}

function collectWaiting(sessions, parkedApprovals) {
  const byId = new Map(sessions.map((s) => [String(s.id), s]));
  const items = [];
  const approvalsBySession = new Map();
  for (const entry of Array.isArray(parkedApprovals) ? parkedApprovals : []) {
    if (!entry || entry.status === 'approved') continue;
    const sid = String(entry.helper?.parent_session_id || entry.session_id || entry.sessionId || '').trim();
    if (!sid || !byId.has(sid)) continue;
    approvalsBySession.set(sid, (approvalsBySession.get(sid) || 0) + 1);
  }
  for (const [sid, count] of approvalsBySession.entries()) {
    const s = byId.get(sid);
    items.push({
      kind: 'approval',
      count,
      sessionId: sid,
      sessionTitle: clipText(s?.title || 'Chat', 100),
      at: isoStamp(s?.updated_at) || null,
    });
  }
  for (const s of sessions) {
    if (s.pending_plan_proposal) {
      items.push({
        kind: 'plan',
        count: 1,
        sessionId: String(s.id),
        sessionTitle: clipText(s.title || 'Chat', 100),
        at: isoStamp(s.updated_at) || null,
      });
    }
    if (s.pending_question_batch) {
      items.push({
        kind: 'question',
        count: 1,
        sessionId: String(s.id),
        sessionTitle: clipText(s.title || 'Chat', 100),
        at: isoStamp(s.updated_at) || null,
      });
    }
  }
  return items.slice(0, MAX_WAITING);
}

/**
 * Reads each chat once, and lets the window work after every read: a long chat takes a while to
 * parse, and a recap opens several of them (JB-674).
 */
function createTranscriptReader(sessionStore) {
  const kept = new Map();
  return {
    async read(sessionId) {
      const id = String(sessionId);
      if (kept.has(id)) return kept.get(id);
      let full = null;
      try {
        full = typeof sessionStore?.getSession === 'function' ? sessionStore.getSession(id) : null;
      } catch (_error) { /* a chat that cannot be read has nothing to tell */ }
      kept.set(id, full);
      await new Promise((resolve) => { setImmediate(resolve); });
      return full;
    },
  };
}

/**
 * Closed-fact debugging snags (JEN-003): inspects persisted tool_result rows
 * across the project's newest chats without copying arguments or raw outputs.
 */
async function extractProjectSnags(sessions, sessionStore, transcripts) {
  if (typeof sessionStore?.getSession !== 'function') return { items: [], totalCount: 0 };
  const snags = [];
  const targets = sessions.filter((summary) => summary.message_count !== 0).slice(0, MAX_SNAG_CHATS);
  for (const summary of targets) {
    const full = await transcripts.read(summary.id);
    const messages = Array.isArray(full?.messages) ? full.messages : [];
    const toolRows = [];
    for (let i = messages.length - 1; i >= 0 && toolRows.length < MAX_TOOL_ROWS_PER_CHAT; i -= 1) {
      const row = messages[i];
      if (plainObject(row?.tool_result)?.call_id) toolRows.push(row);
    }
    const sessionTitle = clipText(summary.title || 'Chat', 100);
    for (const row of toolRows) {
      const result = row.tool_result;
      const meta = plainObject(result.metadata) || {};
      const refused = meta.status === 'refused' && result.is_error !== true;
      const rawExit = result.exit_code ?? meta.exit_code;
      const exitCode = Number.isInteger(Number(rawExit)) && rawExit !== null && rawExit !== '' && Number(rawExit) !== 0
        ? Number(rawExit) : null;
      const isError = result.is_error === true;
      if (!refused && exitCode === null && !isError) continue;
      const kind = refused ? 'refused' : exitCode !== null ? 'exit' : 'error';
      const rawCode = String(result.error_code || '').trim();
      const errorCode = ERROR_CODE_RE.test(rawCode) ? rawCode : null;
      const toolName = safeToolName(result.tool_name);
      const testCounts = TEST_RUNNER_TOOLS.has(toolName) ? parseTestCounts(result.output_text) : null;
      const at = isoStamp(row.timestamp) || isoStamp(summary.updated_at);
      snags.push({
        kind,
        toolName,
        errorCode,
        exitCode,
        testCounts,
        at,
        sessionId: String(summary.id),
        sessionTitle,
        _ts: at ? Date.parse(at) : 0,
      });
    }
    let turnEvents;
    try {
      turnEvents = typeof sessionStore?.getSessionTurnEvents === 'function'
        ? (sessionStore.getSessionTurnEvents(summary.id) || [])
        : (Array.isArray(full?.turn_events) ? full.turn_events : []);
    } catch (_error) {
      turnEvents = [];
    }
    for (let i = turnEvents.length - 1; i >= Math.max(0, turnEvents.length - MAX_TOOL_ROWS_PER_CHAT); i -= 1) {
      const ev = turnEvents[i];
      if (!ev || ev.kind !== 'assistant_error') continue;
      const observations = Array.isArray(ev.payload?.promoted_observations) ? ev.payload.promoted_observations : [];
      const loopObs = observations.find((obs) => obs?.event_type === 'agent.stopped_due_to_loop');
      if (!loopObs) continue;
      const rawCode = String(loopObs.error_code || ev.payload?.error_code || '').trim();
      const errorCode = ERROR_CODE_RE.test(rawCode) ? rawCode : null;
      const at = isoStamp(ev.timestamp) || isoStamp(summary.updated_at);
      snags.push({
        kind: 'stuck_loop',
        toolName: 'agent',
        errorCode,
        exitCode: null,
        testCounts: null,
        at,
        sessionId: String(summary.id),
        sessionTitle,
        _ts: at ? Date.parse(at) : 0,
      });
    }
  }
  snags.sort((a, b) => b._ts - a._ts);
  return {
    totalCount: snags.length,
    items: snags.slice(0, MAX_SNAGS).map(({ _ts, ...rest }) => rest),
  };
}

function collectProjectTasks(shellConfigService, projectId, nowDate) {
  const state = typeof shellConfigService?.getState === 'function' ? shellConfigService.getState() : null;
  const raw = Array.isArray(state?.followUps) ? state.followUps : [];
  const open = [];
  const done = [];
  const nowMs = nowDate.valueOf();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const sourceKind = String(entry.sourceKind || '').trim();
    const sourceBadge = String(entry.sourceBadge || '').trim().toLowerCase();
    if (sourceKind !== 'agent_task' && sourceBadge !== 'agent task') continue;
    if (entry.archivedAt) continue;
    const pid = normalizeProjectId(entry.projectId) || '';
    if (pid !== projectId) continue;
    const title = clipText(entry.title || entry.label || '', 140);
    if (!title) continue;
    const id = String(entry.id || entry.followUpId || '').trim();
    const sessionId = String(entry.sessionId || '').trim();
    if (entry.status === 'resolved') {
      const doneAt = isoStamp(entry.resolvedAt || entry.updatedAt || entry.createdAt);
      done.push({ id, title, sessionId, doneAt, _ts: doneAt ? Date.parse(doneAt) : 0 });
      continue;
    }
    const deferredUntil = isoStamp(entry.deferredUntil);
    const isDeferred = entry.status === 'deferred';
    const isDue = isDeferred && (!deferredUntil || Date.parse(deferredUntil) <= nowMs);
    const createdAt = isoStamp(entry.updatedAt || entry.createdAt);
    open.push({
      id,
      title,
      sessionId,
      status: isDeferred && !isDue ? 'deferred' : 'active',
      isDue,
      deferredUntil: isDeferred ? deferredUntil : null,
      createdAt,
      _ts: createdAt ? Date.parse(createdAt) : 0,
    });
  }
  open.sort((a, b) => (a.isDue !== b.isDue ? (a.isDue ? -1 : 1)
    : (a.status === 'deferred') !== (b.status === 'deferred') ? (a.status === 'deferred' ? 1 : -1)
      : b._ts - a._ts));
  done.sort((a, b) => b._ts - a._ts);
  return {
    openCount: open.length,
    doneCount: done.length,
    open: open.slice(0, MAX_OPEN_TASKS).map(({ _ts, ...rest }) => rest),
    recentDone: done.slice(0, MAX_DONE_TASKS).map(({ _ts, ...rest }) => rest),
  };
}

function readNotesFacts(projectNotesService, projectId) {
  if (typeof projectNotesService?.get !== 'function') {
    return { hasContent: false, updatedAt: null, updatedBy: null, charCount: 0, text: '' };
  }
  try {
    const res = projectNotesService.get(projectId);
    if (res?.ok !== true || !res.note) {
      return { hasContent: false, updatedAt: null, updatedBy: null, charCount: 0, text: '' };
    }
    const text = typeof res.note.text === 'string' ? res.note.text : '';
    const trimmed = text.trim();
    return {
      hasContent: trimmed.length > 0,
      updatedAt: isoStamp(res.note.updatedAt),
      updatedBy: typeof res.note.updatedBy === 'string' ? res.note.updatedBy : null,
      charCount: trimmed.length,
      text: trimmed,
    };
  } catch (_error) {
    return { hasContent: false, updatedAt: null, updatedBy: null, charCount: 0, text: '' };
  }
}

async function readGitChangesBounded({ changeSummary, gitService, rootPath, workspaceId, budgetMs }) {
  if (!changeSummary || typeof changeSummary.listChanges !== 'function' || !gitService) return null;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller?.abort?.();
      resolve({ state: 'unavailable', reason: 'git_timeout', data: null });
    }, budgetMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  try {
    const answer = await Promise.race([
      Promise.resolve(changeSummary.listChanges({
        gitService,
        root: rootPath,
        workspaceId,
        signal: controller?.signal || null,
      })).catch(() => ({ state: 'unavailable', reason: 'git_failed', data: null })),
      timeoutPromise,
    ]);
    if (!answer || answer.state === 'not_applicable') {
      return { available: false, reason: answer?.reason || 'not_a_git_repository' };
    }
    if ((answer.state === 'available' || answer.state === 'stale') && answer.data) {
      const d = answer.data;
      const files = Array.isArray(d.files) ? d.files.slice(0, MAX_CHANGED_FILES).map((f) => String(f?.path || '')).filter(Boolean) : [];
      return {
        available: true,
        branch: typeof d.branch === 'string' && d.branch ? d.branch : null,
        ref: typeof d.ref === 'string' && d.ref ? d.ref : null,
        head: typeof d.head === 'string' && d.head ? d.head : null,
        fileCount: Number.isSafeInteger(d.file_count) ? d.file_count : files.length,
        additions: Number.isSafeInteger(d.additions) ? d.additions : null,
        deletions: Number.isSafeInteger(d.deletions) ? d.deletions : null,
        files,
      };
    }
    return { available: false, reason: answer.reason || 'unavailable' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function readFolderAuthority(project, projectWorkspacePool) {
  if (!project.root_path) {
    return { hasFolder: false, folderMissing: false, rootPath: null, rootId: null };
  }
  if (typeof projectWorkspacePool?.capture === 'function') {
    const captured = projectWorkspacePool.capture(project.id);
    if (captured?.ok === true && captured.authority?.root_path) {
      return {
        hasFolder: true,
        folderMissing: false,
        rootPath: captured.authority.root_path,
        rootId: captured.authority.root_id || null,
      };
    }
    return { hasFolder: true, folderMissing: true, rootPath: project.root_path, rootId: project.root_id || null };
  }
  return { hasFolder: true, folderMissing: false, rootPath: project.root_path, rootId: project.root_id || null };
}

async function assembleProjectFacts({
  projectId,
  projectService,
  projectWorkspacePool = null,
  sessionStore = null,
  projectNotesService = null,
  shellConfigService = null,
  resolveGitServiceForRoot = null,
  changeSummary = null,
  testRunnerWiring = null,
  listParkedApprovals = null,
  hasActiveTurn = null,
  gitBudgetMs = DEFAULT_GIT_BUDGET_MS,
  now = () => new Date(),
  includeNotesText = false,
} = {}) {
  const id = normalizeProjectId(projectId);
  if (!id) return { ok: false, reason: 'invalid_project_id' };
  const project = typeof projectService?.get === 'function' ? projectService.get(id) : null;
  if (!project) return { ok: false, reason: 'project_not_found' };

  const nowDate = now() instanceof Date ? now() : new Date();
  const folder = readFolderAuthority(project, projectWorkspacePool);
  const sessions = projectSessionsOf(sessionStore, id);
  const parked = typeof listParkedApprovals === 'function' ? listParkedApprovals() : [];
  const waiting = collectWaiting(sessions, parked);
  const transcripts = createTranscriptReader(sessionStore);
  const snags = await extractProjectSnags(sessions, sessionStore, transcripts);
  const tasks = collectProjectTasks(shellConfigService, id, nowDate);
  const notesFull = readNotesFacts(projectNotesService, id);
  const { text: notesText, ...notesPublic } = notesFull;

  let changes = null;
  let checks = null;
  if (folder.hasFolder && !folder.folderMissing && folder.rootPath) {
    const gitService = typeof resolveGitServiceForRoot === 'function'
      ? resolveGitServiceForRoot(folder.rootPath, folder) : null;
    changes = await readGitChangesBounded({
      changeSummary,
      gitService,
      rootPath: folder.rootPath,
      workspaceId: folder.rootId,
      budgetMs: gitBudgetMs,
    });
    if (typeof testRunnerWiring?.readHistoryForRoot === 'function') {
      const history = testRunnerWiring.readHistoryForRoot(folder.rootPath, { maxRuns: 5 });
      if (history && (history.latestRuns.length > 0 || history.configs.length > 0)) {
        checks = {
          configsCount: history.configs.length,
          latestRuns: history.latestRuns,
        };
      }
    }
  }

  const recentChats = sessions.slice(0, MAX_RECENT_CHATS).map((s) => ({
    id: String(s.id),
    title: clipText(s.title || 'New Chat', 120),
    updatedAt: isoStamp(s.updated_at || s.created_at),
    messageCount: Number.isSafeInteger(s.message_count) ? s.message_count : 0,
    lockdown: s.lockdown === true,
    hasActiveTurn: typeof hasActiveTurn === 'function' ? Boolean(hasActiveTurn(s.id)) : false,
  }));

  const lockedChatCount = sessions.filter((s) => s.lockdown === true).length;
  const hasChanges = Boolean(changes?.available && changes.fileCount > 0);
  const hasChecks = Boolean(checks?.latestRuns?.length > 0);
  const isEmpty = sessions.length === 0
    && tasks.openCount === 0
    && tasks.doneCount === 0
    && !notesPublic.hasContent
    && !hasChanges
    && !hasChecks;

  const snapshot = {
    projectId: id,
    projectName: id === GENERAL_PROJECT_ID ? 'General' : String(project.name || id),
    isGeneral: id === GENERAL_PROJECT_ID,
    assembledAt: nowDate.toISOString(),
    folder: { hasFolder: folder.hasFolder, folderMissing: folder.folderMissing },
    waiting,
    changes,
    checks,
    snags,
    tasks,
    recentChats,
    totalChats: sessions.length,
    lockedChatCount,
    notes: notesPublic,
    isEmpty,
  };
  return includeNotesText ? { ok: true, facts: snapshot, notesText, sessions, transcripts } : { ok: true, facts: snapshot };
}

module.exports = {
  assembleProjectFacts,
  MAX_RECENT_CHATS,
  MAX_SNAGS,
};
