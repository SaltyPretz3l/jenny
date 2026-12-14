const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { loadCascade } = require('./helpers/css-cascade');

const repoRoot = path.join(__dirname, '..');

function readRepoFile(relativePath) {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

// Whether some rule of `sheet` itself (not a sheet it imports) declares the property.
function sheetDeclares(sheet, prop) {
  return loadCascade({ sheets: [sheet] }).rules.some((rule) => rule.sheet === sheet && rule.declarations.some(([name]) => name === prop));
}

test('widget token defaults load after foundation before palette overrides', () => {
  // foundation.css is linked once, in the <head> ahead of the boot curtain and
  // ahead of styles.css, so it still precedes every sheet styles.css imports.
  const indexHtml = readRepoFile('index.html');
  const foundationLink = indexHtml.indexOf('href="styles/foundation.css"');
  assert.ok(foundationLink > 0 && foundationLink < indexHtml.indexOf('href="styles.css"'));

  assert.equal(loadCascade({ sheets: ['styles.css'] }).sheets.includes('styles/foundation.css'), false, 'foundation.css is not loaded twice');
  // Row 236 W1.1: the cascade below the curtain is renderer/shared/stylesheet-manifest.js; the palettes are lazy
  // sheets at a slot right after the widget tokens and motion, ahead of the boot core.
  const cascade = require('../renderer/shared/stylesheet-manifest').CASCADE.filter((entry) => entry.group !== 'team').map((entry) => entry.href);
  assert.deepEqual(cascade.slice(0, 3), [
    'styles/foundation-widget-tokens.css',
    'styles/motion.css',
    'styles/palette-paper.css',
  ]);
  assert.ok(indexHtml.indexOf('href="styles/motion.css"') < indexHtml.indexOf('data-jenny-css-slot="after-motion"'));
  assert.ok(indexHtml.indexOf('data-jenny-css-slot="after-motion"') < indexHtml.indexOf('href="styles.css"'));
});

test('widget token defaults live in their focused token stylesheet', () => {
  for (const token of [
    '--widget-button-primary-bg',
    '--widget-tool-success-color',
  ]) {
    assert.ok(sheetDeclares('styles/foundation-widget-tokens.css', token), `${token} is declared in foundation-widget-tokens.css`);
    assert.equal(sheetDeclares('styles/foundation.css', token), false, `${token} is not declared in foundation.css`);
  }
});
