'use strict';

// Row 78 renderer seams outside Settings: Composer's picker groups each
// API-key provider under its own label (variant P1), and the first send to a
// provider waits for the one-time notice (variant N1).

const test = require('node:test');
const assert = require('node:assert/strict');

const { createControllerHarness } = require('./helpers/send-controller-harness');
const { groupCatalogEntries } = require('../renderer/chat/renderer-composer-model-picker-utils.js');
const { createApiProviderNotice, instanceIdOf } = require('../renderer/chat/renderer-api-provider-notice.js');

function providerEntry(instanceId, provider, modelId, extra = {}) {
  return {
    id: `api-provider/${instanceId}/${modelId}`, label: modelId, provider, engine_type: 'api-provider',
    available: true, apiProviderInstanceId: instanceId, apiProviderModelId: modelId, hasKey: true, limitsUnknown: false,
    capabilities: { vision: true, thinking: true }, ...extra,
  };
}

test('each provider is its own group after the local engines and ChatGPT, named by its label', () => {
  const groups = groupCatalogEntries([
    providerEntry('lab-box', 'Lab box', 'my-finetune-q8', { limitsUnknown: true }),
    { id: 'qwen3.8:27b', engine_type: 'ollama' },
    providerEntry('openrouter', 'OpenRouter', 'openai/gpt-6-luna'),
    { id: 'gpt-6-luna', engine_type: 'chatgpt' },
    providerEntry('openrouter', 'OpenRouter', 'qwen/qwen4', { hasKey: false }),
  ]);
  assert.deepEqual(groups.map((group) => group.label), ['Ollama', 'ChatGPT', 'Lab box', 'OpenRouter']);
  const openrouter = groups.find((group) => group.key === 'api-provider:openrouter');
  // The row shows the provider's own id, never the namespaced one split on ':'.
  assert.deepEqual(openrouter.entries.map((entry) => [entry.family, entry.tag]), [['openai/gpt-6-luna', ''], ['qwen/qwen4', '']]);
  assert.equal(openrouter.entries[0].hint, '');
  assert.match(openrouter.entries[1].hint, /Add a key/);
  assert.match(groups.find((group) => group.label === 'Lab box').entries[0].hint, /Limits unknown/);
  assert.equal(groups[0].entries[0].hint, '');
});

test('instanceIdOf reads only namespaced provider ids', () => {
  assert.equal(instanceIdOf('api-provider/openrouter/openai/gpt-6-luna'), 'openrouter');
  assert.equal(instanceIdOf('qwen3.8:27b'), '');
  assert.equal(instanceIdOf('api-provider/'), '');
  assert.equal(instanceIdOf(null), '');
});

function noticeHarness({ acknowledged = false, confirm = true, ack = { ok: true } } = {}) {
  const calls = [];
  const dialogs = [];
  const bridge = {
    async getState() {
      return { instances: [{ id: 'openrouter', label: 'OpenRouter', noticeAcknowledgedAt: acknowledged ? '2026-10-25T00:00:00Z' : null }] };
    },
    onChanged() { return () => {}; },
    async acknowledgeNotice(payload) { calls.push(payload); return ack; },
  };
  const notice = createApiProviderNotice({
    getBridge: () => bridge,
    createDialog: () => ({ async confirm(payload) { dialogs.push(payload); return confirm; } }),
  });
  return { notice, calls, dialogs };
}

test('a local model or an acknowledged provider passes synchronously', async () => {
  const { notice, dialogs } = noticeHarness({ acknowledged: true });
  assert.equal(notice.confirmFirstSend('qwen3.8:27b'), true);
  await notice.load();
  assert.equal(notice.confirmFirstSend('api-provider/openrouter/openai/gpt-6-luna'), true);
  assert.equal(dialogs.length, 0);
});

test('the first send asks once; Send records the acknowledgement and later sends pass', async () => {
  const { notice, calls, dialogs } = noticeHarness();
  await notice.load();
  const first = notice.confirmFirstSend('api-provider/openrouter/openai/gpt-6-luna');
  assert.equal(typeof first.then, 'function');
  assert.equal(await first, true);
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0].title, /OpenRouter/);
  assert.match(dialogs[0].message, /receives your messages/);
  assert.deepEqual(calls, [{ instanceId: 'openrouter' }]);
  assert.equal(notice.confirmFirstSend('api-provider/openrouter/qwen/qwen4'), true);
});

test('Cancel, a failed acknowledgement or a missing dialog keeps the message here', async () => {
  const cancelled = noticeHarness({ confirm: false });
  assert.equal(await cancelled.notice.confirmFirstSend('api-provider/openrouter/x'), false);
  assert.deepEqual(cancelled.calls, []);
  const refused = noticeHarness({ ack: { ok: false, code: 'write_failed' } });
  assert.equal(await refused.notice.confirmFirstSend('api-provider/openrouter/x'), false);
  const noDialog = createApiProviderNotice({
    getBridge: () => ({ async getState() { return { instances: [{ id: 'openrouter', label: 'OpenRouter', noticeAcknowledgedAt: null }] }; } }),
    createDialog: () => null,
  });
  assert.equal(await noDialog.confirmFirstSend('api-provider/openrouter/x'), false);
});

test('a provider the state cannot answer for still asks, under its instance id', async () => {
  const dialogs = [];
  const notice = createApiProviderNotice({
    getBridge: () => ({
      async getState() { throw new Error('ipc down'); },
      async acknowledgeNotice() { return { ok: false, code: 'unknown_instance' }; },
    }),
    createDialog: () => ({ async confirm(payload) { dialogs.push(payload); return true; } }),
  });
  assert.equal(await notice.confirmFirstSend('api-provider/openrouter/x'), false);
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0].title, /openrouter/);
});

test('two sends while the dialog is open share it', async () => {
  const { notice, dialogs } = noticeHarness();
  const [a, b] = [notice.confirmFirstSend('api-provider/openrouter/x'), notice.confirmFirstSend('api-provider/openrouter/y')];
  assert.deepEqual(await Promise.all([a, b]), [true, true]);
  assert.equal(dialogs.length, 1);
});

// The send boundary (startPromptSend) drives the real controller against recording stand-ins for the two gates.
const PROVIDER_MODEL = 'api-provider/openrouter/openai/gpt-6-luna';
function sendBoundary(t, { auto = true, notice = true, busy = false } = {}) {
  const order = [];
  const saved = { run: globalThis.rendererRunModeControl, notice: globalThis.rendererApiProviderNotice };
  globalThis.rendererRunModeControl = { confirmAutoSend: (sessionId) => { order.push(`auto:${sessionId}`); return auto; } };
  globalThis.rendererApiProviderNotice = { confirmFirstSend: (model) => { order.push(`notice:${model}`); return notice; } };
  const harness = createControllerHarness([], { runtimePreferences: { preferredModel: PROVIDER_MODEL } });
  if (busy) harness.multiStreamController.registerStream('session-1', 'stream-active');
  t.after(() => {
    harness.restore();
    for (const [key, name] of [['run', 'rendererRunModeControl'], ['notice', 'rendererApiProviderNotice']]) {
      if (saved[key] === undefined) delete globalThis[name]; else globalThis[name] = saved[key];
    }
  });
  const send = () => harness.controller.startPromptSend('hello', { sessionIdOverride: 'session-1' });
  return { harness, order, send, queued: () => harness.state.queuedSendBySession.get('session-1') };
}

test('the send boundary asks the notice right after the Auto-run gate and a declined notice stops the send', async (t) => {
  const open = sendBoundary(t);
  await open.send();
  assert.deepEqual(open.order, ['auto:session-1', `notice:${PROVIDER_MODEL}`]);
  assert.equal(open.harness.calls.startStream.length, 1);

  for (const [answer, name] of [[false, 'a synchronous no'], [Promise.resolve(false), 'a dialog Cancel']]) {
    const declined = sendBoundary(t, { notice: answer });
    assert.equal(await declined.send(), null, name);
    assert.equal(declined.harness.calls.startStream.length, 0, name);
  }
  const confirmed = sendBoundary(t, { notice: Promise.resolve(true) });
  await confirmed.send();
  assert.equal(confirmed.harness.calls.startStream.length, 1, 'the dialog Send lets it through');

  const autoDeclined = sendBoundary(t, { auto: false });
  assert.equal(await autoDeclined.send(), null);
  assert.deepEqual(autoDeclined.order, ['auto:session-1'], 'a declined Auto-run gate never reaches the notice');
});

test('a send queued behind a busy session is held back by the notice before the outbox captures it', async (t) => {
  const declined = sendBoundary(t, { busy: true, notice: Promise.resolve(false) });
  assert.equal(await declined.send(), null);
  assert.equal(declined.queued(), undefined, 'a declined notice leaves nothing queued');
  const confirmed = sendBoundary(t, { busy: true, notice: Promise.resolve(true) });
  await confirmed.send();
  assert.ok(confirmed.queued(), 'the confirmed send is queued behind the busy session');
  assert.equal(confirmed.harness.calls.startStream.length, 0);
});

test('the credit reader answers per model, lists credits lowest first and tells subscribers about changes', async () => {
  let push = null;
  const state = { instances: [
    { id: 'anthropic', label: 'Anthropic', credit: { amountUsd: 50, estimateUsd: 35.83, warnUsd: 5, low: false, outAt: null } },
    { id: 'work', label: 'Work key', credit: { amountUsd: 10, estimateUsd: 3.62, warnUsd: 5, low: true, outAt: null } },
    { id: 'lab-box', label: 'Lab box', credit: null },
  ] };
  const notice = createApiProviderNotice({ getBridge: () => ({ getState: async () => state, onChanged: (fn) => { push = fn; } }) });
  let calls = 0;
  const unsubscribe = notice.subscribe(() => { calls += 1; });
  await notice.load();
  assert.equal(calls, 1);
  assert.deepEqual(notice.creditForModel('api-provider/anthropic/claude-sonnet-4-5'),
    { instanceId: 'anthropic', label: 'Anthropic', amountUsd: 50, estimateUsd: 35.83, warnUsd: 5, low: false, outAt: null });
  assert.equal(notice.creditForModel('api-provider/lab-box/m'), null);
  assert.equal(notice.creditForModel('qwen3.8:27b'), null);
  assert.deepEqual(notice.credits().map((credit) => credit.instanceId), ['work', 'anthropic']);
  assert.equal(notice.getInstance('lab-box').label, 'Lab box');
  push({ instances: [{ id: 'anthropic', label: 'Anthropic', credit: { estimateUsd: 0, outAt: '2026-12-06T10:00:00.000Z' } }] });
  assert.equal(calls, 2);
  assert.equal(notice.creditForModel('api-provider/anthropic/x').estimateUsd, 0);
  unsubscribe();
  push({ instances: [] });
  assert.equal(calls, 2);
});
