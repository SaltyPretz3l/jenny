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

module.exports = { initializeSidecarClient };
