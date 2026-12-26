'use strict';
// new-test-file: two models answering at once (row 212) needs a real sidecar holding both stacks and its own fake provider.

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { waitFor, createSharedHost } = require('../helpers/session-runtime-stdio-fixture');
const { buildApiProviderModelEntries } = require('../../services/backend/api-provider-runtime');

const host = createSharedHost({ prefix: 'desktop-two-models-' });

// An OpenAI-compatible provider: answers at once, or holds the reply open until `release()`.
async function fakeProvider() {
  const requests = [];
  const held = [];
  const state = { hold: false };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.method !== 'POST') { res.writeHead(404).end(); return; }
      requests.push({ auth: req.headers.authorization, body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta, finish = null) => res.write(`data: ${JSON.stringify({
        id: 'c1', object: 'chat.completion.chunk', model: 'cloud-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      chunk({ role: 'assistant', content: 'Cloud reply ' });
      const finish = () => { chunk({ content: 'finished.' }); chunk({}, 'stop'); res.write('data: [DONE]\n\n'); res.end(); };
      if (state.hold) held.push(finish); else finish();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { requests, state, url: `http://127.0.0.1:${server.address().port}/v1`,
    release: () => held.splice(0).forEach((finish) => finish()), close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

let provider;
test.before(async () => { provider = await fakeProvider(); });
test.after(async () => { provider.release(); await host.close(); await provider.close(); });

const text = (backend, id) => backend.sessionStore.getSession(id).messages.filter((row) => row.role === 'assistant').map((row) => row.content).join('\n');

const secondLoads = () => host.logs().filter((row) => row.event === 'backend.second_stack_loaded').length;

async function twoChats(t, calls) {
  const { backend, key } = await host.beginCase(t, { calls });
  Object.assign(backend.featureFlags, { two_model_streaming: true, api_providers: true });
  backend.configService.updateApiProviders({ schemaVersion: 1, instances: [{
    id: 'fake-cloud', presetId: null, label: 'Fake cloud', endpoint: provider.url, transport: 'openai_chat_completions_v1', authProfile: 'api_key_bearer',
    noticeAcknowledgedAt: '2026-12-01T00:00:00.000Z', models: [{ id: 'cloud-model', enabled: true }] }] });
  backend.secureStore.isSafeStorageReady = () => true; // the app is past launch
  backend.secureStore.setModelProviderApiKey('fake-cloud', 'sk-fake-test-key');
  const [entry] = buildApiProviderModelEntries(backend);
  const chat = async (name, model) => {
    const { id } = (await backend.createSession({ title: name })).data;
    return { id, send: async (prompt, sendKey = name) => {
      const sent = await backend.runtimeApplicationService.submit({ session_id: id, prompt, idempotency_key: key(sendKey), ...(model && { preferred_model: model }) });
      assert.equal(sent.ok, true, JSON.stringify(sent));
      return () => backend.sessionRuntime.store.get(sent.work_id).status;
    } };
  };
  return { backend, local: await chat('local'), cloud: await chat('cloud', entry.id), loaded: backend.currentModel };
}

test('a cloud chat answers while a local reply is open; the local model stays loaded and its reply finishes', { timeout: 55_000 }, async (t) => {
  const question = { tool_id: 'ask_user', arguments: { questions: [{ id: 'choice', prompt: 'Continue?' }] } };
  const { backend, local, cloud, loaded } = await twoChats(t, [{ tool_calls: [question] }, { text: 'Local reply finished.' }]);
  const localStatus = await local.send('LOCAL-ONLY-TEXT');
  const [reference] = await waitFor(() => [...backend.pendingUserQuestions.entries()][0]);
  const cloudStatus = await cloud.send('Hello cloud');
  await waitFor(() => cloudStatus() === 'completed' || cloudStatus() === 'failed');
  assert.equal(cloudStatus(), 'completed', text(backend, cloud.id));
  assert.match(text(backend, cloud.id), /Cloud reply finished\./);
  assert.equal(localStatus(), 'running', 'the local reply was open all along');
  assert.deepEqual([backend.currentEngineType, backend.currentModel], ['replay', loaded]);
  assert.equal(secondLoads(), 1);
  assert.equal(backend.answerUserQuestions(reference, { answers: [{ id: 'choice', value: 'Continue' }] }), true);
  await waitFor(() => localStatus() === 'completed' || localStatus() === 'failed');
  assert.match(text(backend, local.id), /Local reply finished\./);
  assert.equal(provider.requests[0].auth, 'Bearer sk-fake-test-key');
  assert.equal(JSON.stringify(provider.requests).includes('LOCAL-ONLY-TEXT'), false, 'the local chat never reaches the provider');
});

test('a local chat answers while a cloud reply is open, and a reload of the local model leaves that reply alone', { timeout: 55_000 }, async (t) => {
  const { backend, local, cloud } = await twoChats(t, [{ text: 'Local reply finished.' }]);
  provider.state.hold = true;
  t.after(() => { provider.state.hold = false; provider.release(); });
  const before = provider.requests.length;
  const cloudStatus = await cloud.send('Hold this');
  await waitFor(() => provider.requests.length > before);
  const localStatus = await local.send('Answer now');
  await waitFor(() => localStatus() === 'completed' || localStatus() === 'failed');
  assert.match(text(backend, local.id), /Local reply finished\./);
  assert.equal(cloudStatus(), 'running');
  await backend._initializeManagedSidecar({ reason: 'model_load', requestedModel: backend.currentModel, requestedEngineType: 'replay' });
  provider.release();
  await waitFor(() => cloudStatus() === 'completed' || cloudStatus() === 'failed');
  assert.match(text(backend, cloud.id), /Cloud reply finished\./);
  // Neither this reload nor the settings refresh before this test touched the cloud model loaded by the first one.
  const again = await cloud.send('And once more', 'cloud-again');
  provider.state.hold = false;
  await waitFor(() => { provider.release(); return again() === 'completed' || again() === 'failed'; });
  assert.equal(again(), 'completed');
  assert.equal(secondLoads(), 0);
});
