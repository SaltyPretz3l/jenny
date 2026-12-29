'use strict';

// Daily channel briefs on a team host (row 226 C9 to C11; the owner's rule in AGENTS.md, "Daily channel briefs"). Once a
// day, at a set time on the host's clock, Jenny summarizes the sources a brief names and posts the summary as one
// message in its channel. This module is the security boundary of that path:
//
// - Who (`mayManage`): the one authorization function's row `chat.brief.manage` on the channel (never a direct
//   conversation: `team_jenny_not_in_dm`), then on #team and a custom channel the team owner only, and on a project
//   channel or sub-channel an admin of that project now (`chat.brief.project` on its project). Any refusal but the
//   pass-through words reads `team_brief_forbidden`. All three operations ask it every time.
// - What it reads (channel-brief-context.js): only the sources its settings name, each readable by every reader of the
//   channel (D3), checked at the save and again at each run, after the lease and before the post; a source that fails
//   at a run is left out and counted. Only what was written after its last run (a first run: the last 24 hours), within
//   the recap's bounds. Never a direct conversation, never a file's contents.
// - Whose GPU: the pool's channel lease with the channel's audience as the node filter, as a reply's (only a PC whose
//   member can read the channel serves it), the brief's own model ('' for the team default; a saved model nobody offers
//   is refused by the pool, never swapped), its chosen PC (`runs_on`: that member's online nodes), and with "first idle
//   PC" on, one more request for any idle PC when the chosen one is off or busy.
// - One model request, no tools, BRIEF_MAX_TOKENS, LIMITS.JENNY_TURN_MAX_MS of wall clock; the text within the chat
//   reply bound, posted through the chat commands' host post as Jenny (`author.member_id` the member who set it, the
//   prompter; `served_by` the serving PC's member; the scope note's brief counts and model, `brief_model` always set).
// - When it runs: one timer for the whole host (never one per brief), armed for the earliest next due brief and at most
//   an hour ahead (the safety tick), re-armed after every save and run. A brief runs at most once a day from the timer
//   (`last_day`); at a tick, a due time passed less than two hours ago runs, one passed two hours ago or more is said as
//   missed (`host_off`); several missed days are never caught up. Runs go one at a time. "Run now" is a separate,
//   explicit attempt through the same queue.
// - Failure: a brief that fails or is missed says so in the channel with one quiet line (a system row carrying
//   `brief_note`) and is never retried; a setter who lost the right pauses it, said once. A gone or archived channel
//   turns its brief off, with no line. Each save and each run is audited (`audit`, the member audit log); the host
//   stores only the settings, the last-run marks and the posted message.
// - Off: `JENNY_ENABLE_TEAM_CHANNEL_BRIEFS=0` (or the channel @Jenny switches, or no pool) answers `team_brief_unavailable`
//   and the timer never arms. `dispose` stops the timer and aborts a run in flight, which then posts nothing.
//
// Logs and audit entries carry the channel kind, counts and reason words only: never message text, a name or a model id.

const crypto = require('node:crypto');

const { hostFailure } = require('../api-contract');
const { RECAP_MAX_TOKENS } = require('./catch-up-context');
const { LIMITS } = require('./collab-contract');
const { BRIEF_LIMITS, briefView, coversFitChannel, isBriefSettings } = require('./channel-brief-store');
const { briefSystemText, gather, projectOptions, saveRefusal, sourcesNow } = require('./channel-brief-context');
const { channelJennyEnabled } = require('./channel-jenny');
const { runModelRequest } = require('./channel-jenny-model');
const { isPlainObject } = require('./member-schema');
const { reasonWord } = require('./reason-word');
const { safeLogger } = require('./safe-logger');
const { isFeatureEnabledByDefault } = require('../../services/feature-flags');
const { BRIEF_COUNT_MAX, isScopeNote } = require('../../services/host/team-chat-extras');
const { channelKind, channelProject } = require('../../services/host/team-chat-schema');

// A brief may run twice a recap's length: it covers more than one source.
const BRIEF_MAX_TOKENS = 2 * RECAP_MAX_TOKENS;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const START_GRACE_MS = 2 * HOUR_MS;
const FAILED = 'team_jenny_failed';
const PASS_THROUGH = new Set(['team_chat_not_found', 'member_revoked', 'member_pending', 'team_unavailable', 'team_jenny_not_in_dm']);
// The quiet lines' fixed English fallback; the renderer words them from `brief_note`. No name, no number.
const NOTE_TEXT = Object.freeze({ missed: "Today's daily summary did not run.", nothing: 'Nothing new since the last one. No summary today.',
  paused: 'The daily summary is paused.' });

/** Whether daily briefs are on (default on; off with their own switch or with channel @Jenny's). */
function briefsEnabled(env = process.env) {
  return isFeatureEnabledByDefault(env.JENNY_ENABLE_TEAM_CHANNEL_BRIEFS, true) && channelJennyEnabled(env);
}

const pad = (value) => String(value).padStart(2, '0');
/** The host's local date of `ms`, `YYYY-MM-DD`. */
const localDay = (ms) => { const at = new Date(ms); return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`; };
const localTime = (ms) => { const at = new Date(ms); return `${pad(at.getHours())}:${pad(at.getMinutes())}`; };
const allows = (days, date) => days === 'every' || (date.getDay() >= 1 && date.getDay() <= 5);
// The brief's time on the local day `offset` days from `ms`.
function dueOn(brief, ms, offset) {
  const at = new Date(ms);
  const [hours, minutes] = brief.time.split(':').map(Number);
  return new Date(at.getFullYear(), at.getMonth(), at.getDate() + offset, hours, minutes);
}

/** Today's due time (ms) when today is one of the brief's days and it has not run today, else null. */
function dueToday(brief, now) {
  const due = dueOn(brief, now, 0);
  return allows(brief.days, due) && brief.last_day !== localDay(now) ? due.getTime() : null;
}

/** The brief's next due time (ms; today's when it has not run today, even if passed), or null when it is off or paused. */
function nextDue(brief, now) {
  if (!brief || brief.on !== true || brief.paused === true) return null;
  for (let offset = 0; offset <= 7; offset += 1) {
    const due = dueOn(brief, now, offset);
    if (allows(brief.days, due) && (offset > 0 || brief.last_day !== localDay(now))) return due.getTime();
  }
  return null;
}

const fail = (reason) => Object.assign(new Error(reason), { reason });
const attempt = (read, fallback = null) => { try { return read(); } catch { return fallback; } };
const clip = (text) => {
  const points = [...String(text).trim()];
  return points.length > LIMITS.JENNY_REPLY_MAX_CHARS ? `${points.slice(0, LIMITS.JENNY_REPLY_MAX_CHARS - 1).join('')}…` : points.join('');
};
const countOf = (value) => Math.min(BRIEF_COUNT_MAX, Math.max(0, Number.isSafeInteger(value) ? value : 0));
const ZERO = Object.freeze({ chats: 0, channels: 0, decisions: 0, projects: 0, messages: 0 });
const hasSources = (sources) => sources.channels.length + sources.chats.length + sources.decisions.length + sources.projects.length > 0;
const sourceKeys = (sources) => [...sources.channels.map((id) => `c:${id}`), ...sources.chats.map((chat) => `s:${chat.sessionId}`),
  ...sources.decisions.map((id) => `d:${id}`), ...sources.projects.map((id) => `p:${id}`)];

/**
 * store: channel-brief-store.js. chat(): the chat store (channelHeader, history, listChannels). authorize: the one
 * authorization function. directory: the member directory (liveActor, memberActor, projectRole, projectState).
 * deviceOf(memberId): an active device of that member, or null. audience(channelId): the channel's audience Set.
 * pool(): the pool composition or null. post(input): the chat commands' host post. audit(entry): the member audit log's
 * writer ({ kind, actor_member_id, detail } => { ok }). projects(): [{ project_id, name }] on the team. sessions: { list(
 * projectId) -> session ids (newest first), audience(sessionId) -> Set, transcript(sessionId, { since }) } or null.
 * decisions(projectId): the project's decisions or null. speakers(channelId), labelOf(id), facts({ channelId, setBy,
 * servedBy }): what the model reads about people and places. offers(model): whether a connected PC offers it now.
 * timers: { setTimeout, clearTimeout } for the schedule. enabled: the kill switch's answer.
 */
function createChannelBriefs({
  store, chat, authorize, directory, deviceOf, audience, pool, post, audit, projects = () => [], sessions = null,
  decisions = () => null, speakers = () => () => null, labelOf = (id) => (channelKind(id) ? 'a channel' : 'a project'),
  facts = () => [], offers = () => false, logger = null, clock = Date.now, timers = { setTimeout, clearTimeout },
  enabled = briefsEnabled(), randomBytes = crypto.randomBytes,
} = {}) {
  const log = safeLogger(logger);
  const queue = []; // { channelId, trigger: 'timer' | 'host_off' | 'now', day }
  const pending = new Set(); // channel ids queued or running
  const controllers = new Set();
  // The local day of each brief's last timer attempt in this process. A run that ends before the store records its day
  // (no pool, a failed write) is still that day's one attempt: the timer never tries the same brief twice in a day.
  const attempted = new Map();
  const asTried = (brief, today) => (attempted.get(brief.channel_id) === today ? { ...brief, last_day: today } : brief);
  let draining = null;
  let timer = null;
  let started = false;
  let disposed = false;

  const forbidden = () => hostFailure('forbidden', 'team_brief_forbidden');
  const unavailable = () => hostFailure('unavailable', 'team_brief_unavailable');
  const invalid = () => hostFailure('invalid', 'team_brief_invalid');
  const refusalOf = (verdict) => (PASS_THROUGH.has(verdict?.error?.reason) ? verdict : forbidden());
  const audienceOf = (channelId) => { const set = attempt(() => audience(channelId), null); return set instanceof Set ? set : new Set(); };
  const kindLog = (channelId) => channelKind(channelId) ?? 'unknown';

  /** May this device manage the channel's brief now? null, or the refusal. */
  function mayManage(deviceId, channelId) {
    const actor = { device_id: deviceId };
    const row = attempt(() => authorize(actor, 'chat.brief.manage', { kind: 'channel', id: channelId }));
    if (row?.ok !== true) return refusalOf(row);
    const projectId = channelProject(channelId);
    if (projectId) {
      const admin = attempt(() => authorize(actor, 'chat.brief.project', { kind: 'project', id: projectId }));
      return admin?.ok === true ? null : refusalOf(admin);
    }
    const live = attempt(() => directory.liveActor(deviceId));
    return live?.role === 'owner' && live.state === 'active' ? null : forbidden();
  }

  // Whether the member who set a brief may still manage it: through one of their active devices.
  const setterMay = (memberId, channelId) => {
    const deviceId = attempt(() => deviceOf(memberId));
    return typeof deviceId === 'string' && deviceId !== '' && mayManage(deviceId, channelId) === null;
  };

  // The checks every operation makes first: on, a pool, never a direct conversation, the rights, an open channel.
  function admitOp(deviceId, channelId) {
    if (!enabled || disposed || !attempt(pool)) return unavailable();
    if (channelKind(channelId) === 'dm') return hostFailure('forbidden', 'team_jenny_not_in_dm');
    const refused = mayManage(deviceId, channelId);
    if (refused) return refused;
    const header = attempt(() => chat()?.channelHeader?.(channelId));
    if (header?.ok !== true) return hostFailure('forbidden', 'team_chat_not_found');
    return header.archived === true ? hostFailure('forbidden', 'team_chat_archived') : null;
  }

  function readAll() {
    const read = attempt(() => store.read(), null);
    return read?.ok === true ? read.briefs : null;
  }

  // Changes the stored brief of `channelId` (if any) by `fields`; answers the write's result.
  function update(channelId, fields) {
    const briefs = readAll();
    const at = briefs ? briefs.findIndex((brief) => brief.channel_id === channelId) : -1;
    if (at < 0) return { ok: false };
    briefs[at] = { ...briefs[at], ...fields };
    const written = attempt(() => store.write(briefs), { ok: false });
    if (written?.ok !== true) log('WARN', 'team_channel_brief.write_failed', { channel_kind: kindLog(channelId) });
    return written;
  }

  // When the brief runs next, as an instant: the host's clock decides it, and a reader's PC may be in another time zone.
  const nextAt = (brief) => { const due = brief ? nextDue(brief, clock()) : null; return due === null ? null : new Date(due).toISOString(); };

  function get({ deviceId, channelId }) {
    const refused = admitOp(deviceId, channelId);
    if (refused) return refused;
    const briefs = readAll();
    if (!briefs) return unavailable();
    const found = briefs.find((brief) => brief.channel_id === channelId);
    const kind = channelKind(channelId);
    const listed = (attempt(projects, []) || []).filter((row) => typeof row?.project_id === 'string')
      .map((row) => ({ project_id: row.project_id, name: typeof row.name === 'string' && row.name ? row.name : row.project_id }));
    const options = kind === 'team' || kind === 'channel' ? projectOptions(directory, listed, audienceOf(channelId)) : [];
    return { ok: true, brief: found ? briefView(found) : null, next_at: nextAt(found), projects: options };
  }

  async function set({ live, deviceId, channelId, params }) {
    const refused = admitOp(deviceId, channelId);
    if (refused) return refused;
    if (!isPlainObject(params)) return invalid();
    const { expected_rev: expectedRev, ...settings } = params;
    const kind = channelKind(channelId);
    if (!Number.isSafeInteger(expectedRev) || expectedRev < 0 || !isBriefSettings(settings) || !coversFitChannel(settings.covers, kind)) return invalid();
    // Turning one off is never refused for what it reads, its model or its PC: only what will run is checked.
    if (settings.on && settings.model !== null && attempt(() => offers(settings.model), false) !== true) return hostFailure('invalid', 'conversation_model_not_offered');
    const R = audienceOf(channelId);
    if (R.size === 0) return unavailable();
    const source = saveRefusal({ brief: { channel_id: channelId, covers: settings.covers }, R, directory, sessions });
    if (settings.on && source) return hostFailure('forbidden', source);
    if (settings.on && settings.runs_on !== null && (!R.has(settings.runs_on) || attempt(() => directory.memberActor(settings.runs_on))?.state !== 'active')) {
      return hostFailure('forbidden', 'team_brief_pc_forbidden');
    }
    const all = readAll();
    if (!all) return unavailable();
    // At the limit, the briefs of deleted channels go first.
    const briefs = all.length >= BRIEF_LIMITS.BRIEFS_MAX ? withoutGone(all) : all;
    const current = briefs.find((brief) => brief.channel_id === channelId) ?? null;
    if ((current?.rev ?? 0) !== expectedRev) return hostFailure('conflict', 'team_brief_stale');
    if (!current && briefs.length >= BRIEF_LIMITS.BRIEFS_MAX) return hostFailure('limit', 'team_brief_limit');
    const now = clock();
    // A time already passed today counts as today's: a saved brief first runs at its next due time, never at once.
    const passed = dueToday({ ...settings, last_day: null }, now);
    const record = { channel_id: channelId, rev: (current?.rev ?? 0) + 1, on: settings.on, time: settings.time, days: settings.days,
      covers: settings.covers, model: settings.model, runs_on: settings.runs_on, first_idle: settings.first_idle, set_by: live.member_id,
      set_at: new Date(now).toISOString(), last_run_at: current?.last_run_at ?? null, last_result: current?.last_result ?? null,
      paused: false, last_day: passed !== null && passed <= now ? localDay(now) : current?.last_day ?? null };
    const audited = attempt(() => audit({ kind: 'channel_brief_set', actor_member_id: live.member_id,
      detail: `channel_id=${channelId},on=${settings.on ? 1 : 0}` }));
    if (audited?.ok !== true) return hostFailure('unavailable', 'team_audit_unavailable', '', true);
    const written = attempt(() => store.write([...briefs.filter((brief) => brief.channel_id !== channelId), record]), null);
    if (written?.ok !== true) return written ?? unavailable();
    log('INFO', 'team_channel_brief.set', { channel_kind: kind, on: settings.on });
    arm();
    return { ok: true, brief: briefView(record), next_at: nextAt(record) };
  }

  function run({ deviceId, channelId }) {
    const refused = admitOp(deviceId, channelId);
    if (refused) return refused;
    const briefs = readAll();
    if (!briefs) return unavailable();
    const brief = briefs.find((entry) => entry.channel_id === channelId);
    // An off brief skips save-time checks, so Run now refuses it too (JB-732).
    if (!brief || brief.on !== true) return invalid();
    if (pending.has(channelId)) return hostFailure('conflict', 'team_brief_busy', '', true);
    const by = attempt(() => directory.liveActor(deviceId))?.member_id;
    enqueue({ channelId, trigger: 'now', day: localDay(clock()), by: typeof by === 'string' ? by : null });
    return { ok: true };
  }

  // ------------------------------------------------------------ the queue and the timer

  function enqueue(job) {
    if (job.trigger !== 'now') attempted.set(job.channelId, job.day);
    pending.add(job.channelId);
    queue.push(job);
    if (!draining) draining = drain();
  }

  async function drain() {
    while (queue.length && !disposed) {
      const job = queue.shift();
      try { await attemptRun(job); } catch { log('WARN', 'team_channel_brief.crashed', { channel_kind: kindLog(job.channelId) }); }
      pending.delete(job.channelId);
    }
    queue.length = 0;
    pending.clear();
    draining = null;
    arm();
  }

  /** Resolves once no run is queued or running (a test's and a host stop's wait). */
  async function idle() {
    while (draining) await draining;
  }

  // One timer for the earliest next due brief that is on, not paused and not queued; at most an hour ahead.
  function arm() {
    if (timer) { attempt(() => timers.clearTimeout(timer)); timer = null; }
    if (!enabled || disposed || !started) return;
    const now = clock();
    let next = null;
    for (const brief of readAll() ?? []) {
      if (pending.has(brief.channel_id)) continue;
      const due = nextDue(asTried(brief, localDay(now)), now);
      if (due !== null && (next === null || due < next)) next = due;
    }
    const delay = Math.max(0, Math.min(HOUR_MS, next === null ? HOUR_MS : next - now));
    timer = timers.setTimeout(tick, delay);
    timer?.unref?.();
  }

  /** The timer's work: each brief due now runs (passed less than two hours ago) or is said as missed (host_off). */
  function tick() {
    if (timer) { attempt(() => timers.clearTimeout(timer)); timer = null; }
    if (!enabled || disposed) return;
    const now = clock();
    const today = localDay(now);
    for (const [channelId, day] of attempted) if (day !== today) attempted.delete(channelId);
    for (const brief of readAll() ?? []) {
      if (brief.on !== true || brief.paused === true || pending.has(brief.channel_id)) continue;
      const due = dueToday(asTried(brief, today), now);
      if (due === null || due > now) continue;
      enqueue({ channelId: brief.channel_id, trigger: now - due < START_GRACE_MS ? 'timer' : 'host_off', day: today });
    }
    if (!draining) arm();
  }

  /** At host start: arms the timer and runs the first tick (a brief due earlier today runs or is said as missed). */
  function start() {
    if (started || disposed || !enabled) return;
    started = true;
    tick();
  }

  // ------------------------------------------------------------ one run

  const requestIdOf = (brief, job, what) => (job.trigger === 'now' ? `${what}_${randomBytes(9).toString('base64url')}`
    : `${what}_${job.day.replace(/-/gu, '')}_${brief.rev}`);

  async function note(brief, job, briefNote) {
    if (disposed) return;
    const posted = await Promise.resolve().then(() => post({ channelId: brief.channel_id, actorId: brief.set_by,
      requestId: requestIdOf(brief, job, 'brief_note'), text: NOTE_TEXT[briefNote.kind], authorKind: 'system', briefNote })).catch(() => null);
    if (posted?.ok !== true) log('WARN', 'team_channel_brief.note_failed', { channel_kind: kindLog(brief.channel_id), kind: briefNote.kind,
      reason: reasonWord(posted?.error?.reason, 'post_refused') });
  }

  // The actor is the member who pressed Run now, else the member who set the brief (a timer's run).
  function auditRun(brief, job, result, counts, dropped) {
    const c = { ...ZERO, ...counts };
    const audited = attempt(() => audit({ kind: 'channel_brief_run', actor_member_id: job.by ?? brief.set_by,
      detail: `channel_id=${brief.channel_id},result=${result},chats=${countOf(c.chats)},channels=${countOf(c.channels)},decisions=${countOf(c.decisions)},projects=${countOf(c.projects)},dropped=${countOf(dropped)}` }));
    if (audited?.ok !== true) log('WARN', 'team_channel_brief.audit_failed', { channel_kind: kindLog(brief.channel_id), result });
    log('INFO', 'team_channel_brief.run', { channel_kind: kindLog(brief.channel_id), result, chats: countOf(c.chats),
      channels: countOf(c.channels), decisions: countOf(c.decisions), projects: countOf(c.projects), dropped: countOf(dropped) });
  }

  async function pause(brief, job) {
    if (brief.paused === true) return;
    update(brief.channel_id, { paused: true, last_result: 'paused' });
    await note(brief, job, { kind: 'paused', reason: null, pc: null, time: null, since: null });
    const audited = attempt(() => audit({ kind: 'channel_brief_paused', actor_member_id: brief.set_by, detail: `channel_id=${brief.channel_id}` }));
    if (audited?.ok !== true) log('WARN', 'team_channel_brief.audit_failed', { channel_kind: kindLog(brief.channel_id), result: 'paused' });
    log('INFO', 'team_channel_brief.paused', { channel_kind: kindLog(brief.channel_id) });
  }

  const isGone = (channelId) => attempt(() => chat()?.channelHeader?.(channelId))?.error?.reason === 'team_chat_not_found';
  // The briefs whose channel still exists: a deleted channel's brief is dropped (it holds only settings).
  const withoutGone = (briefs) => briefs.filter((brief) => !isGone(brief.channel_id));

  // As of now: the channel exists and is not archived. An archived channel turns its brief off and a deleted one removes
  // it (audited as paused by the host, no line); a store that cannot answer changes nothing and the run just stops.
  function channelOpen(brief) {
    const header = attempt(() => chat()?.channelHeader?.(brief.channel_id));
    if (header?.ok === true && header.archived !== true) return true;
    const gone = header?.ok !== true && header?.error?.reason === 'team_chat_not_found';
    if (header?.ok !== true && !gone) return false;
    const briefs = readAll();
    const changed = gone ? (briefs ? attempt(() => store.write(briefs.filter((entry) => entry.channel_id !== brief.channel_id)), null) : null)
      : update(brief.channel_id, { on: false });
    if (changed?.ok === true) {
      attempt(() => audit({ kind: 'channel_brief_paused', actor_member_id: brief.set_by, detail: `channel_id=${brief.channel_id}` }));
    }
    log('INFO', 'team_channel_brief.turned_off', { channel_kind: kindLog(brief.channel_id), reason: gone ? 'team_chat_not_found' : 'team_chat_archived' });
    return false;
  }

  // The pool's channel lease for a brief: { route, handle } or { missed: reason word }.
  async function lease(brief, signal) {
    const route = attempt(pool);
    if (!route?.channelRoute) throw fail('team_brief_unavailable');
    const channelId = brief.channel_id;
    const base = { memberId: brief.set_by, channelId, rootId: `brief_${brief.rev}`, audience: () => audienceOf(channelId),
      model: brief.model ?? '', signal };
    const take = async (extra) => {
      try {
        return { route, handle: await route.channelRoute.acquire({ ...base, ...extra }) };
      } catch (error) {
        if (signal.aborted) throw error;
        return { refused: reasonWord(error?.reason, FAILED) };
      }
    };
    if (brief.runs_on === null) {
      const got = await take({ idleOnly: brief.first_idle === true });
      return got.handle ? got : { missed: got.refused };
    }
    const nodes = (attempt(() => route.scheduler.listNodes(), []) || [])
      .filter((node) => node?.member_id === brief.runs_on && node.online === true && node.paused !== true)
      .sort((a, b) => (a.busy_slots === 0 ? 0 : 1) - (b.busy_slots === 0 ? 0 : 1));
    let cause = 'pc_off';
    if (nodes.length && brief.first_idle !== true) {
      // The chosen PC, busy or not: the lease waits its turn as a reply's does.
      const got = await take({ node: nodes[0].node_id, idleOnly: false });
      return got.handle ? got : { missed: got.refused };
    }
    for (const node of nodes) {
      const got = await take({ node: node.node_id, idleOnly: true });
      if (got.handle) return got;
      cause = got.refused === 'pool_busy' ? 'pc_busy' : got.refused;
    }
    if (brief.first_idle !== true) return { missed: cause };
    const got = await take({ idleOnly: true });
    if (got.handle) return got;
    return { missed: got.refused === 'pool_busy' ? cause : got.refused };
  }

  async function attemptRun(job) {
    const brief = (readAll() ?? []).find((entry) => entry.channel_id === job.channelId);
    if (!brief || !enabled || disposed || !attempt(pool)) return;
    if (brief.on !== true || (job.trigger !== 'now' && brief.paused === true)) return; // turned off, or paused while a timer waited
    // 1. The channel still exists and is open.
    if (!channelOpen(brief)) return;
    if (job.trigger !== 'now') update(brief.channel_id, { last_day: job.day });
    if (job.trigger === 'host_off') {
      update(brief.channel_id, { last_result: 'missed' });
      await note(brief, job, { kind: 'missed', reason: 'host_off', pc: null, time: localTime(clock()), since: null });
      auditRun(brief, job, 'missed', ZERO, 0);
      return;
    }
    // 2. The member who set it still may.
    if (!setterMay(brief.set_by, brief.channel_id)) { await pause(brief, job); return; }
    // 3. The sources that pass D3 now.
    const R = audienceOf(brief.channel_id);
    if (R.size === 0) return; // no reader is known now: nothing is read, and the day's attempt is spent
    const sources = sourcesNow({ brief, R, chat: chat(), audience: audienceOf, directory, sessions });
    if (!hasSources(sources)) { await pause(brief, job); return; }
    const controller = new AbortController();
    controllers.add(controller);
    const deadline = setTimeout(() => controller.abort(fail(FAILED)), LIMITS.JENNY_TURN_MAX_MS);
    deadline.unref?.();
    const held = { handle: null, ok: false };
    let counts = ZERO;
    try {
      // 4. What is new since the last run.
      const since = brief.last_run_at ?? new Date(clock() - DAY_MS).toISOString();
      const got = await gather({ sources, since, chat: chat(), speakers, sessions, decisions, labelOf, signal: controller.signal });
      if (disposed) return;
      if (!got) {
        update(brief.channel_id, { last_result: 'nothing', last_run_at: new Date(clock()).toISOString() });
        await note(brief, job, { kind: 'nothing', reason: null, pc: null, time: null, since: brief.last_run_at });
        auditRun(brief, job, 'nothing', ZERO, sources.dropped);
        return;
      }
      counts = got.counts;
      // 5. The lease.
      const leased = await lease(brief, controller.signal);
      if (disposed) return;
      if (leased.missed) {
        update(brief.channel_id, { last_result: 'missed' });
        await note(brief, job, { kind: 'missed', reason: leased.missed, pc: brief.runs_on, time: localTime(clock()), since: null });
        auditRun(brief, job, 'missed', counts, sources.dropped);
        return;
      }
      held.handle = leased.handle;
      // 6. Again, after the lease: the setter, the channel and every source read.
      if (!(await recheck(brief, job, sources))) return;
      const servedBy = typeof held.handle.servedBy === 'string' ? held.handle.servedBy : null;
      const messages = [{ role: 'system', content: briefSystemText({ facts: attempt(() => facts({ channelId: brief.channel_id,
        setBy: brief.set_by, servedBy }), []) || [] }) }, { role: 'user', content: got.transcript }];
      const answer = await runModelRequest({ scheduler: leased.route.scheduler, lease: held.handle.lease, messages, tools: [],
        signal: controller.signal, maxTokens: BRIEF_MAX_TOKENS });
      if (disposed) return;
      if (!answer.ok) throw fail(answer.reason === 'cancelled' ? FAILED : answer.reason);
      const text = clip(answer.text);
      if (!text) throw fail(FAILED);
      // 7. Once more, then the post.
      if (!(await recheck(brief, job, sources)) || disposed) return;
      const model = held.handle.lease?.model;
      // `brief_model` marks a daily brief; `brief` (the project's brief went to the model) is never set: a brief reads none.
      const scope = { source: 'window', messages: Math.min(41, countOf(counts.messages)), project_files: false,
        brief_chats: countOf(counts.chats), brief_channels: countOf(counts.channels), brief_decisions: countOf(counts.decisions),
        brief_projects: countOf(counts.projects), brief_model: typeof model === 'string' ? model : 'unknown' };
      if (!isScopeNote(scope)) scope.brief_model = 'unknown';
      const posted = await post({ channelId: brief.channel_id, actorId: brief.set_by, requestId: requestIdOf(brief, job, 'brief'), text,
        authorKind: 'jenny', servedBy, scopeNote: scope });
      if (posted?.ok !== true) throw fail(reasonWord(posted?.error?.reason, FAILED));
      held.ok = true;
      update(brief.channel_id, { last_result: 'posted', last_run_at: new Date(clock()).toISOString() });
      auditRun(brief, job, 'posted', counts, sources.dropped);
    } catch (error) {
      if (disposed) return;
      const reason = reasonWord((controller.signal.aborted ? controller.signal.reason?.reason : undefined) ?? error?.reason, FAILED);
      update(brief.channel_id, { last_result: 'failed' });
      await note(brief, job, { kind: 'missed', reason, pc: brief.runs_on, time: localTime(clock()), since: null });
      auditRun(brief, job, 'failed', counts, sources.dropped);
    } finally {
      clearTimeout(deadline);
      controllers.delete(controller);
      try { held.handle?.release?.({ ok: held.ok }); } catch { /* the pool is gone */ }
    }
  }

  // After the lease and before the post: the channel is open, the setter may, and every source read still passes D3
  // against the channel's readers now. A setter who lost the right pauses the brief; a source that no longer passes
  // fails the run (its words are already in the transcript). Answers whether the run may go on; throws to fail it.
  async function recheck(brief, job, sources) {
    if (disposed || !channelOpen(brief)) return false;
    // Saved again, turned off or removed while this run worked: the run ends and posts nothing.
    const current = (readAll() ?? []).find((entry) => entry.channel_id === brief.channel_id);
    if (!current || current.rev !== brief.rev || current.on !== true) return false;
    const readers = audienceOf(brief.channel_id);
    if (readers.size === 0) throw fail('team_brief_source_forbidden');
    if (!setterMay(brief.set_by, brief.channel_id)) {
      await pause(brief, job);
      return false;
    }
    const now = sourcesNow({ brief, R: readers, chat: chat(), audience: audienceOf, directory, sessions });
    const still = new Set(sourceKeys(now));
    if (!sourceKeys(sources).every((key) => still.has(key))) throw fail('team_brief_source_forbidden');
    return true;
  }

  /** Host stop: no timer, no new run, and a run in flight is aborted (it posts nothing). */
  function dispose() {
    disposed = true;
    if (timer) { attempt(() => timers.clearTimeout(timer)); timer = null; }
    queue.length = 0;
    for (const controller of controllers) controller.abort(fail('team_brief_unavailable'));
  }

  return Object.freeze({ get, set, run, start, tick, idle, dispose, mayManage });
}

module.exports = { BRIEF_MAX_TOKENS, START_GRACE_MS, briefsEnabled, createChannelBriefs, dueToday, localDay, nextDue };
