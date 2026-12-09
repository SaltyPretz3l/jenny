'use strict';

// Settings > Remote Control (row 229): the pairing tray under "Add a phone". It opens with the picture, the two steps,
// the code and a countdown; it ends on use, expiry, Cancel, Escape and leaving the page, and each time the picture and
// the code are gone from the page and focus is back on Add a phone.
// new-test-file: the tray is its own surface (its own state and timer); the page's calls are in the first-open test.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const manifest = require('../../renderer/shell/renderer-settings-script-manifest');
const QR_SRC = 'renderer/team/renderer-team-qr.js';
const TS = 'https://desk.tail1a2b.ts.net';
const LAN = 'http://192.168.1.24:47820';
const DEV = 'rdev_AAAAAAAAAAAAAAAAAAAA';
const CODE = 'K7QM4T9X';
const T0 = 1_800_000_000_000;
const TS_ORIGIN = { origin: TS, transport: 'loopback_https', kind: 'tailscale' };
const LAN_ORIGIN = { origin: LAN, transport: 'lan_http', kind: 'lan' };

const settings = (over = {}) => ({ enabled: true, port: 47820, allow_lan: false, lan_interface: null, custom_https_origin: '', keep_in_tray: false,
  push_enabled: false, webhook_enabled: false, webhook_url: '', ...over });
const snap = (over = {}) => ({ loaded: true, phase: 'running', enabled: true, force_local: false, error_reason: '', settings: settings(), has_webhook_token: false,
  port: 47820, origins: [TS_ORIGIN], lan: { allowed: false, address: null, reason: '' }, devices: [], device_limit: 5, pairing: { open: false }, tray: { active: true, reason: '' },
  tailscale: { installed: true, running: true, dns_name: 'desk.tail1a2b.ts.net', serve: { active: true, https_origin: TS }, funnel: false, command: 'tailscale serve', reason: '' }, ...over });
const phone = (over = {}) => ({ device_id: DEV, label: 'Pixel 9', created_at: 1, last_seen_at: 5, push: false, connected: false,
  sessions: [{ origin: TS, transport: 'loopback_https', last_seen_at: 5 }], ...over });
const open = (origin, left = 180_000) => ({ open: true, origin, transport: 'loopback_https', expires_at: T0 + left, attempts_left: 5 });

const flush = async () => { for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };

// The tray under test: a JSDOM page, a recording bridge, a clock the test moves and an interval it ticks by hand.
function page({ state = snap(), answers = {}, qr = 'ok' } = {}) {
  const w = new JSDOM('<!doctype html><body><section id="remoteSettingsSection"><div id="remoteSettingsMount"></div></section></body>', { url: 'https://jenny.invalid/' }).window;
  const saved = {};
  for (const key of ['window', 'document', 'inventory', 'inventoryTextField']) saved[key] = globalThis[key];
  globalThis.window = w;
  globalThis.document = w.document;
  globalThis.inventory = { settingsField: require('../../renderer/inventory/settings-field'), selectField: require('../../renderer/inventory/select-field'),
    actionButton: require('../../renderer/inventory/action-button'), segmentedControl: require('../../renderer/inventory/segmented-control'),
    toggleSwitch: require('../../renderer/inventory/toggle-switch').toggleSwitch };
  globalThis.inventoryTextField = require('../../renderer/inventory/text-field');
  for (const [src] of manifest.remoteSection) delete require.cache[require.resolve('../../' + src)];
  const calls = [];
  const subscribers = new Set();
  const clock = { now: T0 };
  const interval = new Map();
  let ids = 0;
  const timers = { setInterval: (fn) => { ids += 1; interval.set(ids, fn); return ids; }, clearInterval: (id) => { interval.delete(id); } };
  const given = { getState: { ok: true, state }, openPairing: (payload) => ({ ok: true, pairing: { url: payload.origin + '/#pair=TOKEN', code: CODE, origin: payload.origin,
    transport: 'loopback_https', expires_at: clock.now + 180_000 } }), closePairing: { ok: true, state }, ...answers };
  w.jennyShell = { remote: new Proxy({}, { get(_t, name) {
    if (name === 'onState') return (fn) => { subscribers.add(fn); return () => { subscribers.delete(fn); }; };
    return (payload) => {
      calls.push({ method: name, payload });
      const answer = Object.hasOwn(given, name) ? given[name] : { ok: true, state };
      return Promise.resolve(typeof answer === 'function' ? answer(payload) : answer);
    };
  } }), clipboard: { writeText: () => Promise.resolve() } };
  const requested = [];
  const drawn = [];
  w.rendererSettingsScriptManifest = manifest;
  w.scriptLoaderUtils = { ensureScript({ src, isReady }) {
    requested.push(src);
    if (src === QR_SRC && qr === 'ok') w.jennyTeamQr = { ensure: () => Promise.resolve(true), drawInvite: (url, options) => { drawn.push([url, options]); return { svg: '<svg data-qr="1"></svg>' }; } };
    const name = new Map(manifest.remoteSection).get(src);
    if (name && !w[name]) w[name] = require('../../' + src);
    return Promise.resolve(isReady());
  } };
  const section = require('../../renderer/shell/renderer-settings-remote-section');
  const mount = w.document.getElementById('remoteSettingsMount');
  const restore = () => {
    section.leaveRemoteSection();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; }
  };
  const $ = (selector) => mount.querySelector(selector);
  return { w, section, mount, calls, subscribers, requested, drawn, clock, interval, restore, $,
    sent: (method) => calls.filter((c) => c.method === method),
    push: (next) => { for (const fn of [...subscribers]) fn(next); },
    click: (selector) => { const el = $(selector); assert.ok(el, selector + ' is on the page'); el.click(); },
    tick: () => { for (const fn of [...interval.values()]) fn(); },
    say: () => mount.textContent.replace(/\s+/g, ' '),
    show: async () => { section.showRemoteSection(w.document.getElementById('remoteSettingsSection'), { windowRef: w, now: () => clock.now, timers }); await flush(); },
    add: async function add() { this.click('[data-remote-action="pair-toggle"]'); await flush(); } };
}

const tray = (p) => p.$('[data-remote-tray]');

test('Add a phone opens a tray under the row: the picture, the two steps, the code and the time left', async (t) => {
  const p = page();
  t.after(p.restore);
  await p.show();
  assert.equal(tray(p), null);
  await p.add();
  assert.deepEqual(p.sent('openPairing').map((c) => c.payload), [{ origin: TS }]);
  assert.ok(tray(p), 'the tray is in the page');
  assert.ok(p.$('[data-remote-tray] svg[data-qr]'), 'the picture');
  assert.deepEqual([...tray(p).querySelectorAll('ol > li')].map((li) => li.textContent), ['Point your phone’s camera at the picture.', 'Or open the address on your phone and type this code:']);
  assert.equal(p.$('.remote-set-pair__code').textContent, CODE);
  assert.equal(p.$('.remote-set-pair__code').localName, 'output');
  assert.equal(p.$('.remote-set-pair__address').textContent, TS);
  assert.equal(p.$('.remote-set-pair__left').textContent, 'Works once. 3:00 left.');
  assert.equal(p.$('[data-remote-action="pair-toggle"]').textContent.trim(), 'Cancel');
  assert.deepEqual(p.drawn, [[TS + '/#pair=TOKEN', { label: 'The pairing address as a QR code' }]], 'the picture is drawn from the pairing address');
  assert.deepEqual(p.requested.filter((src) => src === QR_SRC), [QR_SRC], 'the encoder is loaded lazily, once');
  // The tray sits directly under the Add a phone row.
  assert.equal(p.$('[data-settings-field="remotePairRow"]').nextElementSibling, tray(p));
});

test('the countdown is one span a timer rewrites; the tray is not redrawn each second', async (t) => {
  const p = page();
  t.after(p.restore);
  await p.show();
  await p.add();
  const node = tray(p);
  const html = p.mount.innerHTML.replace(/<span class="remote-set-pair__left"[^>]*>[^<]*<\/span>/, '');
  p.clock.now += 61_000;
  p.tick();
  assert.equal(p.$('.remote-set-pair__left').textContent, 'Works once. 1:59 left.');
  p.clock.now += 118_100;
  p.tick();
  assert.equal(p.$('.remote-set-pair__left').textContent, 'Works once. 0:01 left.');
  assert.equal(tray(p), node, 'the same tray node: nothing was rewritten');
  assert.equal(p.mount.innerHTML.replace(/<span class="remote-set-pair__left"[^>]*>[^<]*<\/span>/, ''), html);
  assert.equal(p.interval.size, 1, 'one timer');
});

test('expiry removes the tray, the picture and the code, closes the window, and gives focus back to Add a phone', async (t) => {
  const p = page();
  t.after(p.restore);
  await p.show();
  await p.add();
  p.clock.now += 180_000;
  p.tick();
  await flush();
  assert.equal(tray(p), null);
  assert.ok(!p.mount.innerHTML.includes(CODE) && !p.mount.innerHTML.includes('data-qr'), 'neither the code nor the picture is in the page');
  assert.equal(p.interval.size, 0, 'the timer is stopped');
  assert.equal(p.sent('closePairing').length, 1);
  assert.equal(p.w.document.activeElement, p.$('[data-remote-action="pair-toggle"]'));
  assert.equal(p.$('[data-remote-action="pair-toggle"]').textContent.trim(), 'Add a phone');
  assert.match(p.say(), /The window closed\. Press Add a phone for a new picture\./);
});

test('Cancel calls closePairing and removes the tray, the picture and the code; focus returns to Add a phone', async (t) => {
  const p = page();
  t.after(p.restore);
  await p.show();
  await p.add();
  p.click('[data-remote-action="pair-toggle"]');
  await flush();
  assert.equal(p.sent('closePairing').length, 1);
  assert.equal(tray(p), null);
  assert.ok(!p.mount.innerHTML.includes(CODE) && !p.mount.innerHTML.includes('data-qr'));
  assert.equal(p.interval.size, 0);
  assert.equal(p.w.document.activeElement, p.$('[data-remote-action="pair-toggle"]'));
});

test('Escape closes the tray and gives focus back to Add a phone', async (t) => {
  const p = page();
  t.after(p.restore);
  await p.show();
  await p.add();
  p.$('.remote-set-pair__code').dispatchEvent(new p.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await flush();
  assert.equal(p.sent('closePairing').length, 1);
  assert.equal(tray(p), null);
  assert.equal(p.w.document.activeElement, p.$('[data-remote-action="pair-toggle"]'));
});

test('use: a pushed state with a new phone and no open window removes the tray, says a phone was added and returns focus', async (t) => {
  const p = page();
  t.after(p.restore);
  await p.show();
  await p.add();
  p.push(snap({ pairing: open(TS) }));
  assert.ok(tray(p), 'a state that still holds the window leaves the tray alone');
  p.push(snap({ pairing: { open: false }, devices: [phone()] }));
  assert.equal(tray(p), null);
  assert.ok(!p.mount.innerHTML.includes(CODE) && !p.mount.innerHTML.includes('data-qr'));
  assert.equal(p.interval.size, 0);
  assert.match(p.say(), /A phone was added\./);
  assert.equal(p.w.document.activeElement, p.$('[data-remote-action="pair-toggle"]'));
  assert.equal(p.sent('closePairing').length, 0, 'the service already burned the window');
});

test('use for a phone that already exists (a second address) also ends the tray', async (t) => {
  const p = page({ state: snap({ origins: [TS_ORIGIN, LAN_ORIGIN], devices: [phone()] }) });
  t.after(p.restore);
  await p.show();
  await p.add();
  p.push(snap({ origins: [TS_ORIGIN, LAN_ORIGIN], pairing: { open: false }, devices: [phone({ sessions: [{ origin: TS, transport: 'loopback_https', last_seen_at: 5 }, { origin: LAN, transport: 'lan_http', last_seen_at: 6 }] })] }));
  assert.equal(tray(p), null);
  assert.match(p.say(), /A phone was added\./);
});

test('a window that closed without a phone (Force local, a stop) ends the tray without a message', async (t) => {
  const p = page();
  t.after(p.restore);
  await p.show();
  await p.add();
  p.push(snap({ phase: 'held', force_local: true, origins: [], pairing: { open: false } }));
  assert.equal(tray(p), null);
  assert.ok(!/A phone was added/.test(p.say()));
});

test('pushes while the code is still being fetched do not end the tray', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const p = page({ answers: { openPairing: () => gate } });
  t.after(p.restore);
  await p.show();
  p.click('[data-remote-action="pair-toggle"]');
  assert.match(p.say(), /Getting a code…/);
  p.push(snap({ pairing: { open: false } }));
  assert.ok(tray(p), 'the replaced window\'s closing push is not the end of this one');
  release({ ok: true, pairing: { url: TS + '/#pair=T', code: CODE, origin: TS, transport: 'loopback_https', expires_at: T0 + 180_000 } });
  await flush();
  assert.equal(p.$('.remote-set-pair__code').textContent, CODE);
});

test('Cancel while the code is still being fetched closes the window the late answer opened', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const p = page({ answers: { openPairing: () => gate } });
  t.after(p.restore);
  await p.show();
  p.click('[data-remote-action="pair-toggle"]');
  p.click('[data-remote-action="pair-toggle"]');
  release({ ok: true, pairing: { url: TS + '/#pair=T', code: CODE, origin: TS, transport: 'loopback_https', expires_at: T0 + 180_000 } });
  await flush();
  assert.equal(tray(p), null);
  assert.ok(!p.mount.innerHTML.includes(CODE));
  assert.equal(p.sent('closePairing').length, 2, 'Cancel, and again for the window that opened late');
});

test('two addresses: a two-way switch, Tailscale first; the other choice opens a new window for it', async (t) => {
  const p = page({ state: snap({ origins: [LAN_ORIGIN, TS_ORIGIN] }) });
  t.after(p.restore);
  await p.show();
  await p.add();
  assert.deepEqual(p.sent('openPairing').map((c) => c.payload), [{ origin: TS }], 'Tailscale first, whatever order the service listed them');
  const options = [...tray(p).querySelectorAll('[data-inv-segmented="remotePairOrigin"] [data-value]')];
  assert.deepEqual(options.map((o) => [o.getAttribute('data-value'), o.textContent.trim(), o.getAttribute('aria-checked')]), [[TS, 'Tailscale', 'true'], [LAN, 'Home Wi-Fi', 'false']]);
  options[1].click();
  await flush();
  assert.deepEqual(p.sent('openPairing').map((c) => c.payload), [{ origin: TS }, { origin: LAN }]);
  assert.equal(p.$('.remote-set-pair__address').textContent, LAN);
  assert.equal(p.$('[data-inv-segmented="remotePairOrigin"] [aria-checked="true"]').getAttribute('data-value'), LAN);
});

test('one address: no switch', async (t) => {
  const p = page();
  t.after(p.restore);
  await p.show();
  await p.add();
  assert.equal(tray(p).querySelector('[data-inv-segmented]'), null);
});

test('Add another way to connect opens the tray for that phone on the address it lacks', async (t) => {
  const p = page({ state: snap({ origins: [TS_ORIGIN, LAN_ORIGIN], devices: [phone()] }) });
  t.after(p.restore);
  await p.show();
  p.click('[data-remote-action="pair-another"][data-device-id="' + DEV + '"]');
  await flush();
  assert.deepEqual(p.sent('openPairing').map((c) => c.payload), [{ origin: LAN, for_device_id: DEV }]);
  assert.equal(p.$('.remote-set-pair__code').textContent, CODE);
  assert.equal(p.$('[data-remote-action="pair-toggle"]').textContent.trim(), 'Cancel');
});

test('a picture that cannot be made leaves the address and the code, never an error', async (t) => {
  const tooLong = 'https://desk.tail1a2b.ts.net/#pair=' + 'x'.repeat(520);
  const long = { openPairing: (payload) => ({ ok: true, pairing: { url: tooLong, code: CODE, origin: payload.origin, transport: 'loopback_https', expires_at: T0 + 180_000 } }) };
  for (const [label, options] of [['loader failed', { qr: 'missing' }], ['address over 512 characters', { answers: long }]]) {
    const p = page(options);
    await p.show();
    await p.add();
    assert.equal(p.$('[data-remote-tray] svg'), null, label + ': no picture');
    assert.equal(p.$('.remote-set-pair__code').textContent, CODE, label);
    assert.equal(p.$('.remote-set-pair__address').textContent, TS, label);
    assert.match(p.$('.remote-set-pair__steps').textContent, /^Open the address on your phone and type this code:$/, label + ': one step, not a picture to scan');
    assert.ok(!/could not|error|failed/i.test(tray(p).textContent), label + ': no error words');
    p.restore();
  }
});

test('a refused window (five phones, closed) shows one sentence and no tray', async (t) => {
  const p = page({ answers: { openPairing: { ok: false, error_code: 'CMP-REMOTE-0113', reason: 'device_limit' } } });
  t.after(p.restore);
  await p.show();
  await p.add();
  assert.equal(tray(p), null);
  assert.match(p.say(), /Five phones are paired, which is the most Jenny allows\./);
  assert.ok(!/CMP-REMOTE|device_limit/.test(p.say()));
});

test('leaving the page drops the tray, the code and the timer, and closes a window still open', async (t) => {
  const p = page();
  t.after(p.restore);
  await p.show();
  await p.add();
  assert.equal(p.interval.size, 1);
  p.section.leaveRemoteSection();
  await flush();
  assert.equal(p.interval.size, 0, 'the timer is stopped');
  assert.equal(p.mount.innerHTML, '');
  assert.equal(p.sent('closePairing').length, 1);
  assert.equal(p.subscribers.size, 0);
});

const WIFI_ON = () => snap({ settings: settings({ allow_lan: true }), origins: [TS_ORIGIN, LAN_ORIGIN], lan: { allowed: true, address: '192.168.1.24', reason: '' } });
const NETWORKS = { ok: true, interfaces: [{ name: 'Wi-Fi', address: '192.168.1.24', virtual: false, is_default: true }, { name: 'Ethernet', address: '192.168.1.30', virtual: false, is_default: false }] };

// The network picker: a gate holds the save so the page can be read while the change is out.
async function pickNetwork(answer) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const p = page({ state: WIFI_ON(), answers: { listLanInterfaces: NETWORKS, updateSettings: () => gate } });
  await p.show();
  const select = p.$('#remoteLanInterface');
  select.value = '192.168.1.30';
  select.dispatchEvent(new p.w.Event('change', { bubbles: true }));
  await flush();
  return { p, release: async () => { release(answer); await flush(); } };
}

test('the network picker keeps the picked network while the change is saving, and the saved one after', async (t) => {
  const saved = WIFI_ON();
  saved.settings.lan_interface = '192.168.1.30';
  const { p, release } = await pickNetwork({ ok: true, state: saved });
  t.after(p.restore);
  assert.equal(p.$('#remoteLanInterface').value, '192.168.1.30', 'while saving');
  assert.equal(p.$('#remoteLanInterface').disabled, true);
  await release();
  assert.equal(p.$('#remoteLanInterface').value, '192.168.1.30', 'saved');
  assert.equal(p.$('#remoteLanInterface').disabled, false);
});

test('the network picker goes back to the saved network when the save fails, and the sentence shows', async (t) => {
  const { p, release } = await pickNetwork({ ok: false, error_code: 'CMP-REMOTE-0101', reason: 'invalid_request', detail: 'bad_lan_interface' });
  t.after(p.restore);
  assert.equal(p.$('#remoteLanInterface').value, '192.168.1.30', 'while saving');
  await release();
  assert.equal(p.$('#remoteLanInterface').value, '', 'back to the saved value');
  const sentence = require('../../renderer/shell/renderer-settings-remote-strings').failure({ ok: false, reason: 'invalid_request', detail: 'bad_lan_interface' });
  assert.ok(sentence.length > 0 && p.say().includes(sentence), 'the existing failure sentence shows');
});

// Add another way to connect, then the switch to an address this phone already has: the service takes it (it replaces that
// session), so the phone connecting by it is a phone added, in the same words as a new address.
async function reconnectSame(after) {
  const both = { origins: [TS_ORIGIN, LAN_ORIGIN] };
  const p = page({ state: snap({ ...both, devices: [phone()] }) });
  await p.show();
  p.click('[data-remote-action="pair-another"][data-device-id="' + DEV + '"]');
  await flush();
  tray(p).querySelector('[data-inv-segmented="remotePairOrigin"] [data-value="' + TS + '"]').click();
  await flush();
  assert.deepEqual(p.sent('openPairing').map((c) => c.payload), [{ origin: LAN, for_device_id: DEV }, { origin: TS, for_device_id: DEV }]);
  p.push(snap({ ...both, pairing: { open: false }, devices: [phone({ sessions: [{ origin: TS, transport: 'loopback_https', last_seen_at: after }] })] }));
  return p;
}

test('a phone that connects again by an address it already had ends the tray with the same added line', async (t) => {
  const p = await reconnectSame(9);
  t.after(p.restore);
  assert.equal(tray(p), null);
  assert.match(p.say(), /A phone was added\./);
  assert.equal(p.w.document.activeElement, p.$('[data-remote-action="pair-toggle"]'));
});

test('the same window closing with nothing new on that phone ends the tray without the added line', async (t) => {
  const p = await reconnectSame(5);
  t.after(p.restore);
  assert.equal(tray(p), null);
  assert.ok(!/A phone was added/.test(p.say()));
});
