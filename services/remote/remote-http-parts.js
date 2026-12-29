'use strict';

// The small pure pieces of the Remote Control HTTP server (remote-http-server.js): the headers of every answer, the
// session cookie, reading a bounded body, and who a request came from.
const net = require('node:net');
const { REMOTE_LIMITS } = require('./remote-limits');
const { remoteError, toWireError } = require('./remote-errors');
const { readBodyBytes } = require('../host/http-primitives');
const { HTML_ARTIFACT_FRAME_CSP } = require('../../shared/html-artifact-csp');
const { PHONE_PAGE_FRAME_GUARD_SCRIPT, hasBlockedFrameTag, neutralizeFrameTags } = require('./remote-page-frame-guard');

const LOOPBACK = '127.0.0.1';
const COOKIE_HTTPS = '__Host-jenny-remote';
const COOKIE_HTTP = 'jenny-remote';
const COOKIE_HEADER_MAX = 4096;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
// Read on the Tailscale Serve entry only: Serve adds the tailnet client's address here (UNVERIFIED against its
// source; absent means loopback). A custom HTTPS origin's proxy may pass a client's header through, so it is never read there (D3).
const FORWARDED_FOR_HEADER = 'x-forwarded-for';
const FORWARDED_FOR_MAX = 256;
const CSP = [
  "default-src 'self'", "img-src 'self' blob: data:", "media-src 'self' blob:", "connect-src 'self'",
  "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ');
// A page Jenny made, shown in a frame of the phone page (row 277, G21). It runs apart from it: no origin of its own, so
// no cookie, storage or parent; no network; and never outside a frame of the phone page.
const PAGE_FRAME_HEADERS = Object.freeze({
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Disposition': 'inline',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy': `${HTML_ARTIFACT_FRAME_CSP}; sandbox allow-scripts; frame-ancestors 'self'`,
});

// The page with the script that takes WebRTC and nested frames away, before any script of its own (JB-722).
// It goes after a leading doctype, which must stay first to count. Doctype and comments end where an HTML parser
// ends them, so no script of the page is passed.
const COMMENT = '<!--(?!-?>)(?:(?!--!?>)[^])*--!?>';
const LEADING_DOCTYPE = new RegExp(`^(?:\\xef\\xbb\\xbf)?(?:\\s*${COMMENT})*\\s*<!doctype[^>]*>`, 'i');

function pageFrameBody(source) {
  // PowerShell writes UTF-16 by default; the page is served as UTF-8.
  const wide = { fffe: 'utf-16le', feff: 'utf-16be' }[source.toString('hex', 0, 2)];
  const bytes = wide ? Buffer.from(new TextDecoder(wide).decode(source)) : source;
  const at = LEADING_DOCTYPE.exec(bytes.toString('latin1', 0, 4096))?.[0].length || 0;
  const tail = bytes.subarray(at);
  const tailText = tail.toString('utf8');
  const safeTail = hasBlockedFrameTag(tailText) ? Buffer.from(neutralizeFrameTags(tailText), 'utf8') : tail;
  return Buffer.concat([bytes.subarray(0, at), Buffer.from(PHONE_PAGE_FRAME_GUARD_SCRIPT), safeTail]);
}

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
// a custom proxy the last hop also applies, falling back to the origin. The LAN listener never trusts a header.
function clientAddressOf(request, entry) {
  const direct = String(request.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  if (entry?.listener !== 'loopback' || (direct !== LOOPBACK && direct !== '::1')) return direct;
  const serve = entry.kind === 'tailscale';
  const fallback = serve ? direct : `origin:${entry.origin}`;
  if (!serve && entry.kind !== 'custom') return fallback;
  const login = serve && header(request, 'tailscale-user-login');
  if (login && login.length <= 254 && !/[\s,]/.test(login)) return `login:${login.toLowerCase()}`;
  const raw = header(request, FORWARDED_FOR_HEADER);
  if (!raw || raw.length > FORWARDED_FOR_MAX) return fallback;
  const last = raw.split(',').pop().trim();
  return net.isIP(last) ? last : fallback;
}

function declaredLength(request) {
  const declared = header(request, 'content-length');
  return /^\d{1,12}$/.test(declared) ? Number(declared) : undefined;
}

module.exports = {
  COOKIE_HTTPS, COOKIE_HTTP, LOOPBACK, PAGE_FRAME_HEADERS, PHONE_PAGE_FRAME_GUARD_SCRIPT, baseHeaders, pageFrameBody, clientAddressOf, cookieNameFor, declaredLength, decodeName,
  header, isJsonRequest, parseJsonBody, readBody, readCookie, sendError, sendJson, sessionCookie,
};
