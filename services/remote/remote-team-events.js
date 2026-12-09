'use strict';

// Desktop's team pushes, forwarded to paired phones (row 229 R4.1). The team
// registration hands every `team.onChat` / `team.onProject` / `team.onState`
// push to a listener; this module keeps only what a phone may see:
//
// - the team must be one Desktop joined, and a channel one Desktop can read;
// - each push becomes a small projected event built field by field, never the
//   raw payload; a notice's title and note, a rule, a setting, a brain note, a
//   change, a board, a member, presence and typing are all dropped;
// - a conversation hint (`team_conversation`) or its end goes only to a
//   conversation some phone has open;
// - Jenny's live frames ride the live-only lane (never replayed) and are
//   coalesced; a finished frame is sent at once.
// - A mention of this PC's owner (or @channel) and a direct message from
//   another member are told to `onMention` as a bare signal, read from the raw
//   record before it is projected; nothing of the message goes with it.
// The event bus refuses to publish while Force local holds or the runtime is
// not admitting; this module adds no second gate and holds nothing while stopped.
const { REMOTE_LIMITS } = require('./remote-limits');
const { ids, channelKind } = require('./remote-team-projection');

const QUEUE_MAX = 512;
const TEXT_MAX = 16000;
const LIVE_STATES = new Set(['waiting', 'reading', 'writing']);
const SETTLED_MAX = 16;
const SEEN_MAX = 256;

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

function createRemoteTeamEvents({
  team = null,
  proxy,
  eventBus,
  onMention = () => {},
  coalesceMs = REMOTE_LIMITS.TAIL_COALESCE_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (!proxy || !eventBus) throw new TypeError('team events need the proxy and the event bus');
  let unsubscribe = null;
  let running = false;
  let queue = Promise.resolve();
  let pending = 0;
  // `team\nchannel\nroot` -> the newest live frame and its timer.
  const frames = new Map();
  // Desktop's own member id per team, from the status pushes; message ids already told (a resync repeats them).
  const selfIds = new Map();
  const told = new Set();

  const publish = (type, payload, options) => {
    try { eventBus.publish(type, payload, options); } catch { /* a bus failure never reaches the team client */ }
  };

  function flush(key) {
    const held = frames.get(key);
    if (!held) return;
    frames.delete(key);
    if (held.timer !== null) clearTimer(held.timer);
    publish('team_jenny', held.payload, { ephemeral: true });
  }

  function jennyFrame(teamId, event) {
    const channelId = ids.channel(event.channel_id);
    const rootId = ids.message(event.root_id);
    const state = typeof event.state === 'string' ? event.state : '';
    if (!channelId || !rootId || !['waiting', 'reading', 'writing', 'done', 'failed'].includes(state)) return;
    const payload = { team_id: teamId, channel_id: channelId, root_id: rootId, state };
    if (typeof event.text === 'string' && event.text) payload.text = Array.from(event.text).slice(0, TEXT_MAX).join('');
    const key = `${teamId}\n${channelId}\n${rootId}`;
    const held = frames.get(key);
    if (!LIVE_STATES.has(state)) {
      // A finished frame is never held back behind a frame that came before it.
      if (held) flush(key);
      publish('team_jenny', payload, { ephemeral: true });
      return;
    }
    if (held) { held.payload = payload; return; }
    const entry = { payload, timer: null };
    frames.set(key, entry);
    entry.timer = setTimer(() => flush(key), coalesceMs);
    if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref();
  }

  async function selfOf(teamId) {
    if (!selfIds.has(teamId)) {
      try {
        for (const row of await proxy.summary()) {
          if (row && ids.team(row.team_id) && ids.member(row.member_id)) selfIds.set(row.team_id, row.member_id);
        }
      } catch { /* unknown: nothing is told */ }
    }
    return selfIds.get(teamId) || '';
  }

  // Whether a record is news for the owner: from another person, and a mention of the owner or a direct message.
  function isForOwner(record, me, direct) {
    if (!isRecord(record.author) || record.author.kind !== 'member' || record.author.member_id === me) return false;
    const mentions = Array.isArray(record.mentions) ? record.mentions : [];
    return direct || mentions.includes(me) || mentions.includes('channel');
  }

  async function signalMentions(teamId, channelId, records) {
    const direct = channelKind(channelId) === 'dm';
    const candidates = (Array.isArray(records) ? records : []).slice(0, 100)
      .filter((record) => isRecord(record) && ids.message(record.id) && !told.has(record.id)
        && (direct || (Array.isArray(record.mentions) && record.mentions.length > 0)));
    if (candidates.length === 0) return;
    const me = await selfOf(teamId);
    if (!me) return;
    for (const record of candidates) {
      if (!isForOwner(record, me, direct)) continue;
      told.add(record.id);
      while (told.size > SEEN_MAX) told.delete(told.values().next().value);
      try { onMention(); } catch { /* an alert is best-effort */ }
    }
  }

  async function onChat(teamId, event) {
    const type = event.type;
    if (type === 'channels') {
      // Only a hint: the phone lists again. The proxy's list of channels is read again too.
      proxy.invalidate('overview', teamId);
      publish('team_channels', { team_id: teamId });
      return;
    }
    if (type === 'outbox') {
      for (const row of (Array.isArray(event.settled) ? event.settled : []).slice(0, SETTLED_MAX)) {
        const entryId = isRecord(row) ? ids.entry(row.entry_id) : '';
        if (entryId) publish('team_posted', { team_id: teamId, entry_id: entryId, ok: row.ok === true });
      }
      return;
    }
    if (type !== 'messages' && type !== 'jenny_stream') return;
    const channelId = ids.channel(event.channel_id);
    if (!channelId || !(await proxy.canReadChannel(teamId, channelId))) return;
    if (type === 'jenny_stream') { jennyFrame(teamId, event); return; }
    if (event.reset !== true) await signalMentions(teamId, channelId, event.messages);
    const messages = proxy.projectMessages(teamId, event.messages);
    if (messages.length === 0 && event.reset !== true) return;
    publish('team_messages', { team_id: teamId, channel_id: channelId, messages, reset: event.reset === true });
  }

  function onProject(teamId, event) {
    const sessionId = ids.session(event.session_id);
    const kind = event.kind;
    if (kind === 'snapshot' || kind === 'closed') {
      if (!sessionId || !proxy.isOpenByPhone(teamId, sessionId)) return;
      if (kind === 'closed') proxy.forgetSlot(teamId, sessionId);
      publish(kind === 'closed' ? 'team_conversation_closed' : 'team_conversation', { team_id: teamId, session_id: sessionId });
      return;
    }
    if (kind !== 'activity' && kind !== 'project_waiting' && kind !== 'project_notice') return;
    if (!sessionId) return;
    proxy.invalidate('projects', teamId);
    const payload = { team_id: teamId, session_id: sessionId };
    if (kind === 'activity') {
      payload.approvals = count(event.approvals);
      payload.questions = count(event.questions);
      payload.running = event.running === true;
    } else if (kind === 'project_waiting') {
      payload.approvals = count(event.count);
    }
    publish('team_activity', payload);
  }

  async function handle(channel, payload) {
    if (!running || !isRecord(payload)) return;
    if (channel === 'team.onState') {
      const teams = proxy.projectStatus(payload.teams);
      for (const row of teams) if (row.member_id) selfIds.set(row.team_id, row.member_id);
      publish('team_state', { teams });
      return;
    }
    const teamId = ids.team(payload.team_id);
    if (!teamId || !(await proxy.isJoined(teamId))) return;
    if (channel === 'team.onChat') await onChat(teamId, payload);
    else if (channel === 'team.onProject') onProject(teamId, payload);
  }

  // Pushes are handled one after another so a phone sees them in the order Desktop did.
  function onPush(channel, payload) {
    if (!running || pending >= QUEUE_MAX) return;
    pending += 1;
    queue = queue.then(() => handle(channel, payload)).catch(() => {}).finally(() => { pending -= 1; });
  }

  function start() {
    if (running) return;
    running = true;
    try {
      const off = team && typeof team.subscribe === 'function' ? team.subscribe(onPush) : null;
      unsubscribe = typeof off === 'function' ? off : null;
    } catch {
      unsubscribe = null;
    }
  }

  function stop() {
    if (!running) return;
    running = false;
    if (unsubscribe) { try { unsubscribe(); } catch { /* already gone */ } }
    unsubscribe = null;
    for (const held of frames.values()) { if (held.timer !== null) clearTimer(held.timer); }
    frames.clear();
    selfIds.clear();
    told.clear();
  }

  return Object.freeze({ start, stop, idle: () => queue.then(() => undefined), isRunning: () => running });
}

module.exports = { createRemoteTeamEvents };
