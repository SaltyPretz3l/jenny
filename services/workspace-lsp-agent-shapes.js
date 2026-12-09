'use strict';

// Row 224 slice C8c (the shared LSP host design): the text the
// agent's `lsp` tool shows the model. Pure functions: `shapeAnswer` turns what
// `createLspAgent().query` returned (a server's raw, untrusted result, or a status) into
// one bounded plain object. Only the fields below reach the model, every string is one clipped
// line, and a location outside the project is counted, never listed: no absolute path, `file:`
// URI or project root appears in a payload.

const { languageOfId } = require('./workspace-lsp-servers');
const { clip, languageIdOfPath } = require('./workspace-lsp-agent');
const { cleanRange, isPlainObject, mapDocumentSymbols, mapLocations } = require('./workspace-lsp-mapping');

const MAX_ITEMS = 500;
const DEFAULT_LIMITS = Object.freeze({ diagnostics: 100, symbols: 200, definition: 20, references: 100 });
const MAX_MESSAGE_CHARS = 200;
const MAX_NAME_CHARS = 200;
const MAX_SHORT_CHARS = 64;
const MAX_LOCATION_ENTRIES = 1000;

const SEVERITIES = Object.freeze({ 1: 'error', 2: 'warning', 3: 'information', 4: 'hint' });
const SYMBOL_KINDS = Object.freeze({
  1: 'file', 2: 'module', 3: 'namespace', 4: 'package', 5: 'class', 6: 'method', 7: 'property', 8: 'field',
  9: 'constructor', 10: 'enum', 11: 'interface', 12: 'function', 13: 'variable', 14: 'constant', 15: 'string',
  16: 'number', 17: 'boolean', 18: 'array', 19: 'object', 20: 'key', 21: 'null', 22: 'enum_member', 23: 'struct',
  24: 'event', 25: 'operator', 26: 'type_parameter',
});

const lookup = (table, key) => (Object.hasOwn(table, key) ? table[key] : 'unknown');

function limitOf(action, limit) {
  return Number.isInteger(limit) && limit >= 1 ? Math.min(limit, MAX_ITEMS) : DEFAULT_LIMITS[action];
}

// ---- ready payloads -------------------------------------------------------------------------

function diagnosticEntry(item) {
  const entry = {
    severity: lookup(SEVERITIES, item.severity),
    message: typeof item.message === 'string' ? clip(item.message, MAX_MESSAGE_CHARS) : '',
  };
  const source = typeof item.source === 'string' ? clip(item.source, MAX_SHORT_CHARS) : '';
  if (source) entry.source = source;
  if (typeof item.code === 'string' || Number.isFinite(item.code)) {
    const code = clip(item.code, MAX_SHORT_CHARS);
    if (code) entry.code = code;
  }
  const range = cleanRange(item.range);
  if (range) entry.range = range;
  return entry;
}

function shapeDiagnostics({ relative, language, result, limit }) {
  const diagnostics = [];
  let total = 0;
  for (const item of Array.isArray(result) ? result : []) {
    if (!isPlainObject(item)) continue;
    total += 1;
    if (diagnostics.length < limit) diagnostics.push(diagnosticEntry(item));
  }
  return { status: 'ready', language, file: relative, diagnostics, total_count: total, truncated: total > limit };
}

// A DocumentSymbol tree (or a flat SymbolInformation list) in document order, depth first.
function flattenSymbols(nodes, relative, container, out) {
  for (const node of nodes) {
    const name = clip(node.name, MAX_NAME_CHARS);
    const flat = typeof node.path === 'string';
    const own = flat ? clip(node.containerName, MAX_NAME_CHARS) : container;
    if (name) {
      const entry = { name, kind: lookup(SYMBOL_KINDS, node.kind), container_name: own, file: flat ? node.path : relative };
      if (node.range) entry.range = node.range;
      if (node.selectionRange) entry.selection_range = node.selectionRange;
      out.push(entry);
    }
    if (Array.isArray(node.children)) flattenSymbols(node.children, relative, name || own, out);
  }
}

function shapeSymbols({ relative, language, result, limit, mapper }) {
  const all = [];
  flattenSymbols(mapDocumentSymbols(result, mapper), relative, '', all);
  return {
    status: 'ready', language, file: relative, symbols: all.slice(0, limit), total_count: all.length, truncated: all.length > limit,
  };
}

// Walks a definition or references answer: the entries inside the project, and the counts of
// those outside it and of those that are not usable.
function walkLocations(result, mapper, limit) {
  const list = Array.isArray(result) ? result : (result === null || result === undefined ? [] : [result]);
  const listed = [];
  let total = 0;
  let external = 0;
  let malformed = 0;
  for (const item of list.slice(0, MAX_LOCATION_ENTRIES)) {
    const uri = isPlainObject(item) ? (typeof item.targetUri === 'string' ? item.targetUri : item.uri) : null;
    if (typeof uri !== 'string' || uri === '') { malformed += 1; continue; }
    if (!mapper.toRelative(uri)) { external += 1; continue; }
    const [location] = mapLocations([item], mapper);
    if (!location) { malformed += 1; continue; }
    total += 1;
    if (listed.length < limit) listed.push({ file: location.path, range: location.range });
  }
  return { listed, total, external, malformed };
}

function shapeDefinition({ relative, language, position, result, limit, mapper }) {
  const found = walkLocations(result, mapper, limit);
  return {
    status: 'ready', language, file: relative, position, definitions: found.listed,
    total_count: found.total, omitted_external_count: found.external, malformed_count: found.malformed, truncated: found.total > limit,
  };
}

function shapeReferences({ relative, language, position, result, limit, mapper }) {
  const found = walkLocations(result, mapper, limit);
  const groups = new Map();
  for (const item of found.listed) {
    if (!groups.has(item.file)) groups.set(item.file, { file: item.file, references: [] });
    groups.get(item.file).references.push({ range: item.range });
  }
  return {
    status: 'ready', language, file: relative, position, references_by_file: [...groups.values()],
    total_count: found.total, omitted_external_count: found.external, malformed_count: found.malformed, truncated: found.total > limit,
  };
}

// ---- not-ready payloads ---------------------------------------------------------------------

const EMPTY_LISTS = Object.freeze({
  diagnostics: () => ({ diagnostics: [], total_count: 0, truncated: false }),
  symbols: () => ({ symbols: [], total_count: 0, truncated: false }),
  definition: () => ({ definitions: [], total_count: 0, omitted_external_count: 0, malformed_count: 0, truncated: false }),
  references: () => ({ references_by_file: [], total_count: 0, omitted_external_count: 0, malformed_count: 0, truncated: false }),
});

const SENTENCES = Object.freeze({
  needs_trust: 'Language tools are not allowed for this project. The user allows them from the language item in the Workspace status bar; you cannot.',
  editor_unsaved: 'This file has unsaved changes in the editor. Ask the user to save it, then ask again.',
  servers_busy: 'Every language-server slot is in use by files open in the editor. Try again later.',
  not_checked: 'The language server did not report on this file in time. It was not checked; this is not "no problems".',
  cancelled: 'The request was cancelled.',
});

// An answer's reason when it is a plain code; anything else (a path, free text) is `failed`.
const codeOf = (reason) => (typeof reason === 'string' && /^[a-z_]{1,40}$/.test(reason) ? reason : 'failed');

function reasonFor(answer, language) {
  const status = String(answer?.status ?? '');
  if (Object.hasOwn(SENTENCES, status)) return SENTENCES[status];
  const code = codeOf(answer?.reason);
  if (status === 'stale_content') return code === 'too_large' ? 'The file is too large for the language server.' : 'The file could not be read as UTF-8 text.';
  if (status === 'degraded') return `The language server did not answer (${code}).`;
  if (code === 'disabled') return 'Language servers are turned off.';
  if (code === 'no_server_for_language') return 'No language server handles this file type.';
  if (code === 'not_found') {
    return `No language server for ${language || 'this language'} was found on this PC. The user can set one in Settings > Editor > Language servers.`;
  }
  if (code === 'helper_unavailable') return 'Language servers are not available: the toolchain helper is missing.';
  return `The language server is not available (${code}).`;
}

function shapeNotReady({ action, relative, position, answer }) {
  const language = typeof answer?.language === 'string' && answer.language
    ? answer.language : (languageOfId(languageIdOfPath(relative)) || '');
  const payload = { status: String(answer?.status || 'unavailable') };
  if (language) payload.language = language;
  payload.file = relative;
  if (action === 'definition' || action === 'references') payload.position = position;
  payload.reason = reasonFor(answer, language);
  return Object.assign(payload, EMPTY_LISTS[action]());
}

const READY = Object.freeze({
  diagnostics: shapeDiagnostics, symbols: shapeSymbols, definition: shapeDefinition, references: shapeReferences,
});

/**
 * The plain object the tool serialises for one answer.
 * @param {object} args
 * @param {'diagnostics'|'symbols'|'definition'|'references'} args.action
 * @param {string} args.relative the project-relative path asked about
 * @param {{line: number, character: number}} [args.position] for definition and references
 * @param {number} [args.limit] the caller's limit for this action (bad values are the default)
 * @param {object} args.answer what `createLspAgent().query` returned
 * @param {{toRelative: (uri: string) => string|null}} args.mapper createPathMapper(...) of the project
 */
function shapeAnswer({ action, relative, position, limit, answer, mapper }) {
  const at = position ? { line: position.line, character: position.character } : undefined;
  if (answer?.status !== 'ready') return shapeNotReady({ action, relative, position: at, answer });
  return READY[action]({
    relative, language: String(answer.language || ''), position: at, result: answer.result, limit: limitOf(action, limit), mapper,
  });
}

module.exports = { DEFAULT_LIMITS, MAX_ITEMS, shapeAnswer };
