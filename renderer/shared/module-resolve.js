/* renderer/shared/module-resolve.js - canonical UMD module resolver for renderer scripts. */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
    return;
  }
  root.rendererModuleResolve = api;
  root.resolveRendererModule = api.resolveModule;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  /**
   * Resolve a UMD module from the browser global scope, falling back to a
   * CommonJS require in Node tests when provided with a loader or requirePath.
   *
   * @param {string} globalName - Property name on globalThis (e.g. 'inventoryActionButton').
   * @param {string|Function} [requireOrLoader] - Relative path (with optional callerRequire)
   *   or a zero-arg loader `() => require('./foo')`.
   * @param {*} [fallback={}] - Returned when neither global nor require resolves.
   * @param {Function} [callerRequire] - Caller's local `require` when passing a string path.
   */
  function resolveModule(globalName, requireOrLoader, fallback, callerRequire) {
    const scope = root || (typeof globalThis !== 'undefined' ? globalThis : {});
    if (globalName && scope && scope[globalName] !== undefined) {
      return scope[globalName];
    }
    if (typeof requireOrLoader === 'function') {
      try {
        const loaded = requireOrLoader();
        if (loaded !== undefined) return loaded;
      } catch (_error) {
        /* unavailable */
      }
    } else if (typeof requireOrLoader === 'string' && typeof callerRequire === 'function') {
      try {
        const loaded = callerRequire(requireOrLoader);
        if (loaded !== undefined) return loaded;
      } catch (_error) {
        /* unavailable */
      }
    }
    return arguments.length >= 3 ? fallback : {};
  }

  return Object.freeze({
    resolveModule,
  });
});
