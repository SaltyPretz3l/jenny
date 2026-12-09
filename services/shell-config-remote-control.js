'use strict';

// `remoteControl` (row 229): the owner's Desktop Remote Control preferences.
// Additive section with safe defaults (everything off): no CONFIG_VERSION
// bump, so an older build still reads and writes this profile.
//
// This file sits outside services/remote/ on purpose: shell config loads it at
// boot, and nothing under services/remote/ may load while Remote Control is off.
// No secret lives here. Device sessions, the VAPID key and a webhook token are
// in the secure store only (`remote_control:v2:*`).

const DEFAULT_PORT = 41720;
const MIN_PORT = 1024;
const MAX_PORT = 65535;
const ORIGIN_MAX_LENGTH = 253;
const WEBHOOK_URL_MAX_LENGTH = 512;

const DEFAULT_REMOTE_CONTROL = Object.freeze({
  enabled: false,
  port: DEFAULT_PORT,
  allowLan: false,
  lanInterface: null,
  customHttpsOrigin: '',
  keepInTray: false,
  // The one-time "Jenny is still running" notice has been shown.
  trayNoticeShown: false,
  pushEnabled: false,
  webhookEnabled: false,
  webhookUrl: '',
});

function normalizePort(value) {
  return Number.isInteger(value) && value >= MIN_PORT && value <= MAX_PORT ? value : DEFAULT_PORT;
}

// A private IPv4 address (10/8, 172.16/12, 192.168/16) or null. The listener
// re-checks the address against the live interface table before it binds.
function normalizeLanInterface(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value.trim());
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  if (octets.some((octet) => octet > 255)) return null;
  const [a, b] = octets;
  const isPrivate = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  return isPrivate ? octets.join('.') : null;
}

function parseUrl(value, maxLength) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > maxLength) return null;
  let url;
  try { url = new URL(text); } catch { return null; }
  if (url.username || url.password || !url.hostname) return null;
  return url;
}

// An https origin with no path, query or fragment, or ''.
function normalizeCustomHttpsOrigin(value) {
  const url = parseUrl(value, ORIGIN_MAX_LENGTH);
  if (!url || url.protocol !== 'https:') return '';
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) return '';
  return url.origin;
}

// An http(s) URL without credentials, or ''. Whether a plain-http or private
// address is acceptable is decided where the webhook is sent, not here.
function normalizeWebhookUrl(value) {
  const url = parseUrl(value, WEBHOOK_URL_MAX_LENGTH);
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:') || url.hash) return '';
  return url.href;
}

function normalizeRemoteControl(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    enabled: source.enabled === true,
    port: normalizePort(source.port),
    allowLan: source.allowLan === true,
    lanInterface: normalizeLanInterface(source.lanInterface),
    customHttpsOrigin: normalizeCustomHttpsOrigin(source.customHttpsOrigin),
    keepInTray: source.keepInTray === true,
    trayNoticeShown: source.trayNoticeShown === true,
    pushEnabled: source.pushEnabled === true,
    webhookEnabled: source.webhookEnabled === true,
    webhookUrl: normalizeWebhookUrl(source.webhookUrl),
  };
}

module.exports = {
  DEFAULT_PORT,
  MIN_PORT,
  MAX_PORT,
  WEBHOOK_URL_MAX_LENGTH,
  DEFAULT_REMOTE_CONTROL,
  normalizeRemoteControl,
  normalizeLanInterface,
  normalizeCustomHttpsOrigin,
  normalizeWebhookUrl,
};
