'use strict';

const JSONRPC_VERSION = '2.0';
const ENGINE_ACTIVITY_METHOD = 'engine.activity';
const SESSION_RUN_MODE_UPDATED_METHOD = 'session.run_mode_updated';
const SESSION_MAIL_ARRIVED_METHOD = 'session.mail_arrived';
const SESSION_JOB_SETTLED_METHOD = 'session.job_settled';
const SESSION_USER_STEER_ARRIVED_METHOD = 'session.user_steer_arrived';
const SESSION_USER_STEER_WITHDRAWN_METHOD = 'session.user_steer_withdrawn';
const SESSION_TOOL_CALL_CANCELLED_METHOD = 'session.tool_call_cancelled';

// Canonical stream_id is physical; turn_id may span multiple attempts.
function notificationRequestId(message) {
  const params = message?.params || {};
  const request = String(params.request_id || '').trim();
  if (message?.method !== 'turn.event') return request;
  const stream = String(params.stream_id || '').trim();
  if (stream && request && stream !== request) return null;
  return stream || request;
}

function canNotify(client) {
  return Boolean(client?.process?.stdin && client.connected);
}

function notifyEngineActivity(client, { requestId } = {}) {
  if (!canNotify(client)) return;
  const normalizedRequestId = String(requestId || '').trim();
  client._writeFrame({
    jsonrpc: JSONRPC_VERSION,
    method: ENGINE_ACTIVITY_METHOD,
    params: normalizedRequestId ? { request_id: normalizedRequestId } : {},
  }, {
    onThrow: () => {},
  });
}

function notifySessionRunModeUpdated(client, {
  sessionId,
  requestId,
  approvalMode,
  readOnly,
  reason,
} = {}) {
  const normalizedSessionId = String(sessionId || '').trim();
  const normalizedRequestId = String(requestId || '').trim();
  if (
    !normalizedSessionId
    || !canNotify(client)
  ) return;
  client._writeFrame({
    jsonrpc: JSONRPC_VERSION,
    method: SESSION_RUN_MODE_UPDATED_METHOD,
    params: {
      session_id: normalizedSessionId,
      ...(normalizedRequestId ? { request_id: normalizedRequestId } : {}),
      approval_mode: approvalMode === 'auto_run' ? 'auto_run' : 'prompt',
      read_only: readOnly === true,
      ...(reason === 'unattended_idle' ? { reason } : {}),
    },
  }, {
    onThrow: () => {},
  });
}

// Mid-turn mail (row 70 W2a): context rows for the live chat.send `requestId` of
// `sessionId`. Returns true only when the frame was handed to the transport; the
// caller releases its reservation otherwise. Never logs the rows.
function notifySessionMailArrived(client, { sessionId, requestId, rows } = {}) {
  const normalizedSessionId = String(sessionId || '').trim();
  const normalizedRequestId = String(requestId || '').trim();
  if (
    !normalizedSessionId
    || !normalizedRequestId
    || !Array.isArray(rows)
    || rows.length === 0
    || !canNotify(client)
  ) return false;
  let threw = false;
  const written = client._writeFrame({
    jsonrpc: JSONRPC_VERSION,
    method: SESSION_MAIL_ARRIVED_METHOD,
    params: { session_id: normalizedSessionId, request_id: normalizedRequestId, rows },
  }, {
    onThrow: () => { threw = true; },
  });
  return written === true && !threw;
}

// Mid-turn background-job notices (row 71): settled jobs for the live chat.send `requestId` of
// `sessionId`. Returns true only when the frame was handed to the transport; an unacknowledged push
// leaves the job to the post-turn wake. Never logs the jobs.
function notifyJobSettled(client, { sessionId, requestId, jobs } = {}) {
  const normalizedSessionId = String(sessionId || '').trim();
  const normalizedRequestId = String(requestId || '').trim();
  if (
    !normalizedSessionId
    || !normalizedRequestId
    || !Array.isArray(jobs)
    || jobs.length === 0
    || !canNotify(client)
  ) return false;
  let threw = false;
  const written = client._writeFrame({
    jsonrpc: JSONRPC_VERSION,
    method: SESSION_JOB_SETTLED_METHOD,
    params: { session_id: normalizedSessionId, request_id: normalizedRequestId, jobs },
  }, {
    onThrow: () => { threw = true; },
  });
  return written === true && !threw;
}

// Agent steering (row 180): one frame to the live chat.send `requestId` of `sessionId`. Returns true only when
// the frame was handed to the transport; the caller releases its reservation otherwise. Never logs the content.
function sendUserSteerFrame(client, method, sessionId, requestId, field, list) {
  const normalizedSessionId = String(sessionId || '').trim();
  const normalizedRequestId = String(requestId || '').trim();
  if (
    !normalizedSessionId
    || !normalizedRequestId
    || !Array.isArray(list)
    || list.length === 0
    || !canNotify(client)
  ) return false;
  let threw = false;
  const written = client._writeFrame({
    jsonrpc: JSONRPC_VERSION,
    method,
    params: { session_id: normalizedSessionId, request_id: normalizedRequestId, [field]: list },
  }, {
    onThrow: () => { threw = true; },
  });
  return written === true && !threw;
}

function notifyUserSteerArrived(client, { sessionId, requestId, items } = {}) {
  return sendUserSteerFrame(client, SESSION_USER_STEER_ARRIVED_METHOD, sessionId, requestId, 'items', items);
}

function notifyUserSteerWithdrawn(client, { sessionId, requestId, itemIds } = {}) {
  return sendUserSteerFrame(client, SESSION_USER_STEER_WITHDRAWN_METHOD, sessionId, requestId, 'item_ids', itemIds);
}

// Foreground command stop (row 259): stops one in-flight foreground tool call without cancelling the turn.
function notifyToolCallCancelled(client, { sessionId, toolCallId, requestId } = {}) {
  const normalizedSessionId = String(sessionId || '').trim();
  const normalizedCallId = String(toolCallId || '').trim();
  const normalizedRequestId = String(requestId || '').trim();
  if (!normalizedSessionId || !normalizedCallId || !canNotify(client)) return false;
  let threw = false;
  const written = client._writeFrame({
    jsonrpc: JSONRPC_VERSION,
    method: SESSION_TOOL_CALL_CANCELLED_METHOD,
    params: {
      session_id: normalizedSessionId,
      tool_call_id: normalizedCallId,
      ...(normalizedRequestId ? { request_id: normalizedRequestId } : {}),
    },
  }, {
    onThrow: () => { threw = true; },
  });
  return written === true && !threw;
}

module.exports = {
  notificationRequestId,
  notifyEngineActivity,
  notifyJobSettled,
  notifySessionMailArrived,
  notifySessionRunModeUpdated,
  notifyToolCallCancelled,
  notifyUserSteerArrived,
  notifyUserSteerWithdrawn,
};
