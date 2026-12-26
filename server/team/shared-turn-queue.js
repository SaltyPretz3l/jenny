'use strict';

const crypto = require('node:crypto');

const { hostFailure } = require('../api-contract');
const { memberAuthor } = require('../../services/backend/message-author');
const { readTeamQueue, writeTeamQueue } = require('../../services/backend/session-team-queue');
const { submissionKey } = require('../../services/host/runtime-commands');
const { LIMITS } = require('./collab-contract');
const { validateQueueEntry } = require('./collab-schemas-work');
const { newCollabId } = require('./collab-schemas');

/**
 * Row 223 Phase 1 (C3, C4): the shared "Next up" queue of a project conversation on a team host. There is no driver
 * seat: any writer may ask Jenny at any time. An ask (`chat.send`) that finds Jenny's turn running, or asks already
 * waiting, joins the queue instead of starting a turn; when the turn ends (any end: done, stopped or failed) the
 * host starts the oldest ask as its author's turn. The queue lives on the session record (`team_queue`,
 * services/backend/session-team-queue.js), so a host restart keeps it. After a restart it moves on at team start (the
 * host announces it once its backend is ready: `RESUME_EVENT` on the backend, see `resumeStored`), and again when the
 * conversation is next read or the next turn ends. Nothing that was running is started again: only asks that wait.
 *
 * After a host start the sharing PCs need a moment to connect again: for START_WAIT_MS an ask that no team GPU could
 * run stays at the head of its queue; after that it starts as usual and says that no model was there.
 *
 * An ask leaves the queue, durably, before its turn is started: a crash between the two loses that one ask and never
 * runs it twice. At its start the host checks the asker again as of now (the device still a writer of the
 * conversation, a board still readable, its attachments still the device's own) and drops an ask that fails, with
 * the next one tried at once. A full queue (eight) refuses the ask (`team_queue_full`).
 *
 * - `team.project.queue.edit` { queue_id, prompt }: the author only (`team_queue_not_author`).
 * - `team.project.queue.remove` { queue_id }: the author or a project admin.
 * - `team.project.queue.reorder` { queue_id, position }: the author or a project admin; position counts from 1.
 * An unknown id is `team_queue_not_found`. Each names its project and conversation as the message operations do
 * (conversation-messages.js): the two conversation ids must agree and the conversation must be in the project.
 *
 * Every change publishes `team_conv_queue_changed` { session_id, size[, dropped] } to the conversation's audience;
 * a client reads the queue again from the snapshot (`queue`). Events carry ids and counts only, never a prompt.
 */
const OPERATIONS = Object.freeze(['team.project.queue.edit', 'team.project.queue.remove', 'team.project.queue.reorder']);
const EVENT = 'team_conv_queue_changed';
// The backend event team-main.js emits once the backend is ready (the host's own start, not a member's request).
const RESUME_EVENT = 'team-queues-resume';
const REASONS = Object.freeze({
  full: 'team_queue_full', notAuthor: 'team_queue_not_author', notFound: 'team_queue_not_found',
  promptInvalid: 'team_queue_prompt_invalid', writeFailed: 'team_queue_write_failed',
});
// After a turn ends its lifecycle can take a moment to settle: look again every quarter second for ten seconds, then
// every five seconds while asks wait (a slow settle, disk pressure or a failed write never leaves them stranded).
const SETTLE_MS = 50;
const RETRY_MS = 250;
const RETRIES = 40;
const SLOW_MS = 5000;
const MAX_PENDING = 256;
const START_WAIT_MS = 90_000; // a node's register retry backs off to 60 s
const START_LOOK_MS = 1000;
const SCAN_MAX = 4096; // conversations looked at in the start scan

function createSharedTurnQueue({
  backend, authorize, allows, conversationGate, receipts, runReceipt, queue, resolveAttachments, publish, currentRevision,
  bumpRevision, sessionBusy, submitTurn, canAdmit, timers = { setTimeout, clearTimeout }, now = Date.now,
}) {
  const store = () => backend.sessionStore;
  const pending = new Map(); // sessionId -> timer
  let disposed = false;
  let holdUntil = now() + START_WAIT_MS;

  const { projectOf } = conversationGate;
  const failure = (kind, reason, command, retryable = false) => hostFailure(kind, reason, command.request_id, retryable);
  const entriesOf = (sessionId) => readTeamQueue(store(), sessionId);
  const changed = (sessionId, size, dropped = []) => publish(EVENT,
    { session_id: sessionId, size, ...(dropped.length ? { dropped } : {}) });

  /** Whether an ask in this conversation joins the queue: a turn runs there, or asks already wait. */
  function wants(sessionId) {
    return sessionBusy(sessionId) || entriesOf(sessionId).length > 0;
  }

  /** The queue as a snapshot shows it: each ask in order, without the asking device. */
  function view(sessionId) {
    return entriesOf(sessionId).map(({ device_id: _device, ...entry }, index) => ({ ...entry, position: index + 1 }));
  }

  // ---- moving on ----

  function schedule(sessionId, delay = 0, tries = 0) {
    if (disposed || pending.has(sessionId) || pending.size >= MAX_PENDING) return;
    const timer = timers.setTimeout(() => {
      pending.delete(sessionId);
      drain(sessionId, tries).catch(() => { /* the next turn's end or read tries again */ });
    }, delay);
    timer?.unref?.();
    pending.set(sessionId, timer);
  }

  async function drain(sessionId, tries) {
    if (disposed || !entriesOf(sessionId).length) return;
    if (sessionBusy(sessionId)) {
      schedule(sessionId, tries < RETRIES ? RETRY_MS : SLOW_MS, Math.min(tries + 1, RETRIES));
      return;
    }
    await queue.run(sessionId, () => startNext(sessionId));
  }

  // The submission's last check before it commits: the asking device still writes here, else it throws (refused).
  function stillWriter(sessionId, entry) {
    if (authorize({ device_id: entry.device_id }, 'session.write', { kind: 'session', id: sessionId })?.ok !== true) {
      throw new Error('team_queue_asker_gone');
    }
  }

  // An ask as of now: { attachments } when it may start, null when it is dropped.
  async function admitAtStart(sessionId, entry) {
    if (validateQueueEntry(entry).ok !== true) return null;
    const actor = { device_id: entry.device_id };
    if (authorize(actor, 'session.write', { kind: 'session', id: sessionId })?.ok !== true) return null;
    if (entry.board_id !== null) {
      const projectId = projectOf(sessionId);
      if (!projectId || authorize(actor, 'board.read', { kind: 'project', id: projectId })?.ok !== true) return null;
    }
    if (!entry.attachment_ids.length) return { attachments: [] };
    if (typeof resolveAttachments !== 'function') return null;
    let resolved = await resolveAttachments(entry.attachment_ids, { sessionId, deviceId: entry.device_id });
    if (resolved?.ok === false) return null;
    if (resolved?.ok === true) resolved = resolved.attachments;
    return Array.isArray(resolved) && resolved.length === entry.attachment_ids.length ? { attachments: resolved } : null;
  }

  // Just after a host start: whether this ask still waits for a sharing PC (the pool's read-only probe; no pool, no
  // wait). An asker who may no longer write here is not waited for: the start check drops the ask.
  function awaitsGpu(sessionId, entry) {
    const probe = backend.turnRoute?.eligible;
    if (now() >= holdUntil || typeof probe !== 'function') return false;
    try {
      stillWriter(sessionId, entry);
      const summary = store()?.peekSessionSummary?.(sessionId);
      return probe({ sessionId, memberId: entry.member_id,
        model: typeof summary?.preferred_model === 'string' ? summary.preferred_model : '',
        allowedNodes: Array.isArray(summary?.allowed_nodes) ? summary.allowed_nodes : null }) !== true;
    } catch { return false; }
  }

  // Inside the conversation's queue: the oldest ask that may start becomes a turn; those that may not are dropped.
  async function startNext(sessionId) {
    if (disposed || sessionBusy(sessionId)) return;
    if (!canAdmit()) { schedule(sessionId, SLOW_MS, RETRIES); return; } // disk pressure: look again later
    const dropped = [];
    let entries = entriesOf(sessionId);
    while (entries.length) {
      const [head, ...rest] = entries;
      if (awaitsGpu(sessionId, head)) { schedule(sessionId, Math.min(START_LOOK_MS, holdUntil - now()), RETRIES); break; }
      if (!writeTeamQueue(store(), sessionId, rest)) { schedule(sessionId, SLOW_MS, RETRIES); break; } // never started
      entries = rest;
      const admitted = await admitAtStart(sessionId, head);
      const saved = admitted ? await submitTurn({ sessionId, prompt: head.prompt, attachments: admitted.attachments,
        boardId: head.board_id, author: memberAuthor(head.member_id), idempotencyKey: submissionKey('team-queue', head.queue_id),
        beforeCommit: () => stillWriter(sessionId, head) }).catch(() => null) : null;
      if (saved?.ok) {
        publish('session_changed', { session_id: sessionId, revision: bumpRevision(sessionId), reason: 'chat_saved' });
        changed(sessionId, rest.length, dropped);
        return;
      }
      dropped.push(head.queue_id);
    }
    if (dropped.length) changed(sessionId, entries.length, dropped);
  }

  /** A turn of this conversation ended (the router's terminal stream event). */
  function settled(sessionId) {
    if (entriesOf(sessionId).length) schedule(sessionId, SETTLE_MS);
  }

  /** The conversation was read: a queue a restart left behind moves on when nothing runs. */
  function kick(sessionId) {
    if (!sessionBusy(sessionId) && entriesOf(sessionId).length) schedule(sessionId);
  }

  /**
   * Team start: looks once at the stored queues (at most SCAN_MAX conversations; a listing that fails looks at none) and
   * starts what can, by the way a finished turn does (a conversation still running waits for its turn's end). Answers
   * the number of conversations with asks waiting.
   */
  function resumeStored() {
    holdUntil = now() + START_WAIT_MS;
    let ids;
    try { ids = store()?.getSessionIds?.() ?? store()?.listSessions?.().map((summary) => summary?.id); } catch { return 0; }
    if (!Array.isArray(ids)) return 0;
    let waiting = 0;
    for (const sessionId of ids.slice(0, SCAN_MAX)) {
      // Asks wait only in a project conversation: the index summary says so without loading a record.
      const summary = store()?.peekSessionSummary?.(sessionId);
      if (typeof sessionId !== 'string' || (summary !== undefined && !summary?.project_id) || !entriesOf(sessionId).length) continue;
      waiting += 1;
      schedule(sessionId);
    }
    return waiting;
  }
  const onResume = () => { try { resumeStored(); } catch { /* the next read or turn end tries again */ } };
  if (typeof backend.on === 'function') backend.on(RESUME_EVENT, onResume);

  // ---- joining ----

  /**
   * Inside the ask's receipt and the conversation's queue, after the router admitted it (attachments resolved,
   * board admitted): the ask joins the queue. Answers { ok, accepted, queued, queue_id, position, revision }.
   */
  function enqueue(command, context, { memberId, boardId = null }) {
    const sessionId = command.session_id;
    const entries = entriesOf(sessionId);
    if (entries.length >= LIMITS.QUEUE_MAX) return failure('limit', REASONS.full, command);
    const entry = { queue_id: newCollabId('q_', now(), crypto.randomBytes), member_id: memberId, device_id: context.deviceId,
      prompt: command.params.prompt, board_id: boardId, attachment_ids: [...(command.params.attachment_ids || [])],
      created_at: new Date(now()).toISOString() };
    if (validateQueueEntry(entry).ok !== true) return failure('invalid', REASONS.promptInvalid, command);
    if (!writeTeamQueue(store(), sessionId, [...entries, entry])) return failure('persistence', REASONS.writeFailed, command, true);
    changed(sessionId, entries.length + 1);
    if (!sessionBusy(sessionId)) schedule(sessionId);
    return { ok: true, accepted: true, queued: true, session_id: sessionId, queue_id: entry.queue_id,
      position: entries.length + 1, revision: currentRevision(sessionId) };
  }

  // ---- edit, remove, reorder ----

  const gate = (command, context) => conversationGate.gate(command, context);

  // The caller may change this ask: { entries, index } or { failure }.
  function owned(command, context, { adminToo }) {
    const entries = entriesOf(command.session_id);
    const index = entries.findIndex((entry) => entry.queue_id === command.params.queue_id);
    if (index < 0) return { failure: failure('conflict', REASONS.notFound, command) };
    const memberId = memberAuthor(context?.actor?.member_id)?.member_id;
    if (memberId && entries[index].member_id === memberId) return { entries, index };
    if (adminToo && allows(command, context, 'project.write', { kind: 'project', id: command.params.project_id })) {
      return { entries, index };
    }
    return { failure: failure('forbidden', REASONS.notAuthor, command) };
  }

  function save(command, entries) {
    if (!writeTeamQueue(store(), command.session_id, entries)) return failure('persistence', REASONS.writeFailed, command, true);
    changed(command.session_id, entries.length);
    return { ok: true, queue_id: command.params.queue_id, size: entries.length, revision: currentRevision(command.session_id) };
  }

  const CHANGES = Object.freeze({
    'team.project.queue.edit': (command, context) => {
      const found = owned(command, context, { adminToo: false });
      if (found.failure) return found.failure;
      const entries = [...found.entries];
      const next = { ...entries[found.index], prompt: command.params.prompt };
      if (validateQueueEntry(next).ok !== true) return failure('invalid', REASONS.promptInvalid, command);
      entries[found.index] = next;
      return save(command, entries);
    },
    'team.project.queue.remove': (command, context) => {
      const found = owned(command, context, { adminToo: true });
      return found.failure ?? save(command, found.entries.filter((_, index) => index !== found.index));
    },
    'team.project.queue.reorder': (command, context) => {
      const found = owned(command, context, { adminToo: true });
      if (found.failure) return found.failure;
      const entries = [...found.entries];
      const [moved] = entries.splice(found.index, 1);
      entries.splice(Math.min(command.params.position, entries.length + 1) - 1, 0, moved);
      return save(command, entries);
    },
  });

  async function dispatch(command, context) {
    const previous = receipts.lookup(command, context.deviceId);
    if (previous.found) return previous.result;
    const early = gate(command, context);
    if (early) return early;
    return runReceipt(command, context, () => queue.run(command.session_id, async () =>
      gate(command, context) ?? CHANGES[command.operation](command, context)));
  }

  function dispose() {
    disposed = true;
    if (typeof backend.off === 'function') backend.off(RESUME_EVENT, onResume);
    for (const timer of pending.values()) timers.clearTimeout(timer);
    pending.clear();
  }

  return Object.freeze({ handles: (operation) => OPERATIONS.includes(operation), dispatch, wants, view, enqueue,
    settled, kick, resumeStored, dispose });
}

module.exports = { OPERATIONS, REASONS, RESUME_EVENT, createSharedTurnQueue };
