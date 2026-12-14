/* services/workspace-git-root-guard.js - repo-state probes (isRepo/HEAD)
 * plus the WIDE-008 stopgap (Packet 0, Q1 fail-closed default): confirms the
 * selected Workspace-IDE root IS the git repository toplevel before any
 * destructive verb is allowed to run repo-wide. Split out of
 * workspace-git-service.js to stay under the project's file-size cap;
 * detectRepoScope serves both the read-path `_withRepo` envelope and the
 * write-path `_runWrite`/checkpoint-transaction guards.
 *
 * The defect this closes: the old isRepo probe only confirmed the root is
 * INSIDE a work tree (`git rev-parse --is-inside-work-tree`). If a caller
 * selects a repository SUBDIRECTORY as the workspace root, every destructive
 * verb (commit/stash/reset in particular) still runs without a pathspec and
 * so mutates the WHOLE repository, not just the selected subtree. This
 * module adds the missing check: the selected root must equal
 * `git rev-parse --show-toplevel` for that root.
 *
 * A LINKED WORKTREE root is its own toplevel — `git rev-parse
 * --show-toplevel` run inside a linked worktree reports the worktree's own
 * root, not the main repository's — so selecting a worktree remains
 * allowed. This protects Jenny's own Worktree feature.
 */

'use strict';

const fsPromises = require('fs/promises');
const nodePath = require('path');
const { WORKSPACE_GIT_ERROR_CODES } = require('./backend/error-codes');
const { t } = require('./i18n-main');

// WIDE-008 stopgap (Q1 fail-closed default): the soft-failure shape for a
// selected workspace root that is inside a work tree but is not that work
// tree's toplevel (e.g. a repo subdirectory was selected as the workspace
// root). Both reads (status/diff/log via _withRepo) AND destructive verbs now
// require the selected root to equal the repository toplevel — a subdirectory
// root would otherwise report repo-wide status and let a pathspec-less verb
// mutate the whole repository. Matches WorkspaceGitService's other soft-result
// factories (_notARepo / _execFailure): never thrown, always ok:false.
function notRepoToplevelResult(op) {
  return {
    ok: false,
    available: true,
    isRepo: true,
    op,
    error_code: WORKSPACE_GIT_ERROR_CODES.GIT_NOT_TOPLEVEL,
    reason: 'not_repo_toplevel',
      message: t('main.workspaceGit.rootMustBeToplevel', 'The selected workspace root must be the git repository toplevel; both Git status reads and destructive operations are refused otherwise.'),
  };
}

// Typed HEAD probe (failure-oracle hardening; the ONLY HEAD probe — the
// legacy boolean `hasHead` collapsed EVERY non-success into "no HEAD", so an
// aborted/timed-out/failed `rev-parse` was indistinguishable from a genuinely
// unborn branch and a caller silently took the no-HEAD code path, e.g. `reset`
// instead of `restore --staged`, on a broken probe; it was removed once every
// caller migrated here). Only a CONFIRMED unborn HEAD (git ran and rejected
// HEAD as a revision) maps to { hasHead: false }; abort/timeout/spawn failure
// surfaces as { failure } so the caller propagates a structured error instead.
// `--verify` is used WITHOUT `--quiet` so the unborn-branch fatal reaches
// stderr under the pinned C locale, giving a deterministic signal to
// distinguish it from a spawn error (which leaves stderr empty).
async function probeHeadState(exec, root, signal) {
  const r = await exec(root, ['rev-parse', '--verify', 'HEAD'], { signal });
  if (r.success) {
    return { hasHead: String(r.stdout || '').trim().length > 0 };
  }
  if (r.reason === 'aborted') {
    return { failure: r };
  }
  const detail = String(r.stderr || r.message || '');
  if (/unknown revision|ambiguous argument|needed a single revision|bad revision|bad default revision/i.test(detail)) {
    return { hasHead: false };
  }
  return { failure: r };
}

// Trailing-separator + case normalization for comparing two resolved paths.
// win32 paths are case-insensitive at the filesystem layer, so a
// drive-letter or segment case mismatch between the configured root and
// git's own toplevel output must not produce a false "not toplevel" refusal.
function normalizePathForComparison(value) {
  let normalized = String(value == null ? '' : value).replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32') {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

function pathsEqual(a, b) {
  return normalizePathForComparison(a) === normalizePathForComparison(b);
}

// realpath resolves symlinks/junctions and (on win32) canonicalizes 8.3
// short names to their long form, so a root reached via a different alias
// than git's own toplevel output still compares equal. Falls back to the
// literal path if realpath fails (e.g. the path vanished mid-check, or is
// a synthetic value in a unit test) so detection degrades to a plain string
// compare instead of throwing.
async function realpathSafe(fsImpl, targetPath) {
  try {
    return await fsImpl.realpath(targetPath);
  } catch {
    return targetPath;
  }
}

// Realpaths both sides, then compares. Exported so tests can exercise the
// comparison logic against injected fs stubs without spawning git.
async function resolveAndCompare(fsImpl, root, toplevel) {
  const [rootReal, toplevelReal] = await Promise.all([
    realpathSafe(fsImpl, root),
    realpathSafe(fsImpl, toplevel),
  ]);
  return pathsEqual(rootReal, toplevelReal);
}

// Row 82 G1: one spawn answers both questions. Inside a work tree git prints
// "true" then the toplevel. Inside `.git` or a bare repository it prints "false"
// and then fails on --show-toplevel ("must be run in a work tree"): that stays the
// clean { isRepo: false } miss the split probe reported. "Not a git repository"
// is a clean miss; anything else (abort, timeout, git missing) is { failure }.
async function detectRepoScope(exec, root, { signal = null, fs: fsImpl = fsPromises, isCurrent = null } = {}) {
  const r = await exec(root, ['rev-parse', '--is-inside-work-tree', '--show-toplevel'], { signal });
  const [inside = '', toplevelLine = ''] = String(r.stdout || '').split(/\r?\n/);
  if (inside.trim() === 'false') return { isRepo: false };
  if (!r.success) {
    return /not a git repository/i.test(r.message || r.stderr || '') ? { isRepo: false } : { failure: r };
  }
  if (inside.trim() !== 'true') return { isRepo: false };
  if (typeof isCurrent === 'function' && !isCurrent()) return { stale: true };
  const toplevel = toplevelLine.trim();
  const isToplevel = await resolveAndCompare(fsImpl, root, toplevel);
  return { isRepo: true, isToplevel, toplevel };
}

// Row 236 W3.1: the repo-scope answer is remembered per root so a burst of reads
// (status, diff, log, blame, branches, checkIgnored) answers `rev-parse
// --is-inside-work-tree --show-toplevel` once. Only the answer is kept, never a
// read result. An entry is keyed by the root's realpath plus the `.git` entry's
// lstat identity (dev, ino, mtimeMs; `.git` is a directory, or a file for a linked
// worktree or submodule) and is checked against both on every recall.
//  - A positive answer (a repository toplevel) lives REPO_SCOPE_POSITIVE_TTL_MS, and
//    only while `.git` exists with the identity it had before the probe ran.
//  - A miss (not a repository, or not the toplevel) needs no `.git` entry of its own
//    and stays true until one appears: remembering it lets a read answer without the
//    whole-root lease and the spawn, so an IDE refresh in a plain folder cannot refuse
//    a model write under that root (2026-11-11 session review, F6).
// Everything is dropped on a workspace root switch, on any git write through the
// service (before and after the command), and on any failed git command. A failed
// or stale probe, and an lstat error other than ENOENT, are never remembered.
const REPO_SCOPE_MEMO_LIMIT = 8;
const REPO_SCOPE_POSITIVE_TTL_MS = 5000;

async function snapshotGitEntry(fsImpl, pathImpl, root) {
  const realRoot = await realpathSafe(fsImpl, root);
  try {
    const stat = await fsImpl.lstat(pathImpl.join(root, '.git'));
    return { realRoot, identity: `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.isDirectory() ? 'd' : 'f'}` };
  } catch (error) {
    return error?.code === 'ENOENT' ? { realRoot, identity: null } : null;
  }
}

function createRepoScopeMemo({
  fs: fsImpl = fsPromises,
  path: pathImpl = nodePath,
  now = Date.now,
  ttlMs = REPO_SCOPE_POSITIVE_TTL_MS,
} = {}) {
  const entries = new Map();
  let lastRoot = null;
  let generation = 0;
  const isPositive = (detect) => Boolean(detect?.isRepo && detect.isToplevel);

  function clear() {
    entries.clear();
    generation += 1;
  }

  function noteRoot(root) {
    if (lastRoot !== null && lastRoot !== root) clear();
    lastRoot = root;
  }

  async function lookup(root, { missesOnly }) {
    noteRoot(root);
    const entry = entries.get(root);
    if (!entry || (missesOnly && isPositive(entry.detect))) return null;
    const expired = isPositive(entry.detect) && now() - entry.at > ttlMs;
    const current = expired ? null : await snapshotGitEntry(fsImpl, pathImpl, root);
    const same = current && current.realRoot === entry.realRoot && current.identity === entry.identity;
    if (same && entries.get(root) === entry) return entry.detect;
    if (entries.get(root) === entry) entries.delete(root);
    return null;
  }

  function remember(root, detect, snapshot) {
    if (!snapshot || detect?.failure || detect?.stale) return;
    if (isPositive(detect) && snapshot.identity === null) return;
    entries.delete(root);
    if (entries.size >= REPO_SCOPE_MEMO_LIMIT) entries.delete(entries.keys().next().value);
    entries.set(root, { detect, realRoot: snapshot.realRoot, identity: snapshot.identity, at: now() });
  }

  return {
    clear,
    // A remembered miss only (the caller answers it without the lease), else null.
    recallMiss: (root) => lookup(root, { missesOnly: true }),
    // The remembered answer, else one real probe whose result is remembered. The
    // `.git` identity is read BEFORE the probe, and a write that lands while the
    // probe runs (generation moved) leaves the answer unremembered.
    async detect(exec, root, options) {
      const known = await lookup(root, { missesOnly: false });
      if (known) return known;
      const before = generation;
      const snapshot = await snapshotGitEntry(fsImpl, pathImpl, root);
      const detected = await detectRepoScope(exec, root, { ...options, fs: fsImpl });
      if (generation === before) remember(root, detected, snapshot);
      return detected;
    },
    // After a read: git's own index refresh touches the `.git` directory mtime, so a
    // surviving positive entry (no write, no failure since the probe) takes the
    // current identity. A `.git` that is gone or a different root is never adopted.
    async settle(root) {
      const entry = entries.get(root);
      if (!entry || !isPositive(entry.detect)) return;
      const current = await snapshotGitEntry(fsImpl, pathImpl, root);
      if (current?.identity && current.realRoot === entry.realRoot && entries.get(root) === entry) entry.identity = current.identity;
    },
    // Wraps a git executor: a write drops the memo before and after its command,
    // and any command that does not succeed (or throws) drops it too.
    wrapExec(exec, { write = false } = {}) {
      return async (...args) => {
        if (write) clear();
        let result;
        try {
          result = await exec(...args);
        } catch (error) {
          clear();
          throw error;
        }
        if (write) clear();
        else if (result?.success !== true) entries.clear();
        return result;
      };
    },
  };
}

module.exports = {
  createRepoScopeMemo,
  normalizePathForComparison,
  pathsEqual,
  resolveAndCompare,
  detectRepoScope,
  probeHeadState,
  notRepoToplevelResult,
};
