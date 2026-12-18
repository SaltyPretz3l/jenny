'use strict';

// Trusted-sender IPC registration for subagentControl.* (row 257 Wave 0: A+B).
// Desktop only: hosted routers never register these channels. Every handler forwards raw
// payloads to the owning service which performs closed-schema validation; thrown errors
// collapse to a uniform failure envelope without leaking exception strings.

const { registerIpcInvokeHandlers } = require('../ipc-contract');

const fail = (reason = 'unavailable') => ({ ok: false, reason });

const CONTROL_METHODS = Object.freeze({
  'subagentControl.listLive': 'listLive',
  'subagentControl.stop': 'stopHelper',
  'subagentControl.sendMessage': 'sendMessage',
  'subagentControl.listMessages': 'listMessages',
});

function wrap(getService, methodName) {
  return async (_event, raw) => {
    const target = getService();
    if (!target || typeof target[methodName] !== 'function') return fail('unavailable');
    try {
      return await target[methodName](raw);
    } catch {
      return fail('unavailable');
    }
  };
}

function registerSubagentControlIpc(ipcMain, { backendService, authorization }) {
  const handlers = {};
  for (const [path, method] of Object.entries(CONTROL_METHODS)) {
    handlers[path] = wrap(() => backendService?.subagentControl, method);
  }
  return registerIpcInvokeHandlers(ipcMain, handlers, authorization);
}

module.exports = {
  CONTROL_METHODS,
  registerSubagentControlIpc,
};
