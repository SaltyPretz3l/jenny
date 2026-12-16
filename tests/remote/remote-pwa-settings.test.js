'use strict';

// The phone's Settings stop (row 229): the Alerts switch shows what the browser AND Desktop agree on, can be turned on again
// after Desktop forgot this phone (Remove all), and the Wi-Fi and push notes say the plain truth.
// new-test-file: the phone's Settings view had no test of its own; the view is built directly, with fake browser parts.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createSettingsView } = require('../../renderer/remote/views/settings-view');
const { jt } = require('../../renderer/remote/remote-i18n');

const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });

// `held`: the subscription the browser still holds (or null). A browser refuses a new subscription while one exists.
function world({ held = null, desktop = false, transportName = 'loopback_https', sessionFails = false } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>');
  const log = [];
  const state = { sub: held };
  const makeSub = (label) => ({
    label,
    toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/new', keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: async () => { log.push('unsubscribe'); state.sub = null; return true; },
  });
  if (state.sub) state.sub = makeSub('old');
  const registration = {
    pushManager: {
      getSubscription: async () => { log.push('getSubscription'); return state.sub; },
      subscribe: async () => {
        log.push('subscribe');
        if (state.sub) throw Object.assign(new Error('A subscription with a different applicationServerKey already exists'), { name: 'InvalidStateError' });
        state.sub = makeSub('new');
        return state.sub;
      },
    },
  };
  const session = { transport: transportName, capabilities: { transport: transportName, web_push: transportName !== 'lan_http', push_subscribed: false } };
  const shown = { session, connection: 'connected', bootstrap: null, sessions: [] };
  const transport = {
    session: async () => {
      log.push('session');
      if (sessionFails) throw new Error('network');
      return { capabilities: { ...session.capabilities, push_subscribed: desktop } };
    },
    command: async (operation) => {
      log.push(operation);
      if (operation === 'push.vapid_key') return { public_key: 'BAAA' };
      return {};
    },
  };
  const view = createSettingsView({
    state: { get: () => shown, openOn: () => 'last', setOpenOn() {}, subscribe: () => () => {} },
    transport,
    nav: { signedOut() {} },
    jt,
    env: {
      serviceWorker: { getRegistration: async () => registration, register: async () => registration, ready: Promise.resolve(registration) },
      Notification: Object.assign(function Notification() {}, { requestPermission: async () => 'granted' }),
      hostname: 'PC',
    },
  });
  const root = dom.window.document.getElementById('root');
  return {
    view, root, log, state, doc: dom.window.document,
    text: () => root.textContent.replace(/\s+/g, ' ').trim(),
    button: (label) => [...root.querySelectorAll('button')].find((node) => node.textContent.trim() === label),
    alerts: () => [...root.querySelectorAll('.rp-fact')].find((row) => /Alerts on this phone/.test(row.textContent)),
  };
}

async function open(options) {
  const w = world(options);
  w.view.mount(w.root);
  await settle();
  return w;
}

test('Alerts show On only when the browser and Desktop both hold the subscription', async () => {
  const agree = await open({ held: true, desktop: true });
  assert.match(agree.alerts().textContent, /On/);
  assert.ok(agree.button('Turn off'));

  // The browser kept the old subscription, but Desktop forgot this phone (Remove all): Off, and it can be turned on.
  const stale = await open({ held: true, desktop: false });
  assert.match(stale.alerts().textContent, /Off/);
  assert.ok(stale.button('Turn on'));
  assert.equal(stale.button('Turn off'), undefined);

  const desktopOnly = await open({ held: false, desktop: true });
  assert.match(desktopOnly.alerts().textContent, /Off/);

  const neither = await open({ held: false, desktop: false });
  assert.match(neither.alerts().textContent, /Off/);
});

test('when Desktop cannot be asked the switch reads Off rather than guess On', async () => {
  const w = await open({ held: true, desktop: true, sessionFails: true });
  assert.match(w.alerts().textContent, /Off/);
});

test('turning alerts on drops a stale browser subscription first, so the new key is accepted', async () => {
  const w = await open({ held: true, desktop: false });
  w.button('Turn on').click();
  await settle();
  const turn = w.log.slice(w.log.indexOf('push.vapid_key'));
  assert.ok(turn.indexOf('unsubscribe') >= 0, `the stale subscription is dropped: ${turn}`);
  assert.ok(turn.indexOf('unsubscribe') < turn.indexOf('subscribe'), 'dropped before the new subscribe');
  assert.ok(w.log.includes('push.subscribe'), 'Desktop is told');
  assert.match(w.alerts().textContent, /On/);
  assert.doesNotMatch(w.text(), /Could not turn alerts on/);
});

test('turning alerts on with nothing stale subscribes once and needs no unsubscribe', async () => {
  const w = await open({ held: false, desktop: false });
  w.button('Turn on').click();
  await settle();
  assert.equal(w.log.filter((entry) => entry === 'unsubscribe').length, 0);
  assert.equal(w.log.filter((entry) => entry === 'subscribe').length, 1);
  assert.match(w.alerts().textContent, /On/);
});

// R16, T16 and the plan's Web Push line: the notes say who can do what, and who carries the alert.
test('the Wi-Fi note says that someone on the same Wi-Fi who captures the session can approve commands on the PC', async () => {
  const w = await open({ transportName: 'lan_http' });
  assert.match(w.text(), /someone on this Wi-Fi who captures your session can prompt Jenny and approve commands on your PC/i);
  assert.match(w.text(), /Voice notes and alerts need Tailscale/);
});

test('the alerts note says they pass through the browser push service and carry no message text', async () => {
  const w = await open({ held: false, desktop: false });
  assert.match(w.text(), /Alerts pass through your phone browser’s push service \(Apple, Google or Mozilla\)\. They carry no message text\./);
  const lan = await open({ transportName: 'lan_http' });
  assert.doesNotMatch(lan.text(), /push service/, 'no alert switch on Wi-Fi, so no push note');
});

test('v1.1: Appearance controls are shared segmented controls and update Theme and Text size through state', async () => {
  const { createRemoteState } = require('../../renderer/remote/remote-state');
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>');
  const data = new Map();
  const storage = { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, v), removeItem: (k) => data.delete(k) };
  const state = createRemoteState({ storage });
  state.set({ session: { transport: 'loopback_https', capabilities: { web_push: false } }, connection: 'open' });
  const root = dom.window.document.getElementById('root');
  const view = createSettingsView({ state, transport: { session: async () => ({ capabilities: {} }), command: async () => ({}) }, nav: { signedOut() {} }, jt, env: {} });
  view.mount(root);
  const theme = (value) => root.querySelector(`[data-inv-segmented="rp-theme"] [data-value="${value}"]`);
  const size = (value) => root.querySelector(`[data-inv-segmented="rp-text-size"] [data-value="${value}"]`);
  assert.equal(root.querySelectorAll('[data-inv-segmented="rp-theme"][role="radiogroup"] [role="radio"]').length, 3);
  assert.equal(root.querySelectorAll('[data-inv-segmented="rp-text-size"][role="radiogroup"] [role="radio"]').length, 3);
  assert.equal(root.querySelector('[data-inv-segmented="rp-theme"]').getAttribute('aria-label'), 'Theme');
  assert.equal(root.querySelector('.rp-seg, .rp-seg__btn'), null, 'no private switcher markup is left');
  assert.equal(theme('system').getAttribute('aria-checked'), 'true');
  assert.equal(size('default').getAttribute('aria-checked'), 'true');
  theme('light').click();
  size('compact').click();
  assert.equal(state.theme(), 'light');
  assert.equal(state.textSize(), 'compact');
  assert.equal(theme('light').getAttribute('aria-checked'), 'true');
  assert.equal(theme('system').getAttribute('aria-checked'), 'false');
  assert.ok(theme('light').classList.contains('inv-segmented-option--on'));
  assert.equal(size('compact').getAttribute('aria-checked'), 'true');
  // Arrow keys move the pick through the same handler.
  theme('light').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  assert.equal(state.theme(), 'dark');
  view.unmount();
  // After unmount the delegated handlers are gone: a pick no longer reaches state.
  theme('light').click();
  assert.equal(state.theme(), 'dark');
});
