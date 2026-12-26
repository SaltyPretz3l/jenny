'use strict';
// Row 244 (owner pick D3 A): the one quiet line per reply for the project hooks that failed. It is a
// `system_notice` row that rides the reply's own terminal mutation, so both land or fail together, plus a
// live twin. The renderer drops events after the terminal one, so the live event goes out just before it.

const { resolveConversationPort } = require('./chat-terminal-settlement-service');

const HOOK_ID = /^[a-z0-9][a-z0-9_-]*$/;
const CODE = /^[a-z0-9_]+$/;
const EVENTS = new Set(['pre_tool', 'post_tool', 'turn_end', 'session_start']);
const MAX_ENTRIES = 8;
const MAX_ID_CHARS = 64;
const MAX_CODE_CHARS = 32;
const MAX_COUNT = 999;

// The collector's answer is untrusted: bounded copies of well-formed entries only.
function boundFailures(raw) {
  const failures = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (failures.length >= MAX_ENTRIES) break;
    if (typeof entry?.hook_id !== 'string' || typeof entry.code !== 'string') continue;
    const hookId = entry.hook_id.slice(0, MAX_ID_CHARS);
    const code = entry.code.slice(0, MAX_CODE_CHARS);
    if (!HOOK_ID.test(hookId) || !CODE.test(code) || !EVENTS.has(entry.event) || !Number.isInteger(entry.count)) continue;
    failures.push({ hook_id: hookId, event: entry.event, code, count: Math.min(Math.max(entry.count, 1), MAX_COUNT) });
  }
  return failures;
}

// Takes (and clears) this chat's failures only when this settle will save a row: a paused reply, one that
// already settled and a path without the terminal coordinator leave them for the next reply.
function takeFailures(ctx, kind) {
  if (kind === 'question_batch' || ctx.visibleCompletionEmitted || ctx.userMessagePersisted === false) return [];
  const { service, turnLease } = ctx;
  if (!service?.terminalCoordinator?.settle || !turnLease?.identity
    || !resolveConversationPort(service, turnLease.store)) return [];
  return boundFailures(service.projectHookEvents?.takeFailures?.(ctx.resolvedSessionId));
}

// Appends the row to the terminal mutation and emits its live twin. No failures: nothing changes.
// Never throws: a hook line must not cost the reply its settle.
function attachProjectHookNotice(ctx, { kind, mutation, timestamp } = {}) {
  let row;
  try {
    const failures = takeFailures(ctx, kind);
    if (!failures.length) return false;
    row = {
      id: `hook_notice_${ctx.streamId}`, role: 'system', kind: 'system_notice',
      system_notice_kind: 'project_hook_notice', turn_id: ctx.turnId, content: '', status: 'complete',
      project_hook_notice: { failures }, timestamp: timestamp || new Date().toISOString(),
    };
  } catch {
    ctx.service?._emitServiceLog?.('WARN', 'project_hook.notice_failed', {
      sessionId: ctx.resolvedSessionId, streamId: ctx.streamId,
    });
    return false;
  }
  // The store takes the chat's preview from the last row, and this one has no text: keep the reply's.
  const last = mutation.messages[mutation.messages.length - 1];
  if (last?.content) {
    mutation.preferencePatch = { ...mutation.preferencePatch, last_message_preview: String(last.content).slice(0, 160) };
  }
  mutation.messages = [...mutation.messages, row];
  try {
    ctx.emitChatStream(
      { type: 'project_hook_notice', streamId: ctx.streamId, sessionId: ctx.resolvedSessionId, turnId: ctx.turnId, message: row },
      { channel: 'control', phase: null }
    );
  } catch {
    // The live line is best effort; the row still rides the terminal mutation.
  }
  return true;
}

module.exports = { attachProjectHookNotice };
