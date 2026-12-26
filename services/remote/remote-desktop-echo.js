'use strict';

// Makes a phone-started turn look the same in the open desktop window as one
// typed there (row 229 R1.5). The desktop renderer already draws any turn's
// live stream, approval cards and their clearing, whoever started it. The one
// thing it cannot know is the prompt itself: the row is stored after the
// stream's `started` event and nothing tells an open, cached chat to re-read.
//
// So for each turn Remote Control starts, the first stream event after
// `started` (the prompt row is stored by then) raises Desktop's own
// "these chats changed" push with `messages_changed`, and the renderer
// re-reads that chat's rows. Nothing else about the turn is touched.

// A message that waits its turn has no stream yet, so it is known by its turn.

const TRACKED_MAX = 32;

function createDesktopEcho({ backendService } = {}) {
  if (!backendService || typeof backendService.on !== 'function') throw new TypeError('desktop echo needs the backend service');
  const waiting = new Map(); // stream or turn id -> session id
  const waitingSessions = new Set(); // turns whose stream id was not returned
  let listening = false;

  function announce(sessionId) {
    try {
      backendService.emitSessionsChanged?.({ session_ids: [sessionId], messages_changed: true });
    } catch {
      // The desktop catches up when the turn ends.
    }
  }

  function onStream(event) {
    if (!event || typeof event !== 'object' || event.type === 'started') return;
    const streamId = typeof event.streamId === 'string' ? event.streamId : '';
    const sessionId = typeof event.sessionId === 'string' ? event.sessionId : '';
    const key = [streamId, typeof event.turnId === 'string' ? event.turnId : ''].find((id) => id && waiting.has(id));
    if (key) {
      const owner = waiting.get(key);
      waiting.delete(key);
      announce(owner);
    } else if (sessionId && waitingSessions.delete(sessionId)) {
      announce(sessionId);
    }
  }

  // Called once a phone's send has been accepted.
  function noteTurn({ sessionId, streamId, turnId } = {}) {
    if (!listening || typeof sessionId !== 'string' || !sessionId) return;
    const key = streamId || turnId;
    if (typeof key === 'string' && key) {
      waiting.set(key, sessionId);
      while (waiting.size > TRACKED_MAX) waiting.delete(waiting.keys().next().value);
    } else {
      waitingSessions.add(sessionId);
      while (waitingSessions.size > TRACKED_MAX) waitingSessions.delete(waitingSessions.values().next().value);
    }
  }

  function start() {
    if (listening) return;
    listening = true;
    backendService.on('chat-stream', onStream);
  }

  function stop() {
    if (!listening) return;
    listening = false;
    (backendService.off || backendService.removeListener).call(backendService, 'chat-stream', onStream);
    waiting.clear();
    waitingSessions.clear();
  }

  return Object.freeze({ noteTurn, start, stop, pending: () => waiting.size + waitingSessions.size });
}

module.exports = { createDesktopEcho };
