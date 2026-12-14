'use strict';
// Transport half of the row 213 P0 probe (scripts/probe/chatgpt-documented-signin-probe.js). The split keeps the
// step logic apart from everything that touches the network or untrusted bytes: the host allowlist, the one request
// path, the stream reader, the loopback callback listener and the secret vault. Nothing here prints.

const crypto = require('node:crypto');
const http = require('node:http');

const AUTH_ORIGIN = 'https://auth.openai.com';
const API_ORIGIN = 'https://api.openai.com';
const PRODUCTION_ORIGINS = Object.freeze([AUTH_ORIGIN, API_ORIGIN]);
const REQUEST_DEADLINE_MS = 30_000;
const CLOSE_SERVER_TIMEOUT_MS = 2000;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_STREAM_BYTES = 2 * 1024 * 1024;
const STOPPED = 'stopped by a stop signal (Ctrl+C)';
const DONE_PAGE = '<!doctype html><title>Jenny probe</title><p>The probe received the sign-in. You can close this tab and go back to the terminal.</p>';
const ERROR_PAGE = '<!doctype html><title>Jenny probe</title><p>The probe could not use this sign-in. Go back to the terminal.</p>';

class ProbeError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'ProbeError';
    this.code = code;
    this.status = status;
  }
}

function base64Url(buffer) {
  return Buffer.from(buffer).toString('base64url');
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

// Shown in place of a secret: enough to compare two runs, never enough to use.
function fingerprint(value) {
  return `${String(value).length} chars, sha256 ${sha256(value).toString('hex').slice(0, 8)}`;
}

// The only filter a server-supplied name (error code, param, header, event type) passes before it is printed.
function token(value, max = 100) {
  return typeof value === 'string' && value.length <= max && /^[A-Za-z0-9_.:/-]+$/.test(value) ? value : '';
}

function bounded(value, max) {
  return typeof value === 'string' && value.length <= max ? value : '';
}

function parseJsonObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function stateMatches(expected, received) {
  const left = Buffer.from(String(expected || ''), 'utf8');
  const right = Buffer.from(String(received || ''), 'utf8');
  return left.length > 0 && left.length === right.length && crypto.timingSafeEqual(left, right);
}

// Claims only: the plan asks for the nonce check, and the app does not verify signatures either.
function decodeJwtPayload(value) {
  const parts = String(value || '').split('.');
  return parts.length === 3 ? parseJsonObject(Buffer.from(parts[1], 'base64url').toString('utf8')) : null;
}

// The one place the host allowlist lives: only the two documented HTTPS origins (or, under test, the two
// injected fakes). Origin comparison also pins the scheme and the default port.
function checkAllowedUrl(rawUrl, allowedOrigins = PRODUCTION_ORIGINS) {
  let url;
  try {
    url = new URL(String(rawUrl));
  } catch {
    throw new ProbeError('host_not_allowed', 'an address that is not a URL was refused');
  }
  if (url.username || url.password || !new Set(allowedOrigins).has(url.origin)) {
    throw new ProbeError('host_not_allowed', 'an address outside the allowlist was refused');
  }
  return url;
}

function createVault() {
  const values = new Set();
  return {
    keep(value) {
      if (typeof value === 'string' && value.length >= 6) {
        values.add(value);
        values.add(encodeURIComponent(value));
      }
      return value;
    },
    // Defence in depth only: no server free text is printed, so this backs up the code, not a filter on prose.
    redact(text) {
      let out = String(text);
      for (const value of values) {
        if (out.includes(value)) out = out.split(value).join('[redacted]');
      }
      return out;
    },
  };
}

function describeNetworkError(error, cancelled) {
  if (cancelled) return new ProbeError('cancelled', STOPPED);
  if (error instanceof ProbeError) return error;
  const code = token(error?.cause?.code) || token(error?.code) || token(error?.name) || 'unknown';
  return new ProbeError('network', `network error (${code})`);
}

async function readTextBounded(response, maxBytes) {
  if (!response.body) return ''; // null-body statuses such as 204
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonBody(response) {
  return parseJsonObject(await readTextBounded(response, MAX_JSON_BYTES));
}

async function discardBody(response) {
  await response.body?.cancel().catch(() => {});
  return {};
}

function parseSseBlock(block) {
  const data = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart());
  if (!data.length || data.join('') === '[DONE]') return null;
  const event = parseJsonObject(data.join('\n'));
  return Object.keys(event).length ? event : null;
}

function codeAndParam(error, fallback) {
  const code = token(error?.code);
  const param = token(error?.param);
  return code ? `${code}${param ? ` (param ${param})` : ''}` : fallback;
}

function noteOutputItem(summary, item) {
  if (!item || typeof item !== 'object') return;
  if (item.type === 'function_call' && !summary.functionCall) {
    summary.functionCall = { name: bounded(item.name, 256), call_id: bounded(item.call_id, 256),
      arguments: bounded(item.arguments, 8192) || '{}' };
  }
  if (item.type === 'reasoning' && typeof item.encrypted_content === 'string' && !summary.reasoningItem) {
    summary.reasoningItem = item;
  }
}

function handleStreamEvent(summary, seen, event) {
  const type = token(event.type) || 'unnamed';
  if (seen.size < 40) seen.add(type);
  if (type === 'response.output_item.done') noteOutputItem(summary, event.item);
  if (type.startsWith('response.reasoning')) summary.reasoningEvents = true;
  if (type === 'response.completed') {
    summary.completed = true;
    for (const item of Array.isArray(event.response?.output) ? event.response.output : []) noteOutputItem(summary, item);
  }
  if (type === 'response.failed') summary.failure = codeAndParam(event.response?.error, 'response.failed');
  if (type === 'response.incomplete') {
    summary.failure = `incomplete (${token(event.response?.incomplete_details?.reason) || 'no reason given'})`;
  }
  if (type === 'error') summary.failure = codeAndParam(event.error?.code ? event.error : event, 'error event');
}

// Reads only until a terminal event: the requests are tiny and no model text is printed.
async function readEventStream(response) {
  const summary = { types: [], functionCall: null, reasoningItem: null, reasoningEvents: false, completed: false, failure: '' };
  const contentType = String(response.headers?.get('content-type') || '').split(';')[0].trim();
  if (!/^text\/event-stream$/i.test(contentType) || !response.body) {
    await discardBody(response);
    summary.failure = `not an event stream (content-type ${token(contentType) || 'none'})`;
    return summary;
  }
  const seen = new Set();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let total = 0;
  while (!summary.completed && !summary.failure) {
    const { done, value } = await reader.read();
    if (done) {
      const last = parseSseBlock((buffer + decoder.decode()).replace(/\r\n/g, '\n'));
      if (last) handleStreamEvent(summary, seen, last);
      break;
    }
    total += value.byteLength;
    if (total > MAX_STREAM_BYTES) {
      summary.failure = 'stream longer than the probe reads';
      break;
    }
    // stream: true keeps a UTF-8 character split across chunks intact.
    buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop();
    for (const block of blocks) {
      const event = parseSseBlock(block);
      if (event) handleStreamEvent(summary, seen, event);
      if (summary.completed || summary.failure) break;
    }
  }
  await reader.cancel().catch(() => {});
  summary.types = [...seen];
  return summary;
}

// Server free text can echo what was sent (tokens, the email), so it is never printed: only the filtered
// code and param, and the message as a length.
function describeRefusal(body) {
  const error = body?.error && typeof body.error === 'object' ? body.error : {};
  const code = token(error.code) || token(typeof body?.error === 'string' ? body.error : '') || token(error.type);
  const param = token(error.param);
  const message = [error.message, body?.error_description, body?.detail].find((value) => typeof value === 'string');
  return `refused: ${code || 'no error code'}${param ? ` (param ${param})` : ''}${message ? `; message ${message.length} chars` : ''}`;
}

function valueShape(raw) {
  const value = String(raw ?? '').trim();
  if (/^-?\d+$/.test(value)) return 'integer';
  if (/^-?\d*\.\d+$/.test(value)) return 'decimal';
  if (/^(true|false)$/i.test(value)) return 'boolean';
  if (/^\d+(\.\d+)?(ms|s|m|h)$/.test(value)) return 'duration';
  if (/\d{4}-\d{2}-\d{2}/.test(value) && !Number.isNaN(Date.parse(value))) return 'date-time';
  return `text, ${value.length} chars`;
}

// The docs name the field but not its unit: below 1e9 it can only be seconds after the token was issued.
function parseEarliestRefresh(value, issuedAtMs) {
  if (typeof value === 'string' && /^\d+$/.test(value)) return parseEarliestRefresh(Number(value), issuedAtMs);
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    if (value < 1e9) return { ms: issuedAtMs + value * 1000, shape: 'seconds after issue' };
    return value > 1e12 ? { ms: value, shape: 'epoch milliseconds' } : { ms: value * 1000, shape: 'epoch seconds' };
  }
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return { ms: Date.parse(value), shape: 'date-time text' };
  return null;
}

function scopeList(value) {
  const text = Array.isArray(value) ? value.join(' ') : value;
  return typeof text === 'string' ? text.split(/[\s+]+/).map((scope) => token(scope)).filter(Boolean) : [];
}

// Every outbound request goes through here: allowlist, no redirect followed, one deadline over the whole
// exchange including the body read (a stalled body cannot hang the probe).
async function request(ctx, rawUrl, init, { deadlineMs = ctx.requestDeadlineMs || REQUEST_DEADLINE_MS, read = readJsonBody,
  cancellable = true } = {}) {
  const url = checkAllowedUrl(rawUrl, ctx.origins);
  if (cancellable && ctx.signal.aborted) throw new ProbeError('cancelled', STOPPED);
  ctx.requestCount = (ctx.requestCount || 0) + 1;
  const controller = new AbortController();
  const onCancel = () => controller.abort();
  if (cancellable) ctx.signal.addEventListener('abort', onCancel, { once: true });
  let timer;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new ProbeError('timeout', `no answer within ${Math.round(deadlineMs / 1000)} s`));
    }, deadlineMs);
  });
  const work = (async () => {
    let response;
    try {
      response = await ctx.fetchImpl(url.href, { ...init, redirect: 'manual', signal: controller.signal });
    } catch (error) {
      throw describeNetworkError(error, cancellable && ctx.signal.aborted);
    }
    const status = Number(response.status);
    if (status >= 300 && status < 400) {
      await discardBody(response);
      throw new ProbeError('redirect_refused', 'redirect refused (the probe follows no redirect)', status);
    }
    const ok = status >= 200 && status < 300;
    let body;
    try {
      body = await read(response, ok);
    } catch (error) {
      throw describeNetworkError(error, cancellable && ctx.signal.aborted);
    }
    return { status, ok, headers: response.headers, body };
  })();
  work.catch(() => {});
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener('abort', onCancel);
  }
}

async function attempt(task) {
  try {
    return { res: await task() };
  } catch (error) {
    if (error instanceof ProbeError) return { error };
    throw error;
  }
}

function readCallback(ctx, params, via) {
  const rawError = params.get('error');
  return {
    via,
    names: [...new Set([...params.keys()].map((name) => token(name, 64) || '?'))].sort(),
    code: ctx.vault.keep(bounded(params.get('code'), 8192)),
    clientId: ctx.vault.keep(bounded(params.get('client_id'), 512)),
    scope: bounded(params.get('scope'), 2048),
    error: rawError ? token(rawError) || 'unrecognised error' : '',
  };
}

function respondPage(response, status, page) {
  if (response.writableEnded) return;
  const payload = Buffer.from(page, 'utf8');
  response.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'text/html; charset=utf-8',
    'content-length': payload.length });
  response.end(payload);
}

// Mirrors listenForCallback/handleCallback in services/backend/chatgpt-auth-service.js, but on the
// documented 127.0.0.1 redirect. A request with a foreign state is answered and ignored (not consumed), so a
// local process cannot end the sign-in; the first request with the right state closes the listener.
async function startListener(ctx, expectedState) {
  for (const candidate of ctx.listenPorts) {
    const server = http.createServer();
    const sockets = new Set();
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    const outcome = await new Promise((resolve) => {
      server.once('error', (error) => resolve({ error }));
      server.listen(candidate, '127.0.0.1', () => resolve({ port: server.address().port }));
    });
    if (outcome.port) {
      server.on('error', () => {});
      return makeListener(ctx, server, sockets, outcome.port, expectedState);
    }
    if (outcome.error?.code !== 'EADDRINUSE') throw new ProbeError('listener_unavailable', 'the local sign-in listener could not start');
  }
  throw new ProbeError('listener_unavailable', `no local port free (${ctx.listenPorts.join(', ')})`);
}

function makeListener(ctx, server, sockets, port, expectedState) {
  let resolveResult;
  let settled = false;
  let gracefulSocket = null;
  const result = new Promise((resolve) => {
    resolveResult = resolve;
  });
  const deliver = (value) => {
    if (settled) return false;
    settled = true;
    resolveResult(value);
    return true;
  };
  server.on('request', (request, response) => {
    let url;
    try {
      url = new URL(request.url || '/', 'http://127.0.0.1');
    } catch {
      respondPage(response, 400, ERROR_PAGE);
      return;
    }
    if (url.pathname !== '/auth/callback') return respondPage(response, 404, ERROR_PAGE);
    if (settled) return respondPage(response, 410, ERROR_PAGE);
    if (!stateMatches(expectedState, url.searchParams.get('state'))) return respondPage(response, 400, ERROR_PAGE);
    const params = readCallback(ctx, url.searchParams, 'the browser');
    respondPage(response, 200, params.code ? DONE_PAGE : ERROR_PAGE);
    gracefulSocket = request.socket;
    deliver(params);
  });
  const close = async () => {
    for (const socket of sockets) {
      // end() lets the browser's page finish flushing; any other socket is a stray and is cut.
      if (socket === gracefulSocket) socket.end();
      else socket.destroy();
    }
    if (!server.listening) return;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, CLOSE_SERVER_TIMEOUT_MS);
      timer.unref?.();
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  };
  return { port, result, deliver, close };
}

module.exports = {
  API_ORIGIN,
  AUTH_ORIGIN,
  PRODUCTION_ORIGINS,
  ProbeError,
  REQUEST_DEADLINE_MS,
  STOPPED,
  attempt,
  base64Url,
  bounded,
  checkAllowedUrl,
  createVault,
  decodeJwtPayload,
  describeRefusal,
  discardBody,
  fingerprint,
  parseEarliestRefresh,
  readCallback,
  readEventStream,
  readJsonBody,
  request,
  scopeList,
  sha256,
  startListener,
  stateMatches,
  token,
  valueShape,
};
