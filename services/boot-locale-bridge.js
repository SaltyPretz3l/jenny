'use strict';

// Boot locale (row 263): the active UI catalog reaches a sandboxed window before its first
// paint without a second, script-wrapped copy of every locale on disk. Main reads
// locales/<tag>.json before loadFile (services/main/boot-locale.js); the preload asks for it
// once, synchronously, and only when the language main projected in the page URL is not
// English, so an English start makes no request at all. renderer/shared/i18n-bootstrap.js
// loads the exposed catalog. This file is bundled into the sandboxed preloads: it must not
// require Node modules.

const BOOT_LOCALE_CHANNEL = 'i18n:boot-locale';
const BOOT_LOCALE_GLOBAL = 'jennyBootLocale';
const UI_LANGUAGE_QUERY_KEY = 'jennyUiLanguage';

function projectedLanguage(search) {
  try {
    const value = new URLSearchParams(String(search || '')).get(UI_LANGUAGE_QUERY_KEY);
    return typeof value === 'string' ? value.trim() : '';
  } catch (_error) {
    return '';
  }
}

function isEnglish(tag) {
  const lower = String(tag || '').toLowerCase();
  return lower === '' || lower === 'en' || lower.startsWith('en-');
}

function validPayload(reply) {
  return Boolean(reply)
    && typeof reply === 'object'
    && typeof reply.tag === 'string'
    && typeof reply.catalogJson === 'string';
}

// Returns the payload it exposed, or null. Never throws: a missing catalog leaves English.
function exposeBootLocale({ contextBridge, ipcRenderer, search } = {}) {
  if (isEnglish(projectedLanguage(search))) return null;
  let reply;
  try {
    reply = ipcRenderer.sendSync(BOOT_LOCALE_CHANNEL);
  } catch (_error) {
    reply = null;
  }
  if (!validPayload(reply)) return null;
  const payload = Object.freeze({ tag: reply.tag, catalogJson: reply.catalogJson });
  try {
    contextBridge.exposeInMainWorld(BOOT_LOCALE_GLOBAL, payload);
  } catch (_error) {
    return null;
  }
  return payload;
}

module.exports = {
  BOOT_LOCALE_CHANNEL,
  BOOT_LOCALE_GLOBAL,
  UI_LANGUAGE_QUERY_KEY,
  exposeBootLocale,
  isEnglish,
  projectedLanguage,
};
