'use strict';

// new-test-file: new surface (services/main/linux-password-store.js, row 217 F1).
const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  PASSWORD_STORE_SWITCH,
  SECRET_SERVICE_BACKEND,
  applyLinuxPasswordStore,
  resolveLinuxPasswordStore,
} = require('../services/main/linux-password-store');

function fakeApp(initial = {}) {
  const switches = new Map(Object.entries(initial));
  return {
    switches,
    commandLine: {
      hasSwitch: (name) => switches.has(name),
      appendSwitch: (name, value) => { switches.set(name, value); },
    },
  };
}

test('an unrecognised Linux desktop gets the Secret Service backend', () => {
  for (const env of [{}, { XDG_CURRENT_DESKTOP: '' }, { XDG_CURRENT_DESKTOP: 'labwc:wlroots' }, { XDG_CURRENT_DESKTOP: 'sway' }]) {
    assert.equal(resolveLinuxPasswordStore({ platform: 'linux', env }), SECRET_SERVICE_BACKEND);
  }
});

test('a desktop Electron already maps to the Secret Service gets the same backend', () => {
  assert.equal(resolveLinuxPasswordStore({ platform: 'linux', env: { XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' } }), SECRET_SERVICE_BACKEND);
});

test('KDE keeps Electron\'s own choice', () => {
  for (const env of [
    { XDG_CURRENT_DESKTOP: 'KDE' },
    { XDG_CURRENT_DESKTOP: 'plasma:KDE' },
    { KDE_FULL_SESSION: 'true' },
    { DESKTOP_SESSION: 'plasmawayland' },
  ]) {
    assert.equal(resolveLinuxPasswordStore({ platform: 'linux', env }), null);
  }
});

test('a switch the person passed wins', () => {
  assert.equal(resolveLinuxPasswordStore({ platform: 'linux', env: {}, hasSwitch: true }), null);
  const app = fakeApp({ [PASSWORD_STORE_SWITCH]: 'basic' });
  assert.equal(applyLinuxPasswordStore({ app, platform: 'linux', env: {} }), null);
  assert.equal(app.switches.get(PASSWORD_STORE_SWITCH), 'basic');
});

test('Windows and macOS are untouched', () => {
  for (const platform of ['win32', 'darwin']) {
    const app = fakeApp();
    assert.equal(applyLinuxPasswordStore({ app, platform, env: {} }), null);
    assert.equal(app.switches.size, 0);
  }
});

test('apply appends the switch once on Linux', () => {
  const app = fakeApp();
  assert.equal(applyLinuxPasswordStore({ app, platform: 'linux', env: { XDG_CURRENT_DESKTOP: 'labwc' } }), SECRET_SERVICE_BACKEND);
  assert.equal(app.switches.get(PASSWORD_STORE_SWITCH), SECRET_SERVICE_BACKEND);
  assert.equal(applyLinuxPasswordStore({ app, platform: 'linux', env: {} }), null);
});
