'use strict';

// What a paired phone may see of a chat (row 229). Each function builds a fresh
// object from named fields: nothing is spread from a source, so a field
// Desktop adds to a record later never reaches a phone by accident, and
// anything unknown is dropped. Pure; no I/O.
const { REMOTE_LIMITS, KIB } = require('./remote-limits');
const { PHONE_OFF_FAMILIES, runModeWord } = require('./remote-policy');
const { projectToolDiff } = require('./remote-diff-projector');
const { normalizeNextStepResultMetadata } = require('../backend/next-step-result-metadata');

const TITLE_MAX = 200;
const PREVIEW_MAX = 140;
const NAME_MAX = 120;
const ID_MAX = 128;
const MODEL_MAX = 200;
const TIME_MAX = 40;
const SUMMARY_MAX = 300;
const PROPOSAL_DETAIL_MAX = 200;
const MAX_SESSION_CHANGES = 50;
const MESSAGE_TEXT_MAX_BYTES = 64 * KIB;
const THINKING_MAX_BYTES = 16 * KIB;
const MAX_TOOL_CALLS = 40;
const MAX_BOOKMARKED = 100;
const DIFF_TOOLS = new Set(['write_file', 'edit_file']);
// The steps that name a file they change.
const FILE_CHANGE_TOOLS = new Set([...DIFF_TOOLS, 'delete_file']);
const ATTACHMENT_KINDS = new Set(['image', 'audio', 'text']);
const TOKEN_RE = /[^a-z0-9_]/g;

// What a phone shows for a turn the app started without anyone typing.
const APPLICATION_TURN_NOTES = Object.freeze({
  wake: 'Woken by a message from another chat',
  auto_resume: 'Resumed automatically',
  scheduled_check: 'Scheduled check',
  digest: 'While you were away',
});

const { isRecord } = require('../value-utils');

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

// A chat row's second line, in words: Markdown marks are dropped, and a chat whose newest row is a bare tool call has
// no line of its own (the store falls back to the tool's id there, which says nothing to a person).
function previewText(value) {
  const text = clean(value, 2 * PREVIEW_MAX).replace(/`{1,3}|\*{2,}|(?:^|\s)#{1,6}(?=\s)/g, ' ').replace(/\s+/g, ' ').trim();
  return /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(text) ? '' : text.slice(0, PREVIEW_MAX);
}

function projectSessionRow(summary, { isRunning = false, waitingCount = 0 } = {}) {
  if (!isRecord(summary) || !idText(summary.id)) return null;
  return {
    session_id: idText(summary.id),
    project_id: idText(summary.project_id),
    title: clean(summary.title, TITLE_MAX),
    last_message_preview: previewText(summary.last_message_preview),
    updated_at: clean(summary.updated_at, TIME_MAX),
    run_mode: runModeWord(summary),
    plan_mode: summary.plan_mode === true,
    model: clean(summary.preferred_model, MODEL_MAX),
    is_running: isRunning === true,
    waiting_count: count(waitingCount),
    is_primary_jenny: summary.session_role === 'primary',
    pinned: summary.pinned === true,
    desktop_only_tools: PHONE_OFF_FAMILIES.filter((family) => summary.tool_category_overrides?.[family] === true),
  };
}

// The messages of one chat that are bookmarked: their ids, never the names or excerpts.
function projectBookmarkedIds(summary) {
  const list = Array.isArray(summary?.bookmarks) ? summary.bookmarks : [];
  return list.map((entry) => idText(entry?.message_id)).filter(Boolean).slice(0, MAX_BOOKMARKED);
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
    // Most local rows (Ollama, vLLM, OpenAI-compatible, codex-cli) carry no available
    // field: a row that does not say is usable. An explicit false, or a value that is
    // present but not a boolean, is not (JB-242, JB-265).
    available: typeof entry.available === 'boolean' ? entry.available : entry.available === undefined,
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

// Every name a file-changing step gave its file.
function editPathsOf(call) {
  if (!isRecord(call) || !FILE_CHANGE_TOOLS.has(clean(call.tool_name, ID_MAX))) return [];
  const input = isRecord(call.input) ? call.input : {};
  return [input.file_path, input.path].filter((value) => typeof value === 'string' && value.trim());
}

// JB-449: a phone is told of a changed file only inside the chat's own folder. `insidePaths` holds the paths the
// caller found there by real path; with none, or a step that also names a place elsewhere, nothing is shown.
function isShownEdit(call, insidePaths) {
  const given = editPathsOf(call);
  return given.length > 0 && given.every((value) => insidePaths?.has(value) === true);
}

function projectToolCall(call, options = undefined) {
  if (!isRecord(call) || !idText(call.call_id) || !clean(call.tool_name, ID_MAX)) return null;
  const toolName = clean(call.tool_name, ID_MAX);
  const status = token(call.status) || 'completed';
  const shown = !FILE_CHANGE_TOOLS.has(toolName) || isShownEdit(call, options?.insidePaths);
  // A step about a file that is not shown keeps its place; its summary would name the file.
  const out = { call_id: idText(call.call_id), tool_name: toolName, status, summary: shown ? clean(call.summary, SUMMARY_MAX) : '' };
  // Inputs are never sent; only a finished file edit or write shows what changed.
  if (shown && options?.includeDiff !== false && status === 'completed' && DIFF_TOOLS.has(toolName)) {
    const diff = projectToolDiff(toolName, call.input, {
      rootPath: options?.rootPath || null,
      sensitiveMemo: options?.sensitiveMemo || null,
    });
    if (diff) {
      out.diff = {
        path_label: diff.path_label, unified: diff.unified, added: diff.added, removed: diff.removed, truncated: diff.truncated,
        ...(diff.sensitive === true ? { sensitive: true } : {}),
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
    const entry = { kind: item.kind, name: clean(item.displayName, REMOTE_LIMITS.UPLOAD_NAME_MAX) || 'Attachment' };
    if (item.kind === 'image' && idText(item.id)) entry.attachment_id = idText(item.id);
    if (item.kind === 'audio' && Number.isFinite(item.durationMs) && item.durationMs > 0) {
      entry.duration_ms = Math.round(item.durationMs);
    }
    out.push(entry);
    if (out.length >= REMOTE_LIMITS.ATTACHMENTS_PER_SEND) break;
  }
  return out;
}

function projectNextStep(metadata, afterMessages) {
  const step = normalizeNextStepResultMetadata(metadata);
  if (!step || step.result_kind !== 'next_step') return null;
  let state = 'live';
  let picked = -1;
  if (Array.isArray(afterMessages)) {
    for (const message of afterMessages) {
      if (!isRecord(message) || message.role !== 'user') continue;
      if (typeof message.application_turn === 'string' && message.application_turn.trim()) continue;
      const reply = typeof message.content === 'string' ? message.content.trim() : '';
      picked = step.actions.findIndex((action) => action.message === reply);
      state = picked >= 0 ? 'picked' : 'passed';
      break;
    }
  }
  return {
    recap: step.recap,
    question: step.question == null ? null : step.question,
    actions: step.actions.map((action) => ({ label: action.label, message: action.message })),
    state,
    picked,
  };
}

function projectProposalPreview(record) {
  if (!isRecord(record) || !idText(record.proposal_id)) return null;
  const kind = token(record.kind, 16);
  if (kind !== 'git' && kind !== 'command' && kind !== 'session') return null;
  const input = isRecord(record.normalized_input) ? record.normalized_input : {};
  let title;
  let detail;
  let pathsCount = 0;
  if (kind === 'git') {
    title = clean(input.summary || input.question || 'Git proposal', TITLE_MAX);
    const paths = Array.isArray(input.paths) ? input.paths.filter((p) => typeof p === 'string') : [];
    pathsCount = paths.length;
    detail = clean(paths.slice(0, 4).join(', '), PROPOSAL_DETAIL_MAX);
  } else if (kind === 'command') {
    title = clean(input.purpose || 'Command proposal', TITLE_MAX);
    detail = clean(input.command || '', PROPOSAL_DETAIL_MAX);
  } else {
    title = clean(input.title || 'Session proposal', TITLE_MAX);
    detail = clean(input.description || '', PROPOSAL_DETAIL_MAX);
  }
  return {
    proposal_id: idText(record.proposal_id),
    kind,
    decision_state: token(record.decision_state, 24) || 'pending',
    title,
    detail,
    paths_count: pathsCount,
  };
}

function projectSessionChanges(rawRows, options = undefined) {
  if (!Array.isArray(rawRows) || !rawRows.length) return [];
  const byPath = new Map();
  const rootPath = options?.rootPath || null;
  const sensitiveMemo = options?.sensitiveMemo || null;
  for (let index = rawRows.length - 1; index >= 0; index -= 1) {
    const message = rawRows[index];
    if (!isRecord(message) || message.kind !== 'tool_use') continue;
    const call = isRecord(message.tool_call) ? message.tool_call : null;
    if (!call) continue;
    const toolName = clean(call.tool_name, ID_MAX);
    const status = token(call.status) || 'completed';
    if (status !== 'completed' || !DIFF_TOOLS.has(toolName) || !isShownEdit(call, options?.insidePaths)) continue;
    const diff = projectToolDiff(toolName, call.input, { rootPath, sensitiveMemo });
    if (!diff || !diff.path_label) continue;
    const existing = byPath.get(diff.path_label);
    if (existing) {
      existing.added += count(diff.added);
      existing.removed += count(diff.removed);
      existing.edits += 1;
    } else if (byPath.size < MAX_SESSION_CHANGES) {
      byPath.set(diff.path_label, {
        path_label: diff.path_label,
        added: count(diff.added),
        removed: count(diff.removed),
        edits: 1,
        diff: {
          path_label: diff.path_label,
          unified: diff.unified,
          added: diff.added,
          removed: diff.removed,
          truncated: diff.truncated,
          ...(diff.sensitive === true ? { sensitive: true } : {}),
        },
      });
    }
  }
  return [...byPath.values()];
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

function projectMessage(message, options = undefined) {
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
    const call = projectToolCall(message.tool_call, options);
    if (!call) return null;
    row.tool_calls = [call].slice(0, MAX_TOOL_CALLS);
    if (call.tool_name === 'suggest_next_step' && call.status === 'completed' && options && options.resultMetaByCallId) {
      const meta = options.resultMetaByCallId.get(call.call_id);
      const nextStep = meta ? projectNextStep(meta, options.afterMessages) : null;
      if (nextStep) row.next_step = { call_id: call.call_id, ...nextStep };
    }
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
  if (options?.plain?.(message)) row.plain = true;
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

// A card or question that just got its answer, on this PC or anywhere else: the approval's own step carries the final
// state, and a question ends as the step's result.
function answersPending(event) {
  if (!isRecord(event)) return false;
  // A call Full Auto or a rule answered never had a card.
  if (event.type === 'tool_use') return Boolean(idText(event.approvalId)) && event.answeredWithoutCard !== true && !['pending', 'pending_approval', 'running'].includes(event.status);
  return event.type === 'tool_result' && event.toolName === 'ask_user';
}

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
  // Text the turn took back; a reset that erases nothing is not news.
  if (type === 'stream_reset') return event.discard_scope === 'none' ? null : wrap('draft_discarded', { stream_id: streamId });
  if (type === 'user_steer' || type === 'user_steer_released') return wrap('steer_changed', { stream_id: streamId });
  if (type === 'message_updated') return wrap('message_changed', { stream_id: streamId });
  if (type === 'complete') return wrap('turn_finished', { stream_id: streamId, outcome: 'complete' });
  if (type === 'error') return wrap('turn_finished', { stream_id: streamId, outcome: 'error' });
  return null;
}

const WORD_RE = /^[a-z][a-z0-9_]{0,47}$/;
// A state or a reason in the services' own code words; anything else is not passed on.
const word = (value) => (typeof value === 'string' && WORD_RE.test(value) ? value : '');

module.exports = {
  MESSAGE_TEXT_MAX_BYTES,
  THINKING_MAX_BYTES,
  MAX_TOOL_CALLS,
  cleanText: clean,
  word,
  editPathsOf,
  projectSessionRow,
  projectBookmarkedIds,
  projectProject,
  projectModel,
  projectMessage,
  projectNextStep,
  projectProposalPreview,
  projectSessionChanges,
  projectActiveTurn,
  projectStreamEvent,
  answersPending,
};
