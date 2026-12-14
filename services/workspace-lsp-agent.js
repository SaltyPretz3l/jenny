'use strict';

// Row 224 slice C8a (the shared LSP host design): the agent's
// side of the editor's language-server host (services/workspace-lsp-host.js).
//
// `fileErrors(root, relative)` answers the errors a server reports for a file the agent just
// wrote, for the agent's `edit_file` / `write_file` result. It shares the editor's sessions:
//
//   - nothing starts in a project whose language tools the owner has not allowed
//     (`needs_trust`; the agent cannot grant it), and a cold server answers `starting` at once
//     while it warms for the next write;
//   - the file is read through the helper's checked handle (`fs.read`, slice C8d); when the
//     editor holds it with unsaved changes the answer is `editor_unsaved` (the agent never
//     reads a buffer it cannot see); a clean editor copy that differs from the disk is
//     replaced with the disk text;
//   - the server hears the text and a save, and only diagnostics for that version count; when
//     none arrives within the budget the answer is `not_checked`, never "no errors". An empty
//     first answer from rust-analyzer is provisional (its cargo check reports later);
//   - an agent request never takes a server slot from a session the editor holds documents
//     in (`servers_busy`).
//
// Row 224 slice C8c: `query(root, { path, action, ... })` answers the agent's `lsp` tool
// (diagnostics, symbols, definition, references) from the same sessions, with the same
// rules, except that the model asked on purpose: a cold server is waited for. `query`
// returns the server's raw result; services/workspace-lsp-agent-shapes.js makes the text the
// model sees.
//
// Server text is untrusted: messages are clipped to one line. Logs carry codes and counts only.

const path = require('node:path');
const { rootKey } = require('./workspace-project-environment');
const { languageOfId } = require('./workspace-lsp-servers');
const { cleanPosition, cleanRelativePath } = require('./workspace-lsp-mapping');
const { pathToUri, uriToPath } = require('./workspace-lsp-protocol');

const DEFAULT_BUDGET_MS = 3000;
const DEFAULT_QUERY_BUDGET_MS = 10_000;
const MAX_LISTED_ERRORS = 10;
const MAX_MESSAGE_CHARS = 200;
const MAX_CODE_CHARS = 64;
// Languages whose first empty answer is not the last word (a later check may still report).
const PROVISIONAL_EMPTY = new Set(['rust']);
const LANGUAGE_ID_OF_EXTENSION = Object.freeze({
  '.c': 'c', '.h': 'cpp', '.cc': 'cpp', '.cpp': 'cpp', '.cxx': 'cpp', '.hh': 'cpp', '.hpp': 'cpp', '.hxx': 'cpp',
  '.py': 'python', '.pyi': 'python',
  '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'typescriptreact',
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascriptreact',
  '.rs': 'rust',
});
const QUERY_ACTIONS = Object.freeze(['diagnostics', 'symbols', 'definition', 'references']);
const REQUEST_METHODS = Object.freeze({
  symbols: 'textDocument/documentSymbol', definition: 'textDocument/definition', references: 'textDocument/references',
});
const ABORTED = Symbol('aborted');
const code40 = (value, fallback) => String(value || fallback).slice(0, 40);

/** The editor's language id for a project-relative path, or ''. */
function languageIdOfPath(relative) {
  const ext = path.posix.extname(String(relative || '')).toLowerCase();
  return Object.hasOwn(LANGUAGE_ID_OF_EXTENSION, ext) ? LANGUAGE_ID_OF_EXTENSION[ext] : '';
}

// `promise`'s answer, or ABORTED when `signal` fires first (the work itself carries on).
async function unlessAborted(promise, signal) {
  if (!signal) return promise;
  let onAbort;
  const aborted = new Promise((resolve) => {
    onAbort = () => resolve(ABORTED);
    if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

// What is kept of the servers' published diagnostics: the newest files, a bounded list each.
const MAX_KEPT_FILES = 256;
const MAX_KEPT_DIAGNOSTICS = 2000;

const sameText = (a, b) => String(a).replace(/\r\n?/g, '\n') === String(b).replace(/\r\n?/g, '\n');

// One line, clipped: server text reaches the model.
function clip(value, max) {
  const line = String(value ?? '').replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The answer's error list and counts from a server's diagnostics (untrusted). */
function summarize(diagnostics) {
  const list = Array.isArray(diagnostics) ? diagnostics : [];
  const errors = [];
  let errorCount = 0;
  let warningCount = 0;
  for (const item of list) {
    const severity = Number(item?.severity) || 1;
    if (severity === 2) warningCount += 1;
    if (severity !== 1) continue;
    errorCount += 1;
    if (errors.length >= MAX_LISTED_ERRORS) continue;
    const start = item?.range?.start || {};
    const entry = {
      line: Number.isInteger(start.line) && start.line >= 0 ? start.line + 1 : 1,
      character: Number.isInteger(start.character) && start.character >= 0 ? start.character + 1 : 1,
      message: clip(item?.message, MAX_MESSAGE_CHARS),
    };
    if (typeof item?.code === 'string' || Number.isFinite(item?.code)) entry.code = clip(item.code, MAX_CODE_CHARS);
    errors.push(entry);
  }
  return { errors, errorCount, warningCount, truncated: errorCount > errors.length };
}

/**
 * @param {object} deps
 * @param {object} deps.host services/workspace-lsp-host.js
 * @param {(root: string, relative: string) => Promise<{text: string}>} deps.readFile the helper's `fs.read`
 * @param {(root: string) => Promise<{trusted: boolean}>} deps.checkTrust the `project_tooling` grant
 * @param {() => boolean} [deps.isEnabled]
 */
function createLspAgent({
  host, readFile, checkTrust, isEnabled = () => true, logger = () => {}, platform = process.platform,
  now = Date.now, setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout,
} = {}) {
  const impl = platform === 'win32' ? path.win32 : path.posix;
  const latest = new Map(); // key -> { seq, version, diagnostics }
  const waiters = new Map(); // key -> Set<() => void>
  const chains = new Map(); // key -> the last request for this file (one at a time per file)
  const busy = new Set(); // sessions whose last warm found every slot in the editor's use
  let seq = 0;
  let disposed = false;

  function log(level, event, fields) {
    try { logger(level, event, fields); } catch (_error) { /* a logger never breaks an answer */ }
  }

  const keyOf = (root, language, file) => `${rootKey(root, platform)}\n${language}\n${rootKey(file, platform)}`;

  const stopListening = host.subscribe((event) => {
    if (event?.type === 'status' && event.state !== 'ready' && event.state !== 'starting') {
      // The server is gone: what it said about its files is no longer an answer.
      const prefix = `${rootKey(event.root, platform)}\n${event.language}\n`;
      for (const key of [...latest.keys()]) if (key.startsWith(prefix)) latest.delete(key);
      return;
    }
    if (event?.type !== 'notification' || event.method !== 'textDocument/publishDiagnostics') return;
    const file = uriToPath(String(event.params?.uri || ''));
    if (!file) return;
    const key = keyOf(event.root, event.language, file);
    seq += 1;
    const version = Number.isInteger(event.params?.version) ? event.params.version : null;
    latest.delete(key); // newest last, so the oldest entry is the first key
    latest.set(key, { seq, version, diagnostics: Array.isArray(event.params?.diagnostics) ? event.params.diagnostics.slice(0, MAX_KEPT_DIAGNOSTICS) : [] });
    if (latest.size > MAX_KEPT_FILES) latest.delete(latest.keys().next().value);
    for (const wake of [...(waiters.get(key) || [])]) wake();
  });

  // Starts the server for the next write; frees a slot from a session the editor does not use.
  async function warm(root, language) {
    let started = await host.ensure(root, language);
    if (started?.ok || started?.code !== 'too_many_servers') return started;
    const idle = host.listSessions().find((session) => session.state === 'ready' && session.editorDocuments === 0
      && !(rootKey(session.root, platform) === rootKey(root, platform) && session.language === language));
    if (!idle) return { ok: false, code: 'servers_busy' };
    await host.stop(idle.root, idle.language);
    started = await host.ensure(root, language);
    return started;
  }

  // Resolves the diagnostics for `version` (or a versionless answer after `since`), or null at the deadline.
  function waitFor(key, { version, since, language, deadline, signal }) {
    return new Promise((resolve) => {
      let provisional = null;
      let timer = null;
      const set = waiters.get(key) || new Set();
      waiters.set(key, set);
      const finish = (answer) => {
        set.delete(check);
        if (set.size === 0) waiters.delete(key);
        clearTimeoutFn(timer);
        signal?.removeEventListener?.('abort', onAbort);
        resolve(answer);
      };
      function check() {
        const entry = latest.get(key);
        const matches = entry && (entry.version === version || (entry.version === null && entry.seq > since));
        if (!matches) return;
        if (PROVISIONAL_EMPTY.has(language) && entry.diagnostics.length === 0 && entry !== provisional) {
          provisional = entry; // keep waiting for the check that follows
          return;
        }
        if (entry === provisional) return;
        finish(entry);
      }
      function onAbort() { finish(null); }
      check.abort = onAbort;
      set.add(check);
      if (signal?.aborted) { finish(null); return; }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      timer = setTimeoutFn(() => finish(null), Math.max(0, deadline - now()));
      check();
    });
  }

  // The agent's copy of a file in the server: the editor's clean copy when its text is the disk text,
  // else the disk text. Answers `{ editorUnsaved }`, `{ code }` (the host refused it) or `{ version, uri, opened }`.
  async function openDocument(root, language, languageId, file, text, { save }) {
    const held = host.peekDocument(root, language, file);
    const editorHolds = Boolean(held?.holders?.includes('editor'));
    if (editorHolds && held.unsaved) return { editorUnsaved: true };
    if (editorHolds && sameText(held.text, text)) return { version: held.version, uri: held.uri || pathToUri(file), opened: false };
    // The host numbers a reopened document from 1 again: an answer kept from the last open must not match it.
    if (!held) latest.delete(keyOf(root, language, file));
    const updated = await host.updateDocument(root, language, { path: file, text, languageId, holder: 'agent' });
    if (!updated?.ok) {
      await host.closeDocument(root, language, file, 'agent').catch(() => {});
      return { code: String(updated?.code || 'failed') };
    }
    if (save) await host.saveDocument(root, language, file).catch(() => {});
    return { version: updated.version, uri: updated.uri || pathToUri(file), opened: true };
  }

  async function answerFor(root, clean, { budgetMs, signal }) {
    const started = now();
    const deadline = started + budgetMs;
    const languageId = languageIdOfPath(clean);
    const language = languageId ? languageOfId(languageId) : null;
    if (!language) return { status: 'unavailable', reason: 'no_server_for_language' };
    const trust = await checkTrust(root);
    if (trust?.trusted !== true) return { status: 'needs_trust' };
    const current = host.status(root, language);
    if (current.state === 'off') return { status: 'unavailable', reason: String(current.reason || 'off').slice(0, 40) };
    const sessionKey = `${rootKey(root, platform)}\n${language}`;
    if (current.state !== 'ready') {
      const wasBusy = busy.has(sessionKey);
      warm(root, language).then((answer) => {
        if (answer?.code === 'servers_busy') busy.add(sessionKey); else busy.delete(sessionKey);
        if (!answer?.ok) log('INFO', 'workspace_lsp_agent.warm_failed', { code: String(answer?.code || '') });
      }, () => {});
      return { status: wasBusy ? 'servers_busy' : 'starting' };
    }
    busy.delete(sessionKey);
    let read;
    try {
      read = await readFile(root, clean);
    } catch (error) {
      const code = String(error?.code || 'unreadable');
      return code === 'too_large' ? { status: 'too_large' } : { status: 'unavailable', reason: code.slice(0, 40) };
    }
    if (typeof read?.text !== 'string') return { status: 'unavailable', reason: 'unreadable' };
    const file = impl.join(root, ...clean.split('/'));
    const key = keyOf(root, language, file);
    const since = seq;
    const doc = await openDocument(root, language, languageId, file, read.text, { save: true });
    if (doc.editorUnsaved) return { status: 'editor_unsaved' };
    if (doc.code) return doc.code === 'too_large' ? { status: 'too_large' } : { status: 'unavailable', reason: doc.code.slice(0, 40) };
    const { version, opened } = doc;
    try {
      const entry = await waitFor(key, { version, since, language, deadline, signal });
      const label = String(host.describe(root, language)?.label || language);
      if (!entry) return { status: 'not_checked', server: label };
      return { status: 'ready', server: label, ...summarize(entry.diagnostics) };
    } finally {
      // The agent lets go; a document the editor holds stays open.
      if (opened) await host.closeDocument(root, language, file, 'agent').catch(() => {});
    }
  }

  // One request per file at a time: a write's error check and a query on the same file do not interleave.
  async function oneAtATime(root, clean, task) {
    const key = `${rootKey(root, platform)}\n${rootKey(clean, platform)}`;
    const previous = chains.get(key) || Promise.resolve();
    const run = previous.then(task).catch(() => ({ status: 'unavailable', reason: 'failed' }));
    chains.set(key, run);
    const answer = await run;
    if (chains.get(key) === run) chains.delete(key);
    return answer;
  }

  /**
   * The errors a server reports for a project file just written. Never throws.
   * @returns {Promise<{status: string, server?: string, errors?: object[], errorCount?: number, warningCount?: number, truncated?: boolean, reason?: string}>}
   */
  async function fileErrors(root, relative, { budgetMs = DEFAULT_BUDGET_MS, signal } = {}) {
    if (disposed || !isEnabled()) return { status: 'unavailable', reason: 'disabled' };
    const clean = cleanRelativePath(relative);
    if (typeof root !== 'string' || !impl.isAbsolute(root) || !clean) return { status: 'unavailable', reason: 'bad_path' };
    const answer = await oneAtATime(root, clean, () => answerFor(root, clean, { budgetMs, signal }));
    // An unavailable server is routine (no server for the language, off): DEBUG keeps INFO for answers.
    log(answer.status === 'unavailable' ? 'DEBUG' : 'INFO', 'workspace_lsp_agent.file_errors', { status: answer.status, errors: answer.errorCount || 0 });
    return answer;
  }

  async function queryFor(root, clean, { action, position, includeDeclaration, signal }) {
    const cancelled = { status: 'cancelled' };
    const languageId = languageIdOfPath(clean);
    const language = languageId ? languageOfId(languageId) : null;
    if (!language) return { status: 'unavailable', reason: 'no_server_for_language' };
    const trust = await unlessAborted(checkTrust(root), signal);
    if (trust === ABORTED) return cancelled;
    if (trust?.trusted !== true) return { status: 'needs_trust' };
    const current = host.status(root, language);
    if (current.state === 'off') return { status: 'unavailable', reason: code40(current.reason, 'off') };
    const sessionKey = `${rootKey(root, platform)}\n${language}`;
    const warmed = await unlessAborted(warm(root, language), signal);
    if (warmed === ABORTED) return cancelled;
    if (warmed?.code === 'servers_busy') busy.add(sessionKey); else busy.delete(sessionKey);
    if (!warmed?.ok) return warmed?.code === 'servers_busy' ? { status: 'servers_busy' } : { status: 'unavailable', reason: code40(warmed?.code, 'failed') };
    let read;
    try {
      read = await unlessAborted(readFile(root, clean), signal);
    } catch (error) {
      return { status: 'stale_content', reason: code40(error?.code, 'unreadable') };
    }
    if (read === ABORTED) return cancelled;
    if (typeof read?.text !== 'string') return { status: 'stale_content', reason: 'unreadable' };
    const file = impl.join(root, ...clean.split('/'));
    const since = seq;
    const doc = await openDocument(root, language, languageId, file, read.text, { save: action === 'diagnostics' });
    if (doc.editorUnsaved) return { status: 'editor_unsaved' };
    if (doc.code) return doc.code === 'too_large' ? { status: 'stale_content', reason: 'too_large' } : { status: 'unavailable', reason: code40(doc.code, 'failed') };
    const server = String(host.describe(root, language)?.label || language);
    try {
      if (action === 'diagnostics') {
        const entry = await waitFor(keyOf(root, language, file), {
          version: doc.version, since, language, deadline: now() + DEFAULT_QUERY_BUDGET_MS, signal,
        });
        if (signal?.aborted) return cancelled;
        return entry ? { status: 'ready', server, language, result: entry.diagnostics } : { status: 'not_checked', server };
      }
      const params = { textDocument: { uri: doc.uri } };
      if (action !== 'symbols') params.position = position;
      if (action === 'references') params.context = { includeDeclaration: includeDeclaration === true };
      const answer = await host.request(root, language, REQUEST_METHODS[action], params, { signal });
      if (!answer?.ok) return answer?.code === 'cancelled' || signal?.aborted ? cancelled : { status: 'degraded', reason: code40(answer?.code, 'failed'), server };
      // The editor may have typed into the same document while the server answered.
      const after = host.peekDocument(root, language, file);
      if (after?.holders?.includes('editor') && (after.unsaved || !sameText(after.text, read.text))) return { status: 'editor_unsaved' };
      return { status: 'ready', server, language, result: answer.result ?? null };
    } finally {
      if (doc.opened) await host.closeDocument(root, language, file, 'agent').catch(() => {});
    }
  }

  /**
   * What a language server answers for a project file, for the agent's `lsp` tool. Never rejects.
   * `path` is project-relative; `action` is diagnostics, symbols, definition or references (those two
   * need `line` and `character`). A ready answer carries the server's raw `result`.
   * @returns {Promise<{status: string, server?: string, language?: string, result?: any, reason?: string}>}
   */
  async function query(root, { path: relative, action, line, character, includeDeclaration, signal } = {}) {
    let answer;
    const position = { line, character };
    if (disposed || !isEnabled()) {
      answer = { status: 'unavailable', reason: 'disabled' };
    } else if (typeof root !== 'string' || !impl.isAbsolute(root) || !cleanRelativePath(relative)) {
      answer = { status: 'unavailable', reason: 'bad_path' };
    } else if (!QUERY_ACTIONS.includes(action)) {
      answer = { status: 'unavailable', reason: 'bad_action' };
    } else if ((action === 'definition' || action === 'references') && !cleanPosition(position)) {
      answer = { status: 'unavailable', reason: 'bad_position' };
    } else if (signal?.aborted) {
      answer = { status: 'cancelled' };
    } else {
      const clean = cleanRelativePath(relative);
      answer = await oneAtATime(root, clean, () => queryFor(root, clean, { action, position, includeDeclaration, signal }));
    }
    log('INFO', 'workspace_lsp_agent.query', { action: String(action || '').slice(0, 20), status: answer.status });
    return answer;
  }

  function dispose() {
    disposed = true;
    stopListening();
    for (const set of [...waiters.values()]) for (const check of [...set]) check.abort?.();
    latest.clear();
    busy.clear();
  }

  return Object.freeze({ fileErrors, query, dispose });
}

module.exports = {
  DEFAULT_BUDGET_MS, DEFAULT_QUERY_BUDGET_MS, LANGUAGE_ID_OF_EXTENSION, MAX_LISTED_ERRORS, clip, createLspAgent, languageIdOfPath, summarize,
};
