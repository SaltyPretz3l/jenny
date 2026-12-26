'use strict';

// Row 252: items left out of an allowed folder (file-access-rules.js, owner pick D1 A, 2026-12-23).
// An exclusion belongs to one folder rule, names one file or folder inside it by its real path, and
// wins over every rule of the project, a separate file rule included. Names are compared with case and
// Unicode composition folded on every OS: two spellings may be one item on this disk, and an exclusion
// may refuse too much but never too little.

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { isPlainObject } = require('../value-utils');
const { MAX_PATH_CHARS, isSameOrWithin, pathApi, refusalMessage } = require('./file-access-target');

const MAX_EXCLUSIONS_PER_RULE = 50;
const MAX_EXCLUSIONS_TOTAL = 500;
const EXCLUSION_KEYS = 'id,kind,path';
const EXCLUSION_ID_RE = /^fax_[0-9a-f]{32}$/u;

function comparable(value) {
  return String(value).normalize('NFC').toLowerCase();
}

function insideExclusion(target, excludedPath, platform) {
  return isSameOrWithin(comparable(target), comparable(excludedPath), platform);
}

function validExclusions(rule) {
  const list = rule.exclusions;
  return Array.isArray(list) && list.length <= MAX_EXCLUSIONS_PER_RULE && (rule.kind === 'folder' || list.length === 0)
    && new Set(list.map((entry) => entry?.id)).size === list.length
    && list.every((entry) => isPlainObject(entry) && Object.keys(entry).sort().join() === EXCLUSION_KEYS
      && EXCLUSION_ID_RE.test(entry.id) && ['file', 'folder'].includes(entry.kind)
      && typeof entry.path === 'string' && entry.path.length > 0 && entry.path.length <= MAX_PATH_CHARS
      && !entry.path.includes('\0'));
}

function copyRule(rule) {
  return { ...rule, exclusions: rule.exclusions.map((entry) => ({ ...entry })) };
}

function isLeftOut(target, rules, platform) {
  return rules.some((rule) => rule.exclusions.some((entry) => insideExclusion(target, entry.path, platform)));
}

// What the project's rules leave out inside `folder`.
function excludedFrom(folder, rules, platform) {
  return rules.flatMap((rule) => rule.exclusions)
    .filter((entry) => isSameOrWithin(comparable(entry.path), comparable(folder), platform))
    .map((entry) => entry.path);
}

// The real path of a chosen item: a plain file or folder strictly inside the rule's folder. A link is
// refused, since leaving out the link would not leave out what it leads to.
function inspectExclusion(rawPath, { rule, kind, fsImpl = fs, platform = process.platform }) {
  const refuse = (code, message) => ({ ok: false, code, message });
  if (!['file', 'folder'].includes(kind) || typeof rawPath !== 'string' || !rawPath || rawPath.length > MAX_PATH_CHARS) {
    return refuse('invalid_target', 'Choose a file or a folder.');
  }
  let real;
  let status;
  try {
    status = fsImpl.lstatSync(rawPath);
    real = (fsImpl.realpathSync.native || fsImpl.realpathSync)(rawPath);
  } catch (_error) {
    return refuse('invalid_target', refusalMessage(kind, 'not_found'));
  }
  if (status.isSymbolicLink()) return refuse('invalid_target', refusalMessage(kind, 'link_in_path'));
  if (!(kind === 'folder' ? status.isDirectory() : status.isFile())) {
    return refuse('invalid_target', refusalMessage(kind, kind === 'folder' ? 'not_folder' : 'not_regular_file'));
  }
  if (!isSameOrWithin(real, rule.path, platform) || isSameOrWithin(rule.path, real, platform)) {
    return refuse('not_in_folder', `Choose something inside ${pathApi(platform).basename(rule.path) || rule.path}.`);
  }
  return { ok: true, path: real };
}

// A row for Settings; `status` is the item's lstat, or null when it was moved or deleted.
function exclusionRow(entry, status, platform) {
  const present = Boolean(status) && (entry.kind === 'folder' ? status.isDirectory() : status.isFile());
  return { ...entry, name: pathApi(platform).basename(entry.path) || entry.path, status: present ? 'ok' : 'missing' };
}

function listExclusions(rule, { fsImpl = fs, platform = process.platform } = {}) {
  return rule.exclusions.map((entry) => {
    let status = null;
    try { status = fsImpl.lstatSync(entry.path); } catch (_error) { /* missing */ }
    return exclusionRow(entry, status, platform);
  });
}

// The same without holding the window up while a slow drive answers.
async function listExclusionsAsync(rule, { fsImpl = fs, platform = process.platform } = {}) {
  if (!fsImpl.promises?.lstat) return listExclusions(rule, { fsImpl, platform });
  return Promise.all(rule.exclusions.map(async (entry) => (
    exclusionRow(entry, await fsImpl.promises.lstat(entry.path).catch(() => null), platform))));
}

function newExclusionId() {
  return `fax_${randomUUID().replace(/-/gu, '')}`;
}

module.exports = {
  MAX_EXCLUSIONS_PER_RULE, MAX_EXCLUSIONS_TOTAL, copyRule, excludedFrom, inspectExclusion, isLeftOut,
  listExclusions, listExclusionsAsync, newExclusionId, validExclusions,
};
