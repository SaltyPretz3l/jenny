'use strict';

// JB-006: where a Jenny archive may be written, and the question before a plain one.
// The page only names a folder. Main writes there when the folder is the default
// archive root (or empty, which the service resolves to it) or the folder the owner
// picked in main's own folder dialog for that sender, within ten minutes. A plain
// (unencrypted) archive also needs the owner to answer main's own warning. The page
// can neither pick a folder nor answer the warning for the owner.

const path = require('path');

const { DATA_ERROR_CODES } = require('../backend/error-codes');
const { dataLifecycleFailure, dataLifecycleResult } = require('../data-lifecycle/data-lifecycle-result');
const { t } = require('../i18n-main');

const PICK_TTL_MS = 10 * 60 * 1000;
const MAX_PICKS = 16;
const MAX_RESTORE_CANDIDATES = 64;
const DESTINATION_NOT_CHOSEN = 'destination_not_chosen';
const RESTORE_SOURCE_NOT_CHOSEN = 'restore_source_not_chosen';

function createArchiveDestinationGate({
  dialogImpl = null,
  getWindow = () => null,
  getDefaultRoot = () => '',
  now = Date.now,
  ttlMs = PICK_TTL_MS,
  platform = process.platform,
  log = () => {},
} = {}) {
  // sender slot -> { root, until }: the newest pick per sender, at most MAX_PICKS senders.
  const picks = new Map();
  // JB-088: sender slot -> Map<normalizedArchivePath, until> of restore candidates main listed or picked.
  const restoreCandidates = new Map();
  const identity = (value) => {
    const resolved = path.resolve(value);
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const defaultRoot = () => {
    try {
      const value = getDefaultRoot();
      return typeof value === 'string' && value ? value : '';
    } catch (_error) {
      return '';
    }
  };

  // A cancelled or unusable pick leaves the earlier one in place: the page still shows that folder.
  function recordPick(slot, folder) {
    if (typeof folder !== 'string' || !folder || !path.isAbsolute(folder)) return;
    picks.delete(slot);
    picks.set(slot, { root: identity(folder), until: now() + ttlMs });
    if (picks.size > MAX_PICKS) picks.delete(picks.keys().next().value);
  }

  function allows(slot, destinationRoot) {
    if (!destinationRoot) return true;
    const wanted = identity(destinationRoot);
    const fallback = defaultRoot();
    if (fallback && identity(fallback) === wanted) return true;
    const entry = picks.get(slot);
    if (!entry) return false;
    if (entry.until <= now()) {
      picks.delete(slot);
      return false;
    }
    return entry.root === wanted;
  }

  async function chooseDestination(slot) {
    const result = await dialogImpl.showOpenDialog(getWindow(), {
      title: t('main.dialog.dataLifecycle.chooseArchiveFolder', 'Choose Jenny archive folder'),
      properties: ['openDirectory', 'createDirectory'],
    });
    const folder = !result?.canceled && typeof result?.filePaths?.[0] === 'string' ? result.filePaths[0] : '';
    recordPick(slot, folder);
    return folder
      ? dataLifecycleResult('selected', { destinationRoot: folder })
      : dataLifecycleResult('canceled', { destinationRoot: '' });
  }

  async function confirmPlainArchive(destinationRoot) {
    if (typeof dialogImpl?.showMessageBox !== 'function') return false;
    const folder = destinationRoot || defaultRoot()
      || t('main.dialog.dataLifecycle.plainArchiveDefaultFolder', 'the default archive folder');
    try {
      const choice = await dialogImpl.showMessageBox(getWindow(), {
        type: 'warning',
        buttons: [
          t('main.dialog.dataLifecycle.plainArchiveCreate', 'Create unencrypted archive'),
          t('main.dialog.dataLifecycle.plainArchiveCancel', 'Cancel'),
        ],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        message: t('main.dialog.dataLifecycle.plainArchiveQuestion', 'Create an unencrypted archive of your Jenny data?'),
        detail: t(
          'main.dialog.dataLifecycle.plainArchiveDetail',
          'The archive is written to {folder} without a passphrase. Anyone who can open that folder can read your chats and settings in it.',
          { folder }
        ),
      });
      return choice?.response === 0;
    } catch (_error) {
      return false;
    }
  }

  // null: go ahead. Otherwise the result to return instead of archiving.
  async function admit(slot, options) {
    if (!allows(slot, options?.destinationRoot)) {
      try { log('WARN', 'data_lifecycle.archive_destination_refused', { reason: DESTINATION_NOT_CHOSEN }); } catch (_error) { /* logging never changes a result */ }
      return dataLifecycleFailure({ code: DATA_ERROR_CODES.INVALID_REQUEST, reason: DESTINATION_NOT_CHOSEN });
    }
    if (options?.encrypted !== false) return null;
    const confirmed = await confirmPlainArchive(options.destinationRoot);
    try { log('INFO', 'data_lifecycle.plain_archive_confirm', { confirmed }); } catch (_error) { /* logging never changes a result */ }
    return confirmed ? null : dataLifecycleResult('canceled', { destinationRoot: options.destinationRoot || '' });
  }

  // JB-088: record restore archive paths that main listed or picked for this sender.
  function recordRestoreCandidates(slot, candidates) {
    if (!Array.isArray(candidates) || !candidates.length) return;
    const currentTime = now();
    const existing = restoreCandidates.get(slot) || new Map();
    for (const [key, until] of existing) {
      if (until <= currentTime) existing.delete(key);
    }
    let added = false;
    for (const entry of candidates) {
      const candidatePath = typeof entry === 'string' ? entry : entry?.archivePath;
      if (typeof candidatePath !== 'string' || !candidatePath || !path.isAbsolute(candidatePath)) continue;
      const key = identity(candidatePath);
      existing.delete(key);
      existing.set(key, currentTime + ttlMs);
      if (existing.size > MAX_RESTORE_CANDIDATES) existing.delete(existing.keys().next().value);
      added = true;
    }
    if (!added) return;
    restoreCandidates.delete(slot);
    restoreCandidates.set(slot, existing);
    if (restoreCandidates.size > MAX_PICKS) restoreCandidates.delete(restoreCandidates.keys().next().value);
  }

  // null: go ahead. Otherwise the refusal to return instead of restoring.
  function admitRestore(slot, archivePath, { refresh = false } = {}) {
    const slotMap = restoreCandidates.get(slot);
    const wanted = typeof archivePath === 'string' && archivePath && path.isAbsolute(archivePath)
      ? identity(archivePath)
      : '';
    const until = wanted && slotMap ? slotMap.get(wanted) : undefined;
    if (until === undefined || until <= now()) {
      if (slotMap && wanted && until !== undefined) {
        slotMap.delete(wanted);
        if (!slotMap.size) restoreCandidates.delete(slot);
      }
      try { log('WARN', 'data_lifecycle.restore_source_refused', { reason: RESTORE_SOURCE_NOT_CHOSEN }); } catch (_error) { /* logging never changes a result */ }
      return dataLifecycleFailure({ code: DATA_ERROR_CODES.INVALID_REQUEST, reason: RESTORE_SOURCE_NOT_CHOSEN });
    }
    if (refresh) {
      slotMap.delete(wanted);
      slotMap.set(wanted, now() + ttlMs);
    }
    return null;
  }

  return {
    admit,
    admitRestore,
    chooseDestination,
    recordPick,
    recordRestoreCandidates,
    size: () => picks.size,
    restoreSize: () => restoreCandidates.size,
  };
}

module.exports = { PICK_TTL_MS, createArchiveDestinationGate };
