'use strict';

// The folder on this PC a shared project was imported from (row 225 wave 2, owner decision D1: import, then
// update). <userData>/team/<team_id>/project-links.json holds, for at most 128 projects, the folder's absolute path,
// its own name and the leave-out choice; <userData>/team/<team_id>/project-link-<project_id>.json holds the SHA-256
// of every file as it was last imported or updated (the base an update compares against). Both stay on this PC and go
// with the team's directory; nothing here is sent to the host or written to a log (a log line carries the team id and
// a fixed reason). A team whose directory is gone keeps nothing. A damaged file reads as no link; a file of a newer
// schema is left as it is and refuses writes.

const fs = require('node:fs');
const path = require('node:path');

const { removeFileSync } = require('../fs-remove-no-follow');
const { logCode, readJson, writeJson } = require('../host/durable-json');
const { isId } = require('../../server/team/ids');
const { isPlainObject, isProjectId } = require('../../server/team/member-schema');

const SCHEMA_VERSION = 1;
const FILE_NAME = 'project-links.json';
const MAX_LINKS = 128;
const MAX_PATH_CHARS = 4096;
const MAX_BASE_FILES = 50_000;
const LINKS_BYTES = 2 * 1024 * 1024;
const BASE_BYTES = 48 * 1024 * 1024;
const SHA = /^[a-f0-9]{64}$/u;

const isLink = (value) => isPlainObject(value) && isProjectId(value.project_id) && typeof value.path === 'string'
  && value.path.length > 0 && value.path.length <= MAX_PATH_CHARS && path.isAbsolute(value.path)
  && typeof value.folder === 'string' && value.folder.length > 0 && value.folder.length <= 255
  && typeof value.leave_out === 'boolean' && Number.isSafeInteger(value.updated_at) && value.updated_at >= 0;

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
    for (const link of (Array.isArray(value.links) ? value.links.filter(isLink) : []).slice(-MAX_LINKS)) state.links.set(link.project_id, link);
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

  /** Remembers the folder and the hashes of what was sent (`base`: Map or entries of path -> sha256). False when it could not be kept. */
  function set(teamId, projectId, { folderPath, folder, leaveOut }, base) {
    if (!known(teamId, projectId)) return false;
    const state = read(teamId);
    if (!state.writable) return false;
    const link = { project_id: projectId, path: folderPath, folder, leave_out: leaveOut === true, updated_at: clock() };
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

  /** The hashes last sent, path -> sha256; an empty map when there are none or the file cannot be read. */
  function readBase(teamId, projectId) {
    const base = new Map();
    if (!known(teamId, projectId) || !dirExists(teamId)) return base;
    let value;
    try { value = readJson(baseOf(teamId, projectId), { maxBytes: BASE_BYTES }); } catch (error) {
      say('team.project_links.base_unreadable', { team_id: teamId, reason: logCode(error) });
      return base;
    }
    if (!value || value.schema_version !== SCHEMA_VERSION || !isPlainObject(value.files)) return base;
    for (const [name, sha] of Object.entries(value.files)) {
      if (base.size >= MAX_BASE_FILES) break;
      if (typeof sha === 'string' && SHA.test(sha)) base.set(name, sha);
    }
    return base;
  }

  function writeBase(teamId, projectId, base) {
    if (!known(teamId, projectId) || !dirExists(teamId)) return false;
    const files = {};
    let count = 0;
    for (const [name, sha] of base) {
      if (count >= MAX_BASE_FILES) break;
      if (typeof name === 'string' && typeof sha === 'string' && SHA.test(sha)) { files[name] = sha; count += 1; }
    }
    try {
      writeJson(baseOf(teamId, projectId), { schema_version: SCHEMA_VERSION, files });
      return true;
    } catch (error) {
      say('team.project_links.base_write_failed', { team_id: teamId, reason: logCode(error) });
      return false;
    }
  }

  return { get, set, remove, readBase, writeBase };
}

module.exports = { MAX_LINKS, createProjectLinks };
