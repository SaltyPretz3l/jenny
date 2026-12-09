'use strict';

const { LIMITS, STORE_DIRS } = require('./collab-contract');
const { emptyBrainDoc, validateBrainDoc } = require('./collab-schemas');
const { createProjectDocStore } = require('./project-doc-store');

/**
 * Row 223 Phase 4: the shared project brain of a team host, one file per project:
 * `<profile>/team-project-brain/<project_id>.json` (STORE_DIRS.project_brain, schema project_brain 1, at most
 * BRAIN_FILE_MAX_BYTES, validated by collab-schemas.js validateBrainDoc: a brief and at most 30 decisions).
 * The mechanics are project-doc-store.js's: a missing file reads as the empty brain, writes are atomic, a bad file or
 * a link is set aside, a newer schema is left untouched, the file goes with its project and is pruned at start, and
 * it rides the team export with the rest of the profile. A read answers `{ ok: true, brain }`.
 */
function createProjectBrainStore({ userDataPath, logger = null, now = Date.now } = {}) {
  if (typeof userDataPath !== 'string' || !userDataPath) throw new TypeError('createProjectBrainStore requires userDataPath.');
  return createProjectDocStore({ userDataPath, dir: STORE_DIRS.project_brain, maxBytes: LIMITS.BRAIN_FILE_MAX_BYTES,
    validate: validateBrainDoc, empty: emptyBrainDoc, key: 'brain', logName: 'team_project_brain',
    reasons: { unavailable: 'team_brain_unavailable', writeFailed: 'team_brain_write_failed' }, logger, now });
}

module.exports = { createProjectBrainStore };
