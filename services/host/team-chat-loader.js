'use strict';

// The first load of a team chat channel without blocking the host (row 123
// slice 2a-3b). Composed collaborator taking TeamChatStore's narrow storeContext.
//
// Measured on main (50,000 messages, 100 segments): the synchronous first load
// held the event loop for about 880 ms. `ensureLoaded` reads and checks one
// segment at a time and yields (the injected `yieldTo`, setImmediate by
// default) between segments, so the host keeps answering other requests.
//
//   - Concurrent first accesses of one channel share one load.
//   - The loaded index is assigned in one synchronous step at the end, against
//     the channel document of that moment. A load whose document changed under
//     it in a way that touches segments, or that a synchronous load beat, is
//     dropped unassigned; the channel is then as the synchronous path left it.
//   - A post, edit, delete or follow of a channel being loaded waits for the
//     load before it joins the store's write chain, and a retention pass waits
//     for every load in flight, so each sees the same index as before.
//   - A failed segment read ends the load quietly. Its failure is kept for a
//     few seconds (LOAD_FAILURE_TTL_MS on the store's clock) so the request
//     that awaited the load answers it; a new load of the channel drops it,
//     and once it is older the next synchronous access loads again and
//     answers on its own.
// No persisted index and no segment cache: the measurement did not call for them.

const channels = require('./team-chat-channel');
const { logChannel } = require('./team-chat-files');

const LOAD_FAILURE_TTL_MS = 5_000;

// The one event-loop yield of team chat: the stepwise load and search use it.
const yieldToEventLoop = () => new Promise((resolve) => { setImmediate(resolve); });

function createTeamChatLoader(ctx) {
  // True while the load may still be assigned to this channel state.
  function loadCurrent(channelId, state, doc) {
    const now = ctx.channels.get(channelId);
    return now === state && !state.loaded && !state.broken && state.doc.segments === doc.segments
      && state.doc.next_seq === doc.next_seq && state.doc.floor_seq === doc.floor_seq;
  }

  async function loadStepwise(channelId, state) {
    const doc = state.doc;
    const load = channels.startLoad(doc);
    for (let i = 0; i < doc.segments.length; i += 1) {
      if (i > 0) await ctx.yieldTo();
      if (!loadCurrent(channelId, state, doc)) return;
      channels.loadStep(load, ctx.readSegment(channelId, doc.segments[i].n));
    }
    if (!loadCurrent(channelId, state, doc)) return;
    const outcome = channels.finishLoad(state, load, ctx.io);
    if (outcome.strays > 0 || outcome.rolledForward > 0) {
      ctx.log('WARN', 'team_chat.reconciled', { channel_id: logChannel(channelId), strays: outcome.strays,
        rolled_forward: outcome.rolledForward });
    }
  }

  function track(run) {
    ctx.waiting.add(run);
    const drop = () => { ctx.waiting.delete(run); };
    run.then(drop, drop);
    return run;
  }

  // Resolves once the channel is loaded, or once loading is not possible here
  // (unknown, broken or latched: the synchronous path answers why). Never
  // rejects: a failed load is kept and thrown by the next synchronous access
  // within LOAD_FAILURE_TTL_MS (`takeLoadFailure`), so it is answered once
  // through the store's rules.
  function ensureLoaded(channelId) {
    if (ctx.open().ok !== true) return Promise.resolve();
    const state = ctx.channels.get(channelId);
    if (!state || state.loaded || state.broken) return Promise.resolve();
    const pending = ctx.loads.get(channelId);
    if (pending) return pending;
    // A new load supersedes what the last one left behind.
    ctx.loadFailures.delete(channelId);
    const load = loadStepwise(channelId, state)
      .catch((error) => {
        // As the synchronous load does: corruption breaks this channel only.
        if (error?.brokenReason) error.channelId = channelId;
        if (ctx.channels.get(channelId) === state && !state.loaded) {
          ctx.loadFailures.set(channelId, { error, at: ctx.clock() });
        }
      })
      .finally(() => { if (ctx.loads.get(channelId) === load) ctx.loads.delete(channelId); });
    // A channel with no segment loads at once: nothing to wait for.
    if (state.loaded) return Promise.resolve();
    ctx.loads.set(channelId, load);
    return load;
  }

  return {
    ensureLoaded,

    // True while a stepwise load of this channel is in flight.
    isLoading(channelId) { return ctx.loads.has(channelId); },

    // The failure of the last stepwise load of this channel, once, while it is
    // fresh (bounded: one per channel); an older one is dropped unanswered.
    takeLoadFailure(channelId) {
      const kept = ctx.loadFailures.get(channelId);
      if (kept === undefined) return undefined;
      ctx.loadFailures.delete(channelId);
      return ctx.clock() - kept.at < LOAD_FAILURE_TTL_MS ? kept.error : undefined;
    },

    // Runs `start` (which joins the write chain) after the channel's load and
    // after the mutations of this channel that were already waiting, so their
    // order is the call order. With nothing to wait for it runs at once. The
    // returned promise is tracked so `settled()` waits for work not yet queued.
    // The tail resolves when `start()` is called, not when its mutation
    // finishes: `start()` joins the store's write chain synchronously, and from
    // then on the chain keeps the order. The next waiter only has to join the
    // chain after it; holding it until the write lands would serialize every
    // mutation of the channel behind disk I/O a second time.
    afterLoad(channelId, start) {
      const loading = ensureLoaded(channelId);
      const before = ctx.tails.get(channelId);
      if (!before && !ctx.loads.has(channelId)) return start();
      let markQueued;
      const queued = new Promise((resolve) => { markQueued = resolve; });
      ctx.tails.set(channelId, queued);
      queued.then(() => { if (ctx.tails.get(channelId) === queued) ctx.tails.delete(channelId); });
      const run = (before || Promise.resolve()).then(() => loading).then(() => {
        try { return start(); } finally { markQueued(); }
      });
      return track(run);
    },

    // Runs `start` once every load in flight is done (a retention pass).
    afterLoads(start) {
      if (ctx.loads.size === 0) return start();
      return track(Promise.all([...ctx.loads.values()]).then(start));
    },

    // Resolves once every load in flight, every mutation waiting for one and
    // every mutation already queued has settled.
    async settled() {
      while (ctx.loads.size > 0 || ctx.waiting.size > 0) {
        await Promise.allSettled([...ctx.loads.values(), ...ctx.waiting]);
      }
      await ctx.chain;
    },
  };
}

module.exports = { createTeamChatLoader, yieldToEventLoop };
