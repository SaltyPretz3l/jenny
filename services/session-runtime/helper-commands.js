'use strict';

// Row 286 slice B: commands for a helper that edits its own worktree, so it can test its own work. Whether it may is
// decided when its worktree is made (`write.commands` on its record) and asked again on every call, so a switch turned
// off reaches a helper that is running. It gets foreground `run_command` and no other way to start a program: one that
// outlived the helper would race the removal of its worktree. Git commands that change something are refused in the
// sidecar, before any card (helper_command_guard.py).

const fs = require('node:fs');
const path = require('node:path');
const { MANIFEST_TOOLS } = require('../tools/tool-manifest-index');
const { sandboxEnabled } = require('../execution/command-bridge');
const { isSessionOfflineLockdownActive } = require('../backend/session-lockdown-gate');
const { resolveSessionToolDenyList } = require('../backend/backend-service-utils');
const { isHelperSession } = require('../backend/session-type');
const { leadsToOtherPc } = require('../tools/tool-path-policy');
const { ownersSpecialist } = require('./helper-web');
const { childAccess } = require('./runtime-work-authority');

const RUN_COMMAND = 'run_command';
const PROGRAM_TOOLS = new Set(MANIFEST_TOOLS.filter((tool) => ['shell', 'python'].includes(tool.tool_family)).map((tool) => tool.name));
const GO_ON = 'Go on without it and say in your answer what you could not check.';
const REFUSED = Object.freeze({
  other: `A helper can start programs only with run_command, in the foreground, in a worktree of its own. ${GO_ON}`,
  off: `This helper may not run commands now. ${GO_ON}`,
  // command-bridge.js raises its card inside the running tool, with no `runtime_decision`, so the card cannot park.
  sandbox: `Commands run in the Docker sandbox here, and a helper cannot wait for the user's answer there. ${GO_ON}`,
  container: `Commands for this project run in its open dev container, which does not hold this helper's worktree. ${GO_ON}`,
  background: 'A helper cannot run a command in the background. Run it in the foreground with a timeout_seconds that fits (at most 600).',
  cwd: 'cwd must be a folder inside your worktree.',
});

/** The app's own switches for commands of helpers. A worktree made while they are off never gets commands. */
function helperCommandsOn(service) {
  if (service.hostMode === 'server' || service.featureFlags?.subagent_commands !== true) return false;
  try {
    const settings = service.configService?.getChatUiState?.() || {};
    return settings.helpersCommands !== false && settings.helpersWrite !== false;
  } catch (_error) { return false; }
}

const worktreeWriteOf = (summary) => (isHelperSession(summary) && summary.helper_meta?.write?.kind === 'worktree' ? summary.helper_meta.write : null);
// The folder the chat this helper works for runs its own commands in, or ''.
function parentRootOf(service, summary) {
  return String(service.projectAuthority.captureSession(summary.helper_meta.parent_session_id)?.root_path || '');
}

function unavailable(service, request) {
  if (childAccess(request) !== 'worktree') return 'other';
  if (ownersSpecialist(request) || !helperCommandsOn(service)) return 'off';
  try {
    const own = service.sessionStore.getSessionSummary(request.sessionId);
    if (worktreeWriteOf(own)?.commands !== true) return 'off';
    const chat = service.sessionStore.getSessionSummary(own.helper_meta.parent_session_id);
    if (!chat || isSessionOfflineLockdownActive(service.featureFlags, chat)) return 'off';
    const status = service.currentStatus?.tools_status;
    const prefs = request.toolPreferences || {};
    if (status?.[RUN_COMMAND]?.available === false || prefs.disabled_tool_families?.includes('shell')
      || [...resolveSessionToolDenyList(chat, status), ...(prefs.disabled_tools || [])].includes(RUN_COMMAND)
      || (prefs.enabled_tools?.length && !prefs.enabled_tools.includes(RUN_COMMAND))) return 'off';
    if (sandboxEnabled(service)) return 'sandbox';
    return service.workspaceToolchain?.commandOverlay?.(parentRootOf(service, own))?.container ? 'container' : '';
  } catch (_error) { return 'off'; }
}

/** Whether this helper may run commands now. Unreadable state reads as no. */
const helperMayRunCommands = (service, request) => Boolean(request?.runtimeHelper) && unavailable(service, request) === '';

/** What a built-in specialist's tool list gets on top while it writes in a worktree; `helperCommandGate` decides. */
const helperCommandNames = (request) => (request?.runtimeHelper && childAccess(request) === 'worktree' && !ownersSpecialist(request) ? [RUN_COMMAND] : []);

function cwdInside(root, cwd) {
  if (cwd === undefined || cwd === null || cwd === '') return true;
  if (typeof cwd !== 'string' || leadsToOtherPc(path.resolve(root, cwd), root)) return false; // never looked up (JB-616)
  try {
    const relative = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(path.resolve(root, cwd)));
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  } catch (_error) { return false; }
}

/** The check on every call of a helper that starts a program; null for any other request. */
function helperCommandGate(service, request) {
  if (!request?.runtimeHelper) return null;
  return (toolName, args) => {
    if (!PROGRAM_TOOLS.has(toolName)) return '';
    if (toolName !== RUN_COMMAND) return REFUSED.other;
    const reason = unavailable(service, request);
    if (reason) return REFUSED[reason];
    if (args?.run_in_background) return REFUSED.background;
    return cwdInside(service.sessionStore.getSessionWorktreePath(request.sessionId), args?.cwd) ? '' : REFUSED.cwd;
  };
}

// One spelling for a folder: `G:\a`, `G:/a` and Git Bash's `/g/a`.
const comparable = (text) => {
  const forward = text.replace(/\\/gu, '/').replace(/([a-z]):\//giu, '/$1/');
  return process.platform === 'linux' ? forward : forward.toLowerCase();
};

/**
 * The project environment of one command (row 224). A helper's worktree has none of its own: it gets its chat's, less
 * every value that names the project folder, so tools use the copy. A chat whose commands go into a dev container
 * answers with a container that does not fit, which starts nothing.
 */
function commandOverlayFor(service, rootPath, sessionId) {
  const resolve = (root) => service.workspaceToolchain?.commandOverlay?.(root) || null;
  let summary = null;
  try { summary = service.sessionStore.getSessionSummary?.(sessionId); } catch (_error) { /* an ordinary chat's answer */ }
  if (!worktreeWriteOf(summary)) return resolve(rootPath);
  const parent = parentRootOf(service, summary);
  const overlay = parent ? resolve(parent) : null;
  if (!overlay) return null;
  if (overlay.container) return { container: {} };
  const project = comparable(parent).replace(/\/+$/u, '');
  return { ...overlay, env: Object.fromEntries(Object.entries(overlay.env || {}).filter(([, value]) => !comparable(String(value)).includes(project))) };
}

module.exports = { commandOverlayFor, helperCommandGate, helperCommandNames, helperCommandsOn, helperMayRunCommands };
