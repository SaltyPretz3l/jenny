'use strict';

// The member client's copy of an open conversation's newest page (the snapshot it last pushed), kept so that two kinds
// of change can reach the renderer without a read of the whole page:
//
// - A teammate's message posted, edited, deleted or reacted to. The host's `session_changed` carries the one closed
//   row (server/team/conversation-shared.js `messageChange`); `patchedSnapshot` puts it in the copy. It answers null
//   when the copy cannot take it, and the caller reads the conversation instead: no row came with the event, the
//   revision moved (something else changed the copy would miss), a change names a row the copy does not hold, or the
//   row is not a teammate's message.
// - A thread's reply counts. A snapshot read before a thread change can be delivered after that change's event and
//   show the older counts. `noteThreadChange` keeps the newest counts heard per thread, bounded; `withNewerCounts`
//   puts them over a snapshot that is older: one whose read began before the event was heard and whose thread
//   summaries carry an older document revision (`rev`; a host older than that sends none, so the read order decides).
//
// Pure functions over a plain `entry` ({ threadSeq, threadNews }) and snapshots; nothing here reads or writes.

const MAX_THREAD_NEWS = 500;
const CHANGES = Object.freeze(['post', 'edit', 'delete', 'react']);

/** The snapshot with a teammate message's change applied, or null when the caller must read the conversation. */
function patchedSnapshot(snapshot, change, pageSize) {
  const { change: kind, message_id: id, message, revision } = change ?? {};
  if (!snapshot || !Array.isArray(snapshot.messages) || !CHANGES.includes(kind)) return null;
  if (!message || typeof id !== 'string' || message.id !== id || message.kind !== 'team_message') return null;
  if (typeof revision === 'string' && revision !== snapshot.session?.revision) return null;
  const at = snapshot.messages.findIndex((row) => row?.id === id);
  if (at >= 0 && snapshot.messages[at].kind !== 'team_message') return null;
  if (at >= 0) return { ...snapshot, messages: snapshot.messages.map((row, index) => (index === at ? message : row)) };
  if (kind !== 'post') return null;
  let messages = [...snapshot.messages, message];
  let hasMore = snapshot.has_more;
  let before = snapshot.next_before_message_id;
  if (messages.length > pageSize) {
    messages = messages.slice(messages.length - pageSize);
    hasMore = true;
    before = messages[0].id;
  }
  const { next_before_message_id: _old, ...rest } = snapshot;
  return { ...rest, messages, message_count: snapshot.message_count + 1, has_more: hasMore,
    ...(hasMore && typeof before === 'string' ? { next_before_message_id: before } : {}) };
}

/** Remembers a thread change the host told (`event` is a checked `team_conv_thread_changed`). */
function noteThreadChange(entry, event) {
  entry.threadSeq = (entry.threadSeq ?? 0) + 1;
  const news = entry.threadNews ?? (entry.threadNews = new Map());
  news.delete(event.root_id);
  news.set(event.root_id, { seq: entry.threadSeq, summary: { root_id: event.root_id, root_kind: event.root_kind,
    reply_count: event.reply_count, last_reply_at: event.last_reply_at, rev: event.rev } });
  while (news.size > MAX_THREAD_NEWS) news.delete(news.keys().next().value);
}

/**
 * The snapshot with the newer thread counts over it. `startedSeq` is `entry.threadSeq` (0 when none) when the read the
 * snapshot answers began. A change heard before that is in the snapshot already; one heard after it is put over the
 * summary unless the snapshot's own summaries are as new.
 */
function withNewerCounts(entry, snapshot, startedSeq) {
  const news = entry.threadNews;
  if (!news?.size || !snapshot) return snapshot;
  const held = Array.isArray(snapshot.threads) ? snapshot.threads : [];
  const readRev = held.reduce((most, summary) => Math.max(most, summary.rev ?? 0), 0);
  let threads = null;
  for (const [rootId, item] of news) {
    if (item.seq <= startedSeq || item.summary.rev <= readRev) { news.delete(rootId); continue; }
    threads ??= [...held];
    const at = threads.findIndex((summary) => summary.root_id === rootId);
    if (at >= 0) threads[at] = item.summary;
    else threads.push(item.summary);
  }
  return threads ? { ...snapshot, threads } : snapshot;
}

module.exports = { MAX_THREAD_NEWS, noteThreadChange, patchedSnapshot, withNewerCounts };
