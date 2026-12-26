/* global window */

/* renderer/features/renderer-monaco-editor-utils-loader.js - the shared Monaco
 * lazy loader: the shared state on window, the AMD loader and environment setup,
 * and ensureMonacoEditorApi (loader + editor.main, one promise for every caller).
 * Split out of renderer-monaco-editor-utils.js (row 236 W3.4), which re-exposes
 * ensureMonacoEditorApi. The monaco-editor version pin lives in that file's header.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererMonacoEditorUtilsLoader = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const MONACO_THEME = 'vs-dark';
  const MONACO_STATE_KEY = '__jennyMonacoSharedState';

  function getSharedMonacoState() {
    const fallback = {
      ready: false,
      failed: false,
      readyPromise: null,
      loaderConfigured: false,
      failureReason: '',
      loggedFailure: false,
      requireErrorHookInstalled: false,
      // Live editors that follow the --font-family-mono token, plus the latch
      // for the single typography MutationObserver that drives them.
      fontConsumers: null,
      typographyObserverInstalled: false,
      // The IDE's custom font family ({ resolve, apply }), re-applied after a typography pass.
      ideFontFamilyResolver: null,
      // Explicit editor font size in px; 0 = follow Text size.
      codeFontPx: 0,
    };
    if (typeof window === 'undefined') {
      return fallback;
    }
    if (!window[MONACO_STATE_KEY] || typeof window[MONACO_STATE_KEY] !== 'object') {
      window[MONACO_STATE_KEY] = { ...fallback };
    }
    return window[MONACO_STATE_KEY];
  }

  function logMonacoEvent(log, level, event, details) {
    if (typeof log === 'function') {
      try {
        log(level, event, details);
        return;
      } catch (_error) {
        /* fall through */
      }
    }
    const logger = level === 'ERROR' ? console.error : console.warn;
    if (typeof logger === 'function') {
      logger('[renderer.monaco]', event, details);
    }
  }

  function resolveScriptLoader() {
    if (typeof globalThis !== 'undefined' && globalThis.scriptLoaderUtils) {
      return globalThis.scriptLoaderUtils;
    }
    if (typeof require === 'function') {
      try {
        return require('../shared/script-loader-utils');
      } catch (_error) {
        /* unavailable */
      }
    }
    return null;
  }

  function getVsBaseUrl() {
    try {
      return new URL('node_modules/monaco-editor/min/vs/', window.location.href).toString();
    } catch (_error) {
      return 'node_modules/monaco-editor/min/vs/';
    }
  }

  function getLoaderScriptUrl() {
    try {
      return new URL('node_modules/monaco-editor/min/vs/loader.js', window.location.href).toString();
    } catch (_error) {
      return 'node_modules/monaco-editor/min/vs/loader.js';
    }
  }

  function isMonacoLoaderReady() {
    return typeof window !== 'undefined'
      && typeof window.require === 'function'
      && typeof window.require.config === 'function';
  }

  // Renderer modules reach a lazy sibling with `global || (typeof require === 'function' ? require('./x') : null)`,
  // where require is meant for Node (tests). Monaco's loader makes require exist in the page and throws for a path it
  // never defined (CMP-RENDER-0001). Jenny defines no relative AMD module, so a relative path answers null here, as if
  // the page had no require; every other call is Monaco's own.
  function answerRelativeRequires() {
    const amdRequire = window.require;
    if (amdRequire.jennyRelativeSafe) return;
    const pageRequire = function pageRequire(...args) {
      if (args.length === 1 && typeof args[0] === 'string' && /^\.\.?\//.test(args[0])) return null;
      return amdRequire.apply(this, args);
    };
    window.require = Object.assign(pageRequire, amdRequire, { jennyRelativeSafe: true });
  }

  // Lazy-load the Monaco AMD loader (node_modules/.../vs/loader.js) on first
  // editor use. The loader defines window.require/define.amd and ~50 KB of
  // machinery; deferring it keeps those globals (and the cost) out of cold
  // startup. Resolves true once window.require is usable. When the loader is
  // already present (injected earlier, or a test stub), this is a no-op.
  async function ensureMonacoLoader(log) {
    if (isMonacoLoaderReady()) {
      answerRelativeRequires();
      return true;
    }
    const loader = resolveScriptLoader();
    if (!loader || typeof loader.ensureScript !== 'function') {
      return false;
    }
    const ready = await loader.ensureScript({
      src: getLoaderScriptUrl(),
      isReady: isMonacoLoaderReady,
      log,
    });
    if (ready && isMonacoLoaderReady()) answerRelativeRequires();
    return ready;
  }

  // The resolved AMD base rides into the worker as ?vs=..., the worker label
  // as &label=... - the bootstrap runs with self.location inside
  // renderer/frames/, where relative node_modules resolution lands on a path
  // that does not exist (workers failed importScripts and Monaco fell back
  // to main-thread workers). The label lets the bootstrap pre-import the
  // language worker bundle: Electron file:// pages have a real 'file://'
  // origin, so Monaco's in-worker AMD loader classifies module URLs as
  // same-origin and loads them via fetch() - which cannot read file: URLs.
  // Pre-registered AMD defines never hit that fetch path.
  function getWorkerBootstrapUrl(vsBaseUrl, label) {
    const query = `?vs=${encodeURIComponent(String(vsBaseUrl || ''))}`
      + `&label=${encodeURIComponent(String(label || ''))}`;
    try {
      return new URL(`renderer/frames/monaco-worker-bootstrap.js${query}`, window.location.href).toString();
    } catch (_error) {
      return `renderer/frames/monaco-worker-bootstrap.js${query}`;
    }
  }

  function ensureMonacoEnvironment() {
    if (typeof window === 'undefined') {
      return '';
    }
    const vsBaseUrl = getVsBaseUrl();
    const existing = window.MonacoEnvironment && typeof window.MonacoEnvironment === 'object'
      ? window.MonacoEnvironment
      : {};
    if (existing.__jennyConfigured !== true) {
      existing.globalAPI = true;
      existing.getWorkerUrl = function getWorkerUrl(_moduleId, label) {
        return getWorkerBootstrapUrl(vsBaseUrl, label);
      };
      existing.baseUrl = vsBaseUrl;
      existing.__jennyConfigured = true;
      window.MonacoEnvironment = existing;
    }
    return vsBaseUrl;
  }

  function isMonacoModuleError(error) {
    const modules = Array.isArray(error?.requireModules) ? error.requireModules : [];
    if (modules.some((moduleId) => String(moduleId || '').startsWith('vs/'))) {
      return true;
    }
    const message = String(error?.message || '').toLowerCase();
    if (message.includes('monaco') || message.includes('editor.main')) {
      return true;
    }
    const filename = String(error?.filename || error?.fileName || error?.target?.src || '').toLowerCase();
    return filename.includes('monaco-editor') || filename.includes('editor.main.js');
  }

  function configureMonaco(log) {
    if (
      typeof window === 'undefined'
      || typeof window.require !== 'function'
      || typeof window.require.config !== 'function'
    ) {
      return null;
    }
    const sharedState = getSharedMonacoState();
    const amdRequire = window.require;
    const vsBaseUrl = ensureMonacoEnvironment();
    if (!sharedState.loaderConfigured) {
      amdRequire.config({
        paths: {
          vs: String(vsBaseUrl || '').replace(/\/$/, ''),
        },
      });
      sharedState.loaderConfigured = true;
    }
    if (!sharedState.requireErrorHookInstalled) {
      const previousOnError = typeof amdRequire.onError === 'function'
        ? amdRequire.onError.bind(amdRequire)
        : null;
      amdRequire.onError = function onError(error) {
        if (isMonacoModuleError(error)) {
          const currentState = getSharedMonacoState();
          currentState.ready = false;
          currentState.failed = true;
          currentState.readyPromise = null;
          currentState.failureReason = 'amd_load_failed';
          if (!currentState.loggedFailure) {
            currentState.loggedFailure = true;
            logMonacoEvent(log, 'WARN', 'renderer.monaco_loader_failed', {
              message: String(error?.message || 'Monaco AMD load failed.'),
              status: 'failed',
            });
          }
          return undefined;
        }
        if (previousOnError) {
          return previousOnError(error);
        }
        return undefined;
      };
      sharedState.requireErrorHookInstalled = true;
    }
    return amdRequire;
  }

  function noteSharedMonacoFailure(log, reason, error) {
    const sharedState = getSharedMonacoState();
    sharedState.ready = false;
    sharedState.failed = true;
    sharedState.readyPromise = null;
    sharedState.failureReason = String(reason || '').trim() || 'unknown';
    if (sharedState.loggedFailure) {
      return false;
    }
    sharedState.loggedFailure = true;
    logMonacoEvent(log, 'WARN', 'renderer.monaco_fallback', {
      message: String(error?.message || error || 'Monaco editor unavailable; using textarea fallback.'),
      reason: sharedState.failureReason,
      status: 'fallback',
    });
    return false;
  }

  // Shared lazy-load of the full Monaco editor API (loader + editor.main).
  // Both the artifact editor and the Workspace IDE editor host funnel through
  // this single shared-state promise, so concurrent callers never double-load.
  // Resolves window.monaco, or null when Monaco is unavailable (jsdom tests,
  // loader failure) - callers fall back to their textarea path.
  async function ensureMonacoEditorApi(log) {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return null;
    }
    const sharedState = getSharedMonacoState();
    if (sharedState.failed) {
      return null;
    }
    if (window.monaco?.editor) {
      sharedState.ready = true;
      return window.monaco;
    }
    if (!sharedState.readyPromise) {
      sharedState.readyPromise = (async () => {
        const loaderReady = await ensureMonacoLoader(log).catch(() => false);
        if (!loaderReady) {
          sharedState.readyPromise = null;
          return noteSharedMonacoFailure(log, 'loader_unavailable');
        }
        const amdRequire = configureMonaco(log);
        if (!amdRequire) {
          sharedState.readyPromise = null;
          return noteSharedMonacoFailure(log, 'loader_unavailable');
        }
        return new Promise((resolve) => {
          try {
            amdRequire(
              ['vs/editor/editor.main'],
              function onReady() {
                if (!window.monaco || !window.monaco.editor) {
                  sharedState.readyPromise = null;
                  resolve(noteSharedMonacoFailure(log, 'editor_api_missing'));
                  return;
                }
                sharedState.ready = true;
                sharedState.failed = false;
                window.monaco.editor.setTheme(MONACO_THEME);
                resolve(true);
              },
              function onError(error) {
                sharedState.readyPromise = null;
                resolve(noteSharedMonacoFailure(log, 'amd_callback_failed', error));
              }
            );
          } catch (error) {
            sharedState.readyPromise = null;
            resolve(noteSharedMonacoFailure(log, 'loader_threw', error));
          }
        });
      })();
    }
    const ready = await sharedState.readyPromise;
    return ready && window.monaco?.editor ? window.monaco : null;
  }

  return { getSharedMonacoState, ensureMonacoEditorApi };
});
