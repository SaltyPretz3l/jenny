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
const { foldKey } = require('../../server/team/transfer-manifest');

// Folders left out with the choice on, Git or not: dependencies and build output, by name, at any depth.
const FALLBACK_NAMES = Object.freeze(['node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target', '.next', '.cache']);
const FALLBACK = new Set(FALLBACK_NAMES);
const LEFT_OUT_NAMES = 8;
// A begin command's body is at most 1 MiB; an entry costs its path, a 64-character hash and about 40 bytes around them.
const BEGIN_BYTES = 900 * 1024;
const ENTRY_OVERHEAD = 110;
// The most files one import or update may send (the Large storage preset's project size) when the host names no cap. A top
// folder with more than the cap can never go: its files are counted, not kept, and the other folders stay complete.
const KEEP_FILES = 50_000;
// The top folders a preview lists one by one, each with a tick; what is over that goes along with no tick of its own.
const PARTS_MAX = 100;
const GIT_TIMEOUT_MS = 30_000;
const GIT_OUTPUT_BYTES = 64 * 1024 * 1024;
// The folder may come from anyone: its own config must not start a program when Git reads it (JB-376).
const GIT_SAFE_CONFIG = ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`];

const refuse = (reason, extra = {}) => ({ ok: false, reason, ...extra });

/** What Git would keep under `root` ('/'-separated, relative to it), or null when Git cannot say. */
function gitKept(root, run = execFile) {
  return new Promise((resolve) => {
    try {
      run('git', [...GIT_SAFE_CONFIG, '-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
        { timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_OUTPUT_BYTES, windowsHide: true, encoding: 'utf8' },
        (error, stdout) => resolve(error ? null : String(stdout || '').split('\0').filter(Boolean)));
    } catch {
      resolve(null);
    }
  });
}

/** The top folder of a '/'-separated name, '' for a file at the top. */
const topOf = (relative) => (relative.includes('/') ? relative.slice(0, relative.indexOf('/')) : '');

/** Whether a top folder is one of `skip`: a name that changed only its letter case is still the folder that was left out. */
function skipper(skip) {
  const keys = new Set((skip || []).map(foldKey));
  return (name) => keys.has(foldKey(name));
}

// One way of reading the folder: the files kept, the count and bytes of all of them, and why it
// cannot be imported, if it cannot. `caps`: { files, bytes } a project may hold.
function createChoice(caps) {
  const set = createCollisionSet();
  // `parts`: top folder ('' for the files at the top) -> { count, bytes, reason }. `truncated`: there is more than was read.
  const most = Math.min(caps.files, KEEP_FILES);
  const choice = { files: [], count: 0, bytes: 0, reason: null, parts: new Map(), truncated: false };
  const fail = (reason, part = null) => {
    if (part && part.reason === null) part.reason = reason;
    if (choice.reason === null) choice.reason = reason;
  };
  return {
    add(relative, abs, size) {
      const top = topOf(relative);
      const part = choice.parts.get(top) || { count: 0, bytes: 0, reason: null, files: [] };
      choice.parts.set(top, part);
      for (const total of [choice, part]) {
        total.count += 1;
        if (isCount(size)) total.bytes += size;
      }
      if (part.count > most) part.files = null;
      if (!pathAllowed(relative)) return fail('team_project_path_invalid', part);
      if (!isCount(size) || size > LIMITS.maxFileBytes) return fail('team_upload_size_limit', part);
      if (!set.add(relative)) return fail('team_upload_manifest_invalid', part);
      if (part.files) part.files.push({ path: relative, abs, size });
      return undefined;
    },
    end(truncated = false) {
      choice.truncated = truncated;
      if (truncated || choice.count > caps.files) choice.reason = 'team_import_file_limit';
      else if (choice.bytes > caps.bytes) choice.reason = 'team_import_size_limit';
      else if (choice.count === 0) fail('team_upload_empty');
      for (const part of choice.parts.values()) {
        for (const file of part.files || []) choice.files.push(file);
        delete part.files;
      }
      choice.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      return choice;
    },
  };
}

/**
 * A choice less the top folders in `skip` ('' for the files at the top): { files, count, bytes, reason }, the reason worked
 * out again for what is left. A list that was cut short is refused, so nothing is ever sent in part without a word.
 */
function chosen(choice, skip = [], caps = null) {
  const skipped = skipper(skip);
  const left = [...choice.parts].filter(([name]) => !skipped(name)).map(([, part]) => part);
  const files = choice.files.filter((file) => !skipped(topOf(file.path)));
  const count = left.reduce((sum, part) => sum + part.count, 0);
  const bytes = left.reduce((sum, part) => sum + part.bytes, 0);
  let reason = left.find((part) => part.reason !== null)?.reason ?? null;
  if (choice.truncated || count > (caps?.files ?? KEEP_FILES)) reason = 'team_import_file_limit';
  else if (caps && bytes > caps.bytes) reason = 'team_import_size_limit';
  else if (count === 0) reason = 'team_upload_empty';
  else if (reason === null && files.length < count) reason = 'team_import_file_limit';
  return { files, count, bytes, reason };
}

/** What the preview lists of a choice: { parts: [{ name, files, bytes, reason? }], more: { parts, files, bytes } | null }, folders by name, the top files last. What `first` lists comes first, so a
 * folder with a tick in one choice keeps it in the other. */
function partFacts(choice, first = null) {
  const facts = ([name, part]) => ({ name, files: part.count, bytes: part.bytes, ...(part.reason === null ? {} : { reason: part.reason }) });
  const has = (name) => (first?.parts.has(name) ? 0 : 1);
  const all = [...choice.parts].filter(([name]) => name !== '').sort(([a], [b]) => has(a) - has(b) || a.localeCompare(b));
  const top = choice.parts.has('') ? [facts(['', choice.parts.get('')])] : [];
  const rest = all.slice(PARTS_MAX).map(facts);
  const listed = all.slice(0, PARTS_MAX).sort(([a], [b]) => a.localeCompare(b)).map(facts);
  const sum = (key) => rest.reduce((total, part) => total + part[key], 0);
  return { parts: [...listed, ...top], more: rest.length ? { parts: rest.length, files: sum('files'), bytes: sum('bytes') } : null };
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
 * `off` are { files, count, bytes, reason, parts, truncated } (reason null when all of that choice can be imported), or a refusal for a folder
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
    leftOut: [...leftOut].sort(), caps, links: totals.links, unreadable: totals.unreadable };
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

module.exports = { FALLBACK_NAMES, PARTS_MAX, chosen, eachGitKept, gitKept, leftOutDir, partFacts, partsOf, planImport, runImport, skipper, topOf };
