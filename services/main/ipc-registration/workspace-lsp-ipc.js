'use strict';
// Row 224 slices C2 and C3 (the IDE language servers spec): the
// IPC between the Workspace editor and the language-server host in the main process
// (services/main/workspace-toolchain-composition.js `lsp`).
//
// Every handler acts on the Workspace's active root, read here; the renderer never sends
// a root. It names files by project-relative path, and each one is checked against the
// project's real folder before a server sees it (a link out of the project is refused).
// Only the methods in METHODS reach a server, with parameters rebuilt from known fields.
// Answers and events are reshaped by workspace-lsp-mapping.js: a location outside the
// project is dropped, an edit outside it refused, and no absolute path, environment name
// or value reaches the renderer.
//
// Events (`workspaceLsp.onEvent`), for the active root only:
//   { type: 'status', language, state, reason }
//   { type: 'diagnostics', language, path, version, diagnostics }
//   { type: 'applyEdit', id, language, label, edit: { changes: [{ path, edits }] } }
// The renderer answers the last with `answerApplyEdit({ id, applied, failureReason })`.

const fs = require('node:fs');

const { registerIpcInvokeHandlers } = require('../../ipc-contract');
const { LANGUAGES, languageOfId } = require('../../workspace-lsp-servers');
const { rootKey } = require('../../workspace-project-environment');
const mapping = require('../../workspace-lsp-mapping');
const { uriToPath } = require('../../workspace-lsp-protocol');

const { isPlainObject } = mapping;
const BAD_REQUEST = Object.freeze({ ok: false, code: 'bad_request' });
const NO_ROOT = Object.freeze({ ok: false, code: 'no_root' });
const MAX_TEXT_CHARS = 400000;
const MAX_REQUEST_ID_CHARS = 64;
const MAX_LIVE_REQUESTS = 64;
const MAX_PENDING_EDITS = 4;
const MAX_ITEM_BYTES = 64 * 1024;
const MAX_CONTEXT_DIAGNOSTICS = 50;
const PATH_CACHE_LIMIT = 512;
const APPLY_EDIT_WAIT_MS = 55000;
const WORKSPACE_SYMBOL_TIMEOUT_MS = 30000;
// eslint-disable-next-line no-control-regex
const hasControl = (text) => /[\u0000-\u001f]/.test(text);

// ---- parameters the renderer may send, per method -------------------------------------

function positionParams(params) {
  const position = mapping.cleanPosition(params?.position);
  return position ? { position } : null;
}

function completionParams(params) {
  const base = positionParams(params);
  if (!base) return null;
  const context = params.context;
  if (isPlainObject(context) && [1, 2, 3].includes(context.triggerKind)) {
    base.context = { triggerKind: context.triggerKind };
    if (typeof context.triggerCharacter === 'string' && context.triggerCharacter.length <= 4) base.context.triggerCharacter = context.triggerCharacter;
  }
  return base;
}

function signatureHelpParams(params) {
  const base = positionParams(params);
  if (!base) return null;
  const context = params.context;
  if (isPlainObject(context) && [1, 2, 3].includes(context.triggerKind)) {
    base.context = { triggerKind: context.triggerKind, isRetrigger: context.isRetrigger === true };
    if (typeof context.triggerCharacter === 'string' && context.triggerCharacter.length <= 4) base.context.triggerCharacter = context.triggerCharacter;
  }
  return base;
}

function referencesParams(params) {
  const base = positionParams(params);
  if (!base) return null;
  base.context = { includeDeclaration: params.context?.includeDeclaration !== false };
  return base;
}

function renameParams(params) {
  const base = positionParams(params);
  const name = params?.newName;
  if (!base || typeof name !== 'string' || name === '' || name.length > 256 || hasControl(name)) return null;
  return { ...base, newName: name };
}

function formattingOptions(options) {
  if (!isPlainObject(options)) return null;
  const { tabSize, insertSpaces } = options;
  if (!Number.isInteger(tabSize) || tabSize < 1 || tabSize > 32 || typeof insertSpaces !== 'boolean') return null;
  return { tabSize, insertSpaces };
}

function formattingParams(params) {
  const options = formattingOptions(params?.options);
  return options ? { options } : null;
}

function rangeFormattingParams(params) {
  const options = formattingOptions(params?.options);
  const range = mapping.cleanRange(params?.range);
  return options && range ? { range, options } : null;
}

function codeActionParams(params) {
  const range = mapping.cleanRange(params?.range);
  if (!range) return null;
  const given = Array.isArray(params.context?.diagnostics) ? params.context.diagnostics : [];
  if (given.length > MAX_CONTEXT_DIAGNOSTICS) return null;
  const diagnostics = given.map(mapping.cleanDiagnosticForServer).filter(Boolean);
  return { range, context: { diagnostics, only: ['quickfix'], triggerKind: params.context?.triggerKind === 1 ? 1 : 2 } };
}

// An item the server gave the editor, handed back to be resolved: bounded, its mapped
// edit and related locations taken out (they are project paths now, not the server's URIs).
function resolveItem(params) {
  if (!isPlainObject(params) || mapping.jsonBytes(params) > MAX_ITEM_BYTES) return null;
  const item = { ...params };
  delete item.edit;
  if (Array.isArray(item.diagnostics)) item.diagnostics = item.diagnostics.map(mapping.cleanDiagnosticForServer).filter(Boolean);
  return item;
}

function workspaceSymbolParams(params) {
  const query = params?.query;
  return typeof query === 'string' && query.length <= 256 && !hasControl(query) ? { query } : null;
}

const asIs = (result) => ({ ok: true, result: result ?? null });

// method -> how its parameters are rebuilt (`doc`: a file the request is about) and how
// its answer is reshaped. Nothing else reaches a server.
const METHODS = Object.freeze({
  'textDocument/hover': { doc: true, params: positionParams, answer: asIs },
  'textDocument/completion': { doc: true, params: completionParams, answer: asIs },
  'completionItem/resolve': { doc: false, params: resolveItem, answer: asIs },
  'textDocument/signatureHelp': { doc: true, params: signatureHelpParams, answer: asIs },
  'textDocument/definition': { doc: true, params: positionParams, answer: (result, mapper) => ({ ok: true, result: mapping.mapLocations(result, mapper) }) },
  'textDocument/references': { doc: true, params: referencesParams, answer: (result, mapper) => ({ ok: true, result: mapping.mapLocations(result, mapper) }) },
  'textDocument/prepareRename': { doc: true, params: positionParams, answer: asIs },
  'textDocument/rename': {
    doc: true,
    params: renameParams,
    answer: (result, mapper) => {
      if (result === null || result === undefined) return { ok: true, result: null };
      const mapped = mapping.mapWorkspaceEdit(result, mapper);
      return mapped.ok ? { ok: true, result: mapped.edit } : { ok: false, code: mapped.code };
    },
  },
  'textDocument/documentSymbol': { doc: true, params: () => ({}), answer: (result, mapper) => ({ ok: true, result: mapping.mapDocumentSymbols(result, mapper) }) },
  'workspace/symbol': { doc: false, params: workspaceSymbolParams, timeoutMs: WORKSPACE_SYMBOL_TIMEOUT_MS, answer: (result, mapper) => ({ ok: true, result: mapping.mapWorkspaceSymbols(result, mapper) }) },
  'textDocument/formatting': { doc: true, params: formattingParams, answer: asIs },
  'textDocument/rangeFormatting': { doc: true, params: rangeFormattingParams, answer: asIs },
  'textDocument/codeAction': { doc: true, params: codeActionParams, answer: (result, mapper) => ({ ok: true, result: mapping.mapCodeActions(result, mapper) }) },
  'codeAction/resolve': {
    doc: false,
    params: resolveItem,
    answer: (result, mapper) => {
      const [action] = mapping.mapCodeActions([result], mapper);
      return action ? { ok: true, result: action } : { ok: false, code: 'unsupported_edit' };
    },
  },
  // Only a command the server itself lists; its edits come back through applyEdit.
  'workspace/executeCommand': { doc: false, params: null, answer: () => ({ ok: true, result: null }) },
});

function languageOf(payload) {
  if (typeof payload?.languageId === 'string') return languageOfId(payload.languageId);
  if (typeof payload?.language === 'string' && LANGUAGES.includes(payload.language)) return payload.language;
  return null;
}

/**
 * @param {object} deps
 * @param {object} deps.toolchain the holder from createWorkspaceToolchain
 * @param {() => string} deps.getRoot the Workspace's active root
 * @param {(methodPath: string, payload: object) => void} [deps.sendEvent]
 * @param {object} [deps.fsImpl]
 * @param {string} [deps.platform]
 * @param {(level: string, event: string, fields: object) => void} [deps.logger]
 */
function createWorkspaceLspHandlers({
  toolchain, getRoot, sendEvent = () => {}, fsImpl = fs, platform = process.platform, logger = () => {},
}) {
  const { lsp } = toolchain;
  const activeRoot = () => String(getRoot() || '');
  const sameRoot = (a, b) => Boolean(a) && rootKey(a, platform) === rootKey(b, platform);

  // Per active root: its real folder (for the server's spelling of a path) and the checked
  // paths the renderer sent. Reset when the root changes.
  let cache = { root: '', realRoot: '', mapper: null, paths: new Map() };
  async function context(root) {
    if (!sameRoot(cache.root, root)) {
      let realRoot = root;
      try { realRoot = await fsImpl.promises.realpath(root); } catch (_error) { /* the lexical root still maps */ }
      cache = { root, realRoot, mapper: mapping.createPathMapper({ root, realRoot, platform }), paths: new Map() };
    }
    return cache;
  }

  async function fileOf(root, relative) {
    const ctx = await context(root);
    const clean = mapping.cleanRelativePath(relative);
    if (!clean) return { ok: false, code: 'bad_path' };
    const known = ctx.paths.get(clean);
    if (known) return known;
    const checked = await mapping.containedPath(root, clean, { fsImpl, platform });
    if (checked.ok) {
      if (ctx.paths.size >= PATH_CACHE_LIMIT) ctx.paths.delete(ctx.paths.keys().next().value);
      ctx.paths.set(clean, checked);
    }
    return checked;
  }

  async function describe() {
    const root = activeRoot();
    if (!root) return NO_ROOT;
    try {
      return await toolchain.describeServers(root);
    } catch (_error) {
      logger('WARN', 'workspace_lsp.describe_failed', {});
      return { ok: false, code: 'unavailable' };
    }
  }

  async function confirm() {
    const root = activeRoot();
    if (!root) return NO_ROOT;
    const result = await toolchain.confirmProjectTooling(root);
    return result?.ok ? describe() : { ok: false, code: String(result?.code || 'failed') };
  }

  async function forget() {
    const root = activeRoot();
    if (!root) return NO_ROOT;
    const result = await toolchain.forgetProjectTooling(root);
    return result?.ok ? describe() : { ok: false, code: String(result?.code || 'failed') };
  }

  async function restart(payload) {
    const language = languageOf(payload);
    if (!language) return BAD_REQUEST;
    const root = activeRoot();
    if (!root) return NO_ROOT;
    const result = await toolchain.restartServer(root, language);
    if (!result?.ok) return { ok: false, code: String(result?.code || 'failed') };
    return describe();
  }

  async function programChanged(payload) {
    const language = languageOf(payload);
    if (!language) return BAD_REQUEST;
    await toolchain.serverProgramChanged(language);
    return { ok: true };
  }

  // Opens a document in its server or replaces its text (the whole text).
  async function sync(payload) {
    if (!isPlainObject(payload) || typeof payload.text !== 'string' || typeof payload.languageId !== 'string') return BAD_REQUEST;
    const language = languageOf(payload);
    if (!language) return { ok: false, code: 'unsupported_language' };
    if (payload.text.length > MAX_TEXT_CHARS) return { ok: false, code: 'too_large' };
    const root = activeRoot();
    if (!root) return NO_ROOT;
    const file = await fileOf(root, payload.path);
    if (!file.ok) return { ok: false, code: file.code };
    // C8a: whether the editor's copy has unsaved changes (the agent never reads such a copy).
    const result = await lsp.updateDocument(root, language, { path: file.file, text: payload.text, languageId: payload.languageId, unsaved: payload.unsaved === true });
    return result?.ok ? { ok: true, version: result.version } : { ok: false, code: String(result?.code || 'failed') };
  }

  // C8a: the editor saved a document; a server that asked for saves hears it.
  async function saved(payload) {
    const language = languageOf(payload);
    if (!isPlainObject(payload) || !language) return BAD_REQUEST;
    const root = activeRoot();
    if (!root) return NO_ROOT;
    const file = await fileOf(root, payload.path);
    if (!file.ok) return { ok: false, code: file.code };
    const result = await lsp.saveDocument(root, language, file.file);
    return result?.ok ? { ok: true } : { ok: false, code: String(result?.code || 'failed') };
  }

  async function close(payload) {
    const language = languageOf(payload);
    if (!isPlainObject(payload) || !language) return BAD_REQUEST;
    const root = activeRoot();
    if (!root) return NO_ROOT;
    const file = await fileOf(root, payload.path);
    if (!file.ok) return { ok: false, code: file.code };
    return lsp.closeDocument(root, language, file.file);
  }

  // Requests that may be cancelled by id, at most MAX_LIVE_REQUESTS at once.
  const live = new Map();
  function cancel(payload) {
    const id = payload?.requestId;
    if (typeof id === 'string') live.get(id)?.abort();
    return { ok: true };
  }

  function executeCommandParams(root, language, params) {
    if (!isPlainObject(params) || typeof params.command !== 'string' || params.command.length > 256) return null;
    const listed = lsp.status(root, language)?.capabilities?.executeCommandProvider?.commands;
    if (!Array.isArray(listed) || !listed.includes(params.command)) return null;
    const args = params.arguments === undefined ? [] : params.arguments;
    if (!Array.isArray(args) || mapping.jsonBytes(args) > MAX_ITEM_BYTES) return null;
    return { command: params.command, arguments: args };
  }

  async function request(payload) {
    if (!isPlainObject(payload) || typeof payload.method !== 'string' || !Object.hasOwn(METHODS, payload.method)) return BAD_REQUEST;
    const spec = METHODS[payload.method];
    const language = languageOf(payload);
    if (!language) return { ok: false, code: 'unsupported_language' };
    const requestId = payload.requestId;
    if (requestId !== undefined && (typeof requestId !== 'string' || requestId === '' || requestId.length > MAX_REQUEST_ID_CHARS)) return BAD_REQUEST;
    const root = activeRoot();
    if (!root) return NO_ROOT;
    const params = payload.method === 'workspace/executeCommand'
      ? executeCommandParams(root, language, payload.params)
      : spec.params(payload.params ?? {});
    if (!params) return BAD_REQUEST;
    const ctx = await context(root);
    if (spec.doc) {
      const file = await fileOf(root, payload.path);
      if (!file.ok) return { ok: false, code: file.code };
      params.textDocument = { uri: ctx.mapper.toUri(file.path) };
    }
    if (requestId !== undefined && (live.has(requestId) || live.size >= MAX_LIVE_REQUESTS)) return { ok: false, code: 'busy' };
    const abort = new AbortController();
    if (requestId !== undefined) live.set(requestId, abort);
    try {
      const options = { signal: abort.signal };
      if (spec.timeoutMs) options.timeoutMs = spec.timeoutMs;
      const answer = await lsp.request(root, language, payload.method, params, options);
      if (!answer?.ok) return { ok: false, code: String(answer?.code || 'failed') };
      return spec.answer(answer.result, ctx.mapper);
    } finally {
      if (requestId !== undefined) live.delete(requestId);
    }
  }

  // A server's `workspace/applyEdit`: mapped, shown to the editor, answered by it.
  const pendingEdits = new Map();
  let nextEditId = 1;
  async function onApplyEdit(root, language, params) {
    if (!sameRoot(root, activeRoot())) return { applied: false, failureReason: 'The project is not open.' };
    if (pendingEdits.size >= MAX_PENDING_EDITS) return { applied: false, failureReason: 'Too many edits are waiting.' };
    const ctx = await context(root);
    const mapped = mapping.mapWorkspaceEdit(params?.edit, ctx.mapper);
    if (!mapped.ok) return { applied: false, failureReason: mapped.code === 'outside_root' ? 'The edit changes files outside the project.' : 'The edit cannot be applied.' };
    const id = `edit-${nextEditId}`;
    nextEditId += 1;
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish({ applied: false, failureReason: 'No answer from the editor.' }), APPLY_EDIT_WAIT_MS);
      timer.unref?.();
      function finish(answer) {
        if (!pendingEdits.delete(id)) return;
        clearTimeout(timer);
        resolve(answer);
      }
      pendingEdits.set(id, finish);
      const label = typeof params.label === 'string' ? params.label.slice(0, 200) : '';
      try {
        sendEvent('workspaceLsp.onEvent', { type: 'applyEdit', id, language, label, edit: mapped.edit });
      } catch (_error) {
        finish({ applied: false, failureReason: 'The editor is not available.' });
      }
    });
  }
  toolchain.setApplyEditHandler(onApplyEdit);

  function answerApplyEdit(payload) {
    if (!isPlainObject(payload) || typeof payload.id !== 'string' || typeof payload.applied !== 'boolean') return BAD_REQUEST;
    const finish = pendingEdits.get(payload.id);
    if (!finish) return { ok: false, code: 'unknown_edit' };
    const failureReason = typeof payload.failureReason === 'string' ? payload.failureReason.slice(0, 200) : 'Not applied.';
    finish(payload.applied ? { applied: true } : { applied: false, failureReason });
    return { ok: true };
  }

  // C8a: a document only the agent holds keeps its diagnostics out of the editor's Problems.
  // A server can publish again after the agent has let go (rust-analyzer's check): those stay out too,
  // until the editor opens the file.
  const agentFiles = new Set();
  function agentOnly(event) {
    const file = uriToPath(String(event.params?.uri || ''));
    const held = file ? lsp.peekDocument?.(event.root, event.language, file) : null;
    const key = `${event.language}\n${file}`;
    if (held?.holders.includes('editor')) { agentFiles.delete(key); return false; }
    if (held) {
      agentFiles.delete(key);
      agentFiles.add(key);
      if (agentFiles.size > 256) agentFiles.delete(agentFiles.values().next().value);
    }
    return agentFiles.has(key);
  }

  // Status and diagnostics of the active root's servers reach the renderer; nothing else does.
  const stopListening = lsp.subscribe((event) => {
    try {
      if (!sameRoot(event.root, activeRoot())) return;
      if (event.type === 'status') {
        sendEvent('workspaceLsp.onEvent', { type: 'status', language: event.language, state: event.state, reason: event.reason });
        return;
      }
      if (event.type === 'notification' && event.method === 'textDocument/publishDiagnostics' && cache.mapper && sameRoot(cache.root, event.root)
        && !agentOnly(event)) {
        const mapped = mapping.mapPublishedDiagnostics(event.params, cache.mapper);
        if (mapped) sendEvent('workspaceLsp.onEvent', { type: 'diagnostics', language: event.language, ...mapped });
      }
    } catch (_error) {
      logger('WARN', 'workspace_lsp.push_failed', {});
    }
  });

  function dispose() {
    stopListening();
    toolchain.setApplyEditHandler(null);
    for (const finish of [...pendingEdits.values()]) finish({ applied: false, failureReason: 'Jenny is closing.' });
    for (const abort of live.values()) abort.abort();
    live.clear();
  }

  return Object.freeze({ describe, confirm, forget, restart, programChanged, sync, close, saved, request, cancel, answerApplyEdit, dispose });
}

/** Registers the `workspaceLsp.*` invoke handlers; returns the handlers (with `dispose`). */
function registerWorkspaceLspIpc(ipcMain, deps, authorization) {
  const handlers = createWorkspaceLspHandlers(deps);
  registerIpcInvokeHandlers(ipcMain, {
    'workspaceLsp.describe': () => handlers.describe(),
    'workspaceLsp.confirm': () => handlers.confirm(),
    'workspaceLsp.forget': () => handlers.forget(),
    'workspaceLsp.restart': (_event, payload) => handlers.restart(payload),
    'workspaceLsp.programChanged': (_event, payload) => handlers.programChanged(payload),
    'workspaceLsp.sync': (_event, payload) => handlers.sync(payload),
    'workspaceLsp.close': (_event, payload) => handlers.close(payload),
    'workspaceLsp.saved': (_event, payload) => handlers.saved(payload),
    'workspaceLsp.request': (_event, payload) => handlers.request(payload),
    'workspaceLsp.cancel': (_event, payload) => handlers.cancel(payload),
    'workspaceLsp.answerApplyEdit': (_event, payload) => handlers.answerApplyEdit(payload),
  }, authorization);
  return handlers;
}

module.exports = { METHODS, createWorkspaceLspHandlers, registerWorkspaceLspIpc };
