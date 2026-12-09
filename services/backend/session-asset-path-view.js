'use strict';

// Read-time view of saved attachment paths (row 216). Conversations keep the
// absolute asset path of the profile they were written in, and the renderer
// turns it straight into a file:// URL. After the profile moves, each saved path
// the attachment store recognises as `<old root>\attachments\<kind>\<file>` is
// shown under the current root instead. Works on copies: history files and the
// session store's objects are never rewritten.

const path = require('path');

const PATH_KEYS = Object.freeze(['assetPath', 'asset_path']);

// `mapped` is `<current root>\<kind>\<file name>` by construction, the same trust
// a current-root path already has; no realpath per ref (a conversation can hold
// hundreds). Refs repeat across messages and turn events, so one call memoizes.
function mapRef(ref, store, memo) {
  if (!ref || typeof ref !== 'object') return ref;
  let next = ref;
  for (const key of PATH_KEYS) {
    const raw = typeof ref[key] === 'string' ? ref[key].trim() : '';
    if (!raw) continue;
    if (!memo.has(raw)) {
      const normalized = store.normalizeAssetPath(raw);
      memo.set(raw, normalized && normalized !== path.resolve(raw) ? normalized : '');
    }
    const mapped = memo.get(raw);
    if (mapped) {
      if (next === ref) next = { ...ref };
      next[key] = mapped;
    }
  }
  return next;
}

function mapList(list, store, memo) {
  if (!Array.isArray(list)) return list;
  let changed = false;
  const mapped = list.map((ref) => {
    const next = mapRef(ref, store, memo);
    if (next !== ref) changed = true;
    return next;
  });
  return changed ? mapped : list;
}

// A message or turn event: its `attachments` and its tool result's
// `trusted_attachment_refs` (a Python chart, a PDF page image).
function withCurrentAssetPaths(entry, store, memo) {
  if (!entry || typeof entry !== 'object') return entry;
  const attachments = mapList(entry.attachments, store, memo);
  const toolResult = entry.tool_result && typeof entry.tool_result === 'object' ? entry.tool_result : null;
  const refs = toolResult ? mapList(toolResult.trusted_attachment_refs, store, memo) : undefined;
  const refsChanged = Boolean(toolResult) && refs !== toolResult.trusted_attachment_refs;
  if (attachments === entry.attachments && !refsChanged) return entry;
  const next = { ...entry };
  if (attachments !== entry.attachments) next.attachments = attachments;
  if (refsChanged) next.tool_result = { ...toolResult, trusted_attachment_refs: refs };
  return next;
}

function viewWithCurrentAssetPaths(entries, store) {
  if (!Array.isArray(entries) || typeof store?.normalizeAssetPath !== 'function') return entries;
  const memo = new Map();
  return entries.map((entry) => withCurrentAssetPaths(entry, store, memo));
}

module.exports = { viewWithCurrentAssetPaths };
