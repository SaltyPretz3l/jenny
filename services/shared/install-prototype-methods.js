'use strict';

// Shared prototype installation and `this`-forwarding delegate helpers used by
// BackendService, ShellConfigService, and service method bags.

function installPrototypeMethods(target, ...methodBags) {
  for (const methods of methodBags) {
    if (!methods || typeof methods !== 'object') continue;
    for (const [name, method] of Object.entries(methods)) {
      Object.defineProperty(target, name, {
        value: method,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
  }
  return target;
}

// Builds thin prototype methods that forward `(this, ...args)` to plain helper
// functions, preserving class-surface stubbing on prototypes and instances.
function bindServiceDelegates(entries, { async: isAsync = false } = {}) {
  const methods = {};
  for (const [name, fn] of Object.entries(entries)) {
    methods[name] = isAsync
      ? async function boundAsyncDelegate(...args) { return fn(this, ...args); }
      : function boundDelegate(...args) { return fn(this, ...args); };
  }
  return methods;
}

module.exports = {
  bindServiceDelegates,
  installPrototypeMethods,
};
