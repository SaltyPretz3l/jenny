'use strict';

/* global self */
// Takes control of the page at once and shows alerts. It has no fetch handler and uses no cache on purpose:
// a transcript must never be stored on the phone by the browser. An alert carries a kind and a count and
// nothing else (the server never sends a prompt, a reply, a diff or a file name).
const { jt } = require('./remote-i18n');

// One tag per kind: a finished run replaces an earlier finished run, never an approval that still waits.
const TAGS = { approval_waiting: 'jenny-waiting', run_finished: 'jenny-finished', team_mention: 'jenny-mention', test: 'jenny-test' };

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

self.addEventListener('push', (event) => {
  let payload;
  try { payload = event.data ? event.data.json() : null; } catch { payload = null; }
  event.waitUntil(self.registration.showNotification(jt('remote.pwa.alert.title', 'Jenny'), {
    body: alertBody(payload),
    tag: alertTag(payload),
    icon: '/icon-192.png',
  }));
});

self.addEventListener('notificationclick', (event) => {
  if (event.notification && typeof event.notification.close === 'function') event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
    const open = windows.find((client) => typeof client.focus === 'function');
    return open ? open.focus() : self.clients.openWindow('/');
  }));
});
