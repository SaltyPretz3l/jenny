'use strict';

const { version: DEFAULT_CLIENT_VERSION } = require('../../package.json');
const { beginRuntimeInferenceInitialization, completeRuntimeInferenceInitialization } = require('../session-runtime/inference-protocol');

async function initializeSidecarClient(client, payload, { timeoutMs, signal, onProgress }, apiVersion) {
  const initialization = beginRuntimeInferenceInitialization(client);
  const {
    config = {}, secrets = {}, clientVersion = DEFAULT_CLIENT_VERSION,
    chatWorkspaceCapabilities, subagentControlCapabilities,
  } = payload || {};
  const requestId = `initialize-${client.nextId}`;
  client.notificationHandlers.set(requestId, typeof onProgress === 'function' ? onProgress : null);
  try {
    const result = await client.request('initialize', {
      accept_version: apiVersion,
      client_version: clientVersion,
      request_id: requestId,
      config,
      secrets,
      // Omitted when absent so a caller that predates the field sends the same request.
      ...(chatWorkspaceCapabilities === undefined ? {} : { chat_workspace_capabilities: chatWorkspaceCapabilities }),
      ...(subagentControlCapabilities === undefined ? {} : { subagent_control_capabilities: subagentControlCapabilities }),
    }, { timeoutMs, signal, requestKey: requestId });
    completeRuntimeInferenceInitialization(client, initialization, result, {
      requestedSubagentControl: subagentControlCapabilities,
    });
    return result;
  } finally { client.notificationHandlers.delete(requestId); }
}

// Row 212: loads the second model stack. It answers for its engine only, so what this process negotiated
// with the first one (runtime admission, chat capabilities) is neither reset nor read here.
async function initializeSecondStack(client, { config, secrets, clientVersion = DEFAULT_CLIENT_VERSION }, { timeoutMs, signal }, apiVersion) {
  const requestId = `initialize-second-${client.nextId}`;
  return client.request('initialize', {
    accept_version: apiVersion, client_version: clientVersion, request_id: requestId, stack_slot: 'second', config, secrets,
  }, { timeoutMs, signal, requestKey: requestId });
}

module.exports = { initializeSecondStack, initializeSidecarClient };
