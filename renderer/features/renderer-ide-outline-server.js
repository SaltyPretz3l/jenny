/* renderer/features/renderer-ide-outline-server.js - where the Outline view's symbols come from
 * (row 224 C13): the file's language server when it is ready (textDocument/documentSymbol,
 * converted by renderer-ide-lsp-symbols.js), else the built-in source of
 * renderer-ide-outline-providers.js (the TS/JS navigation tree, or a bounded text scanner).
 *
 * The factory below owns the loading state of that choice: the generation and in-flight keys
 * that drop a stale answer, the version the server failed to answer (the built-in source then
 * serves that version), and the two subscriptions that re-read the symbols (the followed model's
 * content, a language server changing status). The Outline view keeps the doc, the painting and
 * the scheduling, and passes them in as callbacks. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeOutlineServer = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // deps: { editorHost, providers, lspSymbols: () => module, getSymbolNav, activePath, isDisposed, logError,
  //   getDoc, setDoc, onSettled (an async answer was applied: repaint), onModelChange, onServerStatus }
  // doc = { path, version, status, symbols, truncated, server? }; server: true when the symbols came from the
  // file's language server (so a server turning ready or failing re-reads them).
  function createOutlineSymbolLoader(deps) {
    const { editorHost, providers, lspSymbols, getSymbolNav, activePath, isDisposed, logError, getDoc, setDoc, onSettled } = deps;
    let generation = 0;
    let inflight = ''; // `${path}@${version}` (plus `#lsp` for the server) of the request in flight
    let serverFailedAt = ''; // `${path}@${version}` the server failed to answer: the built-in source serves that version
    let modelWatch = null; // { model, subscription }: content changes of the followed model (O3)
    let serverWatch = null; // { bridge, unsubscribe }: language-server status changes

    // The text a provider reads: at most MAX_TEXT_CHARS, cut in the model (no full copy).
    function boundedText(model) {
      const cap = providers.MAX_TEXT_CHARS || 1024 * 1024;
      const length = typeof model.getValueLength === 'function' ? model.getValueLength() : -1;
      if (length > cap && typeof model.getPositionAt === 'function' && typeof model.getValueInRange === 'function') {
        const end = model.getPositionAt(cap);
        return { text: model.getValueInRange({ startLineNumber: 1, startColumn: 1, endLineNumber: end.lineNumber, endColumn: 1 }), cut: true };
      }
      return { text: String(model.getValue?.() || ''), cut: false };
    }

    // Typing that moves no caret (a paste below it, another group's edit) still re-scans.
    function watchModel(model) {
      if (modelWatch?.model === model) return;
      try { modelWatch?.subscription?.dispose?.(); } catch (_error) { /* already gone */ }
      modelWatch = null;
      if (!model || typeof model.onDidChangeContent !== 'function') return;
      modelWatch = { model, subscription: model.onDidChangeContent(() => deps.onModelChange()) };
    }

    function watchServerStatus() {
      const bridge = lspSymbols().getBridge?.() || null;
      if (!bridge || serverWatch?.bridge === bridge || typeof bridge.onStatus !== 'function') return;
      try { serverWatch?.unsubscribe?.(); } catch (_error) { /* already gone */ }
      serverWatch = null;
      serverWatch = { bridge, unsubscribe: bridge.onStatus(() => deps.onServerStatus()) };
    }

    function isCurrent(token, path, model, version) {
      return !isDisposed() && token === generation && activePath() === path && model.getVersionId?.() === version;
    }

    // Keep the previous symbols of the same file while a source answers (no flicker).
    function showLoading(path) {
      const doc = getDoc();
      setDoc(doc.path === path ? { ...doc, version: null } : { path, version: null, status: 'loading', symbols: [], truncated: '' });
    }

    async function loadNavigationTree(path, model, version) {
      const token = generation;
      const want = `${path}@${version}`;
      inflight = want;
      const nav = getSymbolNav();
      let tree = null;
      try {
        tree = nav && typeof nav.getNavigationTree === 'function' ? await nav.getNavigationTree(path) : null;
      } catch (error) {
        logError('navigation_tree', error);
      }
      if (inflight === want) inflight = '';
      if (!isCurrent(token, path, model, version)) return;
      const out = providers.outlineFromNavigationTree(tree, (offset) => model.getPositionAt(offset), {});
      // No tree yet (the worker is still starting): show empty and fetch again on the next activity.
      setDoc({ path, version: tree ? version : null, status: 'ready', symbols: out.symbols, truncated: out.truncated });
      onSettled();
    }

    // The built-in source: the TS/JS navigation tree or a bounded text scanner. A file type with neither
    // takes `unsupportedStatus` ('unsupported', or 'ready' with no symbols after a server failed).
    function loadBuiltIn(path, model, version, languageId, unsupportedStatus) {
      const provider = providers.providerFor(languageId, path);
      if (!provider) {
        setDoc({ path, version, status: unsupportedStatus, symbols: [], truncated: '' });
      } else if (provider === 'navtree') {
        if (editorHost?.isLargeFile?.(path) === true) {
          setDoc({ path, version, status: 'too-large', symbols: [], truncated: '' });
        } else {
          showLoading(path);
          void loadNavigationTree(path, model, version);
        }
      } else {
        const { text, cut } = boundedText(model);
        const out = providers.outlineFromText(languageId, text, { path });
        setDoc({ path, version, status: 'ready', symbols: out.symbols, truncated: out.truncated || (cut ? 'size' : '') });
      }
    }

    // The document symbols of the file's ready server; when the request fails TS/JS and the
    // scanned languages fall back to their built-in source, any other language shows no symbols.
    async function loadServerSymbols(path, model, version, languageId) {
      const token = generation;
      const want = `${path}@${version}#lsp`;
      inflight = want;
      let answer = null;
      const nav = getSymbolNav();
      try {
        // The symbol navigation's per-version request, shared with the breadcrumbs.
        answer = nav && typeof nav.serverDocumentSymbols === 'function'
          ? await nav.serverDocumentSymbols(model, path, languageId)
          : await lspSymbols().requestDocumentSymbols(path, languageId);
      } catch (error) {
        logError('document_symbols', error);
      }
      if (inflight === want) inflight = '';
      if (!isCurrent(token, path, model, version)) return;
      if (answer) {
        const out = lspSymbols().outlineFromDocumentSymbols(answer, path, {});
        setDoc({ path, version, status: 'ready', symbols: out.symbols, truncated: out.truncated, server: true });
      } else {
        serverFailedAt = `${path}@${version}`;
        loadBuiltIn(path, model, version, languageId, 'ready');
      }
      onSettled();
    }

    return {
      // Read the symbols of the followed `model` unless they are current or already requested.
      load(path, model) {
        const version = typeof model.getVersionId === 'function' ? model.getVersionId() : null;
        const languageId = String(editorHost?.getFocusedLanguageId?.() || editorHost?.getActiveLanguageId?.() || model.getLanguageId?.() || '');
        watchServerStatus();
        const serverLanguage = serverFailedAt === `${path}@${version}` ? null : lspSymbols().readyLanguageFor?.(languageId) || null;
        const doc = getDoc();
        // Current symbols from the same source, or the source already asked for this version: only the caret moved.
        if ((doc.path === path && doc.version !== null && doc.version === version && (doc.server === true) === Boolean(serverLanguage))
          || inflight === (serverLanguage ? `${path}@${version}#lsp` : `${path}@${version}`)) return;
        generation += 1;
        inflight = '';
        if (serverLanguage) {
          showLoading(path);
          void loadServerSymbols(path, model, version, languageId);
        } else {
          loadBuiltIn(path, model, version, languageId, 'unsupported');
        }
      },
      watchModel,
      // Drop every answer still on its way; `clearInflight` also forgets the request key.
      invalidate(clearInflight) {
        generation += 1;
        if (clearInflight) inflight = '';
      },
      dispose() {
        generation += 1;
        watchModel(null);
        try { serverWatch?.unsubscribe?.(); } catch (_error) { /* already gone */ }
        serverWatch = null;
      },
    };
  }

  return { createOutlineSymbolLoader };
});
