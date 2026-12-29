'use strict';

// Row 286 slice A: the web for helpers that only read. Whether a helper has it is read from the app's own state when
// it starts and again on every call, never from its stored request: that request is what a follow-up is compared with,
// so naming the web there would leave every older helper with only a fresh start.

const { getConfiguredToolsWebEnabled } = require('../backend/managed-sidecar-config-readers');
const { forcedLocalInference } = require('../backend/api-provider-sidecar-config');
const { isSessionOfflineLockdownActive } = require('../backend/session-lockdown-gate');
const { resolveSessionToolDenyList } = require('../backend/backend-service-utils');
const { childAccess } = require('./runtime-work-authority');

const WEB_TOOLS = Object.freeze(['fetch_url', 'web_search']);
const REFUSED = 'This helper may not use the web now. Go on without it and say so in your answer.';

// A specialist the owner wrote gets what its file names, so only Jenny's own three follow this rule.
const ownersSpecialist = (request) => Boolean(request.runtimeHelperSpecialist) && !request.runtimeHelperSpecialist.ref.startsWith('builtin.');

const mayRead = (request) => Boolean(request?.runtimeHelper) && childAccess(request) === 'read' && !ownersSpecialist(request);

/**
 * What a built-in specialist's tool list gets on top: both names, whatever the switches say. The list is fixed while the
 * helper still waits for its turn, so a switch turned on meanwhile must not find them missing; `helperWebGate` decides.
 */
const helperWebNames = (request) => (mayRead(request) ? WEB_TOOLS : []);

/** The web tools this helper may use now: none for one that edits files. Unreadable state reads as none. */
function helperWebTools(service, request) {
  if (!mayRead(request)) return [];
  if (service.hostMode === 'server' || service.featureFlags?.subagent_web !== true) return [];
  try {
    if (forcedLocalInference(service)) return [];
    if (service.configService?.getChatUiState?.()?.helpersWeb === false || getConfiguredToolsWebEnabled(service) !== true) return [];
    const chat = service.sessionStore.getSessionSummary(request.runtimeHelper.parent_session_id);
    if (!chat || isSessionOfflineLockdownActive(service.featureFlags, chat)) return [];
    const own = request.toolPreferences || {};
    const denied = new Set([...resolveSessionToolDenyList(chat, service.currentStatus?.tools_status), ...(own.disabled_tools || [])]);
    if (own.disabled_tool_families?.includes('web')) return [];
    return WEB_TOOLS.filter((name) => !denied.has(name) && (!own.enabled_tools?.length || own.enabled_tools.includes(name)));
  } catch (_error) { return []; }
}

/** The check on every web call of a helper this rule decides for; null for any other request. */
function helperWebGate(service, request) {
  if (!request?.runtimeHelper || ownersSpecialist(request)) return null;
  return (toolName) => (WEB_TOOLS.includes(toolName) && !helperWebTools(service, request).includes(toolName) ? REFUSED : '');
}

module.exports = { ownersSpecialist, helperWebGate, helperWebNames, helperWebTools };
