'use strict';

// Chat search for a paired phone (row 229): chat names from Desktop's own list, and words in messages from the search
// Desktop's sidebar uses (chat-message-search.js). Nothing here logs a query, a title or a snippet.
const { remoteError } = require('./remote-errors');
const { REMOTE_LIMITS } = require('./remote-limits');
const { cleanText } = require('./remote-snapshot-projector');
const { SEARCH_TIMEOUT_MS, searchChatMessages, tidyQuery } = require('../backend/chat-message-search');

const TITLE_MAX = 200;
const PRIMARY_NAME = 'jenny';

const lower = (value) => String(value || '').toLocaleLowerCase();
const activity = (summary) => Date.parse(summary.updated_at) || 0;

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

  async function search(_actor, params = {}) {
    const query = tidyQuery(params.query);
    if (query.length < REMOTE_LIMITS.SEARCH_QUERY_MIN) throw remoteError('invalid_request', 'bad_params');
    const found = await searchChatMessages(backendService, {
      query, limit: REMOTE_LIMITS.SEARCH_HITS_MAX, isVisible: (id) => sessionAccess.isVisible(id), setTimer, clearTimer });
    // Names are read after the wait too, so a chat hidden meanwhile is in neither list.
    const names = await projectRows(matchingNames(lower(query)));
    const hits = found.hits.map(({ summary, message_id, snippet }) => ({
      session_id: summary.id, title: cleanText(summary.title, TITLE_MAX), message_id, snippet }));
    return { names, hits, messages_searched: found.status === 'ok' };
  }

  return Object.freeze({ handlers: Object.freeze({ 'chats.search': search }) });
}

module.exports = { createRemoteSearchAdapter, SEARCH_TIMEOUT_MS };
