'use strict';

// Decides when a paired phone is told that something waits (row 229 R2.2).
// It watches the event types the bus already carries and asks the push
// service to send a count and a kind, nothing else. No alert goes out while a
// phone holds an open event stream: that phone already sees it.
//
// - An approval, question or plan decision still waiting after
//   PUSH_APPROVAL_DELAY_MS: `approval_waiting` with the number waiting.
// - A turn that ran at least PUSH_LONG_RUN_MS and ended: `run_finished`,
//   unless Desktop is in front of the owner (focused, not minimized, not locked).
// - A Team approval waiting after the same delay: `approval_waiting` on the
//   `team` surface; a mention of the owner or a direct message, gathered over
//   the same delay: `team_mention`. Both stay quiet while Desktop is active.
const { REMOTE_LIMITS } = require('./remote-limits');

const TRACKED_MAX = 64;

function createRemoteAlerts({
  notify,
  countPending,
  isWatched = () => false,
  // True while the owner is at Desktop: the window is focused, not minimized, and the screen is not locked.
  isDesktopActive = () => false,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (typeof notify !== 'function' || typeof countPending !== 'function') {
    throw new TypeError('remote alerts need notify and countPending');
  }
  const started = new Map(); // stream id -> start time
  const teamWaiting = new Map(); // `team\nsession` -> approvals waiting there
  let timer = null;
  let teamTimer = null;
  let mentionTimer = null;
  let mentions = 0;
  let disposed = false;

  function atDesktop() {
    try { return isDesktopActive() === true; } catch { return false; }
  }

  // `quietAtDesktop`: the owner sees this on Desktop already, so it is not sent there.
  function send(input, quietAtDesktop = false) {
    if (disposed || isWatched() || (quietAtDesktop && atDesktop())) return;
    try {
      Promise.resolve(notify(input)).catch(() => {});
    } catch {
      // An alert is best-effort.
    }
  }

  function arm(fire) {
    const handle = setTimer(fire, REMOTE_LIMITS.PUSH_APPROVAL_DELAY_MS);
    handle?.unref?.();
    return handle;
  }

  async function waitingFired() {
    timer = null;
    // A watched phone gets no alert, so the counts are not read for it (R5.2 review).
    if (disposed || isWatched()) return;
    let counts;
    try { counts = await countPending(); } catch { counts = null; }
    const total = ['approvals', 'questions', 'parked']
      .reduce((sum, key) => sum + (Number.isSafeInteger(counts?.[key]) && counts[key] > 0 ? counts[key] : 0), 0);
    if (total > 0) send({ event: 'approval_waiting', count: total, surface: 'personal' });
  }

  function teamWaitingFired() {
    teamTimer = null;
    let total = 0;
    for (const approvals of teamWaiting.values()) total += approvals;
    if (total > 0) send({ event: 'approval_waiting', count: total, surface: 'team' }, true);
  }

  // A Team conversation's waiting approvals, from the pushes the phones get. Only a new approval arms the timer, so a
  // flag that flips on a conversation that already waits does not alert again.
  function observeTeamActivity(payload) {
    const teamId = typeof payload.team_id === 'string' ? payload.team_id : '';
    const sessionId = typeof payload.session_id === 'string' ? payload.session_id : '';
    if (!teamId || !sessionId) return;
    const key = `${teamId}\n${sessionId}`;
    const approvals = Number.isSafeInteger(payload.approvals) && payload.approvals > 0 ? payload.approvals : 0;
    const before = teamWaiting.get(key) || 0;
    teamWaiting.delete(key);
    if (approvals === 0) return;
    teamWaiting.set(key, approvals);
    while (teamWaiting.size > TRACKED_MAX) teamWaiting.delete(teamWaiting.keys().next().value);
    if (approvals > before && teamTimer === null) teamTimer = arm(teamWaitingFired);
  }

  function mentionFired() {
    mentionTimer = null;
    const count = mentions;
    mentions = 0;
    if (count > 0) send({ event: 'team_mention', count, surface: 'team' }, true);
  }

  // A mention of the owner, or a direct message to the owner, in a team Desktop joined. A bare signal.
  function observeTeamMention() {
    if (disposed) return;
    mentions += 1;
    if (mentionTimer === null) mentionTimer = arm(mentionFired);
  }

  // Called for every event the bus publishes.
  function observe(type, payload) {
    if (disposed || !payload || typeof payload !== 'object') return;
    if (type === 'team_activity') { observeTeamActivity(payload); return; }
    const streamId = typeof payload.stream_id === 'string' ? payload.stream_id : '';
    if (type === 'turn_started' && streamId) {
      started.delete(streamId);
      started.set(streamId, now());
      while (started.size > TRACKED_MAX) started.delete(started.keys().next().value);
      return;
    }
    if (type === 'pending_changed') {
      // One timer for all chats: the alert carries a total, not a chat.
      if (timer === null) timer = arm(() => { void waitingFired(); });
      return;
    }
    if (type === 'turn_finished' && streamId) {
      const at = started.get(streamId);
      started.delete(streamId);
      if (at !== undefined && now() - at >= REMOTE_LIMITS.PUSH_LONG_RUN_MS) {
        send({ event: 'run_finished', count: 1, surface: 'personal' }, true);
      }
    }
  }

  function dispose() {
    disposed = true;
    for (const handle of [timer, teamTimer, mentionTimer]) if (handle !== null) clearTimer(handle);
    timer = null;
    teamTimer = null;
    mentionTimer = null;
    mentions = 0;
    started.clear();
    teamWaiting.clear();
  }

  return Object.freeze({ observe, observeTeamMention, dispose });
}

module.exports = { createRemoteAlerts };
