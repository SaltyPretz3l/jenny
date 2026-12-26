'use strict';

// Row 257 Wave 5: the specialist files of one folder: `<project>/.jenny/agents` or `<userData>/agents`. Only direct
// `*.md` children that are real files inside the real folder count; a link, a junction or a folder standing in for
// one is refused. Reads are synchronous and return the bytes once, so what is hashed is what is parsed and used.

const fs = require('node:fs');
const path = require('node:path');
const { ensureJennyDirGitignoreSync, JENNY_STATE_DIR_NAME } = require('../jenny-project-dir');
const { readDurableBytes, writeAtomicSync } = require('../shared/durable-fs');
const { ID_RE, LIMITS, parseDefinition, slugOf } = require('./specialist-definition');

const AGENTS_DIR = 'agents';
const MAX_FILES = 64;
const FILE_RE = /^[^\\/:*?"<>|\u0000-\u001f]{1,120}\.md$/iu; // eslint-disable-line no-control-regex

const real = (target) => (fs.realpathSync.native || fs.realpathSync)(target);
const same = (left, right) => (process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right);
const failed = (code) => Object.assign(new Error(code), { code });

// `{ kind: 'project', root }` or `{ kind: 'personal', folder }` -> the folder path, or null when it does not exist.
// Every segment Jenny owns must be a real folder, so nothing under it can lead outside.
function openFolder(place, { create = false } = {}) {
  const segments = place.kind === 'project'
    ? [path.join(real(place.root), JENNY_STATE_DIR_NAME), path.join(real(place.root), JENNY_STATE_DIR_NAME, AGENTS_DIR)]
    : [place.folder];
  for (const [index, segment] of segments.entries()) {
    let stat = fs.lstatSync(segment, { throwIfNoEntry: false });
    if (!stat && !create) return null;
    if (!stat) {
      fs.mkdirSync(segment, { recursive: place.kind === 'personal', mode: 0o700 });
      stat = fs.lstatSync(segment);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink() || (place.kind === 'project' && !same(real(segment), segment))) throw failed('unsafe_path');
    if (create && place.kind === 'project' && index === 0) ensureJennyDirGitignoreSync(segment);
  }
  return segments.at(-1);
}

function readFile(folder, file) {
  const target = path.join(folder, file);
  let bytes;
  try {
    bytes = readDurableBytes(target, { maxBytes: LIMITS.fileBytes, verifyPathIdentity: true, invalidFileError: 'unsafe_file' });
    if (bytes && !same(path.dirname(real(target)), real(folder))) return { file, ok: false, code: 'unsafe_path' };
  } catch (error) {
    const size = fs.statSync(target, { throwIfNoEntry: false })?.size;
    return { file, ok: false, code: size > LIMITS.fileBytes ? 'too_large' : error?.message === 'unsafe_file' ? 'unsafe_path' : 'unreadable' };
  }
  if (bytes === null) return { file, ok: false, code: 'missing' };
  return { file, ...parseDefinition(bytes, { fallbackId: slugOf(file.slice(0, -3)) }) };
}

// `seen` (full path -> { stamp, row }) skips a file whose identity, size and times are as they were.
function readUnlessSame(folder, file, seen) {
  const target = path.join(folder, file);
  const stat = seen ? fs.lstatSync(target, { throwIfNoEntry: false, bigint: true }) : null;
  if (!stat) return readFile(folder, file);
  const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  const kept = seen.get(target);
  if (kept?.stamp === stamp) return kept.row;
  const row = readFile(folder, file);
  if (seen.size >= 4 * MAX_FILES) seen.clear();
  seen.set(target, { stamp, row });
  return row;
}

/**
 * Every specialist file of the folder, in name order. Two files that name one id are both unusable.
 * @param {Map} [seen] rows of an earlier list to reuse; only for a list nothing is started from
 * @returns {{ state: 'ok'|'none'|'unsafe'|'too_many', files: object[] }}
 */
function listFolder(place, seen = null) {
  let folder;
  let entries;
  try {
    folder = openFolder(place);
    if (!folder) return { state: 'none', files: [] };
    entries = fs.readdirSync(folder, { withFileTypes: true }).filter((entry) => FILE_RE.test(entry.name) && !entry.isDirectory());
  } catch (error) {
    return { state: error?.code === 'unsafe_path' ? 'unsafe' : 'none', files: [] };
  }
  if (entries.length > MAX_FILES) return { state: 'too_many', files: [] };
  const files = entries.map((entry) => entry.name).sort().map((name) => readUnlessSame(folder, name, seen));
  const idOf = (row) => (row.ok ? row.definition.id : '');
  const count = new Map();
  for (const row of files) if (idOf(row)) count.set(idOf(row), (count.get(idOf(row)) || 0) + 1);
  return { state: 'ok', files: files.map((row) => (count.get(idOf(row)) > 1
    ? { ...row, ok: false, code: 'duplicate_id', id: idOf(row) } : row)) };
}

/** Writes one file whole. `expectedSha256`: the version being replaced, or '' for a new file that must not exist. */
function writeFile(place, file, text, expectedSha256 = '') {
  if (!FILE_RE.test(file) || !ID_RE.test(slugOf(file.slice(0, -3)))) throw failed('bad_file_name');
  const folder = openFolder(place, { create: true });
  const target = path.join(folder, file);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw failed('unsafe_path');
  if (stat ? !expectedSha256 || readFile(folder, file).sha256 !== expectedSha256 : Boolean(expectedSha256)) {
    throw failed(expectedSha256 ? 'changed' : 'exists');
  }
  writeAtomicSync(target, text, { chmodDir: false, tempPrefix: '.specialist-' });
  return readFile(folder, file);
}

/** The full path of one listed file, for the caller that moves it to the recycle bin or opens it. */
function pathOf(place, file) {
  if (!FILE_RE.test(file)) throw failed('bad_file_name');
  const folder = openFolder(place);
  if (!folder) throw failed('missing');
  const target = path.join(folder, file);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) throw failed('missing');
  if (!stat.isFile() || stat.isSymbolicLink()) throw failed('unsafe_path');
  return target;
}

module.exports = { AGENTS_DIR, FILE_RE, MAX_FILES, listFolder, openFolder, pathOf, writeFile };
