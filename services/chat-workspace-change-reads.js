'use strict';

/* services/chat-workspace-change-reads.js - the two per-file reads of the
 * Changes page behind ChatWorkspaceService: one file's diff and a range of its
 * lines (row 206, C29). Split from chat-workspace-service.js, which keeps a
 * one-line method for each.
 *
 * Authority is the same for both. The renderer sends a session id, a path and a
 * scope, never a root or a Git ref. The root is the session's bound workspace;
 * the path must be in that scope's current changed-file list; and its real path
 * must stay inside the real root (a symlink or junction that leaves it is
 * refused) before any byte is read. Nothing here logs a path or file text.
 */

const {
  countOrNull,
  fail,
  succeed,
  validateChangeDiffRequest,
  validateFileRangeRequest,
} = require('./chat-workspace-contract');
const { registryBaseRef } = require('./workspace-git-branch-compare');
const { resolveContained } = require('./workspace-git-change-summary');
const { readLineRange } = require('./workspace-file-lines');

const REFUSALS_LOGGED = new Set(['path_not_changed', 'path_outside_workspace', 'not_a_regular_file']);

// -> { ok:true, authority } | { ok:false, envelope }
function boundRoot(service, sessionId) {
  const known = service._readSession(sessionId);
  if (!known.ok) return { ok: false, envelope: fail(known.reason) };
  const captured = service._authority(sessionId);
  if (!captured.ok) return { ok: false, envelope: fail('unavailable') };
  if (!captured.authority.root_path) return { ok: false, envelope: fail('no_workspace') };
  return { ok: true, authority: captured.authority };
}

function refuse(service, event, reason) {
  if (REFUSALS_LOGGED.has(reason)) service._log('WARN', event, { reason });
  return fail(reason);
}

async function getChangeDiff(service, raw) {
  const checked = validateChangeDiffRequest(raw);
  if (!checked.ok) return fail(checked.reason);
  const { session_id: sessionId, path, scope } = checked.value;
  const bound = boundRoot(service, sessionId);
  if (!bound.ok) return bound.envelope;
  const { authority } = bound;
  let result;
  try {
    const gitService = service._resolveGitService(authority, sessionId);
    result = scope === 'branch'
      ? await service._branchCompare.getBranchChangeDiff({
        gitService, root: authority.root_path, path, registryBase: registryBaseRef(service._worktreeEntries(), authority.root_path),
      })
      : await service._changeSummary.getChangeDiff({ gitService, root: authority.root_path, path });
  } catch {
    result = { ok: false, reason: 'git_failed' };
  }
  if (result.ok !== true) return refuse(service, 'chat_workspace.change_diff_refused', result.reason);
  const fingerprint = typeof result.fingerprint === 'string' ? result.fingerprint : null;
  return succeed({
    path: result.path,
    ...(result.orig_path ? { orig_path: result.orig_path } : {}),
    change: result.change,
    binary: result.binary === true,
    truncated: result.truncated === true,
    diff: result.diff,
    old_line_count: fingerprint ? countOrNull(result.old_line_count) : null,
    new_line_count: fingerprint ? countOrNull(result.new_line_count) : null,
    fingerprint,
  });
}

/* Lines of a changed file that the diff does not show. Membership comes from
 * the session's own cached changed-file list for the scope (the list the page
 * is showing), then the real path is contained and the file checked. */
async function getFileRange(service, raw) {
  const checked = validateFileRangeRequest(raw);
  if (!checked.ok) return fail(checked.reason);
  const { session_id: sessionId, path, scope } = checked.value;
  const bound = boundRoot(service, sessionId);
  if (!bound.ok) return bound.envelope;
  const { authority } = bound;
  let result;
  try {
    const changes = await service._changesFor(sessionId, authority, scope);
    const files = changes && (changes.state === 'available' || changes.state === 'stale') && Array.isArray(changes.data?.files)
      ? changes.data.files : null;
    if (!files) {
      result = { ok: false, reason: changes?.state === 'not_applicable' ? 'path_not_changed' : 'unavailable' };
    } else if (!files.some((file) => file?.path === path)) {
      result = { ok: false, reason: 'path_not_changed' };
    } else {
      const resolved = await resolveContained(authority.root_path, path);
      result = resolved.ok
        ? await readLineRange(resolved, {
          startLine: checked.value.start_line,
          lineCount: checked.value.line_count,
          fingerprint: checked.value.fingerprint,
          afterHash: checked.value.after_hash,
          hashKind: checked.value.hash_kind,
        })
        : resolved;
    }
  } catch {
    result = { ok: false, reason: 'file_unreadable' };
  }
  if (result.ok !== true) return refuse(service, 'chat_workspace.file_range_refused', result.reason);
  return succeed({
    path,
    scope,
    start_line: result.start_line,
    lines: result.lines,
    total_lines: result.total_lines,
    ...(checked.value.after_hash ? { after_hash: checked.value.after_hash } : { fingerprint: checked.value.fingerprint }),
  });
}

module.exports = { boundRoot, getChangeDiff, getFileRange };
