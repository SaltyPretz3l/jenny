'use strict';

// Mid-turn user steers, context_compacted notices, background-job receipts and the failed-hook line are
// projected events, not live-captured ones. A finalized turn with captured live events used to hoist
// every projected prompt/notice ahead of them, so a steer or a compaction
// landed at the top of the turn instead of where it happened. This module
// places them by their projected position among the captured events, and
// stamps the ids the live renderer reducer assigns so the first reconcile pass
// matches (renderer-turn-reducer-stream-event-utils.js: `${turn}:user_steer:${message}`,
// `${turn}:context_compacted:${assistantMessage}` and `${turn}:<subkind>:${message}` for receipts).

const { normalizeId } = require('./canonical-turn-event-normalization');
const {
  TOOL_RELATED_KINDS,
  buildPersistedTurnEvent,
} = require('./canonical-turn-event-collector-normalize');

const OPENING_PREFIX_KINDS = new Set(['user_prompt', 'attachment_cluster', 'system_notice']);

function isSteerMessageEvent(event, messageById) {
  const kind = normalizeId(event?.kind);
  if (kind !== 'user_prompt' && kind !== 'attachment_cluster') return false;
  return normalizeId(messageById.get(normalizeId(event?.primary_message_id))?.kind) === 'steer';
}

function isCompactionNotice(event) {
  return normalizeId(event?.kind) === 'system_notice'
    && normalizeId(event?.payload?.subkind) === 'context_compacted';
}

// The saved system rows with a live twin: a background-job receipt and a reply's failed-hook line.
const RECEIPT_SUBKINDS = new Set(['background_job_notice', 'project_hook_notice']);

function isReceipt(event) {
  return normalizeId(event?.kind) === 'system_notice'
    && RECEIPT_SUBKINDS.has(normalizeId(event?.payload?.subkind));
}

// The unfinished text of a failed or stopped reply: saved with its message, never captured live.
// It stays among the trailing events: after that reply's captured thinking, before its error.
function isUnfinishedText(event, capturedTextCounterpart, messageById) {
  return normalizeId(event?.kind) === 'assistant_text_segment'
    && Boolean(messageById.get(normalizeId(event?.primary_message_id))?.stream_error)
    && !capturedTextCounterpart(event);
}

function isMidTurnEvent(event, messageById) {
  return isSteerMessageEvent(event, messageById) || isCompactionNotice(event) || isReceipt(event);
}

// Last projected index per tool call id and per primary message id.
function indexProjectedPositions(projectedEvents) {
  const byCallId = new Map();
  const byMessageId = new Map();
  projectedEvents.forEach((event, index) => {
    const callId = normalizeId(event?.tool_call_id);
    const messageId = normalizeId(event?.primary_message_id);
    if (callId) byCallId.set(callId, index);
    if (messageId) byMessageId.set(messageId, index);
  });
  return { byCallId, byMessageId };
}

// Projected events never captured live. The opening prompt, its attachments and
// ordinary notices stay a prefix; a steer, a compaction notice and a receipt are placed
// among the captured events by their projected position.
function mergeCapturedWithProjected({
  projectedEvents,
  capturedLiveEvents,
  capturedReplacesProjectedEvent,
  capturedTextCounterpart,
  messageById,
}) {
  const prefix = [];
  const mid = [];
  const suffix = [];
  projectedEvents.forEach((event, index) => {
    if (capturedReplacesProjectedEvent(event) && !isUnfinishedText(event, capturedTextCounterpart, messageById)) return;
    if (isMidTurnEvent(event, messageById)) {
      mid.push({ index, event });
    } else if (OPENING_PREFIX_KINDS.has(normalizeId(event?.kind))) {
      prefix.push(event);
    } else {
      suffix.push({ index, event });
    }
  });
  const { byCallId, byMessageId } = indexProjectedPositions(projectedEvents);
  const build = (event) => buildPersistedTurnEvent(event, messageById);
  const merged = prefix.map(build);
  let midCursor = 0;
  let lastPosition = -1;
  for (const event of capturedLiveEvents) {
    const callId = normalizeId(event?.tool_call_id);
    const kind = normalizeId(event?.kind);
    const known = (TOOL_RELATED_KINDS.has(kind) || kind === 'source_citations') && callId
      ? byCallId.get(callId)
      : byMessageId.get(normalizeId(event?.primary_message_id));
    if (known !== undefined) lastPosition = known;
    while (midCursor < mid.length && mid[midCursor].index < lastPosition) {
      merged.push(build(mid[midCursor].event));
      midCursor += 1;
    }
    merged.push(build(event));
  }
  const trailing = [...mid.slice(midCursor), ...suffix].sort((left, right) => left.index - right.index);
  for (const entry of trailing) merged.push(build(entry.event));
  return merged;
}

// Rewrites finalized steer, compaction and receipt ids to the live reducer's. Mutates the
// freshly built persisted events and returns the same array.
function stampLiveMatchingEventIds(events, messageById) {
  for (const event of events) {
    const turnId = normalizeId(event?.turn_id);
    const messageId = normalizeId(event?.primary_message_id);
    if (!turnId || !messageId) continue;
    if (isSteerMessageEvent(event, messageById)) {
      const stable = `${turnId}:user_steer:${messageId}`;
      event.event_id = normalizeId(event.kind) === 'attachment_cluster' ? `${stable}:attachments` : stable;
    } else if (isCompactionNotice(event)) {
      event.event_id = `${turnId}:context_compacted:${messageId}`;
    } else if (isReceipt(event)) {
      event.event_id = `${turnId}:${normalizeId(event.payload.subkind)}:${messageId}`;
    }
  }
  return events;
}

module.exports = {
  mergeCapturedWithProjected,
  stampLiveMatchingEventIds,
};
