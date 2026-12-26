'use strict';

// new-test-file: renderer-command-sandbox-offer.js is a new module (row 214 Q3 one-time offer).
// The one-time toast that offers an existing profile the command sandbox: the bridge, storage and toast are fakes.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createCommandSandboxOffer } = require('../renderer/shell/renderer-command-sandbox-offer.js');

const KEY = 'jenny.commandSandbox.offerShown.v1';
const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeStorage({ initial = null, getThrows = false, setThrows = false } = {}) {
  const data = new Map();
  if (initial !== null) data.set(KEY, initial);
  const log = [];
  return {
    data,
    log,
    getItem(key) {
      if (getThrows) throw new Error('blocked');
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      log.push('set');
      if (setThrows) throw new Error('quota');
      data.set(key, value);
    },
  };
}

function setup({ state = { offer: true }, getState, storage = makeStorage(), setEnabled, noToast = false, noBridge = false, deferWhile, recheckMs, maxRechecks } = {}) {
  const calls = { toasts: [], sections: [], enabled: [], unsubscribed: 0 };
  let push = null;
  const bridge = noBridge ? null : {
    getState: getState || (async () => ({ ok: true, ...state })),
    setEnabled: setEnabled || (async (payload) => { calls.enabled.push(payload); return { ok: true, offer: false }; }),
    onChanged: (cb) => { push = cb; return () => { calls.unsubscribed += 1; push = null; }; },
  };
  const offer = createCommandSandboxOffer({
    bridge,
    showToastMessage: noToast ? undefined : (message, options) => { storage.log.push('toast'); calls.toasts.push({ message, options }); return 'toast'; },
    openSettingsSection: (id) => { calls.sections.push(id); },
    storage,
    deferWhile,
    recheckMs,
    maxRechecks,
  });
  return { offer, calls, storage, push: (value) => push && push(value), hasPush: () => push !== null };
}

test('offer true from getState shows one notice that stays with Turn on and Settings actions, storage written first', async () => {
  const { offer, calls, storage } = setup();
  await offer.start();
  await flush();
  assert.equal(calls.toasts.length, 1);
  const { message, options } = calls.toasts[0];
  assert.equal(message, 'Commands can run offline inside Docker instead of directly on this PC.');
  assert.equal(options.title, 'Docker sandbox available');
  assert.equal(options.tone, 'info');
  assert.equal(options.sticky, true, 'it waits for an answer');
  assert.notEqual(options.dismissible, false, 'and can be closed, which runs onExpire');
  assert.equal(options.dedupeKey, 'command-sandbox-offer');
  assert.equal(typeof options.onExpire, 'function');
  assert.deepEqual(options.actions.map((a) => a.id), ['command_sandbox_offer_turn_on', 'command_sandbox_offer_settings']);
  assert.equal(options.actions[0].kind, 'secondary');
  assert.equal(storage.data.get(KEY), '1');
  assert.deepEqual(storage.log, ['set', 'toast']);
});

test('offer false shows nothing; a later push with offer true shows once, a second push does not', async () => {
  const { offer, calls, push } = setup({ state: { offer: false } });
  await offer.start();
  await flush();
  assert.equal(calls.toasts.length, 0);
  push({ offer: false });
  assert.equal(calls.toasts.length, 0);
  push({ offer: true });
  assert.equal(calls.toasts.length, 1);
  push({ offer: true });
  assert.equal(calls.toasts.length, 1);
});

test('a stored answer shows nothing; a throwing read still shows; a throwing write does not break the toast', async () => {
  const seen = setup({ storage: makeStorage({ initial: '1' }) });
  await seen.offer.start();
  await flush();
  assert.equal(seen.calls.toasts.length, 0);

  const unreadable = setup({ storage: makeStorage({ getThrows: true }) });
  await unreadable.offer.start();
  await flush();
  assert.equal(unreadable.calls.toasts.length, 1);

  const unwritable = setup({ storage: makeStorage({ setThrows: true }) });
  await unwritable.offer.start();
  await flush();
  assert.equal(unwritable.calls.toasts.length, 1);
});

test('Turn it on enables the sandbox and opens Settings only when that fails', async () => {
  const run = async (setEnabled) => {
    const t = setup({ setEnabled });
    await t.offer.start();
    await flush();
    const action = t.calls.toasts[0].options.actions[0];
    await action.onClick();
    return t;
  };

  const enabled = [];
  const ok = await run(async (payload) => { enabled.push(payload); return { ok: true }; });
  assert.deepEqual(enabled, [{ enabled: true }]);
  assert.deepEqual(ok.calls.sections, []);

  const refused = await run(async () => ({ ok: false, reason: 'docker_missing' }));
  assert.deepEqual(refused.calls.sections, ['tools']);

  const rejected = await run(async () => { throw new Error('ipc down'); });
  assert.deepEqual(rejected.calls.sections, ['tools']);

  const thrown = await run(() => { throw new Error('sync'); });
  assert.deepEqual(thrown.calls.sections, ['tools']);
});

test('Open Settings > Tools marks intro done and opens Tools; onExpire marks intro done unless Turn on was clicked', async () => {
  const enabled = [];
  const t = setup({ setEnabled: async (payload) => { enabled.push(payload); return { ok: true }; } });
  await t.offer.start();
  await flush();
  const settingsAction = t.calls.toasts[0].options.actions[1];
  assert.equal(settingsAction.label, 'Open Settings \u203A Tools');
  await settingsAction.onClick();
  assert.deepEqual(enabled, [{ enabled: false }]);
  assert.deepEqual(t.calls.sections, ['tools']);
  await t.calls.toasts[0].options.onExpire();
  assert.deepEqual(enabled, [{ enabled: false }], 'idempotent after answering');

  const dismissedCalls = [];
  const dismissed = setup({ setEnabled: async (payload) => { dismissedCalls.push(payload); return { ok: true }; } });
  await dismissed.offer.start();
  await flush();
  await dismissed.calls.toasts[0].options.onExpire();
  assert.deepEqual(dismissedCalls, [{ enabled: false }], 'closing or fading marks intro done');

  const turnedOnCalls = [];
  const turnedOn = setup({ setEnabled: async (payload) => { turnedOnCalls.push(payload); return { ok: true }; } });
  await turnedOn.offer.start();
  await flush();
  await turnedOn.calls.toasts[0].options.actions[0].onClick();
  await turnedOn.calls.toasts[0].options.onExpire();
  assert.deepEqual(turnedOnCalls, [{ enabled: true }], 'onExpire does not disable after Turn on');

  const failing = setup({ setEnabled: async () => { throw new Error('nope'); } });
  await failing.offer.start();
  await flush();
  await assert.doesNotReject(async () => failing.calls.toasts[0].options.onExpire());
  assert.deepEqual(failing.calls.sections, []);
});

test('getState throwing or rejecting shows nothing; stop unsubscribes and is safe twice or before start', async () => {
  const thrown = setup({ getState: () => { throw new Error('sync'); } });
  await assert.doesNotReject(async () => thrown.offer.start());
  await flush();
  assert.equal(thrown.calls.toasts.length, 0);

  const rejected = setup({ getState: async () => { throw new Error('async'); } });
  await assert.doesNotReject(async () => rejected.offer.start());
  await flush();
  assert.equal(rejected.calls.toasts.length, 0);

  const t = setup({ state: { offer: false } });
  t.offer.stop();
  await t.offer.start();
  await flush();
  assert.equal(t.hasPush(), true);
  t.offer.stop();
  t.offer.stop();
  assert.equal(t.calls.unsubscribed, 1);
  t.push({ offer: true });
  assert.equal(t.calls.toasts.length, 0);
});

test('no bridge or no showToastMessage: start does nothing and does not throw', async () => {
  const noBridge = setup({ noBridge: true });
  await assert.doesNotReject(async () => noBridge.offer.start());
  const noToast = setup({ noToast: true });
  await assert.doesNotReject(async () => noToast.offer.start());
  await flush();
  noToast.push({ offer: true });
  assert.equal(noToast.storage.data.has(KEY), false);
});

// ------------------------------------------------ audit J5: not over the Team setup

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('J5: while deferWhile says a setup page is on screen the offer waits, writes no mark, then shows once when the page is gone', async () => {
  let busy = true;
  const { offer, calls, storage } = setup({ deferWhile: () => busy, recheckMs: 5 });
  await offer.start();
  await sleep(30);
  assert.equal(calls.toasts.length, 0, 'not over the setup page');
  assert.equal(storage.data.has(KEY), false, 'the offer is not spent while it waits');
  busy = false;
  await sleep(30);
  assert.equal(calls.toasts.length, 1, 'shown on a timer re-check once the page is left');
  assert.equal(storage.data.get(KEY), '1');
  await sleep(30);
  assert.equal(calls.toasts.length, 1, 'once');
  offer.stop();
});

test('J5: a pushed state change re-checks at once; stop cancels the wait; a throwing predicate does not hold the offer back', async () => {
  let busy = true;
  const pushed = setup({ deferWhile: () => busy, recheckMs: 60_000 });
  await pushed.offer.start();
  await flush();
  assert.equal(pushed.calls.toasts.length, 0);
  busy = false;
  pushed.push({ offer: true });
  assert.equal(pushed.calls.toasts.length, 1, 'the next state change shows it without waiting for the timer');
  pushed.offer.stop();

  const stopped = setup({ deferWhile: () => true, recheckMs: 5 });
  await stopped.offer.start();
  stopped.offer.stop();
  await sleep(25);
  assert.equal(stopped.calls.toasts.length, 0);

  const throwing = setup({ deferWhile: () => { throw new Error('dom gone'); } });
  await throwing.offer.start();
  await flush();
  assert.equal(throwing.calls.toasts.length, 1);
});

test('J5: the wait is bounded: after maxRechecks the timer stops, a later push still re-checks', async () => {
  let checks = 0;
  const t = setup({ deferWhile: () => { checks += 1; return true; }, recheckMs: 2, maxRechecks: 3 });
  await t.offer.start();
  for (let i = 0; i < 200 && checks < 4; i += 1) await sleep(5); // a busy PC fires the timers late
  await sleep(30);
  assert.equal(checks, 4, 'the first check and three timer checks, then no more');
  assert.equal(t.calls.toasts.length, 0);
  t.offer.stop();
});

test('J5: teamSetupOnScreen sees the Team first-visit page and Team settings only while their view is the active one', () => {
  const { JSDOM } = require('jsdom');
  const { teamSetupOnScreen } = require('../renderer/shell/renderer-command-sandbox-offer.js');
  const dom = new JSDOM('<!doctype html><body><section id="teamView" class="main-view team-view"><div class="team-start"></div></section>'
    + '<section id="settingsView" class="main-view"><section id="teamSettingsSection" class="settings-card"></section></section></body>');
  const doc = dom.window.document;
  assert.equal(teamSetupOnScreen(doc), false, 'the Team view is not the active view');
  doc.getElementById('teamView').classList.add('active-view');
  assert.equal(teamSetupOnScreen(doc), true, 'the first-visit page');
  doc.getElementById('teamView').classList.remove('active-view');
  doc.getElementById('settingsView').classList.add('active-view');
  assert.equal(teamSetupOnScreen(doc), false, 'Settings on another section');
  doc.getElementById('teamSettingsSection').classList.add('settings-section-active');
  assert.equal(teamSetupOnScreen(doc), true, 'Team settings');
  assert.equal(teamSetupOnScreen(null), false);
});
