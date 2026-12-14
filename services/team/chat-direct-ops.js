'use strict';

// The chat client's reads and live signals that the renderer asks for directly (slice 2a-4b onward), split out of
// chat-client.js in row 236 (slice W4.2) to keep it under its size cap: one page of history (older, through the host; the
// latest, through the cache and the loop's opening step), search, typing, presence and the notify level. Each takes the
// checked payload without its team id and answers { ok, ... } or a failure; none of them is queued. The client keeps the
// cache, the loop and the outbox; this holds no state of its own.

const { fieldsAnswer, historyAnswer, searchAnswer } = require('./chat-answers');
const { chatFailure } = require('./team-errors');

// A search page when the renderer names no limit.
const SEARCH_PAGE = 20;

/**
 * `deps`: the client's cache, ready(channelId), direct(operation, params, check), activate(), online(), notConnected(),
 * notFound(), snapshotReady(), pump(), pushTouched(ids), the loop's `reloads` set, `opening` map and reloading() (the channel
 * being reloaded now), the typingGate and presence holds, and `historyPage` (the default page size).
 * Returns { methods } keyed as the renderer's chat methods.
 */
function createChatDirectOps({ cache, ready, direct, activate, online, notConnected, notFound, snapshotReady, pump, pushTouched, reloads, opening, reloading, typingGate, presence, historyPage }) {
  async function history({ channel_id: channelId, before_seq: beforeSeq, limit = historyPage }) {
    activate();
    if (beforeSeq !== undefined) {
      return direct('team.chat.history', { channel_id: channelId, before_seq: beforeSeq, limit },
        (page) => historyAnswer(page, channelId, limit));
    }
    await snapshotReady();
    if (!cache.loaded) return notConnected();
    // Only a channel the overview listed is opened, so waiting opens stay within CHANNELS_MAX.
    if (!cache.channel(channelId)) return notFound();
    if (!cache.isOpen(channelId) || reloads.has(channelId) || reloading() === channelId) {
      if (!online()) return notConnected();
      const answer = await new Promise((resolve) => {
        const waiters = opening.get(channelId);
        if (waiters) waiters.push(resolve);
        else opening.set(channelId, [resolve]);
        pump();
      });
      if (!answer.ok) return chatFailure(answer);
    }
    cache.touch(channelId);
    const held = cache.cached(channelId);
    if (!held) return notConnected();
    return { ok: true, messages: held.messages, has_more: held.has_more };
  }

  async function search(value) {
    const refused = await ready(value.channel_id);
    if (refused) return refused;
    const limit = value.limit || SEARCH_PAGE;
    const scope = value.channel_id;
    const isListed = (channelId) => Boolean(cache.channel(channelId)) && (scope === undefined || channelId === scope);
    return direct('team.chat.search', { ...value, limit }, (page) => searchAnswer(page, isListed, limit));
  }

  async function typing(value) {
    const refused = await ready(value.channel_id);
    if (refused) return refused;
    const rootId = value.thread_root_id || null;
    if (!typingGate.allow(value.channel_id, rootId)) return { ok: true };
    // Only a send the host never answered (not connected, stopped, lost) releases the window; a refusal keeps it.
    let fromHost = false;
    const answer = await direct('team.chat.typing', value, (reply) => {
      fromHost = typeof reply?.error?.code === 'string' && reply.error.code.startsWith('CMP-HOST-');
      return fieldsAnswer(reply, []);
    });
    if (!answer.ok && !fromHost) typingGate.forget(value.channel_id, rootId);
    return answer;
  }

  // Offline the state is held (the reconnect sends it) and nothing is sent.
  async function presenceSet({ state }) {
    activate();
    const isOnline = online();
    const due = presence.want(state, isOnline);
    if (!isOnline) return notConnected();
    if (!due) return { ok: true };
    const answer = await direct('team.presence.set', { state }, (reply) => fieldsAnswer(reply, []));
    if (!answer.ok) presence.failed(state);
    return answer;
  }

  async function setNotify(value) {
    const answer = await direct('team.chat.set_notify', value, (reply) => fieldsAnswer(reply, ['level']));
    if (answer.ok) { cache.setNotify(value.channel_id, answer.level); pushTouched(new Set([value.channel_id])); }
    return answer;
  }

  return {
    methods: {
      chatHistory: (value) => history(value),
      chatSetNotify: (value) => setNotify(value),
      chatSearch: (value) => search(value),
      chatTyping: (value) => typing(value),
      presenceSet: (value) => presenceSet(value),
    },
  };
}

module.exports = { createChatDirectOps };
