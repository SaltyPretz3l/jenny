'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const { loadCascade } = require('./helpers/css-cascade');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');

// Everything a sheet says in text form: selectors, at-rule conditions, declarations and the bodies of @keyframes-style blocks.
const textsOf = (cascade) => [
  ...cascade.rules.flatMap((rule) => [rule.selector, ...rule.at, ...rule.declarations.map(([prop, value]) => `${prop}: ${value}`)]),
  ...['@keyframes', '@font-face', '@property'].flatMap((name) => cascade.atBlocks(name).map((block) => `${block.prelude} ${block.body}`)),
];
const tokensUsed = (texts) => [...texts.join('\n').matchAll(/var\((--[a-z0-9-]+)/gi)].map((match) => match[1]);

test('data lifecycle CSS is palette-neutral and semantic-token-only', () => {
  // The point of the test is this one sheet's vocabulary, so it is read on its own.
  const texts = textsOf(loadCascade({ sheets: ['styles/data-lifecycle.css'] }));
  assert.ok(texts.length > 0, 'the sheet has rules');
  const all = texts.join('\n');
  assert.doesNotMatch(all, /#[0-9a-f]{3,8}\b/i);
  assert.doesNotMatch(all, /\b(?:rgb|rgba|hsl|hsla)\s*\(/i);
  assert.doesNotMatch(all, /\[data-palette|palette-(?:paper|signal|woolly|lexicon|rocko|jenny|pewter|obsidian|darkroom)/i);
  const variables = tokensUsed(texts);
  const allowed = /^--(?:settings-shell|surface|text|status|widget-button|space|radius|focus|font|motion|z)-/;
  assert.equal(variables.every((variable) => allowed.test(variable)), true, variables.filter((value) => !allowed.test(value)).join(', '));

  for (const obsoleteToken of [
    '--font-ui',
    '--font-display',
    '--text-xs',
    '--text-sm',
    '--text-lg',
    '--text-2xl',
    '--radius-card',
    '--z-modal',
  ]) {
    assert.equal(all.includes(`var(${obsoleteToken})`), false, `${obsoleteToken} is not a current foundation token`);
  }
});

test('foundation defines the small shadow used by settings surfaces', () => {
  // Scoped to foundation.css: the token has to be declared there.
  const foundation = loadCascade({ sheets: ['styles/foundation.css'] });
  assert.ok(foundation.rules.some((rule) => rule.declarations.some(([prop, value]) => prop === '--shadow-sm' && value)), 'styles/foundation.css declares --shadow-sm');
});

test('uninstall assistant imports the foundation and every palette sheet in canonical order', () => {
  const { document } = new JSDOM(read('uninstall.html')).window;
  // The palettes left styles.css in row 236 W1.1; their canonical order is the stylesheet manifest's.
  const { PALETTE_IDS } = require('../renderer/shared/stylesheet-manifest');
  const palettes = PALETTE_IDS.map((id) => `palette-${id}.css`);
  const hrefs = [...document.querySelectorAll('link[rel="stylesheet"][href]')].map((link) => link.getAttribute('href'));
  const uninstallPalettes = hrefs.map((href) => /^styles\/(palette-[a-z0-9-]+\.css)$/.exec(href)?.[1]).filter(Boolean);
  assert.ok(hrefs.includes('styles/foundation.css'));
  assert.deepEqual(uninstallPalettes, palettes);
});

test('Your data sheet (row 95) is flat, palette-neutral and uses only foundation tokens', () => {
  // The point of the test is this one sheet's vocabulary and foundation.css's tokens, so each is read on its own.
  const sheet = loadCascade({ sheets: ['styles/settings-data-storage.css'] });
  const texts = textsOf(sheet);
  assert.ok(texts.length > 0, 'the sheet has rules');
  const all = texts.join('\n');
  assert.doesNotMatch(all, /#[0-9a-f]{3,8}\b/i);
  assert.doesNotMatch(all, /\b(?:rgb|rgba|hsl|hsla)\s*\(/i);
  assert.doesNotMatch(all, /\[data-palette|palette-[a-z]/i);
  // No side or left-border highlight bars, no shadows or gradients.
  assert.equal(sheet.rules.some((rule) => rule.declarations.some(([prop]) => /^border-(?:left|right|inline-start|inline-end)$/i.test(prop))), false);
  assert.doesNotMatch(all, /box-shadow|gradient\(/i);
  const used = [...new Set(tokensUsed(texts))];
  const defined = new Set(loadCascade({ sheets: ['styles/foundation.css'] }).rules.flatMap((rule) => rule.declarations.map(([prop]) => prop)));
  const missing = used.filter((name) => !defined.has(name));
  assert.deepEqual(missing, [], `tokens missing from foundation.css: ${missing.join(', ')}`);
});

test('index.html mounts Your data above Data & Privacy and loads its sheet and module', () => {
  const { document } = new JSDOM(read('index.html')).window;
  const group = document.getElementById('dataStorageGroup');
  const privacy = document.querySelector('[aria-labelledby="dataPrivacyHeading"]');
  assert.ok(group && privacy);
  assert.ok(group.compareDocumentPosition(privacy) & 4, 'Your data comes before Data & Privacy'); // 4 = Node.DOCUMENT_POSITION_FOLLOWING
  assert.ok(group.hasAttribute('hidden'), 'hidden until Settings measures it, so a disabled flag never flashes the group');
  const mount = document.getElementById('dataStorageMount');
  assert.ok(mount && mount.tagName === 'DIV' && mount.childNodes.length === 0, 'an empty mount div');
  // Row 236 W1.6b: the sheet loads with Settings (stylesheet-manifest.js), which holds the view hidden until it has.
  const sheets = require('../renderer/shared/stylesheet-manifest');
  assert.equal(sheets.entryFor('styles/settings-data-storage.css').group, sheets.VIEW_GROUPS.settings.group);
  const scripts = [...document.querySelectorAll('script[src]')].map((script) => script.getAttribute('src'));
  const lifecycle = scripts.indexOf('renderer/features/renderer-data-lifecycle.js');
  const storage = scripts.indexOf('renderer/features/renderer-data-storage.js');
  assert.ok(lifecycle >= 0 && storage > lifecycle);
});
