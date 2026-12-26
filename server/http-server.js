'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createRequestSecurity } = require('./request-security');
const { ERROR_CODES, hostFailure } = require('./api-contract');
const { DEFAULT_RESOURCE_LIMITS, canonicalIp } = require('./config');
const { addressRateKey } = require('./browser-access-policy');
const { requireBoundedInteger } = require('./resource-limits');
const { SUPPORTED_TAGS } = require('../shared/i18n-utils');
const { singleOwnerActor } = require('./team/authorize');
const { createSingleOwnerGuard } = require('./team/route-guard');
const { STATIC_INVALID, createOnDemandStaticFiles, readBodyBytes, readStaticFile } = require('../services/host/http-primitives');

const RESPONSE_WRITE_TIMEOUT_MS = 60_000;
// JB-247: the unauthenticated phase that can hold a request slot is the login body read. At most 4 such requests per
// client address (a household or one NAT; logins are rare) and under half of all slots overall, and the body has 15 s
// (the headers deadline) instead of the 120 s an authenticated request keeps. Authenticated routes are unchanged.
const UNAUTHENTICATED_PER_ADDRESS = 4;
const UNAUTHENTICATED_BODY_TIMEOUT_MS = 15_000;
// A login body is at most 4 KiB: a client that has not sent it in 5 s gives its slot back, so a few slow
// connections hold the shared unauthenticated slots for seconds, not the full body timeout (JB-277).
const LOGIN_BODY_TIMEOUT_MS = 5_000;
const FORWARDED_ENTRIES_MAX = 64;

const STATIC_FILES = Object.freeze({
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
});
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self'; frame-src 'self' blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

function headers(response, requestId) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy', CSP);
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  response.setHeader('X-Request-Id', requestId);
}

function json(response, status, value) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

const HTTP_STATUS = Object.freeze({ invalid: 400, unauthorized: 401, forbidden: 403,
  conflict: 409, limit: 429, persistence: 503, unavailable: 503 });
const STATUS_BY_CODE = Object.fromEntries(Object.entries(ERROR_CODES)
  .map(([kind, code]) => [code, HTTP_STATUS[kind]]));

function failure(response, kind, reason, requestId) {
  sendHostFailure(response, hostFailure(kind, reason, requestId), requestId);
}

function sendHostFailure(response, result, requestId) {
  const error = result?.error || {};
  const kind = Object.keys(ERROR_CODES).find((key) => ERROR_CODES[key] === error.code) || 'unavailable';
  const envelope = hostFailure(kind, error.reason || 'host_unavailable', requestId, error.retryable === true);
  if (Number.isSafeInteger(error.limit_bytes) && Number.isSafeInteger(error.actual_bytes)) {
    envelope.error.limit_bytes = error.limit_bytes;
    envelope.error.actual_bytes = error.actual_bytes;
  }
  json(response, HTTP_STATUS[kind] || 503, envelope);
}

function authFailure(response, result, requestId) {
  const code = String(result?.code || '');
  const kind = /ORIGIN|HOST|CSRF/.test(code) ? 'forbidden'
    : /RATE|BUSY|LARGE/.test(code) ? 'limit'
      : /UNAVAILABLE|STORE/.test(code) ? 'unavailable' : 'unauthorized';
  failure(response, kind, kind === 'unavailable' ? 'authentication_unavailable' : 'authentication_failed', requestId);
}

async function readJson(request, security, maximum = security.maxBodyBytes) {
  if (String(request.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw new Error('json_required');
  }
  const body = await readBodyBytes(request, maximum, {
    onTooLarge: () => new Error('body_limit'),
  });
  const parsed = security.parseJsonBody(body);
  if (!parsed.ok) throw new Error('invalid_json');
  return { body, value: parsed.value };
}

function requireBodyless(request) {
  const declared = request.headers['content-length'];
  const transferEncoding = request.headers['transfer-encoding'];
  if ((declared !== undefined && declared !== '0') || transferEncoding !== undefined) {
    throw new Error('unexpected_body');
  }
}

// JB-246: the login limiter's key. The socket peer unless it is one of the configured trusted proxies; then the
// right-most X-Forwarded-For entry that is not itself a trusted proxy. An entry that is not an IP literal ends the
// walk (nothing left of it can be believed), so the peer keys the request.
function clientAddress(request, trusted) {
  const peer = request.socket?.remoteAddress || 'unknown';
  if (!trusted.size || !trusted.has(canonicalIp(peer))) return peer;
  const forwarded = request.headers['x-forwarded-for'];
  if (typeof forwarded !== 'string') return peer;
  const entries = forwarded.split(',').slice(-FORWARDED_ENTRIES_MAX);
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const address = canonicalIp(entries[index]);
    if (address === null) return peer;
    if (!trusted.has(address)) return address;
  }
  return peer;
}

async function readJsonWithin(request, security, maximum, timeoutMs) {
  let timer;
  const expired = new Promise((_resolve, reject) => {
    timer = setTimeout(() => { request.destroy(); reject(new Error('body_timeout')); }, timeoutMs);
    timer.unref();
  });
  try { return await Promise.race([readJson(request, security, maximum), expired]); } finally { clearTimeout(timer); }
}

function publicAuth(result) {
  return { ok: true, csrf_token: result.csrfToken,
    session: { id: result.session.id, created_at: result.session.createdAt,
      last_seen_at: result.session.lastSeenAt, expires_at: result.session.expiresAt } };
}

function readStaticAssets(staticRoot) {
  const root = path.resolve(staticRoot);
  const assets = new Map();
  for (const [url, [name, contentType]] of Object.entries(STATIC_FILES)) {
    const body = readStaticFile(fs, root, [name], 8 * 1024 * 1024);
    if (!body || body === STATIC_INVALID) throw new Error('invalid_browser_build');
    assets.set(url, { contentType, body });
  }
  return assets;
}

// The locale catalogs are read on demand behind a small cache: all 20 held in memory cost about 26 MB.
function openLocaleCatalog(staticRoot) {
  const catalog = createOnDemandStaticFiles({ fsImpl: fs, root: path.resolve(staticRoot), directory: 'locales',
    extension: '.json', names: new Set([...SUPPORTED_TAGS, 'qps-ploc']),
    contentType: 'application/json; charset=utf-8', maxBytes: 2 * 1024 * 1024, capacity: 4 });
  if (!catalog.ok) throw new Error('invalid_browser_build');
  return catalog;
}

// Attaches an authorized client's event stream; a client's newer stream replaces its older one.
// `streams` is the caller's map of open streams by client id, which the caller closes on stop.
// `identity` (optional, from the caller) is the subscription's member identity; see EventStream.
function openEventStream({
  request, response, requestId, deviceId, clientId, clientToken, authorized, clients, events, streams, identity,
}) {
  const detachClient = clients.attach(clientId, clientToken, deviceId);
  if (!detachClient) { failure(response, 'forbidden', 'client_required', requestId); return; }
  const previous = streams.get(clientId);
  if (previous) { previous.unsubscribe(); previous.response.destroy(); }
  const resume = /^([A-Za-z0-9_-]{1,128}):(\d{1,16})$/.exec(request.headers['last-event-id'] || '');
  const unsubscribe = events.subscribe({ response, deviceId, authorized, identity,
    bootEpoch: resume?.[1], cursor: resume ? Number(resume[2]) : -1,
    onAdmit: () => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive',
        'X-Accel-Buffering': 'no' });
      response.flushHeaders();
    },
    onReject: (kind) => failure(response, kind, 'events_admission_failed', requestId),
  });
  if (!unsubscribe) { detachClient(); return; }
  const entry = { response, unsubscribe, detachClient };
  streams.set(clientId, entry);
  response.once('close', () => {
    unsubscribe();
    detachClient();
    if (streams.get(clientId) === entry) streams.delete(clientId);
  });
}

function retainResponseAdmission(response, release, writeTimeoutMs) {
  // Admission is released once, after BOTH the handler returned and the response
  // settled: a client disconnect must not admit new work while a handler runs.
  let responseSettled = false;
  let dispatchDone = false;
  let released = false;
  let deadline;
  const maybeRelease = () => {
    if (released || !responseSettled || !dispatchDone) return;
    released = true;
    release();
  };
  const settle = () => {
    if (responseSettled) return;
    responseSettled = true;
    clearTimeout(deadline);
    response.off('finish', settle);
    response.off('close', settle);
    maybeRelease();
  };
  response.once('finish', settle);
  response.once('close', settle);
  return () => {
    dispatchDone = true;
    // Admitted SSE retains its existing independent subscriber lifecycle.
    if (response.getHeader('Content-Type') === 'text/event-stream') { settle(); maybeRelease(); return; }
    if (responseSettled) { maybeRelease(); return; }
    // An idle deadline: a slow client that keeps draining bytes is not cut off.
    let written = response.socket?.bytesWritten ?? 0;
    const check = () => {
      const now = response.socket?.bytesWritten ?? 0;
      if (now === written) { response.destroy(); return; }
      written = now;
      deadline = setTimeout(check, writeTimeoutMs);
      deadline.unref();
    };
    deadline = setTimeout(check, writeTimeoutMs);
    deadline.unref();
  };
}

function createHttpServer({ canonicalOrigin, staticRoot, auth, clients, events, router,
  bootEpoch, isReady = () => true, logger = () => {}, assetRoutes = null,
  resourceLimits = DEFAULT_RESOURCE_LIMITS, browserAccessMode = 'private_https',
  executionStatus = () => false, trustedProxyAddresses = [] }) {
  const limits = { ...DEFAULT_RESOURCE_LIMITS, ...resourceLimits };
  const writeTimeoutMs = requireBoundedInteger(limits.responseWriteTimeoutMs ?? RESPONSE_WRITE_TIMEOUT_MS,
    RESPONSE_WRITE_TIMEOUT_MS);
  const security = createRequestSecurity({ canonicalOrigin, browserAccessMode,
    maxBodyBytes: limits.maxBodyBytes });
  const assets = readStaticAssets(staticRoot);
  const catalog = openLocaleCatalog(staticRoot);
  const streams = new Map();
  const trusted = new Set(trustedProxyAddresses.map((address) => canonicalIp(address)).filter(Boolean));
  const perAddressLimit = limits.maxUnauthenticatedPerAddress ?? UNAUTHENTICATED_PER_ADDRESS;
  const unauthenticatedLimit = Math.max(1, Math.floor(limits.maxConcurrentRequests / 2));
  const bodyTimeoutMs = Math.min(limits.unauthenticatedBodyTimeoutMs ?? UNAUTHENTICATED_BODY_TIMEOUT_MS,
    limits.requestTimeoutMs);
  const unauthenticated = new Map();
  let unauthenticatedTotal = 0;
  let active = 0;
  let disposed = false;

  function log(level, event, requestId) {
    try { logger(level, event, { request_id: requestId }); } catch { /* logging cannot change authority */ }
  }

  async function dispatch(request, response) {
    const requestId = randomUUID();
    headers(response, requestId);
    if (disposed || active >= limits.maxConcurrentRequests) { failure(response, 'limit', 'request_capacity', requestId); return; }
    active += 1;
    const dispatchReturned = retainResponseAdmission(response, () => { active -= 1; }, writeTimeoutMs);
    try {
      const checked = security.validateHostAndOrigin(request.headers, request);
      if (!checked.ok) { authFailure(response, checked, requestId); return; }
      if (!request.url.startsWith('/') || request.url.startsWith('//') || request.url.length > 2048) {
        failure(response, 'invalid', 'invalid_route', requestId); return;
      }
      const url = new URL(request.url, canonicalOrigin);
      if (url.search) { failure(response, 'invalid', 'query_not_supported', requestId); return; }
      const route = `${request.method} ${url.pathname}`;
      const asset = request.method === 'GET' ? assets.get(url.pathname) || catalog.get(url.pathname) : null;
      if (asset) {
        response.writeHead(200, { 'Content-Type': asset.contentType });
        response.end(asset.body); return;
      }
      if (route === 'GET /healthz') { json(response, 200, { alive: true }); return; }
      if (route === 'GET /readyz') { const ready = isReady(); json(response, ready ? 200 : 503, { ready }); return; }
      if (route === 'POST /api/v1/auth/login') {
        const rateKey = addressRateKey(clientAddress(request, trusted));
        const held = unauthenticated.get(rateKey) || 0;
        if (held >= perAddressLimit || unauthenticatedTotal >= unauthenticatedLimit) {
          failure(response, 'limit', 'request_capacity', requestId); return;
        }
        unauthenticated.set(rateKey, held + 1);
        unauthenticatedTotal += 1;
        try {
          const { body } = await readJsonWithin(request, security, 4096, Math.min(bodyTimeoutMs, LOGIN_BODY_TIMEOUT_MS));
          const result = await security.login(auth, { method: request.method, headers: request.headers, body, rateKey });
          if (!result.ok) { authFailure(response, result, requestId); return; }
          response.setHeader('Set-Cookie', result.setCookie);
          json(response, 200, publicAuth(result)); return;
        } finally {
          unauthenticatedTotal -= 1;
          if ((unauthenticated.get(rateKey) || 0) <= 1) unauthenticated.delete(rateKey);
          else unauthenticated.set(rateKey, unauthenticated.get(rateKey) - 1);
        }
      }
      if (route === 'GET /api/v1/bootstrap') {
        const result = await security.bootstrap(auth, request);
        if (!result.ok) { authFailure(response, result, requestId); return; }
        let execution = false;
        try { execution = executionStatus() === true; } catch (_error) { /* fail closed */ }
        json(response, 200, { ...publicAuth(result), api_version: 1, boot_epoch: bootEpoch,
          ready: isReady(), tools: { execution } }); return;
      }
      if (route === 'POST /api/v1/auth/logout') {
        requireBodyless(request);
        const result = await security.logout(auth, request);
        if (!result.ok) { authFailure(response, result, requestId); return; }
        response.setHeader('Set-Cookie', result.clearCookie);
        json(response, 200, { ok: true }); return;
      }
      const identity = request.method === 'GET'
        ? await security.authenticateCookie(auth, request)
        : await security.authorizeMutation(auth, request);
      if (!identity.ok) { authFailure(response, identity, requestId); return; }
      const deviceId = identity.session.id;
      const isAuthenticated = () => !disposed && auth.isSessionActive(deviceId);
      if (!isAuthenticated()) { failure(response, 'unauthorized', 'session_expired', requestId); return; }
      if (route === 'GET /api/v1/auth/sessions') {
        const result = auth.listSessions();
        if (!result.ok) { authFailure(response, result, requestId); return; }
        json(response, 200, { ok: true, sessions: result.sessions.map((session) => ({
          id: session.id, created_at: session.createdAt, last_seen_at: session.lastSeenAt,
          expires_at: session.expiresAt, current: session.id === deviceId,
        })) }); return;
      }
      if (route === 'POST /api/v1/auth/revoke') {
        const { value } = await readJson(request, security, 4096);
        if (!value || Object.keys(value).length !== 1 || typeof value.session_id !== 'string'
          || !/^[A-Za-z0-9_-]{1,128}$/.test(value.session_id)) {
          failure(response, 'invalid', 'invalid_session_reference', requestId); return;
        }
        if (!isAuthenticated()) { failure(response, 'unauthorized', 'session_expired', requestId); return; }
        const result = await auth.revokeSession(value.session_id);
        if (!result.ok) { authFailure(response, result, requestId); return; }
        json(response, 200, { ok: true, revoked: result.revoked }); return;
      }
      if (route === 'POST /api/v1/clients') {
        requireBodyless(request);
        const client = clients.register(deviceId);
        if (!client) { failure(response, 'limit', 'client_capacity', requestId); return; }
        json(response, 200, { ok: true, ...client }); return;
      }
      if (route === 'POST /api/v1/commands') {
        const { value } = await readJson(request, security);
        const result = await router.dispatch(value, { deviceId,
          clientToken: request.headers['x-client-token'], isAuthenticated });
        if (!isAuthenticated()) { failure(response, 'unauthorized', 'session_expired', requestId); return; }
        if (Buffer.byteLength(JSON.stringify(result)) > limits.maxResponseBytes) {
          failure(response, 'limit', 'response_limit', requestId); return;
        }
        json(response, result.ok ? 200 : STATUS_BY_CODE[result.error?.code] || 503, result); return;
      }
      const clientId = request.headers['x-client-id'];
      const clientToken = request.headers['x-client-token'];
      const authorized = () => isAuthenticated() && clients.authorize(clientId, clientToken, deviceId);
      if (!authorized()) { failure(response, 'forbidden', 'client_required', requestId); return; }
      if (route === 'GET /api/v1/events') {
        openEventStream({ request, response, requestId, deviceId, clientId, clientToken, authorized,
          clients, events, streams });
        return;
      }
      // Hosted mode has one owner: the constant actor goes through the same guard a team host uses.
      if (assetRoutes && await assetRoutes({ request, response, pathname: url.pathname,
        deviceId, clientId, authorized, security, requestId, actor: singleOwnerActor(deviceId),
        guard: createSingleOwnerGuard(deviceId, requestId) })) return;
      json(response, 404, hostFailure('invalid', 'route_not_found', requestId));
    } catch (error) {
      log('WARN', 'host.request_rejected', requestId);
      if (response.headersSent) response.destroy();
      else failure(response, ['json_required', 'invalid_json', 'body_limit', 'unexpected_body', 'body_timeout'].includes(error.message)
        ? 'invalid' : 'unavailable', 'request_failed', requestId);
    } finally { dispatchReturned(); }
  }

  const server = http.createServer({ maxHeaderSize: limits.maxHeaderBytes, requestTimeout: limits.requestTimeoutMs,
    headersTimeout: Math.min(15_000, limits.requestTimeoutMs), keepAliveTimeout: 5_000 }, (request, response) => { void dispatch(request, response); });
  server.maxRequestsPerSocket = 1000;
  const heartbeat = setInterval(() => events.heartbeat(), 5000);
  heartbeat.unref();
  server.once('close', () => clearInterval(heartbeat));
  const close = async () => {
    if (disposed) return;
    disposed = true;
    clearInterval(heartbeat);
    for (const { response, unsubscribe, detachClient } of streams.values()) {
      unsubscribe(); detachClient(); response.destroy();
    }
    streams.clear();
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => {
      if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error); else resolve();
    }));
  };
  return { server, close };
}

module.exports = {
  createHttpServer, readJson, json, requireBodyless, sendHostFailure,
  headers, retainResponseAdmission, failure, openEventStream, STATUS_BY_CODE, RESPONSE_WRITE_TIMEOUT_MS,
};
