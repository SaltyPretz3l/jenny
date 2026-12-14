'use strict';

const test = require('node:test');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

test('markdown tables shrink to content while preserving horizontal overflow', () => {
  const css = loadCascade();
  assertDeclares(css, '.chat-bubble-markdown .markdown-table-wrapper', { 'overflow-x': 'auto', 'max-width': '100%' });
  assertDeclares(css, '.chat-bubble-markdown .markdown-table-wrapper table', { width: '100%', 'box-sizing': 'border-box', display: 'table' });
});
