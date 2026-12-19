'use strict';

/* Row 260 — First integration checkpoint & grouped palette picker E2E suite:
 *   1. Swatch parity: every card swatch in renderer/inventory/palette-picker.js
 *      matches the resolved CSS declarations in foundation.css / palette-*.css.
 *   2. End-to-end checkpoint: Settings mini-card click -> normalization ->
 *      root dataset -> lazy palette stylesheet -> live Monaco/Mermaid theme
 *      bridges -> localStorage -> appearance relay -> startup projection
 *      (theme-bootstrap.js) with non-default font scale & chat width preserved.
 *   3. Non-persisting live hover and keyboard-focus preview (restore on
 *      mouseleave / focusout / Escape; commit on click / Enter / Space; clean
 *      rollback on refused storage write).
 *   4. syncSettingRow <optgroup> patching keeps live <option> nodes intact.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const appearanceUtils = require('../shared/appearance-utils');
const palettePicker = require('../renderer/inventory/palette-picker');
const fieldBinding = require('../renderer/shell/renderer-settings-field-binding');
const selectField = require('../renderer/inventory/select-field');
const ideThemeBridge = require('../renderer/features/renderer-ide-theme-bridge');
const { readResolvedPalettes, resolveColor, resolveValue } = require('./helpers/palette-css');
const { loadRendererApp, waitForUi, openSettingsView } = require('./helpers/renderer-shell-harness');
const { segmentedGroup, segmentedValue } = require('./helpers/segmented-control');

const STORAGE_KEY = 'jenny.appearance.v2';
const BOOTSTRAP_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'shared', 'theme-bootstrap.js'), 'utf8');

function formatResolvedColor(color) {
  if (!color) return '';
  if (color.a < 0.999) {
    return `rgba(${Math.round(color.r)}, ${Math.round(color.g)}, ${Math.round(color.b)}, ${Number(color.a.toFixed(2))})`;
  }
  return '#' + [color.r, color.g, color.b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
}

async function loadSettingsApp(t, options) {
  const app = await loadRendererApp(options);
  t.after(async () => {
    await app.dispose();
  });
  await openSettingsView(app.window);
  return app;
}

function storedAppearance(window) {
  return JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '{}');
}

function bootWithThemeBootstrap(storage) {
  const styleProps = new Map();
  const bootSheets = [];
  const documentElement = {
    dataset: {},
    style: {
      setProperty(name, value) { styleProps.set(name, String(value)); },
      removeProperty(name) { styleProps.delete(name); },
    },
  };
  const scope = {
    appearanceUtils,
    stylesheetLoaderUtils: { ensurePaletteStylesheet(id) { bootSheets.push(id); } },
    localStorage: storage,
    location: { search: '' },
    document: { documentElement },
    URLSearchParams,
  };
  vm.runInNewContext(`(function () { var globalThis = this; ${BOOTSTRAP_SOURCE} }).call(scope)`, { scope, URLSearchParams });
  return { dataset: documentElement.dataset, styleProps, bootSheets };
}

test('PALETTE_PREVIEW_SWATCHES stays pinned to resolved CSS tokens for all 13 palettes', () => {
  const resolved = readResolvedPalettes();
  const tokenMap = [
    ['base', '--bg-base'],
    ['sidebar', '--bg-sidebar'],
    ['surface', '--bg-surface'],
    ['panel', '--bg-panel'],
    ['text', '--text-primary'],
    ['muted', '--text-muted'],
    ['link', '--text-link'],
    ['info', '--state-info'],
    ['warning', '--state-warning'],
    ['accent', '--accent'],
    ['buttonText', '--widget-button-primary-color'],
    ['border', '--border-default'],
  ];
  const mismatches = [];
  for (const palette of resolved) {
    const swatch = palettePicker.PALETTE_PREVIEW_SWATCHES[palette.id];
    if (!swatch) {
      mismatches.push(`${palette.id}: missing swatch entry`);
      continue;
    }
    for (const [key, cssToken] of tokenMap) {
      const expected = formatResolvedColor(resolveColor(palette.table, cssToken));
      if (swatch[key] !== expected) {
        mismatches.push(`${palette.id}.${key} (${cssToken}): swatch=${swatch[key]} css=${expected}`);
      }
    }
    const expectedButtonBg = resolveValue(palette.table, '--widget-button-primary-bg');
    if (swatch.buttonBg !== expectedButtonBg) {
      mismatches.push(`${palette.id}.buttonBg: swatch=${swatch.buttonBg} css=${expectedButtonBg}`);
    }
  }
  assert.deepEqual(mismatches, []);
});

test('checkpoint: grouped mini-card picker drives root, lazy sheet, live bridges, storage, relay, and reload projection while keeping text size and chat width', async (t) => {
  const relayReplies = [];
  let relayHandler = null;
  let mermaidRefreshes = 0;

  const { window } = await loadSettingsApp(t, {
    beforeRendererBoot(win) {
      win.jennyShell.appearance = {
        onRelayRequest(handler) {
          relayHandler = handler;
          return () => { relayHandler = null; };
        },
        async respondRelay(reply) {
          relayReplies.push(reply);
          return { ok: true };
        },
      };
      const origMermaid = win.rendererMermaidThemeBridge;
      win.rendererMermaidThemeBridge = Object.assign({}, origMermaid, {
        refreshSharedMermaidTheme() {
          mermaidRefreshes += 1;
          return origMermaid?.refreshSharedMermaidTheme?.();
        },
      });
    },
  });

  const doc = window.document;
  const root = doc.documentElement;
  const picker = doc.querySelector('[data-palette-picker="appearancePalettePicker"]');
  assert.ok(picker, 'grouped palette picker renders in Settings > Appearance');
  assert.equal(picker.getAttribute('role'), 'radiogroup');
  assert.deepEqual(
    Array.from(picker.querySelectorAll('[data-palette-group]')).map((el) => el.getAttribute('data-palette-group')),
    ['essentials', 'signature', 'expressive']
  );
  assert.equal(picker.querySelectorAll('[data-palette-card]').length, 13, 'all 13 palettes render as mini-cards');

  // Theme bundle dropdown clearly distinguishes Jenny Default from Slate without ellipsizing.
  const bundleSelect = doc.getElementById('appearanceThemeBundleSelect');
  const bundleLabels = Object.fromEntries(Array.from(bundleSelect.options).map((o) => [o.value, o.textContent]));
  assert.equal(bundleLabels['jenny-default'], 'Jenny Default · Technical');
  assert.equal(bundleLabels.slate, 'Slate · System');

  // Backing <select id="appearancePaletteSelect"> remains mounted with grouped <optgroup>s.
  const paletteSelect = doc.getElementById('appearancePaletteSelect');
  assert.equal(paletteSelect.tabIndex, -1);
  assert.equal(paletteSelect.getAttribute('aria-hidden'), 'true');
  assert.deepEqual(
    Array.from(paletteSelect.querySelectorAll('optgroup')).map((g) => g.getAttribute('label')),
    ['Essentials', 'Signature', 'Expressive']
  );

  // Set non-default font scale and chat width before switching palettes.
  segmentedGroup(doc, 'appearanceFontScaleSelect').querySelector('[data-value="large"]').click();
  await waitForUi(window, 20);
  segmentedGroup(doc, 'appearanceChatWidthSelect').querySelector('[data-value="narrow"]').click();
  await waitForUi(window, 20);

  // Wire real Monaco theme bridge MutationObserver onto documentElement[data-palette],
  // seeding JSDOM with the real palette CSS rules so getComputedStyle resolves --bg-base.
  const styleEl = doc.createElement('style');
  const resolvedById = new Map(readResolvedPalettes().map((p) => [p.id, p.table]));
  styleEl.textContent = ['slate', 'jenny-day', 'jenny-night', 'paper'].map((id) => {
    const t = resolvedById.get(id);
    return `:root[data-palette="${id}"] { --bg-base: ${t.get('--bg-base')}; --bg-surface: ${t.get('--bg-surface')}; --text-primary: ${t.get('--text-primary')}; --accent: ${t.get('--accent')}; --syntax-comment: ${t.get('--syntax-comment')}; }`;
  }).join('\n');
  doc.head.appendChild(styleEl);
  const monacoThemes = [];
  const monacoBridge = ideThemeBridge.createIdeThemeBridge({ documentRef: doc });
  monacoBridge.handleMonacoReady({
    editor: {
      defineTheme(name, def) { monacoThemes.push({ name, def }); },
      setTheme() {},
    },
  });
  t.after(() => monacoBridge.dispose());

  // Walk Slate -> XJ-9 Daytime -> XJ-9 Night Patrol -> Slate via mini-cards.
  const clickCard = async (id) => {
    const card = picker.querySelector(`[data-palette-card="${id}"]`);
    assert.ok(card, `card for ${id} exists`);
    card.click();
    await waitForUi(window, 30);
    return card;
  };

  mermaidRefreshes = 0;
  await clickCard('jenny-day');
  assert.equal(root.dataset.palette, 'jenny-day');
  assert.equal(root.dataset.scheme, 'light');
  assert.equal(paletteSelect.value, 'jenny-day');
  assert.equal(picker.querySelector('[data-palette-card="jenny-day"]').getAttribute('aria-checked'), 'true');
  assert.ok(mermaidRefreshes >= 1, 'Mermaid bridge refreshed on palette change');
  assert.equal(storedAppearance(window).paletteId, 'jenny-day');
  assert.equal(storedAppearance(window).fontScaleId, 'large');
  assert.equal(storedAppearance(window).chatWidthId, 'narrow');

  // Monaco theme bridge MutationObserver re-defined 'jenny' with light base for jenny-day.
  assert.equal(monacoThemes.at(-1)?.def?.base, 'vs', 'Monaco theme bridge resolves light base for XJ-9 Daytime');

  await clickCard('jenny-night');
  assert.equal(root.dataset.palette, 'jenny-night');
  assert.equal(root.dataset.scheme, 'dark');
  assert.equal(monacoThemes.at(-1)?.def?.base, 'vs-dark', 'Monaco theme bridge resolves dark base for XJ-9 Night Patrol');
  assert.equal(storedAppearance(window).paletteId, 'jenny-night');
  assert.equal(storedAppearance(window).fontScaleId, 'large');
  assert.equal(storedAppearance(window).chatWidthId, 'narrow');

  // Startup projection (theme-bootstrap.js) reproduces non-default palette + text size + chat width on reload.
  const reloadBoot = bootWithThemeBootstrap(window.localStorage);
  assert.equal(reloadBoot.dataset.palette, 'jenny-night');
  assert.equal(reloadBoot.dataset.scheme, 'dark');
  assert.equal(reloadBoot.dataset.fontScale, 'large');
  assert.equal(reloadBoot.dataset.chatWidth, 'narrow');
  assert.equal(reloadBoot.styleProps.get('--font-scale'), '1.3');
  assert.deepEqual(reloadBoot.bootSheets, ['jenny-night']);
  assert.equal(appearanceUtils.resolvePaletteBootColors('jenny-night').bg, '#0a1230');

  // Main-process appearance relay reads current state and applies a palette cleanly into the picker.
  assert.equal(typeof relayHandler, 'function', 'appearance relay bound on boot');
  relayHandler({ request_id: 'ar_101', op: 'read' });
  assert.equal(relayReplies.at(-1)?.values?.paletteId, 'jenny-night');
  relayHandler({ request_id: 'ar_102', op: 'apply', values: { paletteId: 'paper' } });
  await waitForUi(window, 30);
  assert.equal(relayReplies.at(-1)?.ok, true);
  assert.equal(root.dataset.palette, 'paper');
  assert.equal(picker.querySelector('[data-palette-card="paper"]').getAttribute('aria-checked'), 'true');
  assert.equal(storedAppearance(window).fontScaleId, 'large');
  assert.equal(storedAppearance(window).chatWidthId, 'narrow');

  // Return to Slate via mini-card.
  await clickCard('slate');
  assert.equal(root.dataset.palette, 'slate');
  assert.equal(root.dataset.scheme, 'dark');
  assert.equal(segmentedValue(doc, 'appearanceFontScaleSelect'), 'large');
  assert.equal(segmentedValue(doc, 'appearanceChatWidthSelect'), 'narrow');
});

test('hover and keyboard-focus preview are live and non-persisting; Escape cancels, Enter/Space commits, and storage failure rolls back card state', async (t) => {
  const { window } = await loadSettingsApp(t);
  const doc = window.document;
  const root = doc.documentElement;
  const pickerHost = doc.querySelector('.inv-palette-picker-host');
  const slateCard = pickerHost.querySelector('[data-palette-card="slate"]');
  const dayCard = pickerHost.querySelector('[data-palette-card="jenny-day"]');
  const chalkCard = pickerHost.querySelector('[data-palette-card="chalk"]');
  const paperCard = pickerHost.querySelector('[data-palette-card="paper"]');

  assert.equal(root.dataset.palette, 'slate');
  const initialStored = window.localStorage.getItem(STORAGE_KEY);

  // Hovering a card previews live without writing localStorage or mutating committed state.
  dayCard.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  await waitForUi(window, 20);
  assert.equal(root.dataset.palette, 'jenny-day');
  assert.equal(root.dataset.scheme, 'light');
  assert.equal(window.__rendererState.ui.appearance.paletteId, 'slate', 'committed state unchanged during hover preview');
  assert.equal(window.localStorage.getItem(STORAGE_KEY), initialStored, 'hover preview never writes localStorage');
  assert.equal(dayCard.classList.contains('is-previewing'), true);

  // A background Settings re-render (e.g. 15s snapshot poll) during live preview must NOT strand or desync preview state.
  window.rendererSettingsFieldBinding.syncSettingRow(
    doc.querySelector('[data-setting-mount="appearancePaletteSelect"]'),
    window.rendererSettingsFieldDescriptors.getSettingDescriptor('appearancePaletteSelect'),
    'slate'
  );
  assert.equal(dayCard.classList.contains('is-previewing'), true, 'background sync preserves live preview marker');

  // Moving pointer away restores committed Slate cleanly even after background re-render.
  pickerHost.dispatchEvent(new window.MouseEvent('mouseleave', { bubbles: false }));
  await waitForUi(window, 20);
  assert.equal(root.dataset.palette, 'slate');
  assert.equal(root.dataset.scheme, 'dark');
  assert.equal(dayCard.classList.contains('is-previewing'), false);

  // Keyboard arrow navigation previews Chalk without persisting; Escape cancels and returns focus to Slate.
  slateCard.focus();
  slateCard.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  await waitForUi(window, 20);
  assert.equal(doc.activeElement, chalkCard);
  assert.equal(root.dataset.palette, 'chalk');
  assert.equal(root.dataset.scheme, 'light');
  assert.equal(window.localStorage.getItem(STORAGE_KEY), initialStored, 'keyboard focus preview never writes localStorage');

  chalkCard.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await waitForUi(window, 20);
  assert.equal(root.dataset.palette, 'slate', 'Escape cancels live preview');
  assert.equal(doc.activeElement, slateCard, 'Escape returns roving focus to committed card');

  // ArrowRight + Enter commits Chalk to storage and updates aria-checked.
  slateCard.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  await waitForUi(window, 20);
  chalkCard.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await waitForUi(window, 30);
  assert.equal(root.dataset.palette, 'chalk');
  assert.equal(storedAppearance(window).paletteId, 'chalk');
  assert.equal(chalkCard.getAttribute('aria-checked'), 'true');
  assert.equal(slateCard.getAttribute('aria-checked'), 'false');

  // Blur outside picker restores committed palette after focus preview.
  chalkCard.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
  await waitForUi(window, 20);
  assert.equal(root.dataset.palette, 'jenny-night');
  pickerHost.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true, relatedTarget: doc.body }));
  await waitForUi(window, 20);
  assert.equal(root.dataset.palette, 'chalk', 'focusout outside picker restores committed palette');

  // Refused storage write on mini-card click rolls back both select and card aria-checked state.
  const origSetItem = window.Storage.prototype.setItem;
  window.Storage.prototype.setItem = function setItem(key, value) {
    if (key === STORAGE_KEY) throw new Error('quota exceeded');
    return origSetItem.call(this, key, value);
  };
  t.after(() => { window.Storage.prototype.setItem = origSetItem; });

  paperCard.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  await waitForUi(window, 20);
  assert.equal(root.dataset.palette, 'paper');
  paperCard.click();
  await waitForUi(window, 30);
  assert.equal(root.dataset.palette, 'chalk', 'failed commit restores committed palette on document');
  assert.equal(doc.getElementById('appearancePaletteSelect').value, 'chalk');
  assert.equal(chalkCard.getAttribute('aria-checked'), 'true');
  assert.equal(paperCard.getAttribute('aria-checked'), 'false');

  // Leaving the picker after a failed commit rollback must NOT re-apply the rejected palette.
  pickerHost.dispatchEvent(new window.MouseEvent('mouseleave', { bubbles: false }));
  await waitForUi(window, 20);
  assert.equal(root.dataset.palette, 'chalk', 'mouseleave after rollback stays on committed chalk');
  assert.equal(doc.activeElement, chalkCard, 'rollback restores focus to the committed card');

  // Restore storage writes and verify Revert lands focus on the committed radio card (never the hidden <select>).
  window.Storage.prototype.setItem = origSetItem;
  const revertBtn = doc.querySelector('[data-setting-revert="appearancePaletteSelect"]');
  assert.ok(revertBtn && !revertBtn.hidden, 'Revert button visible while chalk is non-default');
  revertBtn.focus();
  revertBtn.click();
  await waitForUi(window, 30);
  assert.equal(root.dataset.palette, 'slate');
  assert.equal(slateCard.getAttribute('aria-checked'), 'true');
  assert.notEqual(doc.activeElement, doc.getElementById('appearancePaletteSelect'), 'Revert never focuses hidden native select');
  assert.equal(doc.activeElement, slateCard, 'Revert moves keyboard focus to the committed Slate radio card');
});

test('async lazy palette stylesheet loads fence stale previews and canceled previews cleanly', async (t) => {
  const readyPalettes = new Set(['slate', 'midnight']);
  const pendingLoads = new Map();
  const requestedSheets = [];

  const { window } = await loadSettingsApp(t, {
    beforeRendererBoot(win) {
      win.stylesheetLoaderUtils = Object.assign({}, win.stylesheetLoaderUtils, {
        isPaletteStylesheetReady(id) {
          return readyPalettes.has(id);
        },
        ensurePaletteStylesheet(id) {
          requestedSheets.push(id);
          if (readyPalettes.has(id)) return Promise.resolve(true);
          if (!pendingLoads.has(id)) {
            let resolve;
            const promise = new Promise((r) => { resolve = r; });
            pendingLoads.set(id, {
              promise,
              finish() {
                readyPalettes.add(id);
                resolve(true);
              },
            });
          }
          return pendingLoads.get(id).promise;
        },
      });
    },
  });

  const doc = window.document;
  const root = doc.documentElement;
  const pickerHost = doc.querySelector('.inv-palette-picker-host');
  const dayCard = pickerHost.querySelector('[data-palette-card="jenny-day"]');
  const nightCard = pickerHost.querySelector('[data-palette-card="jenny-night"]');
  const paperCard = pickerHost.querySelector('[data-palette-card="paper"]');

  // Rapid hover: jenny-day (pending) -> jenny-night (pending); resolve night first, then stale day.
  dayCard.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  nightCard.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  assert.deepEqual(requestedSheets.slice(-2), ['jenny-day', 'jenny-night']);
  assert.equal(root.dataset.palette, 'slate', 'neither unready palette paints before its stylesheet resolves');

  pendingLoads.get('jenny-night').finish();
  await waitForUi(window, 20);
  assert.equal(root.dataset.palette, 'jenny-night', 'newer preview paints once its sheet loads');

  pendingLoads.get('jenny-day').finish();
  await waitForUi(window, 20);
  assert.equal(root.dataset.palette, 'jenny-night', 'stale sheet resolution never overwrites newer preview');

  // Hover paper (pending), leave picker before paper resolves -> late resolution must NOT paint paper.
  paperCard.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  pickerHost.dispatchEvent(new window.MouseEvent('mouseleave', { bubbles: false }));
  await waitForUi(window, 20);
  assert.equal(root.dataset.palette, 'slate', 'leaving picker restores committed slate');

  pendingLoads.get('paper').finish();
  await waitForUi(window, 20);
  assert.equal(root.dataset.palette, 'slate', 'canceled preview sheet never paints after leave');
});

test('leaving and re-entering Settings disposes and rebinds palette picker listeners cleanly without duplicating hosts', async (t) => {
  const { window } = await loadSettingsApp(t);
  const doc = window.document;
  const root = doc.documentElement;
  const mount = doc.querySelector('[data-setting-mount="appearancePaletteSelect"]');

  assert.equal(mount.querySelectorAll('.inv-palette-picker-host').length, 1);
  // Leave Settings -> Chat (triggers pageRenderer.dispose() -> disposePalettePicker)
  doc.getElementById('chatTopRailTab').click();
  await waitForUi(window, 30);

  // Re-enter Settings -> Appearance (rebinds onto the same host cleanly)
  doc.querySelector('[data-tab-id="settings"]').click();
  await waitForUi(window, 50);
  doc.querySelector('.settings-nav-item[data-settings-section="appearance"]').click();
  await waitForUi(window, 30);

  assert.equal(mount.querySelectorAll('.inv-palette-picker-host').length, 1, 're-entry never duplicates picker host');
  const dayCard = mount.querySelector('[data-palette-card="jenny-day"]');
  dayCard.click();
  await waitForUi(window, 30);
  assert.equal(root.dataset.palette, 'jenny-day', 'rebound picker commits cleanly after Settings re-entry');
});

test('syncSettingRow preserves live optgroup option nodes when option groups are unchanged', () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="mount"></div></body></html>');
  const mount = dom.window.document.getElementById('mount');
  const grouped = [
    { label: 'Essentials', options: [{ value: 'slate', label: 'Slate' }, { value: 'chalk', label: 'Chalk' }] },
    { label: 'Signature', options: [{ value: 'midnight', label: 'Midnight' }] },
  ];
  const descriptor = {
    id: 'testGroupedSelect',
    controlId: 'testGroupedSelect',
    control: 'select',
    kind: 'enum',
    default: 'slate',
    options: grouped,
    presentation: { choices: [] },
    copy: { label: 'Palette', description: 'Grouped test' },
  };
  const opts = {
    options: grouped,
    patchOptions: true,
    inventory: {
      selectField,
      settingsField: require('../renderer/inventory/settings-field'),
    },
  };
  fieldBinding.mountSettingRow(mount, descriptor, 'slate', opts);
  const select = mount.querySelector('#testGroupedSelect');
  const firstOptgroup = select.querySelector('optgroup');
  const firstOption = select.options[0];
  assert.equal(select.querySelectorAll('optgroup').length, 2);

  // Syncing again with identical grouped options must NOT replace DOM nodes.
  fieldBinding.syncSettingRow(mount, descriptor, 'chalk', opts);
  assert.equal(select.querySelector('optgroup'), firstOptgroup, 'optgroup node survives unchanged sync');
  assert.equal(select.options[0], firstOption, 'option node survives unchanged sync');
  assert.equal(select.value, 'chalk');
});
