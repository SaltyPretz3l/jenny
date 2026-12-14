'use strict';

// Tune drawer rows (renderer/shell/renderer-model-tuning-rows.js) and the
// drawer behaviors built on them: plain-language rows with tooltips, a custom
// context window, Summarize at as a percentage, per-row revert, Discard, a
// Reset that fills the draft, and the Advanced sampling fold.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const drawerFactory = require('../renderer/inventory/drawer');
const selectField = require('../renderer/inventory/select-field');
const textField = require('../renderer/inventory/text-field');
const actionButton = require('../renderer/inventory/action-button');
const rows = require('../renderer/shell/renderer-model-tuning-rows');
const { createModelTuningDrawerController } = require('../renderer/shell/renderer-model-tuning-drawer');
const compaction = require('../services/shell-config-compaction-tuning');

const MODEL = 'gemma3:latest';
const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

function harness(t, saved = {}) {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
  const calls = [];
  let state = {
    contextLengthSteps: [4096, 8192, 32768],
    contextLengthBounds: { min: 2048, max: 262144 },
    contextLengthByModel: { [MODEL]: 4096 },
    ratioByModel: { [MODEL]: 0.8 },
    ratioBounds: { min: 0.1, max: 0.99 },
    generationProfilesByModel: { [MODEL]: { temperature: 0.6 } },
    ...saved,
  };
  dom.window.jennyShell = { modelTuning: {
    async getState() { return state; },
    async update(payload) {
      calls.push(payload);
      state = {
        ...state,
        contextLengthByModel: Object.hasOwn(payload, 'contextLength')
          ? (payload.contextLength == null ? {} : { [MODEL]: payload.contextLength }) : state.contextLengthByModel,
        ratioByModel: Object.hasOwn(payload, 'ratio')
          ? (payload.ratio == null ? {} : { [MODEL]: payload.ratio }) : state.ratioByModel,
        generationProfilesByModel: Object.keys(payload.generationProfile || {}).length
          ? { [MODEL]: payload.generationProfile } : {},
      };
      return { status: 'applied', state };
    },
  } };
  const controller = createModelTuningDrawerController({
    state: { modelList: { data: [{ id: MODEL, engine_type: 'ollama' }] } },
    windowRef: dom.window, documentRef: dom.window.document, drawerFactory,
    inventory: { selectField, textField, actionButton },
  });
  t.after(() => controller.dispose());
  const host = () => dom.window.document.getElementById('modelTuningDrawer');
  const q = (selector) => host().querySelector(selector);
  const set = (selector, value, type = 'input') => {
    const node = q(selector);
    node.value = value;
    node.dispatchEvent(new dom.window.Event(type, { bubbles: true }));
    return node;
  };
  const applyLabel = () => q('[data-action="save-model-tuning"]').textContent;
  return { dom, calls, controller, host, q, set, applyLabel, open: () => controller.open(MODEL) };
}

test('every field has a label, a one-line description and a tooltip with the live bounds', () => {
  for (const key of ['contextLength', 'ratio', 'temperature', 'maxOutputTokens', ...rows.ADVANCED_KEYS]) {
    const copy = rows.fieldCopy(key, { min: 1, max: 7 });
    assert.ok(copy.label && copy.desc && copy.tip, key);
    assert.match(copy.tip, /\b1\b.*\b7\b/, `${key} names its bounds`);
  }
});

test('the defaults the rows name match their owners', () => {
  const configModels = fs.readFileSync(path.join(__dirname, '..', 'sidecar', 'ai', 'config_models.py'), 'utf8');
  assert.equal(Number(/^AUTO_COMPACT_RATIO_DEFAULT = ([\d.]+)$/m.exec(configModels)[1]), rows.RATIO_DEFAULT);
  assert.deepEqual(rows.CONTEXT_BOUNDS, { min: compaction.CONTEXT_LENGTH_MIN, max: compaction.CONTEXT_LENGTH_MAX });
  const configSections = fs.readFileSync(path.join(__dirname, '..', 'sidecar', 'ai', 'config_sections.py'), 'utf8');
  const overrideCap = /"context_length_override"\),[\s\S]*?max_value=([\d_]+)/.exec(configSections)[1];
  assert.equal(Number(overrideCap.replaceAll('_', '')), compaction.CONTEXT_LENGTH_MAX, 'the sidecar accepts every custom size');
});

test('Custom… takes any whole number of tokens in bounds and saves it', async (t) => {
  const h = harness(t);
  await h.open();
  const wrap = h.q('[data-model-tuning-context-custom]');
  assert.equal(wrap.hidden, true, 'a preset keeps the token field hidden');
  assert.ok([...h.q('#modelTuningContextLength').options].some((option) => option.value === 'custom'));

  h.set('#modelTuningContextLength', 'custom', 'change');
  assert.equal(wrap.hidden, false);
  assert.equal(h.q('#modelTuningContextCustom').value, '4096', 'seeded with the saved size');
  assert.equal(h.applyLabel(), 'No changes', 'the same size is no change');

  h.set('#modelTuningContextCustom', '1000');
  assert.equal(h.q('[data-action="save-model-tuning"]').disabled, true);
  assert.equal(h.q('[data-model-tuning-row="contextLength"] [data-model-tuning-note]').textContent,
    'Enter a whole number of tokens from 2,048 to 262,144.');

  h.set('#modelTuningContextCustom', '200000');
  assert.equal(h.applyLabel(), 'Apply 1 change');
  assert.equal(h.q('[data-model-tuning-row="contextLength"] [data-model-tuning-note]').textContent, '');
  h.q('[data-action="save-model-tuning"]').click();
  await flush();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].contextLength, 200000);
  assert.equal(Object.hasOwn(h.calls[0], 'ratio'), false, 'an unchanged ratio is not sent');
  // Re-rendered from the saved state: a non-preset size reopens on Custom.
  assert.equal(h.q('#modelTuningContextLength').value, 'custom');
  assert.equal(h.q('#modelTuningContextCustom').value, '200000');
  assert.equal(h.q('[data-model-tuning-context-custom]').hidden, false);
  assert.equal(h.applyLabel(), 'No changes');

  h.set('#modelTuningContextLength', '8192', 'change');
  assert.equal(h.q('[data-model-tuning-context-custom]').hidden, true, 'a preset hides the token field again');
  assert.equal(h.applyLabel(), 'Apply 1 change');
});

test('Summarize at reads and writes a percentage over the stored ratio', async (t) => {
  const h = harness(t, { ratioByModel: { [MODEL]: 0.855 } });
  await h.open();
  const ratio = h.q('#modelTuningRatio');
  assert.equal(ratio.value, '86');
  assert.equal(h.applyLabel(), 'No changes', 'a stored ratio that rounds to the shown percent is clean');
  assert.equal(ratio.placeholder, 'Default (90%)');
  h.set('#modelTuningRatio', '75');
  h.q('[data-action="save-model-tuning"]').click();
  await flush();
  assert.equal(h.calls[0].ratio, 0.75);
});

test('a fractional percent saves as the whole percent the field will show', async (t) => {
  const h = harness(t);
  await h.open();
  h.set('#modelTuningRatio', '85.5');
  h.q('[data-action="save-model-tuning"]').click();
  await flush();
  assert.equal(h.calls[0].ratio, 0.86);
});

test('while an apply is in flight, Discard and the revert buttons are locked', async (t) => {
  const h = harness(t, { generationProfilesByModel: { [MODEL]: { temperature: 0.6, topK: 40 } } });
  let release;
  const realUpdate = h.dom.window.jennyShell.modelTuning.update;
  h.dom.window.jennyShell.modelTuning.update = (payload) => new Promise((resolve) => {
    release = () => resolve(realUpdate(payload));
  });
  await h.open();
  h.set('#modelTuningTemperature', '0.7');
  h.q('[data-action="save-model-tuning"]').click();
  await flush();
  assert.equal(h.q('[data-action="discard-model-tuning"]').disabled, true);
  const revert = h.q('[data-model-tuning-row="topK"] [data-model-tuning-revert]');
  assert.equal(revert.disabled, true);
  revert.dispatchEvent(new h.dom.window.Event('click', { bubbles: true }));
  assert.equal(h.q('#modelTuningTopK').value, '40', 'a locked revert clears nothing');
  release();
  await flush();
  assert.equal(h.q('[data-model-tuning-row="topK"] [data-model-tuning-revert]').disabled, false);
});

test('revert clears one field to its default; Discard throws every edit away', async (t) => {
  const h = harness(t);
  await h.open();
  const row = h.q('[data-model-tuning-row="temperature"]');
  const revert = row.querySelector('[data-model-tuning-revert]');
  assert.equal(revert.hidden, false, 'a saved value can be cleared');
  assert.equal(revert.getAttribute('aria-label'), 'Clear Temperature to use the default');
  assert.equal(h.q('[data-model-tuning-row="topP"] [data-model-tuning-revert]').hidden, true, 'nothing to clear');
  revert.click();
  assert.equal(h.q('#modelTuningTemperature').value, '');
  assert.equal(row.querySelector('[data-model-tuning-changed]').hidden, false);
  assert.equal(revert.hidden, true);
  assert.equal(h.applyLabel(), 'Apply 1 change');

  h.set('#modelTuningTopK', '40');
  const discard = h.q('[data-action="discard-model-tuning"]');
  assert.equal(discard.hidden, false);
  discard.click();
  assert.equal(h.q('#modelTuningTemperature').value, '0.6');
  assert.equal(h.q('#modelTuningTopK').value, '');
  assert.equal(h.applyLabel(), 'No changes');
  assert.equal(h.q('[data-action="discard-model-tuning"]').hidden, true);
  assert.equal(h.calls.length, 0, 'Discard never writes');
});

test('Reset fills the draft and Apply commits it; with nothing saved it is disabled', async (t) => {
  const h = harness(t);
  await h.open();
  h.q('[data-action="reset-model-tuning"]').click();
  assert.equal(h.calls.length, 0, 'Reset alone writes nothing');
  assert.equal(h.q('#modelTuningTemperature').value, '');
  assert.equal(h.q('#modelTuningRatio').value, '');
  assert.equal(h.q('#modelTuningContextLength').value, '');
  assert.equal(h.applyLabel(), 'Apply 3 changes');
  h.q('[data-action="save-model-tuning"]').click();
  await flush();
  assert.deepEqual(h.calls[0], { modelId: MODEL, generationProfile: {}, ratio: null, contextLength: null });
  assert.equal(h.q('[data-action="reset-model-tuning"]').disabled, true, 'nothing left to reset');
});

test('the Advanced sampling fold opens for saved values and keeps the user\'s choice across re-renders', async (t) => {
  const h = harness(t, { generationProfilesByModel: { [MODEL]: { topK: 40, minP: 0.05 } } });
  await h.open();
  const fold = () => h.q('[data-model-tuning-fold]');
  assert.equal(fold().open, true);
  assert.equal(fold().querySelector('.model-tuning-fold-count').textContent, '2 set');
  fold().open = false;
  h.set('#modelTuningTemperature', '0.5');
  h.q('[data-action="save-model-tuning"]').click();
  await flush();
  assert.equal(h.calls.length, 1);
  assert.equal(fold().open, false, 'the Apply re-render keeps it closed');
});

// Row 166 P2 C11: the Tune drawer for an api-provider (Claude through the owner's own key) model.
const API_MODEL = 'api-provider/claude/claude-sonnet-5-5';
const API_BOUNDS = { min: 65536, max: 10000000, default: 200000 };

function apiHarness(t, { compact, limits = { context_length: 1000000 }, modelList = [{ id: API_MODEL, engine_type: 'api-provider' }] } = {}) {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
  const calls = [];
  let state = {
    compactTokensByModel: compact == null ? {} : { [API_MODEL]: compact },
    compactTokensBounds: API_BOUNDS,
    generationProfilesByModel: {},
    ratioByModel: {},
  };
  const previousNotice = globalThis.rendererApiProviderNotice;
  globalThis.rendererApiProviderNotice = {
    getInstance: (id) => (id === 'claude'
      ? { id, label: 'Anthropic', models: [{ id: 'claude-sonnet-5-5', limits }] }
      : null),
    instanceIdOf: (id) => String(id).split('/')[1] || '',
  };
  dom.window.jennyShell = { modelTuning: {
    async getState() { return state; },
    async update(payload) {
      calls.push(payload);
      state = { ...state, compactTokensByModel: payload.compactTokens == null ? {} : { [API_MODEL]: payload.compactTokens } };
      return { status: 'applied', state };
    },
  } };
  const controller = createModelTuningDrawerController({
    state: { modelList: { data: modelList } },
    windowRef: dom.window, documentRef: dom.window.document, drawerFactory,
    inventory: { selectField, textField, actionButton },
  });
  t.after(() => {
    controller.dispose();
    if (previousNotice === undefined) delete globalThis.rendererApiProviderNotice;
    else globalThis.rendererApiProviderNotice = previousNotice;
  });
  const host = () => dom.window.document.getElementById('modelTuningDrawer');
  const q = (selector) => host().querySelector(selector);
  const set = (selector, value, type = 'input') => {
    const node = q(selector);
    node.value = value;
    node.dispatchEvent(new dom.window.Event(type, { bubbles: true }));
    return node;
  };
  return { calls, q, set, host, applyLabel: () => q('[data-action="save-model-tuning"]').textContent, open: () => controller.open(API_MODEL) };
}

test('api-provider Memory: the window is greyed and Summarize at offers tokens, not a percent', async (t) => {
  const h = apiHarness(t);
  await h.open();
  assert.match(h.q('.model-tuning-drawer-subtitle').textContent, /^Runs on Anthropic \(your API key\)\.$/);
  const windowSelect = h.q('#modelTuningApiContext');
  assert.equal(windowSelect.disabled, true);
  assert.equal(windowSelect.options[windowSelect.selectedIndex].textContent, '1M');
  assert.equal(h.q('[data-model-tuning-row="apiContext"] [data-model-tuning-note]').textContent,
    'Set by the provider. Change it with Limits… in Settings › API providers.');
  assert.equal(h.q('#modelTuningRatio'), null, 'the percent row is not shown');
  assert.equal(h.q('#modelTuningContextLength'), null);
  const select = h.q('#modelTuningCompactTokens');
  assert.equal(select.disabled, false);
  assert.deepEqual([...select.options].map((option) => [option.value, option.textContent]), [
    ['', 'Default (200K)'], ['100000', '100K'], ['150000', '150K'], ['400000', '400K'], ['600000', '600K'], ['custom', 'Custom…'],
  ]);
  assert.equal(h.q('[data-model-tuning-row="compactTokens"] .model-tuning-row-desc').textContent,
    'Older turns are summarized once the chat reaches this many tokens.');
  assert.equal(h.q('[data-model-tuning-row="compactTokens"] [data-model-tuning-note]').textContent,
    'Jenny also summarizes at 90% of the window, whichever comes first.');
  assert.match(h.q('[data-model-tuning-row="compactTokens"] .model-tuning-row-label').dataset.tooltip, /65,536 to 10,000,000 tokens, default 200,000\.$/);
  assert.equal(h.applyLabel(), 'No changes');
});

test('api-provider Summarize at: a pinned window shows its ratio point as the default, an unpinned one keeps 200K', async (t) => {
  const defaultOption = (h) => h.q('#modelTuningCompactTokens').options[0].textContent;
  const tooltip = (h) => h.q('[data-model-tuning-row="compactTokens"] .model-tuning-row-label').dataset.tooltip;

  const pinned = apiHarness(t, { limits: { context_length: 350000, sources: { context_length: 'pin' } } });
  await pinned.open();
  assert.equal(defaultOption(pinned), 'Default (90% of 350K \u00b7 315K)');
  assert.match(tooltip(pinned), /default 315,000\.$/);

  const catalog = apiHarness(t, { limits: { context_length: 1000000, sources: { context_length: 'catalog' } } });
  await catalog.open();
  assert.equal(defaultOption(catalog), 'Default (200K)');
  assert.match(tooltip(catalog), /default 200,000\.$/);
});

test('api-provider Replies are greyed under one status line and stay greyed after a render', async (t) => {
  const h = apiHarness(t);
  await h.open();
  const section = [...h.host().querySelectorAll('.model-tuning-section')].find((node) => /Replies/.test(node.textContent));
  assert.equal(section.querySelector('[data-model-tuning-section-status]').textContent,
    'Jenny does not tune these for API models. Maximum output is under Limits… in Settings › API providers.');
  assert.equal(section.querySelectorAll('[data-model-tuning-section-status]').length, 1);
  assert.ok(h.q('[data-model-tuning-fold]'), 'Advanced sampling is still listed');
  const inputs = [...section.querySelectorAll('input')];
  assert.ok(inputs.length >= 7);
  assert.ok(inputs.every((input) => input.disabled), 'every sampling control is disabled');
  h.set('#modelTuningCompactTokens', '100000', 'change');
  h.q('[data-action="save-model-tuning"]').click();
  await flush();
  assert.ok([...h.host().querySelectorAll('.model-tuning-section input')].filter((n) => n.id !== 'modelTuningCompactCustom')
    .every((input) => input.disabled), 'a re-render does not wake them');
  assert.equal(h.q('#modelTuningApiContext').disabled, true);
});

test('api-provider: a preset value picks its option; any other value shows Custom with the number', async (t) => {
  const preset = apiHarness(t, { compact: 150000 });
  await preset.open();
  assert.equal(preset.q('#modelTuningCompactTokens').value, '150000');
  assert.equal(preset.q('[data-model-tuning-compact-custom]').hidden, true);
  assert.equal(preset.applyLabel(), 'No changes');
  const custom = apiHarness(t, { compact: 250000 });
  await custom.open();
  assert.equal(custom.q('#modelTuningCompactTokens').value, 'custom');
  assert.equal(custom.q('[data-model-tuning-compact-custom]').hidden, false);
  assert.equal(custom.q('#modelTuningCompactCustom').value, '250000');
  assert.equal(custom.q('#modelTuningCompactCustom').min, '65536');
  assert.equal(custom.q('#modelTuningCompactCustom').max, '10000000');
});

test('api-provider: an invalid Custom blocks Apply, a valid one sends only modelId and compactTokens', async (t) => {
  const h = apiHarness(t);
  await h.open();
  h.set('#modelTuningCompactTokens', 'custom', 'change');
  assert.equal(h.q('[data-model-tuning-compact-custom]').hidden, false);
  for (const bad of ['', '1000', '20000000', '70000.5']) {
    h.set('#modelTuningCompactCustom', bad);
    assert.equal(h.q('[data-action="save-model-tuning"]').disabled, true, `"${bad}" blocks Apply`);
    assert.equal(h.q('[data-model-tuning-row="compactTokens"] [data-model-tuning-note]').textContent,
      'Enter a whole number of tokens from 65,536 to 10,000,000.');
  }
  h.set('#modelTuningCompactCustom', '250000');
  assert.equal(h.applyLabel(), 'Apply 1 change');
  assert.equal(h.q('[data-model-tuning-row="compactTokens"] [data-model-tuning-changed]').hidden, false);
  assert.equal(h.q('[data-model-tuning-row="compactTokens"] [data-model-tuning-note]').textContent,
    'Jenny also summarizes at 90% of the window, whichever comes first.');
  h.q('[data-action="save-model-tuning"]').click();
  await flush();
  assert.deepEqual(h.calls, [{ modelId: API_MODEL, compactTokens: 250000 }]);
  assert.equal(h.q('.model-tuning-drawer-status').textContent, 'Saved. Applies from the next message.');
  assert.equal(h.q('#modelTuningCompactTokens').value, 'custom', 'the saved value is shown after the render');
});

test('api-provider: Default sends null, the row revert goes back to Default, and Reset clears the point', async (t) => {
  const h = apiHarness(t, { compact: 400000 });
  await h.open();
  assert.equal(h.q('[data-model-tuning-row="compactTokens"] [data-model-tuning-revert]').hidden, false);
  h.q('[data-model-tuning-row="compactTokens"] [data-model-tuning-revert]').click();
  assert.equal(h.q('#modelTuningCompactTokens').value, '');
  assert.equal(h.applyLabel(), 'Apply 1 change');
  h.q('[data-action="save-model-tuning"]').click();
  await flush();
  assert.deepEqual(h.calls[0], { modelId: API_MODEL, compactTokens: null });

  const again = apiHarness(t, { compact: 100000 });
  await again.open();
  assert.equal(again.q('[data-action="reset-model-tuning"]').disabled, false);
  again.q('[data-action="reset-model-tuning"]').click();
  assert.equal(again.q('[data-model-tuning-compact-custom]').hidden, true);
  again.q('[data-action="save-model-tuning"]').click();
  await flush();
  assert.deepEqual(again.calls, [{ modelId: API_MODEL, compactTokens: null }]);
  assert.equal(again.q('[data-action="reset-model-tuning"]').disabled, true, 'nothing left to reset');
});

test('api-provider: the drawer knows the engine from the model id when the list does not say', async (t) => {
  const h = apiHarness(t, { modelList: [] });
  await h.open();
  assert.ok(h.q('#modelTuningCompactTokens'));
  assert.equal(h.q('.model-tuning-drawer-copy'), null);
});
