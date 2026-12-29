'use strict';

// Row 257: the one reader that returns helper sessions. The ordinary list omits them; a helper
// panel asks for the helpers of one parent chat. helper_meta is untrusted display data here: the
// type decides whether a row is a helper, the meta only says which parent it hangs under.
const { isHelperSession } = require('./session-type');

// Every helper summary, newest first. The store's own scan skips the per-row work of the full list.
function helperSummaries(store) {
  if (typeof store?.listHelperSummaries === 'function') return store.listHelperSummaries();
  const rows = store?.listSessions?.();
  return (Array.isArray(rows) ? rows : []).filter(isHelperSession);
}

// The helpers of one parent chat, newest first. A missing or empty id gives [].
function helpersOf(store, parentSessionId) {
  const parentId = typeof parentSessionId === 'string' ? parentSessionId.trim() : '';
  return parentId ? helperSummaries(store).filter((summary) => summary.helper_meta?.parent_session_id === parentId) : [];
}

// The chat a helper session works for, or '' for any other session.
function helperParentOf(store, sessionId) {
  const summary = store?.getSessionSummary?.(sessionId);
  return isHelperSession(summary) ? String(summary.helper_meta?.parent_session_id || '') : '';
}

// A helper's own messages: its transcript without the copy of the chat it may have started with (row 257 Wave 6).
function ownMessages(session) {
  const rows = Array.isArray(session?.messages) ? session.messages : [];
  return isHelperSession(session) && session.helper_meta?.fork ? rows.slice(session.helper_meta.fork.rows) : rows;
}

// A helper's first task: the first user prompt of its transcript (a continuation's copy starts with it).
function firstTaskRow(messages) {
  return (Array.isArray(messages) ? messages : []).find((row) => row?.role === 'user' && (!row.kind || row.kind === 'message')
    && typeof row.content === 'string' && row.content.trim()) || null;
}

async function listHelperSessions(service, parentSessionId) {
  return helpersOf(service.sessionStore, parentSessionId).map((summary) => structuredClone(summary));
}

module.exports = { firstTaskRow, helperParentOf, helperSummaries, helpersOf, listHelperSessions, ownMessages };
