'use strict';

// The owner's project storage preset for the team this Jenny hosts (row 225 wave 3, owner decision D3), behind
// `hostStorage { preset }`. Main process only, the local owner's own call: never a host operation.
//
// - Saved as `team.storage` in the host's config (server/config.js reads it at start; absent is standard). The table
//   is server/team/storage-presets.js. A launch's fresh config keeps it through `carry`.
// - Applies at the next host start. Nothing restarts here: the page says "Takes effect when the server restarts", and
//   the state carries `pending: true` while the running host still has the preset it started with.
// - A larger preset is refused (`team_storage_disk_small`) when the drive that holds the projects has less free
//   space than the preset lets all projects hold together. Going back to a smaller preset deletes nothing: a project
//   above the smaller limit keeps its files and takes no more.
// - The host state carries `storage: { preset, pending }` for a deployed team. Closed words only.

const fs = require('node:fs');

const { notDeployedReason, prepareHostLayout, readSavedHostConfig, savedTeamName } = require('./host-layout');
const { DEFAULT_STORAGE, STORAGE_PRESETS, isStorageName } = require('../../../server/team/storage-presets');
const { invalidRequest, teamFailure } = require('../team-errors');

const hostFailure = (reason) => teamFailure('HOST_UNAVAILABLE', reason);
const savedPreset = (saved) => (isStorageName(saved?.team?.storage) ? saved.team.storage : DEFAULT_STORAGE);

/** Free bytes on the drive that holds `target`, or null when the system cannot say. */
function freeBytes(target) {
  try {
    const stat = fs.statfsSync(target, { bigint: true });
    const free = stat.bavail * stat.bsize;
    return free > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(free);
  } catch {
    return null;
  }
}

/** A config writer that keeps a saved `team.storage` in a config a launch writes afresh. */
function carryStorage(write, userDataPath, readSaved = readSavedHostConfig) {
  return (layout, config) => {
    let next = config;
    try {
      const saved = readSaved(userDataPath);
      if (isStorageName(saved?.team?.storage) && config?.team && !Object.hasOwn(config.team, 'storage')) {
        next = { ...config, team: { ...config.team, storage: saved.team.storage } };
      }
    } catch { /* nothing saved to keep */ }
    return write(layout, next);
  };
}

/**
 * deps: `userDataPath`, `supervisor` (snapshot), `writeConfig(layout, config)`, `hostState()` (the public host state,
 * for the answer), `pushState()`, `say(level, event, fields)`, and the seams `readSaved`, `free(path)`.
 */
function createHostStorage({ userDataPath, supervisor, writeConfig, hostState, pushState = () => {}, say = () => {},
  readSaved = readSavedHostConfig, free = freeBytes }) {
  let changedIn = null; // the run (`since`) a change was saved under; that run still has its old preset

  function view(saved, snapshot) {
    const running = snapshot?.state === 'running';
    if (!running || changedIn?.since !== snapshot.since) changedIn = null; // that run is over
    const preset = savedPreset(saved);
    return { preset, pending: changedIn !== null && changedIn.was !== preset };
  }

  async function set(value) {
    if (!value || !isStorageName(value.preset)) return invalidRequest();
    const saved = readSaved(userDataPath);
    if (!savedTeamName(saved)) return hostFailure(notDeployedReason(userDataPath));
    const now = savedPreset(saved);
    if (now === value.preset) return { ok: true, host: hostState() };
    let layout;
    try {
      layout = prepareHostLayout(userDataPath);
    } catch {
      return hostFailure('team_host_config_write_failed');
    }
    if (STORAGE_PRESETS[value.preset].allBytes > STORAGE_PRESETS[now].allBytes) {
      const room = free(layout.projects);
      if (room !== null && room < STORAGE_PRESETS[value.preset].allBytes) return hostFailure('team_storage_disk_small');
    }
    try {
      writeConfig(layout, { ...saved, team: { ...saved.team, storage: value.preset } });
    } catch {
      say('WARN', 'team.host.storage_save_failed');
      return hostFailure('team_host_config_write_failed');
    }
    const snapshot = supervisor.snapshot();
    if (snapshot.state === 'running') {
      // The preset the run started with: the first change of the run names it; a later one keeps it.
      changedIn = changedIn && changedIn.since === snapshot.since ? changedIn : { since: snapshot.since, was: now };
    }
    say('INFO', 'team.host.storage_saved', { preset: value.preset, running: snapshot.state === 'running' });
    pushState();
    return { ok: true, host: hostState() };
  }

  return Object.freeze({ set, view });
}

module.exports = { carryStorage, createHostStorage, freeBytes, savedPreset };
