'use strict';

// Chat search for a paired phone (row 229): chat names from Desktop's own list, and words in messages from the
// sidecar's conversation index. The index is derived data and may be behind, so every hit is checked against the
// chat as it is now and takes its title from there. Nothing here logs a query, a title or a snippet.
const { remoteError } = require('./remote-errors');
const { REMOTE_LIMITS } = require('./remote-limits');
const { cleanText } = require('./remote-snapshot-projector');
const { API_VERSION } = require('../backend/sidecar-client');
const { visibleChatPredicate } = require('../backend/memory-reflection-eligibility');

const SEARCH_TIMEOUT_MS = 4000;
const TITLE_MAX = 200;
const SNIPPET_MAX = 280;
const MESSAGE_ID_MAX = 128;
// The search wants a project even when it is asked to span them all.
const GENERAL_PROJECT_ID = 'project_general';
const PRIMARY_NAME = 'jenny';
// Marks that reorder the text around them.
const BIDI_CONTROLS_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

const lower = (value) => String(value || '').toLocaleLowerCase();
const activity = (summary) => Date.parse(summary.updated_at) || 0;

// One line of plain text.
function oneLine(value) {
  const text = String(value || '').slice(0, 4 * SNIPPET_MAX).replace(BIDI_CONTROLS_RE, '');
  return cleanText(text, text.length).replace(/\s+/g, ' ').slice(0, SNIPPET_MAX);
}

function createRemoteSearchAdapter({
  backendService,
  sessionAccess,
  // The personal adapter's `sessions.list` rows, for chats already checked.
  projectRows,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (!backendService || !sessionAccess || typeof projectRows !== 'function') {
    throw new TypeError('the search adapter needs the backend, session access and the row reader');
  }

  function matchingNames(needle) {
    return sessionAccess.listVisible()
      .filter((summary) => lower(summary.title).includes(needle)
        || (summary.session_role === 'primary' && PRIMARY_NAME.includes(needle)))
      .sort((left, right) => activity(right) - activity(left))
      .slice(0, REMOTE_LIMITS.SEARCH_NAMES_MAX);
  }

  // The index's hits, or null when messages could not be searched: no sidecar, a refusal, or no answer in time.
  async function askIndex(query) {
    const client = backendService.sidecarClient;
    if (!client || client.connected !== true || typeof client.request !== 'function') return null;
    let timer = null;
    const late = new Promise((resolve) => {
      timer = setTimer(() => resolve(null), SEARCH_TIMEOUT_MS);
      timer?.unref?.();
    });
    try {
      // No chat is asking, so none is excluded. `as_typed`: words only, the last one also as a prefix.
      const answer = await Promise.race([client.request('conversations.search', {
        accept_version: API_VERSION,
        query,
        project_id: GENERAL_PROJECT_ID,
        all_projects: true,
        as_typed: true,
        limit: REMOTE_LIMITS.SEARCH_HITS_MAX,
      }, { timeoutMs: SEARCH_TIMEOUT_MS }), late]);
      return answer?.ok === true && Array.isArray(answer.hits) ? answer.hits : null;
    } catch {
      return null;
    } finally {
      clearTimer(timer);
    }
  }

  // A chat a phone may see AND one the conversation tools may show: a chat kept out of memory since it was indexed
  // gives no message, though its name can still be found.
  function checkedHits(rawHits) {
    let mayQuote = null;
    const hits = [];
    for (const hit of rawHits.slice(0, REMOTE_LIMITS.SEARCH_HITS_MAX)) {
      const messageId = hit?.message_id;
      if (typeof messageId !== 'string' || !messageId || messageId.length > MESSAGE_ID_MAX) continue;
      if (!sessionAccess.isVisible(hit.session_id)) continue;
      const summary = backendService.sessionStore.getSessionSummary(hit.session_id);
      mayQuote ||= visibleChatPredicate(backendService);
      // An emptied chat has nothing left to quote.
      if (!mayQuote(summary) || !(summary.message_count > 0)) continue;
      hits.push({
        session_id: summary.id, title: cleanText(summary.title, TITLE_MAX), message_id: messageId, snippet: oneLine(hit.snippet),
      });
    }
    return hits;
  }

  async function search(_actor, params = {}) {
    const query = String(params.query || '').replace(/\s+/g, ' ').trim();
    if (query.length < REMOTE_LIMITS.SEARCH_QUERY_MIN) throw remoteError('invalid_request', 'bad_params');
    const rawHits = await askIndex(query);
    // Chats are read after the wait, so one hidden meanwhile is in neither list.
    let hits = null;
    if (rawHits !== null) {
      try { hits = checkedHits(rawHits); } catch { hits = null; }
    }
    const names = await projectRows(matchingNames(lower(query)));
    return { names, hits: hits || [], messages_searched: hits !== null };
  }

  return Object.freeze({ handlers: Object.freeze({ 'chats.search': search }) });
}

module.exports = { createRemoteSearchAdapter, SEARCH_TIMEOUT_MS };
