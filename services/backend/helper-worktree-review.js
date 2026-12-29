'use strict';

// Row 257 Wave 4: what a writing helper changed in its worktree, and applying it to the project folder.
//
// `base` is the commit the worktree was made from. The helper's edits are everything between it and the worktree's
// files, commits included; untracked files count, ignored files and Jenny's own `.jenny` state do not. A merge writes
// the project's working tree only: no commit, no index change. It is decided whole before anything is written: a file
// the project still has as it was at `base` takes the helper's bytes, one changed on both sides is combined by
// `git merge-file`, and one conflict refuses everything. Each write first checks the project's file is still the one
// the decision was made on, and a failure part way puts back what was written. A merge is bound to what the owner was
// shown (JB-338): `digest` covers every file's name, state and bytes, and files the review could not show need their own yes.
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runGit, runGitStreamed } = require('../git-runner');
const { removeTree } = require('../fs-remove-no-follow');
const { createCheckoutGitExec, createReadOnlyGitExec } = require('../workspace-git-neutralize');
const { wroteIgnored } = require('./helper-typed-edits');
const { isSensitiveFilePath } = require('../tools/sensitive-paths');
const { MAX_DIFF_HUNKS, MAX_DIFF_LINES, MAX_DIFF_LINE_CHARS } = require('../tools/structured-diff');

// A read never takes the index lock: the owner's or the helper's own git may be at work there.
const GIT_CONFIG = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false'];
const LIST_BYTES = 4 * 1024 * 1024;
const DIFF_BYTES = 2 * 1024 * 1024;
const MAX_REVIEW_FILES = 200;
const MAX_NEW_FILE_CHARS = 2 * 1024 * 1024; // shown text of new files, all together
const MAX_MERGE_FILES = 500;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_MERGE_BYTES = 64 * 1024 * 1024;
const INDEX_BYTES = 64 * 1024 * 1024; // the whole index listing, to find submodules
const COMMIT_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const REGULAR_MODES = new Set(['000000', '100644', '100755']);
const RAW_RE = /^:(\d{6}) (\d{6}) ([0-9a-f]+) [0-9a-f]+ ([A-Z])\d*$/u;

class ReviewError extends Error {
  constructor(reason, extra = {}) { super(reason); this.reason = reason; this.extra = extra; }
}
const fail = (reason, extra) => { throw new ReviewError(reason, extra); };
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

// A relative path git named that may be read or written under a root. Never `.git`, never an escape.
function safeRelative(relative) {
  if (typeof relative !== 'string' || !relative || relative.length > 4096 || path.posix.isAbsolute(relative)
    || /[\0\r\n\\]/u.test(relative) || (process.platform === 'win32' && relative.includes(':'))) return null;
  const parts = relative.split('/');
  // Windows drops trailing dots and spaces, and `git~1` is the short name of `.git`.
  const names = parts.map(part => part.replace(/[. ]+$/u, '').toLowerCase());
  return parts.some((part, index) => part === '' || part === '.' || part === '..' || names[index] === ''
    || names[index] === '.git' || /^git~\d+$/u.test(names[index])) ? null : parts;
}
const isJennyState = relative => /^\.jenny(?:\/|$)/iu.test(relative);

// The absolute path of `relative` under `root`, refused when any existing parent folder is a link or junction.
async function resolveTarget(root, relative) {
  const parts = safeRelative(relative) || fail('unsafe_path', { path: String(relative).slice(0, 200) });
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    let stat;
    try { stat = await fsp.lstat(current); } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail('unsafe_path', { path: relative });
  }
  return path.join(root, ...parts);
}

// The bytes of a regular file, or null when there is none. A link or a folder in its place is refused.
async function readRegular(root, relative) {
  const target = await resolveTarget(root, relative);
  let stat;
  try { stat = await fsp.lstat(target); } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { target, bytes: null, mode: 0 };
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) fail('unsafe_path', { path: relative });
  if (stat.size > MAX_FILE_BYTES) fail('too_large', { path: relative });
  return { target, bytes: await fsp.readFile(target), mode: stat.mode & 0o777 };
}

const spawnGit = (root, args, { streamed = false, ...options } = {}) => (streamed ? runGitStreamed : runGit)(root,
  [...GIT_CONFIG, ...args], { scrubEnv: true, maxBuffer: LIST_BYTES, ...options });
// No program the repository's config names runs here (JB-426, JB-501). `hash-object` and `cat-file --filters` compare
// like with like for a merge, so they keep the one filter the worktree was checked out with: the owner's Git LFS.
// The project's own copy of a file under any other filter then reads as changed by the owner, and is combined or refused.
const readGit = createReadOnlyGitExec(spawnGit);
const filteredGit = createCheckoutGitExec(spawnGit);
const RUNNERS = { status: readGit, diff: readGit, 'hash-object': filteredGit, 'cat-file': filteredGit };

async function git(root, args, options = {}) {
  const run = RUNNERS[args[0]] || spawnGit;
  const result = await run(root, args, options);
  if (!result.success) fail('git_failed', { message: result.message });
  return result.stdout;
}

// `:<mode> <mode> <oid> <oid> <status>\0<path>\0` records. -> { changes, rest } (`rest`: the text after them).
function parseRaw(stdout) {
  const changes = [];
  let at = 0;
  while (stdout[at] === ':') {
    const head = stdout.indexOf('\0', at);
    const end = head < 0 ? -1 : stdout.indexOf('\0', head + 1);
    const match = end < 0 ? null : RAW_RE.exec(stdout.slice(at, head));
    if (!match) return { changes, rest: '', broken: true };
    changes.push({ path: stdout.slice(head + 1, end), baseMode: match[1], mode: match[2], baseOid: match[3],
      status: { A: 'created', D: 'deleted' }[match[4]] || 'modified' });
    at = end + 1;
  }
  return { changes, rest: stdout.slice(stdout[at] === '\0' ? at + 1 : at), broken: false };
}
const splitNul = stdout => stdout.split('\0').filter(Boolean);
const ours = change => !isJennyState(change.path);
const modeChanged = change => change.status === 'modified' && change.mode !== change.baseMode;

const checkBase = base => (COMMIT_RE.test(String(base || '')) ? base : fail('base_unknown'));
// Git never looks inside a submodule from here: see `dirtySubmodules`.
const RAW_ARGS = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--no-abbrev',
  '--ignore-submodules=dirty', '-z'];

async function untrackedOf(root) {
  return splitNul(await git(root, ['ls-files', '-z', '--others', '--exclude-standard'])).filter(name => !isJennyState(name))
    .map(name => ({ path: name, baseMode: '000000', mode: name.endsWith('/') ? '160000' : '100644', baseOid: '', status: 'created', untracked: true }));
}

const exists = at => fsp.lstat(at).then(() => true, error => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
  throw error;
});

// The checked-out submodules holding uncommitted files, which `diff` above does not list. Each is asked under its own
// neutralized config. Without this those files would read as no edit and go with the worktree.
async function dirtySubmodules(root, listed) {
  const known = new Set(listed.map(change => change.path));
  const found = [];
  for (const record of splitNul(await git(root, ['ls-files', '-z', '--stage'], { maxBuffer: INDEX_BYTES }))) {
    const [, oid, name] = /^160000 ([0-9a-f]+) \d\t(.+)$/su.exec(record) || [];
    if (!name || known.has(name)) continue;
    known.add(name);
    const at = await resolveTarget(root, name);
    if (!await exists(path.join(at, '.git'))) continue;
    const status = await git(at, ['status', '--porcelain', '--untracked-files=normal']);
    if (status === '' && !(await dirtySubmodules(at, [])).length) continue;
    found.push({ path: name, baseMode: '160000', mode: '160000', baseOid: oid, status: 'modified' });
  }
  return found;
}

async function trackedChanges(root, base) {
  checkBase(base);
  const tracked = parseRaw(await git(root, [...RAW_ARGS, '--raw', base, '--']));
  if (tracked.broken) fail('git_failed');
  return [...tracked.changes, ...await dirtySubmodules(root, tracked.changes)];
}
/** Every file that differs from `base` in the worktree: `{ path, status, baseMode, mode, baseOid }`. */
const listChanges = async (root, base) => [...(await trackedChanges(root, base)).filter(ours), ...await untrackedOf(root)];

const ignoredOf = async root => splitNul(await git(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']))
  .filter(name => !isJennyState(name));

/**
 * `{ changed, files, commits, ignored }`: whether anything would be lost with the worktree. Ignored files alone are what
 * its commands left behind, unless the helper wrote one itself or that is not known (row 286, D5).
 */
async function inspectWorktree(root, base) {
  const tracked = await trackedChanges(root, base);
  const files = tracked.filter(ours).length + (await untrackedOf(root)).length;
  const commits = Number.parseInt(await git(root, ['rev-list', '--count', `${base}..HEAD`]), 10) || 0;
  const ignored = await ignoredOf(root);
  // JB-345: a tracked file under `.jenny` is the project's own. A merge leaves it behind, so the owner is told first.
  return { changed: tracked.length > 0 || files > 0 || commits > 0 || wroteIgnored(root, ignored), files, commits, ignored: ignored.length };
}

/** Whether `branch` is what is checked out in this worktree. */
const onBranch = async (root, branch) => (await git(root, ['rev-parse', '--symbolic-full-name', 'HEAD'])).trim() === `refs/heads/${branch}`;

/**
 * What a copy on `branch` holds, for the owner who may delete it: `{ files, ignored, digest }`, or null when something
 * else is checked out there. `files` is null for a change without a file. The digest moves when any of it does.
 */
async function copyState(root, branch, base) {
  const [head, ref] = (await git(root, ['rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD'])).trim().split('\n');
  if (ref?.trim() !== `refs/heads/${branch}`) return null;
  const tracked = await trackedChanges(root, base);
  const changes = [...tracked, ...await untrackedOf(root)];
  const ignored = await ignoredOf(root);
  // The change time too: a program can put a file's size and modification time back, not that one (JB-598).
  const stamp = async name => fsp.lstat(path.join(root, name), { bigint: true })
    .then(at => `${at.ino}:${at.size}:${at.mtimeNs}:${at.ctimeNs}`, () => 'gone');
  const parts = await Promise.all([...changes.map(async item => [item.path, item.status, item.mode, await stamp(item.path)]),
    ...ignored.map(async name => [name, 'ignored', '', await stamp(name)])]);
  const files = changes.filter(ours).length;
  const other = tracked.length > 0 || head.trim() !== base;
  return { files: files || (other ? null : 0), ignored: ignored.length, digest: sha256(JSON.stringify([head.trim(), parts])) };
}

// ---------- review ----------

function hunksOf(section) {
  const hunks = [];
  let hunk = null;
  let lines = 0;
  let additions = 0;
  let deletions = 0;
  let truncated = false;
  for (const line of section.split('\n')) {
    const head = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
    if (head) {
      hunk = { old_start: Number(head[1]), old_lines: Number(head[2] ?? 1), new_start: Number(head[3]),
        new_lines: Number(head[4] ?? 1), lines: [] };
      if (hunks.length < MAX_DIFF_HUNKS && lines < MAX_DIFF_LINES) hunks.push(hunk); else truncated = true;
      continue;
    }
    if (!hunk || !/^[ +\-\\]/u.test(line)) continue;
    if (line[0] === '+') additions += 1;
    if (line[0] === '-') deletions += 1;
    if (hunks.at(-1) !== hunk || lines >= MAX_DIFF_LINES) { truncated = true; continue; }
    if (line.length > MAX_DIFF_LINE_CHARS) truncated = true;
    hunk.lines.push(line.replace(/\r$/u, '').slice(0, MAX_DIFF_LINE_CHARS));
    lines += 1;
  }
  return { hunks, additions, deletions, truncated };
}

function addedHunk(text) {
  const lines = text.replace(/\r\n?/gu, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const shown = lines.slice(0, MAX_DIFF_LINES).map(line => `+${line.slice(0, MAX_DIFF_LINE_CHARS)}`);
  return { hunks: shown.length ? [{ old_start: 0, old_lines: 0, new_start: 1, new_lines: shown.length, lines: shown }] : [],
    additions: lines.length, deletions: 0,
    truncated: shown.length < lines.length || lines.some(line => line.length > MAX_DIFF_LINE_CHARS) };
}

function decodeText(bytes) {
  if (bytes.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return null; }
}

/** The worktree's edits as structured diffs, at most 200 files. A credential file is listed without its text. `ignored` counts
    files Git ignores: they are no edits and go with the worktree, like the tracked `.jenny` files `jennyFiles` counts.
    `changes` is the plain list, for the merge; `left` says the helper may have written such a file itself. */
async function reviewWorktree(root, base) {
  checkBase(base);
  const streamed = await readGit(root, [...RAW_ARGS, '--patch-with-raw', '-U3', base, '--'],
    { streamed: true, maxOutputBytes: DIFF_BYTES });
  if (!streamed.success) fail('git_failed', { message: streamed.message });
  const { changes: diffed, rest, broken } = parseRaw(streamed.stdout);
  // A dirty submodule has no patch section: it is listed last, as shown in part.
  const changes = [...diffed, ...await dirtySubmodules(root, diffed)];
  // Only a line feed ends a line of git's own: a file's text may hold a lone CR or U+2028 before these words.
  const sections = rest.split(/(?:^|(?<=\n))(?=diff --git )/u).filter(section => section.startsWith('diff --git '));
  // A file that git shows in two sections (now a link) would shift the rest: then none counts as shown.
  const shifted = !streamed.truncated && sections.length !== diffed.length;
  const files = [];
  const describe = (change, body) => {
    const hidden = isSensitiveFilePath(change.path);
    files.push({ path: change.path, status: change.status, hidden, binary: !hidden && body.binary === true,
      additions: hidden ? 0 : body.additions, deletions: hidden ? 0 : body.deletions,
      hunks: hidden ? [] : body.hunks, truncated: !hidden && body.truncated === true });
  };
  changes.forEach((change, index) => {
    if (!ours(change) || files.length >= MAX_REVIEW_FILES) return;
    const section = sections[index];
    const parsed = section === undefined ? { hunks: [], additions: 0, deletions: 0, truncated: true } : hunksOf(section);
    const cut = streamed.truncated && index >= sections.length - 1;
    describe(change, { ...parsed, truncated: parsed.truncated || cut || shifted, binary: /^Binary files .* differ$/mu.test(section || '') });
  });
  const untracked = await untrackedOf(root);
  let shown = 0;
  for (const change of untracked) {
    if (files.length >= MAX_REVIEW_FILES) break;
    if (shown >= MAX_NEW_FILE_CHARS) { describe(change, { hunks: [], additions: 0, deletions: 0, truncated: true }); continue; }
    let text = null;
    try { text = isSensitiveFilePath(change.path) ? null : decodeText((await readRegular(root, change.path)).bytes || Buffer.alloc(0)); }
    catch (error) { if (!(error instanceof ReviewError)) throw error; }
    shown += text?.length || 0;
    describe(change, text === null ? { hunks: [], additions: 0, deletions: 0, binary: true } : addedHunk(text));
  }
  const all = broken ? await listChanges(root, base) : [...changes.filter(ours), ...untracked];
  const ignored = await ignoredOf(root);
  const jennyFiles = changes.filter(change => !ours(change)).length;
  return { files, total: all.length, truncated: broken || files.length < all.length, ignored: ignored.length, jennyFiles,
    changes: all, left: jennyFiles > 0 || wroteIgnored(root, ignored) };
}

// ---------- merge ----------

// The files' object ids as git would store them now (its own line-ending and clean rules apply).
async function objectIds(root, relatives) {
  if (!relatives.length) return new Map();
  const ids = (await git(root, ['hash-object', '--stdin-paths'], { input: `${relatives.join('\n')}\n` })).split('\n').filter(Boolean);
  if (ids.length !== relatives.length) fail('git_failed');
  return new Map(relatives.map((name, index) => [name, ids[index]]));
}

async function combine(projectRoot, scratch, change, mine, theirs) {
  const baseText = await git(projectRoot, ['cat-file', '--filters', `--path=${change.path}`, change.baseOid], { maxBuffer: MAX_FILE_BYTES + 1024 });
  if (baseText.includes('\uFFFD') || [mine, theirs].some(bytes => decodeText(bytes) === null) || baseText.includes('\0')) return null;
  const names = ['project', 'base', 'helper'].map(name => path.join(scratch, name));
  await Promise.all([fsp.writeFile(names[0], mine), fsp.writeFile(names[1], baseText), fsp.writeFile(names[2], theirs)]);
  // Rewrites the first file; exits 0 only when both sides combine without a conflict.
  const merged = await runGit(scratch, ['merge-file', '--quiet', ...names], { scrubEnv: true });
  return merged.success ? fsp.readFile(names[0]) : null;
}

// Git keeps one permission, whether a file may be run. A change of it is applied where the file system has it.
function modeFor(change, projectMode) {
  if (!modeChanged(change)) return change.mode === '100755' ? 0o755 : (projectMode || 0o644);
  return change.mode === '100755' ? (projectMode || 0o644) | 0o111 : (projectMode || 0o644) & ~0o111;
}

// What the owner is asked about: every changed file by name, state and bytes.
const digestOf = rows => sha256(JSON.stringify(rows.map(({ change, after }) => [change.path, change.status, change.mode,
  after === null ? '' : sha256(after)]).sort((a, b) => (a[0] < b[0] ? -1 : 1))));
// What a review could not show: credential files, files shown in part or not as text, and files past its limit.
// `left`: files of its own the merge leaves out, which go with the worktree.
const unseenOf = ({ files, total, left }) => ({ hidden: files.filter(file => file.hidden).map(file => file.path),
  partial: files.filter(file => file.binary || file.truncated).map(file => file.path), unlisted: total - files.length, left });

// What to write for each change: `{ change, target, before, after }` (`after` null deletes), plus what the project
// itself changed since `base` and what cannot be combined.
async function planMerge(projectRoot, root, changes) {
  if (changes.length > MAX_MERGE_FILES) fail('too_many_files', { count: changes.length });
  const unsupported = changes.filter(change => !REGULAR_MODES.has(change.mode) || !REGULAR_MODES.has(change.baseMode));
  if (unsupported.length) fail('unsupported_file', { path: unsupported[0].path });
  const rows = [];
  let bytes = 0;
  for (const change of changes) {
    const project = await readRegular(projectRoot, change.path);
    const helper = change.status === 'deleted' ? { bytes: null, mode: 0 } : await readRegular(root, change.path);
    if (change.status !== 'deleted' && helper.bytes === null) fail('worktree_changed', { path: change.path });
    bytes += (project.bytes?.length || 0) + (helper.bytes?.length || 0);
    if (bytes > MAX_MERGE_BYTES) fail('too_large', { path: change.path });
    rows.push({ change, target: project.target, before: project.bytes, after: helper.bytes,
      mode: modeFor(change, project.mode), beforeMode: project.mode });
  }
  const ids = await objectIds(projectRoot, rows.filter(row => row.before !== null).map(row => row.change.path));
  const diverged = [];
  const conflicts = [];
  const writes = [];
  let notApplied = 0; // only the run permission changed, and Windows has none
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'jenny-helper-merge-'));
  try {
    for (const row of rows) {
      const { change, before, after } = row;
      const same = before === null ? after === null : after !== null && before.equals(after);
      const remode = modeChanged(change) && before !== null && process.platform !== 'win32' && row.mode !== row.beforeMode;
      if (same) {
        if (remode) writes.push(row);
        else if (modeChanged(change) && process.platform === 'win32') notApplied += 1;
        continue;
      }
      const untouched = change.status === 'created' ? before === null : before !== null && ids.get(change.path) === change.baseOid;
      if (untouched) { writes.push(row); continue; }
      diverged.push(change.path);
      const both = change.status === 'modified' && before !== null;
      const merged = both ? await combine(projectRoot, scratch, change, before, after) : null;
      if (merged === null) conflicts.push(change.path);
      else if (remode || !merged.equals(before)) writes.push({ ...row, after: merged });
    }
  } finally {
    await removeTree(scratch).catch(() => {});
  }
  return { writes, diverged, conflicts, files: changes.length - notApplied, digest: digestOf(rows) };
}

// One file: written beside its target, then renamed over it, only while the project still holds `expected`.
async function replaceFile(projectRoot, { change, before, after, mode }, onWriting) {
  const { target, bytes } = await readRegular(projectRoot, change.path);
  const unchanged = before === null ? bytes === null : bytes !== null && sha256(bytes) === sha256(before);
  if (!unchanged) fail('project_changed', { path: change.path });
  if (after === null) { onWriting(); await fsp.unlink(target); return; }
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const temporary = path.join(path.dirname(target), `.jenny-merge-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await fsp.writeFile(temporary, after, { mode, flag: 'wx' });
    onWriting();
    await fsp.rename(temporary, target);
  } finally {
    await fsp.unlink(temporary).catch(() => {}); // already renamed on success
  }
}

async function restore(projectRoot, written) {
  const failed = [];
  for (const row of written.reverse()) {
    try {
      const target = await resolveTarget(projectRoot, row.change.path);
      if (row.before === null) await fsp.unlink(target).catch(error => { if (error.code !== 'ENOENT') throw error; });
      else {
        await fsp.writeFile(target, row.before);
        if (row.beforeMode !== row.mode) await fsp.chmod(target, row.beforeMode);
      }
    } catch { failed.push(row.change.path); }
  }
  return failed;
}

/** `{ files, diverged, conflicts, digest, unseen }` of a merge of what `reviewWorktree` returned, not made. */
async function previewMerge(projectRoot, root, review) {
  const { diverged, conflicts, files, digest } = await planMerge(projectRoot, root, review.changes);
  return { files, diverged, conflicts, digest, unseen: unseenOf(review) };
}

/** Applies the worktree's edits to the project folder, all of them or none, and only as they were reviewed (`digest`). */
async function mergeWorktree(projectRoot, root, base, { digest, acceptUnseen = false } = {}) {
  const review = await reviewWorktree(root, base);
  const { writes, diverged, conflicts, files, digest: now } = await planMerge(projectRoot, root, review.changes);
  if (digest !== now) fail('review_outdated');
  const { hidden, partial, unlisted, left } = unseenOf(review);
  if (!acceptUnseen && (hidden.length || partial.length || unlisted || left)) fail('unseen_files');
  if (conflicts.length) fail('conflict', { conflicts, diverged });
  const written = [];
  try {
    for (const row of writes) await replaceFile(projectRoot, row, () => written.push(row));
  } catch (error) {
    const unrestored = await restore(projectRoot, written);
    if (unrestored.length) fail('restore_failed', { paths: unrestored });
    if (error instanceof ReviewError) throw error;
    fail('write_failed', { message: String(error?.code || 'error') });
  }
  return { files, written: writes.length, paths: writes.map(row => row.change.path), diverged };
}

module.exports = { COMMIT_RE, ReviewError, copyState, git, inspectWorktree, listChanges, mergeWorktree, onBranch, previewMerge, reviewWorktree };
