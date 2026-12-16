'use strict';

// A whole-folder import into a shared project (row 225, the team project import plan). The member's
// folder is only read. `planImport(root)` reads it two ways and answers both: with the leave-out choice on (what
// Git does not ignore when the folder is in a Git work tree and Git answers, less a fixed list of dependency and
// build folders either way) and off (everything). The sensitive names (E69) are left out either way and named.
// `partsOf` splits the chosen list into uploads the host takes (2,000 files, 512 MiB, a 900 KiB begin), and
// `runImport` sends them in order as one transfer: the first as a new folder, every later one as a merge upload.
// Nothing here logs a path or a name.

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const {
  LIMITS, TransferEnd, createCollisionSet, folderNameAllowed, isCount, pathAllowed, sensitiveFolder, sensitiveName,
} = require('./transfer-common');
const { runUpload, walkFolder } = require('./transfer-upload');

// Folders left out with the choice on, Git or not: dependencies and build output, by name, at any depth.
const FALLBACK_NAMES = Object.freeze(['node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target', '.next', '.cache']);
const FALLBACK = new Set(FALLBACK_NAMES);
const LEFT_OUT_NAMES = 8;
// A begin command's body is at most 1 MiB; an entry costs its path, a 64-character hash and about 40 bytes around them.
const BEGIN_BYTES = 900 * 1024;
const ENTRY_OVERHEAD = 110;
// The most files a plan keeps in memory (the Large storage preset's project size); more are counted, not kept.
const KEEP_FILES = 50_000;
const GIT_TIMEOUT_MS = 30_000;
const GIT_OUTPUT_BYTES = 64 * 1024 * 1024;

const refuse = (reason, extra = {}) => ({ ok: false, reason, ...extra });

/** What Git would keep under `root` ('/'-separated, relative to it), or null when Git cannot say. */
function gitKept(root, run = execFile) {
  return new Promise((resolve) => {
    try {
      run('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
        { timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_OUTPUT_BYTES, windowsHide: true, encoding: 'utf8' },
        (error, stdout) => resolve(error ? null : String(stdout || '').split('\0').filter(Boolean)));
    } catch {
      resolve(null);
    }
  });
}

// One way of reading the folder: the files kept (up to KEEP_FILES), the count and bytes of all of them, and why it
// cannot be imported, if it cannot. `caps`: { files, bytes } a project may hold.
function createChoice(caps) {
  const set = createCollisionSet();
  const choice = { files: [], count: 0, bytes: 0, reason: null };
  const fail = (reason) => { if (choice.reason === null) choice.reason = reason; };
  return {
    add(relative, abs, size) {
      choice.count += 1;
      if (isCount(size)) choice.bytes += size;
      if (!pathAllowed(relative)) return fail('team_project_path_invalid');
      if (!isCount(size) || size > LIMITS.maxFileBytes) return fail('team_upload_size_limit');
      if (!set.add(relative)) return fail('team_upload_manifest_invalid');
      if (choice.files.length < KEEP_FILES) choice.files.push({ path: relative, abs, size });
      return undefined;
    },
    end(truncated = false) {
      if (truncated || choice.count > caps.files) choice.reason = 'team_import_file_limit';
      else if (choice.bytes > caps.bytes) choice.reason = 'team_import_size_limit';
      else if (choice.count === 0) fail('team_upload_empty');
      choice.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      return choice;
    },
  };
}

// A dependency or build folder the choice-on reading leaves out, Git or not, besides the sensitive ones.
const leftOutDir = (name, carried) => sensitiveFolder(name, carried) || FALLBACK.has(name.toLowerCase());

/**
 * What Git listed (`kept`: '/'-separated names under `root`), as the choice-on reading takes it: no sensitive name, none
 * under a dependency or build folder, and only a file every folder on whose way is a real folder (never through a link, as
 * the walk). Calls `onFile(name, abs, stat)` for each, in order; `signal` ends it early. Shared by `planImport` and the
 * linked folder's quick check, so both read one rule.
 */
async function eachGitKept(root, kept, { carried, onFile, signal = null }) {
  const real = new Map([[root, true]]);
  const realDir = async (dir) => {
    if (real.has(dir)) return real.get(dir);
    let ok = false;
    try { ok = (await fs.promises.lstat(dir)).isDirectory() && await realDir(path.dirname(dir)); } catch { /* gone */ }
    real.set(dir, ok);
    return ok;
  };
  for (const name of kept) {
    if (signal?.aborted) return;
    if (sensitiveName(name, carried) !== null) continue;
    // Owner D2: the dependency and build folders go too, whether or not a .gitignore names them.
    if (name.split('/').slice(0, -1).some((part) => FALLBACK.has(part.toLowerCase()))) continue;
    const abs = path.join(root, ...name.split('/'));
    let stat = null;
    try { stat = await realDir(path.dirname(abs)) ? await fs.promises.lstat(abs) : null; } catch { /* listed by Git, gone from disk */ }
    if (stat?.isFile()) onFile(name, abs, stat);
  }
}

/**
 * The picked folder read both ways: { ok: true, folderName, git, on, off, leftOut, links, unreadable } where `on` and
 * `off` are { files, count, bytes, reason } (reason null when that choice can be imported), or a refusal for a folder
 * whose own name cannot be a project folder. `carried`: the fold keys of the sensitive names this project carries (row 225
 * wave 4), which are then files like any other. deps: { caps, git(root), walk } (test seams).
 */
async function planImport(root, { caps = { files: LIMITS.standardFiles, bytes: LIMITS.projectBytes }, git = gitKept, walk = walkFolder, carried } = {}) {
  const folderName = path.basename(root);
  if (!folderNameAllowed(folderName)) return refuse('team_project_path_invalid');
  if (sensitiveFolder(folderName)) return refuse('team_project_path_invalid', { name: folderName });
  const leftOut = new Set();
  const leave = (name) => { if (leftOut.size < LEFT_OUT_NAMES) leftOut.add(name); return true; };
  const slashed = (relative) => relative.split(path.sep).join('/');

  const off = createChoice(caps);
  const totals = await walk(root, { limit: LIMITS.walkEntries, skipDir: (name) => sensitiveFolder(name, carried) && leave(name),
    onFile: (relative, abs, size) => {
      const name = slashed(relative);
      const sensitive = sensitiveName(name, carried);
      if (sensitive !== null) return leave(sensitive);
      off.add(name, abs, size);
      return true;
    } });

  const on = createChoice(caps);
  const kept = await git(root);
  let onTruncated = false;
  if (kept !== null) {
    await eachGitKept(root, kept, { carried, onFile: (name, abs, stat) => on.add(name, abs, stat.size) });
  } else {
    const walked = await walk(root, { limit: LIMITS.walkEntries, skipDir: (name) => leftOutDir(name, carried),
      onFile: (relative, abs, size) => {
        const name = slashed(relative);
        if (sensitiveName(name, carried) === null) on.add(name, abs, size);
        return true;
      } });
    onTruncated = walked.truncated;
  }
  return { ok: true, folderName, git: kept !== null, on: on.end(onTruncated), off: off.end(totals.truncated),
    leftOut: [...leftOut].sort(), links: totals.links, unreadable: totals.unreadable };
}

/** The sorted files as uploads the host takes: [{ files, bytes }], each within the begin's file, byte and body caps. */
function partsOf(files) {
  const parts = [];
  let current = null;
  let body = 0;
  for (const file of files) {
    const cost = Buffer.byteLength(file.path, 'utf8') + ENTRY_OVERHEAD;
    if (current === null || current.files.length >= LIMITS.beginFiles || current.bytes + file.size > LIMITS.maxUploadBytes
      || body + cost > BEGIN_BYTES) {
      current = { files: [], bytes: 0 };
      parts.push(current);
      body = 0;
    }
    current.files.push(file);
    current.bytes += file.size;
    body += cost;
  }
  return parts;
}

/**
 * Sends a chosen plan as one transfer. deps: runUpload's (manager, projectId, signal, progress, waitReconnect,
 * stopped) plus { folderName, files, bytes, leftOut, links, unreadable, discard(uploadId), upload } (`upload` is a
 * test seam for runUpload). Progress counts span every part. A part that fails ends the import with its reason; what
 * earlier parts placed stays on the team. `mergeAll` (an update's new files) sends every part as a merge. Resolves { ok: true, files, bytes, left_out, parts }.
 */
async function runImport({ folderName, files, bytes, leftOut = [], links = 0, unreadable = 0, progress, discard = async () => {},
  upload = runUpload, mergeAll = false, ...deps }) {
  const parts = partsOf(files);
  const done = { files: 0, bytes: 0 };
  const overall = { files_total: files.length, bytes_total: bytes, parts: parts.length, imported: true };
  for (const [index, part] of parts.entries()) {
    if (deps.signal.aborted) throw new TransferEnd('aborted');
    const plan = { folderName, files: part.files, bytes: part.bytes, links, unreadable, leftOut, merge: mergeAll || index > 0 };
    const report = (fields, force) => progress({ ...fields, ...overall, part: index + 1,
      ...(isCount(fields.files_done) ? { files_done: done.files + fields.files_done } : {}),
      ...(isCount(fields.bytes_done) ? { bytes_done: done.bytes + fields.bytes_done } : {}) }, force);
    try {
      await upload({ ...deps, plan, progress: report });
    } catch (error) {
      // Anything but a commit that answered leaves this part's staged upload to discard.
      if (plan.uploadId && !plan.committed) await discard(plan.uploadId).catch(() => {});
      if (error instanceof TransferEnd && error.reason !== 'aborted') error.placed = { files: done.files, bytes: done.bytes };
      if (error && typeof error === 'object' && (done.files > 0 || plan.committed)) error.landed = true; // a part is on the team
      throw error;
    }
    done.files += part.files.length;
    done.bytes += part.bytes;
  }
  return { ok: true, files: files.length, bytes, left_out: leftOut, parts: parts.length, imported: true };
}

module.exports = { FALLBACK_NAMES, eachGitKept, gitKept, leftOutDir, partsOf, planImport, runImport };
