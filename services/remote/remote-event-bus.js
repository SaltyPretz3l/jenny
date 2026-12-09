'use strict';

// The SSE event bus for Desktop Remote Control (row 229): a bounded replay
// history, a hard cap on open streams, per-device revoke, and coalescing of
// token deltas so a phone is not sent one frame per token.
//
// Two lanes share one cursor. The durable lane is the bus's own history: it
// gives every chat a share (a busy chat evicts its own oldest events before a
// quiet chat loses any), forgets a chat once `session_gone` is published for
// it, and asks the caller at replay time whether each chat may still be shown.
// Token deltas ride the lossy lane: sent live, never stored, never replayed;
// the phone repairs a missed one from the snapshot it re-reads on every
// completion, resync and reconnect. server/event-stream.js only fans frames out
// live (every publish to it is ephemeral) and keeps the streams' bookkeeping.
//
// The bus knows nothing about cookies, a chat's lockdown state or Force local:
// the caller decides what to publish, whom to admit and which chats a phone may
// see. A publish never throws into the caller, which is a stream listener on
// the desktop's own services.
const { EventStream, MAX_STREAM_CLIENTS } = require('../../server/event-stream');
const { REMOTE_LIMITS, MIB } = require('./remote-limits');

const BOOT_EPOCH_RE = /^[A-Za-z0-9_-]{1,128}$/;
const LAST_EVENT_ID_RE = /^([A-Za-z0-9_-]{1,128}):(\d{1,16})$/;
const EVENT_TYPE_RE = /^[a-z][a-z_]{0,63}$/;
const ID_MAX = 192;
const CHANNEL_MAX = 64;
const DEVICE_ID_MAX = 128;
// A delta buffer that reaches this many bytes is sent at once.
const DELTA_FLUSH_BYTES = 64 * 1024;
// One piece of delta text is split to this many UTF-16 units so a single huge
// piece cannot produce a frame near the frame ceiling.
const DELTA_PIECE_UNITS = 16 * 1024;
// The durable history's bounds: the event count and total bytes EventStream's
// durable lane held before, the plan's per-chat bytes and age.
const HISTORY_MAX_EVENTS = 4096;
const HISTORY_MAX_BYTES = 16 * MIB;
// While the count or byte bound is exceeded, a chat holding more than this many
// events loses its oldest first; only when no chat holds more is the oldest
// event of all evicted.
const HISTORY_CHAT_SHARE = 64;
// EventStream's own ceilings, kept equal: a frame over the first is stored as
// resync_required (as EventStream sends it live), and a stream whose unsent
// backlog would pass the second is dropped.
const FRAME_MAX_BYTES = 512 * 1024;
const CLIENT_MAX_BYTES = 1024 * 1024;
// The history bucket of events that belong to no chat (team events, sessions_changed).
const NO_CHAT = '';

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Last-Event-ID is `<bootEpoch>:<cursor>`. Anything else means "no cursor".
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

function defaultEventStream(options) {
  return new EventStream(options);
}

// The durable lane. `floor` is the newest cursor a phone can no longer resume
// past: it moves when the oldest event of all leaves (age, or no chat over its
// share) and when an event of no chat leaves. A chat losing its own oldest
// events to its share does not move it: a phone showing that chat re-reads its
// snapshot on every reconnect, and every other phone resumes untouched.
function createHistory({ now, maxAgeMs, chatBytes }) {
  let order = [];
  let head = 0;
  let dead = 0;
  let count = 0;
  let bytes = 0;
  let floor = 0;
  // key -> { key, items, head, bytes }: each chat's live events, oldest first.
  const buckets = new Map();
  const rich = new Set();
  const sizeOf = (bucket) => bucket.items.length - bucket.head;

  function oldestLive() {
    while (head < order.length && order[head].removed) { head += 1; dead -= 1; }
    if (head >= 1024 && head * 2 >= order.length) { order = order.slice(head); head = 0; }
    return head < order.length ? order[head] : null;
  }

  function compact() {
    if (dead < 1024 || dead * 2 < order.length - head) return;
    order = order.slice(head).filter((entry) => !entry.removed);
    head = 0;
    dead = 0;
  }

  function release(entry) {
    entry.removed = true;
    count -= 1;
    bytes -= entry.bytes;
    dead += 1;
  }

  // Every eviction takes a bucket's oldest event.
  function dropOldest(bucket, movesFloor) {
    const entry = bucket.items[bucket.head];
    bucket.items[bucket.head] = undefined;
    bucket.head += 1;
    bucket.bytes -= entry.bytes;
    release(entry);
    if (movesFloor && entry.cursor > floor) floor = entry.cursor;
    if (sizeOf(bucket) === 0) {
      buckets.delete(bucket.key);
      rich.delete(bucket.key);
    } else {
      if (bucket.head >= 64 && bucket.head * 2 >= bucket.items.length) {
        bucket.items = bucket.items.slice(bucket.head);
        bucket.head = 0;
      }
      if (sizeOf(bucket) <= HISTORY_CHAT_SHARE) rich.delete(bucket.key);
    }
  }

  function expire() {
    const cutoff = now() - maxAgeMs;
    for (let oldest = oldestLive(); oldest && oldest.at <= cutoff; oldest = oldestLive()) {
      dropOldest(buckets.get(oldest.key), true);
    }
    compact();
  }

  function push(entry) {
    let bucket = buckets.get(entry.key);
    if (!bucket) {
      bucket = { key: entry.key, items: [], head: 0, bytes: 0 };
      buckets.set(entry.key, bucket);
    }
    order.push(entry);
    bucket.items.push(entry);
    bucket.bytes += entry.bytes;
    count += 1;
    bytes += entry.bytes;
    if (sizeOf(bucket) > HISTORY_CHAT_SHARE) rich.add(entry.key);
    expire();
    while (buckets.get(entry.key) === bucket && bucket.bytes > chatBytes) dropOldest(bucket, bucket.key === NO_CHAT);
    while (count > HISTORY_MAX_EVENTS || bytes > HISTORY_MAX_BYTES) {
      let victim = null;
      for (const key of rich) {
        const candidate = buckets.get(key);
        if (!victim || candidate.items[candidate.head].cursor < victim.items[victim.head].cursor) victim = candidate;
      }
      if (victim) dropOldest(victim, victim.key === NO_CHAT);
      else dropOldest(buckets.get(oldestLive().key), true);
    }
    compact();
  }

  // A chat that is gone leaves the history at once; its events are not owed to anyone.
  function purge(key) {
    const bucket = buckets.get(key);
    if (!bucket) return;
    for (let index = bucket.head; index < bucket.items.length; index += 1) release(bucket.items[index]);
    buckets.delete(key);
    rich.delete(key);
    compact();
  }

  function* after(cursor) {
    for (let index = head; index < order.length; index += 1) {
      const entry = order[index];
      if (!entry.removed && entry.cursor > cursor) yield entry;
    }
  }

  function clear() {
    order = [];
    head = 0;
    dead = 0;
    count = 0;
    bytes = 0;
    buckets.clear();
    rich.clear();
  }

  return { push, purge, expire, after, clear, floor: () => floor };
}

function createRemoteEventBus({
  bootEpoch,
  now = Date.now,
  maxStreams = REMOTE_LIMITS.MAX_STREAMS,
  coalesceMs = REMOTE_LIMITS.TAIL_COALESCE_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  createEventStream = defaultEventStream,
  // Called when a phone's first stream opens or its last one closes.
  onConnectionsChanged = () => {},
  // False while Force local holds or a quit has begun: nothing more is sent to a phone.
  isAdmitted = () => true,
  // Asked at replay time for every chat in the history: only `true` replays its events.
  isVisibleSession = () => true,
} = {}) {
  if (typeof bootEpoch !== 'string' || !BOOT_EPOCH_RE.test(bootEpoch)) throw new TypeError('invalid_boot_epoch');
  const streamCap = Math.min(positiveInteger(maxStreams, REMOTE_LIMITS.MAX_STREAMS), MAX_STREAM_CLIENTS);
  const windowMs = Number.isSafeInteger(coalesceMs) && coalesceMs >= 0 ? coalesceMs : REMOTE_LIMITS.TAIL_COALESCE_MS;
  const events = createEventStream({ bootEpoch, now, maxClients: streamCap });
  const history = createHistory({ now, maxAgeMs: REMOTE_LIMITS.REPLAY_MAX_AGE_MS, chatBytes: REMOTE_LIMITS.REPLAY_MAX_BYTES });
  // The bus counts its own streams so the cap holds whatever EventStream allows.
  const streams = new Set();
  const buffers = new Map();
  let disposed = false;

  // The frame EventStream sends live for the same event, for the history to replay.
  function frameOf(eventType, body, cursor) {
    const data = JSON.stringify({ ...body, api_version: 1, boot_epoch: bootEpoch, cursor, event_type: eventType });
    const frame = `id: ${bootEpoch}:${cursor}\nevent: jenny\ndata: ${data}\n\n`;
    if (Buffer.byteLength(frame) <= FRAME_MAX_BYTES) return frame;
    return frameOf('resync_required', { reason: 'event_size_limit' }, cursor);
  }

  function dropBuffer(key) {
    const entry = buffers.get(key);
    if (!entry) return null;
    buffers.delete(key);
    if (entry.timer !== null) clearTimer(entry.timer);
    return entry;
  }

  // A chat that is gone: its buffered deltas are never sent and its history is not replayed.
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
      // A bad event is dropped; the caller is a listener and must not break.
      return;
    }
    const cursor = events.cursor;
    if (ephemeral === true || cursor === before) return;
    const frame = frameOf(eventType, body, cursor);
    history.push({ cursor, frame, key, gone, bytes: Buffer.byteLength(frame), at: now(), removed: false });
  }

  function flushKey(key) {
    const entry = dropBuffer(key);
    if (!entry || disposed) return;
    publish('delta', {
      stream_id: entry.streamId, channel: entry.channel, text: entry.parts.join(''),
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
        if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref();
      }
      entry.parts.push(piece);
      entry.bytes += Buffer.byteLength(piece, 'utf8');
      if (entry.bytes >= DELTA_FLUSH_BYTES) flushKey(key);
    }
  }

  // Emits what is buffered for one stream (or every stream) now, oldest buffer first.
  function flushDeltas(streamId) {
    for (const [key, entry] of [...buffers]) {
      if (streamId === undefined || entry.streamId === streamId) flushKey(key);
    }
  }

  function endResponse(response) {
    try {
      if (typeof response.destroy === 'function') response.destroy();
      else if (typeof response.end === 'function') response.end();
    } catch {
      // Already gone.
    }
  }

  const holdsStream = (deviceId) => [...streams].some((held) => held.deviceId === deviceId);
  function connectionsChanged() {
    try { onConnectionsChanged(); } catch { /* the listener's own problem */ }
  }

  // One replayed frame, under EventStream's rules for a live one: a gone or
  // backed-up stream is ended, never written past its bound.
  function writeReplayed(entry, frame) {
    const { response } = entry;
    if (entry.closed || response.destroyed || response.writableEnded) return false;
    try {
      if (response.writableLength + Buffer.byteLength(frame) > CLIENT_MAX_BYTES) throw new Error('slow_client');
      response.write(frame);
      return true;
    } catch {
      entry.release();
      endResponse(response);
      return false;
    }
  }

  // The durable events after `cursor`, in order, for chats that may still be
  // shown. `session_gone` always replays: it is how a phone learns to leave.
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
    // A phone on a poor network leaves half-open streams behind. Its oldest one
    // is ended when it opens another, so one phone cannot use every slot.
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
    // Registered before the stream admits, so a drop during replay still frees the slot.
    response.once('close', release);
    history.expire();
    const parsed = parseLastEventId(lastEventId);
    const resume = parsed !== null && parsed.bootEpoch === bootEpoch
      && parsed.cursor >= history.floor() && parsed.cursor <= events.cursor;
    let refusal = null;
    // EventStream stores nothing, so it replays nothing; a cursor below its
    // floor of 0 makes it answer resync_required (with the current cursor) itself.
    const unsubscribe = events.subscribe({
      response,
      deviceId,
      authorized: () => true,
      bootEpoch,
      // No usable cursor means live events only.
      cursor: parsed === null || resume ? events.cursor : -1,
      onReject: (word) => { refusal = word; },
    });
    if (typeof unsubscribe !== 'function') {
      release();
      return { ok: false, reason: refusal === 'limit' ? 'limit' : 'unavailable' };
    }
    entry.unsubscribe = unsubscribe;
    if (entry.closed) unsubscribe();
    // Synchronous with publish, so no live event can land between the replay and the stream.
    else if (resume) replay(entry, parsed.cursor);
    return { ok: true, close: () => { release(); } };
  }

  // The underlying stream destroys the responses; the bus then drops its own bookkeeping.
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
