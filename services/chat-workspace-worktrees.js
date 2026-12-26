'use strict';

/* services/chat-workspace-worktrees.js - desktop-only per-chat Git worktree
 * listing, idle-session switching, and missing-worktree environment recovery
 * for ChatWorkspaceService (Row 237, Slice 3).
 *
 * Security invariants:
 * - Accepts closed selector IDs only ('main', 'primary', 'wt_*', 'git_*');
 *   the renderer never supplies a filesystem path.
 * - Fails closed in hosted and command-sandbox modes, while a chat is busy
 *   (checked before and after the async git probe), and when linked-worktree
 *   mutual-backlink verification fails.
 * - Never touches global IDE toolsWorkspaceRoot.
 */

const path = require('node:path');
const {
  fail,
  succeed,
  validateDeleteHelperWorktreeRequest,
  validateSelectWorktreeRequest,
  validateSessionRequest,
} = require('./chat-workspace-contract');
const { buildEnvironmentSection, clipLabel } = require('./chat-workspace-summary-sections');
const { sessionIsBusy } = require('./projects/project-application-service');
const { deterministicGitWorktreeId, verifyLinkedWorktreeSync } = require('./worktree-git-link');
const { comparableRealPath, normalizeComparablePath } = require('./worktree-path-policy');

function executionUnsupportedReason(service) {
  let raw;
  try {
    raw = service._getExecutionEnvironment?.();
  } catch {
    return 'unavailable';
  }
  const env = String(raw || '').toLowerCase();
  if (env === 'local') return '';
  if (env === 'hosted') return 'hosted_unsupported';
  if (env === 'sandbox') return 'sandbox_unsupported';
  return 'unavailable';
}

function resolvePrimaryProjectRoot(service, session) {
  const projectId = typeof session?.project_id === 'string' && session.project_id ? session.project_id : null;
  if (projectId && typeof service._captureProject === 'function') {
    try {
      const captured = service._captureProject(projectId);
      if (captured && typeof captured.root_path === 'string' && captured.root_path) {
        return captured.root_path;
      }
      return null;
    } catch {
      return null;
    }
  }
  const project = projectId ? service._getProject?.(projectId) : null;
  return project && typeof project.root_path === 'string' && project.root_path ? project.root_path : null;
}

function isChatBusy(service, sessionId, session) {
  if (typeof service._isSessionBusy !== 'function') return true;
  let busy;
  try {
    busy = service._isSessionBusy(sessionId) !== false;
  } catch {
    busy = true;
  }
  if (busy || sessionIsBusy(session)) return true;
  const full = service._getStore?.()?.getSession?.(sessionId) || null;
  return Boolean(full && sessionIsBusy(full));
}

function previousSelectIdFor(service, primaryRoot, prevStoredPath) {
  if (!prevStoredPath) return 'main';
  const verified = verifyLinkedWorktreeSync(primaryRoot, prevStoredPath);
  if (!verified.ok) return null;
  if (verified.isPrimary) return 'main';
  const comparable = normalizeComparablePath(verified.worktreeRoot);
  const entries = service._worktreeEntries?.() || [];
  const reg = entries.find((entry) => entry && typeof entry.worktree_path === 'string'
    && comparableRealPath(entry.worktree_path) === comparable);
  return reg?.id || deterministicGitWorktreeId(verified.worktreeRoot);
}

function sanitizeWorktreeRow(row, worktreeMissing) {
  const kind = row.kind === 'main' ? 'main' : 'linked';
  const source = kind === 'main' ? 'primary' : (row.registry_id ? 'jenny' : 'external');
  return {
    select_id: String(row.select_id || ''),
    branch: typeof row.branch === 'string' && row.branch ? clipLabel(row.branch) : null,
    head: typeof row.head === 'string' && row.head ? row.head.slice(0, 40) : null,
    detached: row.detached === true,
    kind,
    folder_name: clipLabel(row.folder_name || (row.path ? path.basename(row.path) : '')) || null,
    source,
    current: !worktreeMissing && row.current === true,
    selectable: row.selectable === true,
    status: typeof row.status === 'string' && row.status ? row.status : 'available',
    display_path: typeof row.path === 'string' && row.path ? row.path : null,
  };
}

function sortWorktrees(rows) {
  return rows.slice().sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'main' ? -1 : 1;
    if (a.selectable !== b.selectable) return a.selectable ? -1 : 1;
    if (a.current !== b.current) return a.current ? -1 : 1;
    const labelA = String(a.branch || a.folder_name || a.select_id || '');
    const labelB = String(b.branch || b.folder_name || b.select_id || '');
    return labelA.localeCompare(labelB, undefined, { sensitivity: 'base' });
  });
}

function buildMissingWorktreeEnvironment(service, { sampledAt, session, sessionId }) {
  const projectId = typeof session?.project_id === 'string' && session.project_id ? session.project_id : null;
  const project = projectId ? service._getProject?.(projectId) || null : null;
  let storedPath;
  try {
    storedPath = service._getStore?.()?.getSessionWorktreePath?.(sessionId) || null;
  } catch {
    storedPath = null;
  }
  const folderName = typeof storedPath === 'string' && storedPath.trim()
    ? path.basename(storedPath.trim()) || null
    : null;
  return buildEnvironmentSection({
    sampledAt,
    session,
    authority: null,
    project,
    branch: null,
    worktreeEntries: [],
    executionEnvironment: service._getExecutionEnvironment?.(),
    worktreeStatus: 'missing',
    worktreeFolderName: folderName,
  });
}

async function listWorktrees(service, raw) {
  const checked = validateSessionRequest(raw);
  if (!checked.ok) return fail(checked.reason);
  const sessionId = checked.value.session_id;
  const known = service._readSession(sessionId);
  if (!known.ok) return fail(known.reason);
  const envReason = executionUnsupportedReason(service);
  if (envReason) return fail(envReason);
  const worktreeService = service._getWorktreeService?.() || null;
  if (!worktreeService || typeof worktreeService.listWorktrees !== 'function') return fail('unavailable');
  const primaryRoot = resolvePrimaryProjectRoot(service, known.session);
  if (!primaryRoot) return fail('no_workspace');

  const captured = service._authority(sessionId);
  const worktreeMissing = !captured.ok && captured.reason === 'session_worktree_missing';
  const activeRoot = captured.ok && captured.authority?.root_path ? captured.authority.root_path : '';

  let listed;
  try {
    listed = await worktreeService.listWorktrees({ workspaceRoot: primaryRoot, currentRoot: activeRoot });
  } catch {
    return fail('git_list_failed');
  }
  if (!listed || listed.success !== true) {
    return fail(listed?.reason || 'git_list_failed');
  }
  const found = (Array.isArray(listed.worktrees) ? listed.worktrees : [])
    .filter((row) => row && typeof row.select_id === 'string' && row.select_id);
  // Copies helpers left behind say what is in them and can be deleted from the menu (owner, 2026-12-25).
  const copies = await service._getHelperWorktrees?.()?.leftCopies(primaryRoot, found.map((row) => row.registry_id).filter(Boolean))
    .catch(() => null);
  const rows = found.map((row) => ({ ...sanitizeWorktreeRow(row, worktreeMissing),
    ...(copies?.has(row.registry_id) ? { helper_copy: copies.get(row.registry_id) } : {}) }));
  return succeed({
    worktrees: sortWorktrees(rows),
    worktree_missing: worktreeMissing,
  });
}

async function deleteHelperWorktree(service, raw) {
  const checked = validateDeleteHelperWorktreeRequest(raw);
  if (!checked.ok) return fail(checked.reason);
  const { session_id: sessionId, worktree_id: worktreeId, digest } = checked.value;
  const known = service._readSession(sessionId);
  if (!known.ok) return fail(known.reason);
  const envReason = executionUnsupportedReason(service);
  if (envReason) return fail(envReason);
  const copies = service._getHelperWorktrees?.() || null;
  const primaryRoot = resolvePrimaryProjectRoot(service, known.session);
  if (!copies || !primaryRoot) return fail(copies ? 'no_workspace' : 'unavailable');
  const result = await copies.deleteLeftCopy(primaryRoot, { worktreeId, digest });
  return result.ok ? succeed({}) : fail(result.reason);
}

async function selectWorktree(service, raw) {
  const checked = validateSelectWorktreeRequest(raw);
  if (!checked.ok) return fail(checked.reason);
  const { session_id: sessionId, worktree_id: worktreeId } = checked.value;
  const known = service._readSession(sessionId);
  if (!known.ok) return fail(known.reason);
  const envReason = executionUnsupportedReason(service);
  if (envReason) return fail(envReason);
  if (isChatBusy(service, sessionId, known.session)) return fail('session_busy');

  const worktreeService = service._getWorktreeService?.() || null;
  const store = service._getStore?.() || null;
  if (!worktreeService || typeof worktreeService.resolveSelectableWorktree !== 'function'
    || !store || typeof store.setSessionWorktreePath !== 'function') {
    return fail('unavailable');
  }
  const primaryRoot = resolvePrimaryProjectRoot(service, known.session);
  if (!primaryRoot) return fail('no_workspace');
  const initialProjectId = known.session.project_id || null;
  const initialPrimaryComparable = comparableRealPath(primaryRoot);

  let resolved;
  try {
    resolved = await worktreeService.resolveSelectableWorktree({
      workspaceRoot: primaryRoot,
      projectRoot: primaryRoot,
      worktreeId,
    });
  } catch {
    return fail('unavailable');
  }
  if (!resolved || resolved.success !== true) {
    return fail(resolved?.reason || 'worktree_not_found');
  }
  // Re-validate execution mode, project/root identity, busy state, and current binding
  // after the async git probe so concurrent project moves, root rebinds, turns, or
  // overlapping switches cannot commit a stale binding.
  const latestEnvReason = executionUnsupportedReason(service);
  if (latestEnvReason) return fail(latestEnvReason);
  const latestKnown = service._readSession(sessionId);
  if (!latestKnown.ok) return fail(latestKnown.reason);
  if (isChatBusy(service, sessionId, latestKnown.session)) return fail('session_busy');
  if ((latestKnown.session.project_id || null) !== initialProjectId) return fail('root_changed');
  const latestPrimaryRoot = resolvePrimaryProjectRoot(service, latestKnown.session);
  if (!latestPrimaryRoot) return fail('no_workspace');
  if (comparableRealPath(latestPrimaryRoot) !== initialPrimaryComparable) return fail('root_changed');

  const latestStoredPath = store.getSessionWorktreePath?.(sessionId) || null;
  const previousSelectId = previousSelectIdFor(service, latestPrimaryRoot, latestStoredPath);
  const nextStoredPath = resolved.is_primary ? null : resolved.worktree_path;
  const sameBinding = (!latestStoredPath && !nextStoredPath)
    || (Boolean(latestStoredPath) && Boolean(nextStoredPath)
      && comparableRealPath(latestStoredPath) === comparableRealPath(nextStoredPath));
  const activeSelectId = resolved.is_primary
    ? 'main'
    : String(resolved.worktree?.select_id || resolved.worktree?.id || worktreeId);
  const payload = {
    unchanged: sameBinding,
    active_select_id: activeSelectId,
    previous_select_id: sameBinding ? activeSelectId : previousSelectId,
    branch: typeof resolved.worktree?.branch === 'string' && resolved.worktree.branch
      ? clipLabel(resolved.worktree.branch) : null,
    head: typeof resolved.worktree?.head === 'string' && resolved.worktree.head
      ? resolved.worktree.head.slice(0, 40) : null,
    detached: resolved.worktree?.detached === true,
    kind: resolved.is_primary ? 'main' : 'linked',
    folder_name: clipLabel(resolved.worktree?.folder_name || path.basename(resolved.worktree_path || primaryRoot)) || null,
  };
  if (sameBinding) return succeed(payload);

  try {
    const updated = store.setSessionWorktreePath(sessionId, nextStoredPath, { durable: true });
    if (!updated) return fail('io_failed', { retryable: true });
  } catch {
    return fail('io_failed', { retryable: true });
  }
  service.notifyWorktreeChanged(sessionId);
  return succeed(payload);
}

module.exports = {
  buildMissingWorktreeEnvironment,
  deleteHelperWorktree,
  listWorktrees,
  selectWorktree,
};
