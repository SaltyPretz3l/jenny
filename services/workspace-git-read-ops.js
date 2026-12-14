/* services/workspace-git-read-ops.js - the READ methods of WorkspaceGitService (status, diffs,
 * log, branches, blame, ignore reads), extracted for the file-size ceiling. Installed on the
 * service prototype (installPrototypeMethods) so the class surface and test stubs stay unchanged.
 * Every method runs inside the service's `_withRepo` envelope and its read-only `_exec`; none
 * touches `_runWrite` or the write executor. */

'use strict';

const { WORKSPACE_GIT_ERROR_CODES, workspaceGitError } = require('./workspace-git-errors');
const { literalPathspec } = require('./workspace-git-executor');
const { clampInt, normalizePathList } = require('./workspace-git-operation-context');
const { probeHeadState } = require('./workspace-git-root-guard');
const {
  US,
  parseStatus,
  parseLog,
  parseChangedFilesByCommit,
  parseBlamePorcelain,
} = require('./workspace-git-parsers');
const { readGitOperation } = require('./workspace-ide-gitdir');
const { buildPathLogHint } = require('./workspace-ide-path-guard');
const { listNonIgnoredFilesRead, checkIgnoredRead, normalizeCheckIgnoredPaths } = require('./workspace-git-ignore-reads');
const { classifyHeadPathMiss } = require('./workspace-git-service-extras');

const MAX_DIFF_CHARS = 200000;
const MAX_BLAME_LINES = 2000;
const DEFAULT_LOG_LIMIT = 50;
const MAX_LOG_LIMIT = 200;

const readMethods = {
  async getStatus({ signal = null } = {}) {
    return this._withRepo('getStatus', async (root, operationSignal) => {
      const r = await this._exec(
        root,
        ['status', '--porcelain=v1', '-b', '-z', '--untracked-files=all'],
        { signal: operationSignal, streamOutput: true }
      );
      if (!r.success) {
        return this._execFailure('getStatus', r);
      }
      return {
        ok: true,
        available: true,
        isRepo: true,
        op: 'getStatus',
        ...parseStatus(r.truncated ? String(r.stdout).slice(0, String(r.stdout).lastIndexOf('\0') + 1) : r.stdout),
        truncated: r.truncated === true, droppedBytes: Math.max(0, Number(r.droppedBytes) || 0),
        // In-progress merge/rebase (state files only, no spawn): a merge can be
        // concluded with nothing staged, and a rebase swaps ours/theirs.
        operation: await readGitOperation(root, { fs: this._fs, path: this._path }),
      };
    }, { signal });
  },

  // Read seam for sibling application services (proposal binding capture): the handler runs
  // inside the same flag/root/toplevel/resource-admission envelope as every read above and
  // receives the service-owned admitted exec, so its Git children get the same containment.
  async readWithExec(op, handler, { signal = null } = {}) {
    return this._withRepo(String(op || 'readWithExec'), (root, operationSignal) => handler({
      root,
      signal: operationSignal,
      exec: (args, options = {}) => this._exec(root, args, { ...options, signal: operationSignal }),
    }), { signal });
  },

  async getDiff({ path: relInput = null, staged = false, signal = null } = {}) {
    return this._withRepo('getDiff', async (root, operationSignal) => {
      let relPath = null;
      if (relInput != null && String(relInput).trim()) {
        relPath = (await this._resolveInsideRoot(relInput, root)).relPath;
      }
      const headState = await probeHeadState(this._exec, root, operationSignal);
      // Fail-oracle: a broken HEAD probe (abort/timeout/spawn failure) must
      // surface as an execution failure, never be silently read as "no HEAD".
      if (headState.failure) return this._execFailure('getDiff', headState.failure);
      const hasHead = headState.hasHead;
      const args = ['diff', '--no-color'];
      // staged: index-vs-HEAD (the changes that WILL be committed); with no
      // HEAD yet, --cached diffs the index against the empty tree (all
      // additions). Unstaged (default): working-tree-vs-HEAD.
      if (staged) {
        args.push('--cached');
      } else if (hasHead) {
        args.push('HEAD');
      }
      args.push('--');
      if (relPath) args.push(literalPathspec(relPath));
      const r = await this._exec(root, args, { signal: operationSignal });
      if (!r.success) {
        return this._execFailure('getDiff', r);
      }
      let diff = r.stdout;
      let truncated = false;
      if (diff.length > MAX_DIFF_CHARS) {
        diff = diff.slice(0, MAX_DIFF_CHARS);
        truncated = true;
      }
      const result = {
        ok: true,
        available: true,
        isRepo: true,
        op: 'getDiff',
        path: relPath,
        diff,
        truncated,
        containsBinary: /^Binary files /m.test(diff),
      };
      if (!hasHead) result.note = 'no_head';
      return result;
    }, { signal });
  },

  async getCommitDiff({ hash, signal = null } = {}) {
    return this._withRepo('getCommitDiff', async (root, operationSignal) => {
      const rev = String(hash == null ? '' : hash).trim();
      // The hash originates from getLog, but validate anyway: a hex SHA can
      // never be read as a git flag, so a malformed value is rejected before it
      // reaches the executor (injection safety). Reuses REF_INVALID (no new code).
      if (!/^[0-9a-f]{7,64}$/i.test(rev)) {
        throw workspaceGitError(
          WORKSPACE_GIT_ERROR_CODES.REF_INVALID,
          'Invalid commit hash.',
          { hash: rev }
        );
      }
      // `git show` renders the commit metadata header + the unified diff the
      // commit introduced (and correctly shows an all-additions diff for a root
      // commit, where `<rev>^!` would degrade). `--` terminates option parsing
      // as a second line of defense behind the hex-only validation above.
      const r = await this._exec(
        root,
        ['show', '--no-color', '--format=medium', rev, '--'],
        { signal: operationSignal }
      );
      if (!r.success) {
        return this._execFailure('getCommitDiff', r);
      }
      let diff = r.stdout;
      let truncated = false;
      if (diff.length > MAX_DIFF_CHARS) {
        diff = diff.slice(0, MAX_DIFF_CHARS);
        truncated = true;
      }
      return {
        ok: true,
        available: true,
        isRepo: true,
        op: 'getCommitDiff',
        hash: rev,
        diff,
        truncated,
        containsBinary: /^Binary files /m.test(diff),
      };
    }, { signal });
  },

  async getFileAtHead({ path: relInput, signal = null } = {}) {
    return this._withRepo('getFileAtHead', async (root, operationSignal) => {
      const relPath = (await this._resolveInsideRoot(relInput, root)).relPath;
      // HEAD:./<path> makes the path current-directory-relative (correct even
      // when the workspace root is a subdirectory of the repo).
      const r = await this._exec(
        root,
        ['show', `HEAD:./${relPath}`],
        { signal: operationSignal }
      );
      if (r.success) {
        return {
          ok: true,
          available: true,
          isRepo: true,
          op: 'getFileAtHead',
          path: relPath,
          found: true,
          content: r.stdout,
        };
      }
      const reason = classifyHeadPathMiss(r);
      if (!reason) return this._execFailure('getFileAtHead', r);
      return {
        ok: true,
        available: true,
        isRepo: true,
        op: 'getFileAtHead',
        path: relPath,
        found: false,
        reason,
      };
    }, { signal });
  },

  async getLog({ limit = DEFAULT_LOG_LIMIT, signal = null } = {}) {
    return this._withRepo('getLog', async (root, operationSignal) => {
      const max = clampInt(limit, 1, MAX_LOG_LIMIT, DEFAULT_LOG_LIMIT);
      const r = await this._exec(
        root,
        ['log', '-z', '--no-color', `--max-count=${max}`,
          `--pretty=format:%H${US}%h${US}%an${US}%ae${US}%aI${US}%P${US}%s`],
        { signal: operationSignal }
      );
      if (!r.success) {
        if (/does not have any commits|bad default revision/i.test(r.message || r.stderr || '')) {
          return { ok: true, available: true, isRepo: true, op: 'getLog', commits: [] };
        }
        return this._execFailure('getLog', r);
      }
      return { ok: true, available: true, isRepo: true, op: 'getLog', commits: parseLog(r.stdout) };
    }, { signal });
  },

  // Raw per-commit changed-file lists for the co-change signal consumed by
  // the Workspace File Map engine (buildGraph's `cochangeCommits` input).
  // `--name-only -z --pretty=format:%H` is deliberately minimal (hash + file
  // list only, no US-delimited metadata) since the engine only needs file
  // sets per commit, not commit metadata; NUL-delimited to stay robust
  // against filenames with embedded newlines. See parseChangedFilesByCommit
  // for the empirically-verified NUL/newline layout this format actually
  // produces (git does not document it precisely).
  async getChangedFilesByCommit({ limit = 200, signal = null } = {}) {
    return this._withRepo('getChangedFilesByCommit', async (root, operationSignal) => {
      const max = clampInt(limit, 1, MAX_LOG_LIMIT, 200);
      const r = await this._exec(
        root,
        ['log', '--name-only', '-z', `--max-count=${max}`, '--pretty=format:%H'],
        { signal: operationSignal }
      );
      if (!r.success) {
        if (/does not have any commits|bad default revision/i.test(r.message || r.stderr || '')) {
          return { ok: true, available: true, isRepo: true, op: 'getChangedFilesByCommit', commits: [] };
        }
        return this._execFailure('getChangedFilesByCommit', r);
      }
      return {
        ok: true,
        available: true,
        isRepo: true,
        op: 'getChangedFilesByCommit',
        commits: parseChangedFilesByCommit(r.stdout),
      };
    }, { signal });
  },

  // Non-ignored scan scope for the Workspace File Map scanner (see
  // workspace-git-ignore-reads). READ-only: never _runWrite / WRITE_VERBS.
  async listNonIgnoredFiles({ signal = null } = {}) {
    return this._withRepo('listNonIgnoredFiles', (root, operationSignal) => listNonIgnoredFilesRead({
      exec: this._exec, execFailure: (op, result) => this._execFailure(op, result), root, signal: operationSignal,
    }), { signal });
  },

  // Row 82 X1: which of these workspace-relative paths are gitignored (invalid
  // paths dropped silently, capped; see workspace-git-ignore-reads).
  async checkIgnored({ paths = [], signal = null } = {}) {
    const { list, truncated } = normalizeCheckIgnoredPaths(normalizePathList(paths), (value) => this._normalizeRelPath(value));
    return this._withRepo('checkIgnored', (root, operationSignal) => checkIgnoredRead({
      exec: this._exec, execFailure: (op, result) => this._execFailure(op, result), root, signal: operationSignal, list, truncated,
    }), { signal });
  },

  async getBranches({ signal = null } = {}) {
    return this._withRepo('getBranches', async (root, operationSignal) => {
      const r = await this._exec(
        root,
        ['branch', '--list', '--format=%(refname:short)' + US + '%(HEAD)'],
        { signal: operationSignal }
      );
      if (!r.success) {
        return this._execFailure('getBranches', r);
      }
      const branches = [];
      let current = null;
      let detached = false;
      for (const line of r.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const sep = line.indexOf(US);
        const name = sep >= 0 ? line.slice(0, sep) : line;
        const head = sep >= 0 ? line.slice(sep + 1) : '';
        if (name.startsWith('(') || name.includes('HEAD detached')) {
          if (head === '*') detached = true;
          continue;
        }
        branches.push(name);
        if (head === '*') current = name;
      }
      // Robust across git versions whether or not `--format` emits the
      // detached pseudo-row: real branches exist but none is checked out.
      const isDetached = detached || (current === null && branches.length > 0);
      return {
        ok: true,
        available: true,
        isRepo: true,
        op: 'getBranches',
        branches,
        current,
        detached: isDetached,
        unborn: branches.length === 0 && !isDetached,
      };
    }, { signal });
  },

  async blameRange({ path: relInput, startLine, endLine, signal = null } = {}) {
    return this._withRepo('blameRange', async (root, operationSignal) => {
      const relPath = (await this._resolveInsideRoot(relInput, root)).relPath;
      const start = Math.floor(Number(startLine));
      const end = Math.floor(Number(endLine));
      if (!Number.isInteger(start) || !Number.isInteger(end)
        || start < 1 || end < start || (end - start + 1) > MAX_BLAME_LINES) {
        throw workspaceGitError(
          WORKSPACE_GIT_ERROR_CODES.LINE_RANGE_INVALID,
          'Invalid line range for blame.',
          { ...buildPathLogHint(relPath), startLine, endLine }
        );
      }
      const r = await this._exec(
        root,
        ['blame', '-L', `${start},${end}`, '--porcelain', 'HEAD', '--', relPath],
        { signal: operationSignal }
      );
      if (!r.success) {
        const reason = classifyHeadPathMiss(r);
        if (!reason) return this._execFailure('blameRange', r);
        return {
          ok: true,
          available: true,
          isRepo: true,
          op: 'blameRange',
          path: relPath,
          startLine: start,
          endLine: end,
          found: false,
          reason,
          lines: [],
        };
      }
      return {
        ok: true,
        available: true,
        isRepo: true,
        op: 'blameRange',
        path: relPath,
        startLine: start,
        endLine: end,
        found: true,
        lines: parseBlamePorcelain(r.stdout),
      };
    }, { signal });
  },
};

module.exports = { readMethods };
