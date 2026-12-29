'use strict';

// The messages of one chat that wait for the reply that is running (row 277, G8). There is one queue, the session
// runtime's own: what a phone adds shows in Desktop's strip and what Desktop queued shows on a phone. A phone without
// Full control may rewrite only a message a phone queued, since one from the PC may use tools that phone's turns never
// get; it may take any of them back, as it may stop a reply.
const crypto = require('node:crypto');
const { remoteError, isRemoteError } = require('./remote-errors');
const { usesDesktopOnlyFamily, mayDrivePc } = require('./remote-policy');
const { NO_AUTHORITY, PC_TOOLS, FULL } = require('./remote-authority');
const { KIB, REMOTE_LIMITS } = require('./remote-limits');
const { cleanText } = require('./remote-snapshot-projector');
const { isUserMessage } = require('../session-runtime/contracts');

// Logged as any edit of a message is (JB-546).
const FULL_ONLY = Object.freeze({ requirement: FULL, off: 'full_off', action: 'chat_edit' });
const LIVE = new Set(['running', 'pending', 'paused']);
const READ_LIMIT = 100;
// R5.2: runs come newest first, 100 to a page. A live run older than the newest 100 is found by reading on, up to this
// many pages (500 runs of one chat); the scan stops at the first page that holds the run Pause and Resume act on.
const READ_PAGES_MAX = 5;
const QUEUE_MAX = 20;
const QUEUE_BYTES_MAX = 512 * KIB;

const sequenceOf = (row) => (Number.isSafeInteger(row.submission_sequence) ? row.submission_sequence : 0);

// Per runtime store and chat, what the last read learned of each run that is not running, kept while its revision holds.
// The store itself remembers eight records and reads the rest from disk, once per row for every phone that looks.
const seen = new WeakMap();
const SEEN_CHATS_MAX = 8;

function seenIn(store, sessionId) {
  if (!store) return new Map();
  if (!seen.has(store)) seen.set(store, new Map());
  return seen.get(store).get(sessionId) || new Map();
}

function remember(store, sessionId, runs) {
  const chats = store && seen.get(store);
  if (!chats) return;
  chats.delete(sessionId);
  if (runs.size) chats.set(sessionId, runs);
  if (chats.size > SEEN_CHATS_MAX) chats.delete(chats.keys().next().value);
}

function recordOf(backendService, workId) {
  try { return backendService.sessionRuntime?.store?.get?.(workId) || null; } catch { return null; }
}

// Accepted, and never started. A resumed reply is `pending` too for a moment, but has an attempt.
const isUnstarted = (record) => Boolean(record) && (record.status === 'pending' || record.status === 'paused') && !record.attempt;
// A message waiting its turn. What Jenny starts by herself (a scheduled check, a digest) waits in the same line, and its
// instructions are not a message: no phone sees them or takes them back.
const isWaiting = (record) => isUnstarted(record) && isUserMessage(record.input);

// The person's words. What the model gets may say more (a command's instructions, a file's text); such a message is
// shown by its words and cannot be rewritten here, since a rewrite would replace both.
function wordsOf(record) {
  const { prompt = '', visiblePrompt } = record.input.request;
  const text = typeof visiblePrompt === 'string' && visiblePrompt ? visiblePrompt : String(prompt || '');
  return { text, plain: Boolean(text) && text === prompt };
}

// What a message without words is shown by.
const filesOf = (record) => (Array.isArray(record.input.request.attachments) ? record.input.request.attachments : [])
  .slice(0, REMOTE_LIMITS.ATTACHMENTS_PER_SEND).map((item) => cleanText(item?.displayName, REMOTE_LIMITS.UPLOAD_NAME_MAX)).filter(Boolean);

const fromPhone = (record) => record?.input?.request?.remoteControl === true;

// What the list needs of a run. A text past the budget is listed by its first words, so only those are kept.
function factsOf(backendService, row) {
  const record = recordOf(backendService, row.work_id);
  if (!record) return null;
  const own = isUnstarted(record) && !isWaiting(record) && record.status === 'pending';
  if (!isWaiting(record)) return { revision: row.revision, waiting: false, own };
  const { text, plain } = wordsOf(record);
  const bytes = Buffer.byteLength(text, 'utf8');
  return {
    revision: row.revision, waiting: true, own, plain, bytes, text: bytes <= QUEUE_BYTES_MAX ? text : text.slice(0, 200), phone: fromPhone(record),
    ...(text ? {} : { files: filesOf(record) }),
  };
}

// What a snapshot says about the chat's runs: `work`, the newest one that Pause and Resume act on (its id, revision and
// state only), and `queue`, the messages waiting behind it, oldest first. A failed read shows neither, so the phone
// offers no control rather than a wrong one.
function readRuns(backendService, sessionId, { full = false } = {}) {
  const none = { work: null, queue: [] };
  const service = backendService.runtimeApplicationService;
  if (!service || typeof service.getSnapshot !== 'function') return none;
  const store = backendService.sessionRuntime?.store;
  const before = seenIn(store, sessionId);
  const now = new Map();
  let newest = null;
  const waiting = [];
  try {
    let cursor = null;
    // Synchronous pages of one index revision, so the cursor cannot go stale between them.
    for (let page = 0; page < READ_PAGES_MAX && !newest; page += 1) {
      const snapshot = service.getSnapshot({ session_id: sessionId, limit: READ_LIMIT, ...(cursor ? { cursor } : {}) });
      if (!snapshot || snapshot.ok !== true || !Array.isArray(snapshot.work)) return none;
      for (const row of snapshot.work) {
        if (!row || row.session_id !== sessionId || !LIVE.has(row.status)) continue;
        if (typeof row.work_id !== 'string' || !Number.isSafeInteger(row.revision)) continue;
        let facts = null;
        if (row.status !== 'running') {
          const known = before.get(row.work_id);
          facts = known?.revision === row.revision ? known : factsOf(backendService, row);
          if (facts) now.set(row.work_id, facts);
        }
        if (facts?.waiting) waiting.push({ row, facts });
        // Jenny's own turn that has not begun is not the reply that Pause would stop.
        else if (!facts?.own && (!newest || sequenceOf(row) > sequenceOf(newest))) newest = row;
      }
      cursor = typeof snapshot.next_cursor === 'string' && snapshot.next_cursor ? snapshot.next_cursor : null;
      if (!cursor) break;
    }
  } catch {
    return none;
  }
  remember(store, sessionId, now);
  let bytes = 0;
  const queue = [];
  for (const { row, facts } of waiting.sort((a, b) => sequenceOf(a.row) - sequenceOf(b.row)).slice(0, QUEUE_MAX)) {
    const { text } = facts;
    bytes += facts.bytes;
    // Past the budget a message is still listed, by its first words, and cannot be rewritten from here.
    const whole = bytes <= QUEUE_BYTES_MAX;
    queue.push({
      work_id: row.work_id,
      revision: row.revision,
      state: row.status === 'paused' ? 'paused' : 'waiting',
      text: whole ? text : text.slice(0, 200),
      ...(facts.files?.length ? { files: facts.files } : {}),
      can_edit: whole && facts.plain && (full || facts.phone),
    });
  }
  return {
    work: newest ? { work_id: newest.work_id, revision: newest.revision, state: newest.status, resumable: newest.resumable === true } : null,
    queue,
  };
}

function createRemoteQueueAdapter({ backendService, sessionAccess, turns } = {}) {
  if (!backendService || !sessionAccess || !turns) throw new TypeError('the queue adapter needs the backend, session access and the turn adapter');

  // Desktop's strip and every other phone read the queue again.
  function changed(sessionId) {
    backendService.emitSessionsChanged?.({ session_ids: [sessionId], queue_changed: true });
  }

  async function add(actor, params, { authority = NO_AUTHORITY, requestId = '' } = {}) {
    const runtime = backendService.sessionRuntime;
    if (typeof runtime?.submit !== 'function') throw remoteError('not_reachable', 'queue_unavailable');
    const { summary, payload, full, attachments } = await turns.prepare(actor, params, authority);
    // The same request sent twice (a lost answer) is one message: the runtime answers it with the first.
    const idempotencyKey = `remote_${crypto.createHash('sha256').update(`${actor.device_id}\n${requestId}`).digest('hex').slice(0, 40)}`;
    let accepted;
    try {
      // The prompt is the person's own words, and only a visible prompt may show on the desktop's waiting row.
      accepted = await runtime.submit({ ...payload, visiblePrompt: payload.prompt }, { idempotencyKey, remoteControl: !full, remoteDevice: true });
    } catch (err) {
      // With no certain refusal the message may be waiting already, and its files with it.
      if (err?.submissionOutcome !== 'unknown') turns.releaseSaved(attachments);
      if ([err?.code, err?.message].includes('session_pending_capacity')) throw remoteError('invalid_request', 'queue_full');
      throw remoteError('not_reachable', 'backend');
    }
    turns.noteTurn({ sessionId: summary.id, turnId: accepted.turn_id });
    changed(summary.id);
    return { work_id: accepted.work_id, revision: accepted.revision, state: 'waiting' };
  }

  // The waiting message the phone names, or a refusal: another chat's is unknown, a started one is no longer waiting.
  function requireWaiting(sessionId, params) {
    const record = recordOf(backendService, params.work_id);
    if (!record || record.session_id !== sessionId || !isUserMessage(record.input)) throw remoteError('not_found');
    if (!isWaiting(record)) throw remoteError('invalid_request', 'not_waiting');
    return record;
  }

  // The runtime words every other refusal the same way, so whether it has started meanwhile is asked again.
  function refusal(answer, workId) {
    if (answer?.error?.reason === 'revision_conflict') return remoteError('stale_approval', 'revision');
    const record = recordOf(backendService, workId);
    return record && !isWaiting(record) ? remoteError('invalid_request', 'not_waiting') : remoteError('not_reachable', 'backend');
  }

  async function ask(method, payload) {
    const service = backendService.runtimeApplicationService;
    if (typeof service?.[method] !== 'function') throw remoteError('not_reachable', 'backend');
    let answer;
    try { answer = await service[method](payload); } catch (err) {
      if (isRemoteError(err)) throw err;
      throw remoteError('not_reachable', 'backend');
    }
    if (answer?.ok !== true) throw refusal(answer, payload.work_id);
    return answer;
  }

  async function edit(_actor, params, { authority = NO_AUTHORITY } = {}) {
    const summary = sessionAccess.requireVisible(params.session_id);
    if (!params.text.trim()) throw remoteError('invalid_request', 'empty_prompt');
    const record = requireWaiting(summary.id, params);
    if (!fromPhone(record)) {
      authority.demand(FULL_ONLY);
      if (usesDesktopOnlyFamily(summary) || mayDrivePc(record.input.request)) authority.demand(PC_TOOLS, summary.id);
    }
    if (!wordsOf(record).plain) throw remoteError('invalid_request', 'cannot_edit');
    const answer = await ask('updatePending', { work_id: params.work_id, expected_revision: params.expected_revision, prompt: params.text });
    // Desktop drew the old words when it sent this one, so it reads the message again once it starts.
    turns.noteTurn({ sessionId: summary.id, turnId: record.turn_id });
    changed(summary.id);
    return { work_id: params.work_id, revision: answer.revision };
  }

  async function remove(_actor, params) {
    const summary = sessionAccess.requireVisible(params.session_id);
    requireWaiting(summary.id, params);
    await ask('cancel', { work_id: params.work_id, expected_revision: params.expected_revision });
    changed(summary.id);
    return { removed: true };
  }

  const handlers = Object.freeze({ 'chat.queue_add': add, 'chat.queue_edit': edit, 'chat.queue_remove': remove });
  return Object.freeze({ handlers });
}

module.exports = { createRemoteQueueAdapter, readRuns };
