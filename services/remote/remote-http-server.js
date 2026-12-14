'use strict';

// The HTTP surface of Desktop Remote Control (row 229): the closed route table
// of plan section 4.2 and nothing else.
//
// - Two listeners at most: 127.0.0.1 (for Tailscale Serve or the owner's own
//   HTTPS reverse proxy) and one private LAN IPv4 address the owner chose.
//   Never 0.0.0.0.
// - Every request must name a Host from the caller's exact origin table for the
//   listener it arrived on (DNS rebinding answers 421). Every API call that
//   carries an Origin must carry the same origin; a write must carry one.
// - A device is its session cookie, bound to the origin it was paired on. A
//   write also needs the CSRF header derived from that session.
// - Static files come from a memory map built at start; no request path ever
//   reaches the file system.
// - Sockets are tracked by device and origin, so stop, revoke, sign-out, Forget All and a dropped origin sever them at once.
//
// This module owns no policy: the command router, the pairing service, the
// asset store and the event bus are handed in.
const http = require('node:http');
const net = require('node:net');
const { REMOTE_LIMITS, createSlidingWindowLimiter } = require('./remote-limits');
const { remoteError, toWireError } = require('./remote-errors');
const { parsePairRequest } = require('./remote-contracts');
const { createDeviceActor, transportCapabilities } = require('./remote-policy');
const { csrfMatches } = require('./remote-device-store');
const { assertBindableAddress, isPrivateIpv4 } = require('./remote-lan-bind');
const { readBodyBytes } = require('../host/http-primitives');

const LOOPBACK = '127.0.0.1';
const API = REMOTE_LIMITS.API_PREFIX;
const COOKIE_HTTPS = '__Host-jenny-remote';
const COOKIE_HTTP = 'jenny-remote';
const CSRF_HEADER = 'x-jenny-csrf';
// Read on the Tailscale Serve entry only: Serve adds the tailnet client's address here (UNVERIFIED against its
// source; absent means loopback). A custom HTTPS origin's proxy may pass a client's header through, so it is never read there (D3).
const FORWARDED_FOR_HEADER = 'x-forwarded-for';
const FORWARDED_FOR_MAX = 256;
const PAIR_BODY_MAX_BYTES = 4 * 1024;
const COOKIE_HEADER_MAX = 4096;
const HOST_MAX = 255;
const MAX_CONNECTIONS = 64;
const ASSET_ID_RE = /^rasset_[a-f0-9]{32}$/;
const SESSION_ASSET_RE = /^\/sessions\/([A-Za-z0-9][A-Za-z0-9._:@-]{0,127})\/assets\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const UPLOAD_KINDS = Object.freeze({
  image: REMOTE_LIMITS.UPLOAD_IMAGE_MAX_BYTES,
  audio: REMOTE_LIMITS.UPLOAD_AUDIO_MAX_BYTES,
  file: REMOTE_LIMITS.UPLOAD_FILE_MAX_BYTES,
});
const CSP = [
  "default-src 'self'", "img-src 'self' blob: data:", "media-src 'self' blob:", "connect-src 'self'",
  "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ');
const INLINE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function baseHeaders() {
  return {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Content-Security-Policy': CSP,
  };
}

function header(request, name) {
  const value = request.headers[name];
  return typeof value === 'string' ? value : '';
}

// One cookie by exact name; a header that repeats the name is refused.
function readCookie(request, name) {
  const raw = header(request, 'cookie');
  if (!raw || raw.length > COOKIE_HEADER_MAX) return '';
  let found = '';
  let count = 0;
  for (const part of raw.split(';')) {
    const at = part.indexOf('=');
    if (at < 0 || part.slice(0, at).trim() !== name) continue;
    count += 1;
    found = part.slice(at + 1).trim();
  }
  return count === 1 && TOKEN_RE.test(found) ? found : '';
}

function cookieNameFor(entry) {
  return entry.origin.startsWith('https://') ? COOKIE_HTTPS : COOKIE_HTTP;
}

function sessionCookie(entry, token) {
  const secure = entry.origin.startsWith('https://');
  const maxAge = token ? Math.floor(REMOTE_LIMITS.SESSION_TTL_MS / 1000) : 0;
  return `${cookieNameFor(entry)}=${token || ''}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
}

function sendJson(response, status, body, extraHeaders) {
  if (response.headersSent || response.destroyed) return;
  const text = JSON.stringify(body);
  response.writeHead(status, {
    ...baseHeaders(),
    ...extraHeaders,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text, 'utf8'),
  });
  response.end(text);
}

function sendError(response, err, extraHeaders) {
  const wire = toWireError(err);
  sendJson(response, wire.status, wire.body, extraHeaders);
}

// Reads at most `limit` bytes. A body that declares or delivers more ends the
// connection: the rest is never read.
function readBody(request, limit) {
  return readBodyBytes(request, limit, {
    onTooLarge: () => remoteError('payload_too_large'),
    onError: () => remoteError('invalid_request', 'body'),
  });
}

function parseJsonBody(bytes) {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw remoteError('invalid_request', 'json');
  }
}

function isJsonRequest(request) {
  return /^application\/json(?:\s*;|$)/i.test(header(request, 'content-type'));
}

function decodeName(value) {
  if (!value || value.length > REMOTE_LIMITS.UPLOAD_NAME_MAX * 9) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}

// The client a pairing attempt is counted against, for the origin entry it came in on: the socket's
// address, except on loopback, where the peer is a local proxy. Behind Tailscale Serve the last hop of the
// forwarded address names the client (missing or not an address: the loopback address is the key); behind
// any other loopback origin every attempt shares one key per origin. The LAN listener never trusts a header.
function clientAddressOf(request, entry) {
  const direct = String(request.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  if (entry?.listener !== 'loopback' || (direct !== LOOPBACK && direct !== '::1')) return direct;
  if (entry.kind !== 'tailscale') return `origin:${entry.origin}`;
  const raw = header(request, FORWARDED_FOR_HEADER);
  if (!raw || raw.length > FORWARDED_FOR_MAX) return direct;
  const last = raw.split(',').pop().trim();
  return net.isIP(last) ? last : direct;
}

function declaredLength(request) {
  const declared = header(request, 'content-length');
  return /^\d{1,12}$/.test(declared) ? Number(declared) : undefined;
}

function createRemoteHttpServer({
  getOrigins,
  deviceStore,
  pairing,
  eventBus,
  dispatch,
  assets,
  getStaticAssets = () => null,
  getSessionInfo = () => ({}),
  isAdmitted = () => true,
  now = Date.now,
  createServer = http.createServer,
  onError = () => {},
} = {}) {
  if (typeof getOrigins !== 'function' || !deviceStore || !pairing || !eventBus
    || typeof dispatch !== 'function' || !assets || typeof assets.precheck !== 'function' || typeof assets.reserve !== 'function') {
    throw new TypeError('remote_http_server_dependencies');
  }
  const servers = new Map(); // listener -> http.Server
  const sockets = new Set();
  const deviceSockets = new Map(); // device id -> Set<socket>
  const originSockets = new Map(); // origin -> Set<socket>, recorded once a request's Host matched it
  // A socket carrying a pair request is not cut by the session it is replacing.
  const pairingSockets = new WeakSet();
  let heartbeat = null;
  let closing = false;
  const uploadLimiter = createSlidingWindowLimiter({
    now, max: REMOTE_LIMITS.UPLOAD_RATE_PER_MINUTE, maxKeys: REMOTE_LIMITS.MAX_DEVICES * 4, onFull: 'evict',
  });
  // Requests refused before their body was read: answered, then the connection is dropped.
  const unreadBodies = new WeakSet();

  function originEntry(request, listener) {
    const host = header(request, 'host').toLowerCase();
    if (!host || host.length > HOST_MAX) return null;
    let entries;
    try { entries = getOrigins(); } catch { entries = []; }
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (entry && entry.listener === listener && entry.host === host) return entry;
    }
    return null;
  }

  // An Origin, when present, must be this entry's origin. Browsers always send
  // one on a cross-origin request and on every POST.
  function originOk(request, entry, required) {
    const origin = header(request, 'origin');
    if (!origin) return !required;
    return origin === entry.origin;
  }

  function bindTo(map, key, socket) {
    if (!socket) return;
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    if (set.has(socket)) return;
    set.add(socket);
    socket.once('close', () => {
      set.delete(socket);
      if (set.size === 0 && map.get(key) === set) map.delete(key);
    });
  }

  function bindSocket(request, deviceId) {
    bindTo(deviceSockets, deviceId, request.socket);
  }

  // -> { actor, session, token } or throws unauthorized.
  function authenticate(request, entry) {
    const token = readCookie(request, cookieNameFor(entry));
    const session = token ? deviceStore.authenticate(token, entry.origin) : null;
    if (!session) throw remoteError('unauthorized');
    const actor = createDeviceActor({
      deviceId: session.deviceId,
      label: session.label,
      authKind: 'cookie',
      transport: entry.transport,
      sessionEpoch: session.epoch,
    });
    bindSocket(request, session.deviceId);
    return { actor, session, token };
  }

  // After an await: the device may have been revoked while the body arrived.
  function assertStillPaired(actor) {
    if (typeof deviceStore.isEpochCurrent === 'function'
      && !deviceStore.isEpochCurrent(actor.device_id, actor.session_epoch)) throw remoteError('unauthorized');
  }

  function requireWrite(request, entry) {
    if (!originOk(request, entry, true)) throw remoteError('unauthorized', 'origin');
    const auth = authenticate(request, entry);
    if (!csrfMatches(auth.token, header(request, CSRF_HEADER))) throw remoteError('unauthorized', 'csrf');
    return auth;
  }

  function sessionBody(actor, session) {
    let info;
    try { info = getSessionInfo(actor) || {}; } catch { info = {}; }
    return {
      ok: true,
      csrf_token: session.csrfToken,
      device: { device_id: actor.device_id, label: actor.label },
      boot_epoch: eventBus.bootEpoch,
      capabilities: { ...transportCapabilities(actor), ...info },
    };
  }

  async function handlePair(request, response, entry) {
    if (!originOk(request, entry, true)) throw remoteError('unauthorized', 'origin');
    if (!isJsonRequest(request)) throw remoteError('invalid_request', 'content_type');
    const body = parseJsonBody(await readBody(request, PAIR_BODY_MAX_BYTES));
    const pairRequest = parsePairRequest(body);
    const proof = { origin: entry.origin, transport: entry.transport, remoteAddress: clientAddressOf(request, entry) };
    let paired;
    if (request.socket) pairingSockets.add(request.socket);
    try { paired = pairing.redeem(pairRequest, proof); } finally { pairingSockets.delete(request.socket); }
    const actor = createDeviceActor({
      deviceId: paired.device.device_id,
      label: paired.device.label,
      authKind: 'cookie',
      transport: entry.transport,
      sessionEpoch: paired.epoch,
    });
    bindSocket(request, actor.device_id);
    sendJson(response, 200, sessionBody(actor, { csrfToken: paired.csrfToken }), {
      'Set-Cookie': sessionCookie(entry, paired.token),
    });
  }

  function handleSession(request, response, entry) {
    if (!originOk(request, entry, false)) throw remoteError('unauthorized', 'origin');
    const { actor, session, token } = authenticate(request, entry);
    // The store slides the session's expiry forward on use; the cookie is sent
    // again here (the page asks on every load) so the browser's copy slides too.
    sendJson(response, 200, sessionBody(actor, session), { 'Set-Cookie': sessionCookie(entry, token) });
  }

  async function handleCommand(request, response, entry) {
    const { actor } = requireWrite(request, entry);
    if (!isJsonRequest(request)) throw remoteError('invalid_request', 'content_type');
    const body = parseJsonBody(await readBody(request, REMOTE_LIMITS.COMMAND_BODY_MAX_BYTES));
    assertStillPaired(actor);
    const result = await dispatch(actor, body);
    // A device that signed itself out loses its cookie with the answer, and
    // its session once the answer has left (ending it first would cut the reply).
    const signedOut = result?.data?.signed_out === true;
    if (signedOut) {
      // Once the answer has left, or at once if the phone already dropped the connection.
      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        try { deviceStore.signOut(actor.device_id, entry.origin); } catch { /* already gone */ }
      };
      if (response.destroyed || request.socket?.destroyed) end();
      else { response.once('finish', end); response.once('close', end); }
    }
    sendJson(response, 200, result, signedOut ? { 'Set-Cookie': sessionCookie(entry, '') } : undefined);
  }

  function handleEvents(request, response, entry) {
    if (!originOk(request, entry, false)) throw remoteError('unauthorized', 'origin');
    const { actor } = authenticate(request, entry);
    // Headers are set, not sent: a refused stream still answers typed JSON.
    for (const [name, value] of Object.entries(baseHeaders())) response.setHeader(name, value);
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('X-Accel-Buffering', 'no');
    response.statusCode = 200;
    request.socket?.setTimeout(0);
    const subscription = eventBus.subscribe({
      response,
      deviceId: actor.device_id,
      lastEventId: header(request, 'last-event-id'),
    });
    if (!subscription.ok) {
      for (const name of response.getHeaderNames()) response.removeHeader(name);
      throw remoteError(subscription.reason === 'limit' ? 'rate_limited' : 'not_reachable', 'streams');
    }
    if (!response.headersSent) response.flushHeaders();
  }

  // Everything the headers can settle is settled here, before one body byte is
  // read (R5.2): session, rate, kind, and a chat this phone may write to.
  function admitUpload(request, entry) {
    const { actor } = requireWrite(request, entry);
    if (!uploadLimiter.hit(actor.device_id)) throw remoteError('rate_limited');
    const kind = header(request, 'x-jenny-asset-kind');
    if (!Object.prototype.hasOwnProperty.call(UPLOAD_KINDS, kind)) throw remoteError('invalid_request', 'kind');
    const meta = {
      kind,
      name: decodeName(header(request, 'x-jenny-asset-name')),
      scope: header(request, 'x-jenny-asset-scope') || 'personal',
      targetId: header(request, 'x-jenny-asset-target'),
    };
    const size = declaredLength(request);
    assets.precheck(actor, meta, { size });
    // JB-012: the body's bytes count against the waiting-uploads cap while it is read.
    const release = assets.reserve(actor.device_id, kind, size);
    return { actor, kind, meta, release };
  }

  async function handleUpload(request, response, entry) {
    let admitted;
    try {
      admitted = admitUpload(request, entry);
    } catch (err) {
      unreadBodies.add(request);
      throw err;
    }
    const { actor, kind, meta, release } = admitted;
    // Given back once: when the upload ends, fails, or the phone drops the connection.
    response.once('close', release);
    try {
      const bytes = await readBody(request, UPLOAD_KINDS[kind]);
      if (bytes.length === 0) throw remoteError('invalid_request', 'empty');
      assertStillPaired(actor);
      const stored = await assets.upload(actor, meta, bytes);
      sendJson(response, 200, { ok: true, data: stored });
    } finally {
      release();
    }
  }

  async function handleAssetRead(request, response, entry, assetId) {
    if (!originOk(request, entry, false)) throw remoteError('unauthorized', 'origin');
    const { actor } = authenticate(request, entry);
    const found = await assets.read(actor, assetId);
    const inline = found.inline === true && INLINE_MIMES.has(found.mime);
    response.writeHead(200, {
      ...baseHeaders(),
      'Content-Type': inline ? found.mime : 'application/octet-stream',
      'Content-Length': found.bytes.length,
      'Content-Disposition': inline ? 'inline' : 'attachment',
    });
    response.end(found.bytes);
  }

  async function handleSessionAssetRead(request, response, entry, sessionId, attachmentId) {
    if (!originOk(request, entry, false)) throw remoteError('unauthorized', 'origin');
    const { actor } = authenticate(request, entry);
    if (typeof assets.readSessionImage !== 'function') throw remoteError('not_found');
    const found = await assets.readSessionImage(actor, sessionId, attachmentId);
    if (!found || found.inline !== true || !INLINE_MIMES.has(found.mime)) throw remoteError('not_found');
    response.writeHead(200, {
      ...baseHeaders(),
      'Content-Type': found.mime,
      'Content-Length': found.bytes.length,
      'Content-Disposition': 'inline',
    });
    response.end(found.bytes);
  }

  function serveStatic(response, pathname, headOnly) {
    let table;
    try { table = getStaticAssets(); } catch { table = null; }
    const asset = table && typeof table.get === 'function' ? table.get(pathname) : null;
    if (!asset) return false;
    response.writeHead(200, {
      ...baseHeaders(),
      'Content-Type': asset.contentType,
      'Content-Length': asset.body.length,
    });
    response.end(headOnly ? undefined : asset.body);
    return true;
  }

  async function route(request, response, listener) {
    if (closing || !isAdmitted()) throw remoteError('not_reachable');
    if (listener === 'lan' && !isPrivateIpv4(String(request.socket?.remoteAddress || '').replace(/^::ffff:/, ''))) {
      throw remoteError('unauthorized', 'address');
    }
    const entry = originEntry(request, listener);
    if (!entry) {
      // Unknown Host: nothing about the app is revealed, not even its shape.
      sendJson(response, 421, { ok: false });
      return;
    }
    bindTo(originSockets, entry.origin, request.socket);
    const method = request.method;
    const rawUrl = typeof request.url === 'string' ? request.url : '';
    const queryAt = rawUrl.indexOf('?');
    const pathname = queryAt < 0 ? rawUrl : rawUrl.slice(0, queryAt);
    if (rawUrl.length > 512 || !/^\/[A-Za-z0-9._/-]*$/.test(pathname) || pathname.includes('..') || pathname.includes('//')) {
      throw remoteError('not_found');
    }

    if (pathname.startsWith(`${API}/`)) {
      const sub = pathname.slice(API.length);
      if (sub === '/pair' && method === 'POST') return handlePair(request, response, entry);
      if (sub === '/session' && method === 'GET') return handleSession(request, response, entry);
      if (sub === '/command' && method === 'POST') return handleCommand(request, response, entry);
      if (sub === '/events' && method === 'GET') return handleEvents(request, response, entry);
      if (sub === '/assets/upload' && method === 'POST') return handleUpload(request, response, entry);
      if (sub.startsWith('/assets/') && method === 'GET') {
        const assetId = sub.slice('/assets/'.length);
        if (ASSET_ID_RE.test(assetId)) return handleAssetRead(request, response, entry, assetId);
      }
      if (method === 'GET' && sub.startsWith('/sessions/')) {
        const match = SESSION_ASSET_RE.exec(sub);
        if (match) return handleSessionAssetRead(request, response, entry, match[1], match[2]);
      }
      throw remoteError('not_found');
    }
    if ((method === 'GET' || method === 'HEAD') && serveStatic(response, pathname, method === 'HEAD')) return undefined;
    throw remoteError('not_found');
  }

  function onRequest(listener) {
    return (request, response) => {
      route(request, response, listener).catch((err) => {
        const tooLarge = (err && err.reason === 'payload_too_large') || unreadBodies.has(request);
        if (response.headersSent) {
          response.destroy();
          return;
        }
        // An oversized or refused body is never drained: answer, then drop the connection.
        sendError(response, err, tooLarge ? { Connection: 'close' } : undefined);
        if (tooLarge) request.socket?.destroySoon?.();
      });
    };
  }

  function track(socket) {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  }

  function listenOne(listener, address, port) {
    return new Promise((resolve, reject) => {
      const server = createServer(onRequest(listener));
      server.maxConnections = MAX_CONNECTIONS;
      server.maxHeadersCount = 64;
      server.headersTimeout = 10_000;
      server.requestTimeout = 120_000;
      server.keepAliveTimeout = 5_000;
      server.on('connection', track);
      server.on('clientError', (err, socket) => { socket.destroy(); });
      const fail = (err) => {
        reject(remoteError('not_reachable', err && err.code === 'EADDRINUSE' ? 'port_in_use' : 'bind_failed'));
      };
      server.once('error', fail);
      server.listen({ host: address, port, exclusive: true }, () => {
        server.off('error', fail);
        server.on('error', (err) => { try { onError(err); } catch { /* reporting only */ } });
        servers.set(listener, server);
        resolve(server.address());
      });
    });
  }

  // Binds loopback, and the LAN address when one is given. Any failure leaves
  // nothing bound.
  async function listen({ port, lanAddress = null } = {}) {
    if (servers.size > 0) throw new Error('remote_http_server_listening');
    if (!Number.isInteger(port) || port < 0 || port > REMOTE_LIMITS.MAX_PORT) throw remoteError('invalid_request', 'bad_port');
    if (lanAddress !== null) {
      assertBindableAddress(lanAddress);
      if (lanAddress === LOOPBACK) throw remoteError('invalid_request', 'bad_bind');
    }
    closing = false;
    try {
      const loopback = await listenOne('loopback', LOOPBACK, port);
      const lan = lanAddress === null ? null : await listenOne('lan', lanAddress, loopback.port);
      heartbeat = setInterval(() => {
        eventBus.heartbeat();
        // Expired uploads are freed even when no phone uploads or reads again (R5.2 review).
        if (typeof assets.sweep === 'function') { try { assets.sweep(); } catch { /* next beat */ } }
      }, REMOTE_LIMITS.HEARTBEAT_MS);
      heartbeat.unref?.();
      return { port: loopback.port, loopback: loopback.address, lan: lan ? lan.address : null };
    } catch (err) {
      await close();
      throw err;
    }
  }

  // Synchronous part of stopping: no new request is served and every open
  // socket, streams included, is destroyed now.
  function sever() {
    closing = true;
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
    destroyAll(sockets);
  }

  function close() {
    sever();
    const open = [...servers.values()];
    servers.clear();
    return Promise.all(open.map((server) => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    }))).then(() => undefined);
  }

  function destroyAll(list) {
    const open = [...list];
    for (const socket of open) socket.destroy();
    return open.length;
  }

  // Drops every open connection and keeps listening (Forget All).
  const dropConnections = () => { destroyAll(sockets); };
  // Drops every connection that authenticated as this device.
  const severDevice = (deviceId) => destroyAll(deviceSockets.get(deviceId) || []);
  // JB-010: drops every connection that came in on these origins (they left the table).
  const severOrigins = (origins) => destroyAll(new Set(origins.flatMap((origin) => [...(originSockets.get(origin) || [])])));
  // Drops this device's connections on one origin only (a sign-out there, or a session replaced there).
  function severDeviceOrigin(deviceId, origin) {
    const onOrigin = originSockets.get(origin) || new Set();
    return destroyAll([...(deviceSockets.get(deviceId) || [])].filter((socket) => onOrigin.has(socket) && !pairingSockets.has(socket)));
  }

  return Object.freeze({
    listen,
    sever,
    close,
    severDevice,
    severOrigins,
    severDeviceOrigin,
    dropConnections,
    isListening: () => servers.size > 0,
    socketCount: () => sockets.size,
  });
}

module.exports = { createRemoteHttpServer, clientAddressOf, CSRF_HEADER, COOKIE_HTTPS, COOKIE_HTTP };
