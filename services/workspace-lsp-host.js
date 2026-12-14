'use strict';

// Row 224 Track C, slice C1 (the workspace IDE toolchains plan):
// the Electron-main side of the language-server host.
//
// The jenny-toolchain helper starts, bounds and ends each server and carries its
// messages (`lsp.open`, `lsp.send`, `lsp.close`; events `lsp.message`, `lsp.exit`).
// This module owns the conversation with the server: one session per (project root,
// language), the JSON-RPC ids, `initialize`, the answers a server asks its client for,
// a copy of every open document so a restarted server gets them again, and when a
// server that ended is started again.
//
// A server runs project code, so none starts before the owner has confirmed the
// project's tooling (`needs_trust`). A server that ends before it answers `initialize`,
// that outgrew its memory limit, or that crashed more often than `restartDelaysMs`
// allows stays off with a reason until `restart()`. One the helper ended for being idle
// starts again on the next use.
//
// Everything a server sends is untrusted: answers and notifications are handed on as
// data, a message is never logged, and neither is an environment value.
//
// Slices C2 and C3 (the IDE language servers spec) widen the
// client capabilities to the editor features, ask a server that answers diagnostics only
// on request (TypeScript 7) after each change, hand a server's `workspace/applyEdit` to
// `onApplyEdit` (the editor shows the change and answers), and pass each server's own
// memory limit and idle time to the helper.
// C8a (the shared LSP host design): the agent shares these sessions; a
// document has holders (`editor`, `agent`) and the editor's unsaved flag; saves reach servers that ask.
// D3 (plan section 8): while the project's dev container is open, `getContainer` gives its tools; the server
// then runs in it, started through the CLI, and every file name is mapped both ways (workspace-lsp-container.js).

const { rootKey } = require('./workspace-project-environment');
const { createWireMapper, resolveContainerServer } = require('./workspace-lsp-container');
const { createDiagnosticPuller, launchFor } = require('./workspace-lsp-host-parts');
const {
  ANSWER_NULL, CLIENT_CAPABILITIES, applyEditAnswer, fail, isPlainObject, pathToUri, saveOptions, settingAt, uriToPath,
} = require('./workspace-lsp-protocol');

const MAX_SESSIONS = 16;
const MAX_PENDING = 256;
const MAX_ERROR_CHARS = 300;
const HOLDERS = new Set(['editor', 'agent']);
const EXIT_WAIT_MS = 5000;
const APPLY_EDIT_TIMEOUT_MS = 60000;
/**
 * @param {object} deps
 * @param {{request: Function, onEvent: Function, onExit: Function, hold: Function}} deps.client the toolchain client
 * @param {(query: {root: string, language: string, env: object}) => object} deps.resolveServer workspace-lsp-servers
 * @param {(root: string) => Promise<{trusted: boolean}>} deps.checkTrust the `project_tooling` grant
 * @param {(root: string) => object} deps.getEnv the environment a server in this project runs in
 * @param {() => boolean} [deps.isEnabled]
 * @param {(root: string, language: string, params: object) => Promise<{applied: boolean, failureReason?: string}>} [deps.onApplyEdit]
 *   answers a server's `workspace/applyEdit`; without it every one is refused
 * @param {(root: string) => object|null} [deps.getContainer] the open dev container's tools for a project
 *   (`{ env, wrapSpawn, exec, paths }`), or null: the server then runs on this PC
 */
function createLspHost({
  client,
  resolveServer,
  checkTrust,
  getEnv = () => ({}),
  isEnabled = () => true,
  onApplyEdit = null,
  getContainer = () => null,
  logger = () => {},
  platform = process.platform,
  now = Date.now,
  processId = process.pid,
  requestTimeoutMs = 10000,
  initializeTimeoutMs = 30000,
  restartDelaysMs = [1000, 5000, 15000],
  stableMs = 5 * 60 * 1000,
  maxDocuments = 64,
  maxDocumentChars = 400000,
} = {}) {
  const sessions = new Map(); // `${rootKey}\n${language}` -> session
  const byHelperId = new Map();
  const exitWaiters = new Map();
  const listeners = new Set();
  let unwire = null;
  let disposed = false;

  function log(level, event, fields) {
    try { logger(level, event, fields); } catch (_error) { /* a logger never breaks the host */ }
  }

  function emit(payload) {
    for (const listener of [...listeners]) {
      try { listener(payload); } catch (_error) { /* a listener's failure stays its own */ }
    }
  }

  function setState(session, state, reason = '') {
    if (session.state === state && session.reason === reason) return; // nothing changed: nothing to say
    session.state = state;
    session.reason = reason;
    log('info', 'lsp.state', { language: session.language, state, reason });
    emit({ type: 'status', root: session.root, language: session.language, state, reason });
  }

  function sessionOf(root, language) {
    const key = `${rootKey(root, platform)}\n${language}`;
    let session = sessions.get(key);
    if (session) return session;
    if (sessions.size >= MAX_SESSIONS) {
      // Make room by forgetting a record with nothing live and nothing open.
      for (const [oldKey, old] of sessions) {
        if (!old.helperId && !old.starting && old.docs.size === 0) { sessions.delete(oldKey); break; }
      }
      if (sessions.size >= MAX_SESSIONS) return null;
    }
    session = {
      key, root, language, state: 'stopped', reason: '', helperId: null, release: null, server: null,
      capabilities: null, mapper: null, nextId: 1, pending: new Map(), docs: new Map(), generation: 0,
      restarts: 0, readyAt: 0, notBefore: 0, starting: null, restartTimer: null, pulls: new Map(), refreshProbe: false,
    };
    sessions.set(key, session);
    return session;
  }

  function failPending(session, code) {
    for (const done of [...session.pending.values()]) done(fail(code));
  }

  async function send(session, message) {
    if (!session.helperId) throw Object.assign(new Error('server_exited'), { code: 'server_exited' });
    let wire = message;
    if (session.mapper) {
      const mapped = session.mapper.outgoing(message);
      if (!mapped.ok) throw Object.assign(new Error(mapped.code), { code: mapped.code });
      wire = mapped.message;
    }
    await client.request('lsp.send', { session: session.helperId, message: wire });
  }

  function sendCode(error) {
    if (error?.code === 'frame_too_large') return 'too_large';
    if (error?.code === 'unknown_session') return 'server_exited';
    return String(error?.code || 'send_failed');
  }

  const notify = (session, method, params) => send(session, { jsonrpc: '2.0', method, params });

  // One request to the server; resolves `{ ok, result }` or `{ ok: false, code }`, never rejects.
  function rpc(session, method, params, { timeoutMs = requestTimeoutMs, signal } = {}) {
    if (session.pending.size >= MAX_PENDING) return Promise.resolve(fail('busy'));
    const id = session.nextId;
    session.nextId += 1;
    return new Promise((resolve) => {
      let timer = null;
      const done = (answer) => {
        if (!session.pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(answer);
      };
      const cancel = (code) => {
        if (!session.pending.has(id)) return;
        notify(session, '$/cancelRequest', { id }).catch(() => {});
        done(fail(code));
      };
      function onAbort() { cancel('cancelled'); }
      session.pending.set(id, done);
      if (signal?.aborted) { done(fail('cancelled')); return; }
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => cancel('timeout'), timeoutMs);
      send(session, { jsonrpc: '2.0', id, method, params }).catch((error) => done(fail(sendCode(error))));
    });
  }

  // The answer to a request the server makes of its client.
  function answerFor(session, method, params) {
    if (method === 'workspace/diagnostic/refresh') {
      for (const doc of session.docs.values()) schedulePull(session, doc);
      return { result: null };
    }
    if (method === 'workspace/applyEdit') return applyEditAnswer(onApplyEdit, session.root, session.language, params, APPLY_EDIT_TIMEOUT_MS);
    if (method === 'workspace/configuration') {
      const items = Array.isArray(params?.items) ? params.items.slice(0, 64) : [];
      return { result: items.map((item) => settingAt(session.server?.settings, item?.section)) };
    }
    if (ANSWER_NULL.has(method)) return { result: null };
    if (method === 'workspace/workspaceFolders') return { result: [{ uri: pathToUri(session.root), name: 'workspace' }] };
    return { error: { code: -32601, message: 'Not supported.' } };
  }

  function onMessage(session, message) {
    if (!isPlainObject(message)) return;
    const hasId = typeof message.id === 'number' || typeof message.id === 'string';
    if (typeof message.method === 'string') {
      if (!hasId) {
        emit({ type: 'notification', root: session.root, language: session.language, method: message.method, params: message.params ?? null });
        return;
      }
      Promise.resolve(answerFor(session, message.method, message.params))
        .then((answer) => send(session, { jsonrpc: '2.0', id: message.id, ...answer }))
        .catch((error) => (error?.code === 'outside_container'
          ? send(session, { jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Outside the project.' } }).catch(() => {})
          : undefined));
      return;
    }
    const done = hasId ? session.pending.get(message.id) : undefined;
    if (!done) return; // the late answer to a request that timed out or was cancelled
    if (isPlainObject(message.error)) {
      const tooLarge = message.error.data?.jenny === 'too_large';
      done(fail(tooLarge ? 'too_large' : 'server_error', {
        error: { code: Number(message.error.code) || 0, message: String(message.error.message ?? '').slice(0, MAX_ERROR_CHARS) },
      }));
      return;
    }
    done({ ok: true, result: message.result ?? null });
  }

  function scheduleRestart(session, delay) {
    clearTimeout(session.restartTimer);
    session.restartTimer = setTimeout(() => {
      session.restartTimer = null;
      if (session.docs.size > 0) ensure(session.root, session.language).catch(() => {});
    }, delay);
    session.restartTimer.unref?.();
  }

  // The helper says a server is gone (or the helper itself is).
  function onExit(helperId, reason) {
    const waiter = exitWaiters.get(helperId);
    if (waiter) waiter();
    const session = byHelperId.get(helperId);
    if (!session) return;
    byHelperId.delete(helperId);
    const wasReady = session.state === 'ready';
    session.helperId = null;
    session.capabilities = null;
    session.mapper = null;
    session.release?.();
    session.release = null;
    failPending(session, 'server_exited');
    if (session.state === 'off' || disposed) return; // already decided (a failed start)
    if (reason === 'closed' || reason === 'idle') { setState(session, 'stopped', reason); return; }
    if (reason === 'memory') { setState(session, 'off', 'memory'); return; }
    if (!wasReady) { setState(session, 'off', 'start_failed'); return; }
    if (now() - session.readyAt >= stableMs) session.restarts = 0;
    if (session.restarts >= restartDelaysMs.length) { setState(session, 'off', 'crash_limit'); return; }
    const delay = restartDelaysMs[session.restarts];
    session.restarts += 1;
    session.notBefore = now() + delay;
    setState(session, 'stopped', 'crashed');
    scheduleRestart(session, delay);
  }

  function wire() {
    if (unwire) return;
    const offEvent = client.onEvent(({ event, params }) => {
      if (event === 'lsp.message') {
        const session = byHelperId.get(params.session);
        if (session) onMessage(session, session.mapper ? session.mapper.incoming(params.message) : params.message);
      } else if (event === 'lsp.exit') {
        onExit(params.session, String(params.reason || 'exited'));
      } else if (event === 'lsp.dropped') {
        log('warn', 'lsp.dropped', { reason: String(params.reason || '').slice(0, 40), bytes: Number(params.bytes) || 0 });
      }
    });
    const offExit = client.onExit(({ expected }) => {
      for (const helperId of [...byHelperId.keys()]) onExit(helperId, expected ? 'closed' : 'crashed');
    });
    unwire = () => { offEvent(); offExit(); };
  }

  function waitForExit(helperId) {
    return new Promise((resolve) => {
      const timer = setTimeout(finish, EXIT_WAIT_MS);
      function finish() {
        clearTimeout(timer);
        exitWaiters.delete(helperId);
        resolve();
      }
      exitWaiters.set(helperId, finish);
    });
  }

  // Opens the server in the helper. One the helper still has from an earlier start that
  // this host gave up on is ended first: its conversation cannot be joined half way.
  async function openInHelper(session, server, launch) {
    const params = { root: session.root, language: session.language, ...launch };
    if (Number.isInteger(server.memoryLimitMb)) params.memoryLimitMb = server.memoryLimitMb;
    if (Number.isInteger(server.idleMs)) params.idleMs = server.idleMs;
    let opened = await client.request('lsp.open', params);
    if (opened?.existing) {
      const gone = waitForExit(opened.session);
      await client.request('lsp.close', { session: opened.session }).catch(() => {});
      await gone;
      opened = await client.request('lsp.open', params);
      if (opened?.existing) throw Object.assign(new Error('start_failed'), { code: 'start_failed' });
    }
    if (typeof opened?.session !== 'string' || opened.session === '') throw Object.assign(new Error('start_failed'), { code: 'start_failed' });
    return opened.session;
  }

  function initializeParams(session) {
    const uri = pathToUri(session.root);
    return {
      processId: session.mapper ? null : processId, // a server in the container cannot see a process of this PC
      clientInfo: { name: 'Jenny' },
      rootUri: uri,
      rootPath: session.root,
      workspaceFolders: [{ uri, name: 'workspace' }],
      capabilities: CLIENT_CAPABILITIES,
      initializationOptions: session.server.initializationOptions ?? undefined,
    };
  }

  const { schedulePull } = createDiagnosticPuller({ rpc, emit });

  // Brings a document in the server up to the copy held here.
  async function syncDocument(session, doc) {
    if (doc.sentGeneration === session.generation && doc.sentVersion === doc.version) return;
    const first = doc.sentGeneration !== session.generation;
    const { uri, languageId, version, text, sentGeneration, sentVersion } = doc;
    doc.sentGeneration = session.generation;
    doc.sentVersion = version;
    try {
      if (first) await notify(session, 'textDocument/didOpen', { textDocument: { uri, languageId, version, text } });
      else await notify(session, 'textDocument/didChange', { textDocument: { uri, version }, contentChanges: [{ text }] });
    } catch (error) { Object.assign(doc, { sentGeneration, sentVersion }); throw error; } // not sent: the next sync sends it again
    schedulePull(session, doc);
  }

  // The tools of the project's open dev container, or null (none open, or the hook failed).
  function containerFor(root) {
    try { return getContainer(root) || null; } catch (_error) { return null; }
  }

  async function start(session) {
    const stopped = (reason) => {
      if (session.state !== 'off') setState(session, 'stopped', reason);
      return fail(session.reason);
    };
    const refresh = session.refreshProbe === true; // an owner Restart asks the resolver to look again, once
    session.refreshProbe = false;
    let helperId = null;
    try {
      const trust = await checkTrust(session.root);
      if (trust?.trusted !== true) return stopped('needs_trust');
      const tools = containerFor(session.root);
      const env = (tools ? tools.env : getEnv(session.root)) || {};
      // A server only the agent asked for is never the project's own copy (the agent can write it).
      const projectLocal = [...session.docs.values()].some((doc) => doc.holders.has('editor'));
      const resolved = tools
        ? await resolveContainerServer({ language: session.language, exec: tools.exec, workspaceFolder: tools.paths.workspaceFolder, projectLocal })
        : await resolveServer({ root: session.root, language: session.language, env, projectLocal, ...(refresh ? { refresh: true } : {}) });
      if (!resolved?.ok) return stopped(resolved?.code || 'not_found');
      if (disposed) return stopped('disposed');
      setState(session, 'starting');
      wire();
      session.server = resolved.server;
      const launch = launchFor(tools, resolved.server, env);
      session.mapper = tools ? createWireMapper(tools.paths) : null;
      helperId = await openInHelper(session, resolved.server, launch);
      session.helperId = helperId;
      session.generation += 1;
      session.pulls.clear();
      session.release = client.hold();
      byHelperId.set(helperId, session);
      const answer = await rpc(session, 'initialize', initializeParams(session), { timeoutMs: initializeTimeoutMs });
      if (session.helperId !== helperId) return fail(session.reason || 'start_failed'); // it ended meanwhile
      if (!answer.ok) throw Object.assign(new Error('start_failed'), { code: 'start_failed' });
      session.capabilities = isPlainObject(answer.result?.capabilities) ? answer.result.capabilities : {};
      await notify(session, 'initialized', {});
      session.readyAt = now();
      session.notBefore = 0;
      setState(session, 'ready');
      // A document outside the project has no name in the container: it stays unsent (its owner is told on the next change).
      for (const doc of session.docs.values()) await syncDocument(session, doc).catch((error) => { if (error?.code !== 'outside_container') throw error; });
      return { ok: true, session };
    } catch (error) {
      if (session.helperId && session.helperId === helperId) {
        // A server that would not start stays off; ending it is the helper's work.
        setState(session, 'off', 'start_failed');
        client.request('lsp.close', { session: helperId }).catch(() => {});
        return fail('start_failed');
      }
      return stopped(String(error?.code || 'start_failed'));
    }
  }

  async function ensure(root, language) {
    if (disposed) return fail('disposed');
    if (!isEnabled()) return fail('disabled');
    if (typeof root !== 'string' || root === '' || typeof language !== 'string' || language === '') return fail('bad_params');
    const session = sessionOf(root, language);
    if (!session) return fail('too_many_servers');
    if (session.state === 'ready') return { ok: true, session };
    if (session.state === 'off') return fail(session.reason);
    if (session.starting) return session.starting;
    if (session.notBefore > now()) return fail('restarting');
    session.starting = start(session).finally(() => { session.starting = null; });
    return session.starting;
  }

  /** One request to the project's server for `language`; starts the server when needed. Never rejects. */
  async function request(root, language, method, params, options) {
    const started = await ensure(root, language);
    if (!started.ok) return started;
    return rpc(started.session, method, params, options);
  }

  /** Opens a document in the server, or replaces its text (the whole text, every time), for `holder`
   * (`editor` by default; the editor says whether its copy has unsaved changes). */
  async function updateDocument(root, language, { path: file, text, languageId, holder = 'editor', unsaved = false } = {}) {
    if (typeof file !== 'string' || file === '' || typeof text !== 'string' || typeof languageId !== 'string' || !HOLDERS.has(holder)) return fail('bad_params');
    if (text.length > maxDocumentChars) {
      await closeDocument(root, language, file, holder);
      return fail('too_large');
    }
    const session = disposed ? null : sessionOf(root, language);
    if (!session) return fail(disposed ? 'disposed' : 'too_many_servers');
    const key = rootKey(file, platform);
    let doc = session.docs.get(key);
    if (!doc) {
      if (session.docs.size >= maxDocuments) return fail('too_many_documents');
      doc = { key, uri: pathToUri(file), languageId, version: 0, text: '', sentGeneration: 0, sentVersion: 0, holders: new Set(), unsaved: false };
      session.docs.set(key, doc);
    }
    doc.holders.add(holder);
    if (holder === 'editor') doc.unsaved = unsaved === true;
    doc.version += 1;
    doc.text = text;
    doc.languageId = languageId;
    // Kept even when the server is not running: it is sent when one starts.
    const started = await ensure(root, language);
    if (!started.ok) return started;
    try {
      await syncDocument(session, doc);
      return { ok: true, uri: doc.uri, version: doc.version };
    } catch (error) {
      return fail(sendCode(error));
    }
  }

  /** `holder` lets go of a document; the last one closes it in the server and forgets its text. */
  async function closeDocument(root, language, file, holder = 'editor') {
    const session = sessions.get(`${rootKey(root, platform)}\n${language}`);
    const key = rootKey(file, platform);
    const doc = session?.docs.get(key);
    if (!doc) return { ok: true };
    doc.holders?.delete(holder);
    if (holder === 'editor') doc.unsaved = false;
    if (doc.holders?.size > 0) return { ok: true };
    session.docs.delete(key);
    session.pulls.delete(doc.uri);
    if (session.state === 'ready' && doc.sentGeneration === session.generation) {
      await notify(session, 'textDocument/didClose', { textDocument: { uri: doc.uri } }).catch(() => {});
    }
    return { ok: true };
  }

  /** The editor saved a document (no unsaved changes now); a server that asked for saves hears it. */
  async function saveDocument(root, language, file) {
    const session = sessions.get(`${rootKey(root, platform)}\n${language}`);
    const doc = session?.docs.get(rootKey(file, platform));
    if (!doc) return { ok: true };
    if (doc.holders.has('editor')) doc.unsaved = false;
    const save = saveOptions(session.capabilities);
    if (!save || session.state !== 'ready' || doc.sentGeneration !== session.generation) return { ok: true, sent: false };
    const params = save.includeText ? { textDocument: { uri: doc.uri }, text: doc.text } : { textDocument: { uri: doc.uri } };
    try { await notify(session, 'textDocument/didSave', params); } catch (error) { return fail(sendCode(error)); }
    return { ok: true, sent: true };
  }

  /** A document as held here: `{ uri, version, text, holders, unsaved }`, or null. */
  function peekDocument(root, language, file) {
    const doc = sessions.get(`${rootKey(root, platform)}\n${language}`)?.docs.get(rootKey(file, platform));
    return doc ? { uri: doc.uri, version: doc.version, text: doc.text, holders: [...doc.holders], unsaved: doc.unsaved } : null;
  }

  /** Every session record: `{ root, language, state, editorDocuments }` (the agent's slot rule). */
  const listSessions = () => [...sessions.values()].map(({ root: r, language: l, state: s, docs }) => ({
    root: r, language: l, state: s, editorDocuments: [...docs.values()].filter((doc) => doc.holders.has('editor')).length }));

  function status(root, language) {
    const session = sessions.get(`${rootKey(root, platform)}\n${language}`);
    if (!isEnabled()) return { state: 'off', reason: 'disabled', server: '', capabilities: null };
    if (!session) return { state: 'stopped', reason: '', server: '', capabilities: null };
    return { state: session.state, reason: session.reason, server: session.server?.id || '', capabilities: session.capabilities };
  }

  /** What the owner may be shown about the session: its state and the server's label (never a path). */
  function describe(root, language) {
    const current = status(root, language);
    const session = sessions.get(`${rootKey(root, platform)}\n${language}`);
    const server = session?.server;
    return {
      state: current.state,
      reason: current.reason,
      label: server ? String(server.label || server.id || '') : '',
      version: server ? String(server.version || '') : '',
      source: server ? String(server.source || '') : '',
      pullsDiagnostics: Boolean(current.capabilities?.diagnosticProvider),
    };
  }

  async function endSession(session) {
    clearTimeout(session.restartTimer);
    session.restartTimer = null;
    session.notBefore = 0;
    const helperId = session.helperId;
    if (!helperId) return;
    const gone = waitForExit(helperId);
    await client.request('lsp.close', { session: helperId }).catch(() => {});
    await gone;
  }

  /** Ends the server; its documents are kept and it starts again on the next use. */
  async function stop(root, language) {
    const session = sessions.get(`${rootKey(root, platform)}\n${language}`);
    if (session) await endSession(session);
    return { ok: true };
  }

  /** Starts a server that is off (after a crash limit, a failed start or the memory limit) again. */
  async function restart(root, language) {
    const session = sessions.get(`${rootKey(root, platform)}\n${language}`);
    if (session) {
      await endSession(session);
      session.restarts = 0;
      session.refreshProbe = true;
      if (session.state === 'off') setState(session, 'stopped', '');
    }
    const started = await ensure(root, language);
    return started.ok ? { ok: true } : started;
  }

  /** Starts the project's servers that have documents waiting (after the owner allowed the project's tooling). */
  async function wake(root) {
    const prefix = `${rootKey(root, platform)}\n`;
    const waiting = [...sessions.values()].filter((session) => session.key.startsWith(prefix) && session.docs.size > 0);
    await Promise.all(waiting.map((session) => ensure(session.root, session.language).catch(() => {})));
    return { ok: true };
  }

  /** Ends every server of a project and keeps its documents: the next use starts it again (after a permission is forgotten). */
  async function stopRoot(root) {
    const prefix = `${rootKey(root, platform)}\n`;
    await Promise.all([...sessions.values()].filter((session) => session.key.startsWith(prefix)).map(endSession));
    return { ok: true };
  }

  /** Ends every project's server for one language (the owner changed which program runs it). */
  async function stopLanguage(language) {
    const mine = [...sessions.values()].filter((session) => session.language === language);
    await Promise.all(mine.map(endSession));
    for (const session of mine) {
      session.restarts = 0;
      if (session.state === 'off') setState(session, 'stopped', '');
    }
    return { ok: true };
  }

  /** Ends every server of a project and forgets its documents (the project was closed). */
  async function closeRoot(root) {
    const prefix = `${rootKey(root, platform)}\n`;
    const mine = [...sessions.values()].filter((session) => session.key.startsWith(prefix));
    for (const session of mine) session.docs.clear();
    await Promise.all(mine.map(endSession));
    for (const session of mine) sessions.delete(session.key);
  }

  /** Calls `listener` with `{ type: 'notification', root, language, method, params }` and `{ type: 'status', root, language, state, reason }`. */
  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  // The helper ends every server when it stops; this only lets go of what is held here.
  function dispose() {
    disposed = true;
    listeners.clear();
    for (const session of sessions.values()) {
      clearTimeout(session.restartTimer);
      failPending(session, 'disposed');
      session.release?.();
      session.release = null;
    }
    for (const finish of [...exitWaiters.values()]) finish();
    sessions.clear();
    byHelperId.clear();
    unwire?.();
    unwire = null;
  }

  return Object.freeze({
    request, updateDocument, closeDocument, saveDocument, peekDocument, listSessions, ensure, status, describe, stop, restart, wake, stopRoot, stopLanguage, closeRoot, subscribe, dispose,
  });
}

module.exports = { CLIENT_CAPABILITIES, createLspHost, pathToUri, uriToPath };
