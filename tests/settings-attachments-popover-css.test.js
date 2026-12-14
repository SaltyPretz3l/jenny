const assert = require('node:assert/strict');
const test = require('node:test');
const { loadCascade } = require('./helpers/css-cascade');

test('settings attachment and popover CSS loads after settings controls', () => {
  // The settings barrel's sheets in the order they load, each preceded by what it imports.
  const { sheets } = loadCascade({ sheets: ['styles/settings.css'] });
  const controlsIndex = sheets.indexOf('styles/settings-controls.css');

  assert.notEqual(controlsIndex, -1);
  assert.equal(sheets[controlsIndex + 1], 'styles/settings-attachments-popover.css');
});

test('settings attachment and popover selectors live in their focused stylesheet', () => {
  const focusedSheet = 'styles/settings-attachments-popover.css';
  const controlsSheet = 'styles/settings-controls.css';
  const cascade = loadCascade({ sheets: [controlsSheet, focusedSheet] });

  for (const selector of [
    '.attachment-chip',
    '.message-attachment-card',
    '.composer-popover',
  ]) {
    const pattern = new RegExp(`\\${selector}\\b`);
    assert.ok(cascade.rulesMatching(pattern, { sheet: focusedSheet }).length > 0, `${selector} has a rule in settings-attachments-popover.css`);
    assert.equal(cascade.rulesMatching(pattern, { sheet: controlsSheet }).length, 0, `${selector} has no rule in settings-controls.css`);
  }
});
