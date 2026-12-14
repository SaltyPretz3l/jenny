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
const DESTINATION_NOT_CHOSEN = 'destination_not_chosen';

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

  return { admit, chooseDestination, recordPick, size: () => picks.size };
}

module.exports = { PICK_TTL_MS, createArchiveDestinationGate };
