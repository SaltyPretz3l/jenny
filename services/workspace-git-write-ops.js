/* services/workspace-git-write-ops.js - the single-purpose WRITE methods of WorkspaceGitService
 * (stage, unstage, resolveDelete, discardFile, checkout, undoLastCommit), extracted for the
 * file-size ceiling. Installed on the service prototype (installPrototypeMethods) so the class
 * surface and test stubs stay unchanged. Every destructive call still routes through the
 * service's single `_runWrite` guard (flag, root, repo, containment, verb allowlist); nothing
 * here touches the write executor directly. */

'use strict';

const { WORKSPACE_GIT_ERROR_CODES, workspaceGitError } = require('./workspace-git-errors');
const { buildPathspecCommand, literalPathspec } = require('./workspace-git-executor');
const { branchNameIsSafe, baseRefIsSafe } = require('./worktree-service');
const { normalizePathList } = require('./workspace-git-operation-context');
const { probeHeadState } = require('./workspace-git-root-guard');
const { buildResolveDeleteCommand } = require('./workspace-git-resolve-delete');
const { discardRefusal, trashUntracked } = require('./workspace-git-service-extras');

const writeMethods = {
  async stage({ paths = [], signal = null } = {}) {
    const list = normalizePathList(paths);
    if (!list.length) {
      return this._withRepo(
        'stage',
        () => ({ ok: true, available: true, isRepo: true, op: 'stage', staged: 0, paths: [] }),
        { signal }
      );
    }
    const r = await this._runWrite('stage', {
      validatePaths: list,
      buildArgs: ({ safePaths }) => buildPathspecCommand(['add'], safePaths),
      signal,
    });
    if (!r.ok) return r;
    return { ok: true, available: true, isRepo: true, op: 'stage', staged: r.safePaths.length, paths: r.safePaths };
  },

  // Row 75: resolve a conflict by deleting the file (recycle bin, then the
  // deletion is staged). Unmerged paths only: see workspace-git-resolve-delete.
  async resolveDelete({ paths = [], signal = null } = {}) {
    const list = normalizePathList(paths);
    if (!list.length) {
      return this._withRepo('resolveDelete', () => ({ ok: true, available: true, isRepo: true, op: 'resolveDelete', paths: [] }), { signal });
    }
    const r = await this._runWrite('resolveDelete', {
      validatePaths: list,
      buildArgs: ({ root, safePaths, signal: operationSignal }) => buildResolveDeleteCommand({
        exec: this._exec, execFailure: (op, result) => this._execFailure(op, result), fs: this._fs,
        trashItemImpl: this._trashItemImpl, root, safePaths, signal: operationSignal,
      }),
      signal,
    });
    if (!r.ok) return r;
    return { ok: true, available: true, isRepo: true, op: 'resolveDelete', paths: r.safePaths };
  },

  async unstage({ paths = [], signal = null } = {}) {
    const list = normalizePathList(paths);
    if (!list.length) {
      return this._withRepo(
        'unstage',
        () => ({ ok: true, available: true, isRepo: true, op: 'unstage', unstaged: 0, paths: [] }),
        { signal }
      );
    }
    const r = await this._runWrite('unstage', {
      validatePaths: list,
      buildArgs: async ({ root, safePaths, signal: operationSignal }) => {
        const headState = await probeHeadState(this._exec, root, operationSignal);
        // Fail-oracle: never map a broken HEAD probe to the no-HEAD `reset`
        // branch — propagate the failure so the mutation aborts cleanly.
        if (headState.failure) {
          throw workspaceGitError(
            WORKSPACE_GIT_ERROR_CODES.GIT_COMMAND_FAILED,
            headState.failure.message || 'Could not determine repository HEAD state.'
          );
        }
        return buildPathspecCommand(headState.hasHead ? ['restore', '--staged'] : ['reset'], safePaths);
      },
      signal,
    });
    if (!r.ok) return r;
    return { ok: true, available: true, isRepo: true, op: 'unstage', unstaged: r.safePaths.length, paths: r.safePaths };
  },

  // UIUX-032: "Discard" promises restoring the last-committed version, but
  // `git restore --worktree` only understands paths git already tracks — on an
  // untracked path it fails with "did not match any file(s) known to git",
  // which used to surface verbatim as a confusing GIT_COMMAND_FAILED instead of
  // doing what "no changes" actually means for an untracked file: it goes away.
  // Classify tracked vs untracked FIRST (a scoped status probe on just this
  // path), then either move the untracked file to the OS recycle bin via
  // trashItem or restore the tracked one - so the same single-path entry point
  // is honest for both
  // classes instead of only working for the tracked half.
  async discardFile({ path: relInput, signal = null } = {}) {
    const r = await this._runWrite('discardFile', {
      validatePaths: [relInput],
      buildArgs: async ({ root, safePaths, signal: opSignal }) => {
        const relPath = safePaths[0];
        // `ls-files` (not `status`) answers the one question that matters here -
        // is this path in the INDEX at all - with a plain exit 0 whether the
        // path is tracked, untracked, or missing entirely from disk. A tracked
        // path (even one currently absent on disk, e.g. a working-tree delete)
        // goes through `restore`; anything git's index doesn't know about is
        // "untracked" for this purpose and is moved to the OS recycle bin.
        const tracked = await this._exec(root, ['ls-files', '-z', '--', literalPathspec(relPath)], { signal: opSignal });
        if (!tracked.success) {
          return { skipExec: true, result: this._execFailure('discardFile', tracked) };
        }
        const isTracked = String(tracked.stdout || '').split('\0').filter(Boolean).includes(relPath);
        const blocked = isTracked ? await discardRefusal({ fs: this._fs, path: this._path, root, relPath }) : null;
        if (isTracked && !blocked) {
          return ['restore', '--worktree', '--', literalPathspec(relPath)];
        }
        // `ls-files -- <dir>` lists the CHILDREN, never the directory itself, so a
        // folder whose files are tracked reads as "untracked" here: trashUntracked
        // refuses a directory (and an unreachable or failing recycle bin).
        const trashed = blocked || await trashUntracked({ fs: this._fs, path: this._path, trashItemImpl: this._trashItemImpl, root, relPath });
        if (!trashed.ok) {
          return {
            skipExec: true,
            result: {
              ok: false, available: true, isRepo: true, op: 'discardFile',
              error_code: WORKSPACE_GIT_ERROR_CODES.GIT_COMMAND_FAILED, reason: trashed.reason, message: trashed.message,
            },
          };
        }
        return {
          skipExec: true,
          result: {
            ok: true, available: true, isRepo: true, op: 'discardFile',
            path: relPath, discarded: true, class: 'untracked', deleted: true, trashed: true,
          },
        };
      },
      signal,
    });
    if (!r.ok) return r;
    // The untracked branch already returns its final shape via skipExec; the
    // tracked branch went through the normal git-exec wrap and needs it added.
    if (r.class) return r;
    return { ok: true, available: true, isRepo: true, op: 'discardFile', path: r.safePaths[0], discarded: true, class: 'tracked' };
  },

  async checkout({ ref, createBranch = false, signal = null } = {}) {
    const refStr = String(ref != null ? ref : '').trim();
    const r = await this._runWrite('checkout', {
      validate: () => {
        const valid = createBranch ? branchNameIsSafe(refStr) : baseRefIsSafe(refStr);
        if (!valid) {
          throw workspaceGitError(
            WORKSPACE_GIT_ERROR_CODES.REF_INVALID,
            'Invalid branch or ref name.',
            { ref: refStr }
          );
        }
      },
      // Git writes over an ignored file (.env) that the other branch tracks, unless it is told not to.
      buildArgs: () => (createBranch ? ['checkout', '-b', refStr] : ['checkout', '--no-overwrite-ignore', refStr]),
      signal,
    });
    if (!r.ok) return r;
    return {
      ok: true,
      available: true,
      isRepo: true,
      op: 'checkout',
      ref: refStr,
      created: createBranch === true,
      switched: true,
    };
  },

  async undoLastCommit({ signal = null } = {}) {
    const r = await this._runWrite('undoLastCommit', {
      buildArgs: () => ['reset', '--soft', 'HEAD~1'],
      signal,
    });
    if (!r.ok) {
      if (r.error_code === WORKSPACE_GIT_ERROR_CODES.GIT_COMMAND_FAILED
        && r.reason === 'no_prior_commit') {
        return { ok: true, available: true, isRepo: true, op: 'undoLastCommit', undone: false, reason: 'no_prior_commit' };
      }
      return r;
    }
    return { ok: true, available: true, isRepo: true, op: 'undoLastCommit', undone: true };
  },
};

module.exports = { writeMethods };
