'use strict';
// Row 214 Q7: a write or edit of a credential file (.env, a private key) is shown and stored as
// "contents hidden". This is the second line after the sidecar's own diff stripping, and it covers
// the tool's own arguments, which never pass through a diff. What is hidden is only what is shown
// and stored: the arguments the sidecar runs with, and the approval's hash, stay the real ones.
const fs = require('node:fs');
const path = require('node:path');
const { isFeatureEnabledByDefault } = require('../feature-flags');
const { isSensitiveFilePath } = require('./sensitive-paths');

const CONTENT_FIELDS = Object.freeze(['content', 'file_content', 'old_string', 'new_string', 'edits']);
const HIDDEN_TEXT = '[contents hidden: sensitive file]';
const COUNT_CAP = 1000000;

function sensitiveGuardEnabled(env = process.env) {
  return isFeatureEnabledByDefault(env?.JENNY_ENABLE_SENSITIVE_PATH_GUARD, true);
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// A symlink or junction inside the project that leads to a credential file.
function linksToSensitiveFile(rootPath, relative) {
  try {
    const realRoot = fs.realpathSync.native(rootPath);
    const full = path.resolve(rootPath, relative);
    let real;
    try {
      real = fs.realpathSync.native(full);
    } catch {
      // A file about to be created: its folder may still be a link to a credential folder.
      real = path.join(fs.realpathSync.native(path.dirname(full)), path.basename(full));
    }
    return isSensitiveFilePath(path.relative(realRoot, real));
  } catch {
    return false; // nothing there to follow
  }
}

function isSensitiveWriteInput(input, { rootPath = null, env } = {}) {
  if (!input || typeof input !== 'object' || !sensitiveGuardEnabled(env)) return false;
  // Both argument names are checked: the card and the tool must not disagree about which one names the file.
  const paths = [textOf(input.path), textOf(input.file_path)].filter(Boolean);
  return paths.some((p) => isSensitiveFilePath(p) || (rootPath && linksToSensitiveFile(rootPath, p)));
}

function lineCount(text) {
  if (typeof text !== 'string' || text === '') return 0;
  const pieces = text.split(/\r\n|\r|\n/);
  return pieces[pieces.length - 1] === '' ? pieces.length - 1 : pieces.length;
}

function editEntries(edits) {
  let list = edits;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { list = null; }
  }
  return Array.isArray(list) ? list : [null];
}

function cap(value) {
  return Math.min(value, COUNT_CAP);
}

// Counts only, never text. Null for an input that was already hidden: its counts are gone.
function hiddenSummary(toolName, input) {
  const source = input && typeof input === 'object' ? input : {};
  if (CONTENT_FIELDS.some((name) => source[name] === HIDDEN_TEXT)) return null;
  if (toolName === 'write_file') {
    return { kind: 'write', lines: cap(lineCount(source.content ?? source.file_content)) };
  }
  const pairs = [];
  if (typeof source.old_string === 'string' || typeof source.new_string === 'string') {
    pairs.push(source);
  }
  if (source.edits !== undefined) pairs.push(...editEntries(source.edits));
  let removed = 0;
  let added = 0;
  for (const pair of pairs) {
    removed += lineCount(pair?.old_string);
    added += lineCount(pair?.new_string);
  }
  return { kind: 'edit', edits: cap(pairs.length), removed_lines: cap(removed), added_lines: cap(added) };
}

function hideSensitiveWriteInput(input) {
  const hidden = { ...input };
  for (const name of CONTENT_FIELDS) {
    if (Object.hasOwn(hidden, name)) hidden[name] = HIDDEN_TEXT;
  }
  return hidden;
}

const DIFF_PATH_FIELDS = ['path', 'file_path', 'filePath', 'relative_path', 'relativePath'];

// A diff for a credential file keeps its counts and path and loses its lines and hashes. `normalized` is
// the diff as stored, `source` the diff as received, `options` the caller's (`input`, `path`, `env`). A
// diff with no path of its own, an absolute one included, is judged by the path of its input.
function hideSensitiveDiff(normalized, source, options = {}) {
  if (!sensitiveGuardEnabled(options.env)) return normalized;
  const input = options.input || {};
  const candidates = [normalized.path, normalized.old_path, ...(normalized.path ? [] : [
    ...DIFF_PATH_FIELDS.map((field) => source[field]), options.path, input.path, input.file_path, input.display_path,
  ])];
  if (!candidates.some((candidate) => typeof candidate === 'string' && isSensitiveFilePath(candidate))) return normalized;
  return {
    ...normalized,
    hunks: [],
    truncated: true,
    truncation_reason: 'sensitive_path',
    body_kind: 'summary_only',
    review_state: normalized.review_state === 'failed' ? 'failed' : 'summary_only',
    before_hash: null,
    after_hash: null,
  };
}

module.exports = {
  CONTENT_FIELDS, HIDDEN_TEXT, sensitiveGuardEnabled, isSensitiveWriteInput, lineCount,
  hiddenSummary, hideSensitiveWriteInput, hideSensitiveDiff,
};
