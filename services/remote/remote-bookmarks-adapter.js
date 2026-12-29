'use strict';

// Bookmarks for a paired phone: the list across chats, marking a message, and the ids one chat's snapshot carries. The
// list is built from the session summaries, so no transcript is opened. BackendService stays the one writer. Nothing
// here logs a name or an excerpt.
const { remoteError } = require('./remote-errors');
const { REMOTE_LIMITS } = require('./remote-limits');
const { cleanText, projectBookmarkedIds } = require('./remote-snapshot-projector');

const TITLE_MAX = 200;
const NAME_MAX = 80;
// The writer's refusals a phone can put into words; any other reads as a PC that could not be reached.
const REFUSALS = Object.freeze({ full: 'bookmarks_full', message_not_found: 'message_gone' });

function createRemoteBookmarksAdapter({ backendService, sessionAccess } = {}) {
  if (!backendService || !sessionAccess) throw new TypeError('the bookmark adapter needs the backend and session access');
  const enabled = () => backendService.featureFlags?.message_bookmarks !== false;

  function list() {
    if (!enabled()) return { enabled: false, bookmarks: [], more: false };
    const all = sessionAccess.listVisible().flatMap((summary) => (summary.bookmarks || []).map((entry) => ({ summary, entry })));
    all.sort((left, right) => (Date.parse(right.entry.created_at) || 0) - (Date.parse(left.entry.created_at) || 0));
    return {
      enabled: true,
      bookmarks: all.slice(0, REMOTE_LIMITS.BOOKMARKS_MAX).map(({ summary, entry }) => ({
        session_id: summary.id,
        message_id: entry.message_id,
        title: summary.session_role === 'primary' ? 'Jenny' : cleanText(summary.title, TITLE_MAX),
        name: cleanText(entry.name || entry.excerpt, NAME_MAX),
        at: cleanText(entry.message_at || entry.created_at, 40),
      })),
      more: all.length > REMOTE_LIMITS.BOOKMARKS_MAX,
    };
  }

  async function set(_actor, params) {
    const { id } = sessionAccess.requireVisible(params.session_id);
    let result = null;
    try {
      result = await backendService.setMessageBookmark(id, params.message_id, { on: params.on });
    } catch { /* said as not reachable */ }
    if (result?.ok !== true) {
      if (Object.hasOwn(REFUSALS, result?.reason)) throw remoteError('invalid_request', REFUSALS[result.reason]);
      throw remoteError('not_reachable', 'backend');
    }
    // Desktop's window otherwise learns only of its own changes.
    backendService.emitSessionsChanged?.({ session_ids: [id] });
    return { on: params.on };
  }

  // Ids only, of one chat the caller may see.
  function markedIds(sessionId) {
    const summary = sessionAccess.requireVisible(sessionId);
    return enabled() ? projectBookmarkedIds(summary) : [];
  }

  // The chat's snapshot, with its marked ids. Read after the snapshot's own waits, so a chat hidden meanwhile is refused.
  const withMarks = (snapshot) => async (actor, params, context) => {
    const data = await snapshot(actor, params, context);
    return { ...data, bookmarked: markedIds(params.session_id) };
  };

  return Object.freeze({
    handlers: Object.freeze({ 'chats.bookmarks': list, 'chats.bookmark': set }), markedIds, withMarks,
  });
}

module.exports = { createRemoteBookmarksAdapter };
