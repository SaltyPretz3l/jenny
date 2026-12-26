'use strict';

// Settings > Remote Control, Full control (row 277): the switch under each phone, the waiting and code trays, and the log
// of what phones did with it.
// new-test-file: the view and first-open files are near the line cap, and this surface has its own trays and timer.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const manifest = require('../../renderer/shell/renderer-settings-script-manifest');
const T0 = 1_800_000_000_000;
const TS = 'https://desk.tail1a2b.ts.net';
const LAN = 'http://192.168.1.24:47820';
const DEV = 'rdev_AAAAAAAAAAAAAAAAAAAA';
const DEV_B = 'rdev_BBBBBBBBBBBBBBBBBBBB';

const settings = (over = {}) => ({ enabled: true, port: 47820, allow_lan: false, lan_interface: null, custom_https_origin: '', keep_in_tray: false,
  push_enabled: false, webhook_enabled: false, files_enabled: true, keep_awake: 'off', ...over });
const phone = (over = {}) => ({ device_id: DEV, label: 'iPhone', created_at: 1, last_seen_at: 5, connected: false, full_control: null,
  sessions: [{ origin: TS, transport: 'loopback_https', last_seen_at: 5 }], ...over });
const ON = { full_control: { origin: TS, confirmed_at: 5 } };
const LAN_ONLY = { device_id: DEV_B, label: 'Old tablet', sessions: [{ origin: LAN, transport: 'lan_http', last_seen_at: 5 }] };
const setup = (step = 'waiting', over = {}) => ({ device_id: DEV, step, code: step === 'confirm' ? 'K7RM2X' : '', expires_at: T0 + 180_000, ...over });
const full = (over = {}) => ({ setup: null, log: [], ...over });
const snap = (over = {}) => ({ loaded: true, phase: 'running', enabled: true, force_local: false, error_reason: '', settings: settings(), port: 47820,
  origins: [{ origin: TS, transport: 'loopback_https', kind: 'tailscale' }], lan: {}, tailscale: null, devices: [phone()], device_limit: 5,
  pairing: { open: false }, tray: { active: true, reason: '' }, full_control: full(), ...over });
const HELD = { phase: 'held', force_local: true, origins: [] };

const flush = async () => { for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };

// The live page: a recording bridge, a clock the test moves and an interval it ticks by hand.
async function page(t, { state = snap(), answers = {} } = {}) {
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
  const given = { getState: { ok: true, state }, ...answers };
  w.jennyShell = { remote: new Proxy({}, { get(_t, name) {
    if (name === 'onState') return (fn) => { subscribers.add(fn); return () => { subscribers.delete(fn); }; };
    return (payload) => {
      calls.push({ method: name, payload });
      const answer = Object.hasOwn(given, name) ? given[name] : { ok: true, state };
      return Promise.resolve(typeof answer === 'function' ? answer(payload) : answer);
    };
  } }) };
  const section = require('../../renderer/shell/renderer-settings-remote-section');
  const mount = w.document.getElementById('remoteSettingsMount');
  t.after(() => {
    section.leaveRemoteSection();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; }
  });
  section.showRemoteSection(w.document.getElementById('remoteSettingsSection'), { windowRef: w, now: () => clock.now, timers });
  await flush();
  const $ = (selector) => mount.querySelector(selector);
  return { w, section, mount, clock, interval, $,
    sent: () => calls.filter((c) => c.method === 'setFullControl').map((c) => c.payload),
    push: (next) => { for (const fn of [...subscribers]) fn(next); },
    click: async (selector) => { const el = $(selector); assert.ok(el, selector + ' is on the page'); el.click(); await flush(); },
    tick: () => { for (const fn of [...interval.values()]) fn(); },
    say: () => mount.textContent.replace(/\s+/g, ' '),
    toggle: (id = DEV) => $('[data-inv-toggle="remoteFull-' + id + '"]'),
    row: (id = DEV) => $('[data-settings-field="remoteFull-' + id + 'Row"]'),
    tray: () => $('[data-remote-full-tray]') };
}

const HELP_OFF = 'Lets this phone do what you can do here: rules, Full Auto, Computer Use, files and the terminal.';
const HELP_ON = 'Risky actions ask the phone for Face ID, a fingerprint or its PIN, then stay open for 1 hour.';
const NEEDS_HTTPS = 'Needs Tailscale or your own HTTPS address. Home Wi-Fi is not encrypted.';
const CLOSED = 'The set-up closed. Turn the switch on again to start over.';
const helpOf = (p, id) => p.row(id).querySelector('.settings-field-help').firstChild.textContent;

test('each phone has its own Full control row inside its list item: off, on, and greyed on home Wi-Fi only', async (t) => {
  const p = await page(t, { state: snap({ devices: [phone(), phone(LAN_ONLY)] }) });
  assert.equal(p.row().closest('li').getAttribute('data-device-id'), DEV);
  assert.match(p.row().textContent, /Full control/);
  assert.equal(p.toggle().getAttribute('aria-checked'), 'false');
  assert.equal(p.toggle().disabled, false);
  assert.equal(helpOf(p), HELP_OFF);
  assert.equal(p.toggle(DEV_B).disabled, true);
  assert.equal(helpOf(p, DEV_B), NEEDS_HTTPS);
  p.push(snap({ devices: [phone(ON)] }));
  assert.equal(p.toggle().getAttribute('aria-checked'), 'true');
  assert.equal(helpOf(p), HELP_ON);
});

test('the lock reason comes first; a phone that has Full control can still turn it off', async (t) => {
  const p = await page(t, { state: snap({ ...HELD, devices: [phone(ON), phone(LAN_ONLY)] }) });
  assert.equal(helpOf(p, DEV_B), 'Off while Force local is on.');
  assert.equal(p.toggle(DEV_B).disabled, true);
  assert.equal(p.toggle().disabled, false);
  await p.click('[data-inv-toggle="remoteFull-' + DEV + '"]');
  assert.deepEqual(p.sent(), [{ device_id: DEV, step: 'remove' }]);
  p.push(snap({ enabled: false, phase: 'off', origins: [] }));
  assert.equal(helpOf(p), 'Turn on Remote Control first.');
});

test('turning on opens the set-up; while it is open the switch is checked, another phone waits, and a tap cancels', async (t) => {
  const two = [phone(), phone({ device_id: DEV_B, label: 'iPad' })];
  const open = snap({ devices: two, full_control: full({ setup: setup() }) });
  const p = await page(t, { state: snap({ devices: two }), answers: { setFullControl: ({ step }) => ({ ok: true, state: step === 'open' ? open : snap({ devices: two }) }) } });
  await p.click('[data-inv-toggle="remoteFull-' + DEV + '"]');
  assert.deepEqual(p.sent(), [{ device_id: DEV, step: 'open' }]);
  assert.equal(p.toggle().getAttribute('aria-checked'), 'true');
  assert.equal(p.toggle().disabled, false);
  assert.equal(p.toggle(DEV_B).disabled, true);
  assert.equal(helpOf(p, DEV_B), 'Finish the other phone first.');
  await p.click('[data-inv-toggle="remoteFull-' + DEV + '"]');
  assert.deepEqual(p.sent().at(-1), { device_id: DEV, step: 'cancel' });
  p.push(open);
  await p.click('[data-remote-action="full-cancel"]');
  assert.deepEqual(p.sent().at(-1), { device_id: DEV, step: 'cancel' });
  assert.equal(p.tray(), null);
  assert.equal(p.w.document.activeElement, p.toggle(), 'the keyboard lands back on the switch');
});

test('the waiting tray counts down without a redraw and closes at zero with its sentence', async (t) => {
  const p = await page(t, { state: snap({ full_control: full({ setup: setup() }) }) });
  const tray = p.tray();
  assert.equal(tray.closest('li').getAttribute('data-device-id'), DEV);
  assert.equal(tray.querySelector('strong').textContent, 'Open Jenny on iPhone.');
  const left = () => p.$('[data-remote-full-left]').textContent;
  assert.equal(left(), 'It asks you to turn on Full control there. 3:00 left.');
  p.clock.now += 61_000;
  p.tick();
  assert.equal(left(), 'It asks you to turn on Full control there. 1:59 left.');
  assert.equal(p.tray(), tray, 'the same node');
  assert.equal(p.interval.size, 1);
  p.clock.now += 119_000;
  p.tick();
  assert.equal(p.tray(), null);
  assert.equal(p.toggle().getAttribute('aria-checked'), 'false');
  assert.ok(p.say().includes(CLOSED));
  assert.equal(p.interval.size, 0);
  assert.deepEqual(p.sent(), []);
});

test('the code tray: two groups, spelled for a screen reader, announced, with no focus on the confirm button', async (t) => {
  const p = await page(t, { state: snap({ full_control: full({ setup: setup() }) }) });
  p.$('[data-remote-action="full-cancel"]').focus();
  p.push(snap({ full_control: full({ setup: setup('confirm') }) }));
  const tray = p.tray();
  assert.equal(tray.querySelector('[role="status"]').textContent, 'Does iPhone show this code?');
  const code = tray.querySelector('output');
  assert.equal(code.textContent, 'K7R M2X');
  assert.equal(code.getAttribute('aria-label'), 'K 7 R M 2 X');
  assert.match(tray.textContent, /If it shows another code, or none, press Cancel and remove the phone: someone else answered\./);
  assert.equal(p.$('[data-remote-action="full-confirm"]').textContent.trim(), 'Yes, turn it on');
  assert.notEqual(p.w.document.activeElement, p.$('[data-remote-action="full-confirm"]'));
  p.$('[data-remote-action="full-confirm"]').focus();
  p.push(snap({ full_control: full({ setup: setup('confirm', { code: 'ZZZZZZ' }) }) }));
  assert.notEqual(p.w.document.activeElement, p.$('[data-remote-action="full-confirm"]'), 'a new code is not one Enter away');
});

test('confirm sends the code on the button that was pressed, then says Full control is on', async (t) => {
  const done = snap({ devices: [phone(ON)] });
  const p = await page(t, { state: snap({ full_control: full({ setup: setup('confirm') }) }), answers: { setFullControl: { ok: true, state: done } } });
  const seen = p.$('[data-remote-action="full-confirm"]');
  p.push(snap({ full_control: full({ setup: setup('confirm', { code: 'ZZZZZZ' }) }) }));
  p.mount.appendChild(seen); // the press that was aimed at the first code
  seen.click();
  await flush();
  assert.deepEqual(p.sent(), [{ device_id: DEV, step: 'confirm', code: 'K7RM2X' }]);
  assert.ok(p.say().includes('Full control is on for iPhone.'));
  assert.equal(p.tray(), null);
  assert.equal(p.interval.size, 0);
});

test('a refused confirm reads as a sentence: the code changed, or the set-up closed', async (t) => {
  for (const [detail, reason, sentence] of [['full_code_changed', 'invalid_request', 'The code changed. Compare it again.'], ['full_not_open', 'pairing_closed', CLOSED]]) {
    await t.test(detail, async (st) => {
      const p = await page(st, { state: snap({ full_control: full({ setup: setup('confirm') }) }), answers: { setFullControl: { ok: false, reason, detail } } });
      await p.click('[data-remote-action="full-confirm"]');
      assert.ok(p.say().includes(sentence));
      assert.ok(!p.say().includes('Full control is on for'));
    });
  }
});

test('the log: a closed fold, newest first, in words, with a hostile phone name escaped', async (t) => {
  const bad = '<img src=x onerror=alert(1)>';
  const line = (action, at, label = 'iPhone') => ({ at, action, device_id: DEV, label });
  const log = [line('chat_set_run_mode', T0, bad), line('check_failed', T0 - 1000), line('check_passed', T0 - 2000),
    line('full_control_off', T0 - 3000), line('full_control_on', T0 - 4000)];
  const p = await page(t, { state: snap({ full_control: full({ log }) }) });
  const fold = () => p.$('details[data-remote-fold="log"]');
  assert.equal(fold().open, false);
  assert.equal(fold().querySelector('summary').textContent, 'What phones did with Full control');
  assert.ok(p.$('[data-remote-devices]').compareDocumentPosition(fold()) & p.w.Node.DOCUMENT_POSITION_FOLLOWING);
  assert.deepEqual([...fold().querySelectorAll('li > span:last-child')].map((el) => el.textContent), [
    bad + ' used chat set run mode', 'iPhone failed the check', 'iPhone passed the check', 'iPhone lost Full control', 'iPhone got Full control']);
  assert.match(fold().querySelector('li > span').textContent, /^today, /);
  assert.equal(p.mount.querySelector('img'), null);
  fold().open = true;
  fold().dispatchEvent(new p.w.Event('toggle'));
  p.push(snap({ devices: [] }));
  assert.equal(fold().open, true, 'left as it was, and there with no phone');
  assert.match(fold().textContent, /Nothing yet\./);
});

test('while Remote Control is starting or did not start, the switch is greyed with that reason and off still works', async (t) => {
  const p = await page(t, { state: snap({ phase: 'starting' }) });
  assert.equal(p.toggle().disabled, true);
  const starting = p.say();
  p.push(snap({ phase: 'error', error_reason: 'port_in_use' }));
  await flush();
  assert.equal(p.toggle().disabled, true);
  assert.notEqual(p.say(), starting);
  p.push(snap({ phase: 'error', error_reason: 'port_in_use', devices: [phone(ON)] }));
  await flush();
  assert.equal(p.toggle().disabled, false);
});

test('Escape inside a set-up tray cancels that set-up, and each switch is named with its phone', async (t) => {
  const p = await page(t, { state: snap({ full_control: full({ setup: setup('confirm') }) }) });
  const names = p.toggle().getAttribute('aria-labelledby').split(' ').map((id) => p.w.document.getElementById(id).textContent);
  assert.deepEqual(names, ['Full control', 'iPhone']);
  p.$('[data-remote-action="full-confirm"]').dispatchEvent(new p.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await flush();
  assert.deepEqual(p.sent(), [{ device_id: DEV, step: 'cancel' }]);
});

test('leaving the page with a tray open leaves no timer', async (t) => {
  const p = await page(t, { state: snap({ full_control: full({ setup: setup('confirm') }) }) });
  assert.equal(p.interval.size, 1);
  p.section.leaveRemoteSection();
  assert.equal(p.interval.size, 0);
  assert.equal(p.mount.innerHTML, '');
});
