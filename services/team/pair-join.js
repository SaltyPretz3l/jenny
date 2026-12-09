'use strict';

// The joiner's side of a pairing code (row 218, the team pairing spec "Joiner side"). `preview` reads a
// typed code and says which network it is for and the pattern both screens show; no packet leaves this PC.
// `fetchInvite` makes exactly one dial, to the one candidate address on the pairing port, over a member bridge that
// lives only for this call: key = the joiner seed, host key = the host-side public key, the pairing ALPN, no relay.
// Once online it writes the member preamble and `pair 1`, reads one bounded line and stops the bridge. The host's
// answer is untrusted: a bounded read, exactly `{ v: 1, invite }`, a version 1 invite with private hints only.
// No retry: a failed pairing is typed again. The code is a password for ten minutes: seeds, the launch secret and
// the preamble copy are zeroed on every path, and a log line holds an event name and a reason, never the code, a
// key, an address or the invite.

const crypto = require('node:crypto');
const net = require('node:net');

const { decodeBase64url } = require('../../server/team/ids');
const { addressClass, parseInvite } = require('../../server/team/invites');
const { PAIR_ALPN, PAIR_PORT, deriveKeys, parseCode, patternOf } = require('../../server/team/pairing/pair-code');
const { joinerCandidate, localNetworks } = require('../../server/team/pairing/pair-network');
const { safeLogger } = require('../../server/team/safe-logger');
const { encodeMemberPreamble } = require('../../server/team/transport/preamble');
const { teamFailure } = require('./team-errors');
const { createMemberBridge } = require('./transport/member-bridge');

const ONLINE_MS = 10_000;
const READ_MS = 5000;
// How long a link that gave no line is given to hear the host's refusal (the admit comes just after the handshake).
const REFUSAL_MS = 2000;
// The request line is `pair 1` and a newline; the answer is at most this many bytes including its newline.
const MAX_LINE_BYTES = 1024;
const REQUEST = Buffer.from('pair 1\n', 'latin1');
const SECRET_BYTES = 32;

function wipe(...buffers) {
  for (const buffer of buffers) if (buffer instanceof Uint8Array) buffer.fill(0);
}

/** The line's invite when the host answered exactly `{ v: 1, invite }` with a version 1, private-hint invite, else null. */
function inviteOfLine(line) {
  let body;
  try { body = JSON.parse(line.toString('utf8')); } catch { return null; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const names = Object.keys(body);
  if (names.length !== 2 || !names.includes('v') || !names.includes('invite') || body.v !== 1 || typeof body.invite !== 'string') return null;
  let parsed;
  try { parsed = parseInvite(body.invite); } catch { return null; }
  if (!parsed || parsed.ok !== true || parsed.version !== 1) return null;
  // At least one hint: an invite with nowhere to dial is no invite.
  return parsed.hints.length > 0 && parsed.hints.every((hint) => addressClass(hint) === 'private4') ? body.invite : null;
}

function createPairJoin({
  networks = localNetworks, derive = deriveKeys, createBridge = createMemberBridge,
  connect = (port) => net.connect({ host: '127.0.0.1', port }), spawnChild, randomBytes = crypto.randomBytes,
  timers = { setTimeout, clearTimeout }, log,
} = {}) {
  const say = safeLogger(log);
  // The fetches in flight; `abort()` marks each and stops its bridge.
  const flights = new Set();

  function refused(event, reason) {
    say('INFO', `team.pair_join.${event}`, { reason });
    return teamFailure(reason === 'team_pair_code_invalid' ? 'INVITE_MALFORMED' : 'CONNECTION_FAILED', reason);
  }

  // The code's payload and the one address it dials, or `{ reason }`.
  async function target(codeText) {
    const parsed = parseCode(codeText);
    if (!parsed.ok) return { reason: parsed.reason };
    let rows;
    try { rows = await networks(); } catch { rows = []; }
    const candidate = Array.isArray(rows) ? joinerCandidate(rows, parsed.place) : null;
    return candidate ? { payload: parsed.payload, address: candidate.address } : { reason: 'team_pair_no_network' };
  }

  // Resolves with `promise`'s value, or null after `ms`; the promise must not reject.
  function within(promise, ms) {
    return new Promise((resolve) => {
      const timer = timers.setTimeout(() => resolve(null), ms);
      promise.then((value) => { timers.clearTimeout(timer); resolve(value); });
    });
  }

  // True when the bridge is, or within REFUSAL_MS goes, offline with `host_refused`: the host answered and said no.
  function refusedSoon(bridge) {
    const refusal = (now) => now.state === 'offline' && now.reason === 'host_refused';
    const now = bridge.state();
    if (refusal(now) || now.state === 'offline' || typeof bridge.onState !== 'function') return Promise.resolve(refusal(now));
    return new Promise((resolve) => {
      let unsubscribe = () => {};
      const timer = timers.setTimeout(() => { unsubscribe(); resolve(false); }, REFUSAL_MS);
      unsubscribe = bridge.onState((next) => {
        if (next.state !== 'offline') return;
        timers.clearTimeout(timer);
        unsubscribe();
        resolve(refusal(next));
      });
    });
  }

  // The answer's one line (without its newline) from the bridge's loopback port, or null: no answer in time, a line
  // past the bound, a stream that ended or failed without one.
  function requestLine(port, launchSecret) {
    return new Promise((resolve) => {
      const preamble = encodeMemberPreamble(launchSecret);
      const chunks = [];
      let size = 0;
      let socket = null;
      let done = false;
      const timer = timers.setTimeout(() => finish(null), READ_MS);
      function finish(value) {
        if (done) return;
        done = true;
        timers.clearTimeout(timer);
        try { socket?.destroy(); } catch { /* already closed */ }
        wipe(preamble);
        resolve(value);
      }
      try { socket = connect(port); } catch { finish(null); return; }
      socket.on('error', () => finish(null));
      socket.on('end', () => finish(null));
      socket.on('close', () => finish(null));
      socket.on('data', (chunk) => {
        chunks.push(Buffer.from(chunk));
        size += chunk.length;
        const all = Buffer.concat(chunks);
        const newline = all.indexOf(0x0a);
        if (newline < 0) { if (size >= MAX_LINE_BYTES) finish(null); return; }
        finish(newline < MAX_LINE_BYTES ? all.subarray(0, newline) : null);
      });
      try {
        socket.write(preamble);
        socket.write(REQUEST);
      } catch { finish(null); }
    });
  }

  // One dial: the invite text or `{ reason }`. Everything it made is wiped or stopped on the way out.
  async function dial({ payload, address }, flight) {
    let keys = null;
    let launchSecret = null;
    let bridge = null;
    try {
      keys = await derive(payload, address);
      wipe(keys.hostSeed);
      if (flight.aborted) return { reason: 'team_pair_failed' };
      const hostKey = decodeBase64url(keys.hostPublicKey, 32);
      if (!hostKey) return { reason: 'team_pair_failed' };
      launchSecret = randomBytes(SECRET_BYTES);
      bridge = createBridge({ secretKey: keys.joinerSeed, hostPublicKey: hostKey, addresses: [`${address}:${PAIR_PORT}`],
        alpn: PAIR_ALPN, launchSecret, spawnChild });
      flight.bridge = bridge;
      const started = await within(bridge.start().catch(() => ({ state: 'offline', reason: 'host_unreachable' })), ONLINE_MS);
      if (!started || started.state !== 'online') {
        return { reason: started?.reason === 'host_refused' ? 'team_pair_used' : 'team_pair_not_found' };
      }
      // A late joiner's handshake succeeds first; the host's admit then refuses the key and the bridge goes offline,
      // so its port may be gone, the connect refused, or the stream closed with no line. Whenever no line arrived,
      // the bridge's own word decides: refused is a used code, anything else is a link that gave no data.
      const port = bridge.port();
      const line = port ? await requestLine(port, launchSecret) : null;
      if (!line) return { reason: (await refusedSoon(bridge)) ? 'team_pair_used' : 'team_pair_failed' };
      const invite = inviteOfLine(line);
      return invite ? { invite } : { reason: 'team_pair_failed' };
    } catch {
      return { reason: 'team_pair_failed' };
    } finally {
      if (bridge) await bridge.stop().catch(() => {});
      wipe(keys?.hostSeed, keys?.joinerSeed, launchSecret);
    }
  }

  let previewing = null; // { key, answer }: the preview whose scrypt is running
  let queued = null; // { resolve }: the one preview waiting its turn; a newer one replaces it

  async function previewOf(found) {
    let keys = null;
    try {
      keys = await derive(found.payload, found.address);
      return { ok: true, pattern: patternOf(keys.hostPublicKey), network: found.address };
    } catch {
      return refused('preview_failed', 'team_pair_failed');
    } finally {
      wipe(keys?.hostSeed, keys?.joinerSeed);
    }
  }

  return {
    /** `{ ok: true, pattern, network }` for a typed code, or a failure; sends nothing. */
    async preview(codeText) {
      const found = await target(codeText);
      if (found.reason) return refused('preview_failed', found.reason);
      // One 256 MiB scrypt at a time: the same code shares the running answer, another waits its turn, and a
      // waiting one that a newer code replaces answers busy (the page shows only the code in its box).
      const key = `${found.payload}|${found.address}`;
      if (previewing?.key === key) return previewing.answer;
      if (previewing) {
        queued?.resolve(false);
        const turn = await new Promise((resolve) => { queued = { resolve }; });
        if (!turn) return refused('preview_failed', 'team_pair_busy');
      }
      const answer = previewOf(found);
      previewing = { key, answer };
      try { return await answer; } finally {
        if (previewing?.answer === answer) previewing = null;
        const next = queued;
        queued = null;
        next?.resolve(true);
      }
    },

    /** `{ ok: true, invite }` fetched from the host the code is for, or a failure; never throws. */
    async fetchInvite(codeText) {
      const flight = { aborted: false, bridge: null };
      flights.add(flight);
      try {
        const found = await target(codeText);
        if (found.reason) return refused('failed', found.reason);
        const answer = await dial(found, flight);
        // An abort wins over whatever the dial reached, an invite included.
        if (!answer.invite || flight.aborted) return refused('failed', flight.aborted ? 'team_pair_failed' : answer.reason);
        say('INFO', 'team.pair_join.fetched', {});
        return { ok: true, invite: answer.invite };
      } finally {
        flights.delete(flight);
      }
    },

    /** Ends every fetch in flight: its bridge is stopped and it answers team_pair_failed. */
    abort() {
      for (const flight of flights) {
        flight.aborted = true;
        flight.bridge?.stop().catch(() => {});
      }
    },
  };
}

module.exports = { MAX_LINE_BYTES, ONLINE_MS, READ_MS, createPairJoin, inviteOfLine };
