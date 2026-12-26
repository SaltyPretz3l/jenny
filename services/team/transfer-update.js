'use strict';

// "Update from my folder" for a project imported from a folder on this PC (row 225 wave 2, owner decisions D1, P3,
// P4). One way only: the member's folder is read, never written, and nothing on the team is ever deleted.
//
// `planUpdate` reads the folder as the import did (same leave-out choice), reads the project's manifest, hashes the
// local files and sorts each one against the team's copy and the base (the hashes last sent):
//   add          not on the team: goes up by merge upload;
//   replace      changed here, the team's copy still the base: goes up by the one-file route with the team's hash as
//                the precondition, so a change that lands meanwhile is refused, never overwritten;
//   teamChanged  changed on the team only: left alone;
//   conflict     changed on both sides, or on the team with no base to compare: left alone;
//   gone         in the base and on the team, no longer in the folder: left on the team.
// `runUpdate` sends the adds, then at most REPLACE_MAX replacements (the host keeps the old version of each in
// Changes), and answers the base to keep. A base entry is { sha256, size, mtime_ms } (project-links.js). Row 256: the plan
// also names the first PATH_LIST paths of each bucket and, given the host's caps, the room the project has after it.
// Nothing here logs a path.

const fs = require('node:fs');

const { ownDirectory } = require('../../server/team/file-checks');
const { foldKey } = require('../../server/team/transfer-manifest');
const { LIMITS: COLLAB } = require('../../server/team/collab-contract');
const { singleFileTimeoutMs } = require('./http-client');
const { failureAnswer, isFailureAnswer } = require('./team-errors');
const { TransferEnd, liveLink } = require('./transfer-common');
const { readManifest } = require('./transfer-download');
const { chosen, planImport, runImport } = require('./transfer-import');
const { hashFile } = require('./transfer-upload');

const REPLACE_MAX = 500;
const PATH_LIST = 50;
const NO_CAPS = Object.freeze({ files: Number.MAX_SAFE_INTEGER, bytes: Number.MAX_SAFE_INTEGER });

const refuse = (reason) => ({ ok: false, reason });
// A base entry for a file as it was read (hashed) now.
const entryOf = (file) => ({ sha256: file.sha256, size: file.size, mtime_ms: Number.isFinite(file.mtimeMs) ? file.mtimeMs : null });

// How many of `paths` (project-relative) lie in a protected path: the path itself or anything under it, compared folded.
function protectedCount(paths, protectedPaths) {
  const keys = (Array.isArray(protectedPaths) ? protectedPaths : []).filter((entry) => typeof entry === 'string' && entry !== '')
    .map((entry) => foldKey(entry.replace(/\/+$/u, '')));
  if (keys.length === 0) return 0;
  return paths.filter((name) => { const key = foldKey(name); return keys.some((entry) => key === entry || key.startsWith(`${entry}/`)); }).length;
}

/**
 * deps: { manager, projectId, link: { path, folder, leave_out, skip }, base: Map(path -> { sha256, size, mtime_ms }), signal,
 * protectedPaths, caps: { files, bytes } | null, plan, manifest } (`plan` and `manifest` are test seams for planImport and
 * readManifest). Answers { ok: true, add, replace, later, teamChanged, conflict, gone, same, protectedFiles, base, paths,
 * room } with `add` and `replace` as file lists ({ path, abs, size, sha256 }; a replacement also `expected`), `paths` as
 * the first PATH_LIST paths of each bucket ({ add, replace, team, conflict, gone }) and `room` as the project's totals after
 * the update with the caps (absent without caps), or a refusal.
 */
async function planUpdate({ manager, projectId, link, base, signal, protectedPaths = [], caps = null, plan = planImport, manifest = readManifest, carried }) {
  if (!ownDirectory(link.path)) return refuse('team_link_folder_missing');
  const planned = await plan(link.path, { caps: NO_CAPS, carried }).catch(() => null);
  if (!planned || !planned.ok || planned.folderName !== link.folder) return refuse(planned && !planned.ok ? planned.reason : 'team_link_folder_missing');
  const choice = chosen(link.leave_out ? planned.on : planned.off, link.skip);
  if (choice.reason !== null && choice.reason !== 'team_upload_empty') return refuse(choice.reason);

  const pages = await manifest(manager, { project_id: projectId }, signal);
  if (pages.some((page) => page.capped)) return refuse('team_update_listing_capped');
  const prefix = `${link.folder}/`;
  const team = new Map(); // fold key of the path under the folder -> { path, sha256 }
  for (const page of pages) {
    for (const entry of page.entries) {
      if (typeof entry?.path !== 'string' || typeof entry.sha256 !== 'string' || !entry.path.startsWith(prefix)) continue;
      team.set(foldKey(entry.path.slice(prefix.length)), { path: entry.path.slice(prefix.length), sha256: entry.sha256,
        size: Number.isSafeInteger(entry.size) && entry.size >= 0 ? entry.size : null });
    }
  }

  const out = { add: [], replace: [], teamChanged: 0, conflict: 0, gone: 0, same: 0 };
  const paths = { add: [], replace: [], team: [], conflict: [], gone: [] }; // the first PATH_LIST of each bucket, as named in the folder
  const note = (bucket, name) => { if (paths[bucket].length < PATH_LIST) paths[bucket].push(name); };
  const keep = new Map(); // the base to keep when nothing is sent: what is already equal on both sides
  const local = new Set();
  for (const file of choice.files) {
    if (signal.aborted) throw new TransferEnd('aborted');
    await hashFile(file, signal);
    const key = foldKey(file.path);
    local.add(key);
    const theirs = team.get(key);
    const was = base.get(file.path);
    const wasSha = was?.sha256;
    const teamSide = () => { out.teamChanged += 1; note('team', file.path); };
    const conflict = () => { out.conflict += 1; note('conflict', file.path); };
    if (!theirs && was === undefined) out.add.push(file);
    else if (!theirs) { // deleted on the team: left alone
      if (file.sha256 === wasSha) { keep.set(file.path, entryOf(file)); teamSide(); } else { keep.set(file.path, was); conflict(); }
    } else if (theirs.path !== file.path) conflict(); // the same name spelled another way
    else if (theirs.sha256 === file.sha256) { out.same += 1; keep.set(file.path, entryOf(file)); }
    else if (was !== undefined && theirs.sha256 === wasSha) out.replace.push({ ...file, expected: theirs.sha256, theirSize: theirs.size });
    else if (was !== undefined && file.sha256 === wasSha) { teamSide(); keep.set(file.path, entryOf(file)); }
    else { conflict(); if (was !== undefined) keep.set(file.path, was); }
  }
  const gone = [];
  for (const [name] of base) {
    const key = foldKey(name);
    if (!local.has(key) && team.has(key)) gone.push(name);
  }
  out.gone = gone.length;
  paths.gone = gone.sort().slice(0, PATH_LIST);
  // A file over the one-file route's size cannot be replaced by it: left alone, as a conflict.
  const fits = out.replace.filter((file) => file.size >= 1 && file.size <= COLLAB.SINGLE_FILE_MAX_BYTES);
  const sendable = new Set(fits);
  for (const file of out.replace) if (!sendable.has(file)) note('conflict', file.path);
  out.conflict += out.replace.length - fits.length;
  const now = fits.slice(0, REPLACE_MAX);
  paths.add = out.add.slice(0, PATH_LIST).map((file) => file.path);
  paths.replace = now.slice(0, PATH_LIST).map((file) => file.path);
  return { ok: true, ...out, replace: now, later: fits.length - now.length,
    protectedFiles: protectedCount(now.map((file) => prefix + file.path), protectedPaths), base: keep, paths,
    ...(caps ? { room: roomAfter(pages[0], out.add, now, caps) } : {}),
    leftOut: planned.leftOut, links: planned.links, unreadable: planned.unreadable };
}

// The project's totals once the adds and the replacements have landed, with the host's caps (the listing's own totals
// are the project's, whatever lies outside this folder).
function roomAfter(first, adds, replaces, caps) {
  const grown = replaces.reduce((sum, file) => sum + (Number.isSafeInteger(file.theirSize) ? file.size - file.theirSize : 0), 0);
  return { files: (first?.totalFiles ?? 0) + adds.length, bytes: (first?.totalBytes ?? 0) + adds.reduce((sum, file) => sum + file.size, 0) + grown,
    cap_files: caps.files, cap_bytes: caps.bytes };
}

/**
 * Sends a planned update. deps: runImport's (manager, projectId, signal, progress, waitReconnect, stopped, discard)
 * plus { folderName, plan } and the test seams `sendAdds` and `put`. Resolves { ok: true, files, bytes, added,
 * replaced, refused, updated: true } and leaves the base to keep in `plan.base`. A replacement the host refuses
 * because the file changed meanwhile is counted in `refused` and the rest go on; any other failure ends the update,
 * with the base holding what did land.
 */
async function runUpdate({ manager, projectId, folderName, plan, signal, progress, sendAdds = runImport, put = putOne, ...deps }) {
  const total = { files_total: plan.add.length + plan.replace.length,
    bytes_total: [...plan.add, ...plan.replace].reduce((sum, file) => sum + file.size, 0), updated: true, folder: folderName };
  const done = { files: 0, bytes: 0 };
  const report = (state, force = true) => progress({ ...total, state, files_done: done.files, bytes_done: done.bytes }, force);
  report('checking');
  if (plan.add.length > 0) {
    const addBytes = plan.add.reduce((sum, file) => sum + file.size, 0);
    await sendAdds({ ...deps, manager, projectId, signal, folderName, files: plan.add, bytes: addBytes, mergeAll: true,
      progress: (fields, force) => progress({ ...fields, ...total, imported: undefined, parts: undefined, part: undefined }, force) });
    for (const file of plan.add) plan.base.set(file.path, entryOf(file));
    done.files += plan.add.length;
    done.bytes += addBytes;
  }
  let refused = 0;
  let replaced = 0;
  const ended = (reason) => Object.assign(new TransferEnd(reason), { landed: plan.add.length + replaced > 0 });
  for (const file of plan.replace) {
    if (signal.aborted) throw ended('aborted');
    report('running', false);
    const answer = await put({ manager, projectId, path: `${folderName}/${file.path}`, file, signal })
      .catch((error) => { throw error instanceof TransferEnd ? ended(error.reason) : error; });
    if (answer.ok === true) { replaced += 1; plan.base.set(file.path, entryOf(file)); } else if (answer.error?.reason === 'team_change_conflict') {
      refused += 1; // the team's copy is still what the base says: the entry stays as it is
      if (!plan.base.has(file.path)) plan.base.set(file.path, { sha256: file.expected, size: null, mtime_ms: null });
    } else throw ended(answer.error?.reason || 'team_transfer_failed');
    done.files += 1;
    done.bytes += file.size;
  }
  return { ok: true, files: plan.add.length + replaced, bytes: done.bytes, added: plan.add.length, replaced, refused, updated: true };
}

// One replacement by the one-file route: the bytes as hashed, the team's hash as the precondition.
async function putOne({ manager, projectId, path, file, signal }) {
  const bytes = await fs.promises.readFile(file.abs).catch(() => null);
  if (bytes === null || bytes.length !== file.size) throw new TransferEnd('team_upload_changed');
  const link = await liveLink(manager);
  if (signal.aborted) throw new TransferEnd('aborted');
  if (!link) throw new TransferEnd('team_not_connected');
  let answer;
  try {
    answer = await link.session.putSingleFile(link.client, { projectId, path, bytes, sha256: file.sha256, replace: true,
      expected: file.expected, timeoutMs: singleFileTimeoutMs(bytes.length), signal });
  } catch (error) {
    if (signal.aborted) throw new TransferEnd('aborted');
    throw new TransferEnd('team_not_connected');
  }
  return isFailureAnswer(answer) ? failureAnswer(answer) : { ok: true };
}

module.exports = { REPLACE_MAX, planUpdate, protectedCount, runUpdate };
