'use strict';

// The SSE event bus for Desktop Remote Control (row 229): a bounded fair-eviction
// replay history (shared from server/event-stream.js), a hard cap on open streams,
// per-device revoke, and coalescing of token deltas so a phone is not sent one
// frame per token.
//
// The bus knows nothing about cookies, a chat's lockdown state or Force local:
// the caller decides what to publish, whom to admit and which chats a phone may
// see. A publish never throws into the caller.
const {
  EventStream,
  MAX_CLIENT_BYTES,
  MAX_STREAM_CLIENTS,
  createFairReplayHistory,
  formatSseFrame,
  writeStreamFrame,
} = require('../../server/event-stream');
const { isPlainObject } = require('../value-utils');
const { REMOTE_LIMITS } = require('./remote-limits');

const BOOT_EPOCH_RE = /^[A-Za-z0-9_-]{1,128}$/;
const LAST_EVENT_ID_RE = /^([A-Za-z0-9_-]{1,128}):(\d{1,16})$/;
const EVENT_TYPE_RE = /^[a-z][a-z_]{0,63}$/;
const ID_MAX = 192;
const CHANNEL_MAX = 64;
const DEVICE_ID_MAX = 128;
const DELTA_FLUSH_BYTES = 64 * 1024;
const DELTA_PIECE_UNITS = 16 * 1024;
const NO_CHAT = '';

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function parseLastEventId(value) {
  const match = typeof value === 'string' ? LAST_EVENT_ID_RE.exec(value) : null;
  return match ? { bootEpoch: match[1], cursor: Number(match[2]) } : null;
}

function validSessionId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= ID_MAX;
}

// Splits text into pieces of at most `units` UTF-16 units without cutting a surrogate pair.
function* pieces(text, units) {
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + units, text.length);
    if (end < text.length) {
      const last = text.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    }
    yield text.slice(start, end);
    start = end;
  }
}

const defaultEventStream = (options) => new EventStream(options);

function endResponse(response) {
  try {
    if (typeof response.destroy === 'function') response.destroy();
    else if (typeof response.end === 'function') response.end();
  } catch { /* already gone */ }
}

function createRemoteEventBus({
  bootEpoch,
  now = Date.now,
  maxStreams = REMOTE_LIMITS.MAX_STREAMS,
  coalesceMs = REMOTE_LIMITS.TAIL_COALESCE_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  createEventStream = defaultEventStream,
  onConnectionsChanged = () => {},
  isAdmitted = () => true,
  isVisibleSession = () => false,
} = {}) {
  if (typeof bootEpoch !== 'string' || !BOOT_EPOCH_RE.test(bootEpoch)) throw new TypeError('invalid_boot_epoch');
  const streamCap = Math.min(positiveInteger(maxStreams, REMOTE_LIMITS.MAX_STREAMS), MAX_STREAM_CLIENTS);
  const windowMs = Number.isSafeInteger(coalesceMs) && coalesceMs >= 0 ? coalesceMs : REMOTE_LIMITS.TAIL_COALESCE_MS;
  const events = createEventStream({ bootEpoch, now, maxClients: streamCap });
  const history = createFairReplayHistory({
    now,
    maxAgeMs: REMOTE_LIMITS.REPLAY_MAX_AGE_MS,
    bucketBytes: REMOTE_LIMITS.REPLAY_MAX_BYTES,
    unscopedKey: NO_CHAT,
  });
  const streams = new Set();
  const buffers = new Map();
  let disposed = false;

  function dropBuffer(key) {
    const entry = buffers.get(key);
    if (!entry) return null;
    buffers.delete(key);
    if (entry.timer !== null) clearTimer(entry.timer);
    return entry;
  }

  function forgetSession(sessionId) {
    for (const [key, entry] of [...buffers]) if (entry.sessionId === sessionId) dropBuffer(key);
    history.purge(sessionId);
  }

  function publish(eventType, payload, options = undefined) {
    const { sessionId, ephemeral } = options || {};
    if (disposed || !isAdmitted() || typeof eventType !== 'string' || !EVENT_TYPE_RE.test(eventType) || !isPlainObject(payload)) return;
    const body = { ...payload };
    let key = NO_CHAT;
    if (sessionId !== undefined) {
      if (!validSessionId(sessionId)) return;
      body.session_id = sessionId;
      key = sessionId;
    }
    const gone = eventType === 'session_gone' && key !== NO_CHAT;
    if (gone) forgetSession(key);
    const before = events.cursor;
    try {
      events.publish(eventType, body, { ephemeral: true });
    } catch {
      return;
    }
    const cursor = events.cursor;
    if (ephemeral === true || cursor === before) return;
    const frame = formatSseFrame(bootEpoch, eventType, body, cursor);
    history.push({ cursor, frame, key, gone, bytes: Buffer.byteLength(frame), at: now(), removed: false });
  }

  function flushKey(key) {
    const entry = dropBuffer(key);
    if (!entry || disposed) return;
    publish('delta', {
      stream_id: entry.streamId,
      channel: entry.channel,
      text: entry.parts.join(''),
    }, { sessionId: entry.sessionId, ephemeral: true });
  }

  function publishDelta(delta) {
    const { sessionId, streamId, channel, text } = delta || {};
    if (disposed || !validSessionId(sessionId) || !validSessionId(streamId)
      || typeof channel !== 'string' || channel.length === 0 || channel.length > CHANNEL_MAX
      || typeof text !== 'string' || text.length === 0) return;
    const key = JSON.stringify([streamId, channel]);
    for (const piece of pieces(text, DELTA_PIECE_UNITS)) {
      let entry = buffers.get(key);
      if (!entry) {
        entry = { sessionId, streamId, channel, parts: [], bytes: 0, timer: null };
        buffers.set(key, entry);
        entry.timer = setTimer(() => flushKey(key), windowMs);
        entry.timer?.unref?.();
      }
      entry.parts.push(piece);
      entry.bytes += Buffer.byteLength(piece, 'utf8');
      if (entry.bytes >= DELTA_FLUSH_BYTES) flushKey(key);
    }
  }

  function flushDeltas(streamId) {
    for (const [key, entry] of [...buffers]) {
      if (streamId === undefined || entry.streamId === streamId) flushKey(key);
    }
  }

  const holdsStream = (deviceId) => [...streams].some((held) => held.deviceId === deviceId);
  const connectionsChanged = () => { try { onConnectionsChanged(); } catch { /* listener error */ } };

  function writeReplayed(entry, frame) {
    if (entry.closed) return false;
    try {
      if (!writeStreamFrame(entry.response, frame, MAX_CLIENT_BYTES)) throw new Error('slow_client');
      return true;
    } catch {
      entry.release();
      endResponse(entry.response);
      return false;
    }
  }

  function replay(entry, cursor) {
    const answers = new Map();
    const mayShow = (key) => {
      if (key === NO_CHAT) return true;
      if (!answers.has(key)) {
        let visible;
        try { visible = isVisibleSession(key) === true; } catch { visible = false; }
        answers.set(key, visible);
      }
      return answers.get(key);
    };
    for (const item of history.after(cursor)) {
      if ((item.gone || mayShow(item.key)) && !writeReplayed(entry, item.frame)) return;
    }
  }

  function subscribe({ response, deviceId, lastEventId } = {}) {
    if (disposed || !response || typeof response.once !== 'function'
      || typeof deviceId !== 'string' || deviceId.length === 0 || deviceId.length > DEVICE_ID_MAX) {
      return { ok: false, reason: 'unavailable' };
    }
    const own = [...streams].filter((held) => held.deviceId === deviceId);
    while (own.length >= REMOTE_LIMITS.MAX_STREAMS_PER_DEVICE) {
      const oldest = own.shift();
      oldest.release();
      try { oldest.response.destroy?.(); } catch { /* already gone */ }
    }
    if (streams.size >= streamCap) return { ok: false, reason: 'limit' };
    const entry = { deviceId, response, unsubscribe: null, closed: false };
    const release = () => {
      if (entry.closed) return false;
      entry.closed = true;
      streams.delete(entry);
      if (typeof response.off === 'function') response.off('close', release);
      if (entry.unsubscribe) entry.unsubscribe();
      if (!holdsStream(deviceId)) connectionsChanged();
      return true;
    };
    entry.release = release;
    const first = !holdsStream(deviceId);
    streams.add(entry);
    if (first) connectionsChanged();
    response.once('close', release);
    history.expire();
    const parsed = parseLastEventId(lastEventId);
    const resume = parsed !== null && parsed.bootEpoch === bootEpoch
      && parsed.cursor >= history.floor() && parsed.cursor <= events.cursor;
    let refusal = null;
    const unsubscribe = events.subscribe({
      response,
      deviceId,
      authorized: () => true,
      bootEpoch,
      cursor: parsed === null || resume ? events.cursor : -1,
      onReject: (word) => { refusal = word; },
    });
    if (typeof unsubscribe !== 'function') {
      release();
      return { ok: false, reason: refusal === 'limit' ? 'limit' : 'unavailable' };
    }
    entry.unsubscribe = unsubscribe;
    if (entry.closed) unsubscribe();
    else if (resume) replay(entry, parsed.cursor);
    return { ok: true, close: () => { release(); } };
  }

  function revokeDevice(deviceId) {
    const matches = [...streams].filter((entry) => entry.deviceId === deviceId);
    if (matches.length === 0) return 0;
    events.revokeDevice(deviceId);
    for (const entry of matches) {
      entry.release();
      endResponse(entry.response);
    }
    return matches.length;
  }

  function closeAll() {
    for (const key of [...buffers.keys()]) dropBuffer(key);
    for (const entry of [...streams]) {
      entry.release();
      endResponse(entry.response);
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const key of [...buffers.keys()]) dropBuffer(key);
    const open = [...streams];
    for (const entry of open) entry.release();
    try { events.dispose(); } catch { /* already disposed */ }
    history.clear();
    for (const entry of open) endResponse(entry.response);
  }

  return Object.freeze({
    bootEpoch,
    publish,
    publishDelta,
    flushDeltas,
    subscribe,
    revokeDevice,
    closeAll,
    streamCount: () => streams.size,
    connectedDeviceIds: () => [...new Set([...streams].map((entry) => entry.deviceId))],
    cursor: () => events.cursor,
    heartbeat: () => {
      if (disposed) return;
      history.expire();
      events.heartbeat();
    },
    dispose,
  });
}

module.exports = { createRemoteEventBus };
