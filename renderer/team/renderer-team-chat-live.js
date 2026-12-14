/* The short-lived live state of the team chat store (moved out of renderer-team-chat-store.js in row 236, slice W4.2): who is
 * typing, per channel and per watched thread, and the latest frame of Jenny's answer in a thread. Pure state and one
 * timer; no DOM.
 *
 * - Typing: one entry per member of the team and channel, gone 6 s after its last push, under one timer for every team;
 *   dropped with its team, on `closeChannel` and on `stop`. A thread's typing is kept the same way, only for a thread a
 *   column watches (`watchThread`), and goes when it stops watching.
 * - Jenny's stream (row 223 Phase 3): the latest frame per thread, oldest first and bounded.
 *
 * `api` is the store's: { teams (team id -> state), stateOf(teamId), notify(change) }. Each team state holds `typing`
 * (typing key -> member -> expiry), `threads` (the typing keys of watched threads), `timelines`, `members` and `jenny`
 * (`channel:root` -> frame). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamChatLive = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const TYPING_MS = 6_000;
  const JENNY_STATES = new Set(['waiting', 'reading', 'writing', 'done', 'failed']);
  const JENNY_KEEP = 32;

  // A typing key: the channel, or `channel|root` for a thread (ids hold no '|').
  const typingKey = (channelId, rootId) => (rootId ? channelId + '|' + rootId : channelId);

  function createChatLive({ teams, stateOf, notify }) {
    let typingTimer = null;

    // ---------------------------------------------------------------- typing

    // One timer for every team: it runs at the earliest expiry, drops what expired and tells.
    function armTyping() {
      clearTimeout(typingTimer);
      typingTimer = null;
      let next = Infinity;
      for (const state of teams.values()) for (const who of state.typing.values()) for (const at of who.values()) next = Math.min(next, at);
      if (next === Infinity) return;
      typingTimer = setTimeout(expireTyping, Math.max(0, next - Date.now()));
    }
    function expireTyping() {
      typingTimer = null;
      const now = Date.now();
      for (const [teamId, state] of teams) {
        for (const [key, who] of state.typing) {
          let gone = false;
          for (const [memberId, at] of who) if (at <= now) { who.delete(memberId); gone = true; }
          if (!who.size) state.typing.delete(key);
          const [channelId, rootId = null] = key.split('|');
          if (gone) notify({ team_id: teamId, type: 'typing', channel_id: channelId, thread_root_id: rootId });
        }
      }
      armTyping();
    }
    // A member of the team typing in a channel, or in a thread a column watches (never someone not in the
    // member list). Only for a channel open in this window; a refresh of someone already listed only moves
    // their expiry.
    function onTyping(teamId, state, payload) {
      const { channel_id: channelId, member_id: memberId } = payload;
      const rootId = typeof payload.thread_root_id === 'string' ? payload.thread_root_id : null;
      const key = typeof channelId === 'string' ? typingKey(channelId, rootId) : '';
      if (!key || !state.timelines.has(channelId) || (rootId && !state.threads.has(key))
        || !(state.members || []).some((m) => m.member_id === memberId)) return;
      if (!state.typing.has(key)) state.typing.set(key, new Map());
      const listed = state.typing.get(key);
      const known = listed.has(memberId);
      listed.set(memberId, Date.now() + TYPING_MS);
      armTyping();
      if (!known) notify({ team_id: teamId, type: 'typing', channel_id: channelId, thread_root_id: rootId });
    }

    // A thread column shows a thread: its typing is kept until the answer is called.
    function watchThread(teamId, channelId, rootId) {
      const state = stateOf(teamId);
      const key = typingKey(channelId, rootId);
      if (!state) return () => {};
      state.threads.add(key);
      return function unwatch() {
        state.threads.delete(key);
        if (state.typing.delete(key)) armTyping();
        const held = state.jenny.get(channelId + ':' + rootId);
        if (held && held.state === 'failed') state.jenny.delete(channelId + ':' + rootId); // a failure stays until the thread closes
      };
    }

    // ---------------------------------------------------------------- Jenny's stream

    // One frame of her answer (`jenny_stream`): the latest per thread is kept, oldest first and bounded; `done` of the held ask drops
    // it (the stored reply arrives as a message); a failed one stays until a new ask there or the thread closes.
    function onJenny(teamId, state, p) {
      if (typeof p.channel_id !== 'string' || typeof p.root_id !== 'string' || !JENNY_STATES.has(p.state)) return;
      const key = p.channel_id + ':' + p.root_id;
      const held = state.jenny.get(key);
      if (p.state === 'done' && (!held || held.ask_id !== p.ask_id)) return;
      state.jenny.delete(key);
      const str = (v) => (typeof v === 'string' ? v : null);
      if (p.state !== 'done') {
        state.jenny.set(key, { ask_id: p.ask_id, state: p.state, text: str(p.text) && p.text.slice(0, 20_000), position: Number.isSafeInteger(p.position) ? p.position : null,
          served_by: str(p.served_by), reason: str(p.reason), message_id: str(p.message_id), at: Date.now() });
        while (state.jenny.size > JENNY_KEEP) state.jenny.delete(state.jenny.keys().next().value);
      }
      notify({ team_id: teamId, type: 'jenny', channel_id: p.channel_id, root_id: p.root_id });
    }

    // Who is typing in a channel (or one of its threads) now, in the order they started.
    function typing(teamId, channelId, rootId = null) {
      const state = stateOf(teamId);
      const who = state && state.typing.get(typingKey(channelId, rootId));
      const now = Date.now();
      return who ? [...who].filter(([, at]) => at > now).map(([id]) => id) : [];
    }
    // The latest stream frame of her answer in a thread (the root's id), or null.
    function jennyFrame(teamId, channelId, rootId) {
      const state = stateOf(teamId);
      return (state && state.jenny.get(channelId + ':' + rootId)) || null;
    }

    // Stops holding a channel's typing (its timeline is gone).
    function dropChannelTyping(state, channelId) {
      let gone = false;
      for (const key of [...state.typing.keys()]) if (key === channelId || key.startsWith(channelId + '|')) { state.typing.delete(key); gone = true; }
      if (gone) armTyping();
    }

    // Drops the timer (the store is disposed).
    function stop() {
      clearTimeout(typingTimer);
      typingTimer = null;
    }

    return { armTyping, onTyping, onJenny, watchThread, typing, jennyFrame, dropChannelTyping, stop };
  }

  return { createChatLive };
});
