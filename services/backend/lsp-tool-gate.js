'use strict';

/* services/backend/lsp-tool-gate.js - which turns are offered the `lsp` tool (row 224 C8c).
 *
 * The tool asks the editor's own language servers, and a server runs project code, so it is offered
 * only in a chat whose project root has the owner's "let language tools run" grant, with the editor's
 * language servers switched on. Every other turn gets `lsp` on its per-request `disabled_tools`, so the
 * model never sees a tool that would only answer `needs_trust`. A worktree chat has a root of its own
 * and no grant, so it is not offered the tool. The tool body checks the grant again at call time.
 *
 * With `tools_lsp_enabled` off the tool is not registered at all, and a hosted server or the Docker
 * command sandbox refuses it at the bridge; the request is left as it was in those cases. Anything that
 * cannot be read hides the tool (fail closed).
 */

const { sandboxEnabled } = require('../execution/command-bridge');

const LSP = 'lsp';

function rootOf(service, { sessionId, session } = {}) {
  try {
    const root = service.projectAuthority?.captureSession?.(sessionId || session?.id)?.root_path;
    return typeof root === 'string' ? root : '';
  } catch (_error) {
    return '';
  }
}

// Whether this chat's project may use the language servers now.
function lspToolOffered(service, target) {
  try {
    const offered = service?.workspaceToolchain?.lspToolOffered;
    if (typeof offered !== 'function' || sandboxEnabled(service)) return false; // the bridge refuses it in sandbox mode
    const root = rootOf(service, target);
    return root !== '' && offered(root) === true;
  } catch (_error) {
    return false;
  }
}

// The turn's tool preferences with `lsp` denied where this turn is not offered it.
function withLspToolGate(service, target, toolPreferences) {
  if (lspToolOffered(service, target)) return toolPreferences;
  const base = toolPreferences && typeof toolPreferences === 'object' && !Array.isArray(toolPreferences)
    ? toolPreferences : {};
  const disabled = Array.isArray(base.disabled_tools) ? base.disabled_tools : [];
  if (disabled.includes(LSP)) return toolPreferences;
  return { ...base, disabled_tools: [...new Set([...disabled, LSP])].sort() };
}

module.exports = { lspToolOffered, withLspToolGate };
