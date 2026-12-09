'use strict';

// new-test-file: the titlebar keycap label is a new surface, and
// tests/renderer-command-palette-v2.test.js sits at 594 lines (the 600-line ratchet).

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createCommandPaletteController } = require('../renderer/shell/renderer-command-palette.js');

function bindPill(t, platform) {
  const dom = new JSDOM('<!DOCTYPE html><html><body><button id="pill" class="hidden"><svg></svg><span data-palette-keys></span></button></body></html>');
  const savedDocument = global.document;
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  global.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform } });
  t.after(() => {
    global.document = savedDocument;
    if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
    else delete globalThis.navigator;
    dom.window.close();
  });
  const pill = dom.window.document.getElementById('pill');
  const controller = createCommandPaletteController({
    state: { ui: {}, auth: { authenticated: true }, sessions: [], features: { featureFlags: { command_palette: true } } },
    dom: { titlebarPalettePill: pill },
  });
  controller.bind();
  t.after(() => controller.dispose());
  return pill;
}

test('the palette pill shows once bound, and its keycap reads Ctrl K off macOS', (t) => {
  const pill = bindPill(t, 'Win32');
  assert.equal(pill.classList.contains('hidden'), false);
  assert.equal(pill.querySelector('[data-palette-keys]').textContent, 'Ctrl K');
});

test('on macOS the keycap shows the command symbol and K', (t) => {
  const pill = bindPill(t, 'MacIntel');
  assert.equal(pill.querySelector('[data-palette-keys]').textContent, '⌘K');
});
