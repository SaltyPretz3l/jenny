'use strict';

/* global self */
// Takes control of the page at once and shows alerts. It has no fetch handler and uses no cache on purpose:
// a transcript must never be stored on the phone by the browser. An alert carries a kind, counts and, for a finished run,
// the id of its chat (the server never sends a prompt, a reply, a diff or a file name). A tap hands the page the kind and
// the id; the page decides where to go.
const { jt } = require('./remote-i18n');
const { readAlert, alertFragment, MESSAGE_TYPE, WAITING_TAG } = require('./remote-alert-target');

// One tag per kind: a finished run replaces an earlier finished run, never an approval that still waits.
const TAGS = { approval_waiting: WAITING_TAG, run_finished: 'jenny-finished', team_mention: 'jenny-mention', test: 'jenny-test' };

function alertTag(payload) {
  const base = (payload && Object.hasOwn(TAGS, payload.event) && TAGS[payload.event]) || 'jenny-generic';
  // A Team approval and a personal one are different things to answer.
  return payload && payload.surface === 'team' && payload.event === 'approval_waiting' ? `${base}-team` : base;
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

function alertBody(payload) {
  const count = payload && Number.isSafeInteger(payload.count) && payload.count > 0 ? payload.count : 0;
  const event = payload && payload.event;
  if (event === 'approval_waiting' && count > 0) return jt('remote.pwa.alert.waiting', '{count} waiting on you', { count });
  if (event === 'run_finished') return jt('remote.pwa.alert.finished', 'Jenny finished a long run.');
  if (event === 'team_mention') return jt('remote.pwa.alert.teamMention', 'Someone mentioned you in a team.');
  if (event === 'test') return jt('remote.pwa.alert.test', 'Alerts are working.');
  return jt('remote.pwa.alert.generic', 'Jenny has something for you.');
}

// The icon says how many wait. Browsers without it (Android) show their own dot.
async function setIconCount(payload) {
  const waiting = payload && payload.event === 'approval_waiting' ? payload.waiting : 0;
  if (!Number.isSafeInteger(waiting) || waiting <= 0) return;
  const browser = self.navigator;
  if (!browser || typeof browser.setAppBadge !== 'function') return;
  try { await browser.setAppBadge(waiting); } catch { /* the alert itself still shows */ }
}

self.addEventListener('push', (event) => {
  let payload;
  try { payload = event.data ? event.data.json() : null; } catch { payload = null; }
  event.waitUntil(Promise.all([
    self.registration.showNotification(jt('remote.pwa.alert.title', 'Jenny'), {
      body: alertBody(payload),
      tag: alertTag(payload),
      icon: '/icon-192.png',
      data: readAlert(payload),
    }),
    setIconCount(payload),
  ]));
});

self.addEventListener('notificationclick', (event) => {
  if (event.notification && typeof event.notification.close === 'function') event.notification.close();
  const alert = readAlert(event.notification && event.notification.data);
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (windows) => {
    const open = windows.find((client) => typeof client.focus === 'function');
    if (!open) return self.clients.openWindow(alert ? `/${alertFragment(alert)}` : '/');
    // Told first: a page that was asleep hears it as it wakes.
    if (alert) open.postMessage({ type: MESSAGE_TYPE, ...alert });
    return open.focus();
  }));
});
