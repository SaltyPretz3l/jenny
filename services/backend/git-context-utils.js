/**
 * Git workspace context utilities for chat context injection.
 *
 * Provides lightweight git diff/status retrieval for the active
 * workspace root, suitable for injection into chat context assembly.
 *
 * Runs through the hardened services/git-runner.js with a scrubbed env and
 * never executes configured helpers (fsmonitor, hooks, external diff, textconv,
 * clean/smudge/process filters).
 */

const fs = require('fs');
const path = require('path');
const { runGit } = require('../git-runner');
const { redactSensitivePatch } = require('../tools/sensitive-patch');

const GIT_TIMEOUT_MS = 5000;
const MAX_DIFF_CHARS = 4000;
const MAX_BUFFER_BYTES = 512 * 1024;
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

// This runs automatically on every chat turn with no tool approval, so every
// command is neutralized against configured helper programs: no fsmonitor hook,
// no git hooks, and (on the diffs) no external diff driver or textconv filter.
// The runner also scrubs the child env (GIT_EXTERNAL_DIFF, GIT_CONFIG_*, ...).
const SAFE_CONFIG_ARGS = ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${NULL_DEVICE}`];
// Git never looks into a submodule's files: the overrides here cannot name a filter only its config defines (JB-426).
const SUBMODULE_ARGS = ['--ignore-submodules=dirty'];
// `--submodule=short`: `diff.submodule=diff` would diff inside the submodule under its own config's programs.
const NO_HELPER_DIFF_ARGS = ['--no-ext-diff', '--no-textconv', '--submodule=short', ...SUBMODULE_ARGS];

// `git status` and `git diff HEAD` run a configured clean/process filter over
// working-tree files, and no command-line flag turns that off, so the configured
// driver keys are listed first and overridden per command. Same key set as
// sidecar/ai/tools/builtins/git_process.py `neutralizing_config_arguments`.
const HELPER_CONFIG_KEY = /^(?:filter\..+\.(?:clean|smudge|process|required)|diff\..+\.(?:command|textconv))$/i;
const MAX_HELPER_CONFIG_KEYS = 64;

// Resolves stdout; a "not a git repository" failure yields '' and any other
// failure rejects so the caller degrades to no context.
async function gitExec(args, cwd, configArgs = SAFE_CONFIG_ARGS) {
  const result = await runGit(cwd, [...configArgs, ...args], {
    scrubEnv: true,
    timeoutMs: GIT_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER_BYTES,
  });
  if (result.success) {
    return String(result.stdout || '');
  }
  const message = String(result.stderr || result.message || '').trim();
  if (message.includes('not a git repository')) {
    return '';
  }
  throw new Error(message || 'git command failed');
}

// SAFE_CONFIG_ARGS plus an override for every configured filter and diff driver
// key. Rejects (no context) when the config cannot be listed, a key cannot be
// overridden on the command line, or there are too many of them.
async function neutralizedConfigArgs(cwd) {
  const listing = await gitExec(['config', '--list', '--name-only'], cwd);
  const keys = [...new Set(listing.split(/\r?\n/).filter((key) => HELPER_CONFIG_KEY.test(key)))];
  if (keys.length > MAX_HELPER_CONFIG_KEYS || keys.some((key) => key.includes('='))) {
    throw new Error('git helper configuration cannot be neutralized');
  }
  const overrides = keys.flatMap((key) => (
    ['-c', /\.required$/i.test(key) ? `${key}=false` : `${key}=`]
  ));
  return [...SAFE_CONFIG_ARGS, ...overrides];
}

/**
 * Non-empty `git status --porcelain` (v1) lines with their leading status
 * column intact.
 *
 * @param {string} text
 * @returns {string[]}
 */
function porcelainLines(text) {
  return String(text || '').split(/\r?\n/).filter((line) => line.length > 0);
}

/**
 * "N staged, N unstaged, N untracked" for porcelain v1 lines (column X is the
 * index, column Y the worktree). A file both staged and edited again counts in
 * both. Returns '' when nothing applies.
 *
 * @param {string[]} lines
 * @returns {string}
 */
function summarizePorcelainStatus(lines) {
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  for (const line of lines) {
    if (line.startsWith('??')) { untracked += 1; continue; }
    if (/^[MADRCTU]/.test(line)) { staged += 1; }
    if (/^.[MADRCTU]/.test(line)) { unstaged += 1; }
  }
  const parts = [];
  if (staged) { parts.push(`${staged} staged`); }
  if (unstaged) { parts.push(`${unstaged} unstaged`); }
  if (untracked) { parts.push(`${untracked} untracked`); }
  return parts.join(', ');
}

/**
 * Retrieve a compact git workspace context string suitable for
 * injection as a system message in chat context assembly.
 *
 * Returns null if:
 * - workspaceRoot is falsy or not a git repo
 * - there are no meaningful changes to report
 *
 * @param {string} workspaceRoot - Absolute path to the workspace root.
 * @returns {Promise<string|null>}
 */
async function getGitContextForChat(workspaceRoot) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') {
    return null;
  }

  // Fast check: skip subprocess overhead for non-git workspaces.
  try {
    fs.accessSync(path.join(workspaceRoot, '.git'));
  } catch {
    return null;
  }

  let gitResults;
  try {
    const configArgs = await neutralizedConfigArgs(workspaceRoot);
    gitResults = await Promise.all([
      gitExec(['rev-parse', '--abbrev-ref', 'HEAD'], workspaceRoot, configArgs),
      gitExec(['status', '--porcelain', '--untracked-files=normal', ...SUBMODULE_ARGS], workspaceRoot, configArgs),
      gitExec(['diff', ...NO_HELPER_DIFF_ARGS, '--stat', 'HEAD'], workspaceRoot, configArgs),
      gitExec(['diff', ...NO_HELPER_DIFF_ARGS, 'HEAD'], workspaceRoot, configArgs),
    ]);
  } catch {
    return null;
  }

  // Porcelain status keeps its leading column: " M x" is unstaged, "M  x" is
  // staged. Trimming the whole output turned the first unstaged line into a
  // staged one (session review 2026-12-15), so only line endings come off it.
  const [rawBranch, rawStatus, rawDiffStat, rawDiffContent] = gitResults;
  const [branch, diffStat, diffContent] = [rawBranch, rawDiffStat, redactSensitivePatch(rawDiffContent)]
    .map((value) => value.trim());
  const statusLines = porcelainLines(rawStatus);

  if (!statusLines.length && !diffStat && !diffContent) {
    return null;
  }

  const sections = ['[Git workspace context]'];
  if (branch) {
    sections.push(`Branch: ${branch}`);
  }

  const workingTree = summarizePorcelainStatus(statusLines);
  if (workingTree) {
    sections.push(`Working tree: ${workingTree}`);
  }

  if (diffStat) {
    sections.push(`\nDiff summary:\n${diffStat}`);
  }

  if (diffContent) {
    const truncated = diffContent.length > MAX_DIFF_CHARS
      ? `${diffContent.slice(0, MAX_DIFF_CHARS)}\n... (diff truncated at ${MAX_DIFF_CHARS} chars)`
      : diffContent;
    sections.push(`\nDiff:\n${truncated}`);
  }

  return sections.join('\n');
}

module.exports = {
  getGitContextForChat,
  summarizePorcelainStatus,
  porcelainLines,
};
