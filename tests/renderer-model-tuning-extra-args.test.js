'use strict';

// Row 205 S5b: Tune > Engine > "Extra arguments". The row is one more change
// in the drawer: main's answer shows under the box, a refusal holds Apply, and
// a changed list is saved only as main's confirm call returned it.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const drawerFactory = require('../renderer/inventory/drawer');
const selectField = require('../renderer/inventory/select-field');
const textField = require('../renderer/inventory/text-field');
const actionButton = require('../renderer/inventory/action-button');
const segmentedControl = require('../renderer/inventory/segmented-control');
const toggleSwitch = require('../renderer/inventory/toggle-switch');
const { createModelTuningDrawerController } = require('../renderer/shell/renderer-model-tuning-drawer');
const engineUtils = require('../renderer/shell/renderer-model-tuning-engine-utils');
const { parseExtraArgsText, extraArgsOwnDrafting } = require('../services/llama-server-extra-args');

const MODEL = 'gemma3:latest';
const KEY = 'gemma3-latest';
const MODEL_PATH = 'G:\\models\\gemma3-latest\\gemma3.gguf';

function flush(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The real rule answers, as main would; `accept` is the dialog's answer.
function createHarness({ extraArgs, engine = 'llama-server', accept = true, bridge = true, takeArgs = true } = {}) {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
  const calls = [];
  const entry = { engine, tag: MODEL, modelPath: MODEL_PATH, mtp: { mode: 'off' }, ...(extraArgs ? { extraArgs } : {}) };
  const settings = {
    localEngines: { openaiCompatible: { managed: { enabled: true, perModel: { [KEY]: entry } } } },
    accelerationCatalog: { defaults: { vramHeadroomMb: 2048 }, families: [{ family: 'gemma3', matchPrefixes: ['gemma3'], mtp: 'yes', vramHeadroomMb: 512 }] },
  };
  const state = {
    features: { featureFlags: { llama_server_acceleration: true } },
    modelList: { data: [{ id: MODEL, engine_type: 'ollama' }] },
  };
  dom.window.jennyShell = {
    modelTuning: {
      async getState() { return { contextLengthSteps: [4096], contextLengthByModel: {}, ratioByModel: {}, generationProfilesByModel: {} }; },
      async update(payload) { calls.push(['tuning', payload]); return { status: 'applied', state: {} }; },
    },
    engines: {
      async getSettings() { return settings; },
      async updateSettings(payload) {
        calls.push(['engine', payload]);
        const sent = payload.managed.perModel[KEY];
        // Main keeps the saved list when the entry names none, and may refuse a new one.
        const kept = Object.hasOwn(sent, 'extraArgs') && takeArgs ? sent.extraArgs : (entry.extraArgs || []);
        const { extraArgs: _dropped, ...rest } = sent;
        const saved = kept.length ? { ...rest, extraArgs: kept } : rest;
        return { ok: true, localEngines: { openaiCompatible: { managed: { enabled: true, perModel: { [KEY]: saved } } } } };
      },
    },
    llamaServer: {
      async listLocalGgufs() { return { ok: true, entries: [{ tag: MODEL, dir: 'G:\\models\\gemma3-latest', mainGguf: 'gemma3.gguf', drafterGguf: 'mtp-gemma3.gguf', source: 'library', sizeBytes: 1 }] }; },
      async getStatus() { return { ok: true, state: 'stopped' }; },
      chooseGguf: async () => ({ ok: true, path: '' }),
      ...(bridge ? {
        async extraArgs(payload) {
          calls.push(['extraArgs', payload]);
          const parsed = parseExtraArgsText(payload.text);
          if (!parsed.ok) return { ok: false, reason: parsed.reason, ...(parsed.flag ? { flag: parsed.flag } : {}) };
          return {
            ok: true, args: parsed.args, ownsPlacement: parsed.args.includes('-ngl'),
            ownsDrafting: extraArgsOwnDrafting(parsed.args), confirmed: payload.confirm === true && await accept,
          };
        },
      } : {}),
    },
  };
  const controller = createModelTuningDrawerController({
    state, windowRef: dom.window, documentRef: dom.window.document, drawerFactory,
    inventory: { selectField, textField, actionButton, segmentedControl, toggleSwitch },
  });
  const host = () => dom.window.document.getElementById('modelTuningDrawer');
  const row = () => host().querySelector('[data-model-tuning-row="extraArgs"]');
  const type = async (text) => {
    const input = row().querySelector('#modelTuningExtraArgs');
    input.value = text;
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await flush(300);
  };
  const apply = async () => { host().querySelector('[data-action="save-model-tuning"]').click(); await flush(20); };
  const saveButton = () => host().querySelector('[data-action="save-model-tuning"]');
  const note = () => row().querySelector('[data-model-tuning-note]');
  return { dom, calls, controller, host, row, type, apply, saveButton, note };
}

test('the saved list shows as one line, and an untouched drawer has no change', async () => {
  assert.equal(engineUtils.formatExtraArgs(['--a', 'b c', 'd"e f', 'plain']), '--a "b c" \'d"e f\' plain');
  assert.deepEqual(parseExtraArgsText(engineUtils.formatExtraArgs(['--a', 'g"h\'i j'])).args, ['--a', 'g"h\'i j']);
  const h = createHarness({ extraArgs: ['-ngl', '20', '--chat-template-file', 'C:\\My Models\\t.jinja'] });
  await h.controller.open(MODEL);
  await flush(10);
  assert.equal(h.row().hidden, false);
  assert.equal(h.row().querySelector('#modelTuningExtraArgs').value, '-ngl 20 --chat-template-file "C:\\My Models\\t.jinja"');
  assert.equal(h.saveButton().textContent, 'No changes');
  assert.match(h.note().textContent, /memory plan is off for this model/);
  assert.equal(h.note().dataset.tone, 'warn');
  h.controller.dispose();

  const bare = createHarness({ bridge: false });
  await bare.controller.open(MODEL);
  assert.equal(bare.row().hidden, true, 'no bridge: the row stays hidden');
  bare.controller.dispose();
});

test('a refused option names itself, holds Apply, and clears when fixed', async () => {
  const h = createHarness();
  await h.controller.open(MODEL);
  await h.type('--port 9000');
  assert.equal(h.note().textContent, 'Jenny sets --port itself, so it cannot go here.');
  assert.equal(h.note().dataset.invalid, 'true');
  assert.equal(h.saveButton().disabled, true);
  assert.equal(h.host().querySelector('.model-tuning-drawer-status').textContent, 'Fix Extra arguments to apply.');
  await h.type('--hf-repo a/b');
  assert.match(h.note().textContent, /^--hf-repo downloads or writes a file/);
  await h.type('--lazy-mode on');
  assert.equal(h.note().textContent, '');
  assert.equal(h.note().dataset.invalid, 'false');
  assert.equal(h.saveButton().disabled, false);
  assert.equal(h.saveButton().textContent, 'Apply 1 change');
  assert.equal(h.host().querySelector('.model-tuning-drawer-status').textContent, '');
  assert.equal(h.row().querySelector('[data-model-tuning-changed]').hidden, false);
  h.controller.dispose();
});

test('Apply asks main to confirm, then saves the list main returned', async () => {
  const h = createHarness();
  await h.controller.open(MODEL);
  await h.type('--load-mode mmap  --lazy-mode on');
  await h.apply();
  const confirm = h.calls.find((call) => call[0] === 'extraArgs' && call[1].confirm);
  assert.deepEqual(confirm[1], { modelTag: MODEL, text: '--load-mode mmap  --lazy-mode on', confirm: true });
  const write = h.calls.find((call) => call[0] === 'engine');
  assert.deepEqual(write[1].managed.perModel[KEY].extraArgs, ['--load-mode', 'mmap', '--lazy-mode', 'on']);
  assert.equal(h.calls.some((call) => call[0] === 'tuning'), false);
  assert.equal(h.row().querySelector('#modelTuningExtraArgs').value, '--load-mode mmap --lazy-mode on', 'reseeded from the saved list');
  assert.equal(h.saveButton().textContent, 'No changes');
  h.controller.dispose();
});

test('a second Apply while the dialog is open opens no second dialog', async () => {
  let answer;
  const h = createHarness({ accept: new Promise((resolve) => { answer = resolve; }) });
  await h.controller.open(MODEL);
  await h.type('--lazy-mode on');
  await h.apply();
  await h.apply();
  assert.equal(h.calls.filter((call) => call[0] === 'extraArgs' && call[1].confirm).length, 1);
  answer(true);
  await flush(20);
  assert.equal(h.calls.filter((call) => call[0] === 'engine').length, 1);
  h.controller.dispose();
});

test('Cancel in the dialog saves nothing and keeps the text; a list main did not take is reported', async () => {
  const cancelled = createHarness({ accept: false });
  await cancelled.controller.open(MODEL);
  await cancelled.type('--lazy-mode on');
  await cancelled.apply();
  assert.equal(cancelled.calls.some((call) => call[0] === 'engine'), false);
  assert.equal(cancelled.row().querySelector('#modelTuningExtraArgs').value, '--lazy-mode on');
  assert.equal(cancelled.saveButton().textContent, 'Apply 1 change');
  cancelled.controller.dispose();

  const refused = createHarness({ takeArgs: false });
  await refused.controller.open(MODEL);
  await refused.type('--lazy-mode on');
  await refused.apply();
  assert.match(refused.host().textContent, /Could not update the engine settings\./);
  refused.controller.dispose();
});

test('another change leaves the saved list to main; clearing the box sends an empty list', async () => {
  const h = createHarness({ extraArgs: ['--lazy-mode', 'on'] });
  await h.controller.open(MODEL);
  await flush(10);
  h.host().querySelector('[data-inv-toggle="modelTuningMtp"]')
    .dispatchEvent(new h.dom.window.CustomEvent('inv-toggle-change', { bubbles: true, detail: { id: 'modelTuningMtp', checked: true } }));
  await h.apply();
  const first = h.calls.find((call) => call[0] === 'engine')[1].managed.perModel[KEY];
  assert.equal(Object.hasOwn(first, 'extraArgs'), false, 'not sent: main keeps the saved list');
  assert.equal(h.calls.some((call) => call[0] === 'extraArgs' && call[1].confirm), false, 'no dialog for an unchanged list');
  assert.equal(h.row().querySelector('#modelTuningExtraArgs').value, '--lazy-mode on');

  await h.type('');
  await h.apply();
  const cleared = h.calls.filter((call) => call[0] === 'engine').pop()[1].managed.perModel[KEY];
  assert.deepEqual(cleared.extraArgs, []);
  assert.equal(h.row().querySelector('#modelTuningExtraArgs').value, '');
  h.controller.dispose();
});

test('typed drafting options grey the multi-token switch; under Ollama the box is greyed with the reason', async () => {
  const h = createHarness();
  await h.controller.open(MODEL);
  const mtp = () => h.host().querySelector('[data-inv-toggle="modelTuningMtp"]');
  const mtpNote = () => h.host().querySelector('[data-model-tuning-row="mtp"] [data-model-tuning-note]');
  const before = mtpNote().textContent;
  await h.type('--spec-type none');
  assert.equal(mtp().disabled, true);
  assert.equal(mtpNote().textContent, 'Set by Extra arguments below.');
  await h.type('--lazy-mode on');
  assert.equal(mtp().disabled, false);
  assert.equal(mtpNote().textContent, before);

  h.host().querySelector('[data-inv-segmented="modelTuningEngine"]')
    .dispatchEvent(new h.dom.window.CustomEvent('inv-segmented-change', { bubbles: true, detail: { id: 'modelTuningEngine', value: 'ollama' } }));
  assert.equal(h.row().hidden, false, 'greyed, not hidden');
  assert.equal(h.row().querySelector('#modelTuningExtraArgs').disabled, true);
  assert.equal(h.note().textContent, 'Only llama-server takes extra arguments. They are kept for when you switch back.');
  assert.equal(h.row().querySelector('#modelTuningExtraArgs').value, '--lazy-mode on');
  // The typed text is not a change while Ollama is selected: Apply saves the engine alone, with no dialog.
  assert.equal(h.saveButton().textContent, 'Apply 1 change');
  await h.apply();
  assert.equal(h.calls.some((call) => call[0] === 'extraArgs' && call[1].confirm), false);
  const sent = h.calls.find((call) => call[0] === 'engine')[1].managed.perModel[KEY];
  assert.equal(sent.engine, 'ollama');
  assert.equal(Object.hasOwn(sent, 'extraArgs'), false);
  h.controller.dispose();
});
