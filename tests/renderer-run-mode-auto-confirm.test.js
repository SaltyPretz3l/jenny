'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createRunModeHarness, restoreGlobal } = require('./helpers/run-mode-harness');
const {
  createHealthPillController,
} = require('../renderer/shell/renderer-health-pill-utils');
const {
  buildPillMarkup,
  buildPopoverMarkup,
} = require('../renderer/shell/renderer-health-pill-markup-utils');
const { settingRow } = require('./helpers/settings-rows');
const {
  createRunModeSwitcherRenderer,
} = require('../renderer/chat/renderer-composer-v2-render');
const segmentedControl = require('../renderer/inventory/segmented-control');

function readySnapshot() {
  return {
    runtime: {
      engine: 'ollama',
      model: 'ornith:9b',
      model_loaded: true,
      lifecycle: { available: true, state: 'ready', phase: 'ready' },
      provider_capability_profiles: [],
      recent_tool_observations: [],
    },
  };
}

test('switching to Auto never asks (FG-003)', async (t) => {
  const harness = createRunModeHarness(t);
  const initialRefreshes = harness.calls.refreshes;

  assert.equal(await harness.control.setRunMode('auto'), true);
  assert.equal(await harness.control.setRunMode('plan'), true);
  assert.equal(await harness.control.setRunMode('auto'), true);
  assert.equal(harness.calls.confirm.length, 0, 'the chip and segments pass through Auto freely');
  assert.equal(harness.prefs.runMode, 'auto');
  assert.equal(initialRefreshes, 1, 'registration refreshes an already-mounted health pill');
  assert.equal(harness.calls.refreshes, initialRefreshes + 3);
});

test('health-pill markup and controller project Auto and pause state', (t) => {
  const autoPill = buildPillMarkup(
    { tone: 'success', label: 'Ready' },
    { runMode: 'auto', pauseState: 'none' }
  );
  assert.match(autoPill, /class="workbench-health-pill-mode"/);
  assert.match(autoPill, /data-run-mode="auto" data-pause-state="none" data-health-pill-action="open-run-mode">Auto<\/button>/);
  assert.match(autoPill, /aria-label="Run mode: Auto"/);
  assert.match(autoPill, /title="Run mode: Auto"/);
  assert.doesNotMatch(buildPillMarkup(
    { tone: 'success', label: 'Ready' },
    { runMode: 'ask' }
  ), /workbench-health-pill-mode/);
  assert.match(buildPillMarkup(
    { tone: 'success', label: 'Ready' },
    { runMode: 'auto', pauseState: 'paused' }
  ), />Auto · Paused<\/button>/);

  const state = { error: '', toneLabel: { tone: 'success', label: 'Ready', summary: '' } };
  assert.match(buildPopoverMarkup(state, readySnapshot(), { runMode: 'auto' }), /Run mode/);
  assert.match(
    buildPopoverMarkup(state, readySnapshot(), { runMode: 'auto', pauseState: 'paused' }),
    /Auto — tools run without asking.*Auto · Paused/
  );
  assert.doesNotMatch(buildPopoverMarkup(state, readySnapshot(), { runMode: 'ask' }), /Run mode/);

  const previousRunMode = globalThis.rendererRunModeControl;
  const previousHealthPill = globalThis.rendererHealthPillController;
  let runMode = 'ask';
  globalThis.rendererRunModeControl = { currentRunMode: () => runMode };
  const dom = new JSDOM('<!doctype html><body><div id="slot"></div></body>');
  const slot = dom.window.document.getElementById('slot');
  const controller = createHealthPillController({
    window: dom.window,
    document: dom.window.document,
    slot,
  });
  t.after(() => {
    controller.dispose();
    restoreGlobal('rendererRunModeControl', previousRunMode);
    restoreGlobal('rendererHealthPillController', previousHealthPill);
    dom.window.close();
  });
  assert.equal(globalThis.rendererHealthPillController, controller);
  const askButton = slot.firstElementChild;
  runMode = 'auto';
  controller.refreshRunModeFacet();
  assert.notEqual(slot.firstElementChild, askButton, 'mode changes repaint the pill');
  assert.equal(slot.querySelector('.workbench-health-pill-mode').textContent, 'Auto');
  controller.setRunModePauseState('paused');
  assert.equal(slot.querySelector('.workbench-health-pill-mode').dataset.pauseState, 'paused');
  controller.setRunModePauseState('bogus');
  assert.equal(slot.querySelector('.workbench-health-pill-mode').dataset.pauseState, 'none');
  controller.dispose();
  assert.notEqual(globalThis.rendererHealthPillController, controller);
});

test('Auto settings help says blocked commands are refused', () => {
  // The sentence rides on the settings-field row (shared binding), behind the row's "?" detail.
  const markup = settingRow('defaultRunModeSelect', undefined, {
    selectField() { return '<select></select>'; },
    settingsField(options) { return options.detail; },
  });
  assert.match(markup, /blocked commands are refused\./);
  assert.doesNotMatch(markup, /blocked commands[^.]*prompt/i);
});

/* Collapsed settings popover (spec 2026-09-26 §4 step 4): a segment click in
 * the run-mode slot sets that exact mode through setRunMode (an unchanged mode
 * is a no-op); the chip click still cycles. */
const segment = (harness, mode) => harness.runModeSlot.querySelector(`[data-inv-segmented="composer-run-mode"] [data-value="${mode}"]`);
// The app installs the segmented control's handlers on document at boot; the harness has no inventory barrel.
const segmentHarness = (t, options) => {
  const harness = createRunModeHarness(t, options);
  t.after(segmentedControl.initSegmentedHandlers(harness.doc));
  return harness;
};
const settleRunMode = () => new Promise((resolve) => setImmediate(resolve));
const clickInside = (harness, node) => node.dispatchEvent(new harness.doc.defaultView.MouseEvent('click', { bubbles: true }));

test('a segment click (on its icon too) sets that exact mode, and the chip click still cycles', async (t) => {
  const harness = segmentHarness(t, { switcher: true });
  clickInside(harness, segment(harness, 'plan').querySelector('.inv-segmented-icon svg'));
  await settleRunMode();
  assert.equal(harness.prefs.runMode, 'plan', 'Plan from Ask, not the cycle step (Auto)');
  assert.equal(harness.calls.confirm.length, 0);
  assert.deepEqual(harness.calls.persistence.map((entry) => [entry.patch, entry.sessionId]), [[{ runMode: 'plan' }, undefined]]);
  harness.switcher.sync();
  assert.equal(segment(harness, 'plan').getAttribute('aria-checked'), 'true');
  assert.equal(segment(harness, 'ask').getAttribute('aria-checked'), 'false');
  harness.doc.getElementById('composerRunModeChip').click();
  await settleRunMode();
  assert.equal(harness.prefs.runMode, 'propose', 'Plan cycles to Propose');
});

test('an Auto segment click sets Auto without the confirmation dialog (FG-003)', async (t) => {
  const harness = segmentHarness(t, { switcher: true });
  segment(harness, 'auto').click();
  await settleRunMode();
  assert.equal(harness.calls.confirm.length, 0, 'switching never asks');
  assert.equal(harness.prefs.runMode, 'auto');
  assert.deepEqual(harness.calls.persistence.map((entry) => entry.patch), [{ runMode: 'auto' }]);
});

test('the pressed segment is a no-op and a disabled chip or segment ignores the click', async (t) => {
  const harness = segmentHarness(t, { switcher: true, runMode: 'plan' });
  segment(harness, 'plan').click();
  await settleRunMode();
  assert.equal(harness.calls.persistence.length, 0, 'unchanged mode writes nothing');
  const chip = harness.doc.getElementById('composerRunModeChip');
  chip.disabled = true; // plugin read-only session
  segment(harness, 'ask').click();
  await settleRunMode();
  assert.equal(harness.calls.persistence.length, 0, 'a disabled chip blocks the segments');
  chip.disabled = false;
  segment(harness, 'ask').disabled = true;
  clickInside(harness, segment(harness, 'ask'));
  clickInside(harness, segment(harness, 'ask').querySelector('.inv-segmented-option-label'));
  await settleRunMode();
  assert.equal(harness.calls.persistence.length, 0, 'a disabled segment does nothing');
  assert.equal(harness.prefs.runMode, 'plan');
});

test('a pane rail segment click targets that pane session with its own chip', async (t) => {
  const harness = segmentHarness(t);
  const paneSlot = harness.doc.body.appendChild(harness.doc.createElement('div'));
  const paneSwitcher = createRunModeSwitcherRenderer({ slot: paneSlot, domId: '', getRunMode: () => 'ask' });
  t.after(() => paneSwitcher.destroy());
  harness.bindings.bindComposerRailEvents({
    registerListener: (element, type, handler) => element?.addEventListener?.(type, handler),
    listenerOptions: {},
    dom: { composerRunModeSlot: paneSlot },
    getSessionId: () => 'session-b',
  });
  paneSlot.querySelector('[data-inv-segmented="composer-run-mode"] [data-value="auto"]').click();
  await settleRunMode();
  assert.equal(harness.calls.confirm.length, 0, 'a pane rail switches to Auto without asking');
  assert.deepEqual(harness.calls.persistence.map((entry) => [entry.patch, entry.sessionId]), [[{ runMode: 'auto' }, 'session-b']]);
  paneSlot.querySelector('[data-inv-chip="composer-run-mode"]').disabled = true;
  paneSlot.querySelector('[data-inv-segmented="composer-run-mode"] [data-value="plan"]').click();
  await settleRunMode();
  assert.equal(harness.calls.persistence.length, 1, 'the pane chip disabled state gates its segments');
});
