/* renderer/features/renderer-ide-replace-regex-evaluators.js - the deadline-bounded regex worker
 * evaluators of the Workspace IDE find-and-replace: lazy client-module load, one find and one
 * replace evaluator per controller, and the user-facing regex failure text. Split from
 * renderer-ide-replace-controller.js. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeReplaceRegexEvaluators = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};

  function resolveModule(globalName, requirePath) {
    if (globalRef[globalName]) return globalRef[globalName];
    if (typeof require === 'function') {
      try {
        return require(requirePath);
      } catch (_error) {
        /* unavailable */
      }
    }
    return {};
  }

  let regexClientModulePromise = null;

  async function loadRegexClientModule() {
    const resolved = resolveModule(
      'rendererIdeRegexWorkerClient',
      './renderer-ide-regex-worker-client'
    );
    if (typeof resolved.createRegexWorkerEvaluator === 'function') return resolved;
    if (!regexClientModulePromise) {
      regexClientModulePromise = import('./renderer-ide-regex-worker-client.js').then(() => (
        globalRef.rendererIdeRegexWorkerClient || {}
      ));
    }
    return regexClientModulePromise;
  }

  function regexError(message, code) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  const cancelledError = () => regexError(jt('ide.regexWorker.cancelled', 'Regex evaluation was cancelled.'), 'REGEX_CANCELLED');

  function regexErrorText(reason) {
    return reason === 'regex_timeout'
      ? jt('ide.replace.regexTimedOut', 'Regular expression timed out.')
      : jt('ide.replace.regexEvaluationUnavailable', 'Regex evaluation is unavailable.');
  }

  function createIdeReplaceRegexEvaluators(deps) {
    const loadRegexClient = typeof deps?.loadRegexClientModule === 'function'
      ? deps.loadRegexClientModule
      : loadRegexClientModule;
    const isDisposed = typeof deps?.isDisposed === 'function' ? deps.isDisposed : () => false;
    let regexFindEvaluator = deps?.regexFindEvaluator || null;
    let regexReplaceEvaluator = deps?.regexReplaceEvaluator || null;

    async function getRegexEvaluator(kind) {
      if (isDisposed()) throw cancelledError();
      const current = kind === 'find' ? regexFindEvaluator : regexReplaceEvaluator;
      if (current && typeof current.evaluate === 'function') return current;
      const clientModule = await loadRegexClient();
      if (isDisposed()) throw cancelledError();
      const loadedWhileWaiting = kind === 'find' ? regexFindEvaluator : regexReplaceEvaluator;
      if (loadedWhileWaiting && typeof loadedWhileWaiting.evaluate === 'function') {
        return loadedWhileWaiting;
      }
      if (typeof clientModule.createRegexWorkerEvaluator !== 'function') {
        throw regexError('Regex worker is unavailable.', 'REGEX_UNAVAILABLE');
      }
      const created = clientModule.createRegexWorkerEvaluator();
      if (kind === 'find') regexFindEvaluator = created;
      else regexReplaceEvaluator = created;
      return created;
    }

    return {
      getRegexEvaluator,
      cancelFind: () => regexFindEvaluator?.cancel?.(),
      cancelApply: () => regexReplaceEvaluator?.cancel?.(),
      dispose() {
        regexFindEvaluator?.dispose?.();
        regexReplaceEvaluator?.dispose?.();
      },
    };
  }

  return { createIdeReplaceRegexEvaluators, regexErrorText };
});
