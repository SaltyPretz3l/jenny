'use strict';

// Words in past messages, from the sidecar's conversation index (row 278): one search for the Chats sidebar and for a
// paired phone. The index is derived data and may be behind, so every hit is checked against the chat as it is now, and
// callers take titles from the chat, never from the index. Nothing here logs a query, a title or a snippet.
const { API_VERSION } = require('./sidecar-client');
const { visibleChatPredicate } = require('./memory-reflection-eligibility');
const { projectIdOf } = require('../tools/builtin/conversation-text');

const SEARCH_TIMEOUT_MS = 4000;
const SNIPPET_MAX = 280;
const MESSAGE_ID_MAX = 128;
const QUERY_MIN = 2;
const QUERY_MAX = 200;
const LIST_LIMIT = 50; // the sidecar's own most for a typed query
// Control characters, line separators, and marks that reorder the text around them.
const UNPRINTED_RE = /[\p{Cc}\u2028\u2029]/gu;
const BIDI_CONTROLS_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

const tidyQuery = (value) => String(value || '').replace(/\s+/gu, ' ').trim();

// One line of plain text.
function oneLine(value) {
  return String(value || '').slice(0, 4 * SNIPPET_MAX).replace(BIDI_CONTROLS_RE, '').replace(UNPRINTED_RE, ' ')
    .replace(/\s+/gu, ' ').slice(0, SNIPPET_MAX);
}

// The index's hits, or null when messages could not be searched: no sidecar, a refusal, or no answer in time.
async function askIndex(service, { query, projectId, limit, setTimer, clearTimer }) {
  const client = service.sidecarClient;
  if (!client || client.connected !== true || typeof client.request !== 'function') return null;
  let timer = null;
  const late = new Promise((resolve) => {
    timer = setTimer(() => resolve(null), SEARCH_TIMEOUT_MS);
    timer?.unref?.();
  });
  try {
    // No chat is asking, so none is excluded. `as_typed`: words only, the last one also as a prefix.
    // The search wants a project even when it is asked to span them all.
    const answer = await Promise.race([client.request('conversations.search', {
      accept_version: API_VERSION, query, project_id: projectIdOf(projectId), all_projects: !projectId, as_typed: true, limit,
    }, { timeoutMs: SEARCH_TIMEOUT_MS }), late]);
    return answer?.ok === true && Array.isArray(answer.hits) ? answer.hits : null;
  } catch {
    return null;
  } finally {
    clearTimer(timer);
  }
}

// A hit counts when its chat is one the caller may show AND one the conversation tools may quote: a chat locked, deleted
// or kept out of memory since it was indexed gives none.
function checkedHits(service, rawHits, isVisible) {
  let mayQuote = null;
  const hits = [];
  for (const hit of rawHits) {
    const messageId = hit?.message_id;
    if (typeof messageId !== 'string' || !messageId || messageId.length > MESSAGE_ID_MAX) continue;
    if (typeof hit.session_id !== 'string' || !isVisible(hit.session_id)) continue;
    const summary = service.sessionStore.getSessionSummary(hit.session_id);
    if (!summary) continue;
    mayQuote ||= visibleChatPredicate(service);
    // An emptied chat has nothing left to quote.
    if (!mayQuote(summary) || !(summary.message_count > 0)) continue;
    hits.push({ summary, message_id: messageId, role: hit.role === 'user' ? 'user' : 'assistant',
      created_at: typeof hit.created_at === 'string' ? hit.created_at.slice(0, 64) : '', snippet: oneLine(hit.snippet) });
  }
  return hits;
}

/**
 * -> { status, hits: [{ summary, message_id, role, created_at, snippet }], capped }. `status`: 'ok', 'not_ready' (no
 * sidecar, a refusal, no answer in time) or 'off' (this Jenny keeps no index). `capped`: the index had as many as asked.
 */
async function searchChatMessages(service, { query, projectId = '', limit, isVisible = () => true, setTimer = setTimeout, clearTimer = clearTimeout }) {
  if (service.featureFlags?.memory_v2_enabled === false || service.hostMode === 'server') return { status: 'off', hits: [], capped: false };
  const raw = await askIndex(service, { query, projectId, limit, setTimer, clearTimer });
  // Chats are read after the wait, so one hidden meanwhile gives nothing.
  try {
    if (raw) return { status: 'ok', hits: checkedHits(service, raw.slice(0, limit), isVisible), capped: raw.length >= limit };
  } catch { /* a chat store that cannot be read shows nothing */ }
  return { status: 'not_ready', hits: [], capped: false };
}

/** `sessions.searchMessages`: `{ query, projectId }` in, `{ status, hits, capped }` out, or `{ status: 'invalid' }`. */
async function searchMessagesForList(service, payload) {
  const query = tidyQuery(payload?.query);
  const projectId = payload?.projectId ?? '';
  if (typeof payload?.query !== 'string' || query.length < QUERY_MIN || query.length > QUERY_MAX
    || typeof projectId !== 'string' || projectId.length > MESSAGE_ID_MAX) return { status: 'invalid', hits: [], capped: false };
  const found = await searchChatMessages(service, { query, projectId, limit: LIST_LIMIT });
  return { ...found, hits: found.hits.map(({ summary, ...hit }) => ({ session_id: summary.id, ...hit })) };
}

module.exports = { SEARCH_TIMEOUT_MS, searchChatMessages, searchMessagesForList, tidyQuery };
