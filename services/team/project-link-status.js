'use strict';

// The linked folder's quick check (row 256): does the member's folder still match the team's project? Answered by
// `projectLinkStatus`, never by the update's preview, so the host's one file listing a minute is not spent.
//
// Local side (works offline): the folder is walked as the import read it (the link's leave-out choice: what Git lists, less
// the dependency and build folders, or a walk that leaves those out, or with the choice off everything but the sensitive
// names; transfer-import.js holds the one rule) and each file is set against the base the last import or update kept:
//   same size and modified time  -> the same; a size or time that differs, or a file not in the base -> changed here;
//   an old base entry (no size or time) -> hashed, at most HASH_FILES files and HASH_BYTES bytes a check; when the hash is the
//   base's it is the same and its size and time are kept for next time, otherwise changed here. What the check does not reach
//   reads as unchanged and is reached by a later check. A file in the base but gone from the folder is not counted.
// Team side (online only): `team.project.changes.list` (scope project, newest first) is read until the host snapshot recorded
// before sync, at most PAGES_MAX pages (then `capped`); a change counts when its path is under `<folder>/`, unless it
// is this member's own upload. Its actor is a member id, or `jenny` for Jenny's tool edits. A history that cannot be read says
// `team_known: false`; the local part is still answered.
// One check runs per project; a second call shares it. Nothing here logs a path or a name.

const path = require('node:path');

const { isId } = require('../../server/team/ids');
const { ownDirectory } = require('../../server/team/file-checks');
const { foldKey } = require('../../server/team/transfer-manifest');
const { invalidRequest } = require('./team-errors');
const { LIMITS, TransferEnd, sensitiveFolder, sensitiveName } = require('./transfer-common');
const { eachGitKept, gitKept, leftOutDir, skipper, topOf } = require('./transfer-import');
const { hashFile, walkFolder } = require('./transfer-upload');

const HASH_FILES = 2000;
const HASH_BYTES = 256 * 1024 * 1024;
const PAGES_MAX = 5;
const ACTORS_MAX = 3;
// The change sources that are Jenny's own tool edits (server/team/project-changes-track.js and the Git and write-back tools).
const JENNY_SOURCES = new Set(['write_file', 'edit_file', 'git_checkout', 'git_revert', 'synced_writeback']);

/**
 * deps: { manager, teamId, links, busy(), online(), say(level, event, fields), carried } plus the test seams `git(root)`,
 * `walk`, `limits: { files, bytes }`. Answers `check(projectId, { carried, signal })` and `stop()`.
 */
function createLinkStatus({ manager, teamId, links, busy = () => false, online = () => false, say = () => {}, git = gitKept,
  walk = walkFolder, limits = {} }) {
  const hashLimit = { files: limits.files ?? HASH_FILES, bytes: limits.bytes ?? HASH_BYTES };
  const flights = new Map(); // project id -> the check in flight
  const stopper = new AbortController();
  const log = (level, event, fields) => { try { say(level, event, fields); } catch { /* best effort */ } };
  const memberId = () => { try { const id = manager.snapshot()?.member_id; return isId('member', id) ? id : null; } catch { return null; } };

  // The files changed here: a Set of names under the folder, and the old base entries to fill in.
  async function localSide({ link, base, carried, signal }) {
    const here = new Set();
    const old = []; // in the base with no size or time yet
    const skipped = skipper(link.skip); // top folders the import left out: never a change
    const classify = (name, abs, size, mtimeMs) => {
      if (skipped(topOf(name))) return;
      const was = base.get(name);
      if (!was) here.add(name);
      else if (was.size === null || was.mtime_ms === null) old.push({ path: name, abs, size, mtimeMs });
      else if (was.size !== size || was.mtime_ms !== mtimeMs) here.add(name);
    };
    const listed = link.leave_out ? await git(link.path) : null;
    if (listed !== null) {
      await eachGitKept(link.path, listed, { carried, signal, onFile: (name, abs, stat) => classify(name, abs, stat.size, stat.mtimeMs) });
    } else {
      await walk(link.path, { limit: LIMITS.walkEntries, skipDir: (name) => (link.leave_out ? leftOutDir(name, carried) : sensitiveFolder(name, carried)),
        onFile: (relative, abs, size, mtimeMs) => {
          if (signal.aborted) return false;
          const name = relative.split(path.sep).join('/');
          if (sensitiveName(name, carried) === null) classify(name, abs, size, mtimeMs);
          return true;
        } });
    }
    const fills = new Map();
    let files = 0;
    let bytes = 0;
    for (const file of old) {
      if (signal.aborted) throw new TransferEnd('aborted');
      if (files >= hashLimit.files) break;
      // Too large for what is left of this check's budget: reads as unchanged until a later check. A file larger than the whole
      // budget is hashed when it comes first, so no file waits for ever.
      if (bytes > 0 && bytes + file.size > hashLimit.bytes) continue;
      files += 1;
      bytes += file.size;
      try {
        await hashFile(file, signal);
      } catch (error) {
        if (error instanceof TransferEnd && error.reason === 'aborted') throw error;
        if (error instanceof TransferEnd) here.add(file.path); // it changed while it was read
        continue; // gone meanwhile: not counted
      }
      if (file.sha256 === base.get(file.path).sha256) fills.set(file.path, { sha256: file.sha256, size: file.size, mtime_ms: file.mtimeMs });
      else here.add(file.path);
    }
    return { here, fills };
  }

  // Size and time found for old entries are kept: the base as it is now, only where it still holds what was hashed.
  function keepFills(projectId, fills) {
    if (fills.size === 0 || busy()) return;
    const current = links.readBase(teamId, projectId);
    let changed = false;
    for (const [name, entry] of fills) {
      const was = current.get(name);
      if (was && was.sha256 === entry.sha256 && (was.size === null || was.mtime_ms === null)) { current.set(name, entry); changed = true; }
    }
    if (changed && links.get(teamId, projectId)) links.writeBase(teamId, projectId, current);
  }

  // { known, paths: Set of names under the folder, by: [actor], capped }.
  async function teamSide({ link, projectId, signal }) {
    const none = { known: false, paths: new Set(), by: [], capped: false };
    // Older links have no host boundary. Local timestamps cannot order remote edits.
    if (!online() || typeof link.host_mark !== 'string') return none;
    const mine = memberId();
    const folder = foldKey(link.folder);
    const paths = new Set();
    const by = [];
    let before = null;
    let pages = 0;
    for (;;) {
      if (signal.aborted) throw new TransferEnd('aborted');
      let answer;
      try {
        answer = await manager.command('team.project.changes.list', { project_id: projectId, scope: 'project', ...(before ? { before } : {}) });
      } catch { return none; }
      if (answer?.ok !== true || !Array.isArray(answer.changes)) return none;
      pages += 1;
      let reached = false;
      for (const item of answer.changes) {
        if (item?.snapshot_id === link.host_mark) { reached = true; break; }
        if (typeof item?.path !== 'string' || typeof item.source !== 'string') continue;
        const slash = item.path.indexOf('/');
        if (slash < 1 || slash === item.path.length - 1 || foldKey(item.path.slice(0, slash)) !== folder) continue;
        if (item.source === 'upload' && mine !== null && item.prompter_member_id === mine) continue;
        paths.add(foldKey(item.path.slice(slash + 1)));
        const actor = JENNY_SOURCES.has(item.source) ? 'jenny' : isId('member', item.prompter_member_id) ? item.prompter_member_id : null;
        if (actor !== null && by.length < ACTORS_MAX && !by.includes(actor)) by.push(actor);
      }
      if (reached || answer.more !== true) return { known: true, paths, by, capped: !reached && Boolean(link.host_mark) };
      const next = answer.changes.at(-1)?.snapshot_id;
      if (typeof next !== 'string') return none; // a page that cannot be followed: not known, never a wrong count
      if (pages >= PAGES_MAX) return { known: true, paths, by, capped: true };
      before = next;
    }
  }

  async function inspect(projectId, carried, outer) {
    const signal = outer ? AbortSignal.any([stopper.signal, outer]) : stopper.signal;
    const disposed = () => invalidRequest('team_disposed');
    if (signal.aborted) return disposed();
    const link = links?.get(teamId, projectId) ?? null;
    if (!link) return { ok: true, linked: false };
    if (!ownDirectory(link.path)) return { ok: true, linked: true, missing: true };
    try {
      const base = links.readBase(teamId, projectId);
      const [local, remote] = await Promise.all([localSide({ link, base, carried, signal }), teamSide({ link, projectId, signal })]);
      if (signal.aborted) return disposed();
      keepFills(projectId, local.fills);
      const hereKeys = new Set([...local.here].map(foldKey));
      const both = [...remote.paths].filter((name) => hereKeys.has(foldKey(name))).length;
      log('INFO', 'team.link_status.checked', { project_id: projectId, here: local.here.size, team: remote.paths.size, both,
        team_known: remote.known, capped: remote.capped });
      return { ok: true, linked: true, missing: false, here: local.here.size, team: remote.paths.size, both, team_by: remote.by,
        capped: remote.capped, team_known: remote.known };
    } catch (error) {
      if (signal.aborted) return disposed();
      log('WARN', 'team.link_status.failed', { project_id: projectId });
      return invalidRequest('team_upload_unreadable');
    }
  }

  function check(projectId, { carried, signal } = {}) {
    if (busy()) return Promise.resolve(invalidRequest('team_transfer_busy'));
    const flying = flights.get(projectId);
    if (flying) return flying;
    const run = inspect(projectId, carried, signal).finally(() => flights.delete(projectId));
    flights.set(projectId, run);
    return run;
  }

  return { check, stop: () => stopper.abort() };
}

module.exports = { HASH_BYTES, HASH_FILES, PAGES_MAX, createLinkStatus };
