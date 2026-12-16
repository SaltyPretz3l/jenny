'use strict';

// The Settings stop (row 229, phone C9 and C10): where Jenny opens, how this phone is connected, alerts on
// this phone, and Sign out. Settings of the PC are never edited from here.
const {
  el, clear, button, rowButton, fromHtml,
} = require('../remote-dom');
const segmentedControl = require('../../inventory/segmented-control');

const OPEN_CHOICES = Object.freeze(['last', 'chats', 'team', 'settings']);

// The VAPID key arrives base64url; the browser wants bytes.
function keyBytes(text) {
  const padded = String(text).replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(String(text).length / 4) * 4, '=');
  const raw = atob(padded);
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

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
  let uninstallSegmented = null;

  // A pick on a segmented control (it has already marked itself) reaches the matching preference here.
  const picks = {
    'rp-theme': (value) => { if (typeof state.setTheme === 'function') state.setTheme(value); },
    'rp-text-size': (value) => { if (typeof state.setTextSize === 'function') state.setTextSize(value); },
  };
  function onSegmentedChange(event) {
    const { id, value } = event.detail || {};
    if (Object.hasOwn(picks, id)) picks[id](value);
  }

  function lan() {
    const session = state.get().session;
    return Boolean(session) && session.transport === 'lan_http';
  }

  function pushPossible() {
    const session = state.get().session;
    return Boolean(session) && !lan() && session.capabilities.web_push === true
      && Boolean(env.serviceWorker) && typeof env.Notification === 'function';
  }

  // On only when the browser holds a subscription AND Desktop holds this phone's: after Remove all the browser can
  // still remember a subscription Desktop has forgotten, and the switch must not say On then.
  async function readPush() {
    if (!pushPossible()) return;
    try {
      const registration = await env.serviceWorker.getRegistration('/');
      const sub = registration ? await registration.pushManager.getSubscription() : null;
      pushOn = Boolean(sub) && (await transport.session()).capabilities.push_subscribed === true;
    } catch {
      pushOn = false;
    }
    pushKnown = true;
    if (alive) render();
  }

  async function turnOn() {
    if (busy) return;
    busy = true;
    problem = '';
    render();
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
      const sub = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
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
    if (alive) render();
  }

  async function turnOff() {
    if (busy) return;
    busy = true;
    problem = '';
    render();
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
    if (alive) render();
  }

  async function signOut() {
    try {
      await transport.command('device.sign_out', {});
    } catch (error) {
      if (!error || error.reason !== 'unauthorized') {
        problem = jt('remote.pwa.settings.signOutFailed', 'Could not sign out. Try again.');
        if (alive) render();
        return;
      }
    }
    nav.signedOut();
  }

  function fact(doc, label, value, trailing) {
    return el(doc, 'div', { className: 'rp-fact' }, [
      el(doc, 'span', { text: label }),
      el(doc, 'span', { className: 'rp-fact__value' }, [value, trailing || null]),
    ]);
  }

  function modelInUse() {
    const { sessions, bootstrap } = state.get();
    const primary = sessions.find((row) => row.is_primary_jenny) || sessions[0];
    const id = primary ? primary.model : '';
    const known = ((bootstrap && bootstrap.models) || []).find((model) => model.id === id);
    return (known && known.label) || id || jt('remote.pwa.settings.modelNone', 'Not set');
  }

  function alertsCell(doc) {
    if (!pushPossible()) return fact(doc, jt('remote.pwa.settings.alerts', 'Alerts on this phone'), jt('remote.pwa.settings.needsTailscale', 'Needs Tailscale'));
    const toggle = button(doc, pushOn
      ? { id: 'alerts-off', label: jt('remote.pwa.settings.turnOff', 'Turn off'), size: 'sm', disabled: busy }
      : { id: 'alerts-on', label: jt('remote.pwa.settings.turnOn', 'Turn on'), size: 'sm', variant: 'primary', disabled: busy || !pushKnown });
    toggle.addEventListener('click', () => { void (pushOn ? turnOff() : turnOn()); });
    const status = pushOn ? jt('remote.pwa.settings.on', 'On') : jt('remote.pwa.settings.off', 'Off');
    return fact(doc, jt('remote.pwa.settings.alerts', 'Alerts on this phone'), status, toggle);
  }

  function segmented(doc, { label, choices, current, id }) {
    const options = choices.map(([value, text]) => ({ value, label: text }));
    return el(doc, 'div', { className: 'rp-segwrap' }, [
      el(doc, 'span', { className: 'rp-seglabel', text: label }),
      fromHtml(doc, segmentedControl({ id, ariaLabel: label, value: current, options })),
    ]);
  }

  function render() {
    const doc = container.ownerDocument;
    const { session, connection, bootstrap } = state.get();
    clear(container);
    const teamAvailable = Boolean(bootstrap && Array.isArray(bootstrap.teams_summary) && bootstrap.teams_summary.length > 0);
    const labels = {
      last: jt('remote.pwa.settings.openLast', 'Where I left off'),
      chats: jt('remote.pwa.settings.openChats', 'Chats'),
      team: jt('remote.pwa.settings.openTeam', 'Team'),
      settings: jt('remote.pwa.settings.openSettings', 'Settings'),
    };
    const chosen = state.openOn();
    const curTheme = typeof state.theme === 'function' ? state.theme() : 'system';
    const curSize = typeof state.textSize === 'function' ? state.textSize() : 'default';
    const landing = el(doc, 'ul', { className: 'rp-list', data: { role: 'landing' } }, OPEN_CHOICES
      .filter((value) => value !== 'team' || teamAvailable)
      .map((value) => {
        const tick = value === chosen ? el(doc, 'span', { className: 'rp-tick', attrs: { role: 'img' }, aria: { label: jt('remote.pwa.settings.selected', 'Selected') } }) : null;
        const row = rowButton(doc, { title: labels[value], trailing: tick, data: { 'open-on': value } });
        row.setAttribute('aria-pressed', value === chosen ? 'true' : 'false');
        row.addEventListener('click', () => { state.setOpenOn(value); render(); });
        return el(doc, 'li', {}, [row]);
      }));
    const connected = connection === 'reconnecting' ? jt('remote.pwa.settings.reconnecting', 'reconnecting') : jt('remote.pwa.settings.connected', 'connected');
    const pc = env.hostname || jt('remote.pwa.settings.thisPc', 'This PC');
    const signOutButton = button(doc, { id: 'sign-out', label: jt('remote.pwa.settings.signOut', 'Sign out') });
    signOutButton.addEventListener('click', () => { void signOut(); });
    const body = [
      el(doc, 'p', { className: 'rp-heading', text: jt('remote.pwa.settings.appearance', 'Appearance') }),
      el(doc, 'div', { data: { role: 'appearance' } }, [
        segmented(doc, {
          label: jt('remote.pwa.settings.theme', 'Theme'),
          choices: [
            ['system', jt('remote.pwa.settings.themeSystem', 'System')],
            ['dark', jt('remote.pwa.settings.themeDark', 'Dark')],
            ['light', jt('remote.pwa.settings.themeLight', 'Light')],
          ],
          current: curTheme,
          id: 'rp-theme',
        }),
        segmented(doc, {
          label: jt('remote.pwa.settings.textSize', 'Text size'),
          choices: [
            ['compact', jt('remote.pwa.settings.sizeCompact', 'Compact')],
            ['default', jt('remote.pwa.settings.sizeDefault', 'Default')],
            ['large', jt('remote.pwa.settings.sizeLarge', 'Large')],
          ],
          current: curSize,
          id: 'rp-text-size',
        }),
      ]),
      el(doc, 'p', { className: 'rp-heading', text: jt('remote.pwa.settings.openHeading', 'When Jenny opens, show') }),
      landing,
      el(doc, 'p', { className: 'rp-heading', text: jt('remote.pwa.settings.connection', 'Connection') }),
      el(doc, 'div', { data: { role: 'status' } }, [
        fact(doc, jt('remote.pwa.settings.thisPcLabel', 'This PC'), `${pc} · ${connected}`),
        fact(doc, jt('remote.pwa.settings.how', 'How'), howText(session && session.transport, jt)),
        fact(doc, jt('remote.pwa.settings.model', 'Model in use'), modelInUse()),
        alertsCell(doc),
      ]),
    ];
    if (pushPossible()) {
      body.push(el(doc, 'p', {
        className: 'rp-note rp-note--block',
        text: jt('remote.pwa.settings.alertsPrivacy', 'Alerts pass through your phone browser’s push service (Apple, Google or Mozilla). They carry no message text.'),
      }));
    }
    if (problem) body.push(el(doc, 'p', { className: 'rp-note rp-notice', data: { role: 'notice' }, attrs: { role: 'status' }, text: problem }));
    if (lan()) {
      body.push(el(doc, 'p', {
        className: 'rp-note rp-note--block',
        text: jt('remote.pwa.settings.lanWarning', 'Anyone on this Wi-Fi could read what passes between this phone and your PC. Someone on this Wi-Fi who captures your session can prompt Jenny and approve commands on your PC. Voice notes and alerts need Tailscale.'),
      }));
    }
    body.push(el(doc, 'p', {
      className: 'rp-note rp-note--block',
      text: jt('remote.pwa.settings.neverStored', 'Chats are never stored on this phone. Signing out removes this phone’s access.'),
    }));
    container.appendChild(el(doc, 'div', { className: 'rp-body rp-body--flush' }, body));
    container.appendChild(el(doc, 'div', { className: 'rp-foot' }, [signOutButton]));
  }

  function mount(host) {
    container = host;
    alive = true;
    uninstallSegmented = segmentedControl.initSegmentedHandlers(host);
    host.addEventListener('inv-segmented-change', onSegmentedChange);
    render();
    void readPush();
    unsubscribe = state.subscribe(() => { if (alive && !busy) render(); });
  }

  function unmount() {
    alive = false;
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    if (container) container.removeEventListener('inv-segmented-change', onSegmentedChange);
    if (uninstallSegmented) uninstallSegmented();
    uninstallSegmented = null;
    container = null;
  }

  return Object.freeze({ mount, unmount });
}

module.exports = { createSettingsView, howText };
