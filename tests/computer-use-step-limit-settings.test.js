'use strict';
// new-test-file: row 258 optional Computer Use step limit (shell config, repair, Settings UI, search, Changed settings)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const { ShellConfigService } = require('../services/shell-config-service');
const { buildFeatureStatePayload } = require('../services/feature-settings-service');
const fieldDescriptors = require('../renderer/shell/renderer-settings-field-descriptors');
const { buildSettingsSearchIndex, searchSettingsIndex } = require('../renderer/shell/renderer-settings-search');
const changedModel = require('../renderer/shell/renderer-settings-changed-model');
const {
  buildComputerStepLimitMarkup,
  syncComputerStepLimitBlock,
} = require('../renderer/shell/renderer-settings-tool-config');

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-cu-steps-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('shell config: missing/null defaults to off, valid 1..1000 persists across restart, invalid edits rejected without data loss', (t) => {
  const dir = makeTempDir(t);
  const service = new ShellConfigService({ userDataPath: dir });
  assert.equal(service.getState().computerUseMaxStepsPerTurn, null);
  assert.equal(service.isComputerUseMaxStepsRepaired(), false);

  // Turning Computer off stays off when setting step limit.
  service.updateFeatureSettings({ tools: { computer: false } });
  service.updateFeatureSettings({ computerUseMaxStepsPerTurn: 3 });
  assert.equal(service.getState().computerUseMaxStepsPerTurn, 3);
  assert.equal(service.getState().tools.computer, false, 'setting a step limit never enables Computer Use');

  // Invalid edits throw and preserve last valid setting (3).
  for (const bad of [0, -1, 1.5, 1001, '60', '', NaN, true, {}]) {
    assert.throws(
      () => service.updateFeatureSettings({ computerUseMaxStepsPerTurn: bad }),
      (err) => err && err.reason === 'computer_use_max_steps_invalid',
      `expected rejection for ${JSON.stringify(bad)}`
    );
    assert.equal(service.getState().computerUseMaxStepsPerTurn, 3);
  }

  // Restart reads persisted value 3.
  const restarted = new ShellConfigService({ userDataPath: dir });
  assert.equal(restarted.getState().computerUseMaxStepsPerTurn, 3);
  assert.equal(restarted.isComputerUseMaxStepsRepaired(), false);

  // Reset to off (null) persists across restart.
  restarted.updateFeatureSettings({ computerUseMaxStepsPerTurn: null });
  const afterReset = new ShellConfigService({ userDataPath: dir });
  assert.equal(afterReset.getState().computerUseMaxStepsPerTurn, null);
});

test('shell config: corrupt persisted values repair to 60 with visible repair notice, never unlimited', (t) => {
  for (const corrupt of [0, -10, 3.5, 1001, '60', 'unlimited', false, []]) {
    const dir = makeTempDir(t);
    fs.writeFileSync(path.join(dir, 'shell-config.json'), JSON.stringify({
      version: 63,
      computerUseMaxStepsPerTurn: corrupt,
    }), 'utf8');
    const service = new ShellConfigService({ userDataPath: dir });
    assert.equal(service.getState().computerUseMaxStepsPerTurn, 60, `corrupt ${JSON.stringify(corrupt)} repairs to 60`);
    assert.equal(service.isComputerUseMaxStepsRepaired(), true);
    const payload = buildFeatureStatePayload({ shellConfigService: service });
    assert.equal(payload.computerUseMaxStepsPerTurn, 60);
    assert.equal(payload.computerUseMaxStepsRepaired, true);
    // Explicit valid save clears the repair notice.
    service.updateFeatureSettings({ computerUseMaxStepsPerTurn: 60 });
    assert.equal(service.isComputerUseMaxStepsRepaired(), false);
  }
});

test('Settings descriptor, search, Changed settings review, and markup follow row 258 contract', () => {
  const desc = fieldDescriptors.getSettingDescriptor('computerUseMaxStepsPerTurnInput');
  assert.ok(desc);
  assert.equal(desc.sectionId, 'tools');
  assert.equal(desc.default, null);
  assert.equal(desc.offValue, null);
  assert.equal(desc.adapterId, 'features');
  assert.equal(desc.key, 'computerUseMaxStepsPerTurn');
  assert.equal(fieldDescriptors.validateSettingValue(desc, null).ok, true);
  assert.equal(fieldDescriptors.validateSettingValue(desc, 1).ok, true);
  assert.equal(fieldDescriptors.validateSettingValue(desc, 1000).ok, true);
  for (const bad of [0, -1, 2.5, 1001, NaN, '']) {
    assert.equal(fieldDescriptors.validateSettingValue(desc, bad).ok, false, `bad ${String(bad)}`);
  }

  // Searchable under Tools.
  const index = buildSettingsSearchIndex();
  const hits = searchSettingsIndex(index, 'computer steps');
  assert.ok(hits.some((h) => h.id === 'computerUseMaxStepsPerTurnInput' && h.sectionId === 'tools'));

  // Changed settings review detects non-default value and clears when null.
  const modelOpts = (value) => ({
    descriptors: [desc],
    pageOrder: ['tools'],
    pageOf: (d) => d.sectionId,
    pageLabel: () => 'Tools',
    labelOf: (d) => d.copy.label,
    isModified: (d, v, live) => fieldDescriptors.isSettingModified(d, v, live),
    describeValue: (d, live) => fieldDescriptors.describeSettingDefaultValue(d, live),
    readValue: () => ({ known: true, value }),
  });
  assert.equal(changedModel.buildChangedModel(modelOpts(null)).count, 0);
  const onModel = changedModel.buildChangedModel(modelOpts(60));
  assert.equal(onModel.count, 1);
  assert.equal(onModel.entries[0].defaultText, 'No computer step limit');
  assert.equal(onModel.entries[0].valueText, '60');

  // Off markup shows summary "No computer step limit" and help text, with no number input.
  const offHtml = buildComputerStepLimitMarkup({ maxSteps: null, repaired: false, disabled: false });
  const offDom = new JSDOM(`<div>${offHtml}</div>`);
  assert.match(offDom.window.document.body.textContent, /Limit computer steps per turn/);
  assert.match(offDom.window.document.body.textContent, /No computer step limit/);
  assert.match(offDom.window.document.body.textContent, /Each computer action, including looking at a window or waiting, counts as one step\./);
  assert.equal(offDom.window.document.querySelector('#computerUseMaxStepsPerTurnInput'), null);

  // On markup shows Maximum steps per turn = 60 and repair notice when repaired.
  const onHtml = buildComputerStepLimitMarkup({ maxSteps: 60, repaired: true, disabled: false });
  const onDom = new JSDOM(`<div>${onHtml}</div>`);
  const input = onDom.window.document.querySelector('#computerUseMaxStepsPerTurnInput');
  assert.ok(input);
  assert.equal(input.value, '60');
  assert.match(onDom.window.document.body.textContent, /Maximum steps per turn/);
  assert.match(onDom.window.document.body.textContent, /reset to 60/i);

  // In-place sync repaints toggle ON -> OFF -> ON and clears repair notice even when toolsConfig skips repaint.
  const host = offDom.window.document.querySelector('div');
  assert.equal(syncComputerStepLimitBlock(host, { maxSteps: 60, repaired: true, disabled: false }), true);
  assert.equal(host.querySelector('#computerUseMaxStepsPerTurnInput')?.value, '60');
  assert.match(host.textContent, /reset to 60/i);
  assert.equal(syncComputerStepLimitBlock(host, { maxSteps: 120, repaired: false, disabled: false }), true);
  assert.equal(host.querySelector('#computerUseMaxStepsPerTurnInput')?.value, '120');
  assert.doesNotMatch(host.textContent, /reset to 60/i);
  assert.equal(syncComputerStepLimitBlock(host, { maxSteps: null, repaired: false, disabled: false }), true);
  assert.equal(host.querySelector('#computerUseMaxStepsPerTurnInput'), null);
  assert.match(host.textContent, /No computer step limit/);
});
