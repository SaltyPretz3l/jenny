/* services/workspace-git-service.js - root-scoped git/SCM access for the
 * Workspace IDE page (the workspaceGit.* IPC namespace). Every method first
 * resolves the active tools workspace root fresh, confirms it is inside a git
 * work tree, and short-circuits to a CLEAN structured result (never a throw)
 * when the feature is disabled, no root is configured, or the workspace is not
 * a git repository. Renderer-supplied paths are lexically + realpath contained
 * to the root (mirrors WorkspaceIdeService); refs are validated with the
 * worktree-service ref validators. Every destructive operation routes through
 * the single `_runWrite` guard - no write method touches the executor directly.
 */

'use strict';

const fsPromises = require('fs/promises');
const nodePath = require('path');

const { ToolPathPolicy } = require('./tools/tool-path-policy');
const { WORKSPACE_GIT_ERROR_CODES, workspaceGitError } = require('./workspace-git-errors');
const {
  classifyExpectedOutcome,
  runWorkspaceGit,
} = require('./workspace-git-executor');
const { isContainedGitRunner } = require('./contained-git-runner');
const {
  createWorkspaceGitResources,
  isWorkspaceGitResourceError,
} = require('./workspace-git-resources');
const {
  createCheckpointTransactionRunner,
  createWorkspaceGitCheckpointApi,
} = require('./workspace-git-checkpoint');
const { WorkspaceGitOperationContext } = require('./workspace-git-operation-context');
const {
  createRepoScopeMemo,
  detectRepoScope,
  notRepoToplevelResult,
  probeHeadState,
} = require('./workspace-git-root-guard');
// Pure output parsers (extracted for the file-size ceiling; re-exported below
// so unit tests keep importing them from this module).
const {
  parseBranchHeader,
  deriveFileState,
  parseStatus,
  parseLog,
  parseChangedFilesByCommit,
  parseBlamePorcelain,
} = require('./workspace-git-parsers');
const { buildPathLogHint } = require('./workspace-ide-path-guard');
const { createWorkspaceGitExtras } = require('./workspace-git-service-extras');
const { FAST_FORWARD_ARGS, createWorkspaceGitNetwork } = require('./workspace-git-network');
const { createCheckpointGitExec, createReadOnlyGitExec } = require('./workspace-git-neutralize');
const { installPrototypeMethods } = require('./shared/install-prototype-methods');
const { readMethods } = require('./workspace-git-read-ops');
const { writeMethods } = require('./workspace-git-write-ops');

// The only git verbs a write may invoke. The guard asserts args[0] is in here,
// so a buildArgs bug can never smuggle an unexpected mutation past _runWrite.
// Row 82 G1/G2: `branch` (delete `-d` only) and `apply` (`--cached`, one validated
// single-file patch), both built in workspace-git-service-extras. No network verb: those never take this path.
const WRITE_VERBS = new Set(['add', 'restore', 'commit', 'checkout', 'stash', 'reset', 'update-ref', 'branch', 'apply']);

// Row 269: Pull's local half is the one merge, and only as a pure fast-forward.
function assertWriteVerb(verb, args = [verb]) {
  const fastForward = verb === 'merge' && args.length === FAST_FORWARD_ARGS.length + 1
    && FAST_FORWARD_ARGS.every((arg, index) => args[index] === arg) && /^refs\/remotes\/[^\s]+$/.test(args[args.length - 1]);
  if (!fastForward && !WRITE_VERBS.has(verb)) {
    throw new Error(`workspace-git write guard: unexpected git verb "${verb}"`);
  }
}

class WorkspaceGitService {
  constructor({
    configService,
    featureFlagProvider = null,
    exec = runWorkspaceGit,
    fs = fsPromises,
    path = nodePath,
    logger = null,
    trashItemImpl = null,
    rootContextProvider = null,
    resourceAdmissionProvider = null,
  } = {}) {
    if (!configService) {
      throw new TypeError('WorkspaceGitService requires configService');
    }
    this._configService = configService;
    this._featureFlagProvider = typeof featureFlagProvider === 'function' ? featureFlagProvider : null;
    if (resourceAdmissionProvider !== null && !isContainedGitRunner(exec)) {
      throw new TypeError('WorkspaceGitService resource admission requires a contained Git runner.');
    }
    this._resources = createWorkspaceGitResources({ resourceAdmissionProvider });
    // Row 103: every read runs with the repository's executable config
    // neutralized (workspace-git-neutralize); only _runWrite's commands and
    // checkpoint writes use the unwrapped executor.
    this._repoScope = createRepoScopeMemo({ fs, path });
    this._writeExec = this._repoScope.wrapExec(this._resources.wrapExecutor(exec), { write: true });
    this._exec = createReadOnlyGitExec(this._repoScope.wrapExec(this._resources.wrapExecutor(exec)));
    this._fs = fs;
    this._path = path;
    this._pathPolicy = new ToolPathPolicy({ fs, path, logger });
    this._logger = typeof logger === 'function' ? logger : null;
    this._trashItemImpl = typeof trashItemImpl === 'function' ? trashItemImpl : null;
    this._operations = new WorkspaceGitOperationContext({
      rootContextProvider,
      rootProvider: () => this._configService.getToolsWorkspaceRoot?.(),
    });
    // WIDE-035 checkpoint owner: the whole transaction core (one root-bound
    // serialized mutation lease per operation) lives in workspace-git-checkpoint;
    // the service only lends its guard/result primitives through these seams.
    this._checkpoints = createWorkspaceGitCheckpointApi({
      runTransaction: createCheckpointTransactionRunner({
        gitEnabled: () => this._gitEnabled(),
        acquireMutation: (signal) => this._operations.acquire({ kind: 'mutation', signal }),
        runSerialized: (key, fn) => this._operations.runSerialized(key, fn),
        detectScope: (root, options) => detectRepoScope(this._exec, root, { ...options, fs: this._fs }),
        unavailable: (op, reason) => this._unavailable(op, reason),
        notARepo: (op) => this._notARepo(op),
        notToplevel: (op) => notRepoToplevelResult(op),
        execFailure: (op, result) => this._execFailure(op, result),
        runWithResources: (operation, handler) => this._resources.run({
          root: operation.root,
          signal: operation.signal,
          validate: operation.isCurrent,
        }, handler),
        isResourceError: isWorkspaceGitResourceError,
      }),
      exec: createCheckpointGitExec({ read: this._exec, write: this._writeExec }),
      execFailure: (op, result) => this._execFailure(op, result),
      probeHeadState,
      log: (level, event, details) => this._log(level, event, details),
      resolveInsideRoot: (relPath, root) => this._resolveInsideRoot(relPath, root),
      trashItem: this._trashItemImpl,
    });
    // Row 82 G1/G2 verbs (commit / stash options, index and commit reads, branch -d,
    // apply --cached) run through this instance's _withRepo / _runWrite envelopes.
    this._extras = createWorkspaceGitExtras(this);
    // Row 269: fetch, pull, push and publish (workspace-git-network).
    this._network = createWorkspaceGitNetwork(this);
  }

  _log(level, event, details = {}) {
    if (this._logger) {
      try {
        this._logger(level, event, details);
      } catch (_error) {
        /* logging must never break git access */
      }
    }
  }

  _gitEnabled() {
    return this._featureFlagProvider?.()?.workspace_git === true;
  }

  // Lexical gate: returns the normalized POSIX relative path or throws.
  _normalizeRelPath(value) {
    const raw = String(value || '').replace(/\\/g, '/');
    const lead = raw.trimStart();
    if (!lead || raw.includes('\0') || lead.startsWith('/') || /^[A-Za-z]:/.test(lead)) {
      throw workspaceGitError(
        WORKSPACE_GIT_ERROR_CODES.PATH_INVALID,
        'Path must be a workspace-relative path.'
      );
    }
    const segments = raw.split('/').filter((segment) => segment.length > 0 && segment !== '.');
    if (!segments.length || segments.some((segment) => segment === '..')) {
      throw workspaceGitError(
        WORKSPACE_GIT_ERROR_CODES.PATH_INVALID,
        'Path must stay inside the workspace (no ".." segments).'
      );
    }
    const normalized = segments.join('/');
    if (normalized.startsWith('-')) {
      throw workspaceGitError(
        WORKSPACE_GIT_ERROR_CODES.PATH_INVALID,
        'Path must not start with a dash.'
      );
    }
    return normalized;
  }

  async _resolveInsideRoot(relPath, root) {
    const normalizedRel = this._normalizeRelPath(relPath);
    const resolved = this._path.resolve(root, normalizedRel);
    try {
      await this._pathPolicy.assertInsideRoot(resolved, { workingDirectory: root });
    } catch (error) {
      if (error?.code && String(error.code).startsWith('CMP-')) {
        throw error;
      }
      throw workspaceGitError(
        WORKSPACE_GIT_ERROR_CODES.PATH_OUTSIDE_ROOT,
        'Path resolves outside the workspace root.',
        buildPathLogHint(normalizedRel)
      );
    }
    return { root, relPath: normalizedRel, resolved };
  }

  // --- clean-result shapes (never thrown) -----------------------------------

  _unavailable(op, reason) {
    return { ok: false, available: false, isRepo: false, op, reason };
  }

  _notARepo(op) {
    return { ok: false, available: true, isRepo: false, op };
  }

  _execFailure(op, result) {
    const expected = classifyExpectedOutcome(op, result);
    return {
      ok: false,
      available: true,
      isRepo: true,
      op,
      error_code: WORKSPACE_GIT_ERROR_CODES.GIT_COMMAND_FAILED,
      reason: expected || result?.reason || 'git_failed',
      message: result?.message || '',
      // The masked multi-line output (for the panel's "Show Git output").
      ...(typeof result?.detail === 'string' && result.detail ? { detail: result.detail } : {}),
    };
  }

  // Read-path envelope: resolves flag/root/repo and degrades cleanly, else runs
  // `handler(root)`.
  async _withRepo(op, handler, { signal = null } = {}) {
    if (!this._gitEnabled()) {
      return this._unavailable(op, 'feature_disabled');
    }
    const operation = this._operations.acquire({ kind: 'read', signal });
    if (!operation.acquired) return this._unavailable(op, operation.code);
    try {
      // A known miss needs neither the whole-root lease nor a spawn.
      const known = await this._repoScope.recallMiss(operation.root);
      if (known) {
        if (!operation.isCurrent()) return this._unavailable(op, 'root_changed');
        return known.isRepo ? notRepoToplevelResult(op) : this._notARepo(op);
      }
      return await this._resources.run({
        root: operation.root,
        signal: operation.signal,
        validate: operation.isCurrent,
      }, async () => {
        const detect = await this._repoScope.detect(this._exec, operation.root, { signal: operation.signal, isCurrent: operation.isCurrent });
        if (!operation.isCurrent()) return this._unavailable(op, 'root_changed');
        if (detect.failure) return this._execFailure(op, detect.failure);
        if (!detect.isRepo) return this._notARepo(op);
        if (!detect.isToplevel) return notRepoToplevelResult(op);
        const result = await handler(operation.root, operation.signal);
        await this._repoScope.settle(operation.root);
        return operation.isCurrent() ? result : this._unavailable(op, 'root_changed');
      });
    } catch (error) {
      if (isWorkspaceGitResourceError(error)) return this._unavailable(op, error.reason);
      throw error;
    } finally {
      operation.release();
    }
  }

  // The single destructive chokepoint. Re-checks flag/root/repo, lexically +
  // realpath contains every path, builds argv from validated inputs only,
  // asserts the verb is in the write allowlist, then executes. Returns a clean
  // degrade shape (ok:false) or { ok:true, root, safePaths, stdout, stderr }.
  async _runWrite(op, { validate = null, validatePaths = [], buildArgs, signal = null, timeoutMs = null, onOutput = null }) {
    if (!this._gitEnabled()) {
      return this._unavailable(op, 'feature_disabled');
    }
    const operation = this._operations.acquire({ kind: 'mutation', signal });
    if (!operation.acquired) return this._unavailable(op, operation.code);
    try {
      return await this._operations.runSerialized(
        operation.context?.rootId || operation.root,
        async () => {
          try {
            return await this._resources.run({
              root: operation.root,
              signal: operation.signal,
              validate: operation.isCurrent,
            }, async () => this._runWriteOperation(op, {
              operation,
              validate,
              validatePaths,
              buildArgs,
              timeoutMs,
              onOutput,
            }));
          } catch (error) {
            if (isWorkspaceGitResourceError(error)) return this._unavailable(op, error.reason);
            throw error;
          }
        }
      );
    } finally {
      operation.release();
    }
  }

  async _runWriteOperation(op, { operation, validate, validatePaths, buildArgs, timeoutMs = null, onOutput = null }) {
    const root = operation.root;
    if (!operation.isCurrent()) return this._unavailable(op, 'root_changed');
    const detect = await detectRepoScope(this._exec, root, { signal: operation.signal, fs: this._fs, isCurrent: operation.isCurrent });
    if (!operation.isCurrent()) return this._unavailable(op, 'root_changed');
    if (detect.failure) {
      return this._execFailure(op, detect.failure);
    }
    if (!detect.isRepo) {
      return this._notARepo(op);
    }
    if (!detect.isToplevel) return notRepoToplevelResult(op);
    // Caller-argument validation runs only once the workspace is a usable repo,
    // so a disabled / no-root / non-repo workspace degrades cleanly instead of
    // throwing on a bad message or ref (consistent with the read-method path).
    if (validate) {
      validate();
    }
    const safePaths = [];
    for (const candidate of validatePaths) {
      safePaths.push((await this._resolveInsideRoot(candidate, root)).relPath);
      if (!operation.isCurrent()) return this._unavailable(op, 'root_changed');
    }
    const command = await buildArgs({ root, safePaths, signal: operation.signal });
    if (!operation.isCurrent()) return this._unavailable(op, 'root_changed');
    // UIUX-032: a buildArgs closure that must perform a non-git side effect
    // (e.g. discardFile deleting an untracked file directly rather than
    // routing it through `git restore`, which only ever knows tracked paths)
    // returns its already-final result here instead of a git argv, so it still
    // runs inside the same serialized mutation lease + root/repo guard as every
    // other write, without stretching WRITE_VERBS to cover non-git verbs.
    if (command && command.skipExec === true) {
      return command.result;
    }
    // A batch write (discardFiles) returns { commands: [...], finish }: every command passes
    // the verb guard before any runs, they run in order inside this one lease, stopping at
    // the first failure, and `finish` (its non-git side effect) runs only after all succeed.
    const commands = Array.isArray(command?.commands) ? command.commands : [command];
    const argvs = commands.map((each) => (Array.isArray(each) ? each : each?.args));
    for (const args of argvs) assertWriteVerb(args[0], args);
    let r = { stdout: '', stderr: '' };
    for (const [index, each] of commands.entries()) {
      // User-initiated writes run the repository's filters, as in any editor (not neutralized).
      r = await this._writeExec(root, argvs[index], {
        signal: operation.signal,
        input: Array.isArray(each) ? null : each?.input,
        ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
        ...(onOutput ? { onOutput } : {}),
      });
      if (!operation.isCurrent()) return this._unavailable(op, 'root_changed');
      if (!r.success) return this._execFailure(op, r);
    }
    if (typeof command?.finish === 'function') await command.finish();
    return { ok: true, available: true, isRepo: true, op, root, safePaths, stdout: r.stdout, stderr: r.stderr };
  }

  // --- WRITE methods (all via _runWrite) ------------------------------------

  // Row 82 G1: `amend` / `signoff` options (workspace-git-service-extras).
  commit(options = {}) { return this._extras.commit(options); }

  // push / pop / apply / drop with an optional entry index (workspace-git-service-extras).
  stash(options = {}) { return this._extras.stash(options); }

  // Row 82 G1/G2 reads and writes (workspace-git-service-extras).
  getFileAtIndex(options = {}) { return this._extras.getFileAtIndex(options); }
  getFileAtCommit(options = {}) { return this._extras.getFileAtCommit(options); }
  getCommitFiles(options = {}) { return this._extras.getCommitFiles(options); }
  listStashes(options = {}) { return this._extras.listStashes(options); }
  getLastCommitMessage(options = {}) { return this._extras.getLastCommitMessage(options); }
  blameFile(options = {}) { return this._extras.blameFile(options); }
  // Row 82 cleanup G3: Discard All as one write (workspace-git-service-extras).
  discardFiles(options = {}) { return this._extras.discardFiles(options); }
  deleteBranch(options = {}) { return this._extras.deleteBranch(options); }
  applyPatch(options = {}) { return this._extras.applyPatch(options); }

  // Row 269 remote state and network steps (workspace-git-network): owner-pressed only.
  getRemoteState(options = {}) { return this._network.getRemoteState(options); }
  fetch(options = {}) { return this._network.fetch(options); }
  pull(options = {}) { return this._network.pull(options); }
  push(options = {}) { return this._network.push(options); }
  publish(options = {}) { return this._network.publish(options); }

  createCheckpoint(options = {}) { return this._checkpoints.createCheckpoint(options); }

  listCheckpoints(options = {}) { return this._checkpoints.listCheckpoints(options); }

  restoreCheckpoint(options = {}) { return this._checkpoints.restoreCheckpoint(options); }

  deleteCheckpoint(options = {}) { return this._checkpoints.deleteCheckpoint(options); }

  preflightCheckpointFiles(options = {}) { return this._checkpoints.preflightCheckpointFiles(options); }

  restoreCheckpointFiles(options = {}) { return this._checkpoints.restoreCheckpointFiles(options); }
}

installPrototypeMethods(WorkspaceGitService.prototype, readMethods, writeMethods);

module.exports = {
  WorkspaceGitService,
  assertWriteVerb,
  WRITE_VERBS,
  parseStatus,
  parseBranchHeader,
  parseLog,
  parseChangedFilesByCommit,
  parseBlamePorcelain,
  deriveFileState,
};
