'use strict';
// Row 224 C2: Settings > Editor > Language servers "Browse...". Main opens the file picker
// and answers the program as a local path, cleaned by the same rule the preference uses
// (absolute, local, not a .cmd or .bat launcher). The renderer saves it through
// workspaceIde.updateSettings; whether the file still exists is checked when a server starts.

const { cleanLanguageServerProgram } = require('../../workspace-ide-config-schema');

/**
 * @param {object} deps
 * @param {object} deps.dialog Electron's dialog
 * @param {() => object} [deps.getOwnerWindow]
 * @param {string} [deps.platform]
 * @returns {Promise<{ok: true, picked: false} | {ok: true, picked: true, path: string} | {ok: false, picked: false, reason: string}>}
 */
async function chooseLanguageServerProgram({ dialog, getOwnerWindow = () => undefined, platform = process.platform }) {
  if (typeof dialog?.showOpenDialog !== 'function') return { ok: false, picked: false, reason: 'unavailable' };
  const options = { properties: ['openFile'] };
  if (platform === 'win32') options.filters = [{ name: 'Programs', extensions: ['exe'] }];
  const result = await dialog.showOpenDialog(getOwnerWindow?.() || undefined, options);
  const selected = Array.isArray(result?.filePaths) ? String(result.filePaths[0] || '') : '';
  if (result?.canceled === true || !selected) return { ok: true, picked: false };
  if (/\.(cmd|bat)$/i.test(selected.trim())) return { ok: false, picked: false, reason: 'launcher' };
  const program = cleanLanguageServerProgram(selected);
  if (program) return { ok: true, picked: true, path: program };
  return { ok: false, picked: false, reason: /^[\\/]{2}/.test(selected.trim()) ? 'network_path' : 'unavailable' };
}

module.exports = { chooseLanguageServerProgram };
