'use strict';

// Row 224 slice C8c (the shared LSP host design): the agent's
// `lsp` tool. It asks the editor's own language-server host (C, C++, Python, TypeScript,
// JavaScript, Rust) for a file's diagnostics, symbols, definition or references. Read-only: it
// cannot allow a project's language tools (the user does, from the Workspace status bar) and
// starts no server before that allowance. The project root comes from the execution context and
// the project-bound `workspaceLspService`, never from an argument. What a server sends is
// untrusted: services/workspace-lsp-agent-shapes.js keeps only bounded fields, and nothing
// outside the project (no absolute path, no URI) is in the result.

const fs = require('node:fs');
const path = require('node:path');

const {
  invalidArguments,
  manifestSchema,
  plural,
  readStringArgument,
  serviceUnavailable,
  summaryArgument,
  toolFailure,
} = require('./tool-result');
const { TOOL_ERROR_CODES } = require('../../backend/error-codes');
const { LANGUAGE_ID_OF_EXTENSION, languageIdOfPath } = require('../../workspace-lsp-agent');
const { shapeAnswer } = require('../../workspace-lsp-agent-shapes');
const { cleanRelativePath, createPathMapper, jsonBytes: byteSize } = require('../../workspace-lsp-mapping');

const LABEL = 'Language server';
const ACTIONS = ['diagnostics', 'symbols', 'definition', 'references'];
const LIMIT_ARGUMENT = { diagnostics: 'max_diagnostics', symbols: 'max_symbols', definition: 'max_locations', references: 'max_references' };
const MAX_PATH_CHARS = 1024;
const MAX_POSITION = 2_147_483_647;
const MAX_LIMIT = 500;
const MAX_RESULT_BYTES = 48 * 1024;
const UNAVAILABLE_TEXT = 'Language servers are not available for this project.';
// A project that cannot be asked, and the one that is simply not offering it, are not an execution error.
const DISABLING_STATUSES = new Set(['unavailable', 'needs_trust']);

const isWholeNumber = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const present = (value) => value !== undefined && value !== null;

// The arguments as `{ action, path, line, character, limit, includeDeclaration }`, or `{ error }`.
function readArguments(input) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const action = raw.action;
  if (!ACTIONS.includes(action)) return { error: `action must be one of ${ACTIONS.join(', ')}.` };
  const file = readStringArgument(raw, 'path', { required: true, maxLength: MAX_PATH_CHARS });
  if (file.error) return { error: file.error };
  const out = { action, path: file.value };
  const needsPosition = action === 'definition' || action === 'references';
  for (const key of ['line', 'character']) {
    if (!present(raw[key]) && needsPosition) return { error: `${key} is required for ${action}.` };
    if (!present(raw[key])) continue;
    if (!isWholeNumber(raw[key], 0, MAX_POSITION)) return { error: `${key} must be a whole number from 0 to ${MAX_POSITION}.` };
    out[key] = raw[key];
  }
  const limitKey = LIMIT_ARGUMENT[action];
  if (present(raw[limitKey])) {
    if (!isWholeNumber(raw[limitKey], 1, MAX_LIMIT)) return { error: `${limitKey} must be a whole number from 1 to ${MAX_LIMIT}.` };
    out.limit = raw[limitKey];
  }
  if (present(raw.include_declaration)) {
    if (typeof raw.include_declaration !== 'boolean') return { error: 'include_declaration must be true or false.' };
    out.includeDeclaration = raw.include_declaration;
  }
  return out;
}

// The project-relative path for `value`: a relative one as given, an absolute one only when it lies
// inside the project. Real-path containment is the helper's `fs.read`, not this.
function projectRelative(value, root, platform) {
  const impl = platform === 'win32' ? path.win32 : path.posix;
  let relative = value;
  if (impl.isAbsolute(value)) {
    relative = impl.relative(root, value);
    if (relative === '' || relative === '..' || relative.startsWith(`..${impl.sep}`) || impl.isAbsolute(relative)) {
      return { error: 'path must be inside the project.' };
    }
  }
  const clean = platform === 'win32' && /^[A-Za-z]:/.test(relative) ? null : cleanRelativePath(relative);
  return clean ? { clean } : { error: 'path must be a file inside the project, without "." or ".." parts.' };
}

function unsupportedText(clean) {
  const ext = path.posix.extname(clean).slice(0, 20);
  return `lsp does not support ${ext ? `${ext} ` : 'extensionless '}files. Supported: ${Object.keys(LANGUAGE_ID_OF_EXTENSION).join(', ')}. `
    + 'For other file types use read_file, grep_search, or edit_file instead.';
}

// The listed entries of a payload as one flat list, and the same payload rebuilt with its first `keep`.
function entriesOf(payload) {
  if (payload.references_by_file) return payload.references_by_file.flatMap((group) => group.references.map((reference) => [group.file, reference]));
  return payload.diagnostics || payload.symbols || payload.definitions || [];
}

function withEntries(payload, keep) {
  if (!payload.references_by_file) {
    const key = ['diagnostics', 'symbols', 'definitions'].find((name) => Array.isArray(payload[name]));
    return key ? { ...payload, [key]: payload[key].slice(0, keep) } : payload;
  }
  const groups = new Map();
  for (const [file, reference] of entriesOf(payload).slice(0, keep)) {
    if (!groups.has(file)) groups.set(file, { file, references: [] });
    groups.get(file).references.push(reference);
  }
  return { ...payload, references_by_file: [...groups.values()] };
}

// Drops list entries from the end until the text fits, and says so in `truncated`.
function fitPayload(payload) {
  if (byteSize(payload) <= MAX_RESULT_BYTES) return payload;
  let low = 0;
  let high = entriesOf(payload).length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (byteSize({ ...withEntries(payload, middle), truncated: true }) <= MAX_RESULT_BYTES) low = middle; else high = middle - 1;
  }
  return { ...withEntries(payload, low), truncated: true };
}

function summaryOf(action, payload) {
  const file = payload.file;
  if (payload.status !== 'ready') return `lsp ${action}: ${payload.status}`;
  if (action === 'diagnostics') return `${plural(payload.total_count, 'diagnostic')} in ${file}`;
  if (action === 'symbols') return `${plural(payload.total_count, 'symbol')} in ${file}`;
  if (action === 'definition') return plural(payload.total_count, 'definition');
  return `${plural(payload.total_count, 'reference')} in ${plural(payload.references_by_file.length, 'file')}`;
}

function resultOf(action, shaped) {
  const payload = fitPayload(shaped);
  const metadata = {
    result_kind: `lsp_${action}`,
    status: payload.status,
    language: payload.language || '',
    file: payload.file,
    truncated: payload.truncated === true,
    effects: 'none',
  };
  const content = JSON.stringify(payload);
  const summary = summaryOf(action, payload);
  if (payload.status === 'ready') return { content, summary, isError: false, metadata };
  return toolFailure(metadata.result_kind, {
    content,
    summary,
    reason: payload.status,
    errorCode: DISABLING_STATUSES.has(payload.status) ? TOOL_ERROR_CODES.DISABLED : TOOL_ERROR_CODES.EXECUTION_FAILED,
    metadata,
  });
}

/** @param {{fsImpl?: typeof fs, platform?: string}} [options] test doubles */
function createLspTool({ fsImpl = fs, platform = process.platform } = {}) {
  return {
    name: 'lsp',
    ...manifestSchema('lsp'),
    category: 'builtin',
    readOnly: true,
    workspaceRequired: true,

    summarize(input) {
      const action = summaryArgument(input, 'action', 20);
      const file = summaryArgument(input, 'path', 120);
      return `Language server ${action || 'query'} for ${file}`.trimEnd();
    },

    async execute(input, context) {
      const args = readArguments(input);
      if (args.error) return invalidArguments('lsp', { label: LABEL, content: args.error });
      const root = typeof context?.workingDirectory === 'string' ? context.workingDirectory : '';
      const target = projectRelative(args.path, root || '/', platform);
      if (target.error) return invalidArguments('lsp', { label: LABEL, content: target.error });
      if (!languageIdOfPath(target.clean)) return invalidArguments('lsp', { label: LABEL, content: unsupportedText(target.clean) });
      const service = context?.workspaceLspService;
      if (!root || !service || typeof service.query !== 'function') {
        return serviceUnavailable('lsp', { label: LABEL, content: UNAVAILABLE_TEXT });
      }
      let answer;
      try {
        answer = await service.query({
          path: target.clean, action: args.action, line: args.line, character: args.character,
          limit: args.limit, includeDeclaration: args.includeDeclaration, signal: context.abortSignal,
        });
      } catch (_error) {
        return serviceUnavailable('lsp', { label: LABEL, content: UNAVAILABLE_TEXT });
      }
      const realRoot = await fsImpl.promises.realpath(root).catch(() => root);
      const position = args.line === undefined ? undefined : { line: args.line, character: args.character };
      const shaped = shapeAnswer({
        action: args.action, relative: target.clean, position, limit: args.limit, answer, mapper: createPathMapper({ root, realRoot, platform }),
      });
      return resultOf(args.action, shaped);
    },
  };
}

module.exports = createLspTool();
Object.defineProperty(module.exports, 'createLspTool', { value: createLspTool, enumerable: false });
