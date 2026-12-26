'use strict';

// Reads what the timeline shows. `readTimeline` walks a merged projection the way the chat's
// article dispatcher does (renderer-render-pipeline-article-markup.js): a user message draws its own
// bubble, a turn draws its rows once at its first message, and any other message draws itself. Which
// rows of a turn survive into its article is the production `collectTurnRenderRows`.
// `projectStored` builds that same projection from a saved record with the production options.

const { resolveCanonicalTextMessageOwners } = require('../../services/backend/canonical-text-message-ownership');
const { normalizeChatMessages } = require('../../renderer/chat/chat-message-utils');
const { indexRowsByRenderMessageId } = require('../../renderer/chat/renderer-render-message-index-utils');
const { createHydrationPipeline } = require('../../renderer/chat/renderer-render-pipeline-hydration');
const { projectTurn, projectTurnRows } = require('../../renderer/chat/renderer-stream-rehydrate');
const { collectTurnRenderRows } = require('../../renderer/chat/renderer-turn-article-coalesce-utils');
const { projectTurnTree } = require('../../shared/renderer-turn-tree-projector');
const { buildTranscriptThreadTree } = require('../../shared/renderer-thread-tree-utils');

const text = (value) => String(value == null ? '' : value);

// Keeps a field only when it says something, so a recording reads as what is there.
function put(target, field, value) {
  if (value === undefined || value === null || value === '' || value === false) return;
  if (Array.isArray(value) && !value.length) return;
  target[field] = value;
}

function reduceApproval(entry) {
  const reduced = {};
  for (const [field, value] of Object.entries(entry || {})) {
    put(reduced, field, value && typeof value === 'object' ? JSON.stringify(value) : value);
  }
  return reduced;
}

const ROW_TEXT = {
  user_bubble: (payload) => payload.content,
  assistant_text: (payload) => payload.text,
  reasoning: (payload) => (payload.entries || []).map((entry) => text(entry && entry.text)).join('\n'),
  tool_call: (payload) => payload.output_text,
  tool_result: (payload) => payload.output_text,
};
// Structured parts of a row, kept as JSON text.
const STRUCTURED_FIELDS = ['input', 'steps', 'transitions', 'user_questions', 'user_questions_answers', 'recovery_actions',
  'context_compacted', 'attachments', 'generated_artifacts', 'citations', 'sources'];
const PAYLOAD_FIELDS = ['subkind', 'tool_name', 'error_code', 'raw_terminal', 'terminal_status', 'terminal_subcode', 'stream_error',
  'category', 'recovery_class', 'next_action', 'retryable', 'decision', 'approval_scope', 'policy_scope', 'reason', 'approval_id',
  'plan_id', 'title', 'plan_edited', 'user_questions_result_kind', 'completed', 'is_error', 'result_is_error',
  'duplicate_tool_use_count', 'truncated', 'exit_code', 'discard_anchor', 'discard_hidden', 'discard_reason'];

function reduceRow(row) {
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
  const reduced = { kind: text(row.kind), drawn_from: row.drawn_from || 'row' };
  put(reduced, 'row_id', row.row_id);
  put(reduced, 'turn_id', row.turn_id);
  put(reduced, 'message_id', row.primary_message_id);
  put(reduced, 'source_message_ids', (row.source_message_ids || []).filter((id) => id !== row.primary_message_id));
  put(reduced, 'tool_call_id', row.tool_call_id || payload.tool_call_id);
  put(reduced, 'phase_id', row.phase_id || payload.phase_id);
  put(reduced, 'assistant_phase', row.assistant_phase || payload.assistant_phase);
  put(reduced, 'segment', row.segment_group_index ?? payload.segment_group_index);
  put(reduced, 'status', payload.state || payload.status || row.status);
  for (const field of PAYLOAD_FIELDS) put(reduced, field, payload[field]);
  for (const field of STRUCTURED_FIELDS) {
    const value = payload[field];
    if (value && Object.keys(value).length) put(reduced, field, JSON.stringify(value));
  }
  const readText = ROW_TEXT[row.kind] || ((source) => source.content || source.text || source.summary);
  put(reduced, 'text', text(readText(payload)));
  put(reduced, 'approval_requests', (payload.approval_requests || []).map(reduceApproval));
  put(reduced, 'approval_resolutions', (payload.approval_resolutions || []).map(reduceApproval));
  return reduced;
}

function messageRow(message) {
  const user = message.role === 'user';
  return {
    kind: user ? 'user_bubble' : `message:${message.kind || message.role}`, drawn_from: 'message', turn_id: message.turn_id,
    primary_message_id: message.id, status: message.status,
    payload: { content: message.content, tool_call_id: message.tool_call_id },
  };
}

const isTurnPrompt = (message) => message.role === 'user' && message.kind !== 'steer';
const isBlank = (message) => !message.kind && !text(message.content).trim();

function readTimeline(context, messages, collect = collectTurnRenderRows) {
  const rowsByTurnId = context.rowsByTurnId || new Map();
  const promptRows = new Map();
  for (const rows of rowsByTurnId.values()) {
    for (const row of rows) if (row.kind === 'user_bubble') promptRows.set(row.primary_message_id, row);
  }
  const drawnTurns = new Map();
  const visible = [];
  for (const message of messages) {
    if (isTurnPrompt(message)) {
      visible.push(promptRows.get(message.id) || messageRow(message));
      continue;
    }
    // The page never starts an article at a tool result: a turn with nothing else is not drawn.
    if (message.kind === 'tool_result') continue;
    const turnId = context.turnIdByMessageId?.get(message.id) || '';
    if (turnId && !drawnTurns.has(turnId)) {
      const rows = collect(turnId, rowsByTurnId.get(turnId), context);
      drawnTurns.set(turnId, rows.length);
      visible.push(...rows);
    }
    // A turn that drew its rows owns its other messages.
    if (!drawnTurns.get(turnId) && !isBlank(message)) visible.push(messageRow(message));
  }
  return visible.map(reduceRow);
}

function projectStored(session) {
  const messages = normalizeChatMessages(session.messages || []);
  const sessionId = text(session.id);
  const pipeline = createHydrationPipeline({
    state: { ui: { chatTimelineRowModelBySession: new Map([[sessionId, true]]) }, pendingStreams: new Map() },
    callbacks: { projectTurnTree, projectTurnRows, projectTurn, indexRowsByRenderMessageId },
  });
  const turnEvents = resolveCanonicalTextMessageOwners(session.turn_events || [], session.messages || []);
  const context = pipeline.buildHydratedTurnProjection(messages, buildTranscriptThreadTree(messages), {
    turnEventLogVersion: Number(session.turn_event_log_version || 0), turnEvents,
  }, { messageById: new Map(messages.map((message) => [message.id, message])), sessionId });
  return readTimeline({ ...context, messageById: new Map(messages.map((message) => [message.id, message])) }, messages);
}

module.exports = { projectStored, readTimeline };
