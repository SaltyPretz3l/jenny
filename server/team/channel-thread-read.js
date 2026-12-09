'use strict';

// Reads of one chat thread through the store's thread page (`store.thread`), the only two ways a coordinator reads a
// thread: the whole thread up to a sequence (`walkThread`, a page walk of at most WALK_REPLIES_MAX replies), and its
// latest few replies up to a sequence (`latestReplies`), whose cost follows the window asked for, not the thread's
// length.
//
// The store pages forward only (`afterSeq`). `latestReplies` finds where the window starts by halving over the
// sequence: a read of `count + 1` replies after a point says whether more than `count` replies lie between that
// point and the end, so about log2(asking sequence) small reads place the window, and a short thread costs one read.

const PAGE = 100;
const PAGES_MAX = 50;
const WALK_REPLIES_MAX = PAGE * PAGES_MAX;

/**
 * Every reply with a sequence in (afterSeq, upToSeq], oldest first, at most WALK_REPLIES_MAX; the walk stops at the
 * first reply past `upToSeq`. Answers { root, replies } or null when the thread cannot be read.
 */
function walkThread(store, channelId, rootId, { afterSeq = 0, upToSeq = Number.MAX_SAFE_INTEGER } = {}) {
  let root = null;
  const replies = [];
  let from = afterSeq;
  for (let page = 0; page < PAGES_MAX; page += 1) {
    const read = store.thread(channelId, { rootId, afterSeq: from, limit: PAGE });
    if (read?.ok !== true) return null;
    root = read.root;
    for (const reply of read.replies) {
      if (reply.seq > upToSeq) return { root, replies };
      replies.push(reply);
    }
    if (!read.has_more || !read.replies.length) break;
    from = read.replies[read.replies.length - 1].seq;
  }
  return { root, replies };
}

// The first `count + 1` replies after `afterSeq` that are at or before `upToSeq`.
function probe(store, channelId, rootId, afterSeq, count, upToSeq) {
  const read = store.thread(channelId, { rootId, afterSeq, limit: count + 1 });
  if (read?.ok !== true) return null;
  return { root: read.root, replies: read.replies.filter((reply) => reply.seq <= upToSeq) };
}

/**
 * The latest `count` replies with a sequence at or before `upToSeq`, oldest first, with the thread's root. `complete`
 * says the window starts at the thread's first reply. Answers { root, replies, complete } or null (unreadable).
 */
function latestReplies(store, channelId, rootId, upToSeq, count) {
  // A window the page cannot count (or an open-ended read) walks forward and keeps the end.
  if (count >= PAGE || upToSeq >= Number.MAX_SAFE_INTEGER) {
    const all = walkThread(store, channelId, rootId, { upToSeq });
    return all && { root: all.root, replies: all.replies.slice(-count), complete: all.replies.length <= count };
  }
  const whole = probe(store, channelId, rootId, 0, count, upToSeq);
  if (!whole) return null;
  if (whole.replies.length <= count) return { ...whole, complete: true };
  // More than `count` replies up to the ask: the smallest `after` with at most `count` replies left to read is the
  // window's start (the loop keeps "more than count after `low`, at most count after `high`").
  let [low, high] = [0, upToSeq];
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    const found = probe(store, channelId, rootId, middle, count, upToSeq);
    if (!found) return null;
    if (found.replies.length > count) low = middle; else high = middle;
  }
  const window = probe(store, channelId, rootId, high, count, upToSeq);
  return window && { ...window, complete: false };
}

module.exports = { WALK_REPLIES_MAX, latestReplies, walkThread };
