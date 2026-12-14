/* renderer/features/renderer-ide-document-pane-host.js - shared DOM lifecycle,
 * disposal fence, per-path generation gating, error banner, and safe logging
 * for Workspace IDE document panes (image, DOCX, PDF). Backed by canonical
 * renderer/shared/async-fence.js. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeDocumentPaneHost = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};

  function resolveAsyncFence(injected) {
    if (injected && typeof injected.createDisposalFence === 'function') {
      return injected;
    }
    if (globalRef.rendererAsyncFence) {
      return globalRef.rendererAsyncFence;
    }
    if (typeof require === 'function') {
      try {
        return require('../shared/async-fence');
      } catch (_error) {
        /* unavailable */
      }
    }
    return {
      createDisposalFence() {
        let disposed = false;
        const cleanups = [];
        return {
          isDisposed: () => disposed,
          dispose() {
            if (disposed) return false;
            disposed = true;
            for (const fn of cleanups.splice(0)) {
              try { fn(); } catch (_error) { /* contained */ }
            }
            return true;
          },
          onDispose(fn) {
            if (typeof fn !== 'function') return () => {};
            if (disposed) {
              try { fn(); } catch (_error) { /* contained */ }
              return () => {};
            }
            cleanups.push(fn);
            return () => {};
          },
        };
      },
      createGenerationGate() {
        let generation = 1;
        return {
          bump: () => { generation += 1; return generation; },
          capture: () => Object.freeze({ generation }),
          isCurrent: (token) => Boolean(token) && token.generation === generation,
        };
      },
    };
  }

  function createIdeDocumentPaneHost(options) {
    const opts = options || {};
    const getHost = typeof opts.getHost === 'function' ? opts.getHost : () => null;
    const paneClassName = String(opts.paneClassName || 'ide-document-pane');
    const dataset = opts.dataset && typeof opts.dataset === 'object' ? opts.dataset : null;
    const buildMarkup = typeof opts.buildMarkup === 'function' ? opts.buildMarkup : () => '';
    const onMount = typeof opts.onMount === 'function' ? opts.onMount : () => {};
    const onDispose = typeof opts.onDispose === 'function' ? opts.onDispose : () => {};
    const errorSelector = typeof opts.errorSelector === 'string' ? opts.errorSelector : '';
    const logFn = typeof opts.log === 'function' ? opts.log : () => {};

    const asyncFence = resolveAsyncFence(opts.asyncFence);
    const disposalFence = asyncFence.createDisposalFence();
    const pathGenerations = new Map();
    let generationCounter = 0;

    let paneEl = null;
    let errorEl = null;

    function safeLog(level, event, fields) {
      try {
        logFn(level, event, fields);
      } catch (_error) {
        /* logging is non-fatal */
      }
    }

    function ensurePane() {
      if (paneEl) return paneEl;
      if (disposalFence.isDisposed()) return null;
      const host = getHost();
      const documentRef = host?.ownerDocument || null;
      if (!host || !documentRef) return null;
      const element = documentRef.createElement('div');
      element.className = `${paneClassName} hidden`;
      if (dataset) {
        for (const [key, value] of Object.entries(dataset)) {
          element.dataset[key] = value;
        }
      }
      element.innerHTML = buildMarkup(documentRef);
      paneEl = element;
      errorEl = errorSelector ? paneEl.querySelector(errorSelector) : null;
      onMount(paneEl, documentRef);
      host.appendChild(paneEl);
      return paneEl;
    }

    function getPane() {
      return paneEl;
    }

    function isVisible() {
      return Boolean(paneEl && !paneEl.classList.contains('hidden'));
    }

    function showPane() {
      paneEl?.classList.remove('hidden');
    }

    function hidePane() {
      paneEl?.classList.add('hidden');
    }

    function showError(message) {
      if (!errorEl) return;
      errorEl.textContent = String(message ?? '');
      errorEl.classList.remove('hidden');
    }

    function clearError() {
      if (!errorEl) return;
      errorEl.classList.add('hidden');
      errorEl.textContent = '';
    }

    function showOnlyContainer(records, activeRecord) {
      for (const candidate of records) {
        candidate.container?.classList.toggle('hidden', candidate !== activeRecord);
      }
    }

    function nextGeneration(path) {
      generationCounter += 1;
      pathGenerations.set(path, generationCounter);
      return generationCounter;
    }

    function isCurrentGeneration(path, token) {
      if (disposalFence.isDisposed()) return false;
      return pathGenerations.get(path) === token;
    }

    function clearGeneration(path, expectedToken) {
      if (!pathGenerations.has(path)) return;
      if (expectedToken !== undefined && pathGenerations.get(path) !== expectedToken) return;
      pathGenerations.delete(path);
    }

    function clearAllGenerations() {
      pathGenerations.clear();
    }

    function dispose() {
      if (!disposalFence.dispose()) return false;
      const mountedPane = paneEl;
      const documentRef = mountedPane?.ownerDocument || null;
      try {
        onDispose(mountedPane, documentRef);
      } catch (_error) {
        /* disposal must finish cleanly */
      }
      pathGenerations.clear();
      mountedPane?.remove?.();
      paneEl = null;
      errorEl = null;
      return true;
    }

    return {
      ensurePane,
      getPane,
      isVisible,
      showPane,
      hidePane,
      showError,
      clearError,
      showOnlyContainer,
      nextGeneration,
      isCurrentGeneration,
      clearGeneration,
      clearAllGenerations,
      isDisposed: disposalFence.isDisposed,
      safeLog,
      dispose,
    };
  }

  return { createIdeDocumentPaneHost };
});
