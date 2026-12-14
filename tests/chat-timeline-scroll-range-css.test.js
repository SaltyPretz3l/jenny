'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

test('only the thread column owns the viewport-height floor', () => {
  const css = loadCascade();
  assertDeclares(css, '.chat-thread-column', { 'min-height': '100%' });
  assert.ok(css.rulesFor('.chat-timeline').length > 0, 'missing .chat-timeline rule');
  assert.equal(
    css.declares('.chat-timeline', 'min-height', '100%'),
    false,
    'a nested viewport floor creates empty scroll range after the latest timeline row'
  );
});
