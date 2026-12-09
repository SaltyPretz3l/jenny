'use strict';

const { SCHEMA_VERSIONS, STORE_DIRS } = require('./collab-contract');
const { defaultSettings, validateSettingsDoc } = require('./collab-schemas');
const { createProjectDocStore } = require('./project-doc-store');

/**
 * Row 223 Phase 3: the per-project settings document of the team host, one file per project:
 * `<profile>/team-project-policy/<project_id>.json` (collab-contract.js STORE_DIRS.project_policy, schema
 * project_policy 2, validated by collab-schemas.js validateSettingsDoc). Phase 3 uses its `pulse` field alone. A schema
 * 1 document (no `carried_names`, before row 225 wave 4) reads as schema 2 carrying nothing; the file is rewritten at
 * the project's next settings change, never by a read.
 * The mechanics (missing reads as default, atomic writes, set aside, newer schema left alone, remove, prune) are
 * project-doc-store.js's (Phase 4 moved them there for the brain); a read answers `{ ok: true, settings }`.
 */
const FILE_MAX_BYTES = 64 * 1024;

function createProjectSettingsStore({ userDataPath, logger = null, now = Date.now } = {}) {
  if (typeof userDataPath !== 'string' || !userDataPath) throw new TypeError('createProjectSettingsStore requires userDataPath.');
  const store = createProjectDocStore({ userDataPath, dir: STORE_DIRS.project_policy, maxBytes: FILE_MAX_BYTES,
    validate: validateSettingsDoc, empty: defaultSettings, key: 'settings', logName: 'team_project_settings',
    reasons: { unavailable: 'team_settings_unavailable', writeFailed: 'team_settings_write_failed' }, logger, now });
  const upgraded = (settings) => (settings.schema_version === SCHEMA_VERSIONS.project_policy ? settings
    : { ...settings, schema_version: SCHEMA_VERSIONS.project_policy, carried_names: [] });
  return Object.freeze({ ...store,
    read(projectId) {
      const read = store.read(projectId);
      return read.ok === true ? { ...read, settings: upgraded(read.settings) } : read;
    } });
}

module.exports = { createProjectSettingsStore };
