'use strict';

// new-test-file: new surface, the inventory review report (scripts/docs/inventory-review-status.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { describe, order, parseInventory } = require('../scripts/docs/inventory-review-status');

const TRACKED = new Set(['services/a.js', 'services/b.js', 'x/same.js', 'y/same.js']);
const CHANGES = new Map([['services/a.js', '2026-10-01'], ['services/b.js', '2026-12-10']]);
const page = (system, group) => [
  '# Demo', '', `*Last reviewed (whole system): ${system}*`, '',
  '## Entry points', '', '### Not a group', '',
  '## Elements', '', '### Send', '', `*Last reviewed: ${group}*`, '',
  '| Element | Code |', '|---|---|', '| A | `services/a.js` `b.js` `same.js` `gone.js` |', '',
  '## Tests', '', '| T | `services/b.js` |', '',
].join('\n');

test('a group carries its own date and the tracked files its table names', () => {
  const groups = parseInventory(page('not yet', '2026-11-01'), TRACKED);
  assert.deepEqual(groups.map((group) => group.title), ['Send']);
  assert.equal(groups[0].reviewed, '2026-11-01');
  assert.deepEqual([...groups[0].files], ['services/a.js', 'services/b.js'], 'an ambiguous or missing name is left out');
});

test('a whole-system review counts for each group unless the group was reviewed later', () => {
  assert.equal(parseInventory(page('2026-12-01', 'not yet'), TRACKED)[0].reviewed, '2026-12-01');
  assert.equal(parseInventory(page('2026-12-01', '2026-11-01'), TRACKED)[0].reviewed, '2026-12-01');
  assert.equal(parseInventory(page('2026-12-01', '2026-12-05'), TRACKED)[0].reviewed, '2026-12-05');
  assert.equal(parseInventory(page('not yet', 'not yet'), TRACKED)[0].reviewed, null);
});

test('a test file does not make old code look recent', () => {
  const group = { title: 't', reviewed: null, files: new Set(['services/a.js', 'tests/a.test.js']) };
  const changes = new Map([...CHANGES, ['tests/a.test.js', '2026-12-20']]);
  assert.equal(describe(group, changes).newest, '2026-10-01');
  assert.equal(describe({ ...group, files: new Set(['tests/a.test.js']) }, changes).newest, '2026-12-20');
});

test('never reviewed comes first, then changed since review, then up to date', () => {
  const row = (title, reviewed) => ({
    system: 's', ...describe({ ...parseInventory(page('not yet', reviewed), TRACKED)[0], title }, CHANGES),
  });
  const rows = [row('current', '2026-12-15'), row('stale', '2026-11-01'), row('never', 'not yet')].sort(order);
  assert.deepEqual(rows.map((item) => item.title), ['never', 'stale', 'current']);
  assert.deepEqual(rows.map((item) => item.changedSince), [2, 1, 0]);
});
