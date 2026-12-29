'use strict';

// The refusals that come before anything is contacted, and "Local only" for the Ollama install and
// model pull (row 191 C2). Both services take an `isLocalOnly` reader (the one the Hugging Face
// download uses): a start request while it reads true is refused, and a run already in flight is
// stopped at its next progress tick, as services/hf-gguf-download.js does.

const { t } = require('./i18n-main');

function localOnlyMessage() {
  return t('main.setup.localOnly', 'Local only is on, so Jenny downloads nothing.');
}

function readLocalOnly(isLocalOnly) {
  try {
    return typeof isLocalOnly === 'function' && isLocalOnly() === true;
  } catch (_error) {
    return true; // on a doubt nothing is downloaded, as forcedLocalInference has it (JB-646)
  }
}

// The `isLocalOnly` every downloader takes.
function localOnlyReader(getShellConfigService) {
  return () => {
    const config = getShellConfigService();
    if (!config) return true; // not there yet, so nobody can say: nothing is downloaded
    return (config?.getOfflineMode ? config.getOfflineMode() : config?.getState?.()?.offlineIntelligence?.mode) === 'local_only';
  };
}

// The finish patch for an install start that must not go ahead, or null.
function installStartRefusal(confirmed, isLocalOnly) {
  if (confirmed !== true) {
    return { status: 'failed', code: 'opt_in_required', summary: t('main.setup.ollamaOptInRequired', 'Explicit opt-in is required before downloading Ollama.') };
  }
  return readLocalOnly(isLocalOnly) ? { status: 'failed', code: 'local_only', summary: localOnlyMessage() } : null;
}

// Local only turned on mid-download: abort it. The install then finishes with code `local_only`.
function stopInstallOnLocalOnly(isLocalOnly, entry) {
  if (entry.cancelled || !readLocalOnly(isLocalOnly)) return;
  entry.localOnly = true;
  entry.cancelled = true;
  entry.abortController?.abort();
}

// The finish patch for a download that was cancelled, by the owner or by Local only.
function installCancelledPatch(entry) {
  return entry.localOnly
    ? { status: 'cancelled', code: 'local_only', summary: localOnlyMessage() }
    : { status: 'cancelled', code: 'cancelled', summary: 'Install cancelled.' };
}

module.exports = { installCancelledPatch, installStartRefusal, localOnlyMessage, localOnlyReader, readLocalOnly, stopInstallOnLocalOnly };
