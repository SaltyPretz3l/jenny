'use strict';

// The folder on this PC a shared project was imported from (row 225 wave 2, owner decision D1: import, then
// update). <userData>/team/<team_id>/project-links.json holds, for at most 128 projects, the folder's absolute path,
// its own name, the leave-out choice, the time of the last update, and (row 256) two optional notes: `last`, what that
// update sent, and `git`, the branch and commit the folder stood at. <userData>/team/<team_id>/project-link-<project_id>.json
// holds, for every file as it was last imported or updated, its SHA-256, size and modified time (the base an update
// compares against and the quick check reads). The base file's version 2 holds those three; a version 1 file (a bare hash
// per file) still reads, with no size or time, and is written as version 2 the next time the base is written. Both stay
// on this PC and go with the team's directory; nothing here is sent to the host or written to a log (a log line carries
// the team id and a fixed reason). A team whose directory is gone keeps nothing. A damaged file reads as no link; a file
// of a newer schema is left as it is and refuses writes.

const fs = require('node:fs');
const path = require('node:path');

const { removeFileSync } = require('../fs-remove-no-follow');
const { logCode, readJson, writeJson } = require('../host/durable-json');
const { isId } = require('../../server/team/ids');
const { isPlainObject, isProjectId } = require('../../server/team/member-schema');

const SCHEMA_VERSION = 1;
const BASE_VERSION = 2; // version 1 held a bare hash per file
const FILE_NAME = 'project-links.json';
const MAX_LINKS = 128;
const MAX_PATH_CHARS = 4096;
const MAX_BASE_FILES = 50_000;
const LINKS_BYTES = 2 * 1024 * 1024;
const BASE_BYTES = 48 * 1024 * 1024;
const SHA = /^[a-f0-9]{64}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const MAX_BRANCH_CHARS = 200;

// The top folders an import left out by name, '' for the files at the top: what an update must not send either.
const MAX_SKIP = 101;
const isSkip = (value) => Array.isArray(value) && value.length <= MAX_SKIP && new Set(value).size === value.length
  && value.every((name) => typeof name === 'string' && name.length <= 255 && !name.includes('/') && !name.includes(path.sep));

const isLink = (value) => isPlainObject(value) && isProjectId(value.project_id) && typeof value.path === 'string'
  && value.path.length > 0 && value.path.length <= MAX_PATH_CHARS && path.isAbsolute(value.path)
  && typeof value.folder === 'string' && value.folder.length > 0 && value.folder.length <= 255
  && typeof value.leave_out === 'boolean' && Number.isSafeInteger(value.updated_at) && value.updated_at >= 0
  && (value.skip === undefined || isSkip(value.skip)); // a record that cannot say what it leaves out is not used

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isLast = (value) => isPlainObject(value) && Object.keys(value).every((key) => ['added', 'replaced', 'imported'].includes(key))
  && (isCount(value.imported) ? value.added === undefined && value.replaced === undefined : isCount(value.added) && isCount(value.replaced));
const isGit = (value) => isPlainObject(value) && Object.keys(value).length === 2 && typeof value.commit === 'string' && COMMIT.test(value.commit)
  && (value.branch === null || (typeof value.branch === 'string' && value.branch.length > 0 && value.branch.length <= MAX_BRANCH_CHARS));

// A stored link with its optional notes checked: a malformed note is dropped, the record kept.
const { isSnapshotId } = require('./ipc-methods-changes');
const validMark = (mark) => mark === '' || isSnapshotId(mark);

function tidy(link) {
  const { last, git, host_mark: mark, ...core } = link;
  if (validMark(mark)) core.host_mark = mark;
  return { ...core, ...(isLast(last) ? { last: { ...last } } : {}), ...(isGit(git) ? { git: { ...git } } : {}) };
}

// One base entry as stored: a bare hash (version 1) or { sha256, size, mtime_ms }; null when it is not one.
function baseEntry(value) {
  if (typeof value === 'string') return SHA.test(value) ? { sha256: value, size: null, mtime_ms: null } : null;
  if (!isPlainObject(value) || typeof value.sha256 !== 'string' || !SHA.test(value.sha256)) return null;
  const size = value.size ?? null;
  const time = value.mtime_ms ?? null;
  if (size !== null && !isCount(size)) return null;
  if (time !== null && !(Number.isFinite(time) && time >= 0)) return null;
  return { sha256: value.sha256, size, mtime_ms: time };
}

function createProjectLinks({ userDataPath, log = () => {}, clock = Date.now }) {
  if (typeof userDataPath !== 'string' || !path.isAbsolute(userDataPath)) throw new TypeError('The links need an absolute user data path.');
  const say = (event, fields) => { try { log('WARN', event, fields); } catch { /* best effort */ } };
  const dirOf = (teamId) => path.join(userDataPath, 'team', teamId);
  const fileOf = (teamId) => path.join(dirOf(teamId), FILE_NAME);
  const baseOf = (teamId, projectId) => path.join(dirOf(teamId), `project-link-${projectId}.json`);
  const known = (teamId, projectId) => isId('team', teamId) && isProjectId(projectId);

  function dirExists(teamId) {
    try {
      const stat = fs.lstatSync(dirOf(teamId));
      return stat.isDirectory() && !stat.isSymbolicLink();
    } catch { return false; }
  }

  // { links: Map(project id -> link), writable }: read each time (a link changes a few times a day at most).
  function read(teamId) {
    const state = { links: new Map(), writable: true };
    if (!dirExists(teamId)) { state.writable = false; return state; }
    let value;
    try { value = readJson(fileOf(teamId), { maxBytes: LINKS_BYTES }); } catch (error) {
      say('team.project_links.unreadable', { team_id: teamId, reason: logCode(error) });
      return state;
    }
    if (!value) return state;
    if (value.schema_version !== SCHEMA_VERSION) { state.writable = false; say('team.project_links.version_refused', { team_id: teamId }); return state; }
    for (const link of (Array.isArray(value.links) ? value.links.filter(isLink) : []).slice(-MAX_LINKS)) state.links.set(link.project_id, tidy(link));
    return state;
  }

  function write(teamId, state) {
    try {
      if (state.links.size === 0) removeFileSync(fileOf(teamId));
      else writeJson(fileOf(teamId), { schema_version: SCHEMA_VERSION, links: [...state.links.values()] });
      return true;
    } catch (error) {
      say('team.project_links.write_failed', { team_id: teamId, reason: logCode(error) });
      return false;
    }
  }

  /** The project's link, or null. */
  function get(teamId, projectId) {
    return known(teamId, projectId) ? read(teamId).links.get(projectId) ?? null : null;
  }

  /**
   * Remembers the folder and what was sent (`base`: Map or entries of path -> a hash or { sha256, size, mtime_ms }), and
   * moves the link's time. `last` and `git`: undefined keeps the record's own, null clears it; `skip`: undefined keeps it, [] clears it. False when it could not be kept.
   */
  function set(teamId, projectId, { folderPath, folder, leaveOut, skip, last, git, hostMark }, base) {
    if (!known(teamId, projectId)) return false;
    const state = read(teamId);
    if (!state.writable) return false;
    const was = state.links.get(projectId);
    const note = (given, existing, valid) => (given === undefined ? existing : given !== null && valid(given) ? given : undefined);
    const out = skip === undefined ? was?.skip : skip;
    const kept = { last: note(last, was?.last, isLast), git: note(git, was?.git, isGit) };
    const link = { project_id: projectId, path: folderPath, folder, leave_out: leaveOut === true, updated_at: clock(),
      ...(out?.length ? { skip: [...out] } : {}), ...(validMark(hostMark) ? { host_mark: hostMark } : {}),
      ...(kept.last ? { last: { ...kept.last } } : {}), ...(kept.git ? { git: { ...kept.git } } : {}) };
    if (!isLink(link) || !writeBase(teamId, projectId, base)) return false;
    state.links.delete(projectId);
    state.links.set(projectId, link);
    while (state.links.size > MAX_LINKS) {
      const oldest = state.links.keys().next().value;
      state.links.delete(oldest);
      try { removeFileSync(baseOf(teamId, oldest)); } catch { /* best effort */ }
    }
    return write(teamId, state);
  }

  function remove(teamId, projectId) {
    if (!known(teamId, projectId)) return false;
    const state = read(teamId);
    try { removeFileSync(baseOf(teamId, projectId)); } catch { /* best effort */ }
    if (!state.links.delete(projectId)) return true;
    return state.writable && write(teamId, state);
  }

  /** What was last sent, path -> { sha256, size, mtime_ms } (size and time null for an old entry); an empty map when there is none or the file cannot be read. */
  function readBase(teamId, projectId) {
    const base = new Map();
    if (!known(teamId, projectId) || !dirExists(teamId)) return base;
    let value;
    try { value = readJson(baseOf(teamId, projectId), { maxBytes: BASE_BYTES }); } catch (error) {
      say('team.project_links.base_unreadable', { team_id: teamId, reason: logCode(error) });
      return base;
    }
    if (!value || ![SCHEMA_VERSION, BASE_VERSION].includes(value.schema_version) || !isPlainObject(value.files)) return base;
    for (const [name, raw] of Object.entries(value.files)) {
      if (base.size >= MAX_BASE_FILES) break;
      const entry = baseEntry(raw);
      if (entry) base.set(name, entry);
    }
    return base;
  }

  function writeBase(teamId, projectId, base) {
    if (!known(teamId, projectId) || !dirExists(teamId)) return false;
    const files = {};
    let count = 0;
    for (const [name, raw] of base) {
      if (count >= MAX_BASE_FILES) break;
      const entry = typeof name === 'string' ? baseEntry(raw) : null;
      if (entry) { files[name] = entry; count += 1; }
    }
    try {
      writeJson(baseOf(teamId, projectId), { schema_version: BASE_VERSION, files });
      return true;
    } catch (error) {
      say('team.project_links.base_write_failed', { team_id: teamId, reason: logCode(error) });
      return false;
    }
  }

  return { get, set, remove, readBase, writeBase };
}

module.exports = { MAX_LINKS, createProjectLinks, isSkip };
