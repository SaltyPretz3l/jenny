'use strict';

// `storage` (row 216 phase 2): where downloaded models, engines and runtimes live.
// `modelsFolder` empty means the profile folder, as before. Only main-side tools
// write it (the storage move tool today); no renderer patch or settings write
// path carries it, and portable preferences exclude it (a path on this machine).
// Main validates the folder itself at launch (services/main/storage-roots.js).
// Additive section with a safe default: no CONFIG_VERSION bump.

const os = require('os');
const path = require('path');
const { isLocalAbsolutePath } = require('./shared/local-absolute-path');

const MODELS_FOLDER_MAX_LENGTH = 512;
const DEFAULT_FRESH_MODELS_DIR_NAME = 'Jenny Models';
const DEFAULT_STORAGE = Object.freeze({ modelsFolder: '', modelsDownloadDir: '' });

function normalizeModelsFolder(value) {
  const folder = typeof value === 'string' ? value.trim() : '';
  if (!folder || folder.length > MODELS_FOLDER_MAX_LENGTH || !isLocalAbsolutePath(folder)) return '';
  return folder;
}

function defaultFreshModelsDownloadDir({ homedir = '', platform = process.platform } = {}) {
  let base = typeof homedir === 'string' ? homedir.trim() : '';
  if (!base) {
    try { base = String(os.homedir() || '').trim(); } catch (_error) { base = ''; }
  }
  if (!base || !isLocalAbsolutePath(base, { platform })) return '';
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const candidate = pathApi.resolve(base, DEFAULT_FRESH_MODELS_DIR_NAME);
  return candidate.length <= MODELS_FOLDER_MAX_LENGTH ? candidate : '';
}

function normalizeStorage(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    modelsFolder: normalizeModelsFolder(source.modelsFolder),
    modelsDownloadDir: normalizeModelsFolder(source.modelsDownloadDir),
  };
}

module.exports = {
  DEFAULT_FRESH_MODELS_DIR_NAME,
  DEFAULT_STORAGE,
  MODELS_FOLDER_MAX_LENGTH,
  defaultFreshModelsDownloadDir,
  normalizeModelsFolder,
  normalizeStorage,
};
