'use strict';

const { isRecord } = require('../value-utils');

// Per-tool approval adapters folded from session-stop-approval.js,
// settings-change-approval.js, schedule-change-approval.js, and
// project-create-approval.js (row 235 W3.3). Each adapter computes trusted
// card fields or pre-card refusals from Electron's own ports, never model text.

// --- session_stop (row 69 Q11) ---
const SESSION_STOP_TOOL = 'session_stop';
const SESSION_STOP_SCOPE = 'Another chat';
const LABEL_MAX_BYTES = 512;

function boundedLabel(value, maxBytes) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text && Buffer.byteLength(text, 'utf8') <= maxBytes ? text : null;
}

function sessionStopState(status) {
  if (status === 'running' || status === 'waiting_approval' || status === 'queued') return status;
  return 'idle';
}

/** `{ session_stop_approval }` for a `session_stop` request's input, `{}` on any failure. */
async function sessionStopApprovalFields(service, callerSessionId, input) {
  const targetId = typeof input?.session_id === 'string' ? input.session_id.trim() : '';
  if (!targetId || targetId.length > 256 || typeof callerSessionId !== 'string' || !callerSessionId) return {};
  try {
    const directory = service?.getSessionDirectory?.() || null;
    if (typeof directory?.digest !== 'function') return {};
    const answer = await directory.digest({
      callerSessionId,
      sessionId: targetId,
      includeTranscriptTail: false,
      includeChanges: false,
    });
    if (answer?.ok !== true) {
      return answer?.reason === 'not_found'
        ? { session_stop_approval: { schema_version: 1, target: null, state: 'not_found' } }
        : {};
    }
    const session = answer.session || {};
    return {
      session_stop_approval: {
        schema_version: 1,
        target: {
          session_id: targetId,
          title: boundedLabel(session.title, LABEL_MAX_BYTES),
          project_label: boundedLabel(session.project?.name, LABEL_MAX_BYTES),
        },
        state: sessionStopState(session.status),
      },
    };
  } catch (_error) {
    return {};
  }
}

// --- settings_change (row 88 D3) ---
const SETTINGS_CHANGE_TOOL = 'settings_change';
const SETTINGS_CHANGE_SCOPE = 'App settings';
const SETTINGS_REFUSAL_REASONS = new Set(['not_allowed', 'invalid_value', 'unchanged', 'unavailable', 'disabled', 'invalid_input']);
const isPrimitive = (value) => typeof value === 'boolean' || Number.isFinite(value) || typeof value === 'string';

function settingsCardRow(row) {
  return {
    key: row.key,
    label: row.label,
    label_key: row.label_key,
    kind: row.kind,
    ...(isPrimitive(row.before) ? { before: row.before } : {}),
    ...(isPrimitive(row.after) ? { after: row.after } : {}),
    before_label: row.before_label,
    after_label: row.after_label,
  };
}

/** `{ settings_change_approval }` for a `settings_change` request; a refused card on any failure. */
async function settingsChangeApprovalFields(service, sessionId, callId, input) {
  let answer = null;
  try {
    const port = service?.primarySettings;
    if (typeof port?.prepareCard === 'function') {
      answer = await port.prepareCard({ session_id: sessionId, tool_call_id: callId, changes: input?.changes });
    }
  } catch (_error) {
    answer = null;
  }
  if (answer?.ok === true && Array.isArray(answer.rows)) {
    return { settings_change_approval: { schema_version: 1, state: 'ready', rows: answer.rows.map(settingsCardRow) } };
  }
  const reason = SETTINGS_REFUSAL_REASONS.has(answer?.reason) ? answer.reason : 'unavailable';
  return {
    settings_change_approval: {
      schema_version: 1,
      state: 'refused',
      reason,
      key: typeof answer?.key === 'string' ? answer.key : null,
      rows: [],
    },
  };
}

// --- schedule_change (row 85 D8) ---
const SCHEDULE_CHANGE_TOOL = 'schedule_change';
const SCHEDULE_CHANGE_SCOPE = 'Scheduled checks';
const SCHEDULE_REFUSAL_REASONS = new Set(['invalid_input', 'not_found', 'not_a_check', 'limit_reached', 'denied', 'disabled']);
const SCHEDULE_ACTIONS = new Set(['create', 'update', 'enable', 'disable', 'cancel']);

function scheduleCardSide(side) {
  if (!isRecord(side)) return null;
  return {
    label: String(side.label ?? ''),
    instruction: String(side.instruction ?? ''),
    cadence_text: String(side.cadence_text ?? ''),
    enabled: side.enabled !== false,
    next_fires: Array.isArray(side.next_fires) ? side.next_fires.filter((at) => typeof at === 'string') : [],
  };
}

/** `{ schedule_change_approval }` for a `schedule_change` request; a refused card on any failure. */
async function scheduleChangeApprovalFields(service, sessionId, input) {
  const port = service?.primarySchedules;
  if (typeof port?.describeChange !== 'function') {
    return { schedule_change_approval: { schema_version: 1, state: 'refused', reason: 'disabled', before: null, after: null } };
  }
  let answer;
  try {
    const { purpose: _purpose, ...change } = isRecord(input) ? input : {};
    answer = await port.describeChange({ ...change, caller_session_id: sessionId });
  } catch (_error) {
    answer = null;
  }
  if (answer?.ok === true && SCHEDULE_ACTIONS.has(answer.action)) {
    return {
      schedule_change_approval: {
        schema_version: 1,
        state: 'ready',
        action: answer.action,
        reminder_id: typeof answer.reminder_id === 'string' ? answer.reminder_id : null,
        before: scheduleCardSide(answer.before),
        after: scheduleCardSide(answer.after),
      },
    };
  }
  const reason = SCHEDULE_REFUSAL_REASONS.has(answer?.reason) ? answer.reason : 'denied';
  return { schedule_change_approval: { schema_version: 1, state: 'refused', reason, before: null, after: null } };
}

// --- project_create (row 94 P2) ---
const PROJECT_CREATE_TOOL = 'project_create';
const PROJECT_REFUSAL_REASONS = new Set([
  'invalid_input', 'missing', 'invalid_folder', 'root_folder', 'home_folder', 'protected_folder',
  'credential_folder', 'resolves_elsewhere', 'exists', 'not_allowed', 'disabled', 'unavailable',
]);
const PROJECT_EXISTS_MESSAGE = 'The folder already has this project. Use it instead of making another one.';
const REFUSAL_EXTRAS = Object.freeze(['folder', 'project_id', 'project_name']);

const refusalExtras = (answer) => Object.fromEntries(
  REFUSAL_EXTRAS.filter((key) => typeof answer?.[key] === 'string').map((key) => [key, answer[key]])
);

/** `null` when the card may show, else the refusal text that ends the call before any card. */
async function projectCreateRefusal(service, sessionId, callId, input) {
  let answer = null;
  try {
    const port = service?.primaryChatPlacement;
    if (typeof port?.prepareCard === 'function') {
      answer = await port.prepareCard({ session_id: sessionId, tool_call_id: callId, name: input?.name, folder: input?.folder });
    }
  } catch (_error) {
    answer = null;
  }
  if (answer?.ok === true) return null;
  const reason = PROJECT_REFUSAL_REASONS.has(answer?.reason) ? answer.reason : 'unavailable';
  return JSON.stringify({
    ok: false,
    reason,
    ...refusalExtras(answer),
    ...(reason === 'exists' ? { message: PROJECT_EXISTS_MESSAGE } : {}),
    note: 'The app refused this before asking the user; nothing was created.',
  });
}

// Declarative per-tool approval adapter table consumed by waitForApproval().
const TOOL_APPROVAL_ADAPTERS = Object.freeze({
  [SESSION_STOP_TOOL]: Object.freeze({
    policyScope: SESSION_STOP_SCOPE,
    prepareFields: (service, sessionId, _callId, input) => sessionStopApprovalFields(service, sessionId, input),
  }),
  [SETTINGS_CHANGE_TOOL]: Object.freeze({
    policyScope: SETTINGS_CHANGE_SCOPE,
    oneOffOnly: true,
    prepareFields: (service, sessionId, callId, input) => settingsChangeApprovalFields(service, sessionId, callId, input),
  }),
  [SCHEDULE_CHANGE_TOOL]: Object.freeze({
    policyScope: SCHEDULE_CHANGE_SCOPE,
    oneOffOnly: true,
    prepareFields: (service, sessionId, _callId, input) => scheduleChangeApprovalFields(service, sessionId, input),
  }),
  [PROJECT_CREATE_TOOL]: Object.freeze({
    oneOffOnly: true,
    checkRefusal: (service, sessionId, callId, input) => projectCreateRefusal(service, sessionId, callId, input),
  }),
  session_message: Object.freeze({
    oneOffOnly: true,
    requiredMessageField: 'session_message_approval',
  }),
  browser: Object.freeze({
    requiredMessageField: 'browser_approval',
  }),
  computer: Object.freeze({
    requiredMessageField: 'computer_approval',
  }),
});

module.exports = {
  PROJECT_CREATE_TOOL,
  SCHEDULE_CHANGE_SCOPE,
  SCHEDULE_CHANGE_TOOL,
  SESSION_STOP_SCOPE,
  SESSION_STOP_TOOL,
  SETTINGS_CHANGE_SCOPE,
  SETTINGS_CHANGE_TOOL,
  TOOL_APPROVAL_ADAPTERS,
  projectCreateRefusal,
  refusalExtras,
  scheduleChangeApprovalFields,
  sessionStopApprovalFields,
  settingsChangeApprovalFields,
};
