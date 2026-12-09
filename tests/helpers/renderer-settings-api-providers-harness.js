'use strict';

// Shared harness for the Settings > Models API-key provider tests (row 78; the cost rows of
// row 166 P2): a JSDOM host, the real inventory primitives and a recording apiProviders bridge.

const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createApiProvidersController } = require('../../renderer/shell/renderer-settings-api-providers.js');
const servicesModule = require('../../renderer/shell/model-library/model-library-services');

const KEY = 'synthetic-renderer-key-0001';

function inventoryFixture() {
  return {
    settingsField: require('../../renderer/inventory/settings-field'),
    actionButton: require('../../renderer/inventory/action-button'),
    badge: require('../../renderer/inventory/badge'),
    checkbox: require('../../renderer/inventory/checkbox').checkbox,
    segmentedControl: require('../../renderer/inventory/segmented-control'),
  };
}

function limits(overrides = {}) {
  return {
    context_length: 262144, max_output_tokens: 32768, tools: true, vision: false, reasoning: true,
    sources: { context_length: 'catalog', max_output_tokens: 'catalog', tools: 'catalog', vision: 'catalog', reasoning: 'catalog' },
    ...overrides,
  };
}

function instance(overrides = {}) {
  const { hasKey = true, models, error = null, fetchedAt = '2026-10-25T10:00:00.000Z', ...rest } = overrides;
  return {
    id: 'openrouter', presetId: 'openrouter', label: 'OpenRouter', endpoint: 'https://openrouter.ai/api/v1',
    transport: 'openai_chat_completions_v1', authProfile: 'api_key_bearer', hasKey, noticeAcknowledgedAt: null,
    models: models || [
      { id: 'qwen/qwen4', enabled: true, pin: {}, limits: limits(), costPerMtokUsd: { input: 0.2, output: 0.8 } },
      { id: 'zeta/unknown', enabled: false, pin: {}, limits: limits({ context_length: 32768, sources: { context_length: 'fallback' } }) },
    ],
    discovery: { fetchedAt, error, rows: [] },
    ...rest,
  };
}

function providerState({ localOnly = false, instances, ...instanceOptions } = {}) {
  return {
    enabled: true,
    localOnly,
    maxInstances: 16,
    presets: [{ id: 'openrouter', label: 'OpenRouter' }, { id: 'groq', label: 'Groq' }],
    instances: instances || [instance(instanceOptions)],
  };
}

function recordingBridge(initial) {
  const calls = [];
  let listener = null;
  let state = initial;
  const reply = (name, result = { ok: true }) => async (payload) => {
    calls.push([name, payload]);
    return result;
  };
  return {
    calls,
    push(next) { state = next; listener?.(next); },
    bridge: {
      async getState() { return state; },
      onChanged(fn) { listener = fn; return () => { listener = null; }; },
      setKey: reply('setKey'),
      clearKey: reply('clearKey'),
      discover: reply('discover'),
      setModelEnabled: reply('setModelEnabled'),
      setModelPin: reply('setModelPin'),
      renameInstance: reply('renameInstance'),
      removeInstance: reply('removeInstance'),
      addInstance: reply('addInstance', { ok: true, instanceId: 'groq' }),
      setCacheTtl: reply('setCacheTtl'),
      setCredit: reply('setCredit'),
    },
  };
}

// A Claude (Messages transport) provider: the only kind with a cache lifetime and a credit estimate.
function claude(overrides = {}) {
  return instance({
    id: 'anthropic', presetId: 'anthropic', label: 'Anthropic', endpoint: 'https://api.anthropic.com/v1',
    transport: 'anthropic_messages_v1', authProfile: 'api_key_header',
    cacheTtl: '1h', cacheTtlSupported: true, creditSupported: true, credit: null, ...overrides,
  });
}

function credit(overrides = {}) {
  return { amountUsd: 50, setAt: '2026-12-03T12:00:00.000Z', spentUsd: 14.17, warnUsd: 5, outAt: null, estimateUsd: 35.83, low: false, ...overrides };
}

function harness(t, state, extra = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="modelServicesHost"></div></body>', { pretendToBeVisual: true, url: 'http://localhost/' });
  dom.window.inventoryTextField = require('../../renderer/inventory/text-field');
  dom.window.inventorySelectField = require('../../renderer/inventory/select-field');
  const doc = dom.window.document;
  const services = servicesModule.createModelLibraryServices({ documentRef: doc, windowRef: dom.window });
  const recorder = recordingBridge(state);
  let composerRefreshes = 0;
  const controller = createApiProvidersController({
    windowRef: dom.window, documentRef: doc, inventory: inventoryFixture(), services: () => services,
    getBridge: () => recorder.bridge, refreshComposerModels: () => { composerRefreshes += 1; }, ...extra,
  });
  inventoryFixture().segmentedControl.initSegmentedHandlers(doc);
  t.after(() => { controller.dispose(); services.dispose(); dom.window.close(); });
  return {
    dom, doc, services, controller, recorder, composerRefreshes: () => composerRefreshes,
    // Opens a provider's drawer; the drawer body is the host every control is read from.
    open(id = 'api:openrouter') {
      assert.equal(services.open(id), true, `${id} opens`);
      return services.drawerBody();
    },
  };
}

async function settle() {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function click(dom, element) {
  element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
}

function action(host, name) {
  return host.querySelector(`[data-action="${name}"]`);
}

const ids = (doc) => [...doc.querySelectorAll('#modelServicesHost .srow[data-service-id]')].map((node) => node.dataset.serviceId);
const row = (doc, id) => doc.querySelector(`#modelServicesHost .srow[data-service-id="${id}"]`);
const status = (doc, id) => row(doc, id).querySelector('.srow-status span:last-child').textContent;
const summary = (doc) => doc.querySelector('#modelServicesHost [data-service-summary="cloud"]')?.textContent;

module.exports = {
  KEY, action, claude, click, credit, harness, ids, instance, inventoryFixture, limits,
  providerState, recordingBridge, row, settle, status, summary,
};
