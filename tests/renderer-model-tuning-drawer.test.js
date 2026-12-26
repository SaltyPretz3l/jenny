'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const drawerFactory = require('../renderer/inventory/drawer');
const selectField = require('../renderer/inventory/select-field');
const textField = require('../renderer/inventory/text-field');
const actionButton = require('../renderer/inventory/action-button');
const { createModelTuningDrawerController } = require('../renderer/shell/renderer-model-tuning-drawer');

function createState() {
  return {
    contextLengthSteps: [4096, 8192],
    contextLengthByModel: { 'gemma3:latest': 4096 },
    ratioByModel: { 'gemma3:latest': 0.8 },
    generationProfilesByModel: { 'gemma3:latest': { temperature: 0.6 } },
  };
}

const { deferred } = require('./helpers/deferred');

test('drawer scopes updates to one model and reports runtime acknowledgement', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
  const calls = [];
  const windowRef = dom.window;
  windowRef.jennyShell = { modelTuning: {
    async getState() { return createState(); },
    async update(payload) { calls.push(payload); return { status: 'applied', state: createState() }; },
  } };
  const controller = createModelTuningDrawerController({
    state: { modelList: { data: [{ id: 'gemma3:latest', engine_type: 'ollama' }] } },
    windowRef, documentRef: windowRef.document, drawerFactory,
    inventory: { selectField, textField, actionButton },
  });
  await controller.open('gemma3:latest');
  const host = windowRef.document.getElementById('modelTuningDrawer');
  const temperature = host.querySelector('#modelTuningTemperature');
  temperature.value = '0.4';
  temperature.dispatchEvent(new windowRef.Event('input', { bubbles: true }));
  host.querySelector('[data-action="save-model-tuning"]').click();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].modelId, 'gemma3:latest');
  assert.equal(calls[0].generationProfile.temperature, 0.4);
  assert.match(host.textContent, /runtime acknowledged/i);
  controller.dispose();
});

// Open WebUI 0.13.4 review (2026-12-07): main drops a decimal or out-of-range value, so Apply
// would have saved the model default instead of the typed one.
test('a decimal in a whole-number field or an out-of-range value blocks Apply and says why', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
  const calls = [];
  dom.window.jennyShell = { modelTuning: {
    async getState() { return createState(); },
    async update(payload) { calls.push(payload); return { status: 'applied', state: createState() }; },
  } };
  const controller = createModelTuningDrawerController({
    state: { modelList: { data: [{ id: 'gemma3:latest', engine_type: 'ollama' }] } },
    windowRef: dom.window, documentRef: dom.window.document, drawerFactory,
    inventory: { selectField, textField, actionButton },
  });
  await controller.open('gemma3:latest');
  const host = dom.window.document.getElementById('modelTuningDrawer');
  const apply = host.querySelector('[data-action="save-model-tuning"]');
  const type = (field, value) => {
    const input = host.querySelector(`[data-model-tuning-field="${field}"]`);
    input.value = value;
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    return input;
  };
  const note = (field) => host.querySelector(`[data-model-tuning-row="${field}"] [data-model-tuning-note]`);

  const maxTokens = type('maxOutputTokens', '256.5');
  assert.equal(apply.disabled, true);
  assert.equal(maxTokens.getAttribute('aria-invalid'), 'true');
  assert.equal(note('maxOutputTokens').dataset.invalid, 'true');
  assert.match(note('maxOutputTokens').textContent, /whole number from 1 to 200,000/);

  type('maxOutputTokens', '256');
  assert.equal(apply.disabled, false);
  assert.equal(maxTokens.hasAttribute('aria-invalid'), false);
  assert.equal(note('maxOutputTokens').textContent, '');

  type('temperature', '5');
  assert.equal(apply.disabled, true);
  assert.match(note('temperature').textContent, /number from 0 to 2/);
  apply.click();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls.length, 0);

  type('temperature', '0.4');
  apply.click();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].generationProfile.maxOutputTokens, 256);
  controller.dispose();
});

test('drawer warns when an applied native context has unverified hardware fit', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
  dom.window.jennyShell = { modelTuning: {
    async getState() { return createState(); },
    async update() {
      return {
        status: 'applied',
        preflight: { warning: 'hardware_fit_unverified' },
        state: createState(),
      };
    },
  } };
  const controller = createModelTuningDrawerController({
    state: { modelList: { data: [{ id: 'gemma3:latest', engine_type: 'ollama' }] } },
    windowRef: dom.window, documentRef: dom.window.document, drawerFactory,
    inventory: { selectField, textField, actionButton },
  });

  await controller.open('gemma3:latest');
  const temperature = dom.window.document.querySelector('[data-model-tuning-field="temperature"]');
  temperature.value = '0.7';
  temperature.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  dom.window.document.querySelector('[data-action="save-model-tuning"]').click();
  await new Promise((resolve) => setTimeout(resolve, 10));

  const host = dom.window.document.getElementById('modelTuningDrawer');
  assert.match(host.textContent, /could not independently verify RAM or VRAM fit/i);
  controller.dispose();
});

test('drawer explains an applied estimated hardware fit', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
  dom.window.jennyShell = { modelTuning: {
    async getState() { return createState(); },
    async update() {
      return {
        status: 'applied',
        preflight: { warning: 'hardware_fit_estimated' },
        state: createState(),
      };
    },
  } };
  const controller = createModelTuningDrawerController({
    state: { modelList: { data: [{ id: 'gemma3:latest', engine_type: 'ollama' }] } },
    windowRef: dom.window, documentRef: dom.window.document, drawerFactory,
    inventory: { selectField, textField, actionButton },
  });

  await controller.open('gemma3:latest');
  const temperature = dom.window.document.querySelector('[data-model-tuning-field="temperature"]');
  temperature.value = '0.7';
  temperature.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  dom.window.document.querySelector('[data-action="save-model-tuning"]').click();
  await new Promise((resolve) => setTimeout(resolve, 10));

  const host = dom.window.document.getElementById('modelTuningDrawer');
  assert.match(host.textContent, /Fit estimated from model size and your hardware; not yet measured on this machine/i);
  controller.dispose();
});

test('dispose fences a delayed hydration result and removes the host', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
  let release;
  const delayed = new Promise((resolve) => { release = resolve; });
  dom.window.jennyShell = { modelTuning: { getState: () => delayed } };
  const controller = createModelTuningDrawerController({
    windowRef: dom.window, documentRef: dom.window.document, drawerFactory,
    inventory: { selectField, textField, actionButton },
  });
  const openPromise = controller.open('gemma3:latest');
  controller.dispose();
  release(createState());
  assert.equal(await openPromise, false);
  assert.equal(dom.window.document.getElementById('modelTuningDrawer'), null);
});

test('drawer hides provider-owned controls for unsupported engines', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
  dom.window.jennyShell = { modelTuning: { async getState() { return createState(); } } };
  const controller = createModelTuningDrawerController({
    state: { status: { model: 'cloud-model', engine: 'codex-cli' } },
    windowRef: dom.window, documentRef: dom.window.document, drawerFactory,
    inventory: { selectField, textField, actionButton },
  });
  await controller.open('cloud-model');
  const host = dom.window.document.getElementById('modelTuningDrawer');
  assert.match(host.textContent, /engine owns its generation controls/i);
  assert.equal(host.querySelector('[data-action="save-model-tuning"]'), null);
  controller.dispose();
});

test('drawer keeps generation tuning but hides unsupported runtime context controls', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
  dom.window.jennyShell = { modelTuning: { async getState() { return createState(); } } };
  const controller = createModelTuningDrawerController({
    state: { status: { model: 'gemma3:latest', engine: 'vllm' } },
    windowRef: dom.window, documentRef: dom.window.document, drawerFactory,
    inventory: { selectField, textField, actionButton },
  });
  await controller.open('gemma3:latest');
  const host = dom.window.document.getElementById('modelTuningDrawer');
  assert.equal(host.querySelector('#modelTuningContextLength'), null);
  assert.ok(host.querySelector('#modelTuningTemperature'));
  controller.dispose();
});

test('unknown engine disables tuning until Re-check resolves a late model entry', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
  const state = { modelList: { data: [] } };
  dom.window.jennyShell = { modelTuning: { async getState() { return createState(); } } };
  const controller = createModelTuningDrawerController({
    state,
    windowRef: dom.window, documentRef: dom.window.document, drawerFactory,
    inventory: { selectField, textField, actionButton },
  });

  await controller.open('gemma3:latest');
  const host = dom.window.document.getElementById('modelTuningDrawer');
  assert.match(host.textContent, /Jenny can't verify this model's engine yet, so tuning is paused\./);
  assert.ok(host.querySelector('#modelTuningContextLength'));
  assert.ok(Array.from(host.querySelectorAll('input, select')).every((field) => field.disabled));
  assert.equal(host.querySelector('[data-action="save-model-tuning"]').disabled, true);
  assert.equal(host.querySelector('[data-action="reset-model-tuning"]').disabled, true);

  state.modelList.data.push({ id: 'gemma3:latest', engine_type: 'ollama' });
  host.querySelector('[data-action="recheck-model-tuning-engine"]').click();

  assert.doesNotMatch(host.textContent, /tuning is paused/);
  assert.ok(Array.from(host.querySelectorAll('input, select')).every((field) => !field.disabled));
  assert.equal(host.querySelector('[data-action="save-model-tuning"]').disabled, true);
  assert.equal(host.querySelector('[data-action="reset-model-tuning"]').disabled, false);
  const temperature = host.querySelector('[data-model-tuning-field="temperature"]');
  temperature.value = '0.7';
  temperature.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(host.querySelector('[data-action="save-model-tuning"]').disabled, false);
  controller.dispose();
});

test('generation-only save omits unchanged ratio and context length', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
  const calls = [];
  dom.window.jennyShell = { modelTuning: {
    async getState() { return createState(); },
    async update(payload) { calls.push(payload); return { status: 'applied', state: createState() }; },
  } };
  const controller = createModelTuningDrawerController({
    state: { status: { model: 'gemma3:latest', engine: 'ollama' } },
    windowRef: dom.window, documentRef: dom.window.document, drawerFactory,
    inventory: { selectField, textField, actionButton },
  });

  await controller.open('gemma3:latest');
  const host = dom.window.document.getElementById('modelTuningDrawer');
  const temperature = host.querySelector('#modelTuningTemperature');
  temperature.value = '0.4';
  temperature.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  host.querySelector('[data-action="save-model-tuning"]').click();
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].generationProfile.temperature, 0.4);
  assert.equal(Object.hasOwn(calls[0], 'ratio'), false);
  assert.equal(Object.hasOwn(calls[0], 'contextLength'), false);
  controller.dispose();
});

test('ratio-changed save includes ratio without unchanged context length', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
  const calls = [];
  dom.window.jennyShell = { modelTuning: {
    async getState() { return createState(); },
    async update(payload) { calls.push(payload); return { status: 'applied', state: createState() }; },
  } };
  const controller = createModelTuningDrawerController({
    state: { status: { model: 'gemma3:latest', engine: 'ollama' } },
    windowRef: dom.window, documentRef: dom.window.document, drawerFactory,
    inventory: { selectField, textField, actionButton },
  });

  await controller.open('gemma3:latest');
  const host = dom.window.document.getElementById('modelTuningDrawer');
  const ratio = host.querySelector('#modelTuningRatio');
  // Summarize at is a percentage field over the stored ratio.
  assert.equal(ratio.value, '80');
  ratio.value = '70';
  ratio.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  host.querySelector('[data-action="save-model-tuning"]').click();
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { modelId: 'gemma3:latest', ratio: 0.7 }, 'the ratio alone: no profile, so it is set live (row 206 C26)');
  controller.dispose();
});

test('close fences delayed hydration and preserves the original focus target', async () => {
  const dom = new JSDOM('<!doctype html><body><button id="return">Tune</button></body>', { url: 'http://localhost/' });
  const request = deferred();
  dom.window.jennyShell = { modelTuning: { getState: () => request.promise } };
  const returnButton = dom.window.document.getElementById('return');
  returnButton.focus();
  const controller = createModelTuningDrawerController({
    windowRef: dom.window, documentRef: dom.window.document, drawerFactory,
    inventory: { selectField, textField, actionButton },
  });
  const openPromise = controller.open('gemma3:latest', returnButton);
  controller.close();
  request.resolve(createState());
  assert.equal(await openPromise, false);
  assert.equal(dom.window.document.getElementById('modelTuningDrawer').hidden, true);
  assert.equal(dom.window.document.activeElement, returnButton);
  controller.dispose();
});

test('a delayed apply cannot report an old model result on a newly selected model', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
  const updateRequest = deferred();
  dom.window.jennyShell = { modelTuning: {
    async getState() { return createState(); },
    update: () => updateRequest.promise,
  } };
  const controller = createModelTuningDrawerController({
    windowRef: dom.window, documentRef: dom.window.document, drawerFactory,
    inventory: { selectField, textField, actionButton },
  });
  await controller.open('gemma3:latest');
  const temperature = dom.window.document.querySelector('[data-model-tuning-field="temperature"]');
  temperature.value = '0.7';
  temperature.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  dom.window.document.querySelector('[data-action="save-model-tuning"]').click();
  await controller.open('other-model:latest');
  updateRequest.resolve({
    status: 'rejected', reason: '<img src=x onerror=alert(1)>', state: createState(),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const host = dom.window.document.getElementById('modelTuningDrawer');
  assert.match(host.textContent, /Tune other-model:latest/);
  assert.doesNotMatch(host.innerHTML, /<img/);
  assert.doesNotMatch(host.textContent, /Not applied/);
  controller.dispose();
});

test('drawer renders grouped bounded controls and tracks dirty fields without moving focus', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
  const state = {
    ...createState(),
    generationProfileBounds: {
      temperature: { min: 0.2, max: 1.8, integer: false },
      topP: { min: 0, max: 1, integer: false },
      topK: { min: 1, max: 99, integer: true },
      minP: { min: 0.05, max: 0.9, integer: false },
      repetitionPenalty: { min: 0.5, max: 1.5, integer: false },
      presencePenalty: { min: -1, max: 1, integer: false },
      maxOutputTokens: { min: 32, max: 4096, integer: true },
    },
  };
  dom.window.jennyShell = { modelTuning: { async getState() { return state; } } };
  const controller = createModelTuningDrawerController({
    state: { modelList: { data: [{ id: 'gemma3:latest', engine_type: 'ollama' }] } },
    windowRef: dom.window, documentRef: dom.window.document, drawerFactory,
    inventory: { selectField, textField, actionButton },
  });

  await controller.open('gemma3:latest', null, { displayName: 'Gemma 3' });
  const host = dom.window.document.getElementById('modelTuningDrawer');
  assert.deepEqual(
    Array.from(host.querySelectorAll('.model-tuning-section-title'), (node) => node.textContent),
    ['Memory', 'Replies']
  );
  assert.equal(host.querySelector('#modelTuningDrawerTitle').textContent, 'Tune Gemma 3');
  // One-line title: the full name is its tooltip. No Engine section, so one line names the engine.
  assert.equal(host.querySelector('#modelTuningDrawerTitle').getAttribute('data-tooltip'), 'Gemma 3');
  assert.equal(host.querySelector('.model-tuning-drawer-subtitle').textContent, 'Runs on Ollama.');
  // Temperature and Maximum output stay visible; the rest fold under Advanced sampling (closed: nothing set).
  const fold = host.querySelector('[data-model-tuning-fold]');
  assert.equal(fold.open, false);
  assert.deepEqual(Array.from(fold.querySelectorAll('[data-model-tuning-row]'), (row) => row.dataset.modelTuningRow),
    ['topP', 'topK', 'minP', 'repetitionPenalty', 'presencePenalty']);

  const expectedBounds = {
    temperature: ['0.2', '1.8', '0.01'],
    topP: ['0', '1', '0.01'],
    topK: ['1', '99', '1'],
    minP: ['0.05', '0.9', '0.01'],
    repetitionPenalty: ['0.5', '1.5', '0.01'],
    presencePenalty: ['-1', '1', '0.01'],
    // Integer fields step by 1: a numeric input takes its step base from min,
    // so any wider step would make round values (4096) step-mismatched.
    maxOutputTokens: ['32', '4096', '1'],
  };
  Object.entries(expectedBounds).forEach(([field, expected]) => {
    const input = host.querySelector(`[data-model-tuning-field="${field}"]`);
    assert.deepEqual([input.min, input.max, input.step], expected);
  });
  assert.equal(host.querySelector('#modelTuningRatio').min, '10');
  assert.equal(host.querySelector('#modelTuningRatio').max, '99');
  assert.equal(host.querySelector('#modelTuningRatio').step, '1');
  // Each row explains itself; the label's tooltip carries the hydrated bounds.
  const temperatureRow = host.querySelector('[data-model-tuning-row="temperature"]');
  assert.match(temperatureRow.querySelector('.model-tuning-row-desc').textContent, /focused and repeatable/);
  assert.match(temperatureRow.querySelector('.model-tuning-row-label').getAttribute('data-tooltip'), /Range 0\.2–1\.8\.$/);
  assert.equal(temperatureRow.querySelector('.model-tuning-row-range'), null);

  const applyButton = host.querySelector('[data-action="save-model-tuning"]');
  assert.equal(applyButton.textContent, 'No changes');
  assert.equal(applyButton.disabled, true);
  const temperature = host.querySelector('[data-model-tuning-field="temperature"]');
  temperature.focus();
  const focused = dom.window.document.activeElement;
  temperature.value = '0.7';
  temperature.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(applyButton.textContent, 'Apply 1 change');
  assert.equal(applyButton.disabled, false);
  assert.equal(temperatureRow.querySelector('[data-model-tuning-changed]').hidden, false);
  assert.equal(host.querySelector('[data-model-tuning-row="topP"] [data-model-tuning-changed]').hidden, true);
  assert.equal(host.querySelector('[data-action="discard-model-tuning"]').hidden, false);
  assert.equal(dom.window.document.activeElement, focused);
  controller.dispose();
});

test('close fences delayed hydration and preserves the original focus target', async () => {
  const dom = new JSDOM('<!doctype html><body><button id="return">Tune</button></body>', { url: 'http://localhost/' });
  const request = deferred();
  dom.window.jennyShell = { modelTuning: { getState: () => request.promise } };
  const returnButton = dom.window.document.getElementById('return');
  returnButton.focus();
  const controller = createModelTuningDrawerController({
    windowRef: dom.window, documentRef: dom.window.document, drawerFactory,
    inventory: { selectField, textField, actionButton },
  });
  const openPromise = controller.open('gemma3:latest', returnButton);
  controller.close();
  request.resolve(createState());
  assert.equal(await openPromise, false);
  assert.equal(dom.window.document.getElementById('modelTuningDrawer').hidden, true);
  assert.equal(dom.window.document.activeElement, returnButton);
  controller.dispose();
});

test('a delayed apply cannot report an old model result on a newly selected model', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
  const updateRequest = deferred();
  dom.window.jennyShell = { modelTuning: {
    async getState() { return createState(); },
    update: () => updateRequest.promise,
  } };
  const controller = createModelTuningDrawerController({
    windowRef: dom.window, documentRef: dom.window.document, drawerFactory,
    inventory: { selectField, textField, actionButton },
  });
  await controller.open('gemma3:latest');
  const temperature = dom.window.document.querySelector('[data-model-tuning-field="temperature"]');
  temperature.value = '0.7';
  temperature.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  dom.window.document.querySelector('[data-action="save-model-tuning"]').click();
  await controller.open('other-model:latest');
  updateRequest.resolve({
    status: 'rejected', reason: '<img src=x onerror=alert(1)>', state: createState(),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const host = dom.window.document.getElementById('modelTuningDrawer');
  assert.match(host.textContent, /Tune other-model:latest/);
  assert.doesNotMatch(host.innerHTML, /<img/);
  assert.doesNotMatch(host.textContent, /Not applied/);
  controller.dispose();
});

test('after a failed load the applied line names Retry, the button the row shows', () => {
  const { createTuningRestart } = require('../renderer/shell/renderer-model-tuning-drawer-apply');
  const line = (backend) => createTuningRestart({ s: { activeModelId: 'gemma3:latest' }, shellState: { backend } }).appliedPressUseText();
  const failed = (model, cause) => ({ phase: 'model_unavailable', model_lifecycle: { failure: { cause, model } } });
  assert.match(line(failed('gemma3', 'timeout')), /Press Retry on this model/);
  assert.match(line(failed('other:latest', 'timeout')), /Press Load on this model/);
  assert.match(line(failed('gemma3:latest', 'out_of_memory')), /Press Load on this model/, 'that row offers a smaller window, not Retry');
  assert.match(line({ phase: 'ready' }), /Press Load on this model/);
});
