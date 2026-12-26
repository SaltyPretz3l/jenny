'use strict';

// Main side of the boot locale (row 263; contract in services/boot-locale-bridge.js).
// Before a window's loadFile, prepare() reads and validates locales/<tag>.json once and
// binds the result to that window's webContents. The preload's one synchronous request is
// answered from that binding: the page never names a tag or a file. The reply is always
// set, null on any refusal or failure, because an unanswered sendSync would hang the
// renderer; null leaves the window in English.

const { normalizeTag, SUPPORTED_TAGS } = require('../../shared/i18n-utils');
const { readCatalogStrings } = require('../i18n-main');
const { BOOT_LOCALE_CHANNEL } = require('../boot-locale-bridge');

// The largest shipped catalog is about 2 MB; anything far past that is not ours.
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
const BOOTABLE_TAGS = new Set([...SUPPORTED_TAGS, 'qps-ploc']);
const channelsByIpcMain = new WeakMap();

function createBootLocaleChannel({ ipcMain, readCatalog = readCatalogStrings, log = () => {} } = {}) {
  const payloadByTag = new Map();
  const windowsByContentsId = new Map();

  function payloadFor(tag) {
    if (!payloadByTag.has(tag)) {
      const strings = readCatalog(tag, { maxBytes: MAX_CATALOG_BYTES });
      const payload = strings ? Object.freeze({ tag, catalogJson: JSON.stringify(strings) }) : null;
      if (!payload) log('WARN', 'boot_locale.catalog_unavailable', { tag });
      payloadByTag.set(tag, payload);
    }
    return payloadByTag.get(tag);
  }

  // Returns the payload bound to the window, or null (English, unknown tag, bad catalog).
  function prepare(webContents, rawTag, authorize) {
    if (!webContents || !Number.isSafeInteger(webContents.id) || typeof authorize !== 'function') {
      return null;
    }
    const tag = normalizeTag(rawTag);
    const payload = tag !== 'en' && BOOTABLE_TAGS.has(tag) ? payloadFor(tag) : null;
    const contentsId = webContents.id;
    if (!payload) {
      windowsByContentsId.delete(contentsId);
      return null;
    }
    if (!windowsByContentsId.has(contentsId) && typeof webContents.once === 'function') {
      webContents.once('destroyed', () => windowsByContentsId.delete(contentsId));
    }
    windowsByContentsId.set(contentsId, { payload, authorize });
    return payload;
  }

  function handle(event) {
    let reply = null;
    try {
      const entry = windowsByContentsId.get(event?.sender?.id);
      if (entry && entry.authorize(event, { methodPath: BOOT_LOCALE_CHANNEL }) === true) {
        reply = entry.payload;
      }
    } catch (_error) {
      reply = null;
    }
    event.returnValue = reply;
  }

  ipcMain.on(BOOT_LOCALE_CHANNEL, handle);
  return {
    prepare,
    dispose() {
      ipcMain.removeListener(BOOT_LOCALE_CHANNEL, handle);
      windowsByContentsId.clear();
      payloadByTag.clear();
    },
  };
}

// One channel per ipcMain: a window that is created again reuses the registered handler.
function getBootLocaleChannel({ ipcMain, log } = {}) {
  if (!ipcMain || typeof ipcMain.on !== 'function') return null;
  let channel = channelsByIpcMain.get(ipcMain);
  if (!channel) {
    channel = createBootLocaleChannel({ ipcMain, log });
    channelsByIpcMain.set(ipcMain, channel);
  }
  return channel;
}

module.exports = {
  MAX_CATALOG_BYTES,
  createBootLocaleChannel,
  getBootLocaleChannel,
};
