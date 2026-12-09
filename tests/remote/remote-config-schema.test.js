'use strict';

// The `remoteControl` shell-config block (row 229 R0.3): additive, all off by
// default, no CONFIG_VERSION bump, and nothing under services/remote/ loaded.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  DEFAULT_REMOTE_CONTROL, normalizeRemoteControl,
} = require('../../services/shell-config-remote-control');
const { CONFIG_VERSION, normalizeState } = require('../../services/shell-config-state');
const { ShellConfigService } = require('../../services/shell-config-service');

const ALL_OFF = {
  enabled: false, port: 41720, allowLan: false, lanInterface: null, customHttpsOrigin: '',
  keepInTray: false, trayNoticeShown: false, pushEnabled: false, webhookEnabled: false, webhookUrl: '',
};

function createService(t) {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-shell-config-remote-'));
  t.after(() => fs.rmSync(userDataPath, { recursive: true, force: true }));
  return { userDataPath, service: new ShellConfigService({ userDataPath, env: {} }) };
}

test('a fresh install has Remote Control off, with every option off', (t) => {
  assert.deepEqual({ ...DEFAULT_REMOTE_CONTROL }, ALL_OFF);
  assert.deepEqual(normalizeRemoteControl(undefined), ALL_OFF);
  assert.deepEqual(normalizeState({}).remoteControl, ALL_OFF);
  const { service } = createService(t);
  assert.deepEqual(service.getState().remoteControl, ALL_OFF);
});

// The block needs no migration: a profile at the current version keeps its settings and its version.
test('the block is additive: the config version does not move and a current profile keeps its settings', (t) => {
  const { service, userDataPath } = createService(t);
  service.updateChatUiSettings({ safetyMode: 'paranoid' });
  service.updateRemoteControlSettings({ enabled: true, keepInTray: true });
  const reloaded = new ShellConfigService({ userDataPath, env: {} }).getState();
  assert.equal(reloaded.version, CONFIG_VERSION);
  assert.equal(reloaded.safetyMode, 'paranoid');
  assert.deepEqual(reloaded.remoteControl, { ...ALL_OFF, enabled: true, keepInTray: true });
});

test('a patch is normalized, written once and announced with its own reason', (t) => {
  const { service } = createService(t);
  const reasons = [];
  service.on('changed', (_state, context) => reasons.push(context.reason));
  const next = service.updateRemoteControlSettings({
    enabled: true, port: 50123, allowLan: true, lanInterface: '192.168.1.20',
    customHttpsOrigin: 'https://pc.tail1234.ts.net/', webhookEnabled: true,
    webhookUrl: 'https://ntfy.example/jenny',
  });
  assert.deepEqual(next.remoteControl, {
    enabled: true, port: 50123, allowLan: true, lanInterface: '192.168.1.20',
    customHttpsOrigin: 'https://pc.tail1234.ts.net', keepInTray: false, trayNoticeShown: false, pushEnabled: false,
    webhookEnabled: true, webhookUrl: 'https://ntfy.example/jenny',
  });
  // The same patch again writes nothing.
  service.updateRemoteControlSettings({ enabled: true, port: 50123 });
  assert.deepEqual(reasons, ['remote_control_settings_updated']);
});

test('unsafe values fall back to off', () => {
  const cases = [
    [{ enabled: 'true' }, 'enabled', false],
    [{ enabled: 1 }, 'enabled', false],
    [{ port: 80 }, 'port', 41720],
    [{ port: 70000 }, 'port', 41720],
    [{ port: '41721' }, 'port', 41720],
    [{ lanInterface: '0.0.0.0' }, 'lanInterface', null],
    [{ lanInterface: '8.8.8.8' }, 'lanInterface', null],
    [{ lanInterface: '127.0.0.1' }, 'lanInterface', null],
    [{ lanInterface: '169.254.1.1' }, 'lanInterface', null],
    [{ lanInterface: '100.64.0.1' }, 'lanInterface', null],
    [{ lanInterface: '172.32.0.1' }, 'lanInterface', null],
    [{ lanInterface: '192.168.1.999' }, 'lanInterface', null],
    [{ lanInterface: '10.0.0.5' }, 'lanInterface', '10.0.0.5'],
    [{ lanInterface: '172.16.4.2' }, 'lanInterface', '172.16.4.2'],
    [{ customHttpsOrigin: 'http://pc.ts.net' }, 'customHttpsOrigin', ''],
    [{ customHttpsOrigin: 'https://user:pw@pc.ts.net' }, 'customHttpsOrigin', ''],
    [{ customHttpsOrigin: 'https://pc.ts.net/app?x=1' }, 'customHttpsOrigin', ''],
    [{ customHttpsOrigin: 'javascript:alert(1)' }, 'customHttpsOrigin', ''],
    [{ customHttpsOrigin: 'https://pc.ts.net:8443' }, 'customHttpsOrigin', 'https://pc.ts.net:8443'],
    [{ webhookUrl: 'file:///etc/passwd' }, 'webhookUrl', ''],
    [{ webhookUrl: 'https://token@ntfy.example/x' }, 'webhookUrl', ''],
    [{ webhookUrl: `https://ntfy.example/${'x'.repeat(600)}` }, 'webhookUrl', ''],
    [{ webhookUrl: 'http://192.168.1.9:8080/jenny' }, 'webhookUrl', 'http://192.168.1.9:8080/jenny'],
  ];
  for (const [input, key, expected] of cases) {
    assert.equal(normalizeRemoteControl(input)[key], expected, JSON.stringify(input));
  }
  // Unknown keys, secrets included, are dropped.
  const cleaned = normalizeRemoteControl({ enabled: true, vapidPrivateKey: 'x', webhookToken: 'y', devices: [] });
  assert.deepEqual(Object.keys(cleaned).sort(), Object.keys(ALL_OFF).sort());
});

test('reading shell config loads nothing under services/remote/', () => {
  const marker = `${path.sep}services${path.sep}remote${path.sep}`;
  // This test file itself required only the shell-config modules above.
  assert.deepEqual(Object.keys(require.cache).filter((file) => file.includes(marker)), []);
});
