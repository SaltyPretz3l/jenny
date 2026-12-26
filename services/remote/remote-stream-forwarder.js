'use strict';

// Feeds Desktop's chat-stream events and its two single-slot change hooks into
// the Remote event bus (row 229), for chats a paired device may see. The
// forwarder only reads: it never changes a chat and never lets an error reach
// the backend that emitted the event.
const { answersPending, projectStreamEvent } = require('./remote-snapshot-projector');

// A backstop only: every Desktop change that can hide a chat (below) re-checks it at once.
const VISIBILITY_TTL_MS = 1000;
const SESSIONS_CHANGED_MAX = 20;
// Visibility answers kept for transition detection; the oldest are dropped first.
const TRACKED_SESSIONS_MAX = 1024;
// The backend methods behind Desktop's lockdown switch (a chat preference), archive
// (chat meta) and delete; the sessions IPC calls them on the backend service.
const VISIBILITY_CHANGES = Object.freeze(['setSessionPreferences', 'setSessionMeta', 'deleteSession']);
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function createStreamForwarder({ backendService, sessionAccess, eventBus, now = Date.now } = {}) {
  // streamCount is required: without it every token would be buffered and timed with no phone listening.
  if (!backendService || !sessionAccess || !eventBus || typeof eventBus.streamCount !== 'function') {
    throw new TypeError('the stream forwarder needs the backend, session access and the event bus');
  }

  let running = false;
  let listener = null;
  const hooks = { emitSessionsChanged: null, onParkedApprovalsChanged: null };
  const changes = new Map();
  // sessionId -> { visible, checkedAt }
  const tracked = new Map();
  // sessionId -> visibility changes in flight; while any is, every event of that chat is checked afresh.
  const changing = new Map();

  function publish(type, payload, sessionId) {
    eventBus.publish(type, payload, { sessionId, ephemeral: false });
  }

  // Asks now. A chat that was visible and no longer is announced once with
  // session_gone (never saying why), then stays quiet.
  function check(sessionId) {
    const known = tracked.get(sessionId);
    const visible = sessionAccess.isVisible(sessionId) === true;
    tracked.delete(sessionId);
    tracked.set(sessionId, { visible, checkedAt: now() });
    if (tracked.size > TRACKED_SESSIONS_MAX) tracked.delete(tracked.keys().next().value);
    if (known && known.visible && !visible) publish('session_gone', { session_id: sessionId }, sessionId);
    return visible;
  }

  // True when a paired device may see the chat.
  function isVisible(sessionId) {
    const known = tracked.get(sessionId);
    if (known && !changing.has(sessionId) && now() - known.checkedAt < VISIBILITY_TTL_MS) return known.visible;
    return check(sessionId);
  }

  function checkQuietly(sessionId) {
    try { check(sessionId); } catch { /* dropped, as for stream events */ }
  }

  // Before a change: what the chat was. After it, settled or failed: what it is now.
  function beginChange(sessionId) {
    checkQuietly(sessionId);
    changing.set(sessionId, (changing.get(sessionId) || 0) + 1);
  }

  function endChange(sessionId) {
    if (!running) return;
    const left = (changing.get(sessionId) || 1) - 1;
    if (left > 0) changing.set(sessionId, left);
    else changing.delete(sessionId);
    checkQuietly(sessionId);
  }

  // Wraps a backend method so the chat it changes is re-checked at once. The
  // method's own result, rejection or throw reaches its caller unchanged.
  function wrapChange(name) {
    const original = backendService[name];
    if (typeof original !== 'function') return;
    const wrapper = function remoteVisibilityChange(sessionId, ...rest) {
      const id = running && typeof sessionId === 'string' && sessionId ? sessionId : null;
      if (id) beginChange(id);
      let result;
      try {
        result = original.call(this, sessionId, ...rest);
      } catch (err) {
        if (id) endChange(id);
        throw err;
      }
      if (id && result && typeof result.then === 'function') result.then(() => endChange(id), () => endChange(id));
      else if (id) endChange(id);
      return result;
    };
    changes.set(name, { original, own: hasOwn(backendService, name), wrapper });
    backendService[name] = wrapper;
  }

  // The same around a change that is not one of these methods (a delete that waits for its Undo).
  function around(sessionId, change) {
    beginChange(sessionId);
    try { change(); } finally { endChange(sessionId); }
  }

  function restoreChange(name) {
    const change = changes.get(name);
    changes.delete(name);
    // Another wrapper installed after ours keeps its place, as for the hooks.
    if (!change || backendService[name] !== change.wrapper) return;
    if (change.own) backendService[name] = change.original;
    else delete backendService[name];
  }

  function onStream(event) {
    try {
      const projected = projectStreamEvent(event);
      if (!projected || !isVisible(projected.sessionId)) return;
      if (projected.type === 'delta') {
        // Deltas are never stored or replayed; with no phone listening do zero work.
        // Both text and thinking channels forward only while a phone stream is open (v1.1 polish).
        const ch = projected.payload.channel;
        if ((ch !== 'text' && ch !== 'thinking') || eventBus.streamCount() === 0) return;
        eventBus.publishDelta({
          sessionId: projected.sessionId, streamId: projected.streamId, channel: ch, text: projected.payload.text,
        });
        return;
      }
      eventBus.flushDeltas(projected.streamId);
      publish(projected.type, projected.payload, projected.sessionId);
      // The phone drops the card at once; `answered` keeps this from raising an alert (remote-alerts.js).
      if (answersPending(event)) publish('pending_changed', { stream_id: projected.streamId, answered: true }, projected.sessionId);
    } catch {
      // A forwarding failure must never reach the backend; the event is dropped.
    }
  }

  // Calls the hook that was there first, then publishes. A failing previous
  // hook is rethrown after the publish so its own caller still sees it.
  function wrapHook(name, publishFor) {
    const previous = typeof backendService[name] === 'function' ? backendService[name] : null;
    const original = backendService[name];
    const wrapper = function forwardingHook(...args) {
      let result;
      let failure = null;
      if (previous) {
        try {
          result = previous.apply(this, args);
        } catch (err) {
          failure = err;
        }
      }
      if (running) {
        try {
          publishFor(args[0]);
        } catch {
          // Dropped, as for stream events.
        }
      }
      if (failure) throw failure;
      return result;
    };
    hooks[name] = { original, wrapper };
    backendService[name] = wrapper;
  }

  function visibleIds(ids, read = isVisible) {
    const list = Array.isArray(ids) ? ids : [];
    const out = [];
    for (const id of list) {
      if (typeof id === 'string' && id && !out.includes(id) && read(id)) out.push(id);
      if (out.length >= SESSIONS_CHANGED_MAX) break;
    }
    return out;
  }

  // Desktop's own "these chats changed" signal: each is asked afresh, so a chat it hid leaves at once.
  function publishSessionsChanged(event) {
    const ids = visibleIds(event && event.session_ids, check);
    if (ids.length) eventBus.publish('sessions_changed', { session_ids: ids }, { ephemeral: false });
  }

  function publishParkedChanged(sessionIds) {
    for (const id of visibleIds(sessionIds)) publish('pending_changed', { stream_id: '' }, id);
  }

  function restoreHook(name) {
    const hook = hooks[name];
    hooks[name] = null;
    // Another wrapper installed after ours keeps its place; ours stays reachable through it.
    if (hook && backendService[name] === hook.wrapper) backendService[name] = hook.original;
  }

  function start() {
    if (running) return;
    running = true;
    listener = onStream;
    backendService.on('chat-stream', listener);
    wrapHook('emitSessionsChanged', publishSessionsChanged);
    wrapHook('onParkedApprovalsChanged', publishParkedChanged);
    for (const name of VISIBILITY_CHANGES) wrapChange(name);
  }

  function stop() {
    if (!running) return;
    running = false;
    const remove = typeof backendService.off === 'function' ? 'off' : 'removeListener';
    backendService[remove]('chat-stream', listener);
    listener = null;
    restoreHook('emitSessionsChanged');
    restoreHook('onParkedApprovalsChanged');
    for (const name of VISIBILITY_CHANGES) restoreChange(name);
    tracked.clear();
    changing.clear();
  }

  return Object.freeze({ start, stop, around, isRunning: () => running });
}

module.exports = { createStreamForwarder };
