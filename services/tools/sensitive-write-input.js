'use strict';
// Row 214 Q7: a write or edit of a credential file (.env, a private key) is shown and stored as
// "contents hidden". This is the second line after the sidecar's own diff stripping, and it covers
// the tool's own arguments, which never pass through a diff. What is hidden is only what is shown
// and stored: the arguments the sidecar runs with, and the approval's hash, stay the real ones.
const fs = require('node:fs');
const path = require('node:path');
const { isFeatureEnabledByDefault } = require('../feature-flags');
const { isSensitiveFilePath } = require('./sensitive-paths');
const { leadsToOtherPc } = require('./tool-path-policy');

const CONTENT_FIELDS = Object.freeze(['content', 'file_content', 'old_string', 'new_string', 'edits']);
const HIDDEN_TEXT = '[contents hidden: sensitive file]';
const COUNT_CAP = 1000000;
const MAX_EXACT_BYTES = 32 * 1024;
const WRITE_TOOLS = new Set(['write_file', 'edit_file']);
const SHA256_HEX = /^[0-9a-f]{64}$/;

function sensitiveGuardEnabled(env = process.env) {
  return isFeatureEnabledByDefault(env?.JENNY_ENABLE_SENSITIVE_PATH_GUARD, true);
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function resolveRealWithMissingTail(targetPath) {
  let cursor = targetPath;
  const tail = [];
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const real = fs.realpathSync.native(cursor);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) throw error;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
  throw new Error('path depth exceeded');
}

// A symlink or junction inside the project that leads to a credential file.
function linksToSensitiveFile(rootPath, relative, memo = null) {
  const full = path.resolve(rootPath, relative);
  const key = memo?.byPath ? `${rootPath}\0${relative}` : '';
  if (key && memo.byPath.has(key)) return memo.byPath.get(key);
  if (leadsToOtherPc(full, rootPath)) return false; // another PC's file: never looked up
  let result;
  try {
    let realRoot = memo && memo.realRootRoot === rootPath ? memo.realRoot : null;
    if (!realRoot) {
      realRoot = fs.realpathSync.native(rootPath);
      if (memo) {
        memo.realRootRoot = rootPath;
        memo.realRoot = realRoot;
      }
    }
    const real = resolveRealWithMissingTail(full);
    result = isSensitiveFilePath(path.relative(realRoot, real));
  } catch {
    result = false; // nothing there to follow
  }
  if (key) memo.byPath.set(key, result);
  return result;
}

function isSensitiveProjectPath(relativePath, rootPath = null, env = process.env, memo = null) {
  if (!sensitiveGuardEnabled(env)) return false;
  const candidate = textOf(relativePath);
  if (!candidate) return false;
  return isSensitiveFilePath(candidate) || Boolean(rootPath && linksToSensitiveFile(rootPath, candidate, memo));
}

function isSensitiveWriteInput(input, { rootPath = null, env, sensitiveMemo = null } = {}) {
  if (!input || typeof input !== 'object' || !sensitiveGuardEnabled(env)) return false;
  // Both argument names are checked: the card and the tool must not disagree about which one names the file.
  const paths = [textOf(input.path), textOf(input.file_path)].filter(Boolean);
  return paths.some((p) => isSensitiveFilePath(p) || (rootPath && linksToSensitiveFile(rootPath, p, sensitiveMemo)));
}

// Row 214 S7: metadata saved beside a hidden tool_use row so a parked sensitive write can be
// allowed from the parked list or a phone while staying bound to the real input's exact digest.
function buildSensitiveWriteMeta(input, exactApproval, inputDigestFn) {
  if (!exactApproval?.sensitive || !SHA256_HEX.test(String(exactApproval.sha256 || ''))) return null;
  if (!Number.isSafeInteger(exactApproval.bytes) || exactApproval.bytes < 0 || exactApproval.bytes > MAX_EXACT_BYTES) return null;
  const inputSha256 = typeof inputDigestFn === 'function' ? inputDigestFn(input) : '';
  const storedSha256 = typeof inputDigestFn === 'function' ? inputDigestFn(hideSensitiveWriteInput(input)) : '';
  if (!SHA256_HEX.test(String(inputSha256 || '')) || !SHA256_HEX.test(String(storedSha256 || ''))) return null;
  return {
    input_sha256: inputSha256,
    stored_sha256: storedSha256,
    exact_sha256: exactApproval.sha256,
    bytes: exactApproval.bytes,
    hidden: exactApproval.hidden && typeof exactApproval.hidden === 'object' ? exactApproval.hidden : null,
  };
}

function rebuildHiddenExactApproval(toolName, toolCall, expectedInputSha256, buildExact, options = {}) {
  if (!WRITE_TOOLS.has(toolName)) return null;
  const input = toolCall?.input;
  const meta = toolCall?.sensitive_write;
  if (!input || typeof input !== 'object' || !meta || typeof meta !== 'object') return null;
  if (meta.input_sha256 !== expectedInputSha256 || !SHA256_HEX.test(String(meta.exact_sha256 || ''))) return null;
  if (!SHA256_HEX.test(String(meta.stored_sha256 || ''))) return null;
  if (!Number.isSafeInteger(meta.bytes) || meta.bytes < 0 || meta.bytes > MAX_EXACT_BYTES) return null;
  if (typeof options.inputDigestFn !== 'function' || options.inputDigestFn(input) !== meta.stored_sha256) return null;
  if (!CONTENT_FIELDS.some((name) => input[name] === HIDDEN_TEXT)) return null;
  const built = buildExact(toolName, input, options);
  if (!built || built.too_large === true || !Array.isArray(built.fields)) return null;
  const fields = built.fields.filter((field) => !CONTENT_FIELDS.includes(field?.name));
  if (!fields.length) return null;
  return {
    schema_version: 1,
    fields,
    bytes: meta.bytes,
    sha256: meta.exact_sha256,
    sensitive: true,
    hidden: meta.hidden && typeof meta.hidden === 'object' ? meta.hidden : null,
  };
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
  const rootPath = options.rootPath || null;
  const matches = (candidate) => typeof candidate === 'string'
    && (isSensitiveFilePath(candidate) || Boolean(rootPath && linksToSensitiveFile(rootPath, candidate)));
  if (!candidates.some(matches)) return normalized;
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
  CONTENT_FIELDS, HIDDEN_TEXT, sensitiveGuardEnabled, linksToSensitiveFile, isSensitiveProjectPath,
  isSensitiveWriteInput, buildSensitiveWriteMeta, rebuildHiddenExactApproval, lineCount,
  hiddenSummary, hideSensitiveWriteInput, hideSensitiveDiff,
};
