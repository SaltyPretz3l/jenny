'use strict';

// spec-first: Darkroom palette CSS token contract. Tier P0.
// jsdom cannot compute CSS custom-property *values*, so these oracles read the parsed
// stylesheet for token presence (the same technique the shipping palette tests use).
// The actual matte/lavender *appearance* is MANUAL VERIFY, by design.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadCascade } = require('./helpers/css-cascade');

const css = loadCascade();
// The palette file itself is the point of these oracles, so its rules are asked for by sheet.
const PALETTE = { sheet: 'palette-darkroom.css' };
const paletteRules = css.rulesMatching(() => true, PALETTE);
// Selectors, conditions, declarations and block bodies of some rules as text, for absence checks.
const textOf = (rules, blocks = []) => [
  ...rules.flatMap((rule) => [rule.selector, ...rule.at, ...rule.declarations.map(([prop, value]) => `${prop}: ${value}`)]),
  ...blocks.map((block) => `${block.prelude} ${block.body}`),
].join('\n');

// Mandatory shared-semantics tokens enforced for every shipping palette CSS file
// (mirrors tests/appearance-utils.test.js so darkroom goes red BEFORE registration).
const SHARED_SEMANTIC_TOKENS = [
  '--widget-face-glow-color',
  '--widget-face-aura-primary',
  '--widget-face-aura-secondary',
  '--widget-face-shine-color',
  '--surface-composer-signal-background',
  '--widget-composer-signal-border',
  /* --mermaid-node-label-* retired from the mandatory set (Artifact WS1):
   * Mermaid node colors are formula-derived from the palette accent in
   * renderer-mermaid-theme-utils.js; the tokens remain optional overrides. */
  '--settings-shell-accent',
  '--settings-shell-nav-bg',
  '--settings-shell-masthead-bg',
  '--settings-shell-panel-bg',
  '--settings-shell-field-bg',
  '--mat-live-accent',
];

test('S3 (Architecture, P0): darkroom declares every mandatory shared-semantics token', () => {
  // SPEC: S3 — the file satisfies the shared-palette-semantics gate (presence-only oracle;
  //   token *values* are MANUAL VERIFY).
  // RED-BECAUSE: the scaffold CSS declares none of them.
  assert.ok(paletteRules.length > 0, 'palette-darkroom.css has rules');
  for (const token of SHARED_SEMANTIC_TOKENS) {
    assert.ok(paletteRules.some((rule) => rule.declarations.some(([prop, value]) => prop === token && value)), `palette-darkroom.css must declare ${token}`);
  }
  // UIUX-039: peripheral-garden's token surface was removed with the preset
  // (no bound controller ever consumed it) — assert absence, not presence.
  assert.doesNotMatch(
    textOf(paletteRules, css.atBlocks('@keyframes').filter((block) => block.sheet.endsWith('palette-darkroom.css'))),
    /--widget-peripheral-garden-/,
    'palette-darkroom.css must not carry orphaned peripheral-garden tokens (UIUX-039, preset removed)'
  );
  // mat-live-border must be tinted from the live accent (matches the shipping contract).
  assert.ok(
    paletteRules.some((rule) => rule.declarations.some(([prop, value]) => prop === '--mat-live-border' && /^color-mix\(in srgb, .+var\(--border-subtle\)\)$/.test(value))),
    'palette-darkroom.css must tint --mat-live-border from the live accent'
  );
});

test('S9 (Experience, P1): darkroom declares all 8 Monaco --syntax-* tokens as bare hex', () => {
  // SPEC: S9 — the Monaco theme bridge reads --syntax-* via getComputedStyle and strips '#';
  //   the tokens must be bare hex (not color-mix/var chains).
  for (const name of ['keyword', 'string', 'comment', 'number', 'function', 'type', 'variable', 'constant']) {
    assert.ok(
      paletteRules.some((rule) => rule.declarations.some(([prop, value]) => prop === `--syntax-${name}` && /^#[0-9a-fA-F]{3,8}$/.test(value))),
      `--syntax-${name} must be a bare hex value for the Monaco bridge`
    );
  }
});

test('S10 (Experience, P1): quiet curtain inherits the synchronous darkroom semantic palette', () => {
  // startup-overlay.css is linked from index.html ahead of the app cascade, so it is loaded by name.
  const overlay = loadCascade({ sheets: ['styles/startup-overlay.css'] });
  assert.ok(overlay.rules.some((rule) => rule.declarations.some(([prop, value]) => prop === '--startup-bg' && value === 'var(--bg-base)')));
  // The mark-and-dot glyph and the progress rule are retired; the starfield
  // reads --accent-cyan / --accent / --text-primary from the live palette.
  const everything = [css, overlay].map((cascade) => textOf(cascade.rules, ['@keyframes', '@font-face', '@property'].flatMap((name) => cascade.atBlocks(name)))).join('\n');
  assert.doesNotMatch(everything, /--startup-mark-dot|--startup-rule-fill/);
  assert.doesNotMatch(everything, /startup-comet/);
});
