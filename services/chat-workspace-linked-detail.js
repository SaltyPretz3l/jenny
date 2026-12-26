'use strict';

/* services/chat-workspace-linked-detail.js - one linked chat's detail for its
 * page in Background tasks (row 206, C33), behind ChatWorkspaceService, which
 * keeps a one-line method for it.
 *
 * The pushed summary stays small (a title and a state per linked work). This
 * read adds what the open page shows: the chat's model, its first prompt, its
 * latest steps and the work a Stop would cancel. It is read-only.
 *
 * Authority. The renderer names the session it is in and the linked chat. The
 * linked chat must be a direct child of that session by its own stored
 * `spawned_from`; any other chat, a chat that does not exist and the session
 * itself all get the same `not_linked` answer, so the method cannot be used to
 * probe for or read another chat. Everything returned is bounded text: it is
 * drawn as text by the renderer and nothing here is logged.
 */

const { fail, isPlainObject, succeed, validSessionId } = require('./chat-workspace-contract');
const { boundedTitle } = require('./chat-workspace-summary-sections');

const MAX_PROMPT_CHARS = 2000;
const MAX_STEPS = 20;
const MAX_STEP_TEXT_CHARS = 160;
const MAX_LABEL_CHARS = 160;
const WORKS_PER_CHILD = 50;
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const STOPPABLE = new Set(['pending', 'paused']);
const WORK_STATUSES = new Set(['pending', 'paused', 'running', 'completed', 'failed', 'cancelled', 'needs_attention']);
const STATUS_TOKEN = /^[a-z][a-z_]{0,31}$/u;
// Control, bidi and format characters; a line break and a tab are kept for the prompt only.
const UNSAFE_CHARS = /(?![\n\t])[\p{Cc}\p{Cf}]/gu;
const KEYS = ['linked_session_id', 'schema_version', 'session_id'];

function validateLinkedChatDetailRequest(raw) {
  if (!isPlainObject(raw) || Object.keys(raw).sort().join(',') !== KEYS.join(',')
    || raw.schema_version !== 1 || !validSessionId(raw.session_id) || !validSessionId(raw.linked_session_id)) {
    return { ok: false, reason: 'invalid_request' };
  }
  return { ok: true, value: { session_id: raw.session_id, linked_session_id: raw.linked_session_id } };
}

// -> { text, truncated } cut on a code point boundary, or null for no text.
function boundedText(value, maxChars, { lines = false } = {}) {
  if (typeof value !== 'string') return null;
  const cut = value.length > maxChars * 4; // a long text is cut before it is cleaned: no more than 4 units per kept point
  let clean = (cut ? value.slice(0, maxChars * 4).replace(/[\uD800-\uDBFF]$/u, '') : value).replace(/\r\n?/gu, '\n').replace(UNSAFE_CHARS, '');
  clean = lines ? clean.trim() : clean.replace(/\s+/gu, ' ').trim();
  if (!clean) return null;
  const points = Array.from(clean);
  return points.length > maxChars || cut
    ? { text: points.slice(0, maxChars).join(''), truncated: true }
    : { text: clean, truncated: false };
}

function labelOrNull(value) {
  return boundedText(value, MAX_LABEL_CHARS)?.text || null;
}

function firstPrompt(messages) {
  for (const message of messages) {
    if (message?.role !== 'user' || (message.kind && message.kind !== 'message')) continue;
    const prompt = boundedText(message.content, MAX_PROMPT_CHARS, { lines: true });
    if (prompt) return prompt;
  }
  return null;
}

// The newest tool calls, oldest first, and how many there were in all. `{ lastOnly }` stops at the newest one and
// leaves `total` uncounted (a list row needs only its last step).
function latestSteps(messages, { lastOnly = false } = {}) {
  const steps = [];
  const seen = new Set(); // an approved call is saved twice under one id (waiting, then as it ran): the last row counts
  let total = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.kind !== 'tool_use') continue;
    const call = isPlainObject(message.tool_call) ? message.tool_call : {};
    if (call.call_id && seen.has(call.call_id)) continue;
    if (call.call_id) seen.add(call.call_id);
    total += 1;
    if (steps.length >= MAX_STEPS) continue;
    const tool = labelOrNull(call.tool_name);
    if (!tool) { total -= 1; continue; }
    steps.push({
      tool_name: tool,
      summary: boundedText(call.summary ?? message.content, MAX_STEP_TEXT_CHARS)?.text || null,
      status: typeof call.status === 'string' && STATUS_TOKEN.test(call.status) ? call.status : null,
    });
    if (lastOnly) break;
  }
  return { steps: steps.reverse(), total };
}

// The child's works, newest first: the one a Stop acts on is the newest that has not ended.
function worksOf(runtimeStore, linkedId) {
  if (typeof runtimeStore?.listSummaries !== 'function') return null;
  const page = runtimeStore.listSummaries({ sessionId: linkedId, limit: WORKS_PER_CHILD });
  return (Array.isArray(page?.items) ? page.items : []).filter((work) => work?.session_id === linkedId
    && typeof work.work_id === 'string' && WORK_STATUSES.has(work.status)
    && Number.isSafeInteger(work.revision) && work.revision >= 1);
}

function getLinkedChatDetail(service, raw) {
  const checked = validateLinkedChatDetailRequest(raw);
  if (!checked.ok) return fail(checked.reason);
  const { session_id: sessionId, linked_session_id: linkedId } = checked.value;
  const known = service._readSession(sessionId);
  if (!known.ok) return fail(known.reason);
  if (linkedId === sessionId) return fail('not_linked');
  let child;
  let messages;
  let works;
  try {
    const store = service._getStore();
    child = store?.getSessionSummary?.(linkedId) || null;
    if (!child || child.spawned_from?.parent_session_id !== sessionId) return fail('not_linked');
    messages = typeof store.peekSessionMessages === 'function' ? store.peekSessionMessages(linkedId) : null;
    works = worksOf(service._getRuntimeStore(), linkedId);
  } catch {
    service._log('WARN', 'chat_workspace.linked_detail_failed', {});
    return fail('unavailable', { retryable: true });
  }
  const list = Array.isArray(messages) ? messages : [];
  const { steps, total } = latestSteps(list);
  // The Stop target: the newest queued or paused work, else the newest open one (a running turn hides no queued work).
  const open = works ? works.find((work) => STOPPABLE.has(work.status)) || works.find((work) => !TERMINAL.has(work.status)) || null : null;
  return succeed({
    session_id: sessionId,
    linked_session_id: linkedId,
    title: boundedTitle(child.title),
    model: labelOrNull(child.last_model_used) || labelOrNull(child.preferred_model),
    reasoning_effort: labelOrNull(child.reasoning_effort),
    // False until the chat's first turn exists: its message box stays closed until then.
    started: list.length > 0 || Boolean(works && works.length > 0),
    prompt: firstPrompt(list),
    steps,
    step_count: total,
    // Null when the runtime store cannot be read or nothing is waiting or running.
    work: open ? { work_id: open.work_id, status: open.status, revision: open.revision } : null,
    sampled_at: service._iso(),
  });
}

module.exports = {
  MAX_PROMPT_CHARS,
  MAX_STEPS,
  MAX_STEP_TEXT_CHARS,
  boundedText,
  firstPrompt,
  getLinkedChatDetail,
  labelOrNull,
  latestSteps,
  validateLinkedChatDetailRequest,
};
