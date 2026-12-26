'use strict';

/**
 * The host side of a pairing code (row 218, the team pairing spec "Host side").
 *
 * While the owner has a code open, a second host bridge listens on UDP 41701, bound to the one local
 * address the code names. It admits only the joiner-side key made from the code and hands that key one
 * version 1 invite for the local network, once. Holding the code is the authority for that hand-over;
 * it is audited. The code lives in memory only: never logged, stored, audited or sent anywhere but to
 * the host's own desktop over the parent channel (`reveal`).
 *
 * One pairing at a time. It ends on the first of: the invite redeemed, cancel, the window (nine and a
 * half minutes), the host stopping, a new open. Refused keys are counted and reported; they never end it.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { addressClass, MAX_HINTS } = require('../invites');
const { decodeBase64url } = require('../ids');
const { safeLogger } = require('../safe-logger');
const { createHostBridge } = require('../transport/host-bridge');
const { createPreambleListener } = require('../preamble-listener');
const { PAIR_ALPN, PAIR_PORT, deriveKeys, makeCode, patternOf } = require('./pair-code');
const { localNetworks } = require('./pair-network');

const WINDOW_MS = 9.5 * 60 * 1000;
const INVITE_TTL_MS = 12 * 60 * 1000;
const REDEEM_GRACE_MS = 2 * 60 * 1000;
const WATCH_MS = 2000;
// Refusals reach the owner's page at most once a second (the first at once, the rest as one trailing count).
const REFUSED_POST_MS = 1000;
const REQUEST_MAX_BYTES = 16;
const REQUEST_TIMEOUT_MS = 5000;
const MARKER_FILE = 'team-pairing-invite.json';
// All of these reach the bridge child: createBridge (host-bridge.js) sends maxHandshakesPerSource and
// refusedCooldownMs on its start line as max_handshakes_per_source and refused_cooldown_ms, which the
// bridge child's admission table enforces per source.
const PAIR_LIMITS = Object.freeze({
  maxHandshakesPerSource: 2, refusedCooldownMs: 60_000,
  maxConnections: 2, maxStreamsPerConnection: 1, maxStreamsTotal: 2, maxHandshakes: 4, maxWaiting: 4,
});
const ROLES = Object.freeze(['member', 'read_only']);

function refusal(reason) {
  return { ok: false, reason };
}

/** A file in the host's profile that names a pairing invite still owed a revoke after a crash. */
function markerStore(dir) {
  const file = path.join(dir, MARKER_FILE);
  return {
    read() {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        return typeof parsed?.invite_id === 'string' ? parsed.invite_id : null;
      } catch { return null; }
    },
    write(inviteId) { fs.writeFileSync(file, JSON.stringify({ invite_id: inviteId }), { mode: 0o600 }); },
    clear() { try { fs.rmSync(file, { force: true }); } catch { /* best effort */ } },
  };
}

/** Appends a pairing audit entry the way the chat audit does: against the store's current revision. */
function pairAudit(memberStore) {
  return ({ kind, actorMemberId, detail }) => {
    try {
      const rev = memberStore.rev();
      const highest = memberStore.audit.highestStoreRev();
      if (!Number.isSafeInteger(rev) || !Number.isSafeInteger(highest) || highest > rev) return false;
      return memberStore.audit.append([{ kind, actor_member_id: actorMemberId, detail, store_rev: rev }]).ok === true;
    } catch { return false; }
  };
}

/** The invite's address hints: private IPv4 addresses of the main bridge, the code's address first. */
function pairHints(addresses, hostIp) {
  const own = (Array.isArray(addresses) ? addresses : []).filter((hint) => addressClass(hint) === 'private4');
  own.sort((a, b) => Number(b.startsWith(`${hostIp}:`)) - Number(a.startsWith(`${hostIp}:`)));
  return own.slice(0, MAX_HINTS);
}

function createPairHost({
  enabled, invites, ownerMemberId, mainAddresses, isInviteLive, inviteUsed = () => true, audit, send, markerDir,
  networks = localNetworks, derive = deriveKeys, createBridge = createHostBridge, createListener = createPreambleListener,
  spawnChild, randomBytes = crypto.randomBytes, randomInt = crypto.randomInt, clock = Date.now,
  timers = { setTimeout, clearTimeout, setInterval, clearInterval }, logger = null,
}) {
  const say = safeLogger(logger);
  const marker = markerStore(markerDir);
  let generation = 0;
  let current = null;
  let disposed = false;
  let closing = Promise.resolve(); // the last pairing's teardown, which the next open waits for

  function post(message) {
    try { send(message); } catch { say('WARN', 'team.pair.send_failed'); }
  }

  function stateMessage(pairing, state, reason = null) {
    return {
      type: 'pair_state', pair_id: pairing ? pairing.pairId : null, state,
      expires_at: pairing && (state === 'open' || state === 'handed_over') ? pairing.expiresAt : null,
      refused: pairing ? pairing.refused : 0, network: pairing ? pairing.hostIp : null, reason,
    };
  }

  async function revoke(inviteId) {
    const owner = ownerMemberId();
    if (!owner || !inviteId) return false;
    try {
      const revoked = await invites.revoke({ actorMemberId: owner, inviteId });
      return revoked.ok === true || !isInviteLive(inviteId);
    } catch { return false; }
  }

  /** Ends the current pairing. `state` is the event the owner's page hears, or null for none (stopping). */
  async function end(pairing, state, { used = false } = {}) {
    if (!pairing) return;
    // Ended while open() was still building it: what open() made since is stopped here.
    if (pairing.ended) { await teardown(pairing); return; }
    pairing.ended = true;
    if (current === pairing) current = null;
    timers.clearTimeout(pairing.windowTimer);
    timers.clearTimeout(pairing.graceTimer);
    timers.clearInterval(pairing.watchTimer);
    timers.clearTimeout(pairing.refusedTimer);
    pairing.code = null;
    pairing.pattern = null;
    const owner = ownerMemberId();
    if (used) {
      audit({ kind: 'pair_used', actorMemberId: owner, detail: `pair_id=${pairing.pairId},invite_id=${pairing.inviteId}` });
    } else if (pairing.inviteId && isInviteLive(pairing.inviteId)) {
      await revoke(pairing.inviteId);
    }
    if (pairing.refused > 0) {
      audit({ kind: 'pair_refused', actorMemberId: owner, detail: `pair_id=${pairing.pairId},count=${pairing.refused}` });
    }
    if (!pairing.inviteId || !isInviteLive(pairing.inviteId) || used) marker.clear();
    say('INFO', 'team.pair.ended', { state: state || 'stopped', refused: pairing.refused });
    if (state) post(stateMessage(pairing, state)); // before the teardown: a socket a stuck peer holds cannot delay it
    await teardown(pairing);
  }

  // Stops the pairing's bridge and listener, once each; the next open waits for it, so port 41701 is free again.
  function teardown(pairing) {
    const { bridge, listener } = pairing;
    pairing.bridge = null;
    pairing.listener = null;
    const done = (async () => {
      try { await bridge?.stop(); } catch { say('WARN', 'team.pair.bridge_stop_failed'); }
      try { await listener?.close(); } catch { say('WARN', 'team.pair.listener_close_failed'); }
    })();
    closing = Promise.all([closing, done]).then(() => {});
    return done;
  }

  function admitFor(pairing) {
    const joinerKey = decodeBase64url(pairing.joinerPublicKey, 32);
    return (keyBytes) => {
      const bytes = Buffer.from(keyBytes);
      const same = bytes.length === joinerKey.length && crypto.timingSafeEqual(bytes, joinerKey);
      // The joiner's key is admitted until the hand-over, even with the claim held: the stream claim
      // (onSocketFor) refuses a second stream, and a null here would put the key in the bridge's 60 s
      // cooldown, so a redial after the claim is given back would fail for a minute (JB-256).
      if (same) return pairing.ended || pairing.handedOver ? null : 'device';
      pairing.refused += 1;
      if (!pairing.ended && !pairing.refusedTimer) postRefused(pairing);
      return null;
    };
  }

  function postRefused(pairing) {
    const told = pairing.refused;
    post(stateMessage(pairing, pairing.claimed ? 'handed_over' : 'open'));
    pairing.refusedTimer = timers.setTimeout(() => {
      pairing.refusedTimer = null;
      if (!pairing.ended && pairing.refused !== told) postRefused(pairing);
    }, REFUSED_POST_MS);
    pairing.refusedTimer?.unref?.();
  }

  function watchRedeem(pairing) {
    // From the hand-over the two-minute grace governs, not the window: a hand-over at 9:29 still fits the
    // invite's twelve minutes.
    timers.clearTimeout(pairing.windowTimer);
    pairing.watchTimer = timers.setInterval(() => {
      if (pairing.ended) return;
      if (isInviteLive(pairing.inviteId)) return;
      // Not live is used, revoked, expired or unreadable: only a redeem is "used"; unknown waits for the next look.
      const used = inviteUsed(pairing.inviteId);
      if (used !== null) end(pairing, used ? 'used' : 'cancelled', { used }).catch(() => {});
    }, WATCH_MS);
    pairing.watchTimer?.unref?.();
    // Nobody redeemed in time: the invite is revoked (a redeem already in flight has had two minutes).
    pairing.graceTimer = timers.setTimeout(() => { end(pairing, 'expired').catch(() => {}); }, REDEEM_GRACE_MS);
    pairing.graceTimer?.unref?.();
  }

  // The joiner's stream: the bridge has checked the key; the listener has checked the preamble.
  function onSocketFor(pairing) {
    return (socket) => {
      if (pairing.ended || pairing.claimed || socket.teamKey !== pairing.joinerPublicKey) { socket.destroy(); return; }
      pairing.claimed = true; // before anything asynchronous: a second stream gets nothing
      let handed = false;
      // A stream that closes before its request (a stall, a drop) gives the claim back: the code still works.
      socket.once('close', () => { if (!handed && !pairing.ended) pairing.claimed = false; });
      let seen = 0;
      const timer = timers.setTimeout(() => socket.destroy(), REQUEST_TIMEOUT_MS);
      timer?.unref?.();
      const onData = (chunk) => {
        seen += chunk.length;
        const newline = chunk.indexOf(0x0a) >= 0;
        if (!newline && seen < REQUEST_MAX_BYTES) return;
        socket.off('data', onData);
        timers.clearTimeout(timer);
        if (!newline || seen > REQUEST_MAX_BYTES) { socket.destroy(); return; }
        handed = true;
        pairing.handedOver = true;
        const revealed = invites.reveal(pairing.inviteId);
        const recorded = revealed.ok && audit({ kind: 'pair_handed_over', actorMemberId: ownerMemberId(),
          detail: `pair_id=${pairing.pairId},invite_id=${pairing.inviteId}` });
        if (recorded !== true) { socket.destroy(); end(pairing, 'cancelled').catch(() => {}); return; }
        socket.end(`${JSON.stringify({ v: 1, invite: revealed.invite })}\n`);
        say('INFO', 'team.pair.handed_over', {});
        post(stateMessage(pairing, 'handed_over'));
        watchRedeem(pairing);
      };
      socket.on('data', onData);
      socket.on('error', () => {});
    };
  }

  async function open({ role } = {}) {
    if (disposed) return refusal('team_pair_unavailable');
    if (!enabled) return refusal('team_pair_unavailable');
    if (!ROLES.includes(role)) return refusal('team_role_invalid');
    const owner = ownerMemberId();
    if (!owner) return refusal('team_pair_unavailable');
    // The generation first: an open still being built when another arrives goes stale at its next look.
    const mine = ++generation;
    const stale = () => disposed || mine !== generation;
    if (current) await end(current, 'cancelled');
    await closing;

    const rows = await networks();
    if (stale()) return refusal('team_pair_cancelled');
    if (!rows.length) return refusal('team_pair_no_network');
    const hostIp = rows[0].address;
    const code = makeCode(hostIp, { randomInt });
    const keys = await derive(code.slice(0, 14), hostIp);
    const bootSecret = randomBytes(32);
    const pairing = {
      pairId: `pair_${randomBytes(8).toString('hex')}`, hostIp, code, pattern: patternOf(keys.hostPublicKey),
      joinerPublicKey: keys.joinerPublicKey, inviteId: null, refused: 0, claimed: false, handedOver: false, ended: false,
      expiresAt: clock() + WINDOW_MS, bridge: null, listener: null, windowTimer: null, graceTimer: null, watchTimer: null,
    };
    const wipe = () => { keys.hostSeed.fill(0); keys.joinerSeed.fill(0); bootSecret.fill(0); };
    try {
      if (stale()) { wipe(); return refusal('team_pair_cancelled'); }
      // An invite with no private address to dial would burn the code for nothing.
      const hints = pairHints(mainAddresses(), hostIp);
      if (!hints.length) { wipe(); return refusal('team_pair_no_network'); }
      // The invite first, so the eight-invite limit answers at open.
      const created = await invites.create({ kind: 'new_member', actorMemberId: owner, role, ttlMs: INVITE_TTL_MS, hints, internet: null });
      if (!created.ok) { wipe(); return refusal(created.error?.reason || created.reason || 'team_pair_failed'); }
      pairing.inviteId = created.invite_id;
      if (stale()) { wipe(); await revoke(pairing.inviteId); return refusal('team_pair_cancelled'); }
      try { marker.write(pairing.inviteId); } catch { say('WARN', 'team.pair.marker_write_failed'); }
      current = pairing;
      pairing.listener = await createListener({ port: 0, bootSecret, onSocket: onSocketFor(pairing), logger });
      pairing.bridge = createBridge({
        spawnChild, secretKey: keys.hostSeed, alpn: PAIR_ALPN, directPort: PAIR_PORT, bindIp: hostIp,
        loopbackPort: pairing.listener.port, bootSecret, admit: admitFor(pairing), limits: PAIR_LIMITS,
        internet: null, relay: null, log: (event, fields) => say('INFO', event, fields),
        onDown: () => { if (!pairing.ended) end(pairing, 'cancelled').catch(() => {}); },
      });
      wipe();
      await pairing.bridge.start();
    } catch (error) {
      wipe();
      const reason = error?.code === 'transport_unavailable' ? 'team_transport_missing' : 'team_pair_port_busy';
      await end(pairing, null);
      return refusal(reason);
    }
    if (stale() || pairing.ended) { await end(pairing, null); return refusal('team_pair_cancelled'); }
    pairing.expiresAt = clock() + WINDOW_MS; // from the moment the bridge listens, so the page shows the real window
    pairing.windowTimer = timers.setTimeout(() => { end(pairing, 'expired').catch(() => {}); }, WINDOW_MS);
    pairing.windowTimer?.unref?.();
    audit({ kind: 'pair_opened', actorMemberId: owner, detail: `pair_id=${pairing.pairId}` });
    say('INFO', 'team.pair.opened', { networks: rows.length });
    post(stateMessage(pairing, 'open'));
    return { ok: true, pair_id: pairing.pairId, expires_at: pairing.expiresAt };
  }

  function reveal({ pair_id: pairId } = {}) {
    const live = current && !current.ended && current.pairId === pairId && current.code;
    if (!live) return refusal('invite_not_valid');
    return { ok: true, code: current.code, pattern: [...current.pattern] };
  }

  async function cancel({ pair_id: pairId } = {}) {
    if (!current || current.pairId !== pairId) return refusal('invite_not_valid');
    await end(current, 'cancelled');
    return { ok: true };
  }

  /** At host start: a pairing invite a crash left live is revoked. */
  async function startup() {
    const left = marker.read();
    if (!left) return;
    if (!isInviteLive(left) || await revoke(left)) marker.clear();
  }

  async function dispose() {
    disposed = true;
    generation += 1;
    if (current) await end(current, null);
  }

  return { open, reveal, cancel, startup, dispose, state: () => (current ? { pair_id: current.pairId, claimed: current.claimed } : null) };
}

module.exports = { INVITE_TTL_MS, PAIR_LIMITS, REDEEM_GRACE_MS, WINDOW_MS, createPairHost, markerStore, pairAudit, pairHints };
