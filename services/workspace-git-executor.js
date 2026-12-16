'use strict';

/**
 * workspace-git-executor — the single chokepoint for every Workspace-IDE SCM
 * subprocess. Wraps the neutral git-runner primitive with the workspace
 * policy: always scrub JENNY_* and credential env from the child, mask any
 * token-shaped substrings out of the surfaced error message, and apply the IDE
 * timeout / output-buffer budget. WorkspaceGitService injects this as its
 * `exec`, so tests can swap a spy in without reaching into git-runner.
 */

const { runGit, runGitStreamed } = require('./git-runner');
const { maskTokensInText } = require('./backend/sanitize-spawn-env');
const { WORKSPACE_GIT_ERROR_CODES, workspaceGitError } = require('./workspace-git-errors');

const WORKSPACE_GIT_TIMEOUT_MS = 10000;
// A commit runs the repository's hooks (a pre-commit check can take tens of
// seconds), so it gets its own budget instead of the quick-read timeout.
const WORKSPACE_GIT_COMMIT_TIMEOUT_MS = 60_000;
// getDiff/getLog can be large; bound generously here and char-truncate in the
// service rather than risk an ENOBUFS on a big working-tree diff.
const WORKSPACE_GIT_MAXBUFFER_BYTES = 8 * 1024 * 1024;
const MAX_PATHSPEC_COUNT = 10_000;
const MAX_PATHSPEC_BYTES = 1024 * 1024;
const MAX_COMMIT_MESSAGE_CHARS = 10_000;
const MAX_STASH_MESSAGE_CHARS = 1000;

// A selected path is an exact name, never a glob or other `:(magic)` pathspec.
// Per-path magic, not the global --literal-pathspecs option: that one is
// exported to hooks as GIT_LITERAL_PATHSPECS and would silence their globs.
function literalPathspec(path) {
  return `:(literal)${path}`;
}

function buildPathspecCommand(args, paths) {
  const list = Array.isArray(paths) ? paths : [];
  if (list.length > MAX_PATHSPEC_COUNT) {
    throw workspaceGitError(
      WORKSPACE_GIT_ERROR_CODES.PATH_INVALID,
      'Too many paths were selected for one Git operation.'
    );
  }
  const chunks = [];
  let inputBytes = 0;
  for (const path of list) {
    const value = String(path || '');
    if (value.includes('\0')) {
      throw workspaceGitError(WORKSPACE_GIT_ERROR_CODES.PATH_INVALID, 'Git paths must not contain NUL bytes.');
    }
    inputBytes += Buffer.byteLength(value, 'utf8') + 1;
    if (inputBytes > MAX_PATHSPEC_BYTES) {
      throw workspaceGitError(WORKSPACE_GIT_ERROR_CODES.PATH_INVALID, 'The selected Git paths are too large.');
    }
    chunks.push(literalPathspec(value));
  }
  return {
    args: [...args, '--pathspec-from-file=-', '--pathspec-file-nul'],
    input: chunks.length ? `${chunks.join('\0')}\0` : '',
  };
}

// A failed commit, most specific first. Hook names come last: a hook's own
// output may mention a lock or identity, and git's own text for those wins.
const COMMIT_FAILURE_PATTERNS = [
  ['nothing_to_amend', /nothing to amend|you have nothing to amend/i],
  ['identity_missing', /author identity unknown|please tell me who you are|unable to auto-detect email|empty ident name/i],
  ['lock_held', /index\.lock|another git process seems to be running/i],
  ['signing_failed', /gpg failed to sign|failed to write commit object|error: ssh-keygen/i],
  ['hook_failed', /pre-commit|commit-msg|prepare-commit-msg|hook declined|husky/i],
];

function classifyCommitFailure(result, text) {
  if (result?.reason === 'timed_out') return 'timed_out';
  if (result?.reason === 'aborted') return '';
  for (const [reason, pattern] of COMMIT_FAILURE_PATTERNS) {
    if (pattern.test(text)) return reason;
  }
  return '';
}

function classifyExpectedOutcome(op, result) {
  const text = `${result?.stdout || ''}\n${result?.stderr || ''}\n${result?.message || ''}`.slice(0, 16_000);
  if (op === 'commit' && /nothing to commit|no changes added|nothing added to commit/i.test(text)) {
    return 'nothing_to_commit';
  }
  if (op === 'commit') {
    const failure = classifyCommitFailure(result, text);
    if (failure) return failure;
  }
  if (op === 'stash' && /no local changes to save/i.test(text)) return 'nothing_to_stash';
  if (op === 'stash' && /no stash entries|no stash found/i.test(text)) return 'nothing_to_pop';
  if (op === 'undoLastCommit'
    && /unknown revision|ambiguous argument|bad revision|invalid object name/i.test(text)) {
    return 'no_prior_commit';
  }
  return '';
}

async function runWorkspaceGit(cwd, args, {
  signal = null,
  timeoutMs = WORKSPACE_GIT_TIMEOUT_MS,
  execFileImpl = null,
  input = null,
  streamOutput = false,
  spawnImpl = null,
  maxOutputBytes = WORKSPACE_GIT_MAXBUFFER_BYTES,
} = {}) {
  const runner = streamOutput ? runGitStreamed : runGit;
  const result = await runner(cwd, args, {
    signal,
    timeoutMs,
    ...(streamOutput ? { maxOutputBytes } : { maxBuffer: WORKSPACE_GIT_MAXBUFFER_BYTES }),
    scrubEnv: true,
    input,
    ...(execFileImpl ? { execFileImpl } : {}),
    ...(spawnImpl ? { spawnImpl } : {}),
  });
  // Mask any token-shaped substring a remote URL / auth error might echo
  // before the message reaches the renderer.
  // The direct Node runner owns only Git's root process/process group. Hooks and
  // filters can detach descendants, so callback/close or a root-tree kill is
  // not a containment receipt. Resource-admitted production callers use the
  // contained Git runner instead.
  return {
    ...result,
    message: maskTokensInText(result.message),
    ...(typeof result.detail === 'string' ? { detail: maskTokensInText(result.detail) } : {}),
    cleanupConfirmed: false,
  };
}

module.exports = {
  runWorkspaceGit,
  WORKSPACE_GIT_COMMIT_TIMEOUT_MS,
  MAX_COMMIT_MESSAGE_CHARS,
  MAX_STASH_MESSAGE_CHARS,
  buildPathspecCommand,
  literalPathspec,
  classifyExpectedOutcome,
};
