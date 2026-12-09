/* Team tab: what this PC has read of each side-thread in a shared project conversation (row 223 closeout, ledger L73; the
 * approved "thread marks" mockup, D1 A and D2 A).
 *
 * A row whose thread holds replies this member has not opened says so ("3 replies, 2 new, last 9:14 AM"), and an opened
 * thread shows one quiet "New" line above the first of them. This module keeps the count a thread had when it was last
 * read, per team, member, conversation and thread root, ON THIS PC only: one bounded, versioned record in this window's
 * localStorage (`jenny.teamThreadMarks.v1`), the way renderer-team-list-prefs.js keeps folds. It is never sent to the host
 * and the host stores nothing about it (D2 A): a thread read on another PC shows as new here.
 *
 *   { v: 1, teams: { <team id>: { first: { <member id>|<session id>: ms }, threads: { <member id>|<session id>|<root id>: { n } } } } }
 *
 * - `first`: when this PC first saw the conversation. A thread with no record counts as all new only when its last reply is
 *   later than that; any other starts as read, so a fresh install does not mark every old thread.
 * - `threads`: the reply count last read, at most 500 per team (the one touched longest ago goes first); at most 64 teams.
 * - Thread summaries carry `reply_count`, `last_reply_at` and `rev`, no author and no reply id: the count of new replies is
 *   the count read against the count now, so a reply this member wrote on another PC counts as new here. An opened thread
 *   skips this member's own replies when it places its "New" line (`firstNewIndex`).
 * Every read and write is best effort: storage can be absent, blocked or full, and the marks then hold while the conversation is
 * shown only. A stored record is never trusted: another version or a wrong shape reads as nothing kept. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamThreadMarks = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const KEY = 'jenny.teamThreadMarks.v1';
  const VERSION = 1;
  const TEAMS_MAX = 64;
  const THREADS_MAX = 500;
  const FIRST_MAX = 256;
  const KEY_MAX = 700;

  const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
  const msOf = (value) => { const ms = typeof value === 'number' ? value : Date.parse(value); return Number.isFinite(ms) ? ms : 0; };

  function normalize(raw) {
    const from = isObject(raw) ? raw : {};
    const first = isObject(from.first) ? Object.entries(from.first).filter(([key, at]) => key.length <= KEY_MAX && Number.isFinite(at) && at > 0).slice(-FIRST_MAX) : [];
    const threads = isObject(from.threads) ? Object.entries(from.threads).filter(([key, rec]) => key.length <= KEY_MAX && isObject(rec) && Number.isSafeInteger(rec.n) && rec.n >= 0)
      .slice(-THREADS_MAX).map(([key, rec]) => [key, { n: rec.n }]) : [];
    return { first: new Map(first), threads: new Map(threads) };
  }

  const cache = { store: null, teams: new Map() }; // team id -> { first: Map, threads: Map }: what this window's storage holds, read once

  // What storage holds, parsed once per stored string (a draw asks for every row with a thread: the string is compared, not parsed again).
  const parsed = { store: null, raw: undefined, kept: null };
  function stored() {
    try {
      const store = globalThis.window && globalThis.window.localStorage;
      if (!store) return null;
      const raw = store.getItem(KEY);
      if (parsed.store === store && parsed.raw === raw) return parsed.kept;
      Object.assign(parsed, { store, raw, kept: null });
      const data = JSON.parse(raw || 'null');
      parsed.kept = { store, teams: isObject(data) && data.v === VERSION && isObject(data.teams) ? data.teams : {} };
      return parsed.kept;
    } catch (_error) { return null; }
  }
  // `local`: where a record is held when there is no storage to keep it in, or when it is not to be written there (`persist: false`:
  // the record is read from storage once, as a starting point, and changes stay in `local`).
  function teamRecord(teamId, local, persist) {
    const kept = stored();
    const held = kept && persist ? cache.teams : local;
    if (kept && persist && cache.store !== kept.store) { cache.store = kept.store; cache.teams = new Map(); return teamRecord(teamId, local, persist); }
    if (!held.has(teamId)) held.set(teamId, normalize(kept && Object.hasOwn(kept.teams, teamId) ? kept.teams[teamId] : null));
    return held.get(teamId);
  }
  function save(teamId, rec, persist) {
    const kept = persist ? stored() : null;
    if (!kept) return;
    const teams = Object.entries(kept.teams).filter(([key]) => key !== teamId).slice(-(TEAMS_MAX - 1));
    teams.push([teamId, { first: Object.fromEntries(rec.first), threads: Object.fromEntries(rec.threads) }]);
    try { kept.store.setItem(KEY, JSON.stringify({ v: VERSION, teams: Object.fromEntries(teams) })); } catch (_error) { /* blocked or full: held for this run */ }
  }
  // Map insertion order is the age: a touched entry goes to the end, the oldest go first.
  function put(map, key, value, max) {
    map.delete(key);
    map.set(key, value);
    while (map.size > max) map.delete(map.keys().next().value);
  }

  /** `me()`: this member's id ('' until known: nothing is kept then); `persist: false`: nothing is written to storage (the Board's column keeps
   * no team's ids on disk: it starts from what the Team tab kept and holds its own reading in memory); `now()`: for tests. */
  function createMarks({ teamId, me, sessionId, persist = true, now = Date.now }) {
    const team = String(teamId || '');
    const local = new Map();
    const record = () => teamRecord(team, local, persist);
    const who = () => (typeof me === 'function' ? String(me() || '') : '');
    const convKey = () => who() + '|' + String(sessionId || '');
    const threadKey = (rootId) => convKey() + '|' + String(rootId || '');
    const usable = (rootId) => Boolean(team && who() && typeof rootId === 'string' && rootId && threadKey(rootId).length <= KEY_MAX);

    function seen(rootId, summary) {
      if (!usable(rootId) || !summary) return 0;
      const rec = record();
      const kept = rec.threads.get(threadKey(rootId));
      if (kept) return kept.n;
      const first = rec.first.get(convKey());
      return first !== undefined && msOf(summary.last_reply_at) > first ? 0 : count(summary.reply_count);
    }

    return {
      /** The snapshot's `threads` list is in: stamps the first sight of this conversation and starts every older thread as read. */
      sync(list) {
        if (!team || !who()) return;
        const rec = record();
        let dirty = false;
        if (!rec.first.has(convKey())) { put(rec.first, convKey(), now(), FIRST_MAX); dirty = true; }
        const first = rec.first.get(convKey());
        for (const t of Array.isArray(list) ? list : []) {
          if (!t || !usable(t.root_id) || rec.threads.has(threadKey(t.root_id)) || msOf(t.last_reply_at) > first) continue;
          put(rec.threads, threadKey(t.root_id), { n: count(t.reply_count) }, THREADS_MAX);
          dirty = true;
        }
        if (dirty) save(team, rec, persist);
      },
      /** How many of a thread's replies count as read: what was last read, else all of them when it is older than this PC's first
       * sight of the conversation, else none. `summary`: { reply_count, last_reply_at }. */
      seen,
      /** The replies the member has not read. */
      fresh(rootId, summary) { return summary && usable(rootId) ? Math.max(0, count(summary.reply_count) - seen(rootId, summary)) : 0; },
      /** The thread was read up to `n` replies; true when the record changed. */
      read(rootId, n) {
        if (!usable(rootId)) return false;
        const rec = record();
        const kept = rec.threads.get(threadKey(rootId));
        if (kept && kept.n === count(n)) return false;
        put(rec.threads, threadKey(rootId), { n: count(n) }, THREADS_MAX);
        save(team, rec, persist);
        return true;
      },
    };
  }

  /** The index in `replies` (oldest first) of the first reply that was new when a thread with `seen` read replies was opened,
   * skipping a deleted reply and `me`'s own; -1 when there is none. */
  function firstNewIndex(replies, seen, me) {
    if (!Array.isArray(replies) || !Number.isSafeInteger(seen) || seen < 0) return -1;
    for (let i = seen; i < replies.length; i += 1) {
      const r = replies[i];
      if (!r || r.deleted || (r.author && r.author.kind === 'member' && r.author.member_id === me)) continue;
      return i;
    }
    return -1;
  }

  /** For tests: forgets what this run holds, so the next read is from storage. */
  function reset() { cache.store = null; cache.teams = new Map(); Object.assign(parsed, { store: null, raw: undefined, kept: null }); }

  return { KEY, THREADS_MAX, createMarks, firstNewIndex, reset };
});
