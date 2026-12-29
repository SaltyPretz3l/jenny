'use strict';

// The paired-device authority ceiling for Desktop Remote Control (row 229).
// Pure decisions only: nothing here touches a service, a socket or a store.
//
// R15: a phone sends and steers with the chat's stored run mode, `auto` and an
// armed Full Auto included; only the change to `auto` / arming is refused.
// R16: `lan_http` has the same authority as HTTPS. The transport only decides
// what the browser itself can do (service worker, Web Push, live microphone).
const { remoteError } = require('./remote-errors');
const { isKnownOperation } = require('./remote-contracts');
const { PHONE_OFF_FAMILIES } = require('./remote-contract-parts');
const { REMOTE_LIMITS } = require('./remote-limits');

const AUTH_KINDS = Object.freeze(['cookie', 'relay_e2ee', 'bridge_key']);
const TRANSPORTS = Object.freeze(['loopback_https', 'lan_http', 'relay', 'iroh']);
const SECURE_TRANSPORTS = new Set(['loopback_https', 'relay', 'iroh']);
const DEVICE_ID_RE = /^rdev_[A-Za-z0-9]{16,32}$/;

// Tools whose approval card stays on the desktop unless the phone has Full control
// and its check: Computer Use and Browser Use, the terminal panel, and the tools
// that change settings, schedules, projects, other chats or a chat's own
// configuration. Any phone may still deny them.
const DESKTOP_ONLY_TOOLS = Object.freeze([
  'computer', 'browser', 'settings_change', 'schedule_change', 'project_create', 'chat_configure',
  'chat_organize', 'session_export', 'terminal_run', 'session_stop', 'session_message', 'app_view',
  'run_view_restart',
]);
// The tools of the two families that drive this PC.
const PC_TOOL_NAMES = Object.freeze(['computer', 'browser']);
const DESKTOP_ONLY_TOOL_SET = new Set(DESKTOP_ONLY_TOOLS);

// Operation families that exist on the desktop and are never offered to a
// paired device. They answer desktop_only; any other unknown name is invalid.
// (Every `team.` name outside the closed table is refused by prefix, below.)
const DESKTOP_ONLY_OPERATION_RE = new RegExp(`^(?:${[
  'settings', 'credentials', 'secrets', 'full_auto', 'computer', 'rules', 'schedule',
  'device\\.revoke', 'device\\.forget', 'pairing',
].join('|')})(?:\\.|$)`);

const TEAM_PREFIX = 'team.';
const RESOLVE_OPERATIONS = new Set(['approval.resolve', 'parked.resolve', 'team.project.approval.resolve']);
const FORBIDDEN_DECISIONS = new Set(['always_allow', 'approved_auto', 'allow_rule']);
const FORBIDDEN_RUN_MODES = new Set(['auto', 'full_auto']);

// What each allowed run-mode word means in Desktop's stored fields. Desktop
// stores `run_mode` (`ask`, `auto`, `plan`, `propose`) and derives `plan_mode`
// from it (services/backend/session-preferences-patch.js);
// Plan Plus is the `propose` run mode.
const RUN_MODE_INTENTS = Object.freeze({
  ask: Object.freeze({ run_mode: 'ask', plan_mode: false }),
  plan: Object.freeze({ run_mode: 'plan', plan_mode: true }),
  plan_plus: Object.freeze({ run_mode: 'propose', plan_mode: false }),
});

const AUTO_INTENT = Object.freeze({ run_mode: 'auto', plan_mode: false });

function createDeviceActor({ deviceId, label, authKind = 'cookie', transport, sessionEpoch }) {
  if (!DEVICE_ID_RE.test(String(deviceId || ''))) throw remoteError('unauthorized');
  if (!AUTH_KINDS.includes(authKind) || !TRANSPORTS.includes(transport)) throw remoteError('unauthorized');
  if (typeof sessionEpoch !== 'string' || !sessionEpoch) throw remoteError('unauthorized');
  return Object.freeze({
    device_id: deviceId,
    label: String(label || '').slice(0, REMOTE_LIMITS.DEVICE_LABEL_MAX),
    auth_kind: authKind,
    transport,
    secure_context: SECURE_TRANSPORTS.has(transport),
    session_epoch: sessionEpoch,
  });
}

// 'allowed' (in the closed table), 'desktop_only' (a known desktop family) or
// 'unknown'. The answer never depends on the actor's transport (R16). Every
// `team.` name outside the closed table is team administration (host, invites,
// members, boards, rules, settings, models, sharing, export, restore, attachments):
// a phone gets conversation surfaces only, so nothing else under `team.` is offered.
function classifyOperation(operation) {
  if (isKnownOperation(operation)) return 'allowed';
  if (typeof operation === 'string' && (operation.startsWith(TEAM_PREFIX) || DESKTOP_ONLY_OPERATION_RE.test(operation))) {
    return 'desktop_only';
  }
  return 'unknown';
}

function assertOperationAllowed(actor, operation) {
  if (!actor || typeof actor.device_id !== 'string') throw remoteError('unauthorized');
  const verdict = classifyOperation(operation);
  if (verdict === 'desktop_only') throw remoteError('desktop_only', operation.startsWith(TEAM_PREFIX) ? 'team_admin' : 'operation');
  if (verdict !== 'allowed') throw remoteError('invalid_request', 'unknown_operation');
  if (operation.startsWith('push.') && operation !== 'push.unsubscribe' && actor.secure_context !== true) {
    // A browser offers Web Push only in a secure context; say so, do not pretend.
    throw remoteError('invalid_request', 'needs_https');
  }
}

// Called after the params passed their schema. `full` when the router has just checked that this phone may give the
// stronger answer these params hold (remote-authority.js `contentRules`).
function assertParamsAllowed(operation, params, { full = false } = {}) {
  if (RESOLVE_OPERATIONS.has(operation)) {
    if (FORBIDDEN_DECISIONS.has(params.decision) && !(full && params.decision === 'always_allow')) throw remoteError('desktop_only', 'always_allow');
    if (params.decision === 'deny_guided' && !String(params.guidance || '').trim()) {
      throw remoteError('invalid_request', 'guidance_required');
    }
    if (params.decision !== 'deny_guided' && params.guidance !== undefined) {
      throw remoteError('invalid_request', 'guidance_unexpected');
    }
  }
  if (operation === 'sessions.preferences' && params.run_mode !== undefined) {
    if (FORBIDDEN_RUN_MODES.has(params.run_mode) && !(full && params.run_mode === 'auto')) throw remoteError('desktop_only', 'run_mode');
  }
  if (operation === 'plan.decide') {
    // Approving a plan into Auto makes the desktop run the chat in `auto`: a run-mode escalation.
    if (params.decision === 'approve_auto' && !full) throw remoteError('desktop_only', 'run_mode');
    if (params.decision === 'revise' && !String(params.feedback || '').trim()) {
      throw remoteError('invalid_request', 'feedback_required');
    }
    if (params.decision !== 'revise' && params.feedback !== undefined) {
      throw remoteError('invalid_request', 'feedback_unexpected');
    }
  }
}

function isDesktopOnlyTool(toolName) {
  return DESKTOP_ONLY_TOOL_SET.has(String(toolName || ''));
}

// Tools a phone may allow only over their whole exact text (or, for a file change, its whole diff):
// the decision adapter and the Team projection both read this one list.
const COMMAND_TOOLS = Object.freeze(['run_command', 'run_temp_script', 'python_execute', 'monitor', 'terminal_run']);
const FILE_TOOLS = Object.freeze(['write_file', 'edit_file']);

// Families only a phone with Full control drives: Computer Use and the browser. A turn any other phone starts never
// offers them, and in a chat that has either switched on it may not steer, resume, give guidance or allow, since
// the turn it would move on may drive the mouse or a browser (R5.2 security review). It may still read,
// stop, pause, deny, answer a question and decide a plan.

// Whether a saved turn may still use one of them. What the chat's switches said when it was queued went with it as a list
// of tools that are off; one with no list has every tool.
function mayDrivePc(request) {
  const off = request?.toolPreferences?.disabled_tools;
  return !Array.isArray(off) || PC_TOOL_NAMES.some((name) => !off.includes(name));
}

function workMayDrivePc(backendService, workId, { failClosed = false } = {}) {
  if (!workId || typeof backendService?.sessionRuntime?.store?.get !== 'function') return failClosed;
  let input;
  try { input = backendService.sessionRuntime.store.get(workId)?.input ?? null; } catch { return true; }
  if (!input) return failClosed;
  return input.kind !== 'command_proposal' && mayDrivePc(input.request);
}

// Whether a running turn in `sessionId` was started with browser or Computer Use enabled,
// even if the chat's switches were turned off mid-turn (JB-731).
function activeTurnMayDrivePc(backendService, sessionId) {
  if (!sessionId || !backendService) return false;
  try {
    if (backendService.sessionExecutionAuthority?.hasLiveTurnWithTools?.(sessionId, PC_TOOL_NAMES) === true) return true;
  } catch {
    return true;
  }
  const runtime = backendService.runtimeApplicationService;
  if (typeof runtime?.getSnapshot !== 'function' || typeof backendService.sessionRuntime?.store?.get !== 'function') return false;
  try {
    const snap = runtime.getSnapshot({ session_id: sessionId, limit: 20 });
    if (!snap || snap.ok !== true || !Array.isArray(snap.work)) return false;
    return snap.work.some((row) => row && row.session_id === sessionId && row.status === 'running'
      && workMayDrivePc(backendService, row.work_id));
  } catch {
    return true;
  }
}

function usesDesktopOnlyFamily(summary) {
  const overrides = summary && typeof summary === 'object' ? summary.tool_category_overrides : null;
  return Boolean(overrides && typeof overrides === 'object' && PHONE_OFF_FAMILIES.some((family) => overrides[family] === true));
}

// The stored fields a run-mode word asks for. Going down from `auto` is allowed; `auto` itself only for a phone with
// Full control, whose check the router has asked for.
function runModeIntent(word, { full = false } = {}) {
  if (full && word === 'auto') return AUTO_INTENT;
  if (FORBIDDEN_RUN_MODES.has(word)) throw remoteError('desktop_only', 'run_mode');
  const intent = RUN_MODE_INTENTS[word];
  if (!intent) throw remoteError('invalid_request', 'bad_params');
  return intent;
}

// The word a phone shows for a stored chat. `auto` is reported so the phone
// can show it; it is never a value the phone can set.
function runModeWord(session) {
  const stored = String(session?.run_mode || 'ask').trim().toLowerCase();
  if (stored === 'propose') return 'plan_plus';
  if (session?.plan_mode === true || stored === 'plan') return 'plan';
  return stored === 'auto' ? 'auto' : 'ask';
}

// A locked-down chat does not exist for a paired device: lists skip it and a
// direct read answers not_found, the same as an unknown id.
function isSessionVisible(session, { featureFlags, lockdownGate } = {}) {
  if (!session || typeof session !== 'object') return false;
  // The gate answers false while its feature flag is off; a stored lockdown hides the chat regardless.
  if (session.lockdown === true) return false;
  const gate = lockdownGate || require('../backend/session-lockdown-gate').isSessionOfflineLockdownActive;
  try {
    return gate(featureFlags, session) !== true;
  } catch {
    return false;
  }
}

function assertSessionVisible(session, options) {
  if (!isSessionVisible(session, options)) throw remoteError('not_found');
  return session;
}

// What the browser on that transport can do. Authority is not in this list.
function transportCapabilities(actor) {
  const secure = actor?.secure_context === true;
  return Object.freeze({
    transport: String(actor?.transport || ''),
    secure_context: secure,
    service_worker: secure,
    web_push: secure,
    live_mic: secure,
  });
}

module.exports = {
  AUTH_KINDS,
  TRANSPORTS,
  DESKTOP_ONLY_TOOLS,
  createDeviceActor,
  classifyOperation,
  assertOperationAllowed,
  assertParamsAllowed,
  isDesktopOnlyTool,
  PHONE_OFF_FAMILIES,
  COMMAND_TOOLS,
  FILE_TOOLS,
  PC_TOOL_NAMES,
  usesDesktopOnlyFamily,
  mayDrivePc,
  workMayDrivePc,
  activeTurnMayDrivePc,
  runModeIntent,
  runModeWord,
  isSessionVisible,
  assertSessionVisible,
  transportCapabilities,
};
