'use strict';

// new-test-file: the managed turn's terminal error payload for a provider failure (row 166 P2e);
// no existing managed-sidecar test file covers a provider refusal's RPC data.
// The sidecar wraps a provider failure in the generic loop code and carries the cloud code and
// classification in the RPC data; the chat's terminal error must keep both, so out of credit gets
// its own card and the credit estimate can be zeroed.

const test = require('node:test');
const assert = require('node:assert/strict');

const { startManagedSidecarChatStream } = require('../services/backend/managed-sidecar-chat');
const { buildManagedChatRequest, createManagedChatServiceStub } = require('./helpers/managed-sidecar-chat-lifecycle-helpers');
const { cleanupTrackedResources } = require('./helpers/resource-cleanup');

test.afterEach(cleanupTrackedResources);

function providerRefusal(data) {
  return Object.assign(new Error('model generation failed: api-provider request failed with status 400'), {
    error_code: 'CMP-LOOP-0003', code: 'CMP-LOOP-0003', category: 'provider', retryable: false,
    rpc: { data: { category: 'provider', ...data } },
  });
}

async function terminalErrorFor(data) {
  const service = createManagedChatServiceStub();
  service.sidecarClient = {
    connected: true,
    async chatSend() { throw providerRefusal(data); },
  };
  const events = [];
  const originalEmit = service.emit;
  service.emit = (eventName, payload) => {
    originalEmit(eventName, payload);
    if (eventName === 'chat-stream' && payload?.type === 'error') events.push(payload);
  };
  const stream = await startManagedSidecarChatStream(service, buildManagedChatRequest({
    sessionId: 'session_credit_low', prompt: 'Hello',
  }));
  await service.activeStreams.get(stream.streamId)?._pendingPromise;
  assert.equal(events.length, 1, 'one error terminal');
  return events[0];
}

test('an out-of-credit refusal keeps its cloud code and classification on the terminal error', async () => {
  const payload = await terminalErrorFor({ provider_code: 'CMP-CLOUD-1005', classification: 'credit_balance_low' });
  assert.equal(payload.provider_code, 'CMP-CLOUD-1005');
  assert.equal(payload.classification, 'credit_balance_low');
  assert.equal(payload.recovery_class, 'credit_balance_low');
});

test('a malformed provider code in the RPC data is not copied', async () => {
  const payload = await terminalErrorFor({ provider_code: '<b>CMP</b>', classification: 'client_error' });
  assert.equal(payload.provider_code, undefined);
  assert.equal(payload.classification, 'client_error');
  assert.notEqual(payload.recovery_class, 'credit_balance_low');
});
