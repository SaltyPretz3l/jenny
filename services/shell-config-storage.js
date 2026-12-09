'use strict';

// `storage` (row 216 phase 2): where downloaded models, engines and runtimes live.
// `modelsFolder` empty means the profile folder, as before. Only main-side tools
// write it (the storage move tool today); no renderer patch or settings write
// path carries it, and portable preferences exclude it (a path on this machine).
// Main validates the folder itself at launch (services/main/storage-roots.js).
// Additive section with a safe default: no CONFIG_VERSION bump.

const { isLocalAbsolutePath } = require('./shared/local-absolute-path');

const MODELS_FOLDER_MAX_LENGTH = 512;
const DEFAULT_STORAGE = Object.freeze({ modelsFolder: '' });

function normalizeModelsFolder(value) {
  const folder = typeof value === 'string' ? value.trim() : '';
  if (!folder || folder.length > MODELS_FOLDER_MAX_LENGTH || !isLocalAbsolutePath(folder)) return '';
  return folder;
}

function normalizeStorage(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return { modelsFolder: normalizeModelsFolder(source.modelsFolder) };
}

module.exports = { DEFAULT_STORAGE, MODELS_FOLDER_MAX_LENGTH, normalizeStorage };
