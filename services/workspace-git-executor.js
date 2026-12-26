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
// A commit runs the repository's hooks (Jenny's own policy gate takes over a
// minute), so it gets its own budget instead of the quick-read timeout. It is
// longer than that gate's 10-minute limit per check, so a stuck check is
// reported by name before the commit is killed.
const WORKSPACE_GIT_COMMIT_TIMEOUT_MS = 15 * 60_000;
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

// One file for a read, and nothing else. A literal name also takes everything under it, so where a file became a folder
// (or the other way round) the text would hold that folder's files too. A special character stands as `?`, which takes
// a little more under that name; a literal exclude would hide a submodule's own change. A rename between a file and a
// folder of its own name keeps the new name only.
function singleFilePathspecs(path, origPath = '') {
  const nested = origPath && (path.startsWith(`${origPath}/`) || origPath.startsWith(`${path}/`));
  const names = origPath && !nested ? [path, origPath] : [path];
  return names.flatMap((name) => [literalPathspec(name), `:(exclude,glob)${name.replace(/[*?[\]\\]/g, '?')}/**`]);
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

const GIT_OWN_REFUSAL = /^fatal: |^Aborting commit|^error: (?:pathspec|unable to|could not|cannot|failed to|invalid object|insufficient permission|Error building|Committing is not possible)/m;
const SILENT_EXIT = /^Git exited with code 1\.$/;

function classifyCommitFailure(result, text) {
  if (result?.reason === 'timed_out') return 'timed_out';
  if (result?.reason === 'aborted') return '';
  for (const [reason, pattern] of COMMIT_FAILURE_PATTERNS) {
    if (pattern.test(text)) return reason;
  }
  // Git says nothing about a hook that blocked it, but always names its own refusal. A hook may print
  // "error:" lines too, or nothing at all: then only Git's exit code 1 is left.
  const output = `${result?.stderr || ''}\n${result?.stdout || ''}`;
  if (result?.reason !== 'git_failed' || GIT_OWN_REFUSAL.test(output)) return '';
  if (output.trim() || SILENT_EXIT.test(result.message || '')) return 'hook_failed';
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
  onOutput = null,
  extraEnv = null,
  spawnImpl = null,
  endTreeOnOverflow = false,
  maxOutputBytes = WORKSPACE_GIT_MAXBUFFER_BYTES,
} = {}) {
  const runner = streamOutput ? runGitStreamed : runGit;
  const result = await runner(cwd, args, {
    signal,
    timeoutMs,
    ...(streamOutput ? { maxOutputBytes } : { maxBuffer: WORKSPACE_GIT_MAXBUFFER_BYTES }),
    scrubEnv: true,
    input,
    ...(onOutput ? { onOutput } : {}),
    ...(endTreeOnOverflow ? { endTreeOnOverflow } : {}),
    ...(extraEnv ? { extraEnv } : {}),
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
  singleFilePathspecs,
  classifyExpectedOutcome,
};
