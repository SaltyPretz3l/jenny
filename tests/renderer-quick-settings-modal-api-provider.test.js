'use strict';

// new-test-file: tests/renderer-quick-settings-modal.test.js is 733 lines and may not grow (line-count ratchet).

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createQuickSettingsModal } = require('../renderer/shell/renderer-quick-settings-modal.js');
const selectField = require('../renderer/inventory/select-field.js');
const toggleSwitchModule = require('../renderer/inventory/toggle-switch.js');
const segmentedControl = require('../renderer/inventory/segmented-control.js');
const actionButton = require('../renderer/inventory/action-button.js');
const appearanceUtils = require('../renderer/shared/appearance-utils.js');
const chatZoomUtils = require('../renderer/chat/chat-zoom-utils.js');
const statusChipUtils = require('../renderer/shell/renderer-status-chip-utils.js');

const toggleSwitch = toggleSwitchModule.toggleSwitch;
Object.assign(toggleSwitch, {
  setChecked: toggleSwitchModule.setChecked, toggle: toggleSwitchModule.toggle, initToggleHandlers: toggleSwitchModule.initToggleHandlers,
});

const adapter = (value) => ({ read: () => value, write: async (next) => next });

function open(engineType) {
  const documentRef = new JSDOM('<!DOCTYPE html><html><body></body></html>').window.document;
  toggleSwitchModule.initToggleHandlers(documentRef);
  segmentedControl.initSegmentedHandlers(documentRef);
  const tuned = [];
  documentRef.defaultView.jennyShell = { compaction: { getTuning: async () => ({ ratioByModel: {}, contextLengthByModel: {}, contextLengthSteps: [4096], customPrompt: '' }) } };
  const controller = createQuickSettingsModal({
    documentRef,
    windowRef: documentRef.defaultView,
    overlayManager: { open: () => true, close: () => true },
    state: {
      modelList: { data: [{ id: 'api-provider/anthropic/claude-x', available: true, engine_type: engineType }] },
      offline: { resolved: false, mode: 'disabled', localChatReady: false, summary: '', unavailableReason: '' },
      ui: { activeSettingsSection: 'models' },
    },
    adapters: { appearance: adapter({ paletteId: 'midnight', fontScaleId: 'default' }), zoom: adapter(100), offline: adapter({ mode: 'disabled', preferredLocalModel: '' }) },
    runtimePrefs: { getCurrent: () => ({ preferredModel: 'api-provider/anthropic/claude-x' }) },
    openSettingsSection: () => {},
    openModelTuning: (...args) => tuned.push(args),
    appendClientLog: () => {},
    inventory: { selectField, toggleSwitch, segmentedControl, actionButton },
    appearanceUtils, chatZoomUtils, statusChipUtils,
  });
  controller.open();
  return { documentRef, tuned };
}

async function settle() {
  await Promise.resolve();
  await Promise.resolve();
}

test('Quick settings Tune opens for an API-key provider model with its namespaced id (row 166 P2)', async () => {
  const { documentRef, tuned } = open('api-provider');
  await settle();
  const tune = documentRef.querySelector('[data-action="open-model-tuning"]');
  assert.equal(tune.disabled, false);
  assert.doesNotMatch(tune.getAttribute('title'), /owns its generation controls/i);
  tune.click();
  assert.equal(tuned[0][0], 'api-provider/anthropic/claude-x');
});

test('Quick settings Tune stays greyed, with its reason, for a provider-owned engine', async () => {
  const { documentRef } = open('codex-cli');
  await settle();
  const tune = documentRef.querySelector('[data-action="open-model-tuning"]');
  assert.equal(tune.disabled, true);
  assert.match(tune.getAttribute('title'), /engine owns its generation controls/i);
});
