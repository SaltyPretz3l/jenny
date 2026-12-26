'use strict';

// What an alert points at, as the service worker and the page hand it to each other: a kind from a closed list and, for
// a finished run, the id of the chat. Both sides read it here, so neither trusts what the other sent. Kept apart from
// remote-alert-route.js so the worker's bundle stays a few lines.
const ALERT_EVENTS = Object.freeze(['approval_waiting', 'run_finished', 'team_mention', 'test']);
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const MESSAGE_TYPE = 'jenny_alert';
const FRAGMENT = '#alert=';
const WAITING_TAG = 'jenny-waiting';

// { event, session_id } or null. A chat id belongs to a finished run only, and a bad one is dropped, not the alert.
function readAlert(value) {
  if (!value || typeof value !== 'object' || !ALERT_EVENTS.includes(value.event)) return null;
  const named = value.event === 'run_finished' && typeof value.session_id === 'string' && SESSION_ID_RE.test(value.session_id);
  return { event: value.event, session_id: named ? value.session_id : '' };
}

function alertFragment(alert) {
  return `${FRAGMENT}${alert.event}${alert.session_id ? `:${encodeURIComponent(alert.session_id)}` : ''}`;
}

function readFragment(hash) {
  const text = String(hash || '');
  if (!text.startsWith(FRAGMENT)) return null;
  const body = text.slice(FRAGMENT.length);
  const at = body.indexOf(':');
  let sessionId = '';
  try { sessionId = at < 0 ? '' : decodeURIComponent(body.slice(at + 1)); } catch { /* read as an alert with no chat */ }
  return readAlert({ event: at < 0 ? body : body.slice(0, at), session_id: sessionId });
}

module.exports = {
  readAlert, alertFragment, readFragment, FRAGMENT, MESSAGE_TYPE, WAITING_TAG,
};
