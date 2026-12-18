'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

// Every property a rule for `selector` sets whose name ends in `width` (width, min-width, max-width, border-width ...).
const widthProps = (css, selector, options) => css.rulesFor(selector, options)
  .flatMap((rule) => rule.declarations.map(([prop]) => prop)).filter((prop) => /width$/.test(prop));

// The send button is sized once, by --composer-primary-control-size. The IDE
// chat dock and the narrow chat-view media query used to size it from later
// stylesheets; density now only changes the token, so neither sheet may size
// the send button (row 192: the queue state keeps that same size).
test('the IDE dock and narrow chat view size Send only through the control-size token', () => {
  const css = loadCascade();
  const dock = { sheet: 'styles/ide-chat-dock.css' };
  const narrow = { sheet: 'styles/chat-media-queries.css' };
  assert.deepEqual(widthProps(css, '.ide-chat-dock-body .composer-send', dock), []);
  assert.deepEqual(widthProps(css, '.chat-view .composer-send', narrow), []);
  assertDeclares(css, '.ide-chat-dock-body .composer', { '--composer-primary-control-size': /\S/ }, dock);
  assertDeclares(css, '.chat-view .composer', { '--composer-primary-control-size': /\S/ }, narrow);
});

// Row 192 C11 + row 250 radius cohesion: Queue keeps Send's shape and size (an icon, no label), so the toolbar never refits for it.
test('the queue-state send button keeps Send\'s size and shape', () => {
  const css = loadCascade();
  const composer = { sheet: 'styles/chat-composer.css' };
  assert.equal(css.rulesFor('.composer-send.composer-send-queue', composer).length, 0, 'the text pill rule is gone');
  assertDeclares(css, '.composer-send.composer-send-queue.composer-send-queue--icon', {
    width: 'var(--composer-primary-control-size)',
    'border-radius': 'var(--radius-base)',
  }, composer);
});
