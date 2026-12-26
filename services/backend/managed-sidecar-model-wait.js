'use strict';

// Split from managed-sidecar-chat-helpers.js (JB-219); the watchdog side is pauseForModelWait there.

const { isHelperSession } = require('./session-type');

// Row 136. A model request that waits for the lane (another chat's request, or a chat that was put
// first) is neither hung nor working, and behind a first chat the wait can be long. The sidecar
// re-asks about once a second: the first `waiting` answer parks the turn's clocks through
// `suspend()` (which returns the resume), and the next admit answer that is not a wait resumes
// them. If the asking stops for `livenessMs` the clocks resume by themselves, so a sidecar that
// died or gave up is still caught by the idle watchdog.
// A wait that lasts MODEL_WAIT_NOTICE_MS is also announced to the chat: `announce(wait)` with
// what `describe()` says it waits behind, again when that changes, and `announce(null)` when it
// ends. A wait behind a hidden helper session (`holderKind: 'helper'`) is announced after
// MODEL_WAIT_HELPER_NOTICE_MS instead: the owner has no chat to look at, so it is named early.
// `describe()` answers null for a wait that is not behind another chat (the reply's own
// helper has the model): that one is not announced.
const MODEL_WAIT_LIVENESS_MS = 15_000;
// An ordinary handover between two chats takes a moment and is not worth a line.
const MODEL_WAIT_NOTICE_MS = 3_000;
const MODEL_WAIT_HELPER_NOTICE_MS = 400;
const HELPER_TITLE_MAX_CODE_POINTS = 80;
// The reasons the sidecar polls through (sidecar/runtime/inference_admission.py).
const MODEL_WAIT_REASONS = new Set(['lane_capacity', 'downstream_capacity']);
function createModelWaitClock({
  suspend, livenessMs = MODEL_WAIT_LIVENESS_MS, setTimer = setTimeout, clearTimer = clearTimeout,
  describe = null, announce = null, now = Date.now,
}) {
  let resume = null;
  let timer = null;
  let closed = false;
  let waitingSince = null;
  let announced = null;
  function tell(wait) {
    try { announce(wait); } catch (_error) { /* a notice never costs the admission answer */ }
  }
  // Clock bookkeeping never changes or loses the admission answer it rides on.
  function end() {
    if (timer) clearTimer(timer);
    timer = null;
    const resumeClocks = resume;
    resume = null;
    try { if (typeof resumeClocks === 'function') resumeClocks(); } catch (_error) { /* the watchdog keeps its own state */ }
    waitingSince = null;
    if (announced !== null) { announced = null; tell(null); }
  }
  function note(params, result) {
    if (closed || params?.kind !== 'inference' || params?.phase !== 'admit') return result;
    if (result?.status !== 'waiting' || !MODEL_WAIT_REASONS.has(result.reason)) {
      end();
      return result;
    }
    try { if (!resume) resume = suspend(); } catch (_error) { return result; }
    if (timer) clearTimer(timer);
    timer = setTimer(end, livenessMs);
    if (typeof timer?.unref === 'function') timer.unref();
    waitingSince ??= now();
    const elapsed = now() - waitingSince;
    if (typeof announce === 'function' && elapsed >= MODEL_WAIT_HELPER_NOTICE_MS) {
      let wait = null;
      try { wait = describe?.() || null; } catch (_error) { /* a wait that cannot be described is not announced */ }
      if (wait && wait.holderKind !== 'helper' && elapsed < MODEL_WAIT_NOTICE_MS) wait = null;
      const key = wait ? JSON.stringify(wait) : null;
      if (key !== announced) { announced = key; tell(wait); }
    }
    return result;
  }
  // The request is over: resume once (which also ends an announced wait: a reply that pauses
  // gets no terminal event), and a late answer parks nothing on a finished turn.
  function close() {
    end();
    closed = true;
  }
  return { note, close };
}

// The stored title of a helper session, for display only: control characters out, capped.
// eslint-disable-next-line no-control-regex -- strip control characters from a stored title.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\p{Cf}]/gu; // \p{Cf}: bidi overrides, zero-width marks
function helperTitleOf(summary) {
  const title = typeof summary?.title === 'string' ? summary.title.replace(CONTROL_CHARS, '').trim() : '';
  return Array.from(title).slice(0, HELPER_TITLE_MAX_CODE_POINTS).join('');
}

// Names the blocker when it is a helper session; a failed lookup reads as an ordinary blocker.
function describeHolder(service, sessionId) {
  try {
    const summary = sessionId ? service.sessionStore?.peekSessionSummary?.(sessionId) : null;
    return isHelperSession(summary) ? { holderKind: 'helper', holderTitle: helperTitleOf(summary) }
      : { holderKind: '', holderTitle: '' };
  } catch (_error) {
    return { holderKind: '', holderTitle: '' };
  }
}

// The chat-stream event behind the wait line (renderer-stream-waiting-line.js). Presentation
// only: `gateway.inferenceWait()` is what the lanes answered, the lanes say who chose.
function createModelWaitNotice(service, runtime, gateway) {
  return {
    describe() {
      const wait = gateway?.inferenceWait?.();
      if (!wait) return null;
      const first = wait.held_for_first ? service.sessionRuntime?.lanes?.firstSession?.() : null;
      const blockingSessionId = wait.blocking_session_id || '';
      return { blockingSessionId, heldForFirst: wait.held_for_first === true, firstSetBy: first?.set_by || '',
        ...describeHolder(service, blockingSessionId) };
    },
    announce(wait) {
      service.emit('chat-stream', { type: 'model_waiting', waitState: wait ? 'waiting' : 'granted',
        ...(wait || {}), ...runtime.getEventBase() });
    },
  };
}

module.exports = { MODEL_WAIT_HELPER_NOTICE_MS, MODEL_WAIT_LIVENESS_MS, MODEL_WAIT_NOTICE_MS, MODEL_WAIT_REASONS,
  createModelWaitClock, createModelWaitNotice, describeHolder };
