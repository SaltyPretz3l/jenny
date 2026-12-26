'use strict';

// The Settings stop (row 229, phone C9 and C10; cards of rows since row 277): the PC and this phone's Full control,
// the way to the screens that run Jenny, this phone's alerts and choices, and Sign out. The page is built once:
// state changes arrive every second while Jenny works, and only what differs is changed.
const {
  el, clear, button, setText,
} = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const {
  card, cardRow, optionRow, switchRow, glyph,
} = require('../remote-places');
const { toBytes } = require('../remote-full');
const toggleSwitch = require('../../inventory/toggle-switch');
const { openCheck, describeFull } = require('./full-view');
const { runCard } = require('./run-jenny');

function howText(transportName, jt) {
  if (transportName === 'lan_http') return jt('remote.pwa.settings.howLan', 'Home Wi-Fi · not encrypted');
  if (transportName === 'loopback_https') return jt('remote.pwa.settings.howTailscale', 'Tailscale · encrypted');
  return jt('remote.pwa.settings.howOther', 'Encrypted link');
}

function createSettingsView({
  state, transport, nav, jt, env = {},
}) {
  let container = null;
  let unsubscribe = null;
  let pushOn = false;
  let pushKnown = false;
  let problem = '';
  let busy = false;
  let alive = false;
  // The parts of the built page that change.
  let page = null;
  let timer = null;
  // The end of the open hour the timer waits for, or 0.
  let watched = 0;

  // The choices of this phone, each one's words in the order the sheet lists them.
  const preferences = [
    {
      name: 'theme',
      iconName: 'theme',
      label: jt('remote.pwa.settings.theme', 'Theme'),
      current: state.theme,
      pick: state.setTheme,
      words: {
        pc: jt('remote.pwa.settings.themePc', 'Same as PC'),
        system: jt('remote.pwa.settings.themeSystem', 'System'),
        dark: jt('remote.pwa.settings.themeDark', 'Dark'),
        light: jt('remote.pwa.settings.themeLight', 'Light'),
      },
    },
    {
      name: 'text-size',
      iconName: 'text',
      label: jt('remote.pwa.settings.textSize', 'Text size'),
      current: state.textSize,
      pick: state.setTextSize,
      words: {
        compact: jt('remote.pwa.settings.sizeCompact', 'Compact'),
        default: jt('remote.pwa.settings.sizeDefault', 'Default'),
        large: jt('remote.pwa.settings.sizeLarge', 'Large'),
      },
    },
    {
      name: 'open-on',
      iconName: 'home',
      label: jt('remote.pwa.settings.openHeading', 'When Jenny opens'),
      current: state.openOn,
      pick: state.setOpenOn,
      offered: (value) => value !== 'team' || teamAvailable(),
      words: {
        last: jt('remote.pwa.settings.openLast', 'Where I left off'),
        chats: jt('remote.pwa.settings.openChats', 'Chats'),
        team: jt('remote.pwa.settings.openTeam', 'Team'),
        settings: jt('remote.pwa.settings.openSettings', 'Settings'),
      },
    },
  ];

  function lan() {
    const session = state.get().session;
    return Boolean(session) && session.transport === 'lan_http';
  }

  function pushPossible() {
    const session = state.get().session;
    return Boolean(session) && !lan() && session.capabilities.web_push === true
      && Boolean(env.serviceWorker) && typeof env.Notification === 'function';
  }

  // Over a safe connection only the browser is in the way: an iPhone gives alerts to a page on its home screen, and to
  // no other.
  function whyNoPush() {
    return state.get().session?.capabilities?.web_push === true && !lan()
      ? jt('remote.pwa.settings.needsHomeScreen', 'Add Jenny to your home screen first')
      : jt('remote.pwa.settings.needsTailscale', 'Needs Tailscale');
  }

  // On only when this phone has allowed notifications, the browser holds a subscription AND Desktop holds this
  // phone's: after Remove all the browser can still remember a subscription Desktop has forgotten, and the switch
  // must not say On then.
  async function readPush() {
    if (!pushPossible()) return;
    try {
      const registration = await env.serviceWorker.getRegistration('/');
      const sub = registration ? await registration.pushManager.getSubscription() : null;
      pushOn = env.Notification.permission === 'granted' && Boolean(sub)
        && (await transport.session()).capabilities.push_subscribed === true;
    } catch {
      pushOn = false;
    }
    pushKnown = true;
    if (alive) update();
  }

  async function turnOn() {
    if (busy) return;
    busy = true;
    problem = '';
    update();
    try {
      // First, while the tap still counts as a gesture, which browsers require for the permission prompt.
      const permission = await env.Notification.requestPermission();
      if (permission !== 'granted') throw Object.assign(new Error('blocked'), { reason: 'blocked' });
      const { public_key: publicKey } = await transport.command('push.vapid_key', {});
      await env.serviceWorker.register('/sw.js');
      const registration = await env.serviceWorker.ready;
      // A browser refuses a new subscription while one made with another key exists (it was made before Remove all).
      const stale = await registration.pushManager.getSubscription();
      if (stale) await stale.unsubscribe();
      const sub = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: toBytes(publicKey) });
      const { endpoint, keys } = sub.toJSON();
      await transport.command('push.subscribe', { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } });
      pushOn = true;
    } catch (error) {
      const reason = error && error.reason;
      if (reason === 'blocked') problem = jt('remote.pwa.settings.alertsBlocked', 'Alerts are blocked for this page in your browser settings.');
      else if (error && error.detail === 'push_off') problem = jt('remote.pwa.settings.alertsOffOnPc', 'Alerts are turned off on your PC.');
      else problem = jt('remote.pwa.settings.alertsFailed', 'Could not turn alerts on. Try again.');
    }
    busy = false;
    if (alive) update();
  }

  async function turnOff() {
    if (busy) return;
    busy = true;
    problem = '';
    update();
    try {
      const registration = await env.serviceWorker.getRegistration('/');
      const sub = registration ? await registration.pushManager.getSubscription() : null;
      if (sub) await sub.unsubscribe();
      await transport.command('push.unsubscribe', {});
      pushOn = false;
    } catch {
      problem = jt('remote.pwa.settings.alertsFailedOff', 'Could not turn alerts off. Try again.');
    }
    busy = false;
    if (alive) update();
  }

  async function signOut() {
    try {
      await transport.command('device.sign_out', {});
    } catch (error) {
      if (!error || error.reason !== 'unauthorized') {
        problem = jt('remote.pwa.settings.signOutFailed', 'Could not sign out. Try again.');
        if (alive) update();
        return;
      }
    }
    nav.signedOut();
  }

  // A row that only states a fact: nothing to press, so no button and no chevron.
  function factRow(doc, {
    iconName, label, value = '', note = '', data,
  }) {
    return el(doc, 'div', { className: 'rp-set', data }, [
      glyph(doc, iconName),
      el(doc, 'span', { className: 'rp-set__t', text: label }, [note ? el(doc, 'span', { className: 'rp-set__note', text: note }) : null]),
      el(doc, 'span', { className: 'rp-set__v', text: value }),
    ]);
  }

  function alertsCell(doc) {
    return switchRow(doc, {
      id: 'rp-alerts',
      iconName: 'bell',
      label: jt('remote.pwa.settings.alerts', 'Alerts on this phone'),
      description: whyNoPush(),
      onTap: () => {
        if (busy || !pushKnown) return;
        void (pushOn ? turnOff() : turnOn());
      },
    });
  }

  // The switch only ever shows what is true: it moves once the PC has answered, so a refusal leaves it where it was.
  function syncAlerts() {
    const { track, why } = page.alerts;
    const possible = pushPossible();
    setText(why, possible ? '' : whyNoPush());
    why.hidden = possible;
    toggleSwitch.setChecked(track, possible && pushOn);
    toggleSwitch.setDisabled(track, !possible);
    // Not disabled while waiting: that would take focus away. Taps are ignored instead.
    if (possible && (busy || !pushKnown)) track.setAttribute('aria-busy', 'true'); else track.removeAttribute('aria-busy');
  }

  // The live team list once it has been heard, else what the page was told at boot.
  function teamAvailable() {
    const { teams, bootstrap } = state.get();
    const rows = Array.isArray(teams) ? teams : (bootstrap && bootstrap.teams_summary);
    return Array.isArray(rows) && rows.length > 0;
  }

  // The sheet is drawn once, as it opens, so a state change never moves a choice under a finger.
  function openChoices(preference) {
    const doc = container.ownerDocument;
    const current = preference.current();
    let sheet = null;
    const options = Object.entries(preference.words)
      .filter(([value]) => !preference.offered || preference.offered(value))
      .map(([value, label]) => optionRow(doc, {
        label,
        pressed: value === current,
        data: { choice: value },
        onPick: () => {
          preference.pick(value);
          sheet.close();
          update();
        },
      }));
    sheet = openSheet(doc, container, { title: preference.label, children: [card(doc, options)] });
  }

  async function checkNow() {
    const passed = await openCheck(container.ownerDocument, container, { full: env.full, jt });
    // The button the sheet came from has become a plain row: focus goes to what stands there now.
    if (passed && alive) page.full.focus({ preventScroll: true });
  }

  // A button only while a check would open something: Full control is on and its hour is not running.
  function fullRow(doc, { canCheck, value, reason }) {
    const shared = {
      iconName: 'shield', label: jt('remote.pwa.settings.fullControl', 'Full control'), value, data: { role: 'full-control' },
    };
    if (canCheck) {
      const row = cardRow(doc, shared);
      row.addEventListener('click', () => { void checkNow(); });
      return row;
    }
    const row = factRow(doc, { ...shared, note: reason });
    // It can take the focus of the button it replaces.
    row.setAttribute('tabindex', '-1');
    if (reason) row.setAttribute('data-off', 'true');
    return row;
  }

  // One timer brings the row back to "On" when the open hour ends.
  function watchHour(until) {
    if (until === watched) return;
    clearTimeout(timer);
    watched = until;
    timer = until ? setTimeout(() => { watched = 0; update(); }, until - Date.now()) : null;
  }

  // The row is replaced only when what it says changes, so a state change does not take it from under a finger.
  function syncFull() {
    const full = env.full ? state.get().full : null;
    const until = env.full ? env.full.openUntil() : 0;
    watchHour(until);
    const { value, reason } = describeFull(full, until, jt);
    const canCheck = Boolean(full) && full.state === 'on' && !until;
    const drawn = JSON.stringify([canCheck, value, reason]);
    if (drawn === page.fullDrawn) return;
    const doc = container.ownerDocument;
    const row = fullRow(doc, { canCheck, value, reason });
    const focused = doc.activeElement === page.full;
    page.full.replaceWith(row);
    page.full = row;
    page.fullDrawn = drawn;
    page.run.setOn(full?.state === 'on');
    if (focused) row.focus({ preventScroll: true });
  }

  // Puts an optional note in its place, or takes it out.
  function present(node, wanted, before) {
    if (!wanted) node.remove();
    else if (!node.isConnected) page.body.insertBefore(node, before);
  }

  const connectedText = () => (state.get().connection === 'reconnecting'
    ? jt('remote.pwa.shell.reconnecting', 'Reconnecting…') : jt('remote.pwa.settings.connected', 'Connected'));

  function update() {
    // A sheet left open can outlive the page it came from.
    if (!page) return;
    setText(page.connected, connectedText());
    setText(page.how, howText(state.get().session?.transport, jt));
    syncFull();
    for (const [preference, value] of page.choices) setText(value, preference.words[preference.current()]);
    syncAlerts();
    setText(page.notice, problem);
    present(page.privacy, pushPossible(), page.notice);
    present(page.lanWarning, lan(), page.hint);
  }

  function build() {
    const doc = container.ownerDocument;
    const blockNote = (text) => el(doc, 'p', { className: 'rp-note rp-note--block', text });
    const pc = factRow(doc, {
      iconName: 'pc', label: env.pcName || jt('remote.pwa.settings.thisPc', 'This PC'), value: connectedText(), note: howText(state.get().session?.transport, jt), data: { role: 'pc' },
    });
    const full = fullRow(doc, { canCheck: false, value: '', reason: '' });
    const hint = el(doc, 'p', { className: 'rp-hint', text: jt('remote.pwa.settings.fullHint', 'Full control is turned on and off on your PC.') });
    const run = runCard(doc, { nav, jt });
    const alerts = alertsCell(doc);
    const choices = [];
    const choiceRows = preferences.map((preference) => {
      const row = cardRow(doc, { iconName: preference.iconName, label: preference.label, data: { pref: preference.name } });
      row.addEventListener('click', () => openChoices(preference));
      choices.push([preference, row.querySelector('.rp-set__v')]);
      return row;
    });
    const notice = el(doc, 'p', { className: 'rp-note rp-notice', data: { role: 'notice' }, attrs: { role: 'status' } });
    const leave = button(doc, {
      id: 'sign-out',
      plain: true,
      className: 'rp-set',
      children: [glyph(doc, 'signOut'), el(doc, 'span', { className: 'rp-set__t', text: jt('remote.pwa.settings.signOut', 'Sign out this phone') })],
    });
    leave.addEventListener('click', () => { void signOut(); });
    const body = el(doc, 'div', { className: 'rp-body rp-body--flush' }, [
      card(doc, [pc, full]),
      hint,
      run.root,
      card(doc, [alerts.root, ...choiceRows]),
      notice,
      card(doc, [leave]),
      blockNote(jt('remote.pwa.settings.neverStored', 'Chats are never stored on this phone. Signing out removes this phone’s access.')),
    ]);
    clear(container);
    container.appendChild(body);
    page = {
      body,
      hint,
      notice,
      alerts,
      full,
      run,
      fullDrawn: '',
      choices,
      connected: pc.querySelector('.rp-set__v'),
      how: pc.querySelector('.rp-set__note'),
      privacy: blockNote(jt('remote.pwa.settings.alertsPrivacy', 'Alerts pass through your phone browser’s push service (Apple, Google or Mozilla). They carry no message text.')),
      lanWarning: blockNote(jt('remote.pwa.settings.lanWarning', 'Anyone on this Wi-Fi could read what passes between this phone and your PC. Someone on this Wi-Fi who captures your session can prompt Jenny and approve commands on your PC. Voice notes and alerts need Tailscale.')),
    };
  }

  function mount(host) {
    container = host;
    alive = true;
    build();
    update();
    void readPush();
    // Asked again here, so a row the PC could not fill at start is filled now.
    if (env.full) void env.full.refresh();
    unsubscribe = state.subscribe(() => { if (alive) update(); });
  }

  function unmount() {
    alive = false;
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    watchHour(0);
    page = null;
    container = null;
  }

  return Object.freeze({ mount, unmount });
}

module.exports = { createSettingsView };
