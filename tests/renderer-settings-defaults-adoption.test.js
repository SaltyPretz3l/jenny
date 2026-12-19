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
  assert.deepEqual(applyCalls[1], { keys: ['editorScrollback'], dismiss: false });
  assert.equal(host.querySelector('input[name="defaultsAdoptionItem"][value="editorScrollback"]'), null);
  assert.ok(host.querySelector('input[name="defaultsAdoptionItem"][value="autoApproveStreakCap"]'));

  // Dismiss hides the remaining item
  host.querySelector('#settingsDefaultsAdoptionDismiss').click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(dismissed, true);
  assert.equal(host.hidden, true);
});
