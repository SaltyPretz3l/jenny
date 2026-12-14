'use strict';

// The phone page's transport (row 229, phone C1): the closed HTTP API under /api/remote/v1 and its event
// stream. A later transport (a relay, a direct link) implements the same method list, which is the seam
// the rest of the page talks to. Nothing here stores anything: the CSRF token lives in this closure only.
const API = '/api/remote/v1';
const CSRF_HEADER = 'x-jenny-csrf';
const EVENT_NAME = 'jenny';
const CLOSED = 2;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30000;
const REMOTE_TRANSPORT_METHODS = Object.freeze(['pair', 'session', 'command', 'upload', 'openEvents', 'onSignedOut']);

// A refusal or a failure to reach the PC. `reason` is the server's stable word (unauthorized, stale_approval,
// pairing_closed, rate_limited, ...) or `network` when nothing answered.
class RemoteTransportError extends Error {
  constructor(reason, { status = 0, detail = '', errorCode = '' } = {}) {
    super(reason);
    this.name = 'RemoteTransportError';
    this.reason = reason;
    this.status = status;
    this.detail = typeof detail === 'string' ? detail : '';
    this.errorCode = typeof errorCode === 'string' ? errorCode : '';
  }
}

function createHttpTransport({
  fetchImpl = typeof fetch === 'function' ? fetch.bind(globalThis) : null,
  EventSourceImpl = typeof EventSource === 'function' ? EventSource : null,
  baseUrl = '',
  cryptoImpl = globalThis.crypto,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  let csrfToken = '';
  const signedOutListeners = new Set();

  function newRequestId() {
    const bytes = cryptoImpl.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  async function send(path, init) {
    let response;
    try {
      response = await fetchImpl(baseUrl + path, { credentials: 'same-origin', ...init });
    } catch {
      throw new RemoteTransportError('network');
    }
    let body;
    try { body = await response.json(); } catch { body = null; }
    if (response.ok && body && body.ok !== false) return body;
    const reason = body && typeof body.reason === 'string' ? body.reason : (response.status === 401 ? 'unauthorized' : 'not_reachable');
    const error = new RemoteTransportError(reason, { status: response.status, detail: body && body.detail, errorCode: body && body.error_code });
    if (reason === 'unauthorized') for (const listener of [...signedOutListeners]) listener();
    throw error;
  }

  function takeSession(body) {
    if (typeof body.csrf_token === 'string') csrfToken = body.csrf_token;
    const capabilities = body.capabilities && typeof body.capabilities === 'object' ? body.capabilities : {};
    return {
      device: body.device || null,
      boot_epoch: String(body.boot_epoch || ''),
      capabilities,
      transport: String(capabilities.transport || ''),
    };
  }

  async function pair({ token, code, device_label: deviceLabel }) {
    const proof = token ? { token } : { code };
    const body = await send(`${API}/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...proof, device_label: deviceLabel }),
    });
    return takeSession(body);
  }

  async function session() {
    return takeSession(await send(`${API}/session`, { method: 'GET' }));
  }

  async function command(operation, params = {}) {
    const body = await send(`${API}/command`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [CSRF_HEADER]: csrfToken },
      body: JSON.stringify({ v: 1, request_id: newRequestId(), operation, params }),
    });
    return body.data === undefined ? {} : body.data;
  }

  async function upload({ kind, name, scope = 'personal', targetId = '', bytes }) {
    const body = await send(`${API}/assets/upload`, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        [CSRF_HEADER]: csrfToken,
        'x-jenny-asset-kind': kind,
        'x-jenny-asset-name': encodeURIComponent(String(name || '')),
        'x-jenny-asset-scope': scope,
        'x-jenny-asset-target': targetId,
      },
      body: bytes,
    });
    return body.data;
  }

  function sessionAssetUrl(sessionId, attachmentId) {
    return `${baseUrl}${API}/sessions/${encodeURIComponent(String(sessionId || ''))}/assets/${encodeURIComponent(String(attachmentId || ''))}`;
  }

  function parseFrame(message) {
    let data;
    try { data = JSON.parse(message.data); } catch { return null; }
    if (!data || typeof data !== 'object' || typeof data.event_type !== 'string') return null;
    return { type: data.event_type, session_id: typeof data.session_id === 'string' ? data.session_id : '', data };
  }

  // The browser reconnects an EventSource by itself and sends Last-Event-ID, which is all the server reads
  // (it takes no cursor in the address). A stream the browser gave up on is recreated here, and a new
  // EventSource cannot carry that header, so the events missed in between are unknowable: the page is told
  // to reload its state (a resync) instead of guessing.
  function openEvents({ onEvent, onState }) {
    let source = null;
    let lastId = '';
    let closed = false;
    let timer = null;
    let attempts = 0;
    let gap = false;

    function connect() {
      const next = new EventSourceImpl(`${baseUrl}${API}/events`);
      source = next;
      next.onopen = () => {
        if (source !== next || closed) return;
        attempts = 0;
        onState('open');
        if (gap) {
          gap = false;
          lastId = '';
          onEvent({ type: 'resync_required', session_id: '', data: { reason: 'reconnected' } });
        }
      };
      next.addEventListener(EVENT_NAME, (message) => {
        if (source !== next || closed) return;
        const event = parseFrame(message);
        if (!event) return;
        // A resync frame carries the server's new position: remember it, as the old one is gone.
        lastId = message.lastEventId || (event.type === 'resync_required' ? '' : lastId);
        onEvent(event);
      });
      next.onerror = () => {
        if (source !== next || closed) return;
        onState('reconnecting');
        if (next.readyState !== CLOSED) return;
        try { next.close(); } catch { /* already closed */ }
        gap = true;
        const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * (2 ** attempts));
        attempts += 1;
        timer = setTimer(() => { timer = null; if (!closed) connect(); }, delay);
        // Probe /session once on the first closed stream so a revoked phone returns to Pairing instead of looping forever.
        if (attempts === 1 && typeof fetchImpl === 'function') {
          void session().catch((err) => {
            if (err && err.reason === 'unauthorized') {
              closed = true;
              if (timer !== null) { clearTimer(timer); timer = null; }
            }
          });
        }
      };
    }

    connect();
    return Object.freeze({
      lastEventId: () => lastId,
      close() {
        closed = true;
        if (timer !== null) clearTimer(timer);
        timer = null;
        if (source) { try { source.close(); } catch { /* already closed */ } }
      },
    });
  }

  function onSignedOut(listener) {
    signedOutListeners.add(listener);
    return () => { signedOutListeners.delete(listener); };
  }

  return Object.freeze({ pair, session, command, upload, sessionAssetUrl, openEvents, onSignedOut });
}

module.exports = {
  createHttpTransport, RemoteTransportError, REMOTE_TRANSPORT_METHODS, API_PREFIX: API, CSRF_HEADER,
};
