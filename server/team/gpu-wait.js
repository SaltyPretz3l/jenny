'use strict';

// Row 223 Phase 1 (plan C16, "Queued #2 on Dot's PC"): where a project conversation's turn waits for a shared GPU.
// The scheduler queues leases pool-wide; a conversation's turn lease carries the key `conv:<project or ->:<session>`
// (pool-composition.js). A wait is { position, member_id }: the lease's 1-based place in the pool's queue, and the
// member whose PC serves the queue when exactly one PC is registered (the queue then follows that PC), else null.
//
// `createGpuWaitFeed` tells a conversation's audience as its wait moves: `team_conv_gpu_wait` { session_id,
// position, member_id }, live only, with position and member null once the turn no longer waits. Ids and numbers
// only. The snapshot reads the same map (`gpu_wait`), so a client that opens mid-wait sees it at once, through
// `createGpuWaitView`: the map is worked out once and kept until the scheduler says its queue or leases changed.

const { SESSION_BUCKET } = require('./event-scope');

const EVENT = 'team_conv_gpu_wait';
const MAX_TRACKED = 512;
// A kept map is worked out again after this long even without a change signal: the one PC named in a wait can change
// with no change of the queue or of the node count.
const VIEW_MAX_AGE_MS = 500;

function sessionOfKey(key) {
  if (typeof key !== 'string' || !key.startsWith('conv:')) return null;
  const sessionId = key.slice(key.lastIndexOf(':') + 1);
  return sessionId ? sessionId : null;
}

/** sessionId -> { position, member_id } for every conversation whose turn waits now. A scheduler that throws: empty. */
function gpuWaits(scheduler) {
  const waits = new Map();
  try {
    const nodes = scheduler.listNodes();
    const memberId = Array.isArray(nodes) && nodes.length === 1 && typeof nodes[0]?.member_id === 'string' ? nodes[0].member_id : null;
    for (const lease of scheduler.listLeases()) {
      if (lease?.state !== 'queued' || !Number.isSafeInteger(lease.position)) continue;
      const sessionId = sessionOfKey(lease.conversation_key);
      const held = sessionId ? waits.get(sessionId) : null;
      if (sessionId && (!held || lease.position < held.position)) waits.set(sessionId, { position: lease.position, member_id: memberId });
    }
  } catch {
    return new Map();
  }
  return waits;
}

/**
 * The same map as `gpuWaits`, kept between reads. The scheduler's change signal drops it, and so does its age
 * (`maxAgeMs`). It listens on first use; with no signal to listen to (the scheduler refuses one more listener) nothing
 * is kept. dispose() stops listening and later reads work the map out each time.
 */
function createGpuWaitView(scheduler, { now = Date.now, maxAgeMs = VIEW_MAX_AGE_MS } = {}) {
  let kept = null;
  let keptAt = 0;
  let unwatch = null;
  let disposed = false;
  function waits() {
    if (disposed) return gpuWaits(scheduler);
    const time = now();
    if (kept && time >= keptAt && time - keptAt < maxAgeMs) return kept;
    if (!unwatch) {
      try { unwatch = scheduler.onChange(() => { kept = null; }); } catch { unwatch = null; }
    }
    const fresh = gpuWaits(scheduler);
    for (const wait of fresh.values()) Object.freeze(wait);
    kept = unwatch ? fresh : null;
    keptAt = time;
    return fresh;
  }
  function dispose() {
    disposed = true;
    kept = null;
    try { unwatch?.(); } catch { /* the scheduler is gone */ }
    unwatch = null;
  }
  return Object.freeze({ waits, waitOf: (sessionId) => waits().get(sessionId) ?? null, dispose });
}

/**
 * scheduler: the pool's (onChange, listLeases, listNodes). publish(type, payload, options): the host's events.
 * audienceOf(sessionId): the members who may read the conversation (a Set). Answers dispose().
 */
function createGpuWaitFeed({ scheduler, publish, audienceOf }) {
  const told = new Map(); // sessionId -> 'position:member'
  const tell = (sessionId, wait) => {
    const audience = audienceOf(sessionId);
    if (!(audience instanceof Set) || !audience.size) return;
    publish(EVENT, { session_id: sessionId, position: wait?.position ?? null, member_id: wait?.member_id ?? null },
      { audience, bucket: `${SESSION_BUCKET}${sessionId}`, ephemeral: true });
  };
  function announce() {
    const now = gpuWaits(scheduler);
    for (const sessionId of [...told.keys()]) {
      if (now.has(sessionId)) continue;
      told.delete(sessionId);
      try { tell(sessionId, null); } catch { /* best effort */ }
    }
    for (const [sessionId, wait] of now) {
      const mark = `${wait.position}:${wait.member_id ?? ''}`;
      if (told.get(sessionId) === mark || (!told.has(sessionId) && told.size >= MAX_TRACKED)) continue;
      told.set(sessionId, mark);
      try { tell(sessionId, wait); } catch { /* best effort */ }
    }
  }
  const unwatch = scheduler.onChange(() => announce());
  return function dispose() {
    try { unwatch?.(); } catch { /* the scheduler is gone */ }
    told.clear();
  };
}

module.exports = { GPU_WAIT_EVENT: EVENT, createGpuWaitFeed, createGpuWaitView, gpuWaits, sessionOfKey };
