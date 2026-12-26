'use strict';

// Opt-in, metadata-only alerts for Desktop Remote Control (row 229): Web Push
// (RFC 8291) to a paired phone and an optional webhook. A notification says
// that something waits; each body is built here from a closed list of
// fields and is never a copy of what the caller passed in. The webhook body
// has fewer fields than the encrypted push.
//
// Two outbound surfaces, both fail closed:
//  - Web Push goes only to the push services' own hosts.
//  - The webhook URL is re-checked on every send, and every address the name
//    resolves to must be one a metadata-reading attacker could not abuse.
// Neither follows a redirect, and every request has a timeout and can be
// aborted at once (Force local, stop, quit).
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const nodeDns = require('node:dns');
const { REMOTE_LIMITS } = require('./remote-limits');
const { readyRemoteStore } = require('./remote-device-store');
const { remoteError } = require('./remote-errors');
const { SESSION_ID_RE } = require('./remote-session-access');
const {
  PAYLOAD_MAX_BYTES, encryptPayload, generateVapidKeys, parseSubscriptionKeys, vapidAuthorization,
} = require('./remote-push-crypto');

const VAPID_KEY = 'remote_control:v2:vapid';
const TOKEN_KEY = 'remote_control:v2:webhook_token';
const EVENTS = Object.freeze(['approval_waiting', 'run_finished', 'team_mention', 'test']);
const SURFACES = Object.freeze(['personal', 'team']);
const TOKEN_RE = /^[\x21-\x7E]{1,256}$/;
const PUSH_HOSTS = new Set(['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com']);
const PUSH_HOST_SUFFIXES = ['.push.services.mozilla.com', '.push.apple.com', '.notify.windows.com'];
const GONE_STATUSES = new Set([404, 410]);

function isAllowedPushEndpoint(value) {
  if (typeof value !== 'string' || !value || value.length > REMOTE_LIMITS.PUSH_ENDPOINT_MAX) return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  if (url.port && url.port !== '443') return false;
  const host = url.hostname;
  return PUSH_HOSTS.has(host) || PUSH_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function ipv4Octets(text) {
  return net.isIPv4(text) ? text.split('.').map(Number) : null;
}

function isPrivateOrTailscaleV4([a, b]) {
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

// Loopback, 0/8 (unspecified), link-local (the cloud metadata range), and
// 224/4 up (multicast, reserved, broadcast).
function blockedV4([a, b]) {
  return a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224;
}

// Eight 16-bit groups, or null. An embedded dotted ending becomes two groups.
function ipv6Groups(text) {
  let rest = text.split('%')[0].toLowerCase();
  if (!net.isIPv6(rest)) return null;
  const lastColon = rest.lastIndexOf(':');
  const tail = rest.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = ipv4Octets(tail);
    if (!v4) return null;
    rest = `${rest.slice(0, lastColon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  let groups;
  if (rest.includes('::')) {
    const [left, right] = rest.split('::');
    const head = left ? left.split(':') : [];
    const end = right ? right.split(':') : [];
    groups = [...head, ...new Array(8 - head.length - end.length).fill('0'), ...end];
  } else {
    groups = rest.split(':');
  }
  const parsed = groups.map((group) => parseInt(group, 16));
  return parsed.length === 8 && parsed.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? parsed : null;
}

function embeddedV4(groups) {
  return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255];
}

// 10/8, 172.16/12, 192.168/16, Tailscale's 100.64/10 and fd7a:115c:a1e0::/48 (Tailscale's IPv6), including an IPv4
// carried in an IPv4-mapped IPv6 address. Loopback is not in the list, as it is blocked above.
function isPrivateOrTailscaleAddress(address) {
  if (typeof address !== 'string') return false;
  const v4 = ipv4Octets(address);
  if (v4) return isPrivateOrTailscaleV4(v4);
  const groups = ipv6Groups(address);
  if (!groups) return false;
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) return isPrivateOrTailscaleV4(embeddedV4(groups));
  return groups[0] === 0xfd7a && groups[1] === 0x115c && groups[2] === 0xa1e0;
}

// True when a request must not go to this address. An address that does not
// parse is refused as well.
function isBlockedAddress(address) {
  if (typeof address !== 'string') return true;
  const v4 = ipv4Octets(address);
  if (v4) return blockedV4(v4);
  const groups = ipv6Groups(address);
  if (!groups) return true;
  const zeroHead = groups.slice(0, 5).every((group) => group === 0);
  if (zeroHead && groups[5] === 0xffff) return blockedV4(embeddedV4(groups));
  // ::/96 holds the unspecified and loopback addresses and the retired
  // IPv4-compatible form.
  if (zeroHead && groups[5] === 0) return true;
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) {
    return blockedV4(embeddedV4(groups));
  }
  // 6to4 (2002::/16) carries an IPv4 in groups 1 and 2.
  if (groups[0] === 0x2002) return blockedV4([groups[1] >> 8, groups[1] & 255, groups[2] >> 8, groups[2] & 255]);
  // Teredo (2001:0::/32) carries the server IPv4 in groups 2 and 3 and the client IPv4, inverted, in 6 and 7.
  if (groups[0] === 0x2001 && groups[1] === 0) {
    const client = embeddedV4([0, 0, 0, 0, 0, 0, groups[6] ^ 0xffff, groups[7] ^ 0xffff]);
    return blockedV4([groups[2] >> 8, groups[2] & 255, groups[3] >> 8, groups[3] & 255]) || blockedV4(client);
  }
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  return (groups[0] & 0xff00) === 0xff00;
}

// The URL pieces a webhook send needs, or null when the URL is not allowed
// in form. `literal` is set when the host is an IP address and needs no lookup;
// `plain` when the address is http, which the send allows only to private or Tailscale addresses.
function parseWebhookUrl(value) {
  if (typeof value !== 'string' || !value || value.length > REMOTE_LIMITS.WEBHOOK_URL_MAX) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) return null;
  const literal = net.isIP(host) !== 0;
  if (url.protocol === 'http:') {
    const v4 = ipv4Octets(host);
    const allowed = v4 ? isPrivateOrTailscaleV4(v4) : (!literal && host.endsWith('.ts.net'));
    if (!allowed) return null;
  }
  return { href: url.href, host, literal, plain: url.protocol === 'http:' };
}

function clampCount(value) {
  const number = Math.floor(Number(value));
  if (!Number.isFinite(number)) return 1;
  return Math.min(Math.max(number, 1), 99);
}

// The encrypted push: what every alert says, plus the chat that finished and the number waiting when the caller has them.
function buildPushBody(input, timestamp) {
  const body = {
    event: input.event, count: clampCount(input.count), surface: input.surface, timestamp,
  };
  if (typeof input.session_id === 'string' && SESSION_ID_RE.test(input.session_id)) body.session_id = input.session_id;
  if (Number.isSafeInteger(input.waiting) && input.waiting > 0) body.waiting = clampCount(input.waiting);
  return JSON.stringify(body);
}

// The owner's own service reads this in clear, so it gets these four fields and never more.
function buildWebhookBody(input, timestamp) {
  return JSON.stringify({
    event: input.event, count: clampCount(input.count), surface: input.surface, timestamp,
  });
}

// Rejects when the signal fires, so a lookup or fetch that ignores abort
// still ends.
function abortable(promise, signal) {
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

// One POST to `url` that connects to exactly `address` (already checked), keeping the URL's name as the
// Host header and the TLS server name, so a second lookup cannot send it elsewhere. It follows no
// redirect, reads no response body, and ends when `signal` aborts.
function pinnedPost({
  url, address, family, headers, body, signal,
}) {
  const target = new URL(url);
  const transport = target.protocol === 'https:' ? https : http;
  const payload = Buffer.from(String(body), 'utf8');
  return new Promise((resolve, reject) => {
    const request = transport.request(target, {
      method: 'POST',
      headers: { ...headers, 'Content-Length': payload.length },
      signal,
      lookup: (_host, options, callback) => {
        if (options && options.all) callback(null, [{ address, family }]);
        else callback(null, address, family);
      },
    }, (response) => {
      const status = response.statusCode;
      response.destroy();
      resolve(Number(status));
    });
    request.on('error', reject);
    request.end(payload);
  });
}

function createRemotePush({
  getSecureStore,
  deviceStore,
  getConfig,
  isHeld = () => false,
  fetchImpl = globalThis.fetch,
  lookup = nodeDns.promises.lookup,
  webhookPost = pinnedPost,
  now = Date.now,
  subject = 'https://github.com/SaltyPretz3l/jenny',
} = {}) {
  if (typeof getSecureStore !== 'function') throw new TypeError('remote push needs getSecureStore');
  if (!deviceStore || typeof deviceStore.listPushSubscriptions !== 'function') {
    throw new TypeError('remote push needs deviceStore');
  }
  if (typeof getConfig !== 'function') throw new TypeError('remote push needs getConfig');
  const inflight = new Set();

  const readyStore = () => readyRemoteStore(getSecureStore);

  function storeCall(fn) {
    try { return fn(readyStore()); } catch (err) {
      if (err && err.name === 'RemoteError') throw err;
      throw remoteError('not_reachable', 'secure_store');
    }
  }

  function readConfig() {
    let config;
    try { config = getConfig(); } catch { config = null; }
    const safe = config && typeof config === 'object' ? config : {};
    return {
      pushEnabled: safe.pushEnabled === true,
      webhookEnabled: safe.webhookEnabled === true,
      webhookUrl: typeof safe.webhookUrl === 'string' ? safe.webhookUrl : '',
    };
  }

  function validVapid(value) {
    try {
      const point = Buffer.from(String(value.publicKey), 'base64url');
      const scalar = Buffer.from(String(value.privateKey), 'base64url');
      return point.length === 65 && point[0] === 4 && scalar.length === 32;
    } catch { return false; }
  }

  // Created on first use. A stored pair that no longer parses is replaced:
  // subscriptions made against the old key stop working, which is the safe
  // direction.
  function loadVapid() {
    return storeCall((store) => {
      let stored;
      try { stored = JSON.parse(store.get(VAPID_KEY)); } catch { stored = null; }
      if (stored && typeof stored === 'object' && validVapid(stored)) {
        return { publicKey: stored.publicKey, privateKey: stored.privateKey };
      }
      const keys = generateVapidKeys();
      store.set(VAPID_KEY, JSON.stringify({ publicKey: keys.publicKey, privateKey: keys.privateKey }));
      return keys;
    });
  }

  function getVapidPublicKey() {
    return loadVapid().publicKey;
  }

  function setWebhookToken(token) {
    tokenKnown = null;
    if (token === null) {
      storeCall((store) => store.delete(TOKEN_KEY));
      return;
    }
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw remoteError('invalid_request', 'bad_webhook_token');
    storeCall((store) => store.set(TOKEN_KEY, token));
  }

  // Asked on every state snapshot, so a successful read is remembered: each
  // read of the secure store decrypts the whole credentials file.
  let tokenKnown = null;
  function hasWebhookToken() {
    if (tokenKnown !== null) return tokenKnown;
    try { tokenKnown = Boolean(readyStore().get(TOKEN_KEY)); } catch { return false; }
    return tokenKnown;
  }

  function forgetKeys() {
    tokenKnown = null;
    storeCall((store) => {
      store.delete(VAPID_KEY);
      store.delete(TOKEN_KEY);
    });
  }

  function openRequest() {
    const controller = new AbortController();
    inflight.add(controller);
    const timer = setTimeout(() => controller.abort(), REMOTE_LIMITS.PUSH_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    return {
      signal: controller.signal,
      done() {
        clearTimeout(timer);
        inflight.delete(controller);
      },
    };
  }

  function abortAll() {
    for (const controller of [...inflight]) controller.abort();
    inflight.clear();
  }

  // The status code of a POST. The response body is never read: it is
  // cancelled at once, which is stricter than the byte cap.
  async function post(url, headers, body, signal) {
    const res = await abortable((async () => fetchImpl(url, {
      method: 'POST', headers, body, redirect: 'error', signal,
    }))(), signal);
    try {
      const pending = res && res.body && typeof res.body.cancel === 'function' ? res.body.cancel() : null;
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch { /* a body that cannot be cancelled is dropped with the response */ }
    return Number(res && res.status);
  }

  async function sendOnePush(sub, payload, vapid) {
    if (!isAllowedPushEndpoint(sub.endpoint)) return false;
    const request = openRequest();
    try {
      const body = encryptPayload({ payload, p256dh: sub.p256dh, auth: sub.auth });
      const status = await post(sub.endpoint, {
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: '3600',
        Urgency: 'high',
        Authorization: vapidAuthorization({
          endpoint: sub.endpoint, subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey, now,
        }),
      }, body, request.signal);
      if (GONE_STATUSES.has(status)) {
        try { deviceStore.setPushSubscription(sub.device_id, null); } catch { /* retried at the next send */ }
        return false;
      }
      return status >= 200 && status < 300;
    } catch {
      return false;
    } finally {
      request.done();
    }
  }

  async function sendPush(payloadText) {
    let subs;
    try { subs = deviceStore.listPushSubscriptions(); } catch { return 0; }
    if (!Array.isArray(subs) || subs.length === 0) return 0;
    const payload = Buffer.from(payloadText, 'utf8');
    if (payload.length > PAYLOAD_MAX_BYTES) return 0;
    let vapid;
    try { vapid = loadVapid(); } catch { return 0; }
    const results = await Promise.all(subs.map((sub) => sendOnePush(sub, payload, vapid)));
    return results.filter(Boolean).length;
  }

  // Every answer for the name, resolved once and all checked; the send tries them in order.
  async function resolveAll(target, signal) {
    if (target.literal) return [{ address: target.host, family: net.isIP(target.host) }];
    const answers = await abortable(Promise.resolve(lookup(target.host, { all: true })), signal);
    return Array.isArray(answers)
      ? answers.map((entry) => ({ address: entry && entry.address, family: net.isIP(String(entry && entry.address).split('%')[0]) }))
      : [];
  }

  async function sendWebhook(config, payloadText, event) {
    const target = parseWebhookUrl(config.webhookUrl);
    if (!target) return false;
    const request = openRequest();
    try {
      const addresses = await resolveAll(target, request.signal);
      if (addresses.length === 0 || addresses.some((entry) => isBlockedAddress(entry.address))) return false;
      // The bearer token crosses a plain-http hop in clear text: a name that resolves anywhere public never gets it.
      if (target.plain && !addresses.every((entry) => isPrivateOrTailscaleAddress(entry.address))) return false;
      const headers = {
        'Content-Type': 'application/json',
        Title: 'Jenny',
        Priority: event === 'approval_waiting' ? 'high' : 'default',
      };
      const token = storeCall((store) => store.get(TOKEN_KEY));
      if (token) headers.Authorization = `Bearer ${token}`;
      // A connect error moves on to the next checked address (a dual-stack name whose IPv6 does not route), inside
      // the one timeout; a server that answered, whatever it said, is the answer.
      for (const pinned of addresses) {
        try {
          const status = await abortable(Promise.resolve(webhookPost({
            url: target.href, address: pinned.address, family: pinned.family, headers, body: payloadText, signal: request.signal,
          })), request.signal);
          return status >= 200 && status < 300;
        } catch {
          if (request.signal.aborted) return false;
        }
      }
      return false;
    } catch {
      return false;
    } finally {
      request.done();
    }
  }

  async function notify(input) {
    const none = { push: 0, webhook: false };
    if (isHeld()) return none;
    const config = readConfig();
    if (!config.pushEnabled && !(config.webhookEnabled && config.webhookUrl)) return none;
    if (!input || typeof input !== 'object' || !EVENTS.includes(input.event) || !SURFACES.includes(input.surface)) return none;
    const timestamp = now();
    const [push, webhook] = await Promise.all([
      config.pushEnabled ? sendPush(buildPushBody(input, timestamp)) : 0,
      config.webhookEnabled && config.webhookUrl ? sendWebhook(config, buildWebhookBody(input, timestamp), input.event) : false,
    ]);
    return { push, webhook };
  }

  function sendTest() {
    return notify({ event: 'test', count: 1, surface: 'personal' });
  }

  const handlers = Object.freeze({
    'push.vapid_key': () => {
      if (!readConfig().pushEnabled) throw remoteError('invalid_request', 'push_off');
      return { public_key: getVapidPublicKey() };
    },
    'push.subscribe': (actor, params) => {
      const input = params && typeof params === 'object' ? params : {};
      const endpoint = typeof input.endpoint === 'string' ? input.endpoint : '';
      if (!isAllowedPushEndpoint(endpoint)) throw remoteError('invalid_request', 'bad_push_endpoint');
      if (!readConfig().pushEnabled) throw remoteError('invalid_request', 'push_off');
      const keys = input.keys && typeof input.keys === 'object' ? input.keys : {};
      if (typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') {
        throw remoteError('invalid_request', 'bad_push_keys');
      }
      try {
        parseSubscriptionKeys({ p256dh: keys.p256dh, auth: keys.auth });
      } catch {
        throw remoteError('invalid_request', 'bad_push_keys');
      }
      const stored = deviceStore.setPushSubscription(actor.device_id, {
        endpoint, p256dh: keys.p256dh, auth: keys.auth,
      });
      if (!stored) throw remoteError('not_found');
      return { subscribed: true };
    },
    'push.unsubscribe': (actor) => {
      deviceStore.setPushSubscription(actor.device_id, null);
      return { subscribed: false };
    },
  });

  return Object.freeze({
    getVapidPublicKey,
    notify,
    sendTest,
    setWebhookToken,
    hasWebhookToken,
    forgetKeys,
    abortAll,
    handlers,
  });
}

module.exports = {
  createRemotePush,
  isAllowedPushEndpoint,
  isBlockedAddress,
  parseWebhookUrl,
  pinnedPost,
};
