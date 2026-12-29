'use strict';

// Row 257 Wave 2 checkpoint 2A: a chat's helpers read and messaged by helper SESSION, with no live stream binding.
// The Helpers monitor addresses a helper by the id of its hidden session; the type of that session (not the
// listing) marks it a helper and its `helper_meta.parent_session_id` says which chat it hangs under. An unknown id,
// an ordinary chat and another chat's helper all answer the same `not_found`, so none of this probes.
// Reads only: the session store and the runtime store are never written. Titles, prompts, steps and answers are
// another session's model text, so they leave here bounded and cleaned, and none of it is logged.
// The control service owns the receipts, the action cache and the in-flight sends; they come in as ports.

const { helpersOf, ownMessages } = require('./helper-session-list');
const { describeHolder } = require('./managed-sidecar-model-wait');
const { CHILD_WORK_ID_RE, attemptOf: chainOf, isHelperSession } = require('./session-type');
const { helperReport, lastTurnId } = require('./session-report-records');
const { helperFailure } = require('./helper-failure');
const { buildTranscript, cleanText, oncePerCall, summarizeTurn } = require('./subagent-helper-transcript');
const { openWorkBySession, validId, MAX_LIST } = require('./subagent-background-helpers');
const {
  MAX_MESSAGES_PER_ATTEMPT, captureSessionAuthority, cleanId, cloneReceipts, digestOf, hasClosedKeys, sanitizeExcerpt,
  validateMessagePayload,
} = require('./subagent-control-helpers');
const { TERMINAL } = require('../session-runtime/terminal-retention-contract');
const { stopReasonOf } = require('../session-runtime/helper-root');
const { boundedText, firstPrompt, labelOrNull, latestSteps } = require('../chat-workspace-linked-detail');
const { isRecord } = require('../value-utils');

const MAX_SETTLED_STEP_READS = 8; // settled helpers whose transcript is read for a last step
const MAX_SETTLED_RECORDS = 256; // finished work records kept in memory: they never change, and each is a disk read
const MAX_ANSWER_CHARS = 32000;
const LIST_KEYS = new Set(['sessionId']);
const DETAIL_KEYS = new Set(['sessionId', 'helperSessionId', 'transcript']);
const MESSAGE_HELPER_KEYS = new Set(['sessionId', 'helperSessionId', 'actionId', 'text']);
const TERMINAL_REASONS = new Set(['owner_stopped', 'parent_cancelled', 'deadline_exceeded', 'project_root_changed',
  'project_deleted', 'session_deleted']);
const INTERRUPTED_REASONS = new Set(['sidecar_lost', 'interrupted']);
const USAGE_INTS = ['input_tokens', 'output_tokens', 'total_tokens'];
const invalid = () => ({ ok: false, reason: 'invalid' });
const notFound = () => ({ ok: false, reason: 'not_found' });
const refusal = (reason, extra = {}) => ({ ok: false, status: 'not_delivered', reason, ...extra });

// Owner messages that hold a place under the per-attempt cap: counted, queued or included receipts, plus the sends
// still being delivered (so concurrent sends cannot all pass before any receipt lands).
function acceptedCount(receiptsByAttempt, sendingByAttempt, attemptId) {
  return (receiptsByAttempt.get(attemptId) || []).filter((r) => r.counted === true || r.status === 'queued' || r.status === 'included').length
    + (sendingByAttempt.get(attemptId)?.size || 0);
}

function stateOf(record) {
  if (!record) return 'unknown';
  const { status } = record;
  if (!TERMINAL.has(status) && record.control_request?.kind === 'cancel') return 'stopping';
  if (status === 'paused' && record.recovery?.kind === 'restart_paused') return 'restart_paused';
  if (status === 'pending' || status === 'paused') return 'queued';
  if (status === 'failed') return INTERRUPTED_REASONS.has(stopReasonOf(record)) ? 'interrupted' : 'failed';
  return ['running', 'completed', 'cancelled', 'needs_attention'].includes(status) ? status : 'unknown';
}

const timeOf = (value) => (typeof value === 'string' && value ? value : Number.isFinite(value) ? value : null);

function createHelperDirectory({ backendService, log = () => {}, unavailable = () => false, capabilitiesFor = () => ({}),
  helperMail, receipts } = {}) {
  const { byAttempt, sending, pending, lookup, remember, record: recordReceipt, emit } = receipts;
  const sessionStore = () => backendService?.sessionStore;
  const runtimeStore = () => backendService?.sessionRuntime?.store;
  const settledRecords = new Map(); // work id -> its finished record (the store re-reads a finished one from disk)
  const workIdOf = (summary, found) => (CHILD_WORK_ID_RE.test(summary.helper_meta?.helper_id || '') ? summary.helper_meta.helper_id : (found?.work_id || ''));
  const providerOf = (summary, found) => labelOrNull(found?.input?.route?.provider_id) || labelOrNull(summary.provider);
  const modelOf = (summary) => labelOrNull(summary.last_model_used) || labelOrNull(summary.preferred_model);

  function helperSummaryOf(sessionId, helperSessionId) {
    try {
      const summary = sessionStore()?.peekSessionSummary?.(helperSessionId);
      return isHelperSession(summary) && summary.helper_meta?.parent_session_id === sessionId ? summary : null;
    } catch { return null; }
  }

  // The helper's runtime work record (a helper has exactly one turn), or null: the open work the one-page read found,
  // else the work its own meta names, else its newest work. A record of another session is never used.
  function recordOf(summary, open) {
    const store = runtimeStore();
    const read = (workId) => {
      const kept = settledRecords.get(workId);
      if (kept) return kept.session_id === summary.id ? kept : null;
      try {
        const found = validId(workId) ? store.get(workId) : null;
        if (!found || found.session_id !== summary.id) return null;
        if (TERMINAL.has(found.status)) {
          if (settledRecords.size >= MAX_SETTLED_RECORDS) settledRecords.delete(settledRecords.keys().next().value);
          settledRecords.set(workId, found);
        }
        return found;
      } catch { return null; }
    };
    const named = summary.helper_meta?.helper_id || summary.promoted_from?.helper_id; // a promoted chat keeps its work id
    const first = open?.get(summary.id)?.work_id || (CHILD_WORK_ID_RE.test(named || '') ? named : '');
    const found = read(first);
    if (found) return found;
    try {
      const page = store?.listSummaries?.({ sessionId: summary.id, limit: 1 });
      return read(Array.isArray(page?.items) ? page.items[0]?.work_id : '');
    } catch { return null; }
  }

  const isBackground = (found) => {
    try { return backendService.sessionRuntime.children.isDetached(found) === true; } catch { return false; }
  };

  const writeOf = (summary) => { try { return backendService.helperWorktrees?.describe(summary) || null; } catch { return null; } };
  // The approval this helper waits on (row 186's store), by id: the monitor shows its card and answers it.
  function approvalOf(helperSessionId) {
    try {
      const store = backendService.parkedDecisions;
      const [waiting] = store?.available?.() === true ? store.list({ session_id: helperSessionId, statuses: ['parked'] }) : [];
      return waiting ? { parkedId: waiting.parked_id, tool: waiting.tool_name } : null;
    } catch { return null; }
  }

  function entryOf(summary, found, messages) {
    const settled = !found || TERMINAL.has(found.status);
    const call = found?.input?.request?.runtimeHelper;
    const reason = found && ['cancelled', 'failed'].includes(found.status) ? stopReasonOf(found) : '';
    const last = messages ? latestSteps(messages, { lastOnly: true }).steps.at(-1) : null;
    const chain = chainOf(summary);
    const state = stateOf(found);
    return {
      helperSessionId: summary.id,
      workId: workIdOf(summary, found),
      title: describeHolder(backendService, summary.id).holderTitle,
      state,
      background: found ? isBackground(found) : false,
      model: modelOf(summary),
      provider: providerOf(summary, found),
      effort: labelOrNull(summary.reasoning_effort),
      startedAt: timeOf(found?.started_at ?? found?.created_at),
      endedAt: found && settled ? timeOf(found.updated_at) : null,
      lastStep: last ? { tool: last.tool_name, summary: last.summary } : null,
      // The helper said it did not finish, or its turn ended on its step budget; false when no transcript was read.
      partial: Boolean(messages) && state === 'completed' && helperReport(messages, found.turn_id || lastTurnId(messages)).partial,
      terminalReason: TERMINAL_REASONS.has(reason) ? reason : '',
      toolCallId: cleanId(call?.tool_call_id, 128),
      ordinal: Number.isSafeInteger(call?.ordinal) && call.ordinal >= 0 ? call.ordinal : 0,
      promotedChatId: '',
      promotedAt: null,
      // Row 257 Wave 3: the chain this attempt belongs to (its first work id), its number, how it continued its
      // source, and whether its transcript was pruned to a compact report.
      helperId: chain?.helperId || workIdOf(summary, found),
      attempt: chain?.number || 1,
      pruned: Boolean(summary.helper_pruned_at),
      ...(summary.helper_meta?.fork ? { copiedChat: true } : {}),
      // Wave 4: where it writes and what became of its edits; null for a reading helper.
      write: writeOf(summary),
      approval: settled ? null : approvalOf(summary.id),
      // Wave 5: the specialist it runs as. Only its reference is kept with a helper.
      ...(summary.helper_meta?.specialist_ref ? { specialistRef: summary.helper_meta.specialist_ref } : {}),
    };
  }

  // Row 257 2F: a helper the owner opened as a chat stays in its old chat's list as a receipt that links to the chat.
  // Found by one pass over the index summaries (no transcript is read), named by the chat's own breadcrumb.
  const promotedOf = (sessionId) => sessionStore()?.listPromotedFrom?.(sessionId) || [];

  function receiptOf(summary, open) {
    const found = recordOf(summary, open);
    const promotedAt = summary.promoted_from.promoted_at; // validated by the store; the receipt ends when it was opened
    const promotedWork = CHILD_WORK_ID_RE.test(summary.promoted_from.helper_id) ? summary.promoted_from.helper_id : '';
    // The chat it became keeps no write state: unless its work says it only read, what it wrote in the project is not known.
    const unknown = !found || Boolean(found.input?.request?.runtimeChildWrite);
    return { ...entryOf(summary, found, null), ...(unknown ? { editsUnknown: true } : {}), workId: promotedWork, helperId: promotedWork, attempt: 1,
      title: boundedText(summary.title, 120)?.text || '', state: 'promoted', background: false, endedAt: promotedAt, promotedChatId: summary.id, promotedAt };
  }

  // Read-only and cache-neutral: a list of many helpers must not evict the chat the owner is in from the session cache.
  const readMessages = (helperSessionId) => oncePerCall(ownMessages(sessionStore().peekSession(helperSessionId)));

  // The chat's helper sessions and the receipts of those opened as chats, newest first (a receipt by when it was opened),
  // settled ones included. The transcript is read (for the last step) only for helpers that are not finished and the few
  // newest finished ones.
  function list(raw) {
    if (!hasClosedKeys(raw, LIST_KEYS) || !validId(raw.sessionId)) return invalid();
    const open = openWorkBySession(backendService);
    const keyOf = (summary) => String((summary.promoted_from ? summary.promoted_from.promoted_at : summary.updated_at) || '');
    const rows = [...helpersOf(sessionStore(), raw.sessionId), ...promotedOf(raw.sessionId)]
      .sort((left, right) => keyOf(right).localeCompare(keyOf(left))).slice(0, MAX_LIST);
    let settledReads = 0;
    const helpers = [];
    for (const summary of rows) {
      if (!isHelperSession(summary)) { helpers.push(receiptOf(summary, open)); continue; }
      const found = recordOf(summary, open);
      const settled = !found || TERMINAL.has(found.status);
      let messages = null;
      if (!settled || settledReads < MAX_SETTLED_STEP_READS) {
        if (settled) settledReads += 1;
        try { messages = readMessages(summary.id); } catch { messages = null; }
      }
      helpers.push(entryOf(summary, found, messages));
    }
    const left = sessionStore().peekSession?.(raw.sessionId)?.helper_paths;
    return { ok: true, helpers, ...(left ? { deletedPaths: [...left.paths], deletedPathsCut: left.paths_cut === true } : {}) };
  }

  // A saved chat seldom carries its tokens; the usage history keeps them per finished turn, newest first.
  function usageOf(messages, sessionId) {
    const recorded = () => (sessionId && backendService.usageHistory?.getExportRows?.({ sessionId, scope: 'session', limit: 1, turnsOnly: true })?.rows) || [];
    for (const message of [...messages.filter((row) => row?.role === 'assistant').reverse(), ...recorded().map((usage) => ({ usage }))]) {
      if (!isRecord(message.usage)) continue;
      const usage = {};
      for (const key of USAGE_INTS) if (Number.isSafeInteger(message.usage[key]) && message.usage[key] >= 0) usage[key] = message.usage[key];
      for (const key of ['provider', 'model']) {
        const label = labelOrNull(message.usage[key]);
        if (label) usage[key] = label;
      }
      return Object.keys(usage).length ? usage : null;
    }
    return null;
  }

  // The helper's report, in its own words. An unknown turn reads the last assistant message.
  function answerOf(messages, turnId) {
    const text = turnId ? helperReport(messages, turnId).text
      : messages.findLast((row) => row?.role === 'assistant' && !row.tool_call)?.content;
    return cleanText(typeof text === 'string' ? text : '', MAX_ANSWER_CHARS);
  }

  function detail(raw) {
    if (!hasClosedKeys(raw, DETAIL_KEYS) || !validId(raw.sessionId) || !validId(raw.helperSessionId)
      || !['boolean', 'undefined'].includes(typeof raw.transcript)) return invalid();
    const summary = helperSummaryOf(raw.sessionId, raw.helperSessionId);
    if (!summary) return notFound();
    try {
      const found = recordOf(summary, openWorkBySession(backendService));
      const messages = readMessages(summary.id);
      const { steps, total } = latestSteps(messages);
      const turnId = found?.turn_id || lastTurnId(messages);
      const turn = turnId ? messages.filter((row) => row?.turn_id === turnId) : messages;
      const answer = answerOf(messages, turnId);
      const entry = entryOf(summary, found, messages);
      const live = Boolean(found) && !TERMINAL.has(found.status);
      const helper = { ...entry, prompt: firstPrompt(messages), steps, stepCount: total,
        answer: answer?.text ?? null, answerTruncated: answer?.cut === true, usage: usageOf(messages, !found || TERMINAL.has(found.status) ? summary.id : ''),
        // A helper whose work record is gone still has its own error row.
        failure: ['failed', 'unknown'].includes(entry.state) ? helperFailure(messages, turnId) : null, ...summarizeTurn(turn, { live }) };
      if (raw.transcript === true) {
        const { entries, dropped } = buildTranscript(turn, { live });
        Object.assign(helper, { transcript: entries, transcriptDropped: dropped });
      }
      return { ok: true, helper };
    } catch {
      log('WARN', 'subagent.helper_detail_failed', {});
      return { ok: false, reason: 'unavailable' };
    }
  }

  // The owner's message to a helper, through its session's mail. The receipt key is the helper's work id, so the
  // receipts and the `messages` event read like any attempt's.
  async function deliver({ sessionId, helperSessionId, workId, actionId, text, digest, provider, model }) {
    const res = await helperMail.send({ sessionId, attemptId: workId }, helperSessionId, actionId, text);
    if (unavailable()) return refusal('host_not_allowed', { attemptId: workId, actionId });
    const { excerpt, truncated } = sanitizeExcerpt(text);
    let status = res.ok === true && res.status === 'queued' ? 'queued' : res.status === 'unknown' ? 'delivery_unknown' : 'not_delivered';
    let reason = res.reason ? String(res.reason).slice(0, 64) : '';
    let iteration = null;
    const key = `${workId}:${actionId}`;
    const early = pending.get(key); // a receipt change that beat this receipt (the helper's turn read the mail at once)
    if (early) {
      pending.delete(key);
      if (early.status === 'included' || (early.status === 'not_delivered' && early.reason === 'truncated_from_prompt') || status === 'queued') {
        status = early.status; reason = early.reason || reason; iteration = early.iteration;
      }
    } else if (status === 'queued') {
      // The helper may have ended while the mail was sent: then nothing will read it, and it must not hold a place.
      let now;
      try { now = runtimeStore()?.get(workId) || null; } catch { now = null; }
      if (!now || TERMINAL.has(now.status)) { status = 'not_delivered'; reason = 'settled_before_inclusion'; }
    }
    const entry = {
      action_id: actionId, status, sender: 'owner', excerpt, counted: status === 'queued' || status === 'included',
      ...(truncated ? { truncated: true } : {}), ...(reason ? { reason } : {}),
      ...(iteration != null ? { iteration } : {}), provider, model,
    };
    const alive = Boolean(captureSessionAuthority(backendService, sessionId));
    const receipt = alive ? recordReceipt(workId, entry, sessionId) : entry;
    if (alive) emit({ kind: 'messages', sessionId, attemptId: workId, messages: cloneReceipts(byAttempt.get(workId)) });
    const { counted: _counted, ...publicReceipt } = receipt;
    const outcome = { ok: status === 'queued' || status === 'included', status, ...(reason ? { reason } : {}),
      attemptId: workId, actionId, receipt: publicReceipt, provider, model };
    if (status !== 'delivery_unknown') remember(workId, actionId, digest, outcome);
    return outcome;
  }

  // -> the outcome shape of sendMessage. A refusal is checked before anything is reserved.
  async function message(raw) {
    if (!hasClosedKeys(raw, MESSAGE_HELPER_KEYS) || !validId(raw.sessionId) || !validId(raw.helperSessionId)) return invalid();
    const parsed = validateMessagePayload({ sessionId: raw.sessionId, controlRef: 'helper', actionId: raw.actionId, text: raw.text });
    if (parsed.reason === 'invalid_params') return invalid();
    if (parsed.reason) return refusal(parsed.reason);
    const { sessionId, actionId, text } = parsed;
    const { helperSessionId } = raw;
    const summary = helperSummaryOf(sessionId, helperSessionId);
    if (!summary) return refusal('not_found');
    const found = recordOf(summary, null);
    const workId = workIdOf(summary, found);
    const digest = digestOf({ action: 'message_helper', sessionId, helperSessionId, workId, text });
    const cached = workId ? lookup(workId, actionId, digest) : null;
    if (cached) return cached;
    const inFlightSame = sending.get(workId)?.get(actionId);
    if (inFlightSame) return inFlightSame.digest === digest ? inFlightSame.promise : { ok: false, status: 'rejected', reason: 'action_id_conflict' };
    const ids = { attemptId: workId, actionId };
    if (!capabilitiesFor().message) return refusal('capability_disabled', ids);
    if (!found || !workId || TERMINAL.has(found.status)) return refusal('helper_finished', ids);
    if (found.control_request?.kind === 'cancel') return refusal('stopping', ids);
    if (acceptedCount(byAttempt, sending, workId) >= MAX_MESSAGES_PER_ATTEMPT) return refusal('queue_full', ids);
    // Reserved before the first await; released once the receipt (or a refusal) is recorded.
    let inFlight = sending.get(workId);
    if (!inFlight) { inFlight = new Map(); sending.set(workId, inFlight); }
    const promise = deliver({ sessionId, helperSessionId, workId, actionId, text, digest,
      provider: providerOf(summary, found) || '', model: modelOf(summary) || '' });
    inFlight.set(actionId, { digest, promise });
    try {
      return await promise;
    } finally {
      inFlight.delete(actionId);
      if (!inFlight.size && sending.get(workId) === inFlight) sending.delete(workId);
    }
  }

  return { list, detail, message };
}

module.exports = { acceptedCount, createHelperDirectory };
