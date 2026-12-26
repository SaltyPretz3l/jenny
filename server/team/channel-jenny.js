'use strict';

// @Jenny in team channels (row 223 Phase 3, decisions C8 and C16, plan section 3.2). A member's `team.chat.post` whose
// text holds `<@jenny>` asks Jenny; the chat dispatcher (services/host/team-chat-commands.js) calls `admit` before the
// message is stored and `start` once it is. This module is the security boundary of that path:
//
// - Who: the one authorization function decides, as of now, at admit, before the model is asked and before the
//   reply is stored. `chat.jenny` on the channel (a member who may post there; a direct conversation answers
//   `team_jenny_not_in_dm` from the registry, for everyone who can see it), and on a project or sub-channel also
//   `chat.jenny.project` on its project (a writer or admin: project readers and team read-only members never spend a
//   GPU turn). Any refusal but not found reads `team_jenny_forbidden`.
// - Whose GPU: the lease is the pool's channel route (pool-composition.js `channelRoute`), which takes the channel's
//   audience (`channelAudience`, the one audience rule) as the node filter for every channel kind, at the request, at
//   every dispatch and at every recheck: only a PC whose member can read the channel ever sees its words.
// - What it reads: channel-jenny-context.js (the thread or a bounded window, plus same-audience refs).
// - What it may do: channel-jenny-tools.js (read-only by construction; project files only in a project channel whose
//   project has a folder, on a host with project file tools on). No write tool and no command exists on this path.
// - Where it answers (C16): asked in the main channel, the reply is the first reply of a thread under the asking
//   message; asked in a thread, a reply in that thread. While it works, `team_chat_jenny_stream` (live only, to the
//   channel's audience, worked out once per reply and again before the post) says it is waiting (with its place in the
//   pool queue), reading, or writing (what was added: `at`, the length so far, and `add`);
//   then the reply is stored as a message of `author.kind: 'jenny'` (its member id the asker's) with `served_by` and
//   `scope_note`, through the store's own idempotent post (request id `jenny_<asking message id>`).
// - Bounds: one reply per thread at a time, JENNY_IN_FLIGHT_MAX on the host and JENNY_IN_FLIGHT_PER_MEMBER_MAX per
//   member (`team_jenny_busy`), JENNY_MODEL_REQUESTS_MAX model requests (the last one offers no tools, so it answers),
//   JENNY_TURN_MAX_MS of wall clock, the reply within the chat text bound.
// - Off: `JENNY_ENABLE_TEAM_CHANNEL_JENNY=0` (or `JENNY_ENABLE_TEAM_COLLAB=0`), or a host with no pool, answers
//   `team_jenny_unavailable` and nothing is posted.
//
// Row 223 Phase 4 adds two things on the same bounds, lease, stream and re-checks:
// - A project channel's reply reads the project's Brief & Decisions block (`brain(projectId)`, project-brain.js), in the
//   system message; #team and custom channels never do (a channel's project comes from its id alone).
// - "Catch me up" (`recap`, `cancelRecap`): a private recap of a channel thread, its latest messages or a Project Chat
//   (through `conversations`, the router's conversation port), under the same rows, in-flight bounds and re-checks (one
//   recap per member per scope at a time). Its frames (`team_catch_up`, live only) go to the asking member's devices
//   alone and carry the text; nothing is posted, written to history or logged but counts and reason words. Its model
//   request asks for no more than the card shows (RECAP_MAX_TOKENS), and the member who asked can end it. Off with
//   `recapEnabled` (the brain's kill switches).
//
// Row 223 Phase 7 C5: a board linked on an ask in a project channel is read and may be proposed to (channel-jenny-board.js:
// `board.read` for the asker, asked when the section is built and again before a proposal is recorded; the reply's
// `board` blocks become proposals a member decides; the reply's scope note says `board: true`). `boards()` is that port.
//
// Row 226 C3: a reply and a channel's recap read the channel's own Jenny settings (the chat store's `jenny`, read when the
// work starts): its model is the lease's (none: the team default; a saved model nobody offers is refused by the pool,
// never swapped), its thinking effort rides on each model request, and with file reading off no file tool is offered
// and no linked project file is read. A Project Chat recap keeps its conversation's own route. Who may change those
// settings (`team.chat.jenny_prefs`, services/host/team-chat-commands.js) is decided here too: `mayAsk` asks the same rows
// as a reply, and `offers(model)` whether a connected PC offers a model now (`offered()`, the pool's offered models).
//
// Logs carry a channel kind, counts and reason words only: never message text, a name, a file path or a tool argument.

const crypto = require('node:crypto');

const { hostFailure } = require('../api-contract');
const { chatBucket } = require('./authorize');
const { RECAP_MAX_TOKENS, channelTranscript, recapSystemText } = require('./catch-up-context');
const { LIMITS } = require('./collab-contract');
const { createChannelBoard } = require('./channel-jenny-board');
const { brainScope, buildChannelContext } = require('./channel-jenny-context');
const { runModelRequest } = require('./channel-jenny-model');
const { createChannelTools } = require('./channel-jenny-tools');
const { reasonWord } = require('./reason-word');
const { safeLogger } = require('./safe-logger');
const { isFeatureEnabledByDefault } = require('../../services/feature-flags');
const { channelKind, channelProject } = require('../../services/host/team-chat-schema');

const STREAM_EVENT = 'team_chat_jenny_stream';
const CATCH_UP_EVENT = 'team_catch_up';
const STREAM_INTERVAL_MS = 250;
const FAILED = 'team_jenny_failed';
const PASS_THROUGH = new Set(['team_jenny_not_in_dm', 'team_chat_not_found', 'member_revoked', 'member_pending',
  'team_unavailable']);

/** Whether channel replies are on (the kill switches, default on). */
function channelJennyEnabled(env = process.env) {
  return isFeatureEnabledByDefault(env.JENNY_ENABLE_TEAM_CHANNEL_JENNY, true)
    && isFeatureEnabledByDefault(env.JENNY_ENABLE_TEAM_COLLAB, true);
}

const forbidden = () => hostFailure('forbidden', 'team_jenny_forbidden');
const clipTo = (max) => (text) => {
  const points = [...String(text).trim()];
  return points.length > max ? `${points.slice(0, max - 1).join('')}…` : points.join('');
};
const clip = clipTo(LIMITS.JENNY_REPLY_MAX_CHARS);
const clipRecap = clipTo(LIMITS.CATCH_UP_MAX_CHARS);
const fail = (reason) => Object.assign(new Error(reason), { reason });

/**
 * store(): the chat store. authorize(actor, action, resource): the one authorization function. audience(channelId): the
 * channel's audience Set. pool(): the pool composition or null. post(input): the chat commands' host post (stores and
 * announces). files(actor): the project files' reader view bound to that device ({ list, read }) or null. guide: the
 * app guide service or null. fileTools(projectId): whether this host offers project file tools for that project now.
 * speakers(channelId): memberId -> { name, role }. facts({ channelId, askerId, servedBy }): the system message's
 * fact lines. publish(type, payload, options). enabled: the kill switch's answer. boards(): the channel board port
 * (board-turn-ports.js) or null; absent means no board is ever read or proposed to. projectTickets: { section, record }
 * (tickets/ticket-host.js), row 272.
 */
function createChannelJenny({
  store, authorize, audience, pool, post, files = () => null, guide = null, fileTools = () => false,
  speakers = () => () => null, facts = () => [], publish = () => {}, logger = null, clock = Date.now,
  enabled = channelJennyEnabled(), brain = async () => null, conversations = null, recapEnabled = false,
  randomBytes = crypto.randomBytes, boards = () => null, projectTickets = null, offered = () => [],
} = {}) {
  const log = safeLogger(logger);
  const channelBoard = createChannelBoard({ boards, authorize, log });
  const running = new Set(); // `${channelId}:${rootId}` with a reply in flight
  const byMember = new Map(); // member id -> replies in flight
  const tickets = new Set();
  const controllers = new Set(); // one per reply or recap in flight: host stop aborts them
  const recaps = new Map(); // catch_up_id -> { memberId, place, controller }: the recaps their asker may cancel
  let disposed = false;

  // The two rows as of now for this device on this channel: null, or the refusal to answer.
  function denial(deviceId, channelId) {
    const actor = { device_id: deviceId };
    const steps = [['chat.jenny', { kind: 'channel', id: channelId }]];
    const projectId = channelProject(channelId);
    if (projectId) steps.push(['chat.jenny.project', { kind: 'project', id: projectId }]);
    for (const [action, resource] of steps) {
      let verdict;
      try { verdict = authorize(actor, action, resource); } catch { verdict = null; }
      if (verdict?.ok === true) continue;
      const reason = verdict?.error?.reason;
      return PASS_THROUGH.has(reason) ? verdict : forbidden();
    }
    return null;
  }

  const inFlight = () => [...byMember.values()].reduce((sum, count) => sum + count, 0);

  // Row 226: may this device change the channel's Jenny settings now? The rows a reply asks: null, or the refusal.
  function mayAsk(deviceId, channelId) {
    if (channelKind(channelId) === 'dm') return hostFailure('forbidden', 'team_jenny_not_in_dm');
    return denial(deviceId, channelId);
  }

  // Whether a connected PC offers `model` now; a failing or malformed answer is not offered.
  function offers(model) {
    let list;
    try { list = offered(); } catch { list = null; }
    return typeof model === 'string' && Array.isArray(list) && list.includes(model);
  }

  // As of now: the asker still may ask here, and the channel is not archived (an archived one takes no post, so a reply
  // begun there would spend a GPU turn for nothing). Throws the reason word.
  function channelOpen(deviceId, channelId) {
    if (denial(deviceId, channelId)) throw fail('team_jenny_forbidden');
    if (store()?.channelHeader?.(channelId)?.archived === true) throw fail('team_chat_archived');
  }

  // One reply or recap in flight: its `key` (when it has one) in `running`, one of its member's slots and a ticket.
  function take({ memberId, deviceId, channelId, key }) {
    if (key) running.add(key);
    byMember.set(memberId, (byMember.get(memberId) ?? 0) + 1);
    const ticket = Object.freeze({ memberId, deviceId, channelId, key });
    tickets.add(ticket);
    return ticket;
  }

  /**
   * Before the asking message is stored. `threadRootId` is the thread it is posted in, or null for the main channel.
   * Answers { ticket } (hold it: `start` or `cancel` it once) or { failure }.
   */
  function admit({ live, deviceId, channelId, threadRootId = null }) {
    if (!enabled || disposed || !pool()) return { failure: hostFailure('unavailable', 'team_jenny_unavailable') };
    if (channelKind(channelId) === 'dm') return { failure: hostFailure('forbidden', 'team_jenny_not_in_dm') };
    const refused = denial(deviceId, channelId);
    if (refused) return { failure: refused };
    const memberId = live.member_id;
    const key = threadRootId ? `${channelId}:${threadRootId}` : null;
    if (busy(key ?? '', memberId)) return { failure: hostFailure('conflict', 'team_jenny_busy', '', true) };
    return { ticket: take({ memberId, deviceId, channelId, key }) };
  }

  function release(ticket, key = ticket.key) {
    if (!tickets.delete(ticket)) return;
    if (key) running.delete(key);
    if (ticket.key && ticket.key !== key) running.delete(ticket.key);
    const left = (byMember.get(ticket.memberId) ?? 1) - 1;
    if (left > 0) byMember.set(ticket.memberId, left); else byMember.delete(ticket.memberId);
  }

  /** The asking message was not stored: the ticket is given back. */
  function cancel(ticket) { release(ticket); }

  /** The asking message `messageId` was stored: the reply runs in the background. */
  function start(ticket, messageId, options = {}) {
    if (!tickets.has(ticket)) return;
    const replyRequestId = typeof options?.requestId === 'string' && options.requestId ? options.requestId : `jenny_${messageId}`;
    run(ticket, messageId, replyRequestId).catch(() => { log('WARN', 'team_jenny.crashed'); });
  }

  // Live frames of one reply or recap: `type`, the fixed fields `base`, the publish options `options()` (asked per frame).
  // A writing frame carries what was added to the text last sent, not the text so far: `at` is that text's length in
  // UTF-16 units and `add` the new characters (`at: 0` and the whole text when the text no longer continues what was
  // sent). A waiting or reading frame forgets the text sent, so the next writing frame starts at 0.
  function streamer(type, base, options) {
    let sentAt = 0;
    let pending = null;
    let timer = null;
    let sent = '';
    const send = (fields) => {
      try { publish(type, { ...base, ...fields }, options()); } catch { /* live only, best effort */ }
    };
    // The text is clipped here, once per sent frame, never per model token.
    const flush = () => {
      timer = null;
      if (!pending) return;
      const { text, ...fields } = pending;
      pending = null;
      sentAt = clock();
      const whole = clip(text);
      if (whole === sent && sent !== '') return;
      const at = whole.startsWith(sent) ? sent.length : 0;
      send({ ...fields, text: null, at, add: whole.slice(at) });
      sent = whole;
    };
    return {
      state(fields) { clearTimeout(timer); timer = null; pending = null; sent = ''; send(fields); },
      // At most one writing frame per STREAM_INTERVAL_MS; the latest text wins.
      text(fields) {
        pending = fields;
        if (timer) return;
        const wait = STREAM_INTERVAL_MS - (clock() - sentAt);
        if (wait <= 0) flush(); else { timer = setTimeout(flush, wait); timer.unref?.(); }
      },
      stop() { clearTimeout(timer); timer = null; pending = null; },
    };
  }

  // The channel's Jenny settings as of now: `model` ('' for the team default), `effort` (null: the model's own) and
  // `readFiles` (only an explicit true reads). A channel whose header cannot be read gets no turn.
  function settingsOf(channelId) {
    const header = store()?.channelHeader?.(channelId);
    if (header?.ok !== true) throw fail(reasonWord(header?.error?.reason, FAILED));
    const jenny = header.jenny && typeof header.jenny === 'object' ? header.jenny : {};
    return { model: typeof jenny.model === 'string' ? jenny.model : '',
      effort: typeof jenny.reasoning_effort === 'string' ? jenny.reasoning_effort : null, readFiles: jenny.read_files === true };
  }

  // The reader view bound to the asking device, for the tools and file refs.
  function readerFor(ticket, projectId) {
    if (!projectId || fileTools(projectId) !== true) return null;
    const port = files({ member_id: ticket.memberId, owner: false, device_id: ticket.deviceId });
    return port && typeof port.list === 'function' && typeof port.read === 'function' ? port : null;
  }

  // The pool's channel lease for `input`, held in `held.handle`; its queue place goes out as a waiting frame. Answers the route.
  async function lease(held, stream, signal, input) {
    const route = pool();
    if (!route?.channelRoute) throw fail('team_jenny_unavailable');
    held.handle = await route.channelRoute.acquire({ ...input, signal,
      onQueued: (queued) => stream.state({ state: 'waiting', position: Number.isSafeInteger(queued?.position) ? queued.position : null }) });
    return route;
  }

  // The run a reply and a recap share: an abort controller (the host's stop, JENNY_TURN_MAX_MS and a recap's cancel under
  // its `id` abort it), the pool lease the work takes (`held.handle`, given back once, ok only when the work finished),
  // the failed frame and, last, the ticket. `work(signal, held)` fails by throwing an error with a `reason`; an abort that
  // names its own reason (a cancel) is that reason, whatever the aborted step threw.
  async function guarded({ ticket, key = ticket.key, stream, id = null, place = null, failed, work }) {
    const controller = new AbortController();
    controllers.add(controller);
    if (id) recaps.set(id, { memberId: ticket.memberId, place, controller });
    const deadline = setTimeout(() => controller.abort(), LIMITS.JENNY_TURN_MAX_MS);
    deadline.unref?.();
    const held = { handle: null };
    let reason = null;
    try {
      await work(controller.signal, held);
    } catch (error) {
      reason = reasonWord((controller.signal.aborted ? controller.signal.reason?.reason : undefined) ?? error?.reason, FAILED);
      stream.state({ state: 'failed', reason });
      failed(reason);
    } finally {
      clearTimeout(deadline);
      controllers.delete(controller);
      if (id) recaps.delete(id);
      stream.stop();
      try { held.handle?.release?.({ ok: reason === null }); } catch { /* the pool is gone */ }
      release(ticket, key);
    }
  }

  async function run(ticket, askId, replyRequestId = `jenny_${askId}`) {
    const { channelId, deviceId, memberId } = ticket;
    const chat = store();
    const asked = chat?.getMessage(channelId, askId);
    const ask = asked?.ok === true ? asked.message : null;
    const rootId = ask ? (ask.thread_root_id ?? ask.id) : askId;
    const key = `${channelId}:${rootId}`;
    if (!ticket.key) running.add(key);
    // The channel's audience is worked out once for the reply and again after the last rights check, before the post.
    let recipients = null;
    const stream = streamer(STREAM_EVENT, { channel_id: channelId, root_id: rootId, ask_id: askId, state: 'waiting', text: null,
      at: null, add: null, position: null, served_by: null, reason: null, message_id: null },
    () => ({ audience: recipients ?? (recipients = audience(channelId)), bucket: chatBucket(channelId), ephemeral: true }));
    let requests = 0;
    const stillOpen = () => channelOpen(deviceId, channelId);
    await guarded({ ticket, key, stream, failed: (reason) => log('INFO', 'team_jenny.failed', { channel_kind: channelKind(channelId), requests, reason }),
      work: async (signal, held) => {
        if (!ask) throw fail(FAILED);
        stream.state({ state: 'waiting' });
        const settings = settingsOf(channelId);
        const projectId = channelProject(channelId);
        const reader = settings.readFiles ? readerFor(ticket, projectId) : null;
        const tools = createChannelTools({ files: reader, guide, projectId });
        const readFile = reader ? async (path) => {
          const read = await reader.read({ project_id: projectId, path });
          return read?.ok === true && !read.binary && typeof read.text === 'string' ? read.text : null;
        } : null;
        const board = await channelBoard.section({ deviceId, channelId, ask });
        const ticketSection = await projectTickets?.section({ deviceId, channelId, ask }) ?? null; // row 272: only for an ask about tickets
        const context = await buildChannelContext({ store: chat, channelId, ask, speakers: speakers(channelId), readFile, board,
          facts: facts({ channelId, askerId: memberId, servedBy: null }) });
        if (!context) throw fail(FAILED);
        stillOpen();
        const route = await lease(held, stream, signal, { memberId, channelId, rootId, model: settings.model,
          audience: () => audience(channelId) });
        const servedBy = held.handle.servedBy ?? null;
        const brainBlock = projectId ? await Promise.resolve().then(() => brain(projectId)).catch(() => null) : null; // any failure: no block
        const system = context.system({ facts: facts({ channelId, askerId: memberId, servedBy }), brain: brainBlock,
          tickets: ticketSection?.content ?? null });
        stillOpen();
        const messages = [{ role: 'system', content: system }, ...context.messages.slice(1)];
        let text;
        for (;;) {
          stillOpen();
          requests += 1;
          const last = requests >= LIMITS.JENNY_MODEL_REQUESTS_MAX;
          const answer = await runModelRequest({ scheduler: route.scheduler, lease: held.handle.lease, messages,
            tools: last ? [] : tools.definitions, signal, effort: settings.effort,
            onText: (sofar) => stream.text({ state: 'writing', text: sofar, served_by: servedBy }) });
          if (!answer.ok) throw fail(answer.reason === 'cancelled' ? FAILED : answer.reason);
          if (!answer.toolCalls.length || last) { text = answer.text; break; }
          stream.state({ state: 'reading', served_by: servedBy });
          messages.push({ role: 'assistant', content: answer.text || '', tool_calls: answer.toolCalls.map((call) => ({
            id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })) });
          for (const call of answer.toolCalls) {
            messages.push({ role: 'tool', tool_call_id: call.id, content: await tools.execute(call.name, call.arguments) });
          }
        }
        const reply = clip(text);
        if (!reply) throw fail(FAILED);
        stillOpen();
        stream.stop();
        recipients = null;
        const posted = await post({ channelId, actorId: memberId, deviceId, requestId: replyRequestId, text: reply,
          threadRootId: rootId, authorKind: 'jenny', servedBy, scopeNote: { ...context.scope, ...brainScope(brainBlock),
            project_files: tools.usedFiles() || context.refFiles > 0 } }); // files read, not offered
        if (posted?.ok !== true) throw fail(String(posted?.error?.reason || FAILED));
        stream.state({ state: 'done', served_by: servedBy, message_id: posted.message_id });
        log('INFO', 'team_jenny.replied', { channel_kind: channelKind(channelId), requests, tools: tools.offered.length });
        // The reply is posted: a failure to record its proposal costs the proposal only.
        if (board) await channelBoard.propose({ board, deviceId, memberId, channelId, messageId: posted.message_id, text: reply });
        if (ticketSection) await projectTickets.record({ section: ticketSection, deviceId, memberId, channelId, messageId: posted.message_id, text: reply });
      } });
  }

  const busy = (key, memberId) => running.has(key) || inFlight() >= LIMITS.JENNY_IN_FLIGHT_MAX
    || (byMember.get(memberId) ?? 0) >= LIMITS.JENNY_IN_FLIGHT_PER_MEMBER_MAX;

  // "Catch me up": a channel recap names `channelId` (and `rootId` for a thread), a conversation recap `sessionId`. Answers
  // { ok: true, catch_up_id } at once (the recap runs in the background; its frames go to the asker only), or the refusal.
  function recap({ live, deviceId, channelId = null, rootId = null, sessionId = null }) {
    if (!recapEnabled || disposed || !pool()) return hostFailure('unavailable', 'team_jenny_unavailable');
    const conversation = typeof sessionId === 'string' && sessionId !== '';
    if (conversation) {
      if (!conversations || conversations.allowed(deviceId, sessionId) !== true) return forbidden();
    } else {
      if (channelKind(channelId) === 'dm') return hostFailure('forbidden', 'team_jenny_not_in_dm');
      const refused = denial(deviceId, channelId);
      if (refused) return refused;
      const chat = store();
      if (chat?.channelHeader?.(channelId)?.archived === true) return hostFailure('forbidden', 'team_chat_archived');
      if (rootId !== null) {
        const root = chat?.getMessage?.(channelId, rootId);
        if (root?.ok !== true || !root.message || root.message.thread_root_id !== null) return hostFailure('invalid', 'team_catch_up_empty');
      }
    }
    const memberId = live.member_id;
    const key = `recap:${conversation ? sessionId : `${channelId}:${rootId ?? 'main'}`}:${memberId}`;
    if (busy(key, memberId)) return hostFailure('conflict', 'team_jenny_busy', '', true);
    const ticket = take({ memberId, deviceId, channelId, key });
    const catchUpId = `cu_${randomBytes(12).toString('base64url')}`;
    runRecap(ticket, { catchUpId, channelId: conversation ? null : channelId, rootId: conversation ? null : rootId,
      sessionId: conversation ? sessionId : null }).catch(() => { log('WARN', 'team_catch_up.crashed'); });
    return { ok: true, catch_up_id: catchUpId };
  }

  async function runRecap(ticket, { catchUpId, channelId, rootId, sessionId }) {
    const { deviceId, memberId } = ticket;
    const conversation = sessionId !== null;
    const where = conversation ? 'conversation' : channelKind(channelId);
    const bucket = conversation ? `session:${sessionId}` : chatBucket(channelId);
    const stream = streamer(CATCH_UP_EVENT, { catch_up_id: catchUpId, channel_id: channelId, session_id: sessionId,
      root_id: rootId, state: 'waiting', text: null, position: null, served_by: null, reason: null, scope: null },
    () => ({ audience: new Set([memberId]), bucket, ephemeral: true }));
    let writing = false; // one `writing` frame, sent with the first text
    const stillAllowed = conversation
      ? () => { if (conversations.allowed(deviceId, sessionId) !== true) throw fail('team_jenny_forbidden'); }
      : () => channelOpen(deviceId, channelId);
    await guarded({ ticket, stream, id: catchUpId, place: placeOf(channelId, sessionId), failed: (reason) => log('INFO', 'team_catch_up.failed', { where, reason }),
      work: async (signal, held) => {
        const stillOpen = () => { signal.throwIfAborted(); stillAllowed(); };
        stream.state({ state: 'waiting' });
        const settings = conversation ? null : settingsOf(channelId);
        const context = conversation ? await conversations.transcript(sessionId)
          : channelTranscript({ store: store(), channelId, rootId, speakers: speakers(channelId) });
        if (!context) throw fail('team_catch_up_empty');
        stillOpen();
        // Keyed by the conversation for a Project Chat: the serving filter is its readers.
        const route = await lease(held, stream, signal, { memberId, channelId: conversation ? sessionId : channelId,
          rootId: `recap_${catchUpId}`, audience: conversation ? () => conversations.audience(sessionId) : () => audience(channelId),
          ...(settings ? { model: settings.model } : {}) });
        const servedBy = held.handle.servedBy ?? null;
        stillOpen();
        const messages = [{ role: 'system', content: recapSystemText({ source: context.scope.source, facts: context.facts }) },
          { role: 'user', content: context.transcript }];
        const answer = await runModelRequest({ scheduler: route.scheduler, maxTokens: RECAP_MAX_TOKENS, lease: held.handle.lease, messages,
          tools: [], signal, effort: settings?.effort ?? null, onText: () => { if (!writing) { writing = true; stream.state({ state: 'writing', served_by: servedBy }); } } });
        if (!answer.ok) throw fail(answer.reason === 'cancelled' ? FAILED : answer.reason);
        const text = clipRecap(answer.text);
        if (!text) throw fail(FAILED);
        stillOpen();
        stream.state({ state: 'done', text, served_by: servedBy, scope: context.scope });
        log('INFO', 'team_catch_up.done', { where, messages: context.scope.messages });
      } });
  }

  // The member who asked ends their recap: its request is aborted, its lease given back and its last frame is `failed` with
  // `team_catch_up_cancelled`. The caller names the place its cancel was authorized on (`channelId`, or `sessionId` for a
  // Project Chat): another member's id, an unknown one, a finished recap and one of another place answer
  // { ok: true, cancelled: false }, so a right in one place never ends a recap of another.
  const placeOf = (channelId, sessionId) => (typeof sessionId === 'string' && sessionId !== '' ? `session:${sessionId}`
    : typeof channelId === 'string' && channelId !== '' ? `channel:${channelId}` : null);
  function cancelRecap({ live, catchUpId, channelId = null, sessionId = null }) {
    const held = recaps.get(catchUpId);
    const place = placeOf(channelId, sessionId);
    if (!held || place === null || held.place !== place || held.memberId !== live.member_id || held.controller.signal.aborted) return { ok: true, cancelled: false };
    held.controller.abort(fail('team_catch_up_cancelled'));
    return { ok: true, cancelled: true };
  }

  // Host stop: no new reply is admitted and every reply in flight is aborted (it posts nothing).
  function dispose() {
    disposed = true;
    for (const controller of controllers) controller.abort();
  }

  return Object.freeze({ admit, cancel, start, recap, cancelRecap, dispose, inFlight, mayAsk, offers });
}

module.exports = { STREAM_EVENT, channelJennyEnabled, createChannelJenny };
