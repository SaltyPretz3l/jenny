'use strict';

// new-test-file: covers the new helper tests/helpers/jsdom-fast-computed-style.js, which no existing test file owns.
// The helper answers an unset custom property without jsdom's slow ancestor walk; every answer must equal jsdom's own.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { installFastComputedStyle } = require('./helpers/jsdom-fast-computed-style');

const HTML = '<!doctype html><html><body><main id="a" style="--set: 7px; color: red"><section><div id="deep"><span id="leaf"></span></div></section></main></body></html>';

function pair() {
  const native = new JSDOM(HTML).window;
  const fast = new JSDOM(HTML).window;
  installFastComputedStyle(fast);
  return { native, fast };
}

function read(window, id, name) {
  return window.getComputedStyle(window.document.getElementById(id)).getPropertyValue(name);
}

test('an unset custom property reads empty, as in jsdom', () => {
  const { native, fast } = pair();
  for (const id of ['a', 'deep', 'leaf']) {
    assert.equal(read(fast, id, '--sprite-morph-duration'), '');
    assert.equal(read(fast, id, '--sprite-morph-duration'), read(native, id, '--sprite-morph-duration'));
  }
});

test('a custom property set inline on an ancestor is inherited, as in jsdom', () => {
  const { native, fast } = pair();
  for (const id of ['a', 'deep', 'leaf']) {
    assert.equal(read(fast, id, '--set'), read(native, id, '--set'));
  }
  assert.equal(read(fast, 'leaf', '--set'), '7px');
});

test('a custom property from a stylesheet is read once one is present, as in jsdom', () => {
  const { native, fast } = pair();
  for (const window of [native, fast]) {
    const style = window.document.createElement('style');
    style.textContent = ':root { --from-sheet: 3s; }';
    window.document.head.appendChild(style);
  }
  assert.equal(read(fast, 'leaf', '--from-sheet'), read(native, 'leaf', '--from-sheet'));
  assert.equal(read(fast, 'leaf', '--from-sheet'), '3s');
  assert.equal(read(fast, 'leaf', '--other'), read(native, 'leaf', '--other'));
});

test('ordinary properties and direct property access pass through to jsdom', () => {
  const { native, fast } = pair();
  assert.equal(read(fast, 'leaf', 'display'), read(native, 'leaf', 'display'));
  assert.equal(read(fast, 'a', 'color'), read(native, 'a', 'color'));
  const computed = fast.getComputedStyle(fast.document.getElementById('a'));
  assert.equal(computed.color, native.getComputedStyle(native.document.getElementById('a')).color);
  assert.equal(computed.length, native.getComputedStyle(native.document.getElementById('a')).length);
});
