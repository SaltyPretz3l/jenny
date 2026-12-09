'use strict';

// What a paired phone may see of a chat (row 229). Each function builds a fresh
// object from named fields: nothing is spread from a source, so a field
// Desktop adds to a record later never reaches a phone by accident, and
// anything unknown is dropped. Pure; no I/O.
const { REMOTE_LIMITS, KIB } = require('./remote-limits');
const { runModeWord } = require('./remote-policy');
const { projectToolDiff } = require('./remote-diff-projector');

const TITLE_MAX = 200;
const NAME_MAX = 120;
const ID_MAX = 128;
const MODEL_MAX = 200;
const TIME_MAX = 40;
const SUMMARY_MAX = 300;
const MESSAGE_TEXT_MAX_BYTES = 64 * KIB;
const THINKING_MAX_BYTES = 16 * KIB;
const MAX_TOOL_CALLS = 40;
const DIFF_TOOLS = new Set(['write_file', 'edit_file']);
const ATTACHMENT_KINDS = new Set(['image', 'audio', 'text']);
const TOKEN_RE = /[^a-z0-9_]/g;

// What a phone shows for a turn the app started without anyone typing.
const APPLICATION_TURN_NOTES = Object.freeze({
  wake: 'Woken by a message from another chat',
  auto_resume: 'Resumed automatically',
  scheduled_check: 'Scheduled check',
  digest: 'While you were away',
});

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isControl(code) {
  return code < 32 || (code >= 127 && code <= 159);
}

// Display text: control characters become spaces, then it is cut by characters.
function clean(value, max) {
  if (typeof value !== 'string') return '';
  let out = '';
  for (const ch of value) out += isControl(ch.codePointAt(0)) ? ' ' : ch;
  return out.trim().slice(0, max);
}

function idText(value) {
  return typeof value === 'string' ? value.trim().slice(0, ID_MAX) : '';
}

function token(value, max = 32) {
  return typeof value === 'string' ? value.toLowerCase().replace(TOKEN_RE, '_').slice(0, max) : '';
}

function count(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

// Cuts to a UTF-8 byte budget without leaving half a character.
function cutBytes(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, cut: false };
  const part = Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8').replace(/\ufffd+$/, '');
  return { text: part, cut: true };
}

function projectSessionRow(summary, { isRunning = false, waitingCount = 0 } = {}) {
  if (!isRecord(summary) || !idText(summary.id)) return null;
  return {
    session_id: idText(summary.id),
    project_id: idText(summary.project_id),
    title: clean(summary.title, TITLE_MAX),
    updated_at: clean(summary.updated_at, TIME_MAX),
    run_mode: runModeWord(summary),
    plan_mode: summary.plan_mode === true,
    model: clean(summary.preferred_model, MODEL_MAX),
    is_running: isRunning === true,
    waiting_count: count(waitingCount),
    is_primary_jenny: summary.session_role === 'primary',
  };
}

function projectProject(project) {
  if (!isRecord(project) || !idText(project.id)) return null;
  return { project_id: idText(project.id), name: clean(project.name, NAME_MAX) };
}

function projectModel(entry) {
  if (!isRecord(entry)) return null;
  const id = clean(entry.id, MODEL_MAX);
  if (!id) return null;
  return {
    id,
    label: clean(entry.label, MODEL_MAX) || id,
    // A row that does not say is treated as usable; only an explicit false is not.
    available: entry.available !== false,
    engine_type: clean(entry.engine_type, 32),
    provider: clean(entry.provider, 64),
  };
}

function projectActiveTurn(state) {
  if (!isRecord(state)) return null;
  const streamId = idText(state.stream_id) || idText(state.request_id);
  if (!streamId) return null;
  return {
    stream_id: streamId,
    turn_id: idText(state.turn_id),
    state: token(state.state || state.status, 48),
    started_at: clean(state.started_at, TIME_MAX),
  };
}

function projectToolCall(call) {
  if (!isRecord(call) || !idText(call.call_id) || !clean(call.tool_name, ID_MAX)) return null;
  const toolName = clean(call.tool_name, ID_MAX);
  const status = token(call.status) || 'completed';
  const out = { call_id: idText(call.call_id), tool_name: toolName, status, summary: clean(call.summary, SUMMARY_MAX) };
  // Inputs are never sent; only a finished file edit or write shows what changed.
  if (status === 'completed' && DIFF_TOOLS.has(toolName)) {
    const diff = projectToolDiff(toolName, call.input);
    if (diff) {
      out.diff = {
        path_label: diff.path_label, unified: diff.unified, added: diff.added, removed: diff.removed, truncated: diff.truncated,
      };
    }
  }
  return out;
}

function projectAttachments(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!isRecord(item) || !ATTACHMENT_KINDS.has(item.kind)) continue;
    out.push({ kind: item.kind, name: clean(item.displayName, REMOTE_LIMITS.UPLOAD_NAME_MAX) || 'Attachment' });
    if (out.length >= REMOTE_LIMITS.ATTACHMENTS_PER_SEND) break;
  }
  return out;
}

function thinkingOf(message) {
  const entries = isRecord(message.reasoning) && Array.isArray(message.reasoning.entries) ? message.reasoning.entries : [];
  const parts = [];
  for (const entry of entries) {
    if (isRecord(entry) && typeof entry.text === 'string' && entry.text) parts.push(entry.text);
  }
  return parts.join('\n');
}

function roleOf(message) {
  if (message.role === 'user') return typeof message.application_turn === 'string' && message.application_turn ? 'system_note' : 'user';
  if (message.role === 'assistant') return 'assistant';
  if (message.role === 'system') return 'system_note';
  return null;
}

function projectMessage(message) {
  if (!isRecord(message)) return null;
  const messageId = idText(message.id);
  const role = roleOf(message);
  if (!messageId || !role || message.kind === 'team_message' || message.kind === 'tool_result') return null;
  const row = { message_id: messageId, role, created_at: clean(message.timestamp, TIME_MAX), text: '' };
  let truncated = false;
  if (role === 'system_note' && message.role === 'user') {
    row.text = APPLICATION_TURN_NOTES[message.application_turn] || 'Started by the app';
  } else if (message.kind === 'tool_use') {
    // The row's content only repeats the call's own summary.
    const call = projectToolCall(message.tool_call);
    if (!call) return null;
    row.tool_calls = [call].slice(0, MAX_TOOL_CALLS);
  } else {
    const body = cutBytes(typeof message.content === 'string' ? message.content : '', MESSAGE_TEXT_MAX_BYTES);
    row.text = body.text;
    truncated = body.cut;
    if (role === 'assistant') {
      const thinking = cutBytes(thinkingOf(message), THINKING_MAX_BYTES);
      if (thinking.text) row.thinking = thinking.text;
      truncated = truncated || thinking.cut;
    }
  }
  const attachments = projectAttachments(message.attachments);
  if (attachments.length) row.attachments = attachments;
  if (truncated) row.truncated = true;
  if (!row.text && !row.thinking && !row.tool_calls && !row.attachments) return null;
  return row;
}

// ---- Live stream events -------------------------------------------------

function toolStatusOfResult(event) {
  if (event.isError === true) {
    const state = token(event.approvalState);
    return ['denied', 'cancelled', 'timeout'].includes(state) ? state : 'error';
  }
  return 'completed';
}

function deltaText(event) {
  const channel = event.channel === 'reasoning' ? 'thinking' : (event.channel === 'response' || event.channel === undefined ? 'text' : '');
  if (!channel) return null;
  let text = '';
  if (channel === 'text') {
    text = typeof event.content === 'string' ? event.content : '';
  } else if (isRecord(event.reasoning) && Array.isArray(event.reasoning.entriesDelta)) {
    // A reasoning entry is whole text, or an edit that appends to the previous one.
    for (const entry of event.reasoning.entriesDelta) {
      if (!isRecord(entry)) continue;
      text += typeof entry.append === 'string' ? entry.append : (typeof entry.text === 'string' ? entry.text : '');
    }
  }
  return text ? { channel, text: cutBytes(text, MESSAGE_TEXT_MAX_BYTES).text } : null;
}

const PENDING_TYPES = new Set([
  'tool_approval_needed', 'tool_approval_withdrawn', 'user_questions_requested', 'user_questions_withdrawn',
  'plan_proposal', 'question_batch',
]);

// null for a type a phone does not follow. The wire type, the chat and the
// stream travel beside a small payload built from named fields only.
function projectStreamEvent(event) {
  if (!isRecord(event)) return null;
  const sessionId = idText(event.sessionId);
  const streamId = idText(event.streamId);
  if (!sessionId || !streamId) return null;
  const wrap = (type, payload) => ({ type, sessionId, streamId, payload });
  const type = event.type;
  if (type === 'started') return wrap('turn_started', { stream_id: streamId, turn_id: idText(event.turnId) });
  if (type === 'delta') {
    const delta = deltaText(event);
    return delta ? wrap('delta', delta) : null;
  }
  if (type === 'tool_use' || type === 'tool_result') {
    const status = type === 'tool_use' ? (token(event.status) || 'running') : toolStatusOfResult(event);
    return wrap('tool_changed', {
      stream_id: streamId, call_id: idText(event.callId), tool_name: clean(event.toolName, ID_MAX), status,
    });
  }
  if (PENDING_TYPES.has(type)) return wrap('pending_changed', { stream_id: streamId });
  if (type === 'user_steer' || type === 'user_steer_released') return wrap('steer_changed', { stream_id: streamId });
  if (type === 'message_updated') return wrap('message_changed', { stream_id: streamId });
  if (type === 'complete') return wrap('turn_finished', { stream_id: streamId, outcome: 'complete' });
  if (type === 'error') return wrap('turn_finished', { stream_id: streamId, outcome: 'error' });
  return null;
}

module.exports = {
  MESSAGE_TEXT_MAX_BYTES,
  THINKING_MAX_BYTES,
  MAX_TOOL_CALLS,
  cleanText: clean,
  projectSessionRow,
  projectProject,
  projectModel,
  projectMessage,
  projectActiveTurn,
  projectStreamEvent,
};
