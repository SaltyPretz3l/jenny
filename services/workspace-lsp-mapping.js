'use strict';

// Row 224 slices C2 and C3 (the IDE language servers spec): what
// crosses between a language server and the editor, checked and reshaped in the main
// process. The renderer names files by project-relative path; a server names them by
// `file:` URI in its own spelling. Everything a server sends is untrusted: a location
// outside the project is dropped, an edit that touches a file outside it (or creates,
// renames or deletes a file) is refused whole, and every list and string is bounded.
//
// Pure functions over plain data; the only disk access is `containedPath`, which checks a
// path the renderer sends against the project's real folder.

const fs = require('node:fs');
const path = require('node:path');

const { pathToUri, uriToPath } = require('./workspace-lsp-protocol');

const MAX_PATH_CHARS = 1024;
const MAX_LOCATIONS = 1000;
const MAX_SYMBOLS = 500;
const MAX_DOCUMENT_SYMBOLS = 5000;
const MAX_DIAGNOSTICS = 500;
const MAX_RELATED = 20;
const MAX_MESSAGE_CHARS = 1000;
const MAX_SHORT_CHARS = 256;
const MAX_DATA_BYTES = 2048;
const MAX_EDIT_FILES = 500;
const MAX_EDITS = 5000;
const MAX_ACTIONS = 100;
const MAX_POSITION = 10_000_000;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// eslint-disable-next-line no-control-regex
const hasControl = (text) => /[\u0000-\u001f]/.test(text);
const short = (value, max = MAX_SHORT_CHARS) => (typeof value === 'string' ? value.slice(0, max) : '');

function pathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function isWithin(base, target, platform) {
  const api = pathApi(platform);
  const relative = api.relative(base, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${api.sep}`) && !api.isAbsolute(relative));
}

/**
 * A project-relative path the renderer sent, cleaned: forward slashes, no `.`, `..` or
 * empty parts, not absolute, no control characters. Null when it is none of that.
 */
function cleanRelativePath(value) {
  if (typeof value !== 'string' || value === '' || value.length > MAX_PATH_CHARS || hasControl(value)) return null;
  const parts = value.replace(/\\/g, '/').split('/');
  if (/^[A-Za-z]:$/.test(parts[0]) || parts[0] === '') return null;
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null;
  return parts.join('/');
}

/**
 * The absolute path of `relative` under `root` when its real path stays inside the
 * project's real folder (a link out of the project is refused). A file that does not
 * exist yet is checked through its folder. Answers `{ ok, file }` or `{ ok: false, code }`.
 */
async function containedPath(root, relative, { fsImpl = fs, platform = process.platform } = {}) {
  const clean = cleanRelativePath(relative);
  if (!clean) return { ok: false, code: 'bad_path' };
  const api = pathApi(platform);
  const file = api.join(root, ...clean.split('/'));
  let realRoot;
  try {
    realRoot = await fsImpl.promises.realpath(root);
  } catch (_error) {
    return { ok: false, code: 'no_root' };
  }
  let real;
  try {
    real = await fsImpl.promises.realpath(file);
  } catch (error) {
    if (error?.code !== 'ENOENT') return { ok: false, code: 'unreadable' };
    try {
      real = api.join(await fsImpl.promises.realpath(api.dirname(file)), api.basename(file));
    } catch (_error) {
      return { ok: false, code: 'not_found' };
    }
  }
  return isWithin(realRoot, real, platform) ? { ok: true, file, path: clean } : { ok: false, code: 'outside_root' };
}

/**
 * Maps between a server's URIs and project-relative paths for one project. `realRoot` is
 * the project's real folder: a server may answer with either spelling.
 */
function createPathMapper({ root, realRoot = root, platform = process.platform }) {
  const api = pathApi(platform);
  const bases = [...new Set([root, realRoot].filter(Boolean))];

  /** The project-relative path (forward slashes) a `file:` URI names, or null when it is outside the project. */
  function toRelative(uri) {
    const file = uriToPath(uri);
    if (!file || !api.isAbsolute(file)) return null;
    for (const base of bases) {
      if (!isWithin(base, file, platform)) continue;
      const relative = api.relative(base, file).split(api.sep).join('/');
      return relative === '' ? null : cleanRelativePath(relative); // bounded, no control characters
    }
    return null;
  }

  /** The URI the server was given for a project-relative path. */
  function toUri(relative) {
    return pathToUri(api.join(root, ...relative.split('/')));
  }

  return { toRelative, toUri };
}

// ---- shapes -----------------------------------------------------------------------------

function cleanPosition(value) {
  if (!isPlainObject(value)) return null;
  const { line, character } = value;
  if (!Number.isInteger(line) || !Number.isInteger(character)) return null;
  if (line < 0 || character < 0 || line > MAX_POSITION || character > MAX_POSITION) return null;
  return { line, character };
}

function cleanRange(value) {
  if (!isPlainObject(value)) return null;
  const start = cleanPosition(value.start);
  const end = cleanPosition(value.end);
  return start && end ? { start, end } : null;
}

function jsonBytes(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value ?? null), 'utf8');
  } catch (_error) {
    return Infinity;
  }
}

function cleanCode(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') return value.slice(0, 64);
  return undefined;
}

/** One location `{ path, range }` from a Location or LocationLink, or null when outside the project. */
function mapLocation(value, mapper) {
  if (!isPlainObject(value)) return null;
  const isLink = typeof value.targetUri === 'string';
  const relative = mapper.toRelative(isLink ? value.targetUri : value.uri);
  const range = cleanRange(isLink ? (value.targetSelectionRange || value.targetRange) : value.range);
  if (!relative || !range) return null;
  const location = { path: relative, range };
  const origin = isLink ? cleanRange(value.originSelectionRange) : null;
  if (origin) location.originSelectionRange = origin;
  return location;
}

/** `definition` and `references` answers: a flat list of `{ path, range }` inside the project. */
function mapLocations(result, mapper) {
  const list = Array.isArray(result) ? result : (result ? [result] : []);
  return list.slice(0, MAX_LOCATIONS).map((item) => mapLocation(item, mapper)).filter(Boolean);
}

/** `workspace/symbol`: `{ name, kind, containerName, path, range }` inside the project. */
function mapWorkspaceSymbols(result, mapper) {
  if (!Array.isArray(result)) return [];
  const symbols = [];
  for (const item of result) {
    if (symbols.length >= MAX_SYMBOLS) break;
    if (!isPlainObject(item) || !isPlainObject(item.location) || typeof item.name !== 'string') continue;
    const relative = mapper.toRelative(item.location.uri);
    if (!relative) continue;
    const symbol = { name: short(item.name), kind: Number.isInteger(item.kind) ? item.kind : 0, containerName: short(item.containerName), path: relative };
    const range = cleanRange(item.location.range);
    if (range) symbol.range = range;
    symbols.push(symbol);
  }
  return symbols;
}

/**
 * `textDocument/documentSymbol`: a DocumentSymbol tree is handed on bounded (names and
 * details cut, at most 5,000 nodes); a flat SymbolInformation list keeps the entries in
 * the project, each with `path`.
 */
function mapDocumentSymbols(result, mapper) {
  if (!Array.isArray(result)) return [];
  let budget = MAX_DOCUMENT_SYMBOLS;
  function node(item, depth) {
    if (budget <= 0 || !isPlainObject(item) || typeof item.name !== 'string') return null;
    if (isPlainObject(item.location)) {
      const relative = mapper.toRelative(item.location.uri);
      const range = cleanRange(item.location.range);
      if (!relative || !range) return null;
      budget -= 1;
      return { name: short(item.name), kind: Number.isInteger(item.kind) ? item.kind : 0, containerName: short(item.containerName), path: relative, range };
    }
    const range = cleanRange(item.range);
    const selectionRange = cleanRange(item.selectionRange) || range;
    if (!range) return null;
    budget -= 1;
    const out = { name: short(item.name), detail: short(item.detail), kind: Number.isInteger(item.kind) ? item.kind : 0, range, selectionRange };
    if (Array.isArray(item.children) && depth < 32) out.children = item.children.map((child) => node(child, depth + 1)).filter(Boolean);
    return out;
  }
  return result.map((item) => node(item, 0)).filter(Boolean);
}

function cleanTextEdits(edits, counter) {
  if (!Array.isArray(edits)) return null;
  const out = [];
  for (const edit of edits) {
    if (!isPlainObject(edit) || typeof edit.newText !== 'string') return null;
    const range = cleanRange(edit.range);
    if (!range) return null;
    counter.count += 1;
    if (counter.count > MAX_EDITS) return null;
    out.push({ range, newText: edit.newText });
  }
  return out;
}

/**
 * A WorkspaceEdit as `{ ok: true, edit: { changes: [{ path, edits }] } }`, or a refusal:
 * `outside_root` when any file is outside the project, `unsupported_edit` for a file
 * create, rename or delete, `too_large` past the bounds, `bad_edit` for anything malformed.
 */
function mapWorkspaceEdit(value, mapper) {
  if (!isPlainObject(value)) return { ok: false, code: 'bad_edit' };
  const counter = { count: 0 };
  const byPath = new Map();
  function add(uri, edits) {
    const relative = mapper.toRelative(uri);
    if (!relative) return 'outside_root';
    const cleaned = cleanTextEdits(edits, counter);
    if (!cleaned) return counter.count > MAX_EDITS ? 'too_large' : 'bad_edit';
    if (!byPath.has(relative) && byPath.size >= MAX_EDIT_FILES) return 'too_large';
    byPath.set(relative, [...(byPath.get(relative) || []), ...cleaned]);
    return '';
  }
  if (Array.isArray(value.documentChanges)) {
    for (const change of value.documentChanges) {
      if (!isPlainObject(change)) return { ok: false, code: 'bad_edit' };
      if (typeof change.kind === 'string') return { ok: false, code: 'unsupported_edit' };
      if (!isPlainObject(change.textDocument)) return { ok: false, code: 'bad_edit' };
      const problem = add(change.textDocument.uri, change.edits);
      if (problem) return { ok: false, code: problem };
    }
  } else if (isPlainObject(value.changes)) {
    for (const [uri, edits] of Object.entries(value.changes)) {
      const problem = add(uri, edits);
      if (problem) return { ok: false, code: problem };
    }
  } else if (value.documentChanges !== undefined || value.changes !== undefined) {
    return { ok: false, code: 'bad_edit' };
  }
  return { ok: true, edit: { changes: [...byPath].map(([relative, edits]) => ({ path: relative, edits })) } };
}

function mapCommand(value) {
  if (!isPlainObject(value) || typeof value.command !== 'string') return null;
  const command = { title: short(value.title), command: short(value.command) };
  if (Array.isArray(value.arguments) && jsonBytes(value.arguments) <= 64 * 1024) command.arguments = value.arguments;
  return command;
}

/**
 * One code action, quick fixes only. Its edit is mapped (an edit that cannot be mapped
 * drops the action); its diagnostics keep only what the editor matches on.
 */
function mapCodeAction(item, mapper) {
  if (!isPlainObject(item)) return null;
  if (typeof item.command === 'string') return null; // a bare Command has no kind: not a quick fix
  if (typeof item.kind !== 'string' || !(item.kind === 'quickfix' || item.kind.startsWith('quickfix.'))) return null;
  const action = { title: short(item.title), kind: short(item.kind, 64) };
  if (item.isPreferred === true) action.isPreferred = true;
  if (item.edit !== undefined) {
    const mapped = mapWorkspaceEdit(item.edit, mapper);
    if (!mapped.ok) return null;
    action.edit = mapped.edit;
  }
  const command = mapCommand(item.command);
  if (command) action.command = command;
  if (Array.isArray(item.diagnostics)) action.diagnostics = item.diagnostics.slice(0, 20).map((d) => mapDiagnostic(d, mapper)).filter(Boolean);
  if (item.data !== undefined && jsonBytes(item.data) <= MAX_DATA_BYTES) action.data = item.data;
  return action;
}

function mapCodeActions(result, mapper) {
  if (!Array.isArray(result)) return [];
  return result.slice(0, MAX_ACTIONS).map((item) => mapCodeAction(item, mapper)).filter(Boolean);
}

/** One diagnostic, bounded; related locations outside the project are dropped; links are not passed on. */
function mapDiagnostic(value, mapper) {
  if (!isPlainObject(value) || typeof value.message !== 'string') return null;
  const range = cleanRange(value.range);
  if (!range) return null;
  const diagnostic = { range, message: value.message.slice(0, MAX_MESSAGE_CHARS) };
  if ([1, 2, 3, 4].includes(value.severity)) diagnostic.severity = value.severity;
  const code = cleanCode(value.code);
  if (code !== undefined) diagnostic.code = code;
  if (typeof value.source === 'string') diagnostic.source = value.source.slice(0, 64);
  if (Array.isArray(value.tags)) diagnostic.tags = value.tags.filter((tag) => tag === 1 || tag === 2).slice(0, 2);
  if (Array.isArray(value.relatedInformation)) {
    const related = [];
    for (const item of value.relatedInformation.slice(0, MAX_RELATED)) {
      const location = isPlainObject(item) ? mapLocation(item.location, mapper) : null;
      if (location && typeof item.message === 'string') related.push({ ...location, message: item.message.slice(0, MAX_MESSAGE_CHARS) });
    }
    if (related.length) diagnostic.relatedInformation = related;
  }
  if (value.data !== undefined && jsonBytes(value.data) <= MAX_DATA_BYTES) diagnostic.data = value.data;
  return diagnostic;
}

/** A `publishDiagnostics` notification as `{ path, version, diagnostics }`, or null when the file is outside the project. */
function mapPublishedDiagnostics(params, mapper) {
  if (!isPlainObject(params)) return null;
  const relative = mapper.toRelative(params.uri);
  if (!relative) return null;
  const list = Array.isArray(params.diagnostics) ? params.diagnostics : [];
  return {
    path: relative,
    version: Number.isInteger(params.version) ? params.version : null,
    diagnostics: list.slice(0, MAX_DIAGNOSTICS).map((item) => mapDiagnostic(item, mapper)).filter(Boolean),
  };
}

/**
 * A diagnostic the renderer hands back in a code-action request: the fields a server
 * matches on, never the related locations (they are project paths now, not URIs).
 */
function cleanDiagnosticForServer(value) {
  if (!isPlainObject(value) || typeof value.message !== 'string') return null;
  const range = cleanRange(value.range);
  if (!range) return null;
  const out = { range, message: value.message.slice(0, MAX_MESSAGE_CHARS) };
  if ([1, 2, 3, 4].includes(value.severity)) out.severity = value.severity;
  const code = cleanCode(value.code);
  if (code !== undefined) out.code = code;
  if (typeof value.source === 'string') out.source = value.source.slice(0, 64);
  if (value.data !== undefined && jsonBytes(value.data) <= MAX_DATA_BYTES) out.data = value.data;
  return out;
}

module.exports = {
  cleanDiagnosticForServer,
  cleanPosition,
  cleanRange,
  cleanRelativePath,
  containedPath,
  createPathMapper,
  isPlainObject,
  jsonBytes,
  mapCodeActions,
  mapDiagnostic,
  mapDocumentSymbols,
  mapLocations,
  mapPublishedDiagnostics,
  mapWorkspaceEdit,
  mapWorkspaceSymbols,
};
