'use strict';

// jsdom has no layout: these pin the declarations of fixes from the 2026-10-06 agent-run gate
// sitting, where narrow panes cut names to one letter, hid overflowing tabs and clipped buttons.
const test = require('node:test');
const assert = require('node:assert/strict');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

test('Git row actions overlay the row end and take no width while hidden', () => {
  const css = loadCascade();
  assertDeclares(css, '.ide-scm-row-actions', {
    position: 'absolute',
    visibility: 'hidden', // a hidden Discard catches no clicks
  });
  assertDeclares(css, '.ide-scm-row', { position: 'relative' });
  assertDeclares(css, '.ide-scm-row:focus-within .ide-scm-row-actions', { visibility: 'visible' });
});

test('a scrolling tab strip fades the edges that have more tabs', () => {
  const css = loadCascade();
  assertDeclares(css, '.wb-tabs', {
    'animation-timeline': 'scroll(self inline)',
    'mask-image': /^linear-gradient\(to right,/,
  });
  assertDeclares(css, '.wb-tabs:dir(rtl)', { 'mask-image': /^linear-gradient\(to left,/ });
  // a strip that fits shows no fade
  assert.ok(
    css.atBlocks('@property').some((block) => block.prelude === '@property --wb-tabs-fade-start' && /initial-value: 0px;/.test(block.body)),
    'a strip that fits shows no fade',
  );
});

test('the notes chat row wraps its actions instead of clipping Undo', () => {
  const css = loadCascade();
  assertDeclares(css, '.notes-chat__row', { 'flex-wrap': 'wrap' });
  assertDeclares(css, '.notes-chat__title', { 'text-overflow': 'ellipsis' });
});

test('the File Map Hide tests readout sits beside its switch', () => {
  assertDeclares(loadCascade(), '.ide-map-hide-tests', { display: 'inline-flex', gap: '6px' });
});

test('MCP editor field groups keep their fields as direct grid items', () => {
  assertDeclares(loadCascade(), '.mcp-editor-group:not([hidden])', { display: 'contents' });
});
