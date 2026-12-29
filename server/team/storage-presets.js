'use strict';

// How much a team host lets its projects hold (row 225 wave 3, owner decision D3). One table: the owner picks a
// preset in Settings > Team ("Project storage"), saved as `team.storage` in the host's config and read at start.
// `standard` is what every host had before the setting existed; `large` is for a PC or a small firm's server with
// plenty of disk. Per-upload, per-file and part caps do not move with the preset.
//   projectFiles, projectBytes: one project. allBytes: every project together. entries: a walk's entry cap (files and
//   folders), so a tree of the preset's size can still be listed and measured.

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

const STORAGE_PRESETS = Object.freeze({
  standard: Object.freeze({ projectFiles: 10_000, projectBytes: 2 * GIB, allBytes: 8 * GIB, entries: 50_000 }),
  large: Object.freeze({ projectFiles: 50_000, projectBytes: 16 * GIB, allBytes: 64 * GIB, entries: 250_000 }),
});
// Row 272 (JB-730): project ticket storage follows the same preset, with a 1/8 per-member share (MAX_LIVE_MEMBERS = 8)
// so one project reader cannot fill a project or the team's ticket store.
const TICKET_STORAGE_PRESETS = Object.freeze({
  standard: Object.freeze({ projectBytes: 64 * MIB, teamBytes: 256 * MIB, memberBytes: 32 * MIB }),
  large: Object.freeze({ projectBytes: 512 * MIB, teamBytes: 2 * GIB, memberBytes: 256 * MIB }),
});
const STORAGE_NAMES = Object.freeze(Object.keys(STORAGE_PRESETS));
const DEFAULT_STORAGE = 'standard';
// The largest preset's project file count: the bound a member's Jenny puts on any host's listing.
const MAX_PROJECT_FILES = Math.max(...Object.values(STORAGE_PRESETS).map((preset) => preset.projectFiles));

const isStorageName = (value) => typeof value === 'string' && Object.hasOwn(STORAGE_PRESETS, value);
/** The preset by name; anything else is the default. */
const storagePreset = (name) => (isStorageName(name) ? STORAGE_PRESETS[name] : STORAGE_PRESETS[DEFAULT_STORAGE]);
const ticketStoragePreset = (name) => (isStorageName(name) ? TICKET_STORAGE_PRESETS[name] : TICKET_STORAGE_PRESETS[DEFAULT_STORAGE]);

module.exports = {
  DEFAULT_STORAGE, MAX_PROJECT_FILES, STORAGE_NAMES, STORAGE_PRESETS, TICKET_STORAGE_PRESETS,
  isStorageName, storagePreset, ticketStoragePreset,
};
