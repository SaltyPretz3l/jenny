'use strict';

const test = require('node:test');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

test('markdown tables shrink to content while preserving horizontal overflow', () => {
  const css = loadCascade();
  assertDeclares(css, '.chat-bubble-markdown .markdown-table-wrapper', { 'overflow-x': 'auto', 'max-width': '100%' });
  assertDeclares(css, '.chat-bubble-markdown .markdown-table-wrapper table', { width: '100%', 'box-sizing': 'border-box', display: 'table' });
});

test('markdown table and codeblock headers stay styled outside chat bubbles (IDE and file preview panels)', () => {
  const css = loadCascade();
  const md = { sheet: 'styles/markdown.css' };
  assertDeclares(css, '.markdown-table-header.inv-codeblock-toolbar',
    { 'justify-content': 'flex-end', border: '0', 'border-radius': '0', background: 'transparent' }, md);
  assertDeclares(css, '.inv-table-copy', { display: 'inline-flex', cursor: 'pointer' }, md);
  assertDeclares(css, '.markdown-table-wrapper > table', { margin: '0' }, md);
  assertDeclares(css, '.ide-preview-content .markdown-table-wrapper',
    { width: 'fit-content', 'max-width': '100%' }, { sheet: 'styles/ide-preview.css' });
  assertDeclares(css, '.markdown-code-block', { border: '0', overflow: 'hidden' }, md);
  assertDeclares(css, '.markdown-code-header.inv-codeblock-toolbar',
    { 'justify-content': 'space-between', border: '0', 'border-radius': '0', background: 'transparent' }, md);
  assertDeclares(css, '.markdown-code-language', { 'text-transform': 'none' }, md);
  assertDeclares(css, '.markdown-code-block > pre', { margin: '0', border: '0', 'border-radius': '0', background: 'transparent' }, md);
});
