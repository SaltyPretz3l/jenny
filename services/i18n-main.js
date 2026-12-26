'use strict';

const fs = require('fs');
const path = require('path');

const { interpolate, normalizeTag } = require('../shared/i18n-utils');
const { isRecord: isPlainObject } = require('./value-utils');

let mainTranslator = null;

function registerMainTranslator(instance) {
  mainTranslator = instance;
}

function t(key, englishDefault, params) {
  return mainTranslator
    ? mainTranslator.t(key, englishDefault, params)
    : interpolate(englishDefault, params);
}

function mapAppLocaleToUiLanguage(locale) {
  return normalizeTag(locale);
}

function resolveUiLanguage({ env = process.env, shellConfigService } = {}) {
  const override = typeof env?.JENNY_UI_LANGUAGE === 'string'
    ? env.JENNY_UI_LANGUAGE.trim()
    : '';
  if (override) return normalizeTag(override);
  return shellConfigService?.getUiLanguage?.() || 'en';
}

const DEFAULT_LOCALES_DIR = path.join(__dirname, '..', 'locales');

// Reads locales/<tag>.json for an already-normalized tag. Returns a null-prototype
// key-to-text map, or null for a missing, oversized or malformed catalog. The shipped
// file is a flat key-to-text object; a wrapped { tag, strings } catalog is accepted when
// it names this tag (the two shapes scripts/i18n/catalog-format.js parses).
function readCatalogStrings(tag, {
  localesDir = DEFAULT_LOCALES_DIR,
  readFileSync = fs.readFileSync,
  maxBytes = Infinity,
} = {}) {
  try {
    const text = readFileSync(path.join(localesDir, `${tag}.json`), 'utf8');
    if (Buffer.byteLength(text, 'utf8') > maxBytes) return null;
    const catalog = JSON.parse(text);
    if (!isPlainObject(catalog)) return null;
    const wrapped = Object.prototype.hasOwnProperty.call(catalog, 'strings');
    const source = wrapped ? catalog.strings : catalog;
    if (!isPlainObject(source) || (wrapped && normalizeTag(catalog.tag) !== tag)) return null;
    const strings = Object.create(null);
    for (const [key, value] of Object.entries(source)) {
      if (typeof value === 'string') strings[key] = value;
    }
    return strings;
  } catch (_error) {
    return null;
  }
}

function createI18nMain({
  localesDir = DEFAULT_LOCALES_DIR,
  readFileSync = fs.readFileSync,
  log = () => {},
} = {}) {
  const catalogCache = new Map();
  let activeLocale = 'en';
  let activeStrings = null;

  function setLocale(tag) {
    activeLocale = normalizeTag(tag);
    if (activeLocale === 'en') {
      activeStrings = null;
      return activeLocale;
    }
    if (!catalogCache.has(activeLocale)) {
      const strings = readCatalogStrings(activeLocale, { localesDir, readFileSync });
      catalogCache.set(activeLocale, strings);
      if (!strings) log('WARN', 'i18n_main.catalog_unavailable', { tag: activeLocale });
    }
    activeStrings = catalogCache.get(activeLocale);
    return activeLocale;
  }

  function locale() {
    return activeLocale;
  }

  function t(key, englishDefault, params) {
    const template = activeStrings && typeof key === 'string'
      && Object.prototype.hasOwnProperty.call(activeStrings, key)
      ? activeStrings[key]
      : englishDefault;
    return interpolate(template, params);
  }

  return { setLocale, locale, t };
}

module.exports = {
  createI18nMain,
  mapAppLocaleToUiLanguage,
  readCatalogStrings,
  registerMainTranslator,
  resolveUiLanguage,
  t,
};
