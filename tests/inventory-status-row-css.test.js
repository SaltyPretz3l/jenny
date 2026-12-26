const assert = require('node:assert/strict');
const test = require('node:test');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

test('inventory status row CSS loads immediately after inventory primitives', () => {
  const { sheets } = loadCascade();
  const inventoryIndex = sheets.indexOf('renderer/inventory/inventory.css');

  assert.notEqual(inventoryIndex, -1);
  assert.equal(sheets[inventoryIndex + 1], 'renderer/inventory/inventory-status-row.css');
});

test('inventory status row selectors live in their focused stylesheet', () => {
  const statusRowSheet = 'renderer/inventory/inventory-status-row.css';
  const inventorySheet = 'renderer/inventory/inventory.css';
  const cascade = loadCascade({ sheets: [inventorySheet, statusRowSheet] });

  for (const selector of [
    '.inv-status-row',
    '.inv-status-row--pending',
    '.inv-context-usage',
  ]) {
    const pattern = new RegExp(`\\${selector}\\b`);
    assert.ok(cascade.rulesMatching(pattern, { sheet: statusRowSheet }).length > 0, `${selector} has a rule in inventory-status-row.css`);
    assert.equal(cascade.rulesMatching(pattern, { sheet: inventorySheet }).length, 0, `${selector} has no rule in inventory.css`);
  }
});

test('a collapsible rendered open is as tall as its content, a closed one takes no room', () => {
  const cascade = loadCascade({ sheets: ['renderer/inventory/inventory.css'] });
  assertDeclares(cascade, '.inv-collapsible-content', { 'max-height': '0' });
  assertDeclares(cascade, '.inv-collapsible-content[data-state="open"]', { 'max-height': 'none' });
});
