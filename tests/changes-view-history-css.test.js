'use strict';

// jsdom has no layout: this pins the declarations that keep a History row's title readable
// in a narrow Changes panel (the actions wrap under it instead of crushing it to one letter).
const test = require('node:test');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

test('a History row wraps its actions and keeps a claim on width for its title', () => {
  const css = loadCascade();
  assertDeclares(css, '.changes-history-turn-head', { 'flex-wrap': 'wrap' });
  assertDeclares(css, '.changes-history-title', { flex: '1 1 12ch', 'text-overflow': 'ellipsis' });
});

test('an undone turn dims its title in This chat too, over the title colour that page sets', () => {
  assertDeclares(loadCascade(),
    '.changes-detail-page[data-changes-scope="this_chat"] .changes-history-turn--undone :is(.changes-history-title, .file-diff-basename)',
    { color: 'var(--text-muted)' });
});
