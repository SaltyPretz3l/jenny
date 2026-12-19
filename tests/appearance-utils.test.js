const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { assertDeclares, loadCascade, normalizeValue } = require('./helpers/css-cascade');
const {
  STORAGE_KEY,
  LEGACY_STORAGE_KEY,
  TYPE_SCALE_VERSION,
  applyAppearanceToDocument,
  getDefaultAppearancePreferences,
  getPaletteGroups,
  getPalettePresets,
  getSurfaceEffectPresets,
  getThemeBundles,
  getTypographyPresets,
  getFontScalePresets,
  loadAppearancePreferences,
  migrateStoredAppearancePreferences,
  normalizeAppearancePreferences,
  resolveEffectivePaletteId,
  resolvePaletteBootColors,
  resolvePaletteScheme,
  detectActiveThemeBundle,
  resolveThemeBundle,
  saveAppearancePreferences,
} = require('../shared/appearance-utils');

// The non-theme appearance axes at their defaults: every expected record
// below ends with them.
const DEFAULT_TAIL = {
  followSystemTheme: false,
  fontScaleId: 'default',
  chatWidthId: 'standard',
  teamDensityId: 'comfortable',
  startupAnimation: true,
  titlebarLoad: false,
  artifactAutoOpen: false,
};

function createStorage(initialValue) {
  const values = new Map();
  if (typeof initialValue === 'string') {
    values.set(STORAGE_KEY, initialValue);
  }
  return {
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
    removeItem(key) {
      values.delete(key);
    },
    values,
  };
}

// The named sheets under styles/ as one parsed cascade, for checks about what those sheets hold.
const styles = (...files) => loadCascade({ sheets: files.map((file) => `styles/${file}`) });
// Every value a cascade gives one property (custom properties included), in source order.
const valuesOf = (css, prop) => css.rules.flatMap((rule) => rule.declarations).filter(([name]) => name === prop).map(([, value]) => value);
const matchesValue = (value, want) => (want instanceof RegExp ? want.test(value) : value === normalizeValue(want));
// Fails unless a rule of the cascade sets `prop` to the wanted value (a string, or a RegExp).
const assertToken = (css, prop, want, message) => assert.ok(valuesOf(css, prop).some((value) => matchesValue(value, want)),
  `${message}: ${prop} is ${JSON.stringify(valuesOf(css, prop))}`);
// Fails unless a rule for `selector` gives `prop` a value the RegExp matches.
const assertUses = (css, selector, prop, pattern, message) => assert.ok(css.values(selector, prop).some((value) => pattern.test(value)), message || `${selector} { ${prop} } uses ${pattern}`);
// Rules whose selector or declarations mention the pattern.
const mentions = (css, pattern) => css.rules.filter((rule) => pattern.test(rule.selector)
  || rule.declarations.some(([prop, value]) => pattern.test(`${prop}: ${value}`)));
const schemeOf = (css) => /^(light|dark)/.exec(valuesOf(css, 'color-scheme')[0] || '')?.[1];

test('appearance presets expose the expected curated options', () => {
  assert.deepEqual(getPalettePresets().map((preset) => preset.id), [
    'midnight',
    'pewter',
    'obsidian',
    'darkroom',
    'slate',
    'chalk',
    'aurora',
    'paper',
    'woolly',
    'lexicon',
    'rocko',
    'jenny-day',
    'jenny-night',
  ]);
  assert.deepEqual(getTypographyPresets().map((preset) => preset.id), ['system', 'editorial', 'technical']);
  assert.deepEqual(getSurfaceEffectPresets().map((preset) => preset.id), [
    'none',
    'reactive-grid',
    'playlist-scroll',
    'atomic-burst',
    'circuit-trace',
    'context-weave',
    'aurora-ridge',
  ]);
  assert.equal(
    getSurfaceEffectPresets().some((preset) => preset.id === 'peripheral-garden'),
    false,
    'peripheral-garden (UIUX-039) had a full token surface but no bound controller and was removed'
  );
  assert.equal(
    getSurfaceEffectPresets().some((preset) => preset.id === 'circuit-trace-v3'),
    false,
    'Circuit Trace v3 should stay internally gated, not become a separate picker option'
  );
});

test('retired motion, sprite, and thread preferences are omitted from v2', () => {
  const normalized = normalizeAppearancePreferences({
    motionId: 'calm',
    explicitMotion: true,
    spriteHoloId: 'on',
    threadStyleId: 'bold-graph',
  });
  assert.equal(Object.hasOwn(normalized, 'motionId'), false);
  assert.equal(Object.hasOwn(normalized, 'explicitMotion'), false);
  assert.equal(Object.hasOwn(normalized, 'spriteHoloId'), false);
  assert.equal(Object.hasOwn(normalized, 'threadStyleId'), false);
});

test('a persisted timelineStyleId (retired preset) is dropped by normalization', () => {
  // The timeline-style preset (last value 'default'; 'explorer-minimal' retired
  // 2026-07-05) is gone: stored prefs still carrying it must normalize without it.
  const normalized = normalizeAppearancePreferences({ timelineStyleId: 'explorer-minimal' });
  assert.equal(Object.hasOwn(normalized, 'timelineStyleId'), false);
});

test('light appearance palettes are exactly those whose CSS declares color-scheme: light', () => {
  // Derive light/dark from each palette's authoritative `color-scheme` declaration
  // rather than a hand-maintained exclusion list, so new dark palettes need no edit here.
  const lightPaletteIds = getPalettePresets()
    .map((preset) => preset.id)
    .filter((id) => {
      // midnight has no palette-*.css; its baseline lives in foundation.css (color-scheme: dark).
      if (id === 'midnight') return false;
      return valuesOf(styles(`palette-${id}.css`), 'color-scheme').some((value) => /^light/.test(value));
    });
  assert.deepEqual(lightPaletteIds, ['chalk', 'paper', 'woolly', 'jenny-day']);
});

test('theme bundles expose the curated default and lexicon bundle mappings', () => {
  assert.deepEqual(getThemeBundles().map((bundle) => bundle.id), [
    'jenny-default',
    'pewter',
    'obsidian',
    'slate',
    'chalk',
    'aurora',
    'lexicon',
    'rocko',
    'jenny-day',
    'jenny-night',
  ]);
  assert.deepEqual(resolveThemeBundle('chalk'), {
    id: 'chalk',
    label: 'Chalk',
    description: 'Blank-space reading surface in daylight: flat light canvas, no ambient background effect, deep slate-blue accents.',
    preferences: {
      paletteId: 'chalk',
      typographyId: 'system',
      surfaceEffectId: 'none',
      composerHoloId: 'on',
      ...DEFAULT_TAIL,
    },
  });
  assert.deepEqual(resolveThemeBundle('lexicon'), {
    id: 'lexicon',
    label: 'Lexicon',
    description: 'Dark editorial palette with a quiet, text-forward chrome.',
    preferences: {
      paletteId: 'lexicon',
      typographyId: 'editorial',
      surfaceEffectId: 'none',
      composerHoloId: 'on',
      ...DEFAULT_TAIL,
    },
  });
  assert.deepEqual(resolveThemeBundle('rocko'), {
    id: 'rocko',
    label: 'Retro Teal',
    description: 'Teal + orange 90s palette with a bright, playful shell.',
    preferences: {
      paletteId: 'rocko',
      typographyId: 'system',
      surfaceEffectId: 'none',
      composerHoloId: 'on',
      ...DEFAULT_TAIL,
    },
  });
  assert.deepEqual(resolveThemeBundle('slate'), {
    id: 'slate',
    label: 'Slate',
    description: 'Blank-space reading surface — flat dark canvas, no ambient background effect, crisp ice-blue holo accents.',
    preferences: {
      paletteId: 'slate',
      typographyId: 'system',
      surfaceEffectId: 'none',
      composerHoloId: 'on',
      ...DEFAULT_TAIL,
    },
  });
});

test('detectActiveThemeBundle returns the matching bundle when appearance axes align', () => {
  assert.equal(
    detectActiveThemeBundle({
      paletteId: 'lexicon',
      typographyId: 'editorial',
      surfaceEffectId: 'none',
      composerHoloId: 'on',
    })?.id,
    'lexicon'
  );
  assert.equal(
    detectActiveThemeBundle({
      paletteId: 'lexicon',
      typographyId: 'editorial',
      surfaceEffectId: 'none',
      composerHoloId: 'off',
    }),
    null
  );
});

test('normalizeAppearancePreferences falls back to defaults for unknown values', () => {
  assert.deepEqual(
    normalizeAppearancePreferences({
      paletteId: 'paper',
      typographyId: 'unknown',
      motionId: 'wild',
    }),
    {
      paletteId: 'paper',
      typographyId: 'system',
      surfaceEffectId: 'none',
      composerHoloId: 'on',
      ...DEFAULT_TAIL,
    }
  );
});

test('normalizeAppearancePreferences coerces legacy composer holo presets to on', () => {
  ['subtle', 'balanced', 'intense'].forEach((legacyId) => {
    const normalized = normalizeAppearancePreferences({ composerHoloId: legacyId });
    assert.equal(normalized.composerHoloId, 'on');
  });
  assert.equal(normalizeAppearancePreferences({ composerHoloId: 'off' }).composerHoloId, 'off');
  assert.equal(normalizeAppearancePreferences({}).composerHoloId, 'on');
});

test('palette presets expose curated Essentials, Signature, and Expressive groups covering all 13 palettes', () => {
  const groups = getPaletteGroups();
  assert.deepEqual(
    groups.map((group) => group.id),
    ['essentials', 'signature', 'expressive']
  );
  const groupIds = new Set(groups.map((group) => group.id));
  const byGroup = Object.fromEntries(groups.map((group) => [group.id, [...group.paletteIds]]));
  assert.deepEqual(byGroup, {
    essentials: ['slate', 'chalk', 'pewter', 'obsidian', 'darkroom', 'paper'],
    signature: ['midnight', 'aurora', 'lexicon'],
    expressive: ['woolly', 'rocko', 'jenny-day', 'jenny-night'],
  });
  const presetMap = new Map(getPalettePresets().map((preset) => [preset.id, preset]));
  const seen = new Set();
  for (const group of groups) {
    for (const id of group.paletteIds) {
      assert.equal(seen.has(id), false, `duplicate palette ${id} in PALETTE_GROUPS`);
      seen.add(id);
      const preset = presetMap.get(id);
      assert.ok(preset, `${id} exists in PALETTE_PRESETS`);
      assert.equal(preset.group, group.id, `${id} group matches ${group.id}`);
    }
  }
  assert.equal(seen.size, presetMap.size, 'every registered palette belongs to one group');
  for (const preset of getPalettePresets()) {
    assert.ok(groupIds.has(preset.group), `${preset.id} carries a valid group (${preset.group})`);
  }
});

test('applyAppearanceToDocument lets palette CSS own holo opacity when composerHoloId is on, and zeroes it when off', () => {
  const style = new Map();
  const root = {
    dataset: {},
    style: {
      setProperty(name, value) { style.set(name, String(value)); },
      removeProperty(name) { style.delete(name); },
    },
  };

  applyAppearanceToDocument(root, { paletteId: 'slate', composerHoloId: 'off' });
  assert.equal(root.dataset.composerHolo, 'off');
  assert.equal(style.get('--composer-holo-opacity-active'), '0');
  assert.equal(style.get('--composer-holo-opacity-streaming'), '0');
  assert.equal(style.get('--composer-holo-draw-glow-alpha-scale'), '0');

  applyAppearanceToDocument(root, { paletteId: 'slate', composerHoloId: 'on' });
  assert.equal(root.dataset.composerHolo, 'on');
  assert.equal(style.has('--composer-holo-opacity-active'), false, 'palette CSS owns active holo opacity');
  assert.equal(style.has('--composer-holo-opacity-streaming'), false, 'palette CSS owns streaming holo opacity');
  assert.equal(style.has('--composer-holo-draw-glow-alpha-scale'), false, 'palette CSS owns glow alpha scale');
  assert.equal(style.get('--composer-holo-opacity-idle'), '1');
  assert.equal(style.get('--composer-holo-draw-enabled'), '1');
});

test('normalizeAppearancePreferences falls back to none for retired surface effects and still matches Lexicon', () => {
  const normalized = normalizeAppearancePreferences({
    paletteId: 'lexicon',
    typographyId: 'editorial',
    surfaceEffectId: 'pretext-drift',
    composerHoloId: 'on',
  });

  assert.equal(normalized.surfaceEffectId, 'none');
  assert.equal(detectActiveThemeBundle(normalized)?.id, 'lexicon');
});

// UIUX-039: peripheral-garden was a surface-effect preset with a full CSS
// token surface but no JS controller ever bound to it (no
// renderer/peripheral-garden/index.js) — an advertised surface without a
// runtime owner. Removed from SURFACE_EFFECT_PRESETS; any old persisted
// preference migrates to 'none' via normalizePresetId, same repair path
// already covered above for other retired effects.
// Rescued from the retired tests/appearance-darkroom.test.js (2026-08-21):
// the Darkroom *palette* survives the removal of the Darkroom theme bundle and
// the living-ink effect, so a persisted paletteId must still round-trip.
test('the darkroom palette stays selectable after its theme bundle and effect were removed', () => {
  assert.equal(normalizeAppearancePreferences({ paletteId: 'darkroom' }).paletteId, 'darkroom');
  assert.ok(getPalettePresets().some((preset) => preset.id === 'darkroom'));
  assert.equal(
    getThemeBundles().some((bundle) => bundle.id === 'darkroom'),
    false,
    'the curated Darkroom bundle was removed on 2026-08-21 (D2); the palette was not'
  );
});

// Surface Effects review 2026-08-21 (D1/D3): Doodle Field and Living Ink were
// removed outright. normalizePresetId is the only migration every existing
// install has, so assert it explicitly rather than leaning on the
// peripheral-garden case to cover it by implication.
test('persisted doodle-field and darkroom-living-ink surface effects migrate to none', () => {
  ['doodle-field', 'darkroom-living-ink'].forEach((retiredId) => {
    const normalized = normalizeAppearancePreferences({
      paletteId: 'midnight',
      typographyId: 'system',
      surfaceEffectId: retiredId,
      composerHoloId: 'on',
    });
    assert.equal(normalized.surfaceEffectId, 'none', retiredId + ' should migrate to none');
  });
  const effectIds = getSurfaceEffectPresets().map((preset) => preset.id);
  assert.equal(effectIds.includes('doodle-field'), false);
  assert.equal(effectIds.includes('darkroom-living-ink'), false);
});

test('normalizeAppearancePreferences migrates a persisted peripheral-garden surface effect to none', () => {
  const normalized = normalizeAppearancePreferences({
    paletteId: 'midnight',
    typographyId: 'system',
    surfaceEffectId: 'peripheral-garden',
    composerHoloId: 'on',
  });

  assert.equal(normalized.surfaceEffectId, 'none');
});

test('loadAppearancePreferences returns defaults when storage is empty or invalid', () => {
  assert.deepEqual(loadAppearancePreferences(createStorage()), getDefaultAppearancePreferences());
  assert.deepEqual(loadAppearancePreferences(createStorage('{bad json')), getDefaultAppearancePreferences());
});

test('v1 appearance storage migrates once to v2 and drops retired preferences', () => {
  const values = new Map([[LEGACY_STORAGE_KEY, JSON.stringify({
    paletteId: 'paper',
    motionId: 'calm',
    explicitMotion: true,
    spriteHoloId: 'on',
    threadStyleId: 'bold-graph',
  })]]);
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };

  const migrated = loadAppearancePreferences(storage);
  assert.equal(migrated.paletteId, 'paper');
  assert.equal(Object.hasOwn(migrated, 'motionId'), false);
  assert.deepEqual(JSON.parse(values.get(STORAGE_KEY)), { ...migrated, typeScaleVersion: TYPE_SCALE_VERSION });
  assert.equal(values.has(LEGACY_STORAGE_KEY), false);
});

test('failed v1 migration retains legacy storage while returning bounded normalized state', () => {
  const legacyRaw = JSON.stringify({ paletteId: 'pewter', motionId: 'expressive' });
  const storage = {
    getItem: (key) => key === LEGACY_STORAGE_KEY ? legacyRaw : null,
    setItem() { throw new Error('quota exceeded'); },
    removeItem() { assert.fail('legacy must remain when v2 write fails'); },
  };

  const migrated = loadAppearancePreferences(storage);
  assert.equal(migrated.paletteId, 'pewter');
  assert.equal(Object.hasOwn(migrated, 'motionId'), false);
});

test('fresh-install default is Slate + Technical at the rebased Default text size (owner review 2026-09-28)', () => {
  const fresh = getDefaultAppearancePreferences();
  assert.equal(fresh.paletteId, 'slate');
  assert.equal(fresh.followSystemTheme, true);
  assert.equal(fresh.titlebarLoad, true);
  assert.equal(fresh.artifactAutoOpen, true);
  assert.equal(fresh.typographyId, 'technical');
  assert.equal(resolveEffectivePaletteId(fresh, () => ({ matches: true })), 'chalk');
  assert.equal(resolveEffectivePaletteId(fresh, () => ({ matches: false })), 'slate');
  assert.equal(resolveEffectivePaletteId({ paletteId: 'obsidian', followSystemTheme: false }, () => ({ matches: true })), 'obsidian');
  // The 2026-09-28 role-scale rebase made Default ~17-20% larger, retiring the
  // Extra Large fresh-install workaround.
  assert.equal(fresh.fontScaleId, 'default');
  assert.equal(fresh.surfaceEffectId, 'none');
  // A brand-new profile should read as the named "Jenny Default" bundle,
  // not "Custom", so Settings shows a recognizable selection.
  assert.equal(detectActiveThemeBundle(fresh)?.id, 'jenny-default');
});

test('normalizing partial/empty stored prefs keeps the conservative none surface', () => {
  // Existing users with missing fields must not get a surprise animated surface.
  assert.equal(normalizeAppearancePreferences({}).surfaceEffectId, 'none');
  assert.equal(normalizeAppearancePreferences({}).paletteId, 'midnight');
});

test('loadAppearancePreferences preserves stored legacy surface effects', () => {
  const storage = createStorage(JSON.stringify({
    paletteId: 'midnight',
    typographyId: 'system',
    surfaceEffectId: 'reactive-grid',
  }));

  assert.deepEqual(loadAppearancePreferences(storage), {
    paletteId: 'midnight',
    typographyId: 'system',
    surfaceEffectId: 'reactive-grid',
    composerHoloId: 'on',
    ...DEFAULT_TAIL,
  });
});

test('saveAppearancePreferences stores normalized preferences and round-trips through load', () => {
  const storage = createStorage();

  const saved = saveAppearancePreferences(storage, {
    paletteId: 'pewter',
    typographyId: 'technical',
    composerHoloId: 'on',
  });

  assert.deepEqual(saved, {
    paletteId: 'pewter',
    typographyId: 'technical',
    surfaceEffectId: 'none',
    composerHoloId: 'on',
    ...DEFAULT_TAIL,
  });
  assert.deepEqual(loadAppearancePreferences(storage), saved);
});

test('saveAppearancePreferences keeps the committed v2 value when legacy cleanup fails', () => {
  const values = new Map([[LEGACY_STORAGE_KEY, JSON.stringify({ paletteId: 'paper' })]]);
  const storage = {
    getItem(key) { return values.get(key) || null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem() { throw new Error('storage cleanup blocked'); },
  };

  const saved = saveAppearancePreferences(storage, { paletteId: 'pewter' });

  assert.equal(saved.paletteId, 'pewter');
  assert.deepEqual(JSON.parse(values.get(STORAGE_KEY)), { ...saved, typeScaleVersion: TYPE_SCALE_VERSION });
  assert.deepEqual(loadAppearancePreferences(storage), saved);
});

test('applyAppearanceToDocument writes appearance ids onto the root dataset', () => {
  const appliedStyle = new Map();
  const removedStyle = new Set();
  const root = {
    dataset: {},
    style: {
      setProperty(name, value) {
        appliedStyle.set(name, value);
      },
      removeProperty(name) {
        removedStyle.add(name);
        appliedStyle.delete(name);
      },
    },
  };

  const result = applyAppearanceToDocument(root, {
    paletteId: 'paper',
    typographyId: 'editorial',
    composerHoloId: 'off',
    spriteHoloId: 'on',
    threadStyleId: 'bold-graph',
  });

  assert.deepEqual(result, {
    paletteId: 'paper',
    typographyId: 'editorial',
    surfaceEffectId: 'none',
    composerHoloId: 'off',
    ...DEFAULT_TAIL,
  });
  assert.deepEqual(root.dataset, {
    palette: 'paper',
    scheme: 'light',
    followSystemTheme: 'off',
    typography: 'editorial',
    motion: 'standard',
    surfaceEffect: 'none',
    composerHolo: 'off',
    threadStyle: 'subtle',
    fontScale: 'default',
    chatWidth: 'standard',
    teamDensity: 'comfortable',
    startupAnimation: 'on',
    titlebarLoad: 'off',
    artifactAutoOpen: 'off',
  });
  assert.equal(root.dataset.timelineStyle, undefined);
  assert.equal(appliedStyle.get('--font-scale'), '1.2');
  assert.equal(appliedStyle.get('--composer-holo-draw-enabled'), '0');
  assert.equal(appliedStyle.get('--composer-holo-shell-ring-strength'), '0%');
  assert.equal(appliedStyle.get('--composer-holo-shell-glow-strength'), '0%');
  assert.equal([...appliedStyle.keys()].some((name) => name.startsWith('--sprite-holo')), false);
  assert.equal(appliedStyle.has('--thread-dot-size'), false);
  assert.equal(appliedStyle.has('--thread-dot-hit-size'), false);
  assert.equal(removedStyle.has('--thread-rail-opacity'), true);
  assert.equal(removedStyle.has('--thread-node-gap'), true);
  assert.equal(appliedStyle.get('--thread-holo-scale'), '0.42');
});

test('every palette preset declares the scheme its sheet declares, and applying stamps data-scheme', () => {
  for (const preset of getPalettePresets()) {
    assert.ok(preset.scheme === 'light' || preset.scheme === 'dark', `${preset.id} declares light or dark`);
    // midnight has no palette-*.css; its baseline lives in foundation.css (color-scheme: dark).
    const scheme = schemeOf(preset.id === 'midnight' ? styles('foundation.css') : styles(`palette-${preset.id}.css`));
    assert.ok(scheme, `${preset.id} sheet declares a color-scheme`);
    assert.equal(preset.scheme, scheme, `${preset.id} scheme matches its sheet`);
    assert.equal(resolvePaletteScheme(preset.id), preset.scheme);
  }
  assert.equal(resolvePaletteScheme('midnight'), 'dark');
  assert.equal(resolvePaletteScheme('no-such-palette'), 'dark', 'an unknown id falls back to the dark baseline');

  const root = { dataset: {}, style: { setProperty() {}, removeProperty() {} } };
  applyAppearanceToDocument(root, { paletteId: 'chalk' });
  assert.equal(root.dataset.scheme, 'light');
  applyAppearanceToDocument(root, { paletteId: 'paper' });
  assert.equal(root.dataset.scheme, 'light');
  applyAppearanceToDocument(root, { paletteId: 'obsidian' });
  assert.equal(root.dataset.scheme, 'dark');
});

test('the retired signal palette id loads as obsidian everywhere a palette id is normalised', () => {
  assert.equal(getPalettePresets().some((preset) => preset.id === 'signal'), false);
  assert.equal(normalizeAppearancePreferences({ paletteId: 'signal' }).paletteId, 'obsidian');
  assert.equal(normalizeAppearancePreferences({ paletteId: ' Signal ' }).paletteId, 'obsidian');
  assert.equal(loadAppearancePreferences(createStorage(JSON.stringify({ paletteId: 'signal' }))).paletteId, 'obsidian');
  assert.equal(migrateStoredAppearancePreferences({ paletteId: 'signal' }).paletteId, 'obsidian');
  assert.equal(saveAppearancePreferences(createStorage(), { paletteId: 'signal' }).paletteId, 'obsidian');
  assert.deepEqual(resolvePaletteBootColors('signal'), resolvePaletteBootColors('obsidian'));
  assert.notEqual(resolvePaletteBootColors('signal'), null);
  assert.equal(resolvePaletteScheme('signal'), 'dark');
  const root = { dataset: {}, style: { setProperty() {}, removeProperty() {} } };
  applyAppearanceToDocument(root, { paletteId: 'signal' });
  assert.equal(root.dataset.palette, 'obsidian');
});

test('stored preferences carrying spriteHoloId load without error and without effect', () => {
  const stored = { paletteId: 'slate', composerHoloId: 'off', spriteHoloId: 'on' };
  const loaded = loadAppearancePreferences(createStorage(JSON.stringify(stored)));
  assert.equal(loaded.paletteId, 'slate');
  assert.equal(loaded.composerHoloId, 'off');
  assert.equal(Object.hasOwn(loaded, 'spriteHoloId'), false);
  assert.deepEqual(
    normalizeAppearancePreferences(stored),
    normalizeAppearancePreferences({ paletteId: 'slate', composerHoloId: 'off' })
  );
});

// W3 finding, left as text on purpose: styles/command-palette.css gives both `:focus-visible` rules `outline: none`
// and no focus token. These two patterns pass only because `[\s\S]*?` runs on into later rules, so they do not
// pin what their messages say. Moving them onto the parsed rules fails them; the owner decides what the pin should be.
test('command palette focus states expose a visible tokenized keyboard focus affordance', () => {
  const commandPaletteCss = fs.readFileSync(path.join(__dirname, '..', 'styles', 'command-palette.css'), 'utf8');

  assert.match(
    commandPaletteCss,
    /\.command-palette-input:focus-visible\s*\{[\s\S]*?(box-shadow|border-color|background):[\s\S]*?var\(--focus-outline/,
    'command palette input focus-visible should include a visible focus token'
  );
  assert.match(
    commandPaletteCss,
    /\.command-palette-list:focus-visible\s*\{[\s\S]*?var\(--focus-outline/,
    'command palette listbox focus-visible should include a visible focus token'
  );
});

test('shared palette semantics keep the Home orbit-field and Settings shell wired to global theme tokens', () => {
  const rootDir = path.resolve(__dirname, '..');
  const foundation = styles('foundation.css');
  const foundationTokens = styles('foundation.css', 'foundation-widget-tokens.css');
  const home = styles('views-home-artifacts.css');
  const composer = styles('chat-composer.css');
  // Quiet-timeline overhaul (2026-07-05): reasoning-row styling moved into the
  // unified machinery grammar, which consumes the --tl-* timeline contract
  // (chat-timeline-tokens.css) instead of the legacy --widget-thinking-* set.
  const machinery = styles('chat-machinery.css');
  // Scoped to the settings sheets by name.
  const settings = styles('settings.css', 'settings-foundation.css', 'settings-nav.css', 'settings-sections.css',
    'settings-control-tower.css', 'settings-controls.css', 'settings-responsive.css', 'settings-grid.css');
  const paletteFiles = getPalettePresets()
    .map((preset) => `palette-${preset.id}.css`)
    .filter((fileName) => fs.existsSync(path.join(rootDir, 'styles', fileName)));
  assert.ok(
    paletteFiles.includes('palette-rocko.css'),
    'shared semantic palette coverage should include Rocko while it is an active palette CSS file'
  );
  assertToken(foundation, '--mat-live-accent', 'var(--accent-cyan)', 'midnight foundation should expose the live accent semantic');
  assertToken(foundation, '--mat-live-border', 'color-mix(in srgb, var(--mat-live-accent) 10%, var(--border-subtle))',
    'midnight foundation should tint the live border from the live accent semantic');
  // --mermaid-node-label-* retired from foundation (Artifact WS1): Mermaid
  // node colors are formula-derived from the palette accent in
  // renderer-mermaid-theme-utils.js; the tokens remain optional overrides
  // that a palette may declare, so their absence here is the contract.
  assert.deepEqual(mentions(foundation, /--mermaid-node-label-(?:bg|border|text):/), [],
    'foundation must not re-hardcode Mermaid node label colors (WS1 formulas own them)');
  for (const token of ['nav', 'masthead', 'panel', 'field']) {
    assertToken(foundation, `--settings-shell-${token}-bg`, /./, `foundation should expose the shared settings ${token} surface token`);
  }
  // UIUX-039: peripheral-garden's token surface was removed with the preset
  // (no bound controller ever consumed it) — assert absence, not presence.
  assert.deepEqual(mentions(foundation, /--widget-peripheral-garden-/), [],
    'foundation must not carry orphaned peripheral-garden tokens (UIUX-039, preset removed)');

  const PALETTE_TOKENS = [
    '--mat-live-accent', '--widget-face-glow-color', '--widget-face-aura-primary', '--widget-face-aura-secondary',
    '--widget-face-shine-color', '--surface-composer-signal-background', '--widget-composer-signal-border',
    '--settings-shell-accent', '--settings-shell-nav-bg', '--settings-shell-masthead-bg', '--settings-shell-panel-bg', '--settings-shell-field-bg',
  ];
  for (const paletteFile of paletteFiles) {
    const palette = styles(paletteFile);
    assertToken(palette, '--mat-live-border', /^color-mix\(in srgb,\s*.+var\(--border-subtle\)\s*\)$/, `${paletteFile} should tint the live border semantic`);
    for (const token of PALETTE_TOKENS) assertToken(palette, token, /./, `${paletteFile} should expose the shared token`);
    // --mermaid-node-label-* retired from the per-palette mandatory set
    // (Artifact WS1): node colors are formula-derived from the palette
    // accent; a palette MAY still declare them as deliberate overrides,
    // but none of the shipped palettes do.
    assert.deepEqual(mentions(palette, /--mermaid-node-label-(?:bg|border|text):/), [],
      `${paletteFile} must not re-hardcode Mermaid node label colors (WS1 formulas own them)`);
    assert.deepEqual(mentions(palette, /--widget-peripheral-garden-/), [],
      `${paletteFile} must not carry orphaned peripheral-garden tokens (UIUX-039, preset removed)`);
  }

  assertToken(home, '--home-live-accent', 'var(--mat-live-accent)', 'Home should inherit the live accent semantic rather than a local accent pick');
  assertToken(home, '--home-orbit-glow', 'var(--widget-face-glow-color)', 'Home should inherit the shared orbit glow token');
  assertToken(home, '--home-orbit-aura-primary', 'var(--widget-face-aura-primary)', 'Home should inherit the shared orbit primary aura token');
  assertToken(home, '--home-orbit-aura-secondary', 'var(--widget-face-aura-secondary)', 'Home should inherit the shared orbit secondary aura token');
  assertToken(home, '--home-orbit-shine', 'var(--widget-face-shine-color)', 'Home should derive orbit shine from the shared face shine token');
  assertToken(foundation, '--surface-composer-signal-background', /./, 'foundation should expose the shared composer signal surface token');
  assertToken(foundationTokens, '--widget-composer-signal-border', /./, 'foundation token surface should expose the shared composer signal border token');
  assert.ok(mentions(composer, /var\(--surface-composer-signal-background\)/).length > 0,
    'chat composer styling should consume the shared composer signal surface token');
  assert.ok(mentions(composer, /var\(--widget-composer-signal-border\)/).length > 0,
    'chat composer styling should consume the shared composer signal border token');
  const consumes = (token, message) => assert.ok(mentions(machinery, new RegExp(`var\\(${token}\\)`)).length > 0, message);
  consumes('--tl-row-hover', 'machinery rows should consume the shared timeline hover token');
  consumes('--tl-status-active', 'machinery styling should derive status hues from the --tl-status-* aliases');
  consumes('--tl-font-ui', 'machinery styling should consume the timeline UI type token');
  consumes('--tl-font-detail', 'expanded machinery panels should consume the timeline detail type token');
  assert.deepEqual(mentions(machinery, /--widget-thinking-/), [], 'machinery styling must not reach back to the legacy --widget-thinking-* namespace');
  assert.ok(valuesOf(machinery, 'font').includes('inherit'), 'reasoning row styling should inherit the active shell typography');
  // The contract is "never pin a face; always resolve through the preference",
  // not "never write font-family". The blanket ban predated --font-family-mono
  // becoming preset-scoped, and it forced the file's <pre> blocks to rely on a
  // global pre/code reset that does not exist in styles/ — so they rendered in
  // the UA fixed font instead of the app's mono face. Every font-family here
  // must go through a --font-family-* token; literal families stay banned.
  const machineryFamilies = machinery.rules.flatMap((rule) => rule.declarations)
    .filter(([prop]) => prop.endsWith('font-family')).map(([, value]) => value);
  assert.ok(
    machineryFamilies.length > 0,
    'expected at least one font-family declaration (code surfaces need the mono token)'
  );
  for (const declaration of machineryFamilies) {
    assert.match(declaration, /^var\(--font-family-[a-z]+\)$/, `machinery font-family must resolve through a token, got: ${declaration}`);
  }
  consumes('--motion-duration-fast', 'reasoning row styling should consume the shared fast motion token');
  consumes('--motion-duration-regular', 'reasoning row styling should consume the shared regular motion token');
  // Custom-property *definitions* (e.g. `--reasoning-reveal-duration: 380ms;`)
  // are the sanctioned way to introduce a tunable motion knob — the soft-landing
  // reveal defines its own `--reasoning-reveal-*` tokens in `:root`. The contract
  // forbids hardcoding raw durations in actual transition/animation *usages*, so
  // the token declarations are left out before asserting no bare `ms` remains.
  const usages = [
    ...machinery.rules.flatMap((rule) => rule.declarations).filter(([prop]) => !prop.startsWith('--')).map(([prop, value]) => `${prop}: ${value}`),
    ...machinery.atBlocks('@keyframes').map((block) => block.body),
  ];
  assert.deepEqual(usages.filter((text) => /\b\d+ms\b/.test(text)), [],
    'reasoning row styling should not hardcode motion durations in transition/animation usages');
  // The nav rail is a flush column (no panel surface); its theme wiring is the
  // active-item surface token and the shared rail divider between groups.
  assertUses(settings, '.settings-nav-item.active', 'background', /var\(--rail-current-bg\)/,
    'active settings nav item should consume the shared current-row token');
  assertUses(settings, '.settings-nav-group + .settings-nav-group', 'border-top', /var\(--rail-divider\)/,
    'settings nav groups should be separated by the shared rail divider token');
  // 2026-07 open-sections polish: section cards are flush (no panel surface);
  // theme wiring is the header hairline.
  assertUses(settings, '.settings-card-header', 'border-bottom', /var\(--settings-shell-muted-border\)/,
    'settings card headers should consume the shared settings shell border token');
});

test('team chat density: one key, comfortable unless compact, on the root, kept by Reset Appearance, never in a bundle', () => {
  const utils = require('../shared/appearance-utils');
  assert.equal(normalizeAppearancePreferences({}).teamDensityId, 'comfortable');
  assert.equal(normalizeAppearancePreferences({ teamDensityId: ' Compact ' }).teamDensityId, 'compact');
  assert.equal(normalizeAppearancePreferences({ teamDensityId: 'tight' }).teamDensityId, 'comfortable', 'unknown is comfortable');
  assert.equal(getDefaultAppearancePreferences().teamDensityId, 'comfortable');
  assert.equal(utils.APPEARANCE_PAGE_KEYS.includes('teamDensityId'), false, 'row 193: the row sits on the Team page, so Reset Appearance keeps it');
  const root = { dataset: {} };
  applyAppearanceToDocument(root, { teamDensityId: 'compact' });
  assert.equal(root.dataset.teamDensity, 'compact');
  applyAppearanceToDocument(root, {});
  assert.equal(root.dataset.teamDensity, 'comfortable');
  assert.ok(getThemeBundles().every((bundle) => bundle.preferences.teamDensityId === 'comfortable'), 'no bundle sets it');
  assert.equal('teamDensityId' in utils.pickThemeBundleAxes({ teamDensityId: 'compact' }), false, 'a bundle switch keeps it');
});

test('font scale presets expose the curated text-size ladder', () => {
  assert.deepEqual(getFontScalePresets().map((preset) => preset.id), [
    'small',
    'default',
    'large',
  ]);
  // Each preset carries the numeric multiplier the apply step writes to
  // --font-scale. Default is the old Extra Large (1.2) with one 0.1 step
  // either side (owner, 2026-09-29).
  const byId = Object.fromEntries(getFontScalePresets().map((p) => [p.id, p.value]));
  assert.equal(byId.default, 1.2);
  assert.equal(byId.small, 1.1);
  assert.equal(byId.large, 1.3);
  assert.equal(byId.xlarge, undefined, 'xlarge is retired');
});

test('normalizeAppearancePreferences defaults and coerces fontScaleId', () => {
  assert.equal(normalizeAppearancePreferences({}).fontScaleId, 'default');
  assert.equal(normalizeAppearancePreferences({ fontScaleId: 'LARGE' }).fontScaleId, 'large');
  assert.equal(normalizeAppearancePreferences({ fontScaleId: 'bogus' }).fontScaleId, 'default');
  assert.equal(normalizeAppearancePreferences({ fontScaleId: 'xlarge' }).fontScaleId, 'default', 'a live retired id falls back');
});

test('applyAppearanceToDocument writes the resolved --font-scale multiplier and dataset id', () => {
  const appliedStyle = new Map();
  const root = {
    dataset: {},
    style: {
      setProperty(name, value) {
        appliedStyle.set(name, value);
      },
    },
  };

  applyAppearanceToDocument(root, { fontScaleId: 'large' });
  assert.equal(root.dataset.fontScale, 'large');
  assert.equal(appliedStyle.get('--font-scale'), '1.3');

  applyAppearanceToDocument(root, {});
  assert.equal(root.dataset.fontScale, 'default');
  assert.equal(appliedStyle.get('--font-scale'), '1.2');
});

test('one text-size axis: role tokens multiply --font-scale and the chat timeline aliases them', () => {
  const foundation = styles('foundation.css');
  // The role tokens multiply by --font-scale at the Default sizes.
  for (const [role, px] of [['caption', 12], ['footnote', 13], ['code', 13], ['body', 14], ['prose', 16], ['heading', 16], ['title', 20]]) {
    assertToken(foundation, `--font-size-${role}`, `calc(${px}px * var(--font-scale, 1))`, role);
  }
  // Legacy t-shirt tokens alias the roles rather than carrying their own px.
  assertToken(foundation, '--font-size-xs', 'var(--font-size-caption)', 'legacy alias');
  assertToken(foundation, '--font-size-base', 'var(--font-size-footnote)', 'legacy alias');
  const timeline = styles('chat-timeline-tokens.css');
  assertToken(timeline, '--tl-font-prose', 'var(--font-size-prose)', 'timeline alias');
  assertToken(timeline, '--tl-font-meta', 'var(--font-size-caption)', 'timeline alias');
  // The stylesheet seeds the Default preset's multiplier so the pre-script
  // paint is the same size as the applied one.
  assertToken(foundation, '--font-scale', '1.2', 'seeded multiplier');
  // The clamp-based display alias distributes the factor across the vw arm too.
  assertToken(foundation, '--font-size-display-1', 'clamp(calc(76px * var(--font-scale, 1)), calc(8.8vw * var(--font-scale, 1)), calc(126px * var(--font-scale, 1)))', 'display alias');
  // --font-scale must NOT touch the spacing scale (overall app zoom owns that).
  assert.deepEqual(valuesOf(foundation, '--space-4').filter((value) => /var\(--font-scale/.test(value)), []);

  // The retired chat zoom factor no longer reaches any stylesheet.
  const files = fs.readdirSync(path.join(__dirname, '..', 'styles')).filter((name) => name.endsWith('.css'));
  assert.deepEqual(mentions(styles(...files), /var\(--chat-zoom-factor/).map((rule) => `${rule.sheet}: ${rule.selector}`), [], 'a stylesheet still reads --chat-zoom-factor');
});

test('Chats and Settings share a flat rail visual contract without reviving active-rail clutter', () => {
  const foundation = styles('foundation.css');
  const shellChrome = styles('shell-chrome.css');
  const chats = styles('chats-panel.css');
  const settingsNav = styles('settings-nav.css');
  const searchAsset = fs.readFileSync(
    path.join(__dirname, '..', 'renderer', 'inventory', 'assets', 'search.svg'),
    'utf8'
  );

  for (const token of [
    'rail-divider',
    'rail-hover-bg',
    'rail-selected-bg',
    'rail-search-bg',
    'rail-search-border',
    'rail-search-focus-border',
    'rail-scrollbar-color',
  ]) {
    assertToken(foundation, `--${token}`, /./, `foundation exposes --${token}`);
  }
  assertToken(foundation, '--rail-current-bg', /var\(--accent\) 14%/, 'Settings, Chats and Team share the accent current-row fill (row 250)');
  assert.ok(shellChrome.rulesFor('.rail-search-field').length > 0);
  assert.ok(mentions(shellChrome, /renderer\/inventory\/assets\/search\.svg/).length > 0);
  assertUses(settingsNav, '.settings-nav-item.active', 'background', /var\(--rail-current-bg\)/);

  const selectedRules = chats.rulesFor('.session-row.active').filter((rule) => rule.selectors.includes('.session-row.active:is(:hover, :focus-within)'));
  assert.ok(selectedRules.length > 0, 'the selected row shares one rule with its hover form');
  assert.ok(selectedRules.some((rule) => new Map(rule.declarations).get('background')?.includes('var(--rail-current-bg)')));
  assert.deepEqual(selectedRules.flatMap((rule) => rule.declarations).filter(([prop, value]) => /border-left|box-shadow|glow|sidebar-active-rail/.test(`${prop}: ${value}`)), []);
  assert.deepEqual(mentions(chats, /--sidebar-active-rail|\.conversation-state-badge/), []);
  assertToken(foundation, '--font-size-2xl', 'var(--font-size-title)', 'title alias');
  assertDeclares(chats, '.sidebar-title', { 'font-size': /^var\(--font-size-heading\)/ });
  assertDeclares(chats, '.session-row', { 'grid-template-columns': 'minmax(0, 1fr)' });
  assertDeclares(chats, '.session-row__menu', { width: '32px', height: '32px' });
  assertDeclares(chats, '.session-row__open', { display: 'flex', gap: 'var(--space-4)' });
  const dotDeclared = chats.rulesFor('.session-row__dot').flatMap((rule) => rule.declarations);
  assert.deepEqual(dotDeclared.filter(([prop, value]) => (prop === 'display' && /^none/.test(value)) || prop === 'order'), []);
  assertDeclares(chats, '.session-row[data-session-dominant-state="streaming"] .session-row__dot', { background: /^var\(--sidebar-state-streaming-color\)/ });
  assert.deepEqual(mentions(chats, /data-session-last-outcome="completed"/), [], 'the grey finished dot is retired');
  assert.deepEqual(chats.rulesFor('.session-row.active .session-row__menu').flatMap((rule) => rule.declarations).filter(([prop]) => prop === 'opacity'), [], 'the selected row has no resting menu');
  assertDeclares(chats, '.session-row:is([data-session-dominant-state="idle"], [data-session-dominant-state="open"])[data-session-last-outcome="failed"] .session-row__dot',
    { background: /^var\(--text-danger-emphasis\)/ });
  const NARROW = '@container viewpanel (max-width: 279px)';
  assert.ok(chats.rulesMatching(() => true, { at: NARROW }).length > 0, 'the narrow-width contract remains explicit');
  assert.deepEqual(chats.rulesMatching(/\.session-row__title/, { at: NARROW }).filter((rule) => new Map(rule.declarations).get('display') === 'none'), []);
  // Chats uses a scoped selector strong enough to retain the active underline after inventory CSS loads
  assertUses(chats, '.chats-scope-slot .chats-scope-control .inv-segmented-option--on', 'box-shadow', /inset 0 -2px 0 var\(--accent\)/);

  assert.match(searchAsset, /Tabler Icons/i);
  assert.match(searchAsset, /v3\.46\.0/);
  assert.match(searchAsset, /MIT License/i);
  const FORCED = '@media (forced-colors: active)';
  assertDeclares(chats, '.session-row.active', { background: 'Highlight', color: 'HighlightText' }, { at: FORCED });
  assertDeclares(settingsNav, '.settings-nav-item.active', { 'border-color': 'Highlight', background: 'Highlight' }, { at: FORCED });
  assert.match(searchAsset, /Copyright \(c\) 2020-2026 Paweł Kuna/);
});

test('followSystemTheme maps OS light/dark to chalk/slate and participates in Reset Appearance', () => {
  const { APPEARANCE_PAGE_KEYS } = require('../shared/appearance-utils');
  assert.equal(APPEARANCE_PAGE_KEYS.includes('followSystemTheme'), true);
  const darkMatcher = () => ({ matches: false });
  const lightMatcher = () => ({ matches: true });
  const following = { paletteId: 'slate', followSystemTheme: true };
  assert.equal(resolveEffectivePaletteId(following, darkMatcher), 'slate');
  assert.equal(resolveEffectivePaletteId(following, lightMatcher), 'chalk');
  const pinned = { paletteId: 'obsidian', followSystemTheme: false };
  assert.equal(resolveEffectivePaletteId(pinned, lightMatcher), 'obsidian');
});
