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
  'subagentControl.stopHelper': 'stopHelperSession',
  'subagentControl.sendMessage': 'sendMessage',
  'subagentControl.listMessages': 'listMessages',
  // Row 257 1E: the chat's background helpers, bulk Stop, promotion and completion notices.
  'subagentControl.listBackground': 'listBackground',
  'subagentControl.stopBackground': 'stopBackground',
  'subagentControl.promote': 'promote',
  'subagentControl.markNotified': 'markNotified',
  'subagentControl.dismissNotice': 'dismissNotice',
  // Row 257 2A: a chat's helpers read and messaged by helper session, with no live stream binding.
  'subagentControl.listHelpers': 'listHelpers',
  'subagentControl.getHelperDetail': 'getHelperDetail',
  'subagentControl.messageHelper': 'messageHelper',
  // Row 257 2G: the owner launches a read-only background helper of a chat.
  'subagentControl.launchHelper': 'launchHelper',
  // Row 257 2F: the owner turns a settled helper into an ordinary chat (owner-only; never a model, mail or Remote Control).
  'subagentControl.openAsChat': 'openAsChat',
  // Row 257 Wave 3: the owner follows up with a finished helper (exact, after confirming changed settings, or fresh).
  'subagentControl.previewResume': 'previewResume',
  'subagentControl.resumeHelper': 'resumeHelper',
  // Row 257 Wave 4: the owner reviews a writing helper's edits and decides what becomes of them.
  'subagentControl.reviewHelperEdits': 'reviewHelperEdits',
  'subagentControl.mergeHelperEdits': 'mergeHelperEdits',
  'subagentControl.keepHelperEdits': 'keepHelperEdits',
  'subagentControl.discardHelperEdits': 'discardHelperEdits',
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
