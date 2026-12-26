'use strict';

/* services/computer-use/owner-control.js: the owner's side of a computer turn (row 196, S4).
 *
 * The live turn state the frame, the pill and the chat show; the held step while the owner has the mouse
 * (D1 A: Resume carries on in the same turn); and Resume and Stop from the pill or the chat. The service
 * (computer-use-service.js) owns the chats, the mouse lock and the helper; this owns only what the owner sees
 * and answers. A Stop is never downgraded to a pause. */

const { createOwnerHold } = require('./owner-hold');
const fmt = require('./result-format');

const PILL_DRAG_SETTLE_MS = 1500;

/**
 * @param {object} deps
 * @param {object} deps.watch the service's turn watch (turn-watch.js)
 * @param {(sessionId: string) => object|undefined} deps.getChat the service's chat record
 * @param {() => object|null} deps.currentHost the helper host, or null
 * @param {(state: object) => void} [deps.onTurnState]
 * @param {(pt: { x: number, y: number }) => boolean} [deps.isPointOnPill]
 * @param {{ info?: Function, warn?: Function }} [deps.logger]
 * @param {object} [deps.hold] the owner-hold options
 * @param {() => number} [deps.now]
 * @param {{ setTimer?: Function, clearTimer?: Function }} [deps.pillTimers]
 */
function createOwnerControl({
  watch, getChat, currentHost, onTurnState = null, isPointOnPill = null, logger = null, hold: holdOptions = {}, now = Date.now,
  pillTimers: { setTimer = setTimeout, clearTimer = clearTimeout } = {},
}) {
  const hold = createOwnerHold({ now, ...holdOptions });
  // Per chat, the turn they apply to: a Stop pressed before the watch started (F1), and a hold that ran out (F6).
  const stops = new Map();
  const expired = new Map();
  const approvals = new Map(); // sessionId -> { callId, kind, programName, programPath, viewOnly }
  const touched = new Set(); // the chats whose owner used the mouse or keyboard while their card waited
  const cancels = new Map(); // sessionId -> AbortController of the waiting approval
  // sessionId -> { timer (null once the window lapsed), moves, waiters }: a drag Electron reported (will-move).
  const pillDrags = new Map();
  const turnOf = (sessionId) => getChat(sessionId)?.liveTurn || null;

  function logEvent(event, data = {}) {
    try { logger?.info?.(event, data); } catch (_error) { /* logging never breaks a step */ }
  }

  function screenPointOf(chat) {
    const bounds = chat?.target?.bounds;
    if (!bounds || !Number.isFinite(bounds.x) || !Number.isFinite(bounds.y) || !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)) return null;
    return { x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2) };
  }

  /** Tell the frame, the pill and the chat. A live turn is one that has made a computer call. */
  function emit(sessionId, state, action = '', extra = {}) {
    const chat = getChat(sessionId);
    // While the owner has the mouse the pill keeps saying so, and keeps Resume (JB-530).
    if ((state === 'thinking' || state === 'step') && watch.pausedFor(sessionId) === 'owner') state = 'paused';
    if (state === 'idle') {
      if (!chat?.liveTurn) return;
      chat.liveTurn = null;
    }
    try {
      onTurnState?.({
        sessionId, state, action, programName: chat?.target?.grant?.name || '', screenPoint: screenPointOf(chat), ...extra,
      });
    } catch (_error) { /* a listener never breaks a step */ }
  }

  const dragging = (sessionId) => Boolean(pillDrags.get(sessionId)?.timer);

  function closeDragWindow(drag) {
    if (drag.timer) clearTimer(drag.timer);
    drag.timer = null;
    for (const done of drag.waiters.splice(0)) done();
  }

  function dropPillDrag(sessionId) {
    const drag = pillDrags.get(sessionId);
    if (!drag) return;
    pillDrags.delete(sessionId);
    closeDragWindow(drag);
  }

  function beginPillDrag(sessionId) {
    if (!sessionId) return;
    const drag = pillDrags.get(sessionId) || { timer: null, moves: 0, waiters: [] };
    pillDrags.set(sessionId, drag);
    drag.moves += 1;
    if (drag.timer) clearTimer(drag.timer);
    // A drag that never reports its end only closes the window: the helper's latch stays set (fail closed).
    drag.timer = setTimer(() => closeDragWindow(drag), PILL_DRAG_SETTLE_MS);
    drag.timer?.unref?.();
  }

  async function finishPillDrag(sessionId) {
    const drag = pillDrags.get(sessionId);
    if (!drag) return;
    const moves = drag.moves;
    // Still the owner's drag until the helper has answered: what it queued before is not a takeover (JB-489).
    if (watch.pausedFor(sessionId) !== 'stop' && !approvals.has(sessionId)) await watch.clearHelperLatch?.(currentHost(), sessionId);
    if (pillDrags.get(sessionId) === drag && drag.moves === moves) dropPillDrag(sessionId);
  }

  /** Resolves once no pill drag is under way: nothing is sent under the owner's hand (JB-488). */
  function pillSettled(sessionId) {
    if (!dragging(sessionId)) return Promise.resolve();
    return new Promise((resolve) => pillDrags.get(sessionId).waiters.push(resolve));
  }

  /** Whether the owner pressed Stop (pill, chat or the Stop key) in this turn. */
  function stopped(sessionId, turnId) {
    return stopRequested(sessionId, turnId) || (watch.has(sessionId, turnId) && watch.pausedFor(sessionId) === 'stop');
  }

  /** Every Stop: latch it for the turn and settle a waiting approval card (JB-529). */
  function latchStop(sessionId) {
    watch.markPaused(sessionId, 'stop');
    const turnId = turnOf(sessionId);
    if (turnId) stops.set(sessionId, turnId);
    cancels.get(sessionId)?.abort();
    return hold.release(sessionId, 'stopped');
  }

  /** @returns {AbortSignal|null} aborts when the owner presses Stop while the card waits */
  function beginApproval(sessionId, approval) {
    if (!sessionId || !approval) return null;
    const cancel = new AbortController();
    if (stopped(sessionId, turnOf(sessionId))) cancel.abort();
    cancels.set(sessionId, cancel);
    approvals.set(sessionId, approval);
    touched.delete(sessionId);
    logEvent('computer_use.approval_requested', { kind: String(approval.kind || ''), viewOnly: approval.viewOnly === true });
    emit(sessionId, 'approval', '', { approval });
    return cancel.signal;
  }

  async function endApproval(sessionId, callId, { approved = false, unanswered = false } = {}) {
    const current = approvals.get(sessionId);
    if (!current || (callId && current.callId && current.callId !== callId)) return;
    logEvent('computer_use.approval_resolved', { kind: String(current.kind || ''), approved: approved === true });
    // Nobody answered, but somebody was working here: that is the owner's hand, not a press on the card (JB-554).
    if (unanswered && touched.has(sessionId)) watch.markPaused(sessionId, 'owner');
    if (watch.pausedFor(sessionId) !== 'stop') {
      await watch.clearHelperLatch?.(currentHost(), sessionId);
    }
    // Forgotten only now: input the helper queued before the clear answered is the card's, not a takeover (JB-489).
    if (approvals.get(sessionId) !== current) return;
    approvals.delete(sessionId);
    cancels.delete(sessionId);
    if (getChat(sessionId)?.liveTurn) {
      emit(sessionId, watch.pausedFor(sessionId) === 'owner' ? 'paused' : 'step');
    }
  }

  function pointOnPill(fields) {
    if (typeof isPointOnPill !== 'function' || !fields) return false;
    if (!Number.isFinite(fields.x) || !Number.isFinite(fields.y)) return false;
    try { return isPointOnPill({ x: fields.x, y: fields.y }) === true; } catch (_error) { return false; }
  }

  /** The helper saw the owner's input or the Stop chord while `holder` had the mouse. */
  function onWatchEvent(holder, name, fields = {}) {
    const stop = name === 'watch.stop_chord';
    logEvent('computer_use.watch_event', { name, kind: typeof fields?.kind === 'string' ? fields.kind : '' });
    if (stop) {
      latchStop(holder);
      return;
    }
    if (approvals.has(holder)) { if (!pointOnPill(fields)) touched.add(holder); return; }
    // The pointer of a pill drag is the owner moving the pill. The latch stays set until the drag ends.
    if (fields?.kind !== 'key' && dragging(holder)) return;
    // Only a press on the pill is Jenny's own; brushing past it is the owner's hand (JB-488).
    if (fields?.kind === 'button' && pointOnPill(fields)) {
      void watch.clearHelperLatch?.(currentHost(), holder);
      return;
    }
    watch.markPaused(holder, 'owner');
    if (watch.pausedFor(holder) === 'owner') emit(holder, 'paused');
  }

  /**
   * Hold the step open until Resume, Stop, the turn's end or the limit.
   * @returns {Promise<{ status: string, message: string, waitedMs: number, cancelled?: boolean }>}
   */
  async function holdStep(c) {
    if (watch.pausedFor(c.sessionId) === 'stop') return { status: 'stopped_by_user', message: fmt.OWNER_STOPPED, waitedMs: 0 };
    // The owner did not come back within the limit: the rest of this turn answers at once instead of waiting again.
    if (c.turnId && expired.get(c.sessionId) === c.turnId) return { status: 'paused_by_user', message: fmt.OWNER_ACTIVE, waitedMs: 0 };
    logEvent('computer_use.hold_started', { action: c.action });
    emit(c.sessionId, 'paused', c.action);
    const { ended, waitedMs } = await hold.wait(c.sessionId, { signal: c.signal, suspendClocks: c.ctx.suspendTurnClocks });
    logEvent('computer_use.hold_ended', { action: c.action, ended, waitedMs });
    if (ended !== 'resumed') emit(c.sessionId, 'thinking', c.action); // Resume already said so; the pause is over
    if (ended === 'cancelled') return { cancelled: true, waitedMs };
    if (ended === 'resumed') return { status: 'resumed', message: fmt.OWNER_RESUMED, waitedMs };
    if (ended === 'stopped' || watch.pausedFor(c.sessionId) === 'stop') {
      watch.markPaused(c.sessionId, 'stop');
      return { status: 'stopped_by_user', message: fmt.OWNER_STOPPED, waitedMs };
    }
    if (c.turnId) expired.set(c.sessionId, c.turnId);
    return { status: 'paused_by_user', message: fmt.OWNER_ACTIVE, waitedMs };
  }

  /** A Stop pressed in this turn before the watch began; the service latches it once the watch is up. */
  function stopRequested(sessionId, turnId) {
    return Boolean(turnId) && stops.get(sessionId) === turnId;
  }

  /** The owner handed back control. Only an owner pause resumes; a Stop stays. */
  async function resume(sessionId) {
    if (watch.pausedFor(sessionId) !== 'owner') return { ok: true, held: false };
    const host = currentHost();
    if (!host) return { ok: false, reason: 'unavailable' };
    try {
      if (!await watch.resume(host, sessionId)) return { ok: true, held: false };
    } catch (_error) {
      // The helper restarted while the owner had control: start the watch again, which also clears the pause.
      const turnId = turnOf(sessionId);
      if (watch.running() || !turnId || watch.pausedFor(sessionId) !== 'owner') return { ok: false, reason: 'helper_failed' };
      try { await watch.begin(host, sessionId, turnId); } catch (_again) { return { ok: false, reason: 'helper_failed' }; }
    }
    expired.delete(sessionId);
    // The owner may have moved or resized the window while it was theirs: the next input needs a fresh picture.
    const chat = getChat(sessionId);
    if (chat) chat.capturedTurn = null;
    const held = hold.release(sessionId, 'resumed');
    emit(sessionId, 'thinking');
    return { ok: true, held };
  }

  /** Stop from the pill or the chat: as the Stop chord, the held step (or the next one) ends the turn. */
  function stop(sessionId) {
    logEvent('computer_use.owner_stop', {});
    return { ok: true, held: latchStop(sessionId) };
  }

  /** The turn ended or the chat went away: release a held step and say the turn is idle. */
  function end(sessionId) {
    stops.delete(sessionId);
    expired.delete(sessionId);
    approvals.delete(sessionId);
    touched.delete(sessionId);
    cancels.delete(sessionId);
    dropPillDrag(sessionId);
    hold.release(sessionId, 'stopped');
    emit(sessionId, 'idle');
  }

  return {
    emit, onWatchEvent, holdStep, resume, stop, stopRequested, stopped, end,
    beginApproval, endApproval, beginPillDrag, finishPillDrag, pillSettled,
  };
}

module.exports = { createOwnerControl };
