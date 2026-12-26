'use strict';

// The static contrast gate for every palette, Midnight included. It covers
// what tests/palette-muted-contrast.test.js does not: the sidebar background,
// the secondary text ramp, the composer placeholder, button labels on their
// fills, the accent as a control colour and the editor colours.
//
// Translucent fills are flattened onto the palette's card surface, so the
// numbers are close to, not identical with, what the app composites.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  composite,
  contrastRatio,
  flattenOn,
  readCodeTokens,
  readColors,
  readFillStops,
  readFoundationTokens,
  readResolvedPalettes,
  readSolid,
  readTeamAvatarsCss,
  resolveColor,
  resolveValue,
} = require('./helpers/palette-css.js');

const BACKGROUNDS = ['--bg-base', '--bg-surface', '--bg-surface-2', '--bg-panel', '--bg-sidebar'];
const CARD_BACKGROUNDS = ['--bg-base', '--bg-surface', '--bg-surface-2', '--bg-panel'];
const TEXT_RATIO = 4.5;
const CONTROL_RATIO = 3;

const palettes = readResolvedPalettes();

function worstAgainstBackgrounds(table, token, backgrounds = BACKGROUNDS) {
  const foreground = resolveColor(table, token);
  if (!foreground) return { ratio: 0, against: 'not one colour' };
  let worst = { ratio: Infinity, against: '' };
  for (const background of backgrounds) {
    const backdrop = readSolid(table, background);
    if (!backdrop) return { ratio: 0, against: `${background} is not one literal colour` };
    const ratio = contrastRatio(flattenOn(foreground, backdrop), backdrop);
    if (ratio < worst.ratio) worst = { ratio, against: background };
  }
  return worst;
}

function worstPairOnCards(table, fgToken, bgToken, backgrounds = CARD_BACKGROUNDS) {
  const fgRaw = resolveColor(table, fgToken);
  const bgRaw = resolveColor(table, bgToken);
  if (!fgRaw || !bgRaw) return { ratio: 0, against: `${fgToken} or ${bgToken} unparsed` };
  let worst = { ratio: Infinity, against: '' };
  for (const underToken of backgrounds) {
    const under = readSolid(table, underToken);
    if (!under) return { ratio: 0, against: `${underToken} is not one literal colour` };
    const bg = flattenOn(bgRaw, under);
    const fg = flattenOn(fgRaw, bg);
    const ratio = contrastRatio(fg, bg);
    if (ratio < worst.ratio) worst = { ratio, against: `${bgToken} over ${underToken}` };
  }
  return worst;
}

// The label colour against each stop of its fill; a translucent label is flattened onto the stop.
function worstOnFill(table, labelToken, fillToken) {
  const labels = readColors(resolveValue(table, labelToken));
  const stops = readFillStops(table, fillToken);
  if (labels.length !== 1 || !stops.length) return null;
  return Math.min(...stops.map((stop) => contrastRatio(labels[0].a === 1 ? labels[0] : composite(labels[0], stop), stop)));
}

function collect(check) {
  const failures = [];
  for (const palette of palettes) check(palette, (message) => failures.push(`${palette.id}: ${message}`));
  return failures;
}

test('secondary and muted text clear 4.5:1 on every background, the sidebar included', () => {
  const failures = collect(({ table }, fail) => {
    for (const token of ['--text-secondary', '--text-muted']) {
      const worst = worstAgainstBackgrounds(table, token);
      if (worst.ratio < TEXT_RATIO) fail(`${token} is ${worst.ratio.toFixed(2)} on ${worst.against}`);
    }
  });
  assert.deepEqual(failures, [], failures.join('\n'));
});

// Row 149 (plan section 5.8, D14): a drawing takes the theme's colours, so its ink has to read on
// its paper, on a node and inside a group, and on a node marked with the amber marker.
test('a sketch drawing is readable in every palette: ink on paper, on a node, in a group and on the marker', () => {
  const { PALETTE_TOKENS, MARKER_TOKEN, MARKER_SHARE } = require('../renderer/features/renderer-sketch-frame-palette.js');
  const failures = collect(({ table }, fail) => {
    const ink = readSolid(table, PALETTE_TOKENS.ink);
    const card = readSolid(table, PALETTE_TOKENS.card);
    const marker = readSolid(table, MARKER_TOKEN);
    if (!ink || !card || !marker) { fail('ink, node fill or marker is not one literal colour'); return; }
    const grounds = [
      ['paper', readSolid(table, PALETTE_TOKENS.paper)],
      ['a node', card],
      ['a group', readSolid(table, PALETTE_TOKENS.groupFill)],
      ['the marker', composite({ ...marker, a: MARKER_SHARE }, card)],
    ];
    for (const [name, ground] of grounds) {
      const ratio = ground ? contrastRatio(ink, ground) : 0;
      if (ratio < TEXT_RATIO) fail(`ink is ${ratio.toFixed(2)} on ${name}`);
    }
  });
  assert.deepEqual(failures, [], failures.join('\n'));
});

test('secondary text is never fainter than muted text', () => {
  const failures = collect(({ table }, fail) => {
    const base = readSolid(table, '--bg-base');
    const secondary = contrastRatio(readSolid(table, '--text-secondary'), base);
    const muted = contrastRatio(readSolid(table, '--text-muted'), base);
    if (secondary < muted) fail(`--text-secondary ${secondary.toFixed(2)} is below --text-muted ${muted.toFixed(2)} on --bg-base`);
  });
  assert.deepEqual(failures, [], failures.join('\n'));
});

test('the composer placeholder and meta text clear 4.5:1 on the composer surface', () => {
  const failures = collect(({ table }, fail) => {
    const stops = readFillStops(table, '--surface-composer-inner');
    if (!stops.length) return fail('--surface-composer-inner has no colour literal');
    for (const token of ['--widget-placeholder-color', '--widget-composer-meta-color']) {
      const ink = readSolid(table, token);
      if (!ink) { fail(`${token} is not one literal colour`); continue; }
      const worst = Math.min(...stops.map((stop) => contrastRatio(ink, stop)));
      if (worst < TEXT_RATIO) fail(`${token} is ${worst.toFixed(2)} on the composer surface`);
    }
  });
  assert.deepEqual(failures, [], failures.join('\n'));
});

test('button labels are readable on their fills', () => {
  const buttons = [
    ['primary button', '--widget-button-primary-color', '--widget-button-primary-bg', TEXT_RATIO],
    ['approve button', '--widget-approve-color', '--widget-approve-bg', TEXT_RATIO],
    // The send button carries an icon, not text.
    ['send button', '--widget-send-color', '--widget-send-bg', CONTROL_RATIO],
  ];
  const failures = collect(({ table }, fail) => {
    for (const [label, labelToken, fillToken, floor] of buttons) {
      const worst = worstOnFill(table, labelToken, fillToken);
      if (worst === null) { fail(`${label}: ${labelToken} or ${fillToken} has no colour literal`); continue; }
      if (worst < floor) fail(`${label} label is ${worst.toFixed(2)} on its fill (needs ${floor})`);
    }
  });
  assert.deepEqual(failures, [], failures.join('\n'));
});

test('resolved link and active text clear 4.5:1 on every background, even when inherited', () => {
  const failures = collect(({ table }, fail) => {
    for (const token of ['--text-link', '--text-active']) {
      const worst = worstAgainstBackgrounds(table, token);
      if (worst.ratio < TEXT_RATIO) fail(`${token} is ${worst.ratio.toFixed(2)} on ${worst.against}`);
    }
  });
  assert.deepEqual(failures, [], failures.join('\n'));
});

test('semantic state and status text clear 4.5:1 on core surfaces and composited tinted fills', () => {
  const statePairs = [
    ['--state-info', '--state-info-bg'],
    ['--status-fg-info', '--status-bg-info'],
    ['--state-warning', '--state-warning-bg'],
    ['--status-fg-warning', '--status-bg-warning'],
    ['--state-success', '--state-success-bg'],
    ['--status-fg-success', '--status-bg-success'],
    ['--state-danger', '--state-danger-bg'],
    ['--status-fg-danger', '--status-bg-danger'],
    ['--state-pending', '--state-pending-bg'],
    ['--status-fg-pending', '--status-bg-pending'],
  ];
  const failures = collect(({ table }, fail) => {
    for (const token of ['--state-info', '--state-warning', '--state-success', '--state-danger', '--state-pending']) {
      const worst = worstAgainstBackgrounds(table, token);
      if (worst.ratio < TEXT_RATIO) fail(`${token} is ${worst.ratio.toFixed(2)} on ${worst.against}`);
    }
    for (const [fgToken, bgToken] of statePairs) {
      const worst = worstPairOnCards(table, fgToken, bgToken);
      if (worst.ratio < TEXT_RATIO) fail(`${fgToken} is ${worst.ratio.toFixed(2)} on ${worst.against}`);
    }
  });
  assert.deepEqual(failures, [], failures.join('\n'));
});

test('selected question options, attachment meta, danger/stop controls, pills and notices clear 4.5:1', () => {
  const widgetPairs = [
    ['--widget-interactive-option-selected-color', '--widget-interactive-option-selected-bg'],
    ['--widget-attachment-meta-color', '--widget-attachment-bg'],
    ['--widget-error-color', '--widget-error-bg'],
    ['--widget-button-danger-color', '--widget-button-danger-bg'],
    ['--widget-stop-color', '--widget-stop-bg'],
    ['--widget-token-pill-color', '--widget-token-pill-bg'],
    ['--widget-notice-color', '--bg-surface'],
  ];
  const failures = collect(({ table }, fail) => {
    for (const [fgToken, bgToken] of widgetPairs) {
      const worst = worstPairOnCards(table, fgToken, bgToken);
      if (worst.ratio < TEXT_RATIO) fail(`${fgToken} is ${worst.ratio.toFixed(2)} on ${worst.against}`);
    }
  });
  assert.deepEqual(failures, [], failures.join('\n'));
});

test('keyboard focus outline clears 3:1 on every background', () => {
  const failures = collect(({ table }, fail) => {
    const worst = worstAgainstBackgrounds(table, '--focus-outline');
    if (worst.ratio < CONTROL_RATIO) fail(`--focus-outline is ${worst.ratio.toFixed(2)} on ${worst.against}`);
  });
  assert.deepEqual(failures, [], failures.join('\n'));
});

test('editor colours including comments clear 4.5:1 on editor backgrounds', () => {
  const failures = collect(({ table }, fail) => {
    const base = readSolid(table, '--bg-base');
    for (const name of ['keyword', 'string', 'number', 'function', 'type', 'variable', 'constant', 'comment']) {
      const token = `--syntax-${name}`;
      if (!table.has(token)) continue; // presence is the parity gate's job
      const ink = readSolid(table, token);
      if (!ink) { fail(`${token} is not one literal colour`); continue; }
      const backgrounds = name === 'comment' ? CARD_BACKGROUNDS : ['--bg-base'];
      for (const bgToken of backgrounds) {
        const bg = readSolid(table, bgToken);
        const ratio = contrastRatio(ink, bg);
        if (ratio < TEXT_RATIO) fail(`${token} is ${ratio.toFixed(2)} on ${bgToken} (needs ${TEXT_RATIO})`);
      }
      if (!base) fail('--bg-base is missing');
    }
  });
  assert.deepEqual(failures, [], failures.join('\n'));
});

test('regression: contrast helpers catch a missing palette override and a translucent fill drop', () => {
  const foundation = readFoundationTokens();

  // Missing override: a light palette omitting --state-info and --text-link inherits Midnight's bright tokens.
  const missingOverrideTable = new Map([
    ...foundation,
    ['--bg-base', '#d4e0e3'],
    ['--bg-surface', '#e6eef0'],
    ['--bg-surface-2', '#d8e3e6'],
    ['--bg-panel', '#ecf2f4'],
    ['--bg-sidebar', '#c4d4d8'],
    ['--text-primary', '#0a2329'],
  ]);
  const inheritedInfo = worstAgainstBackgrounds(missingOverrideTable, '--state-info');
  assert.ok(inheritedInfo.ratio < TEXT_RATIO, `expected missing --state-info override to fail (<4.5), got ${inheritedInfo.ratio.toFixed(2)}`);
  const inheritedLink = worstAgainstBackgrounds(missingOverrideTable, '--text-link');
  assert.ok(inheritedLink.ratio < TEXT_RATIO, `expected missing --text-link override to fail (<4.5), got ${inheritedLink.ratio.toFixed(2)}`);

  // Old broken values (row 260 checkpoint): Daytime info/warning, Night Patrol inherited link, Slate dark-on-dark option.
  const daytime = new Map(palettes.find((p) => p.id === 'jenny-day').table);
  daytime.set('--state-info', '#5fc6cd');
  daytime.set('--state-warning', '#d2a82c');
  assert.ok(worstAgainstBackgrounds(daytime, '--state-info').ratio < 2, 'old Daytime info (#5fc6cd) fails');
  assert.ok(worstAgainstBackgrounds(daytime, '--state-warning').ratio < 2, 'old Daytime warning (#d2a82c) fails');

  const night = new Map(palettes.find((p) => p.id === 'jenny-night').table);
  night.set('--text-link', 'var(--accent-strong)');
  assert.ok(worstAgainstBackgrounds(night, '--text-link').ratio < 3.5, 'old Night Patrol inherited link (#6a3aff) fails');

  // Translucent fill drop: foreground passes on --bg-base alone but fails once composited over a translucent wash.
  const translucentTable = new Map([
    ...foundation,
    ['--bg-base', '#f3f5f7'],
    ['--bg-surface', '#ffffff'],
    ['--bg-surface-2', '#e9edf1'],
    ['--bg-panel', '#e8ecf0'],
    ['--state-warning', '#8a5a00'],
    ['--state-warning-bg', 'color-mix(in srgb, var(--state-warning) 14%, transparent)'],
  ]);
  const solidOnly = contrastRatio(readSolid(translucentTable, '--state-warning'), readSolid(translucentTable, '--bg-base'));
  assert.ok(solidOnly >= TEXT_RATIO, `control: passes on solid --bg-base (${solidOnly.toFixed(2)})`);
  const composited = worstPairOnCards(translucentTable, '--state-warning', '--state-warning-bg');
  assert.ok(composited.ratio < TEXT_RATIO, `expected translucent fill compositing to catch drop (<4.5), got ${composited.ratio.toFixed(2)}`);
});

test('Team chat solid avatar badge hues clear 4.5:1 against white ink and keep indigo/cyan distinct', () => {
  const { AVATAR_COLORS } = require('../shared/team-avatar-constants');
  const css = readTeamAvatarsCss();
  const parseHex = (h) => ({ r: parseInt(h.slice(1, 3), 16), g: parseInt(h.slice(3, 5), 16), b: parseInt(h.slice(5, 7), 16), a: 1 });
  const white = parseHex('#ffffff');
  const found = {};
  for (const color of AVATAR_COLORS) {
    const m = css.match(new RegExp(`\\[data-color="${color}"\\]\\s*\\{\\s*--av-c:\\s*(#[0-9a-fA-F]{6})`));
    assert.ok(m, `solid hex defined for ${color}`);
    found[color] = m[1].toLowerCase();
    const ratio = contrastRatio(white, parseHex(m[1]));
    assert.ok(ratio >= TEXT_RATIO, `${color} (${m[1]}) contrast vs white is ${ratio.toFixed(2)}, expected >= ${TEXT_RATIO}`);
  }
  assert.notEqual(found.indigo, found.cyan, 'indigo and cyan must be distinct hues');
  const neutralMatch = css.match(/--av-neutral-bg:\s*light-dark\((#[0-9a-fA-F]{6}),\s*(#[0-9a-fA-F]{6})\)/);
  assert.ok(neutralMatch, 'light-dark neutral solid fill defined');
  for (const hex of [neutralMatch[1], neutralMatch[2]]) {
    const ratio = contrastRatio(white, parseHex(hex));
    assert.ok(ratio >= TEXT_RATIO, `neutral (${hex}) contrast vs white is ${ratio.toFixed(2)}, expected >= ${TEXT_RATIO}`);
  }
});

test('code colours on a light card read at 4.5:1 on the card and on added and removed lines', () => {
  const names = ['comment', 'string', 'keyword', 'type', 'function', 'variable', 'constant', 'annotation', 'delimiter'];
  // The removed, added and plain line fills each palette composites in the app (gate 1.9, 2026-12-22).
  const cards = {
    chalk: ['#e8dee0', '#dbe4e3', '#eef1f4'], paper: ['#d8c8c1', '#cbcdc1', '#ddd8cf'],
    woolly: ['#dac4b3', '#cec9af', '#e1d5c0'], 'jenny-day': ['#c4c6c7', '#b8cac9', '#c9d5d8'],
  };
  const failures = [];
  for (const [id, fills] of Object.entries(cards)) {
    const found = palettes.find((palette) => palette.id === id)?.table;
    assert.ok(found, `palette ${id} resolves`);
    const table = new Map([...found, ...readCodeTokens(':root'), ...readCodeTokens(':root[data-scheme="light"]')]);
    for (const name of names) {
      const color = resolveColor(table, `--tok-${name}`);
      assert.ok(color, `${id} --tok-${name} resolves`);
      for (const fill of fills) {
        const ratio = contrastRatio(color, readColors(fill)[0]);
        if (ratio < TEXT_RATIO) failures.push(`${id} ${name} on ${fill}: ${ratio.toFixed(2)}`);
      }
    }
  }
  assert.deepEqual(failures, []);
});
