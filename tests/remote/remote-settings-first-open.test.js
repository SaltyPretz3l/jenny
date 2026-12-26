'use strict';

// Settings > Remote Control (row 229): the first open (nothing loaded or called before it, then one getState and one
// subscription, unsubscribed on leaving and on disposal) and the page's calls, row by row, over a stubbed
// `window.jennyShell.remote`. Model: tests/renderer-settings-team-first-open.test.js.
// new-test-file: the page's calls and its first open are a new surface; the view test holds the markup and the pairing test the tray.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const manifest = require('../../renderer/shell/renderer-settings-script-manifest');
const SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', 'renderer', 'shell', 'renderer-settings-utils.js'), 'utf8');
const NAMES = new Map(manifest.remoteSection);
const TS = 'https://desk.tail1a2b.ts.net';
const LAN = 'http://192.168.1.24:47820';
const DEV = 'rdev_AAAAAAAAAAAAAAAAAAAA';
const TS_ORIGIN = { origin: TS, transport: 'loopback_https', kind: 'tailscale' };

const settings = (over = {}) => ({ enabled: true, port: 47820, allow_lan: false, lan_interface: null, custom_https_origin: '', keep_in_tray: false,
  push_enabled: false, webhook_enabled: false, webhook_url: '', files_enabled: true, ...over });
const snap = (over = {}) => ({ loaded: true, phase: 'running', enabled: true, force_local: false, error_reason: '', settings: settings(), has_webhook_token: false,
  port: 47820, origins: [TS_ORIGIN], lan: { allowed: false, address: null, reason: '' }, devices: [], device_limit: 5, pairing: { open: false }, tray: { active: true, reason: '' },
  tailscale: { installed: true, running: true, dns_name: 'desk.tail1a2b.ts.net', serve: { active: true, https_origin: TS }, funnel: false, command: 'tailscale serve --bg http://127.0.0.1:47820', reason: '' }, ...over });
const OFF = snap({ phase: 'off', enabled: false, origins: [], tailscale: null, settings: settings({ enabled: false }) });
const phone = (over = {}) => ({ device_id: DEV, label: 'Pixel 9 · Chrome', created_at: 1, last_seen_at: 5, push: false, connected: false, sessions: [], ...over });

const flush = async () => { for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };

// A JSDOM page with the real inventory modules and a recording `jennyShell.remote`. `answers[method]` is a value or a function of the payload.
function page({ answers = {}, state = snap(), bridge = true } = {}) {
  const w = new JSDOM('<!doctype html><body><section id="remoteSettingsSection"><div id="remoteSettingsMount"></div></section></body>', { url: 'https://jenny.invalid/' }).window;
  w.stylesheetLoaderUtils = require('../../renderer/shared/stylesheet-loader-utils'); // as in the app (row 236 W1.1)
  const saved = {};
  for (const key of ['window', 'document', 'inventory', 'inventoryTextField', 'rendererSettingsRemoteSection']) saved[key] = globalThis[key];
  globalThis.window = w;
  globalThis.document = w.document;
  globalThis.inventory = { settingsField: require('../../renderer/inventory/settings-field'), selectField: require('../../renderer/inventory/select-field'),
    actionButton: require('../../renderer/inventory/action-button'), segmentedControl: require('../../renderer/inventory/segmented-control'),
    toggleSwitch: require('../../renderer/inventory/toggle-switch').toggleSwitch };
  globalThis.inventoryTextField = require('../../renderer/inventory/text-field');
  for (const [src] of manifest.remoteSection) delete require.cache[require.resolve('../../' + src)];
  const calls = [];
  const subscribers = new Set();
  const given = { getState: { ok: true, state }, ...answers };
  const remote = new Proxy({}, { get(_t, name) {
    if (name === 'onState') return (fn) => { subscribers.add(fn); return () => { subscribers.delete(fn); }; };
    return (payload) => {
      calls.push({ method: name, payload });
      const answer = Object.hasOwn(given, name) ? given[name] : { ok: true, state };
      return Promise.resolve(typeof answer === 'function' ? answer(payload) : answer);
    };
  } });
  const copied = [];
  w.jennyShell = { ...(bridge ? { remote } : {}), clipboard: { writeText: (text) => { copied.push(text); return Promise.resolve(); } } };
  const requested = [];
  w.rendererSettingsScriptManifest = manifest;
  w.scriptLoaderUtils = { ensureScript({ src, isReady }) {
    requested.push(src);
    const name = NAMES.get(src);
    if (name && !w[name]) w[name] = require('../../' + src);
    return Promise.resolve(isReady());
  } };
  const section = require('../../renderer/shell/renderer-settings-remote-section');
  const mount = w.document.getElementById('remoteSettingsMount');
  const container = w.document.getElementById('remoteSettingsSection');
  const restore = () => {
    section.leaveRemoteSection();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; }
  };
  const push = (next) => { for (const fn of [...subscribers]) fn(next); };
  const sent = (method) => calls.filter((call) => call.method === method);
  const $ = (selector) => mount.querySelector(selector);
  const click = (selector) => { const el = $(selector); assert.ok(el, selector + ' is on the page'); el.click(); };
  const type = (selector, value) => { const el = $(selector); el.focus(); el.value = value; el.dispatchEvent(new w.Event('input', { bubbles: true })); };
  const say = () => mount.textContent.replace(/\s+/g, ' ');
  return { w, section, mount, container, calls, subscribers, copied, requested, restore, push, sent, $, click, type, say,
    open: async (deps = {}) => { section.showRemoteSection(container, { windowRef: w, ...deps }); await flush(); } };
}

function browserUtils() {
  const amdRequireCalls = [];
  const sandbox = { console, require: (name) => { amdRequireCalls.push(name); throw new Error('Check dependency list! ' + name); },
    appearanceUtils: require('../../shared/appearance-utils'), rendererSettingsSupport: require('../../renderer/shell/renderer-settings-support'),
    rendererSettingsCoreRenderers: require('../../renderer/shell/renderer-settings-core-renderers'), rendererSettingsSectionRegistry: require('../../renderer/shell/renderer-settings-section-registry'),
    rendererSettingsFoundation: require('../../renderer/shell/renderer-settings-foundation'), rendererSettingsControlTowerUtils: require('../../renderer/shell/renderer-settings-control-tower-utils'),
    rendererSettingsLazyRenderers: require('../../renderer/shell/renderer-settings-lazy-renderers'), rendererSettingsV2Surfaces: require('../../renderer/shell/renderer-settings-v2-surfaces'),
    rendererSettingsAppearancePicker: require('../../renderer/shell/renderer-settings-appearance-picker') };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(SOURCE, sandbox, { filename: 'renderer-settings-utils.js' });
  return { utils: sandbox.rendererSettingsUtils, amdRequireCalls };
}
const settingsState = (section) => ({ ui: { activeView: 'settings', activeSettingsSection: section }, features: { featureFlags: {} } });

// ------------------------------------------------------------------ first open

test('before the section is opened nothing loads, nothing is called and nothing is subscribed', async (t) => {
  const p = page();
  t.after(p.restore);
  const { utils, amdRequireCalls } = browserUtils();
  for (const section of ['models', 'team', 'general']) utils.syncRemoteSettingsSection({ state: settingsState(section), windowRef: p.w, activeSection: section });
  await flush();
  assert.deepEqual(p.requested, [], 'no script is requested');
  assert.equal(p.w.document.querySelector('link[rel="stylesheet"]'), null, 'no stylesheet is added');
  assert.deepEqual(p.calls, []);
  assert.equal(p.subscribers.size, 0);
  assert.deepEqual(amdRequireCalls, []);
});

test('the first open loads the scripts and both stylesheets, asks for the detailed state once and subscribes once', async (t) => {
  const p = page();
  t.after(p.restore);
  const { utils, amdRequireCalls } = browserUtils();
  const state = settingsState('remote');
  utils.syncRemoteSettingsSection({ state, windowRef: p.w, activeSection: 'remote' });
  await flush();
  assert.deepEqual(p.requested, manifest.remoteSection.map(([src]) => src), 'the strings, Full control, the view, the pairing tray, then the page');
  assert.deepEqual([...p.w.document.querySelectorAll('link[rel="stylesheet"]')].map((l) => l.getAttribute('href')), ['styles/team-settings.css', 'styles/remote-settings.css']);
  assert.deepEqual(p.calls.map((c) => [c.method, c.payload]), [['getState', { detail: true }]]);
  assert.equal(p.subscribers.size, 1);
  assert.match(p.say(), /Running on Tailscale/);
  // The render passes that follow (Settings redraws often) neither load nor ask again.
  utils.syncRemoteSettingsSection({ state, windowRef: p.w, activeSection: 'remote' });
  utils.syncRemoteSettingsSection({ state, windowRef: p.w, activeSection: 'remote' });
  await flush();
  assert.equal(p.sent('getState').length, 1);
  assert.equal(p.subscribers.size, 1);
  assert.deepEqual(p.requested, manifest.remoteSection.map(([src]) => src));
  assert.deepEqual(amdRequireCalls, [], 'the browser-style module never reaches for require');
});

test('leaving the section unsubscribes and empties the page; another visit asks again', async (t) => {
  const p = page();
  t.after(p.restore);
  const { utils } = browserUtils();
  utils.syncRemoteSettingsSection({ state: settingsState('remote'), windowRef: p.w, activeSection: 'remote' });
  await flush();
  utils.syncRemoteSettingsSection({ state: settingsState('general'), windowRef: p.w, activeSection: 'general' });
  assert.equal(p.subscribers.size, 0);
  assert.equal(p.mount.innerHTML, '');
  utils.syncRemoteSettingsSection({ state: settingsState('remote'), windowRef: p.w, activeSection: 'remote' });
  await flush();
  assert.equal(p.sent('getState').length, 2);
  assert.equal(p.subscribers.size, 1);
});

test('switching to another view while the section stays chosen leaves it too', async (t) => {
  const p = page();
  t.after(p.restore);
  const { utils } = browserUtils();
  utils.syncRemoteSettingsSection({ state: settingsState('remote'), windowRef: p.w, activeSection: 'remote' });
  await flush();
  utils.syncRemoteSettingsSection({ state: { ui: { activeView: 'chat', activeSettingsSection: 'remote' } }, windowRef: p.w, activeSection: 'remote' });
  assert.equal(p.subscribers.size, 0);
});

test('the renderer\'s disposal (__disposeRenderer) leaves the page: unsubscribed, nothing left on screen', async (t) => {
  const p = page();
  t.after(p.restore);
  await p.open();
  assert.equal(p.subscribers.size, 1);
  globalThis.rendererSettingsRemoteSection = p.section;
  const el = () => p.w.document.createElement('div');
  const dom = new Proxy({}, { get: (_t, key) => (typeof key === 'string' ? el() : undefined) });
  const callbacks = new Proxy({}, { get: () => () => ({}) });
  const state = settingsState('remote');
  const renderer = require('../../renderer/shell/renderer-settings-utils').createSettingsRenderer({ state, constants: { ACTIVITY_SCOPE: new Proxy({}, { get: (_t, k) => String(k) }) }, dom, callbacks });
  renderer.dispose();
  assert.equal(p.subscribers.size, 0);
  assert.equal(p.mount.innerHTML, '');
});

test('the feature flag off: the page says so, grey, with every control disabled and the reason; the subscription is dropped', async (t) => {
  const p = page({ answers: { getState: { ok: false, reason: 'disabled' } } });
  t.after(p.restore);
  await p.open();
  assert.equal(p.$('.settings-page-status').getAttribute('data-state'), 'idle');
  assert.equal(p.$('.settings-page-status-value').textContent, 'Turned off for this install');
  assert.match(p.say(), /Remote Control is switched off by JENNY_ENABLE_REMOTE_CONTROL=0\./);
  assert.deepEqual([...p.mount.querySelectorAll('button, input, select')].filter((el) => !el.disabled).length, 0);
  assert.equal(p.subscribers.size, 0);
  p.mount.querySelector('[data-inv-toggle="remoteMaster"]').click();
  assert.equal(p.sent('updateSettings').length, 0, 'a disabled page sends nothing');
});

test('no bridge in this window: the same disabled page with its own reason, and no call is made', async (t) => {
  const p = page({ bridge: false });
  t.after(p.restore);
  await p.open();
  assert.equal(p.$('.settings-page-status-value').textContent, 'Turned off for this install');
  assert.match(p.say(), /Remote Control is not available in this window\./);
  assert.equal([...p.mount.querySelectorAll('button, input, select')].filter((el) => !el.disabled).length, 0);
});

test('a state pushed before the first answer is not overwritten by it', async (t) => {
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  const p = page({ answers: { getState: () => slow } });
  t.after(p.restore);
  p.section.showRemoteSection(p.container, { windowRef: p.w });
  assert.match(p.say(), /Checking Remote Control/);
  p.push(snap({ phase: 'held', force_local: true, origins: [] }));
  release({ ok: true, state: snap() });
  await flush();
  assert.equal(p.$('.settings-page-status-value').textContent, 'Paused by Force local');
});

// ---------------------------------------------------------------- the page's calls

test('the master switch sends updateSettings({ enabled }), shows the new position at once and the answer after', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const p = page({ state: OFF, answers: { updateSettings: () => gate } });
  t.after(p.restore);
  await p.open();
  assert.equal(p.$('[data-inv-toggle="remoteMaster"]').getAttribute('aria-checked'), 'false');
  p.click('[data-inv-toggle="remoteMaster"]');
  assert.deepEqual(p.sent('updateSettings').map((c) => c.payload), [{ enabled: true }]);
  assert.equal(p.$('[data-inv-toggle="remoteMaster"]').getAttribute('aria-checked'), 'true', 'the new position while the call is out');
  release({ ok: true, state: snap() });
  await flush();
  assert.equal(p.$('[data-inv-toggle="remoteMaster"]').getAttribute('aria-checked'), 'true');
  assert.match(p.say(), /Running on Tailscale/);
});

test('a refused switch goes back to where it was, with one sentence in its row', async (t) => {
  const p = page({ answers: { updateSettings: { ok: false, error_code: 'CMP-REMOTE-0102', reason: 'not_reachable' } } });
  t.after(p.restore);
  await p.open();
  p.click('[data-inv-toggle="remoteMaster"]');
  await flush();
  assert.equal(p.$('[data-inv-toggle="remoteMaster"]').getAttribute('aria-checked'), 'true', 'still on');
  assert.match(p.say(), /Remote Control is not answering\. Try again in a moment\./);
  assert.ok(!/CMP-REMOTE|not_reachable/.test(p.say()), 'never a raw code');
});

test('under Force local the master switch, Add a phone and Home Wi-Fi do nothing', async (t) => {
  const p = page({ state: snap({ phase: 'held', force_local: true, origins: [] }) });
  t.after(p.restore);
  await p.open();
  for (const id of ['remoteMaster', 'remoteWifi']) { assert.equal(p.$('[data-inv-toggle="' + id + '"]').disabled, true, id); p.$('[data-inv-toggle="' + id + '"]').click(); }
  p.$('[data-remote-action="pair-toggle"]').click();
  assert.equal(p.sent('updateSettings').length + p.sent('openPairing').length, 0);
  assert.match(p.say(), /Off while Force local is on\./);
});

test('Try again starts a fresh attempt with updateSettings({ enabled: true }), which the service reconciles on every call', async (t) => {
  const p = page({ state: snap({ phase: 'error', error_reason: 'port_in_use', origins: [] }) });
  t.after(p.restore);
  await p.open();
  p.click('[data-remote-action="retry"]');
  assert.deepEqual(p.sent('updateSettings').map((c) => c.payload), [{ enabled: true }]);
  assert.equal(p.sent('probeTailscale').length, 0, 'probeTailscale refuses unless running, so it is not the retry');
});

test('Check again calls probeTailscale; a refusal is one sentence under the row', async (t) => {
  const p = page({ answers: { probeTailscale: { ok: false, reason: 'invalid_request', detail: 'remote_off' } } });
  t.after(p.restore);
  await p.open();
  p.click('[data-remote-action="ts-setup"]');
  p.click('[data-remote-action="ts-check"]');
  await flush();
  assert.equal(p.sent('probeTailscale').length, 1);
  assert.match(p.say(), /Turn on Remote Control first\./);
});

test('the own HTTPS address saves through updateSettings; a refused one keeps its text and says why', async (t) => {
  const refused = { ok: false, reason: 'invalid_request', detail: 'bad_origin' };
  const p = page({ answers: { updateSettings: (payload) => (payload.custom_https_origin === 'ftp://nope' ? refused : { ok: true, state: snap({ settings: settings({ custom_https_origin: payload.custom_https_origin }) }) }) } });
  t.after(p.restore);
  await p.open();
  p.click('[data-remote-action="ts-setup"]');
  p.type('#remoteCustomOrigin', 'ftp://nope');
  p.click('[data-remote-action="custom-save"]');
  await flush();
  assert.match(p.say(), /That is not an https address\./);
  assert.equal(p.$('#remoteCustomOrigin').value, 'ftp://nope');
  p.type('#remoteCustomOrigin', 'https://jenny.example.home');
  p.click('[data-remote-action="custom-save"]');
  await flush();
  assert.deepEqual(p.sent('updateSettings').map((c) => c.payload), [{ custom_https_origin: 'ftp://nope' }, { custom_https_origin: 'https://jenny.example.home' }]);
  assert.equal(p.$('#remoteCustomOrigin').value, 'https://jenny.example.home');
  assert.ok(!/not an https address/.test(p.say()));
});

test('an address the service turned into nothing also reads as not an https address', async (t) => {
  const p = page({ answers: { updateSettings: { ok: true, state: snap() } } });
  t.after(p.restore);
  await p.open();
  p.click('[data-remote-action="ts-setup"]');
  p.type('#remoteCustomOrigin', 'http://plain.example');
  p.click('[data-remote-action="custom-save"]');
  await flush();
  assert.match(p.say(), /That is not an https address\./);
});

test('Home Wi-Fi: the switch sends allow_lan, the networks are listed once, the picker sends lan_interface', async (t) => {
  const lan = [{ name: 'Wi-Fi', address: '192.168.1.24', virtual: false, is_default: true }, { name: 'Ethernet', address: '192.168.1.30', virtual: false, is_default: false }];
  const on = snap({ settings: settings({ allow_lan: true }), origins: [TS_ORIGIN, { origin: LAN, transport: 'lan_http', kind: 'lan' }], lan: { allowed: true, address: '192.168.1.24', reason: '' } });
  const p = page({ answers: { updateSettings: { ok: true, state: on }, listLanInterfaces: { ok: true, interfaces: lan } } });
  t.after(p.restore);
  await p.open();
  assert.equal(p.sent('listLanInterfaces').length, 0, 'nothing is listed while Wi-Fi is off');
  p.click('[data-inv-toggle="remoteWifi"]');
  await flush();
  assert.deepEqual(p.sent('updateSettings').map((c) => c.payload), [{ allow_lan: true }]);
  assert.equal(p.sent('listLanInterfaces').length, 1);
  assert.deepEqual([...p.mount.querySelectorAll('#remoteLanInterface option')].map((o) => o.value), ['', '192.168.1.24', '192.168.1.30']);
  assert.match(p.say(), /Not encrypted\./);
  const select = p.$('#remoteLanInterface');
  select.value = '192.168.1.30';
  select.dispatchEvent(new p.w.Event('change', { bubbles: true }));
  await flush();
  const again = p.$('#remoteLanInterface');
  again.value = '';
  again.dispatchEvent(new p.w.Event('change', { bubbles: true }));
  await flush();
  assert.deepEqual(p.sent('updateSettings').slice(1).map((c) => c.payload), [{ lan_interface: '192.168.1.30' }, { lan_interface: null }]);
});

test('Remove a phone sends revokeDevice({ device_id }) and says it was removed; Remove every phone asks in place first', async (t) => {
  const two = snap({ devices: [phone(), phone({ device_id: 'rdev_BBBBBBBBBBBBBBBBBBBB', label: 'iPad' })] });
  const p = page({ state: two, answers: { revokeDevice: { ok: true, state: snap({ devices: [phone({ device_id: 'rdev_BBBBBBBBBBBBBBBBBBBB', label: 'iPad' })] }) }, forgetAll: { ok: true, state: snap() } } });
  t.after(p.restore);
  await p.open();
  p.click('[data-remote-action="device-remove"][data-device-id="' + DEV + '"]');
  await flush();
  assert.deepEqual(p.sent('revokeDevice').map((c) => c.payload), [{ device_id: DEV }]);
  assert.match(p.say(), /Removed\. This phone is signed out now\./);
  assert.equal(p.mount.querySelectorAll('.team-set-person').length, 1);
  p.click('[data-remote-action="forget-open"]');
  assert.equal(p.sent('forgetAll').length, 0, 'it asks first');
  assert.match(p.say(), /Remove every phone\? Each one has to be added again\./);
  assert.equal(p.w.document.activeElement.getAttribute('data-remote-action'), 'forget-cancel', 'focus rests on the safe choice');
  p.click('[data-remote-action="forget-cancel"]');
  assert.equal(p.$('[data-remote-confirm]'), null);
  p.click('[data-remote-action="forget-open"]');
  p.click('[data-remote-action="forget-confirm"]');
  await flush();
  assert.equal(p.sent('forgetAll').length, 1);
  assert.match(p.say(), /No phone is paired yet\./);
});

test('a phone that was already gone, and a call that never answers, each read as one plain sentence', async (t) => {
  const p = page({ state: snap({ devices: [phone()] }), answers: { revokeDevice: { ok: false, error_code: 'CMP-REMOTE-0103', reason: 'not_found' }, sendTestAlert: () => Promise.reject(new Error('boom')) } });
  t.after(p.restore);
  await p.open();
  p.click('[data-remote-action="device-remove"]');
  await flush();
  assert.match(p.$('.team-set-person__hint').textContent, /That phone was already removed\./);
  p.click('[data-inv-toggle="remoteAlerts"]');
  await flush();
  p.push(snap({ devices: [phone()], settings: settings({ push_enabled: true }) }));
  p.click('[data-remote-action="alert-test"]');
  await flush();
  assert.match(p.say(), /That did not work\. Try again\./);
  assert.ok(!/boom|CMP-/.test(p.say()));
});

test('the project files switch starts on and sends files_enabled; a refused change goes back with its sentence', async (t) => {
  const p = page({ answers: { updateSettings: (payload) => (payload.files_enabled === false
    ? { ok: true, state: snap({ settings: settings({ files_enabled: false }) }) } : { ok: false, reason: 'not_reachable' }) } });
  t.after(p.restore);
  await p.open();
  const toggle = () => p.$('[data-inv-toggle="remoteFiles"]');
  assert.equal(toggle().getAttribute('aria-checked'), 'true');
  p.click('[data-inv-toggle="remoteFiles"]');
  await flush();
  assert.equal(toggle().getAttribute('aria-checked'), 'false');
  p.click('[data-inv-toggle="remoteFiles"]');
  await flush();
  assert.deepEqual(p.sent('updateSettings').map((c) => c.payload), [{ files_enabled: false }, { files_enabled: true }]);
  assert.equal(toggle().getAttribute('aria-checked'), 'false', 'still off');
  assert.match(p.say(), /Remote Control is not answering\. Try again in a moment\./);
});

test('When you are away: the tray and alerts switches send their settings; Send a test alert shows its answer', async (t) => {
  const p = page({ answers: { sendTestAlert: { ok: true, result: { push: 2, webhook: false } } } });
  t.after(p.restore);
  await p.open();
  p.click('[data-inv-toggle="remoteTray"]');
  p.click('[data-inv-toggle="remoteAlerts"]');
  await flush();
  assert.deepEqual(p.sent('updateSettings').map((c) => c.payload), [{ keep_in_tray: true }, { push_enabled: true }]);
  p.push(snap({ settings: settings({ push_enabled: true }) }));
  p.click('[data-remote-action="alert-test"]');
  await flush();
  assert.equal(p.sent('sendTestAlert').length, 1);
  assert.match(p.say(), /Test alert sent to 2 phones\./);
});

test('Keep this PC awake saves updateSettings({ keep_awake }); a failed save goes back with a sentence in its row', async (t) => {
  const p = page({ answers: { updateSettings: (payload) => (payload.keep_awake === 'always'
    ? { ok: true, state: snap({ settings: settings({ keep_awake: 'always' }) }) } : { ok: false, reason: 'not_reachable' }) } });
  t.after(p.restore);
  await p.open();
  const choose = async (value) => {
    const select = p.$('#remoteKeepAwake');
    select.value = value;
    select.dispatchEvent(new p.w.Event('change', { bubbles: true }));
    await flush();
  };
  await choose('always');
  assert.equal(p.$('#remoteKeepAwake').value, 'always');
  await choose('plugged_in');
  assert.deepEqual(p.sent('updateSettings').map((c) => c.payload), [{ keep_awake: 'always' }, { keep_awake: 'plugged_in' }]);
  assert.equal(p.$('#remoteKeepAwake').value, 'always', 'back to the saved choice');
  const row = p.$('[data-settings-field="remoteAwakeRow"]');
  assert.match(row.nextElementSibling.textContent, /Remote Control is not answering\./);
});

test('the own service: switch, address and a write-only token; the token field never receives a saved value', async (t) => {
  const p = page({ answers: { updateSettings: { ok: true, state: snap({ settings: settings({ webhook_url: 'https://ntfy.example.home/jenny' }), has_webhook_token: true }) }, setWebhookToken: { ok: true, state: snap({ has_webhook_token: true }) } } });
  t.after(p.restore);
  await p.open();
  p.click('[data-remote-summary="hook"]');
  p.$('details[data-remote-fold="hook"]').open = true;
  p.$('details[data-remote-fold="hook"]').dispatchEvent(new p.w.Event('toggle'));
  p.click('[data-inv-toggle="remoteWebhookOn"]');
  p.type('#remoteWebhookUrl', 'https://ntfy.example.home/jenny');
  p.type('#remoteWebhookToken', 's3cret-token');
  p.click('[data-remote-action="hook-save"]');
  await flush();
  assert.deepEqual(p.sent('updateSettings').map((c) => c.payload), [{ webhook_enabled: true }, { webhook_url: 'https://ntfy.example.home/jenny' }]);
  assert.deepEqual(p.sent('setWebhookToken').map((c) => c.payload), [{ token: 's3cret-token' }]);
  assert.equal(p.$('#remoteWebhookToken').value, '', 'a saved token leaves the field');
  assert.equal(p.$('#remoteWebhookToken').placeholder, 'Saved. Type to replace.');
  assert.ok(!p.mount.innerHTML.includes('s3cret-token'), 'the token is nowhere in the page');
  assert.equal(p.$('details[data-remote-fold="hook"]').open, true, 'the fold stays as it was left');
  p.click('[data-remote-action="hook-clear"]');
  await flush();
  assert.deepEqual(p.sent('setWebhookToken').map((c) => c.payload), [{ token: 's3cret-token' }, { token: null }], 'removing sends null: the service refuses an empty string');
});

test('a redraw keeps the focused control and text typed but not saved', async (t) => {
  const p = page();
  t.after(p.restore);
  await p.open();
  p.click('[data-remote-action="ts-setup"]');
  p.type('#remoteCustomOrigin', 'https://half.typed');
  p.click('[data-remote-summary="hook"]');
  p.$('details[data-remote-fold="hook"]').open = true;
  p.$('details[data-remote-fold="hook"]').dispatchEvent(new p.w.Event('toggle'));
  p.type('#remoteWebhookToken', 'typed-secret');
  p.$('#remoteCustomOrigin').focus();
  p.push(snap({ devices: [phone()] }));
  const field = p.$('#remoteCustomOrigin');
  assert.equal(field.value, 'https://half.typed');
  assert.equal(p.w.document.activeElement, field, 'focus is where it was');
  assert.equal(p.$('#remoteWebhookToken').value, 'typed-secret');
  p.w.document.activeElement.blur();
  p.$('[data-remote-action="ts-check"]').focus();
  p.push(snap({ devices: [phone(), phone({ device_id: 'rdev_BBBBBBBBBBBBBBBBBBBB', label: 'B' })] }));
  assert.equal(p.w.document.activeElement.getAttribute('data-remote-action'), 'ts-check');
});

test('Copy writes the address and reads Copied for a moment', async (t) => {
  const p = page();
  t.after(p.restore);
  await p.open();
  p.click('[data-remote-action="ts-setup"]');
  p.click('[data-remote-action="copy"]');
  await flush();
  assert.deepEqual(p.copied, [TS]);
  assert.equal(p.$('[data-remote-action="copy"]').textContent.trim(), 'Copied');
});

test('a phone label is escaped on the live page too', async (t) => {
  const p = page({ state: snap({ devices: [phone({ label: '<img src=x onerror=alert(1)>' })] }) });
  t.after(p.restore);
  await p.open();
  assert.equal(p.mount.querySelector('img'), null);
  assert.equal(p.$('.team-set-person__name').textContent, '<img src=x onerror=alert(1)>');
});

// ------------------------------------------------------------ rename and the port

const key = (p, selector, name) => p.$(selector).dispatchEvent(new p.w.KeyboardEvent('keydown', { key: name, bubbles: true }));
const DEV_B = 'rdev_BBBBBBBBBBBBBBBBBBBB';

test('Rename turns the name into a field, Save sends renameDevice({ device_id, label }) and the page shows the new name', async (t) => {
  const renamed = snap({ devices: [phone({ label: 'Kitchen tablet' })] });
  const p = page({ state: snap({ devices: [phone()] }), answers: { renameDevice: { ok: true, state: renamed } } });
  t.after(p.restore);
  await p.open();
  p.click('[data-remote-action="device-rename"]');
  const field = p.$('#remoteRenameInput');
  assert.equal(field.value, 'Pixel 9 · Chrome');
  assert.equal(p.w.document.activeElement, field, 'focus goes to the field');
  p.type('#remoteRenameInput', '  Kitchen tablet ');
  p.push(snap({ devices: [phone()] }));
  assert.equal(p.$('#remoteRenameInput').value, '  Kitchen tablet ', 'a redraw keeps what was typed');
  p.click('[data-remote-action="device-rename-save"]');
  await flush();
  assert.deepEqual(p.sent('renameDevice').map((c) => c.payload), [{ device_id: DEV, label: 'Kitchen tablet' }]);
  assert.equal(p.$('#remoteRenameInput'), null, 'edit mode ends');
  assert.match(p.$('.team-set-person__name').textContent, /^Kitchen tablet$/);
  assert.equal(p.w.document.activeElement.getAttribute('data-remote-action'), 'device-rename', 'focus returns to Rename');
});

test('Enter saves and Escape cancels a rename without a call; only one row is in edit mode at a time', async (t) => {
  const two = snap({ devices: [phone(), phone({ device_id: DEV_B, label: 'iPad' })] });
  const p = page({ state: two, answers: { renameDevice: { ok: true, state: two } } });
  t.after(p.restore);
  await p.open();
  p.click('[data-remote-action="device-rename"][data-device-id="' + DEV + '"]');
  p.type('#remoteRenameInput', 'Changed my mind');
  key(p, '#remoteRenameInput', 'Escape');
  assert.equal(p.$('#remoteRenameInput'), null);
  assert.equal(p.sent('renameDevice').length, 0);
  assert.match(p.$('.team-set-person__name').textContent, /Pixel 9/, 'the name is unchanged');
  p.click('[data-remote-action="device-rename"][data-device-id="' + DEV + '"]');
  assert.equal(p.$('#remoteRenameInput').value, 'Pixel 9 · Chrome', 'a new edit starts from the saved name');
  p.click('[data-remote-action="device-rename"][data-device-id="' + DEV_B + '"]');
  assert.equal(p.mount.querySelectorAll('#remoteRenameInput').length, 1);
  assert.equal(p.$('#remoteRenameInput').closest('[data-device-id]').getAttribute('data-device-id'), DEV_B);
  p.type('#remoteRenameInput', 'Tablet');
  key(p, '#remoteRenameInput', 'Enter');
  await flush();
  assert.deepEqual(p.sent('renameDevice').map((c) => c.payload), [{ device_id: DEV_B, label: 'Tablet' }]);
});

test('a refused rename says so in the row and stays in edit mode with what was typed; a blank name is not sent', async (t) => {
  const p = page({ state: snap({ devices: [phone()] }), answers: { renameDevice: { ok: false, error_code: 'CMP-REMOTE-0111', reason: 'invalid_request', detail: 'bad_label' } } });
  t.after(p.restore);
  await p.open();
  p.click('[data-remote-action="device-rename"]');
  p.type('#remoteRenameInput', '   ');
  p.click('[data-remote-action="device-rename-save"]');
  await flush();
  assert.equal(p.sent('renameDevice').length, 0, 'nothing to send');
  assert.match(p.$('.team-set-person__hint').textContent, /^That name could not be saved\.$/);
  p.type('#remoteRenameInput', 'Tablet');
  p.click('[data-remote-action="device-rename-save"]');
  await flush();
  assert.equal(p.sent('renameDevice').length, 1);
  assert.equal(p.$('#remoteRenameInput').value, 'Tablet');
  assert.match(p.$('.team-set-person__hint').textContent, /^That name could not be saved\.$/);
  assert.ok(!/CMP-|bad_label/.test(p.say()));
  p.click('[data-remote-action="device-rename-cancel"]');
  assert.equal(p.$('#remoteRenameInput'), null);
});

test('Advanced: the port field saves updateSettings({ port }); a port out of range or not a whole number is not sent', async (t) => {
  const p = page({ answers: { updateSettings: { ok: true, state: snap({ settings: settings({ port: 47999 }) }) } } });
  t.after(p.restore);
  await p.open();
  assert.equal(p.$('details[data-remote-fold="advanced"]').open, false);
  assert.equal(p.$('#remotePortInput').value, '47820');
  for (const bad of ['80', '1023', '65536', '12.5', 'abc', '']) {
    p.type('#remotePortInput', bad);
    p.click('[data-remote-action="port-save"]');
    await flush();
    assert.match(p.say(), /Use a port between 1024 and 65535\./, JSON.stringify(bad));
  }
  assert.equal(p.sent('updateSettings').length, 0);
  p.type('#remotePortInput', '47999');
  key(p, '#remotePortInput', 'Enter');
  await flush();
  assert.deepEqual(p.sent('updateSettings').map((c) => c.payload), [{ port: 47999 }]);
  assert.ok(!/Use a port between/.test(p.say()), 'the sentence goes once it is saved');
  assert.match(p.say(), /Saved\./);
});

test('Advanced: a refused port save puts one plain sentence under the field and keeps what was typed', async (t) => {
  const p = page({ answers: { updateSettings: { ok: false, reason: 'not_reachable' } } });
  t.after(p.restore);
  await p.open();
  p.type('#remotePortInput', '47999');
  p.click('[data-remote-action="port-save"]');
  await flush();
  assert.match(p.say(), /Remote Control is not answering\./);
  assert.equal(p.$('#remotePortInput').value, '47999');
});
