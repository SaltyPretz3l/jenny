'use strict';

// The shape of a locales/<tag>.json catalog, shared by the validator and the translation
// pass. The app reads the same files (services/i18n-main.js, services/main/boot-locale.js,
// renderer/browser/browser-i18n.js); there is no second, script-wrapped copy (row 263).

function compareOrdinal(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// A flat key-to-text object, or { tag, strings } naming this tag. Throws on anything else.
function parseCatalog(parsed, tag) {
  if (!isPlainObject(parsed)) throw new Error('catalog must be a JSON object');
  const wrapped = Object.prototype.hasOwnProperty.call(parsed, 'strings');
  const strings = wrapped ? parsed.strings : parsed;
  if (!isPlainObject(strings)) throw new Error('strings must be a JSON object');
  if (wrapped && parsed.tag !== tag) throw new Error(`tag must match filename (${tag})`);
  for (const [key, value] of Object.entries(strings)) {
    if (typeof value !== 'string') throw new Error(`${key}: value must be a string`);
  }
  return strings;
}

module.exports = { compareOrdinal, parseCatalog };
