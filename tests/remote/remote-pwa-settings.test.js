'use strict';

// The phone's Settings stop (rows 229 and 277): cards of rows, this phone's Full control, the choices that open in a
// sheet, and the Alerts switch, which shows what the browser AND Desktop agree on, can be turned on again
// after Desktop forgot this phone (Remove all), and the Wi-Fi and push notes say the plain truth.
// new-test-file: the phone's Settings view had no test of its own; the view is built directly, with fake browser parts.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createSettingsView } = require('../../renderer/remote/views/settings-view');
const { createRemoteState } = require('../../renderer/remote/remote-state');
const { createFullControl } = require('../../renderer/remote/remote-full');
const { jt } = require('../../renderer/remote/remote-i18n');

const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });

// `held`: the subscription the browser still holds (or null). A browser refuses a new subscription while one exists.
// `answer`: what the phone replies when asked to allow notifications; `permission`: what it had already said.
function world({ held = null, desktop = false, transportName = 'loopback_https', sessionFails = false, permission = 'granted', answer = 'granted', notifications = true } = {}) {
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
    state: {
      get: () => shown, subscribe: () => () => {}, openOn: () => 'last', theme: () => 'pc', textSize: () => 'default',
    },
    transport,
    nav: { signedOut() {} },
    jt,
    env: {
      serviceWorker: { getRegistration: async () => registration, register: async () => registration, ready: Promise.resolve(registration) },
      Notification: notifications && Object.assign(function Notification() {}, {
        permission,
        async requestPermission() { this.permission = answer; return answer; },
      }),
      pcName: 'PC',
    },
  });
  const root = dom.window.document.getElementById('root');
  return {
    view, root, log, state, doc: dom.window.document,
    text: () => root.textContent.replace(/\s+/g, ' ').trim(),
    toggle: () => root.querySelector('[role="switch"]'),
    checked: () => root.querySelector('[role="switch"]').getAttribute('aria-checked'),
    alerts: () => [...root.querySelectorAll('.rp-set')].find((row) => /Alerts on this phone/.test(row.textContent)),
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
  assert.equal(agree.checked(), 'true');
  const name = agree.doc.getElementById(agree.toggle().getAttribute('aria-labelledby'));
  assert.equal(name.textContent, 'Alerts on this phone', 'the switch has a name');
  assert.equal(agree.toggle().closest('label'), agree.alerts(), 'the whole row is its target');

  // The browser kept the old subscription, but Desktop forgot this phone (Remove all): Off, and it can be turned on.
  const stale = await open({ held: true, desktop: false });
  assert.equal(stale.checked(), 'false');
  assert.equal(stale.toggle().disabled, false);

  for (const options of [{ held: false, desktop: true }, { held: false, desktop: false }, { held: true, desktop: true, permission: 'default' }]) {
    assert.equal((await open(options)).checked(), 'false', JSON.stringify(options));
  }
});

test('when Desktop cannot be asked the switch reads Off rather than guess On', async () => {
  const w = await open({ held: true, desktop: true, sessionFails: true });
  assert.equal(w.checked(), 'false');
});

test('turning alerts on drops a stale browser subscription first, so the new key is accepted', async () => {
  const w = await open({ held: true, desktop: false });
  w.toggle().click();
  await settle();
  const turn = w.log.slice(w.log.indexOf('push.vapid_key'));
  assert.ok(turn.indexOf('unsubscribe') >= 0, `the stale subscription is dropped: ${turn}`);
  assert.ok(turn.indexOf('unsubscribe') < turn.indexOf('subscribe'), 'dropped before the new subscribe');
  assert.ok(w.log.includes('push.subscribe'), 'Desktop is told');
  assert.equal(w.checked(), 'true');
  assert.doesNotMatch(w.text(), /Could not turn alerts on/);
});

test('turning alerts on with nothing stale subscribes once and needs no unsubscribe', async () => {
  const w = await open({ held: false, desktop: false, permission: 'default' });
  // A tap on the row's name reaches the switch.
  w.alerts().querySelector('.inv-toggle-label').click();
  await settle();
  assert.equal(w.log.filter((entry) => entry === 'unsubscribe').length, 0);
  assert.equal(w.log.filter((entry) => entry === 'subscribe').length, 1);
  assert.equal(w.checked(), 'true');
});

test('a phone that refuses notifications leaves the switch Off and says why', async () => {
  const w = await open({ permission: 'default', answer: 'denied' });
  w.toggle().click();
  await settle();
  assert.equal(w.checked(), 'false');
  assert.equal(w.toggle().getAttribute('aria-busy'), null);
  assert.match(w.text(), /Alerts are blocked for this page in your browser settings\./);
  assert.equal(w.log.includes('push.subscribe'), false);
});

test('where alerts cannot work the switch is greyed out with the reason, not hidden', async () => {
  const w = await open({ transportName: 'lan_http' });
  assert.equal(w.toggle().disabled, true);
  assert.equal(w.toggle().getAttribute('aria-disabled'), 'true');
  assert.equal(w.checked(), 'false');
  assert.match(w.alerts().textContent, /Needs Tailscale/);
  assert.equal(w.doc.getElementById(w.toggle().getAttribute('aria-describedby')).textContent, 'Needs Tailscale');
  // An iPhone has no notifications in a page that is not on its home screen.
  const safari = await open({ notifications: false });
  assert.equal(safari.toggle().disabled, true);
  assert.match(safari.alerts().textContent, /Add Jenny to your home screen first/);
  const possible = await open();
  assert.equal(possible.toggle().disabled, false);
  assert.equal(possible.alerts().querySelector('.inv-toggle-description').hidden, true);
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

// The page over the real state store: nothing it shows is faked but the PC's answers.
function liveSettings(patch = {}, { env = {}, commands = {} } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>');
  const data = new Map();
  const storage = { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, v), removeItem: (k) => data.delete(k) };
  const state = createRemoteState({ storage });
  state.set({ session: { transport: 'loopback_https', capabilities: { web_push: false } }, connection: 'open', ...patch });
  const root = dom.window.document.getElementById('root');
  const transport = {
    session: async () => ({ capabilities: {} }),
    command: async (operation) => (commands[operation] ? commands[operation]() : {}),
  };
  const view = createSettingsView({ state, transport, nav: { signedOut() {} }, jt, env: typeof env === 'function' ? env(state, transport) : env });
  view.mount(root);
  const q = (selector) => root.querySelector(selector);
  return {
    doc: dom.window.document, state, root, view, q,
    row: (name) => q(`[data-pref="${name}"]`),
    value: (name) => q(`[data-pref="${name}"] .rp-set__v`).textContent,
    offered: () => [...root.querySelectorAll('.rp-sheet [data-choice]')].map((node) => node.getAttribute('data-choice')),
    pick: (name, choice) => { q(`[data-pref="${name}"]`).click(); q(`[data-choice="${choice}"]`).click(); },
  };
}

test('the first card states the PC: its name, whether it answers and how this phone reaches it', () => {
  const w = liveSettings({}, { env: { pcName: 'Studio PC' } });
  const pc = w.q('.rp-card > .rp-set');
  assert.equal(pc.tagName, 'DIV', 'a fact is not a button');
  assert.equal(pc.querySelector('[data-rp-icon="chevRight"]'), null);
  assert.equal(pc.querySelector('.rp-set__t').firstChild.textContent, 'Studio PC');
  assert.equal(pc.querySelector('.rp-set__v').textContent, 'Connected');
  assert.equal(pc.querySelector('.rp-set__note').textContent, 'Tailscale · encrypted');
  w.state.set({ connection: 'reconnecting' });
  assert.equal(pc.querySelector('.rp-set__v').textContent, 'Reconnecting…');
  assert.match(w.q('.rp-hint').textContent, /^Full control is turned on and off on your PC\.$/);
  assert.doesNotMatch(w.root.textContent, /Model in use/);
  assert.equal(liveSettings().q('.rp-set__t').firstChild.textContent, 'This PC');
});

test('on home Wi-Fi the warning stands under the first card, before its hint', () => {
  const w = liveSettings({ session: { transport: 'lan_http', capabilities: {} } });
  const warning = w.q('.rp-card').nextElementSibling;
  assert.match(warning.textContent, /Anyone on this Wi-Fi/);
  assert.ok(warning.nextElementSibling.classList.contains('rp-hint'));
});

test('each choice row opens its sheet, and a pick applies at once, closes the sheet and shows in the same row', () => {
  const w = liveSettings();
  const cases = [
    ['theme', 'Theme', ['pc', 'system', 'dark', 'light'], 'Same as PC', 'light', 'Light', () => w.state.theme()],
    ['text-size', 'Text size', ['compact', 'default', 'large'], 'Default', 'compact', 'Compact', () => w.state.textSize()],
    ['open-on', 'When Jenny opens', ['last', 'chats', 'settings'], 'Where I left off', 'chats', 'Chats', () => w.state.openOn()],
  ];
  for (const [name, title, choices, before, choice, after, stored] of cases) {
    const row = w.row(name);
    assert.equal(row.querySelector('.rp-set__t').textContent, title);
    assert.equal(w.value(name), before);
    row.focus();
    row.click();
    assert.equal(w.q('.rp-sheet h2').textContent, title);
    assert.deepEqual(w.offered(), choices);
    const pressed = [...w.root.querySelectorAll('.rp-sheet .rp-card > .rp-opt[aria-pressed="true"]')];
    assert.deepEqual(pressed.map((node) => node.textContent), [before]);
    w.q(`[data-choice="${choice}"]`).click();
    assert.equal(w.q('.rp-sheet'), null, `${name}: the sheet closes`);
    assert.equal(stored(), choice);
    assert.equal(w.row(name), row);
    assert.equal(w.value(name), after);
    assert.equal(w.doc.activeElement, row);
  }
  // A choice made from elsewhere reaches the row too.
  w.state.setTheme('dark');
  assert.equal(w.value('theme'), 'Dark');
});

test('Team is offered as a place to open only while there is a team', () => {
  const w = liveSettings({ bootstrap: { teams_summary: [] } });
  const offered = () => {
    w.row('open-on').click();
    const choices = w.offered();
    w.q('[data-action="sheet-close"]').click();
    return choices;
  };
  assert.deepEqual(offered(), ['last', 'chats', 'settings']);
  w.state.set({ teams: [{ team_id: 't1', name: 'Home' }] });
  assert.deepEqual(offered(), ['last', 'chats', 'team', 'settings']);
  w.pick('open-on', 'team');
  assert.equal(w.value('open-on'), 'Team');
  w.state.set({ teams: [] });
  assert.deepEqual(offered(), ['last', 'chats', 'settings']);
});

test('a state change keeps the page and an open sheet: the rows and the scroll box are the same nodes', () => {
  const w = liveSettings({ full: { state: 'on', checked_until: 0 } }, { env: { full: { openUntil: () => 0, refresh: async () => null } } });
  const nodes = () => [w.q('.rp-body'), w.row('theme'), w.q('[data-role="full-control"]'), w.q('[data-action="sign-out"]')];
  const before = nodes();
  const signOut = before[3];
  signOut.focus();
  w.state.set({ connection: 'reconnecting', sessions: [{ session_id: 's1', model: 'glimmer' }] });
  nodes().forEach((node, at) => assert.equal(node, before[at]));
  assert.equal(w.doc.activeElement, signOut);
  w.row('theme').click();
  const option = w.q('[data-choice="light"]');
  w.state.set({ connection: 'open' });
  assert.equal(w.q('[data-choice="light"]'), option);
});

const flush = async () => { for (let turn = 0; turn < 4; turn += 1) await new Promise((resolve) => { setImmediate(resolve); }); };

// The real Full control client, over a PC that answers and a phone whose passkey always agrees.
function fullSettings(full, { left = 0, lasts = 60000 } = {}) {
  const asked = [];
  const bytes = new Uint8Array([1, 2, 3]).buffer;
  const credentials = {
    get: async () => { asked.push('prompt'); return { rawId: bytes, response: { clientDataJSON: bytes, authenticatorData: bytes, signature: bytes } }; },
  };
  const commands = {
    'full.status': () => full,
    'full.check_options': () => { asked.push('question'); return { challenge: 'AQID', rp_id: 'pc', credential_id: 'AQID', expires_in_ms: lasts }; },
    'full.check': () => ({ check_token: 'x'.repeat(43), checked_for_ms: left }),
  };
  return Object.assign(liveSettings({}, {
    commands,
    env: (state, transport) => ({
      full: createFullControl({ transport, state, keys: { setCheckToken() {} }, credentials }),
    }),
  }), { asked });
}

test('the question is ready before the tap, stays ready while the sheet is open, and two taps are one try', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000000 });
  const on = { state: 'on', checked_for_ms: 0 };
  const ready = fullSettings(on);
  await flush();
  ready.q('[data-role="full-control"]').click();
  await flush();
  t.mock.timers.tick(60 * 1000);
  await flush();
  assert.deepEqual(ready.asked, ['question', 'question'], 'asked again when it ran out, without a tap');
  ready.q('[data-action="full-check"]').click();
  assert.deepEqual(ready.asked, ['question', 'question', 'prompt'], 'nothing is waited for between the tap and the prompt');
  await flush();

  // One that is never usable is asked for at the tap; a second tap meanwhile would end the first question.
  const late = fullSettings(on, { lasts: 0 });
  await flush();
  late.q('[data-role="full-control"]').click();
  await flush();
  const go = late.q('[data-action="full-check"]');
  go.click();
  assert.equal(go.disabled, true);
  go.disabled = false;
  go.click();
  await flush();
  assert.deepEqual(late.asked, ['question', 'question', 'prompt']);
});

test('Full control that is on is a button: a check opens the hour, and the row goes back to On when it ends', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000000 });
  const w = fullSettings({ state: 'on', checked_for_ms: 0 }, { left: 60 * 60 * 1000 });
  await flush();
  const body = w.q('.rp-body');
  const row = () => w.q('[data-role="full-control"]');
  const value = () => row().querySelector('.rp-set__v').textContent;
  assert.equal(value(), 'On', 'learned from the PC when the page opened');
  assert.equal(row().tagName, 'BUTTON');
  assert.ok(row().querySelector('[data-rp-icon="chevRight"]'));
  row().focus();
  row().click();
  await flush();
  assert.equal(w.q('.rp-sheet h2').textContent, 'Is it you?');
  w.q('[data-action="full-check"]').click();
  await flush();
  assert.equal(w.q('.rp-sheet'), null);
  assert.match(value(), /^Open until \d/);
  assert.equal(row().tagName, 'DIV', 'nothing more to do while the hour is open');
  assert.equal(row().querySelector('[data-rp-icon="chevRight"]'), null);
  assert.equal(w.doc.activeElement, row(), 'focus stays on the row');
  row().click();
  assert.equal(w.q('.rp-sheet'), null);
  t.mock.timers.tick(60 * 60 * 1000 - 1);
  assert.match(value(), /^Open until /);
  t.mock.timers.tick(1);
  assert.equal(value(), 'On');
  assert.equal(row().tagName, 'BUTTON');
  assert.equal(w.q('.rp-body'), body, 'only the row changed');
  w.view.unmount();
});

test('a check that is closed leaves the row On', async () => {
  const w = fullSettings({ state: 'on', checked_for_ms: 0 });
  await flush();
  w.q('[data-role="full-control"]').click();
  await flush();
  w.q('[data-action="sheet-close"]').click();
  await flush();
  assert.equal(w.q('[data-role="full-control"] .rp-set__v').textContent, 'On');
  assert.equal(w.q('[data-role="full-control"]').tagName, 'BUTTON');
});

test('Full control that cannot be used is greyed with its reason, and one not yet heard of says nothing', async () => {
  const reasons = {
    off: /Turn it on for this phone on your PC/,
    needs_https: /Home Wi-Fi is not encrypted/,
    other_address: /turned on at another address/,
    no_key: /lost its key/,
  };
  for (const [name, reason] of Object.entries(reasons)) {
    const w = fullSettings({ state: name });
    await flush();
    const row = w.q('[data-role="full-control"]');
    assert.equal(row.tagName, 'DIV', name);
    assert.equal(row.getAttribute('data-off'), 'true', name);
    assert.equal(row.querySelector('.rp-set__v').textContent, 'Off', name);
    assert.match(row.querySelector('.rp-set__note').textContent, reason);
  }
  for (const env of [{}, { full: { openUntil: () => 0, refresh: async () => null } }]) {
    const row = liveSettings({}, { env }).q('[data-role="full-control"]');
    assert.equal(row.tagName, 'DIV');
    assert.equal(row.getAttribute('data-off'), null);
    assert.equal(row.querySelector('.rp-set__v').textContent, '');
    assert.equal(row.querySelector('.rp-set__note'), null);
  }
});

test('the alerts switch is the same node, busy while it works, and keeps focus when it flips', async () => {
  const w = await open({ held: false, desktop: false });
  const toggle = w.toggle();
  toggle.focus();
  toggle.click();
  assert.equal(toggle.getAttribute('aria-busy'), 'true');
  assert.equal(toggle.getAttribute('aria-checked'), 'false', 'it does not move until the PC has answered');
  toggle.click();
  await settle();
  assert.equal(w.log.filter((entry) => entry === 'push.vapid_key').length, 1, 'a tap while it waits is ignored');
  assert.equal(w.toggle(), toggle);
  assert.equal(toggle.getAttribute('aria-checked'), 'true');
  assert.equal(toggle.getAttribute('aria-busy'), null);
  assert.equal(w.doc.activeElement, toggle);
  toggle.click();
  await settle();
  assert.equal(toggle.getAttribute('aria-checked'), 'false');
  assert.ok(w.log.includes('push.unsubscribe'));
});
