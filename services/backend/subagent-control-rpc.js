'use strict';

// Closed versioned JSON-RPC helper for `subagent.control` (row 257 Wave 0).
// Kept separate from sidecar-client.js (which sits near its line cap).
// Never falls back to `chat.cancel` when disconnected or rejected.

const { API_VERSION } = require('./sidecar-client');

const SUBAGENT_CONTROL_METHOD = 'subagent.control';
const SUBAGENT_CONTROL_TIMEOUT_MS = 5_000;

async function sendSubagentControl(client, params, { timeoutMs = SUBAGENT_CONTROL_TIMEOUT_MS } = {}) {
  if (!client || client.connected !== true || typeof client.request !== 'function') {
    return { ok: false, status: 'unknown', reason: 'transport_unavailable' };
  }
  const payload = {
    accept_version: API_VERSION,
    action: params.action,
    action_id: params.actionId,
    session_id: params.sessionId,
    parent_request_id: params.parentRequestId,
    tool_call_id: params.toolCallId,
    task_id: params.taskId,
    agent_id: params.agentId,
    attempt_id: params.attemptId,
  };
  if (params.action === 'message') {
    payload.text = params.text;
    if (params.expectedProvider) payload.expected_provider = params.expectedProvider;
    if (params.expectedModel) payload.expected_model = params.expectedModel;
  }
  try {
    const response = await client.request(SUBAGENT_CONTROL_METHOD, payload, { timeoutMs });
    if (!response || typeof response !== 'object' || Array.isArray(response)) {
      return { ok: false, status: 'unknown', reason: 'invalid_response' };
    }
    return response;
  } catch (_error) {
    return { ok: false, status: 'unknown', reason: 'transport_unavailable' };
  }
}

module.exports = {
  SUBAGENT_CONTROL_METHOD,
  SUBAGENT_CONTROL_TIMEOUT_MS,
  sendSubagentControl,
};
