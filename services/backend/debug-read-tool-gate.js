'use strict';

/* services/backend/debug-read-tool-gate.js - which turns are offered `debug_read` (row 282).
 *
 * The tool reads the Workspace debugger, so a turn is offered it only while a debug session is alive for exactly
 * this chat's project root. A worktree chat has a root of its own, a helper reports to a chat and has no debugger,
 * and a turn sent from a paired phone never gets it, Full control included. Program memory can hold what file reads
 * leave out, so it goes only to a model on this PC: that is known once the turn's model is resolved, hence the
 * second pass (withDebugEngineGate), and earlier results are left out of what another model is sent
 * (withoutDebugResults). Anything that cannot be read hides the tool (fail closed); its body checks again. */

const { engineIsLocal } = require('./run-view-tool-gate');
const { isHelperSession } = require('./session-type');

const DEBUG_READ = 'debug_read';
const LEFT_OUT = 'Debugger values read earlier in this chat are left out: they go only to a model on this PC.';

function offered(service, { sessionId, session, remoteDevice = false }) {
  try {
    if (remoteDevice || service.hostMode === 'server' || isHelperSession(session)) return false;
    const root = service.projectAuthority.captureSession(sessionId || session?.id)?.root_path;
    return typeof root === 'string' && root !== '' && service.workspaceToolchain.debugReader.offered(root) === true;
  } catch (_error) {
    return false;
  }
}

function denied(toolPreferences) {
  const base = toolPreferences && typeof toolPreferences === 'object' && !Array.isArray(toolPreferences) ? toolPreferences : {};
  const disabled = Array.isArray(base.disabled_tools) ? base.disabled_tools : [];
  if (disabled.includes(DEBUG_READ)) return toolPreferences;
  return { ...base, disabled_tools: [...disabled, DEBUG_READ].sort() };
}

/** The first pass, before the model is resolved. */
function withDebugReadGate(service, target, toolPreferences) {
  return offered(service, target || {}) ? toolPreferences : denied(toolPreferences);
}

/** The second pass, once it is. A turn that offers only a fixed list without the tool stays as it was. */
function withDebugEngineGate(service, toolPreferences) {
  const enabled = Array.isArray(toolPreferences?.enabled_tools) ? toolPreferences.enabled_tools : [];
  if ((enabled.length && !enabled.includes(DEBUG_READ)) || engineIsLocal(service)) return toolPreferences;
  return denied(toolPreferences);
}

/** The history a turn sends, without debugger values when `service`'s model is not on this PC. */
function withoutDebugResults(service, messages) {
  const holds = (message) => message?.role === 'tool' && message.name === DEBUG_READ;
  if (!messages.some(holds) || engineIsLocal(service)) return messages;
  return messages.map((message) => (holds(message) ? { ...message, content: LEFT_OUT } : message));
}

module.exports = { withDebugEngineGate, withDebugReadGate, withoutDebugResults };
