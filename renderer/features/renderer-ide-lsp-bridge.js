/* renderer/features/renderer-ide-lsp-bridge.js - row 224 C7: the editor-side bridge to the language
 * servers that run in the main process (window.jennyShell.workspaceLsp). It
 *   - keeps every open `jenny-workspace` model that a server reads in sync (the whole text, at most once
 *     per debounce window per document, never two syncs in flight for one document),
 *   - sends a pending change at once before any request on that document,
 *   - holds each language's last status (seeded by describe(), kept by status events),
 *   - fans out diagnostics and applyEdit events.
 * It is also what the rest of the editor reaches as globalThis.rendererIdeLsp (the controller sets
 * it): languageOfId, isReady, readyLanguages, request, cancel, onStatus.
 *
 * Everything is injected (getApi, getMonaco, timers) so tests drive it under Node with fakes. A missing
 * IPC method or a throw reads as { ok: false, code: 'unavailable' }. Nothing is sent after dispose(). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeLspBridge = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const DEFAULT_DEBOUNCE_MS = 150;
  const SCHEME = 'jenny-workspace';
  const UNAVAILABLE = Object.freeze({ ok: false, code: 'unavailable' });

  function noop() {}

  function resolveConvert() {
    if (globalRef.rendererIdeLspConvert) return globalRef.rendererIdeLspConvert;
    return typeof require === 'function' ? require('./renderer-ide-lsp-convert') : null;
  }

  // The project-relative path of a model URI ({ scheme, path }); '' for any other scheme.
  function defaultPathOfUri(uri) {
    return uri?.scheme === SCHEME ? String(uri.path || '').replace(/^\/+/, '') : '';
  }

  function createIdeLspBridge(deps) {
    const options = deps || {};
    const getApi = typeof options.getApi === 'function' ? options.getApi : () => null;
    const getMonaco = typeof options.getMonaco === 'function' ? options.getMonaco : () => null;
    // Row 224 C8a: whether the editor's copy of a file has unsaved changes (the agent never reads one that has).
    const isUnsaved = typeof options.isUnsaved === 'function' ? options.isUnsaved : () => false;
    const pathOfUri = typeof options.pathOfUri === 'function' ? options.pathOfUri : defaultPathOfUri;
    // A model no document holds (a definition preview): not synced until adopt() says a document took it.
    const skipModel = typeof options.skipModel === 'function' ? options.skipModel : () => false;
    const setTimeoutFn = typeof options.setTimeoutFn === 'function' ? options.setTimeoutFn : (fn, ms) => setTimeout(fn, ms);
    const clearTimeoutFn = typeof options.clearTimeoutFn === 'function' ? options.clearTimeoutFn : (id) => clearTimeout(id);
    const debounceMs = Number.isFinite(options.debounceMs) && options.debounceMs >= 0 ? options.debounceMs : DEFAULT_DEBOUNCE_MS;
    const convert = resolveConvert();
    const languageOfId = (languageId) => convert.languageOfId(languageId);

    const statuses = new Map();
    const statusListeners = new Set();
    const diagnosticListeners = new Set();
    const applyEditListeners = new Set();
    const docsByModel = new Map();
    const docsByPath = new Map();
    let disposed = false;
    let eventsStarted = false;
    let unsubscribeEvents = null;
    let modelsAttached = false;
    const modelDisposables = [];

    // ---- IPC ---------------------------------------------------------------------

    // One call into workspaceLsp; any failure is `unavailable`.
    async function call(method, payload) {
      if (disposed) return UNAVAILABLE;
      try {
        const api = getApi();
        if (!api || typeof api[method] !== 'function') return UNAVAILABLE;
        const answer = await api[method](payload);
        return answer && typeof answer === 'object' ? answer : UNAVAILABLE;
      } catch (_error) {
        return UNAVAILABLE;
      }
    }

    function emit(listeners, value) {
      for (const listener of [...listeners]) {
        try {
          listener(value);
        } catch (_error) {
          /* a listener must not break the bridge */
        }
      }
    }

    // ---- status ------------------------------------------------------------------

    function setStatus(language, state, reason) {
      if (!language) return;
      statuses.set(language, { state: String(state || 'stopped'), reason: String(reason || '') });
      emit(statusListeners, { language, state: statuses.get(language).state, reason: statuses.get(language).reason });
    }

    function statusOf(language) {
      return Object.assign({}, statuses.get(language) || { state: 'stopped', reason: '' });
    }

    function isReady(language) {
      return statuses.get(language)?.state === 'ready';
    }

    function readyLanguages() {
      return convert.LANGUAGES.filter((language) => isReady(language));
    }

    function handleEvent(event) {
      if (disposed || !event || typeof event !== 'object') return;
      if (event.type === 'status') setStatus(event.language, event.state, event.reason);
      else if (event.type === 'diagnostics') emit(diagnosticListeners, event);
      else if (event.type === 'applyEdit') emit(applyEditListeners, event);
    }

    async function seedStatuses() {
      const described = await call('describe');
      if (disposed || !described.ok || !Array.isArray(described.languages)) return;
      for (const entry of described.languages) {
        if (entry && convert.LANGUAGES.includes(entry.language)) setStatus(entry.language, entry.state, entry.reason);
      }
    }

    // ---- document sync -----------------------------------------------------------

    function clearTimer(doc) {
      if (doc.timer !== null) clearTimeoutFn(doc.timer);
      doc.timer = null;
    }

    // Sends the document's whole text now; never while another sync of it is in flight (the
    // settle handler sends again, with the newest text, if a change arrived meanwhile).
    function send(doc) {
      if (disposed || doc.closed || !doc.openedAs) return;
      if (doc.inFlight) return;
      doc.dirty = false;
      doc.inFlight = call('sync', { path: doc.path, languageId: doc.openedAs, text: doc.model.getValue(), unsaved: isUnsaved(doc.path) === true })
        .then((answer) => {
          if (answer.ok && Number.isFinite(answer.version)) doc.version = answer.version;
        })
        .then(() => {
          doc.inFlight = null;
          if (doc.dirty && !disposed && !doc.closed) {
            clearTimer(doc);
            send(doc);
          }
        });
    }

    // The model's text changed: sync at the end of the debounce window (one timer per document).
    function scheduleSync(doc) {
      if (disposed || doc.closed || !doc.openedAs) return;
      doc.dirty = true;
      if (doc.inFlight || doc.timer !== null) return;
      doc.timer = setTimeoutFn(() => {
        doc.timer = null;
        send(doc);
      }, debounceMs);
    }

    function openDoc(doc) {
      const languageId = String(doc.model.getLanguageId?.() || '');
      if (!languageOfId(languageId)) return;
      doc.openedAs = languageId;
      send(doc);
    }

    function closeDoc(doc) {
      clearTimer(doc);
      if (!doc.openedAs) return;
      const languageId = doc.openedAs;
      doc.openedAs = '';
      doc.dirty = false;
      doc.version = 0;
      if (!disposed) call('close', { path: doc.path, languageId });
    }

    // Row 224 C8a: a file was saved; its server hears it (rust-analyzer checks on save).
    function noteSaved(path) {
      const doc = docsByPath.get(String(path || ''));
      if (disposed || !doc || doc.closed || !doc.openedAs) return;
      // A sync still on its way goes first, so the server saves the text it has.
      void flush(doc.path).then(() => {
        if (!disposed && !doc.closed && doc.openedAs) call('saved', { path: doc.path, languageId: doc.openedAs });
      });
    }

    function untrack(doc) {
      closeDoc(doc);
      doc.closed = true;
      for (const disposable of doc.disposables) disposable?.dispose?.();
      doc.disposables = [];
      docsByModel.delete(doc.model);
      if (docsByPath.get(doc.path) === doc) docsByPath.delete(doc.path);
    }

    function track(model, adopted = false) {
      if (disposed || !model || docsByModel.has(model) || (!adopted && skipModel(model))) return;
      const path = pathOfUri(model.uri);
      if (!path) return;
      const doc = { model, path, openedAs: '', timer: null, inFlight: null, dirty: false, version: 0, closed: false, disposables: [] };
      docsByModel.set(model, doc);
      docsByPath.set(path, doc);
      doc.disposables.push(
        model.onDidChangeContent?.(() => scheduleSync(doc)),
        model.onWillDispose?.(() => untrack(doc)),
        model.onDidChangeLanguage?.(() => {
          if (String(model.getLanguageId?.() || '') === doc.openedAs) return;
          closeDoc(doc);
          openDoc(doc);
        }),
      );
      openDoc(doc);
    }

    // Sends a pending change for `path` at once; resolves when the server has the newest text.
    async function flush(path) {
      const doc = docsByPath.get(String(path || ''));
      while (doc && !disposed && !doc.closed && (doc.inFlight || (doc.dirty && doc.openedAs))) {
        if (doc.inFlight) {
          await doc.inFlight;
        } else {
          clearTimer(doc);
          send(doc);
        }
      }
    }

    async function request(method, opts) {
      const o = opts || {};
      if (o.path) await flush(o.path);
      const payload = { method, params: o.params || {} };
      for (const key of ['path', 'languageId', 'language', 'requestId']) {
        if (o[key] !== undefined) payload[key] = o[key];
      }
      return call('request', payload);
    }

    function cancel(requestId) {
      return call('cancel', { requestId });
    }

    // A project switch: what the old project's servers said no longer holds (each language reads as
    // stopped, which clears its markers and ends the TypeScript takeover); then ask main again.
    function refresh() {
      if (disposed) return;
      for (const language of [...statuses.keys()]) setStatus(language, 'stopped', '');
      seedStatuses();
    }

    // Sends every tracked document's whole text again. The controller calls it once the owner allows
    // language tools in the project: a sync refused before that (needs_trust) is not retried on its own.
    function resync() {
      if (disposed) return;
      for (const doc of docsByModel.values()) {
        if (doc.closed || !doc.openedAs) continue;
        doc.dirty = true;
        clearTimer(doc);
        send(doc);
      }
    }

    function subscribe(listeners, listener) {
      if (typeof listener !== 'function') return noop;
      listeners.add(listener);
      return () => listeners.delete(listener);
    }

    // ---- lifecycle ---------------------------------------------------------------

    function attachModels() {
      const editor = getMonaco()?.editor;
      if (modelsAttached || !editor) return;
      modelsAttached = true;
      modelDisposables.push(editor.onDidCreateModel?.((model) => track(model)));
      for (const model of editor.getModels?.() || []) track(model);
    }

    /**
     * Subscribes to the IPC events once, seeds the statuses with one describe() and starts
     * tracking models. Call it again once Monaco has loaded if it was not there the first time.
     */
    function start() {
      if (disposed) return;
      if (!eventsStarted) {
        eventsStarted = true;
        try {
          const unsubscribe = getApi()?.onEvent?.(handleEvent);
          unsubscribeEvents = typeof unsubscribe === 'function' ? unsubscribe : null;
        } catch (_error) {
          unsubscribeEvents = null;
        }
        seedStatuses();
      }
      attachModels();
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      try {
        unsubscribeEvents?.();
      } catch (_error) {
        /* already gone */
      }
      unsubscribeEvents = null;
      for (const doc of [...docsByModel.values()]) {
        clearTimer(doc);
        doc.closed = true;
        for (const disposable of doc.disposables) disposable?.dispose?.();
        doc.disposables = [];
      }
      docsByModel.clear();
      docsByPath.clear();
      for (const disposable of modelDisposables.splice(0)) disposable?.dispose?.();
      statusListeners.clear();
      diagnosticListeners.clear();
      applyEditListeners.clear();
    }

    return {
      start,
      dispose,
      languageOfId,
      isReady,
      readyLanguages,
      statusOf,
      request,
      cancel,
      flush,
      noteSaved,
      refresh,
      resync,
      // A Workspace document took a model the bridge had skipped (a definition preview): sync it now.
      adopt: (model) => track(model, true),
      // The server's version of the document as of the last sync it answered (0 = none yet).
      versionOf: (path) => docsByPath.get(String(path || ''))?.version || 0,
      onStatus: (listener) => subscribe(statusListeners, listener),
      onDiagnostics: (listener) => subscribe(diagnosticListeners, listener),
      onApplyEdit: (listener) => subscribe(applyEditListeners, listener),
      answerApplyEdit: (answer) => call('answerApplyEdit', answer),
    };
  }

  return { createIdeLspBridge, defaultPathOfUri };
});
