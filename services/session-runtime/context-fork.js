'use strict';

// Row 257 Wave 6 (D13): the copy of a chat a forked helper starts with. It is built once, before the helper's session
// exists, and that session is born with it in the same write; nothing links the two afterwards.
// An allow-list, not a clean-up: each row is made anew from the text the chat's own model is sent for it, so what a
// model never sees (reasoning, approvals, attachments, artifacts, ids, metadata, queued messages) has no way in. Of a
// turn that is running only the owner's message is copied. Every string passes the secret redactors.

const { randomUUID } = require('node:crypto');
const { buildPreparedContextHistory } = require('../backend/chat-stream-reasoning');
const { applyCompactionSnapshotToHistory, isCompactionSnapshotEnabled, isCompactionSummaryMessage } = require('../backend/session-compaction-snapshot');
const { validateAnyContextRow } = require('../backend/session-handoff-context');
const { SENSITIVE_INPUT_KEY_RE, redactSecretLikeText } = require('../backend/tool-loop-input-sanitization');

// A follow-up of a forked helper copies this and its own rows on top (helper-continuation.js); both row caps fit one seed.
const MAX_FORK_BYTES = 384 * 1024;
const MAX_FORK_ROWS = 2048;
// What the store adds to a row when it writes it (its empty fields).
const ROW_OVERHEAD_BYTES = 640;
const MAX_DEPTH = 24;
const REDACTED = '[redacted]';
// Shapes the transcript's own redactor leaves: private key blocks, signed tokens, cloud key ids, embedded files.
const EXTRA_SECRET_RES = [
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/gu,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu,
  /\b(?:sk|pk|rk|tok)_[A-Za-z0-9_-]{8,}/gu,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gu,
  /\bAIza[A-Za-z0-9_-]{35}/gu,
  /data:[a-z0-9.+-]{1,60}\/[a-z0-9.+-]{1,80};base64,[A-Za-z0-9+/=_-]+/giu,
];

const forkEnabled = service => service?.featureFlags?.subagent_context_fork === true;

function redactText(value) {
  return EXTRA_SECRET_RES.reduce((text, re) => text.replace(re, REDACTED), redactSecretLikeText(value));
}
function redactValue(value, depth = 0) {
  if (typeof value === 'string') return redactText(value);
  if (!value || typeof value !== 'object') return value;
  if (depth > MAX_DEPTH) return REDACTED;
  if (Array.isArray(value)) return value.map(entry => redactValue(entry, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [redactText(key),
    typeof entry === 'string' && entry && SENSITIVE_INPUT_KEY_RE.test(key) ? REDACTED : redactValue(entry, depth + 1)]));
}
// Tool arguments are redacted as values, never as text: a cut inside a quoted string would break the JSON.
function redactArguments(json) {
  try { return JSON.stringify(redactValue(JSON.parse(json))); } catch (_error) { return '{"_omitted":"unreadable"}'; }
}

// The rows of the chat before its running turn, and that turn's own message (and what was delivered with it).
function settledRows(session) {
  const rows = Array.isArray(session?.messages) ? session.messages : [];
  const active = session?.active_turn;
  if (!active) return rows;
  const anchor = rows.findIndex(row => row?.id && row.id === active.user_message_id);
  return anchor >= 0 ? rows.slice(0, anchor + 1) : rows.filter(row => !active.turn_id || row?.turn_id !== active.turn_id);
}

// One row of the chat -> the row of the copy, or null when a model is sent nothing for it. `calls`: the chat's tool call
// ids -> the copy's own; a result without its call is left out.
function copyRow(row, calls) {
  const [sent] = buildPreparedContextHistory([row], null, { sessionMessages: true, sessionHandoff: true });
  if (!sent) return null;
  const timestamp = typeof row.timestamp === 'string' && row.timestamp ? { timestamp: row.timestamp } : {};
  if (sent.role === 'context') {
    // Its digest covers the text, so a text that would change cannot travel. The store drops a row it does not accept,
    // which would shift where the copy ends: only one it takes is copied.
    return redactText(sent.content) === sent.content
      ? validateAnyContextRow(structuredClone({ id: row.id, ...sent, turn_id: row.turn_id, ...timestamp })) : null;
  }
  const base = { id: `msg_fork_${randomUUID()}`, ...timestamp };
  if (sent.tool_calls) {
    const [{ id, function: call }] = sent.tool_calls;
    calls.set(id, { id: `call_f${calls.size + 1}`, name: call.name });
    return { ...base, role: 'assistant', kind: 'tool_use', content: '', tool_call: { call_id: calls.get(id).id, tool_name: call.name,
      input_json: redactArguments(call.arguments), status: 'completed' } };
  }
  if (sent.role === 'tool') {
    const call = calls.get(sent.tool_call_id);
    return call ? { ...base, role: 'tool', kind: 'tool_result', content: '', tool_result: { call_id: call.id, tool_name: call.name,
      output_text: redactText(sent.content), is_error: sent.is_error === true, error_code: String(sent.error_code || '') } } : null;
  }
  return { ...base, role: sent.role, content: redactText(sent.content) };
}

const sizeOf = row => Buffer.byteLength(JSON.stringify(row), 'utf8') + ROW_OVERHEAD_BYTES;
const startsTurn = row => row.role === 'user';

// The newest rows that fit, beginning at a user message, after the summary of an earlier compaction. A last turn that is
// too large on its own keeps its words and loses its tool steps.
function fit(rows) {
  const lead = rows.filter(isCompactionSummaryMessage).slice(0, 1);
  const rest = lead.length ? rows.filter(row => row !== lead[0]) : rows;
  const spare = MAX_FORK_BYTES - lead.reduce((sum, row) => sum + sizeOf(row), 0);
  const newest = list => {
    let bytes = 0;
    let from = -1;
    for (let i = list.length - 1; i >= 0 && list.length - i <= MAX_FORK_ROWS; i -= 1) {
      bytes += sizeOf(list[i]);
      if (bytes > spare) break;
      if (startsTurn(list[i]) || i === 0) from = i;
    }
    return from < 0 ? [] : list.slice(from);
  };
  const kept = newest(rest);
  if (kept.length) return [...lead, ...kept];
  const lastTurn = rest.findLastIndex(startsTurn);
  return [...lead, ...newest(rest.slice(Math.max(0, lastTurn)).filter(row => !row.tool_call && !row.tool_result))];
}

/**
 * -> `{ messages, rows, omitted }`, or null for a chat with nothing to copy. The last row says, in Jenny's words, that
 * the copy ends there and how much of the chat was left out.
 */
function buildContextFork(service, sessionId) {
  const session = service.sessionStore.peekSession?.(sessionId) || service.sessionStore.getSession(sessionId);
  const settled = settledRows(session);
  const snapshot = isCompactionSnapshotEnabled(service.featureFlags, session?.compaction_snapshot) ? session?.compaction_snapshot : null;
  const calls = new Map();
  const copied = applyCompactionSnapshotToHistory(snapshot, settled).messages.map(row => copyRow(row, calls)).filter(Boolean);
  if (!copied.length) return null;
  const messages = fit(copied);
  const omitted = copied.length - messages.length;
  messages.push({ id: `msg_fork_${randomUUID()}`, role: 'assistant', content: `(The copy of the chat ends here.${
    omitted ? ` ${omitted} earlier message${omitted === 1 ? ' was' : 's were'} left out.` : ''})` });
  return { messages, rows: messages.length, omitted };
}

module.exports = { buildContextFork, forkEnabled, redactText };
