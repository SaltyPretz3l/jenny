'use strict';

const fs = require('fs');
const path = require('path');

const TESSDATA_LANGUAGE_FILE = 'eng.traineddata';

// Env the sidecar needs so its own writes and reads follow the profile folder
// instead of the home folder or the LOCALAPPDATA cache (row 216 step 1.3).
// Pure and never throws. The OCR key is set only when the language file is
// really there: the sidecar treats a set variable with a missing file as "OCR
// unavailable" and never downloads, so an absent file must leave it unset.
function buildProfileSidecarEnv(userDataPath, { fsApi = fs } = {}) {
  const profile = typeof userDataPath === 'string' ? userDataPath.trim() : '';
  if (!profile) return {};
  const env = {};

  const logDir = path.join(profile, 'logs');
  try {
    fsApi.mkdirSync(logDir, { recursive: true });
    env.JENNY_SIDECAR_LOG_DIR = logDir;
  } catch {
    // The sidecar falls back to its home-folder log location.
  }

  const tessdataDir = path.join(profile, 'tessdata');
  try {
    if (fsApi.statSync(path.join(tessdataDir, TESSDATA_LANGUAGE_FILE)).isFile()) {
      env.JENNY_TESSDATA_DIR = tessdataDir;
    }
  } catch {
    // No language file in the profile: leave the sidecar's own lookup alone.
  }
  return env;
}

module.exports = { buildProfileSidecarEnv };
