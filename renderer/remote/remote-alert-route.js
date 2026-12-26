'use strict';

// Takes a tapped alert to what it is about (row 229), and keeps the number on the app icon. The place is decided from
// what the PC says now, not from what the alert said when it was sent, so an answered item is never opened again.
const {
  readAlert, readFragment, FRAGMENT, MESSAGE_TYPE, WAITING_TAG,
} = require('./remote-alert-target');

// The alert in the page's address, taken out of it and out of the history before anything else reads it.
function takeAlert(location, history) {
  if (!String(location.hash || '').startsWith(FRAGMENT)) return null;
  const alert = readFragment(location.hash);
  history.replaceState(history.state ?? null, '', location.pathname + location.search);
  return alert;
}

// `readWaiting()` reads Needs you afresh: its items, or null when the PC did not answer. `openItem(item)` opens one the
// way its row does, `showStop(name)` a stop, `openChat(id)` a chat over Chats.
function createAlertRoute({
  transport, jt, readWaiting, openItem, openChat, showStop, hasTeam, isChatOpen, toast,
}) {
  let newest = 0;

  async function waiting(current) {
    const items = await readWaiting();
    if (!current()) return;
    if (items && items.length === 1) { openItem(items[0]); return; }
    showStop('chats');
    if (items && items.length === 0) toast(jt('remote.pwa.alert.answered', 'Already answered.'));
  }

  async function finished(sessionId, current) {
    if (!sessionId) { showStop('chats'); return; }
    if (isChatOpen(sessionId)) return;
    try {
      await transport.command('sessions.snapshot', { session_id: sessionId, limit: 1 });
    } catch (error) {
      if (!current()) return;
      if (error && error.reason === 'not_found') {
        showStop('chats');
        toast(jt('remote.pwa.alert.noChat', 'That chat is not available on this phone.'));
        return;
      }
      // The PC cannot be reached just now: the chat itself says so and tries again.
    }
    if (current()) openChat(sessionId);
  }

  // Resolves once the place is open. A newer tap takes over from one that is still being looked up.
  async function open(value) {
    const alert = readAlert(value);
    if (!alert) return;
    newest += 1;
    const mine = newest;
    const current = () => mine === newest;
    if (alert.event === 'approval_waiting') await waiting(current);
    else if (alert.event === 'run_finished') await finished(alert.session_id, current);
    else if (alert.event === 'team_mention') showStop(hasTeam() ? 'team' : 'chats');
  }

  return Object.freeze({ open, cancel: () => { newest += 1; } });
}

// Hears a tap while the page is already open.
function listenForAlerts({ serviceWorker, win, location, history, onAlert }) {
  const onMessage = (event) => {
    const data = event && event.data;
    const alert = data && data.type === MESSAGE_TYPE ? readAlert(data) : null;
    if (alert) onAlert(alert);
  };
  const onHash = () => { const alert = takeAlert(location, history); if (alert) onAlert(alert); };
  const worker = serviceWorker && typeof serviceWorker.addEventListener === 'function' ? serviceWorker : null;
  if (worker) worker.addEventListener('message', onMessage);
  if (win) win.addEventListener('hashchange', onHash);
  return () => {
    if (worker) worker.removeEventListener('message', onMessage);
    if (win) win.removeEventListener('hashchange', onHash);
  };
}

const quiet = (promise) => { if (promise && typeof promise.catch === 'function') promise.catch(() => {}); };

// The number on the app icon. A browser without it (Android) is left alone. At nothing waiting the alerts that still say
// something waits are taken away too.
function createIconCount({ navigator: browser = {}, serviceWorker }) {
  let shown = null;

  async function closeWaiting() {
    const registration = serviceWorker && typeof serviceWorker.getRegistration === 'function' ? await serviceWorker.getRegistration('/') : null;
    if (!registration || typeof registration.getNotifications !== 'function') return;
    for (const item of await registration.getNotifications()) if (String(item.tag || '').startsWith(WAITING_TAG)) item.close();
  }

  // `again` sets it even when this page thinks it is right: an alert may have changed it from outside.
  function set(count, { again = false } = {}) {
    if (count === shown && !again) return;
    shown = count;
    try {
      if (count > 0) { if (typeof browser.setAppBadge === 'function') quiet(browser.setAppBadge(count)); } else {
        if (typeof browser.clearAppBadge === 'function') quiet(browser.clearAppBadge());
        quiet(closeWaiting());
      }
    } catch { /* a browser that has it but refuses */ }
  }

  return Object.freeze({ set });
}

module.exports = {
  takeAlert, createAlertRoute, listenForAlerts, createIconCount,
};
