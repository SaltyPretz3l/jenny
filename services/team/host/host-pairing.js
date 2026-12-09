'use strict';

// The desktop side of a pairing code (row 218, the team pairing spec "Host side"), for the host this Jenny runs:
// `hostPairOpen`, `hostPairReveal` and `hostPairCancel` from the owner's Team page become `pair_open`, `pair_reveal` and
// `pair_cancel` on the parent channel, and the host child's `pair_state` / `pair_code` come back here. Main process only.
//
// - `open(role)` waits for the child's next `pair_state` that is 'open' or 'failed' (20 s), asks for the code on 'open' and
//   waits for the matching `pair_code` (5 s). One open at a time (`team_pair_busy`).
// - `view()` is the pairing the pushed host state shows: `{ pair_id, state, expires_at, refused, network }`, never the code.
// - The code is a ten-minute password. It lives only in the answers of `open` and `reveal`: it is never kept here, logged
//   or pushed. Log lines carry event names, `{ state, refused }` or `{ ok, reason }` only: no code, pattern or pair id.

const { teamFailure } = require('../team-errors');

const OPEN_WAIT_MS = 20_000;
const CODE_WAIT_MS = 5_000;
const failure = (reason) => teamFailure('HOST_UNAVAILABLE', reason);
const LIVE = new Set(['open', 'handed_over']);

/**
 * deps: `send(message)` (to the host child; false when it could not be sent), `timers` ({ setTimeout, clearTimeout }),
 * `say(level, event, fields)`. The host owns every expiry and says so in a `pair_state`.
 */
function createHostPairing({ send, timers = globalThis, say = () => {} }) {
  let current = null; // the pairing the pushed state shows
  let opening = false; // an open is in flight
  const waiters = new Set(); // each { pairId, kind, done(value) }: the answers still owed

  // Waits for the `pair_state` of an open (pairId null) or the `pair_code` of one pairing, up to `ms`; resolves `{ timeout }` when it ran out.
  function wait(kind, pairId, ms, skip = null) {
    return new Promise((resolve) => {
      const waiter = { kind, pairId, skip, done: null };
      const timer = timers.setTimeout(() => { waiters.delete(waiter); resolve({ timeout: true }); }, ms);
      timer.unref?.();
      waiter.done = (value) => { timers.clearTimeout(timer); waiters.delete(waiter); resolve(value); };
      waiters.add(waiter);
    });
  }

  // `skipId`: the pairing a message is about; an open's waiter ignores the pairing that was live when it began (its
  // refused-count updates still come while the host replaces it).
  function settle(kind, pairId, value, skipId = null) {
    for (const waiter of [...waiters]) {
      if (waiter.kind === kind && waiter.pairId === pairId && (skipId === null || waiter.skip !== skipId)) waiter.done(value);
    }
  }

  function onMessage(message) {
    if (!message) return;
    if (message.type === 'pair_state') {
      // A refused open that never started (no id) does not replace a pairing that is still live.
      if (!(message.pair_id === null && current && LIVE.has(current.state))) {
        current = { pair_id: message.pair_id, state: message.state, expires_at: message.expires_at, refused: message.refused,
          network: message.network };
      }
      say('INFO', 'team.host.pair_state', { state: message.state, refused: message.refused });
      if (message.state === 'open' || message.state === 'failed') settle('state', null, { state: message }, message.pair_id);
    } else if (message.type === 'pair_code') {
      settle('code', message.pair_id, { code: message.code, pattern: message.pattern });
    }
  }

  function asked(message) {
    return send(message) === true;
  }

  function revealed(pairId) {
    const answer = wait('code', pairId, CODE_WAIT_MS);
    if (!asked({ type: 'pair_reveal', pair_id: pairId })) settle('code', pairId, { notRunning: true });
    return answer;
  }

  async function open(role) {
    if (opening) return failure('team_pair_busy');
    opening = true;
    try {
      const stateAnswer = wait('state', null, OPEN_WAIT_MS, current?.pair_id ?? null);
      if (!asked({ type: 'pair_open', role })) settle('state', null, { notRunning: true });
      const got = await stateAnswer;
      if (got.notRunning) return failure('team_host_not_running');
      if (got.timeout) {
        say('WARN', 'team.host.pair_open_failed', { reason: 'team_pair_failed' });
        return failure('team_pair_failed');
      }
      const state = got.state;
      if (state.state === 'failed') {
        const reason = state.reason || 'team_pair_failed';
        say('WARN', 'team.host.pair_open_failed', { reason });
        return failure(reason);
      }
      const code = await revealed(state.pair_id);
      if (code.notRunning) return failure('team_host_not_running');
      if (code.timeout || code.code === null) return failure('team_pair_failed');
      say('INFO', 'team.host.pair_opened', { ok: true });
      return { ok: true, pairing: { pair_id: state.pair_id, state: 'open', expires_at: state.expires_at, refused: state.refused,
        network: state.network, code: code.code, pattern: code.pattern } };
    } finally {
      opening = false;
    }
  }

  async function reveal(pairId) {
    const got = await revealed(pairId);
    if (got.notRunning) return failure('team_host_not_running');
    if (got.timeout || got.code === null) return failure('invite_not_valid');
    return { ok: true, code: got.code, pattern: got.pattern };
  }

  function cancel(pairId) {
    send({ type: 'pair_cancel', pair_id: pairId });
    return { ok: true };
  }

  // The host stopped or exited: no pairing is shown, and every answer still owed says the host is not running.
  function reset() {
    current = null;
    for (const waiter of [...waiters]) waiter.done({ notRunning: true });
  }

  return Object.freeze({ open, reveal, cancel, onMessage, reset, view: () => (current ? { ...current } : null) });
}

module.exports = { createHostPairing };
