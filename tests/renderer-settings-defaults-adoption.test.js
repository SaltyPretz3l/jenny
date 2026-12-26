'use strict';

// Row 261 (Section 2): Renderer UI tests for the dismissible, selective Defaults Adoption Preview card.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const adoptionUi = require('../renderer/shell/renderer-settings-defaults-adoption');

test('defaults adoption preview renders before/after items, flags autonomy increases, applies selected only, and preserves selection on write failure', async (t) => {
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>');
  const win = dom.window;
  const host = win.document.getElementById('host');

  const previewState = {
    available: true,
    dismissed: false,
    appliedKeys: [],
    fromVersion: 63,
    items: [
      {
        key: 'autoApproveStreakCap',
        title: 'Auto-mode check-in interval',
        before: 'Every 250 consecutive auto-approvals',
        after: 'Every 1,000 consecutive auto-approvals',
        increasesAutonomy: true,
        note: 'Increases autonomy in Auto mode.',
      },
      {
        key: 'editorScrollback',
        title: 'Editor terminal scrollback',
        before: '1,000 lines',
        after: '5,000 lines',
        increasesAutonomy: false,
        note: 'Keeps more terminal output history.',
      },
    ],
  };

  let failNextApply = true;
  const applyCalls = [];
  let dismissed = false;

  win.jennyShell = {
    features: {
      getDefaultsAdoptionPreview: async () => ({ ok: true, preview: previewState }),
      applyDefaultsAdoption: async ({ keys, dismiss }) => {
        applyCalls.push({ keys, dismiss });
        if (failNextApply) {
          failNextApply = false;
          return { ok: false, reason: 'write_failed', message: 'Disk full' };
        }
        previewState.items = previewState.items.filter((i) => !keys.includes(i.key));
        previewState.appliedKeys.push(...keys);
        if (dismiss) previewState.dismissed = true;
        previewState.available = !previewState.dismissed && previewState.items.length > 0;
        return { ok: true, appliedKeys: keys, preview: previewState };
      },
      dismissDefaultsAdoption: async () => {
        dismissed = true;
        previewState.dismissed = true;
        previewState.available = false;
        return { ok: true, preview: previewState };
      },
    },
  };

  let appliedCallbacks = 0;
  const ctrl = adoptionUi.createDefaultsAdoptionController({
    windowRef: win,
    onApplied: () => { appliedCallbacks += 1; },
  });
  t.after(() => ctrl.dispose());

  ctrl.mount(host);
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(host.hidden, false);
  assert.match(host.textContent, /Auto-mode check-in interval/);
  assert.match(host.textContent, /More autonomy/);
  assert.match(host.textContent, /1,000 lines/);
  assert.match(host.textContent, /5,000 lines/);

  // Apply button starts disabled until user selects at least one item
  assert.equal(host.querySelector('#settingsDefaultsAdoptionApply').disabled, true);

  // Select ONLY editorScrollback (leave autonomy-increasing item unchecked)
  const scrollCb = host.querySelector('input[name="defaultsAdoptionItem"][value="editorScrollback"]');
  scrollCb.checked = true;
  scrollCb.dispatchEvent(new win.Event('change', { bubbles: true }));
  assert.equal(host.querySelector('#settingsDefaultsAdoptionApply').disabled, false);

  // First click simulates write failure -> error shown, selection kept, card stays visible
  host.querySelector('#settingsDefaultsAdoptionApply').click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(appliedCallbacks, 0);
  assert.match(host.querySelector('[role="alert"]').textContent, /Disk full/);
  assert.equal(host.querySelector('input[name="defaultsAdoptionItem"][value="editorScrollback"]').checked, true);

  // Retry succeeds -> only editorScrollback applied, autoApproveStreakCap still pending
  host.querySelector('#settingsDefaultsAdoptionApply').click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(appliedCallbacks, 1);
  assert.equal(host.querySelector('[role="status"]').textContent, 'Applied 1 setting');
  assert.deepEqual(applyCalls[1], { keys: ['editorScrollback'], dismiss: false });
  assert.equal(host.querySelector('input[name="defaultsAdoptionItem"][value="editorScrollback"]'), null);
  assert.ok(host.querySelector('input[name="defaultsAdoptionItem"][value="autoApproveStreakCap"]'));

  // Dismiss hides the remaining item
  host.querySelector('#settingsDefaultsAdoptionDismiss').click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(dismissed, true);
  assert.equal(host.hidden, true);
});

// JB-260: the card is rebuilt from markup on every toggle and action; a keyboard user's focus stays on the same
// control (and comes back after the busy repaint disables everything), and one failed preview read does not hide
// the card until restart.
test('defaults adoption keeps focus across repaints and reads the preview again after a failed read', async (t) => {
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>');
  const win = dom.window;
  const host = win.document.getElementById('host');
  const preview = {
    available: true,
    items: [
      { key: 'a', title: 'A', before: '1', after: '2', increasesAutonomy: false },
      { key: 'b', title: 'B', before: '3', after: '4', increasesAutonomy: false },
    ],
  };
  let reads = 0;
  let failRead = true;
  let finishApply;
  win.jennyShell = {
    features: {
      getDefaultsAdoptionPreview: async () => {
        reads += 1;
        if (failRead) { failRead = false; throw new Error('ipc down'); }
        return { ok: true, preview };
      },
      applyDefaultsAdoption: () => new Promise((resolve) => { finishApply = resolve; }),
      dismissDefaultsAdoption: async () => ({ ok: true, preview }),
    },
  };
  let clock = 1000;
  const ctrl = adoptionUi.createDefaultsAdoptionController({ windowRef: win, now: () => clock });
  t.after(() => ctrl.dispose());
  const settle = () => new Promise((r) => setTimeout(r, 10));

  ctrl.mount(host);
  await settle();
  assert.equal(reads, 1);
  assert.equal(host.textContent, '', 'nothing to show after the failed read');
  ctrl.mount(host);
  await settle();
  assert.equal(reads, 1, 'not read again before the back-off');
  clock += 30 * 1000;
  ctrl.mount(host);
  await settle();
  assert.equal(reads, 2, 'read again on a later mount');
  assert.match(host.textContent, /A/);

  const box = () => host.querySelector('input[name="defaultsAdoptionItem"][value="b"]');
  box().focus();
  box().checked = true;
  box().dispatchEvent(new win.Event('change', { bubbles: true }));
  assert.equal(win.document.activeElement, box(), 'focus stays on the toggled checkbox after the repaint');

  const apply = host.querySelector('[data-adoption-action="apply"]');
  apply.focus();
  apply.click();
  await settle();
  assert.equal(host.querySelector('[data-adoption-action="apply"]').disabled, true, 'busy');
  finishApply({ ok: false, message: 'Disk full' });
  await settle();
  assert.equal(win.document.activeElement, host.querySelector('[data-adoption-action="apply"]'),
    'focus comes back to Apply once the busy repaint is over');
});

test('JB-278 (JB-260): a preview that answers ok:false is read again on a later mount', async (t) => {
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>');
  const win = dom.window;
  const host = win.document.getElementById('host');
  let reads = 0;
  win.jennyShell = {
    features: {
      getDefaultsAdoptionPreview: async () => {
        reads += 1;
        return reads === 1 ? { ok: false, reason: 'unavailable' }
          : { ok: true, preview: { available: true, items: [{ key: 'a', title: 'A', before: '1', after: '2', increasesAutonomy: false }] } };
      },
    },
  };
  let clock = 1000;
  const ctrl = adoptionUi.createDefaultsAdoptionController({ windowRef: win, now: () => clock });
  t.after(() => ctrl.dispose());
  const settle = () => new Promise((r) => setTimeout(r, 10));
  ctrl.mount(host);
  await settle();
  assert.equal(host.textContent, '');
  clock += 30 * 1000;
  ctrl.mount(host);
  await settle();
  assert.equal(reads, 2, 'read again after the back-off');
  assert.match(host.textContent, /A/);
});

test('row 261: the offer is a group of its own on Readiness, never a page card the settings CSS hides', async (t) => {
  const dom = new JSDOM('<!doctype html><section class="settings-card settings-section-active" data-settings-section="readiness">'
    + '<div class="settings-group" id="setup"><div><div id="actions"></div></div></div></section>');
  const win = dom.window;
  win.jennyShell = { features: { getDefaultsAdoptionPreview: async () => ({ ok: true, preview: { available: true,
    items: [{ key: 'a', title: 'A', before: '1', after: '2' }] } }) } };
  const state = {};
  const mount = () => adoptionUi.mountInSettings({ state, setupSettingsActions: win.document.getElementById('actions') });
  mount();
  t.after(() => state.__defaultsAdoptionController.dispose());
  await new Promise((r) => setTimeout(r, 10));
  mount();
  const cards = win.document.querySelectorAll('[data-defaults-adoption-card]');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].closest('.settings-card'), win.document.querySelector('section'), 'no page card inside the page');
  assert.equal(cards[0].parentElement.nextElementSibling.id, 'setup', 'above Setup, not inside its row');
});
