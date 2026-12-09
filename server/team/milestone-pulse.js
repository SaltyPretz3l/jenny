'use strict';

const crypto = require('node:crypto');

const { PULSE_EVENTS } = require('./collab-contract');
const { isId, isSessionId } = require('./ids');
const { isProjectId } = require('./member-schema');
const { reasonWord } = require('./reason-word');
const { safeLogger } = require('./safe-logger');

// Row 223 Phase 3, decision C9 (TEAM_COLLABORATION_OVERHAUL_2026-12-07.md 3.3): the opt-in milestone pulse. When a
// project admin has turned it on, a quiet system row goes to the project's main channel `chan_<project_id>` as a plan
// is accepted, files are uploaded, a conversation is created, or an approval waits with nobody watching. Off by
// default: `settings.pulseOf(projectId)` (project-settings.js) says whether the project's pulse is on and which events
// it lists, and any doubt reads as off.
//
// `note` is the one entry point; the host hooks (team-approvals.js `onMilestone` for plan, upload and approval, the
// router for conversation) call it and never wait on it. It never rejects and never throws. `post(input)` is the
// channel's own system-row writer (the orchestrator wires it in team-main.js); the row's text is a fixed sentence with
// no name and no number, so the renderer words it from `pulse` { event, count } and the link rides `refs`.
//
// An approval pulse is throttled to one per conversation per ten minutes (a bounded map). Logs carry the event and a
// reason word only: never a row's text, a name or a path.

const FALLBACK = Object.freeze({
  plan: 'Plan accepted',
  upload: 'Files uploaded',
  conversation: 'Project Chat started',
  approval: 'Jenny is waiting for an approval',
});
const APPROVAL_THROTTLE_MS = 10 * 60 * 1000;
const THROTTLE_MAX = 512;
const COUNT_MAX = 1_000_000;

const countOf = (event, count) => (event === 'upload' && typeof count === 'number' && Number.isFinite(count)
  ? Math.min(COUNT_MAX, Math.max(1, Math.trunc(count))) : null);

function createMilestonePulse({ settings, post, logger = null, clock = Date.now, randomBytes = crypto.randomBytes } = {}) {
  if (!settings || typeof settings.pulseOf !== 'function') throw new TypeError('createMilestonePulse requires settings.');
  if (typeof post !== 'function') throw new TypeError('createMilestonePulse requires post.');
  const log = safeLogger(logger);
  const lastApproval = new Map(); // conversation (or project) -> time of its last approval pulse, oldest first
  let disposed = false;

  const failed = (event, reason) => log('WARN', 'team.pulse.failed', { event, reason });

  // True (and the time is kept) when an approval pulse may go for this key now.
  function throttleAllows(key) {
    const now = clock();
    const last = lastApproval.get(key);
    if (last !== undefined && now - last < APPROVAL_THROTTLE_MS && now >= last) return false;
    lastApproval.delete(key);
    lastApproval.set(key, now);
    while (lastApproval.size > THROTTLE_MAX) lastApproval.delete(lastApproval.keys().next().value);
    return true;
  }

  async function note({ event, projectId, actorMemberId, sessionId = null, count = null } = {}) {
    try {
      if (disposed || !PULSE_EVENTS.includes(event) || !isProjectId(projectId) || !isId('member', actorMemberId)) return;
      const pulse = settings.pulseOf(projectId);
      if (pulse?.enabled !== true || !Array.isArray(pulse.events) || !pulse.events.includes(event)) return;
      const linked = isSessionId(sessionId) ? sessionId : null;
      if (event === 'approval' && !throttleAllows(linked ?? projectId)) return;
      const answer = await post({ channelId: `chan_${projectId}`, actorId: actorMemberId, authorKind: 'system',
        requestId: `pulse_${randomBytes(8).toString('hex')}`, text: FALLBACK[event],
        pulse: { event, count: countOf(event, count) },
        refs: linked ? [{ kind: 'conversation', session_id: linked }] : [] });
      if (answer?.ok === false) {
        failed(event, reasonWord(answer.error?.reason, 'post_refused'));
      }
    } catch {
      failed(typeof event === 'string' && PULSE_EVENTS.includes(event) ? event : 'unknown', 'post_threw');
    }
  }

  /** After this, `note` does nothing (host stop). */
  function dispose() {
    disposed = true;
    lastApproval.clear();
  }

  return Object.freeze({ note, dispose });
}

module.exports = { APPROVAL_THROTTLE_MS, FALLBACK, createMilestonePulse };
