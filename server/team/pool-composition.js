'use strict';

// The team pool composition (row 123, slice 4a-4; node protocol spec "4a-4 as
// built"). One per team boot, built only when the team config carries a `pool`
// block. It owns the pool scheduler, the loopback pool gateway, the per-boot key
// the host's own sidecar presents to that gateway, the sweep timer, the lane
// feed, the turn route the backend calls before each chat.send, and the engine
// route the team engine routes call for a request with no conversation (slice 4b).
//
// A turn route decides model availability for a turn that is already admitted
// and whose user message is already stored. Who may use the pool is the injected
// `mayUsePool(memberId, sessionId)` (owner decisions E6 and E37): asked before a
// lease is requested, again when a queued lease turns active, and for every live
// lease by `recheckLeases` whenever membership or roles change. Only an answer of
// `true` allows; a throw or any other answer refuses with role_forbidden. With project
// files on, the node's own owner is asked too (`mayReadConversation`): at every dispatch,
// so a node whose owner lost access is skipped, and by `recheckLeases` for a live lease.
//
// The scheduler's clock is monotonic by default: its timeouts compare two
// readings, and a wall clock stepped by the OS must not expire or prolong one.
//
// The per-boot key and every route token stay in this process's memory: never
// in a log line, an error, an environment variable, an argument or a file. Logs
// carry event names, ids, states, reasons and counts only.

const crypto = require('node:crypto');

const { ERROR_CODES } = require('../api-contract');
const { automaticModel } = require('./automatic-model');
const { createGpuWaitView } = require('./gpu-wait');
const { TEAM_POOL_CONTEXT_MAX, TEAM_POOL_CONTEXT_MIN } = require('../config');
const { isId } = require('./ids');
const { POOL_MODEL_ALIAS, createPoolGateway } = require('./pool-gateway');
const { safeLogger } = require('./safe-logger');
const { startSweeps } = require('./sweep-timer');
const { createPoolScheduler } = require('./scheduler');
const { isEligible } = require('./scheduler/selection');
const { normalizeAllowedNodes } = require('./scheduler/state');

const BOOT_KEY_BYTES = 32;
const SWEEP_INTERVAL_MS = 1_000;
// How long a queued lease waits for a slot before the turn fails (spec "Lane and queue").
const QUEUE_WAIT_MS = 120_000;
const LANE_LIMIT_MAX = 16;
// The member engine port's affinity value: 32 bytes as unpadded base64url.
const ENGINE_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const ENGINE_BUCKETS = 16;
const LEASE_TERMINAL = new Set(['released', 'failed', 'expired']);
const KIND_BY_CODE = new Map(Object.entries(ERROR_CODES).map(([kind, code]) => [code, kind]));

// Integer milliseconds that never step back with the wall clock.
const monotonicClock = () => Math.round(performance.now());

function poolError(kind, reason, { code = ERROR_CODES[kind] || ERROR_CODES.unavailable, retryable = false, message } = {}) {
  return Object.assign(new Error(message || reason), { kind, reason, code, retryable: retryable === true });
}

// A conversation whose allowed-node list names no node registered now.
const noAllowedNode = () => poolError('limit', 'allowed_nodes_unavailable', {
  message: 'None of the nodes this conversation may use is connected. Allow another node, or send again when one is back.',
});

const forbidden = () => poolError('forbidden', 'role_forbidden');

// JB-234 (row 123): no node whose member may read the conversation is connected (the rule holds with project files on or off).
const noReaderNode = () => poolError('limit', 'file_tools_no_reader_node', {
  message: 'Only a PC whose member can read this conversation may answer it, and none is connected. Send again when one is.',
});

// Row 223 Phase 3 (channel-jenny.js): no connected PC belongs to a member of the channel's audience.
const noAudienceNode = () => poolError('limit', 'channel_no_audience_node', {
  message: 'Only a PC whose member can read this channel may answer here, and none is connected. Ask again when one is.',
});

// Row 172: the conversation's own model, offered by no online PC now: said, never swapped for another model.
const conversationModelOffline = () => poolError('limit', 'conversation_model_offline', {
  message: "This conversation's model is not offered by any connected PC now. Pick another model or the team default, or send again when it is back.",
});

// Row 226 C3: a channel's own model, offered by no online PC now: said, never swapped for another model.
const channelModelOffline = () => poolError('limit', 'channel_model_offline', {
  message: 'The model picked for this channel is not offered by any connected PC now. Pick another model, or ask again when it is back.',
});

// Row 223 Phase 5: the project's default model, offered by no online PC now: said, never swapped for another model.
const projectModelOffline = () => poolError('limit', 'team_project_model_offline', {
  message: "This project's model is not offered by any connected PC now. Pick another model for this chat, or send again when it is back.",
});

// The owner's stored team model, offered by no online node now: said, never swapped for another model.
const teamModelNotOffered = () => poolError('limit', 'team_model_not_offered', {
  message: "The team's model is not offered by any connected PC now. Pick another model or Automatic, or send again when it is back.",
});

// A scheduler refusal keeps the scheduler's own reason and code; the kind is read back from the code.
function fromRefusal(refusal) {
  const error = refusal?.error || {};
  const code = typeof error.code === 'string' ? error.code : ERROR_CODES.unavailable;
  return poolError(KIND_BY_CODE.get(code) || 'unavailable', String(error.reason || 'team_pool_unavailable'),
    { code, retryable: error.retryable });
}

// The affinity bucket of an engine key: the first byte of its SHA-256 modulo 16, as
// one hex digit, or '-' without a key. A malformed key is refused.
function engineBucket(engineKey) {
  if (engineKey === undefined || engineKey === null) return '-';
  if (typeof engineKey !== 'string' || !ENGINE_KEY_PATTERN.test(engineKey)) throw poolError('invalid', 'engine_key_invalid');
  return (crypto.createHash('sha256').update(engineKey, 'utf8').digest()[0] % ENGINE_BUCKETS).toString(16);
}

// A test may lower a time limit, never raise it.
function lowerOnly(value, max, name) {
  if (value === undefined) return max;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new RangeError(`Pool ${name} must be an integer from 1 to ${max}.`);
  }
  return value;
}

function createPoolComposition({
  contextLength, clock = monotonicClock, randomBytes = crypto.randomBytes, logger, limits = {}, mayUsePool,
  nodesMustRead: mustRead = false, mayReadConversation = null, teamModel = () => null, createScheduler = createPoolScheduler, createGateway = createPoolGateway,
} = {}) {
  if (!Number.isSafeInteger(contextLength) || contextLength < TEAM_POOL_CONTEXT_MIN || contextLength > TEAM_POOL_CONTEXT_MAX) {
    throw new TypeError(`Pool composition requires a context length from ${TEAM_POOL_CONTEXT_MIN} to ${TEAM_POOL_CONTEXT_MAX}.`);
  }
  // Never "missing means allowed".
  if (typeof mayUsePool !== 'function') throw new TypeError('Pool composition requires a pool access function.');
  if (typeof teamModel !== 'function') throw new TypeError('Pool composition requires a team model reader.');
  // JB-234: a conversation's turn is served only by a node whose member may read it, with project file tools on or off:
  // the rule is on whenever the read check is given, and `nodesMustRead: true` without one is refused.
  if (mustRead === true && typeof mayReadConversation !== 'function') {
    throw new TypeError('Pool composition requires a conversation read check when nodes must read.');
  }
  const nodesMustRead = typeof mayReadConversation === 'function';
  const queueWaitMs = lowerOnly(limits.queueWaitMs, QUEUE_WAIT_MS, 'queue wait');
  const sweepIntervalMs = lowerOnly(limits.sweepIntervalMs, SWEEP_INTERVAL_MS, 'sweep interval');
  const say = safeLogger(logger);
  // The scheduler and gateway log lower-case levels; the host's logger takes upper case.
  const childLog = (level, event, fields) => say(String(level || 'info').toUpperCase(), event, fields);
  let bootKey = Buffer.from(randomBytes(BOOT_KEY_BYTES)).toString('base64url');
  // Live lease id -> { sessionId (null for the team engine and a channel), allowedNodes (null for any node), audience
  // (a channel's lease only: a function answering the Set of member ids who may read the channel, read now) }.
  // Bounded by the scheduler's own lease limits; an entry goes when its lease ends.
  const leaseSessions = new Map();
  const inAudience = (audience, memberId) => {
    try { const members = audience(); return members instanceof Set && members.has(memberId); } catch (_error) { return false; }
  };
  const mayRead = (memberId, sessionId) => {
    try { return mayReadConversation(memberId, sessionId) === true; } catch (_error) { return false; }
  };
  // Review H2: whether a node's owner may read the conversation a lease serves, asked of every free node at each
  // dispatch. A lease this composition has not recorded yet (it is being created) is covered by its allowed list.
  // Row 223 Phase 3: a channel's lease is served only by a node whose owner is in the channel's audience now, for
  // every channel kind and whether or not project files are on (the universal audience-bound GPU rule).
  function mayServe(lease, node) {
    const entry = leaseSessions.get(lease.lease_id);
    if (entry?.audience) return inAudience(entry.audience, node.member_id);
    return !entry || entry.sessionId === null || nodesMustRead !== true || mayRead(node.member_id, entry.sessionId);
  }
  const scheduler = createScheduler({ clock, randomBytes, logger: childLog, limits: limits.scheduler, mayServe });
  const gateway = createGateway({ scheduler, bootKey, clock, logger: childLog,
    limits: { ...limits.gateway, contextCap: contextLength } });
  const gpuWaitView = createGpuWaitView(scheduler, { now: clock }); // a conversation's wait, kept between scheduler changes

  const waiters = new Map(); // lease id -> settle(error | null)
  const recheckHooks = new Set(); // called after each recheckLeases (the team engine routes drop revoked requests)
  let state = 'new'; // new | starting | started | stopping | stopped
  let sweepTimer = null;
  let unsubscribe = null;
  let lanes = null;

  function feedLanes(onlineSlots) {
    if (!lanes) return;
    const limit = Math.min(Math.max(Number.isSafeInteger(onlineSlots) ? onlineSlots : 0, 1), LANE_LIMIT_MAX);
    const configured = lanes.snapshot().configured;
    const local = configured.local;
    if (local.runnable_turns === limit && local.inference_requests === limit) return;
    lanes.setLimits({ ...configured, local: { ...local, runnable_turns: limit, inference_requests: limit } });
    say('INFO', 'team.pool.lane_limits', { limit });
  }

  // The node ids registered now (online or not yet swept away), and whether a list names one.
  const registeredNodes = () => new Set(scheduler.listNodes().map((node) => node.node_id));
  const namesRegisteredNode = (list, registered) => list.some((nodeId) => registered.has(nodeId));

  // A waiting lease whose list no longer names a registered node fails now, not at its queue timeout.
  function failOrphanedWaiters() {
    if (waiters.size === 0) return;
    const registered = registeredNodes();
    for (const [leaseId, { allowedNodes }] of leaseSessions) {
      const settle = waiters.get(leaseId);
      if (settle && allowedNodes && !namesRegisteredNode(allowedNodes, registered)) settle(noAllowedNode());
    }
  }

  // Why a waiting lease ended. A lease with an allowed list that names no node registered now says so, in the words
  // of the list, even when the scheduler found no node for it first.
  function endedError(event, entry) {
    const reason = String(event.reason || 'team_pool_unavailable');
    if (reason === 'no_eligible_node' && entry?.allowedNodes && !namesRegisteredNode(entry.allowedNodes, registeredNodes())) {
      return noAllowedNode();
    }
    return poolError('unavailable', reason);
  }

  // The one scheduler listener of this module: lease waiters, the lane feed and the allowed-node lists.
  function onSchedulerChange(event) {
    if (event?.type === 'lease') {
      const entry = leaseSessions.get(event.lease_id);
      if (LEASE_TERMINAL.has(event.to)) leaseSessions.delete(event.lease_id);
      const settle = waiters.get(event.lease_id);
      if (!settle) return;
      if (event.to === 'active') settle(null);
      else if (LEASE_TERMINAL.has(event.to)) settle(endedError(event, entry));
    } else if (event?.type === 'nodes') {
      try { feedLanes(event.online_slots); } catch (_error) { say('WARN', 'team.pool.lane_feed_failed'); }
      try { failOrphanedWaiters(); } catch (_error) { say('WARN', 'team.pool.allowed_nodes_check_failed'); }
    }
  }

  async function start() {
    if (state !== 'new') throw poolError('unavailable', 'team_pool_unavailable');
    state = 'starting';
    try {
      unsubscribe = scheduler.onChange(onSchedulerChange);
      const port = await gateway.start();
      if (state !== 'starting') throw poolError('unavailable', 'team_pool_unavailable');
      sweepTimer = startSweeps({ tasks: [['team.pool.sweep_failed', () => scheduler.sweep(clock())]],
        intervalMs: sweepIntervalMs, immediate: false, warn: (event) => say('WARN', event) });
      state = 'started';
      say('INFO', 'team.pool.started', { context_length: contextLength });
      // `pool`: this process's own gateway, on a new port at every start (session-runtime-provider-route.js).
      return { modelEndpoint: { engine: 'openai-compatible', model: POOL_MODEL_ALIAS, apiUrl: `http://127.0.0.1:${port}/v1`, pool: true } };
    } catch (error) {
      say('ERROR', 'team.pool.start_failed');
      await stop();
      throw error?.reason ? error : poolError('unavailable', 'team_pool_unavailable');
    }
  }

  // Binds the lane feed once the backend exists; a missing lane object refuses the pool.
  function bindRuntime({ lanes: candidate } = {}) {
    if (state !== 'started' || !candidate || typeof candidate.setLimits !== 'function'
      || typeof candidate.snapshot !== 'function') {
      throw poolError('unavailable', 'team_pool_unavailable');
    }
    lanes = candidate;
    try {
      feedLanes(scheduler.poolSummary().online_slots);
    } catch (_error) {
      // A lane object whose snapshot is not the runtime's shape refuses the pool, like a missing one.
      lanes = null;
      throw poolError('unavailable', 'team_pool_unavailable');
    }
  }

  // The conversation's saved allowed-node list, checked before the scheduler sees it: the
  // scheduler's own rule, then at least one listed node registered now.
  function allowedNodesFor(value) {
    if (value === undefined || value === null) return null;
    const list = normalizeAllowedNodes(value, scheduler.limits);
    if (!list) throw poolError('invalid', 'allowed_nodes_invalid');
    if (!namesRegisteredNode(list, registeredNodes())) throw noAllowedNode();
    return list;
  }

  // The lease's model, never the alias: the conversation's own; else the owner's stored team
  // model (read live from the store, each lease) when the pool offers it now, and a stored model
  // nobody offers is refused; else Automatic, by the GPU list's own chooser and views; else the
  // pool's only model. Both routes (turn and team engine) resolve here. Row 172: a conversation's own model (the turn
  // route) must be offered now; the team engine route leaves an unoffered model to the scheduler.
  // Row 223 Phase 5: a conversation with no model of its own takes its project's default model (`projectModel`, bound by
  // the collab host) before the team's. Row 226: a channel's own model (`channel`) must be offered now, like a conversation's.
  function leaseModel(model, { conversation = false, sessionId = null, channel = false } = {}) {
    // The models any online PC advertises, a paused one too: a model whose PC is only paused is refused by the
    // scheduler as no_eligible_node, not said to be missing. (The pool summary leaves paused PCs out.)
    const models = [...new Set(scheduler.listNodes().filter((node) => node.online)
      .flatMap((node) => node.models.map((entry) => entry.id)))].sort();
    if (typeof model === 'string' && model.trim() && model !== POOL_MODEL_ALIAS) {
      if ((conversation || channel) && !models.includes(model)) throw channel ? channelModelOffline() : conversationModelOffline();
      return model;
    }
    const project = conversation ? projectModelOf(sessionId) : null;
    if (project) {
      if (models.includes(project)) return project;
      throw projectModelOffline();
    }
    const stored = teamModel();
    if (typeof stored === 'string' && stored) {
      if (models.includes(stored)) return stored;
      throw teamModelNotOffered();
    }
    const automatic = automaticModel(scheduler.listNodes());
    if (automatic) return automatic;
    if (models.length === 1) return models[0];
    throw poolError('limit', 'model_not_in_pool');
  }

  // `timeoutMs` null: no wait of its own; the scheduler's sweep ends a queued lease (queue_timeout).
  function waitForActive(leaseId, signal, timeoutMs) {
    return new Promise((resolve, reject) => {
      let timer = null;
      const onAbort = () => settle(poolError('conflict', 'cancelled'));
      function settle(error) {
        if (!waiters.has(leaseId)) return;
        waiters.delete(leaseId);
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        if (error) reject(error); else resolve();
      }
      waiters.set(leaseId, settle);
      if (timeoutMs !== null) {
        timer = setTimeout(() => settle(poolError('unavailable', 'queue_timeout', { retryable: true })), timeoutMs);
        timer.unref?.();
      }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      if (signal?.aborted) { onAbort(); return; }
      const lease = scheduler.getLease(leaseId);
      if (!lease) settle(poolError('unavailable', 'team_pool_unavailable'));
      else if (lease.state === 'active') settle(null);
      else if (LEASE_TERMINAL.has(lease.state)) settle(poolError('unavailable', String(lease.reason || 'team_pool_unavailable')));
    });
  }

  // `sessionId` names a conversation's turn; null is the team engine (no conversation).
  function allowed(memberId, sessionId) {
    try { return mayUsePool(memberId, sessionId) === true; } catch (_error) { return false; }
  }

  // Row 123 (review finding 1) and JB-234: the whole prompt (transcript, Project Brief, Decisions) goes to the node, and with
  // project files on a tool result can carry a file back. So a conversation's turn is served only by a node whose member
  // may read that conversation (and so its project); the saved list narrows it further.
  function readersOnly(savedList, sessionId) {
    if (nodesMustRead !== true || (savedList !== undefined && savedList !== null && !Array.isArray(savedList))) return savedList;
    const readers = scheduler.listNodes().filter((node) => mayRead(node.member_id, sessionId)).map((node) => node.node_id);
    const list = Array.isArray(savedList) ? savedList.filter((id) => readers.includes(id)) : readers;
    if (list.length === 0) throw noReaderNode();
    return list;
  }

  // Row 223 Phase 3: the registered nodes whose owner is in a channel's audience now; none refuses at once.
  function audienceNodes(audience) {
    const list = scheduler.listNodes().filter((node) => inAudience(audience, node.member_id)).map((node) => node.node_id);
    if (list.length === 0) throw noAudienceNode();
    return list;
  }

  // Row 226 C4: a channel lease's audience nodes; `node`: that one only; `idleOnly`: online, unpaused, running nothing.
  function channelNodes(audience, node, idleOnly) {
    const [nodes, named] = [audienceNodes(audience), node !== null && node !== undefined];
    if (named && !nodes.includes(node)) throw noAudienceNode();
    const idle = idleOnly === true ? new Set(scheduler.listNodes().filter((view) => view.online && !view.paused && view.busy_slots === 0).map((view) => view.node_id)) : null;
    const list = (named ? [node] : nodes).filter((nodeId) => !idle || idle.has(nodeId));
    if (list.length === 0) throw poolError('unavailable', 'pool_busy', { retryable: true });
    return list;
  }

  // True when this call ended the lease.
  function cancelQuietly(leaseId) {
    const lease = scheduler.getLease(leaseId);
    if (!lease || LEASE_TERMINAL.has(lease.state)) return false;
    const cancelled = scheduler.cancelLease(leaseId, { reason: 'cancelled' });
    if (!cancelled.ok) say('WARN', 'team.pool.cancel_refused', { lease_id: leaseId, reason: cancelled.error.reason });
    return cancelled.ok === true;
  }

  function releaser(leaseId) {
    let done = false;
    return ({ ok = false } = {}) => {
      if (done) return;
      done = true;
      try {
        const lease = scheduler.getLease(leaseId);
        if (!lease || LEASE_TERMINAL.has(lease.state)) return;
        if (ok === true) {
          const released = scheduler.releaseLease(leaseId);
          if (released.ok || released.error.reason !== 'lease_busy') return;
        }
        cancelQuietly(leaseId);
      } catch (_error) {
        say('WARN', 'team.pool.release_failed', { lease_id: leaseId });
      }
    };
  }

  // The shared head of both routes: the member, access and pool checks, the lease's
  // model, the lease request and its wait. `conversationKey()` is called after those
  // checks (it may refuse); `timeoutMs` null leaves the wait to the scheduler's sweep;
  // `onQueued(lease)` runs once with the queued lease's view, before the wait. A
  // queued lease that turns active is checked again before anything uses it.
  async function leaseFor({
    memberId, sessionId, model, wantsVision, allowedNodes: savedList, signal, conversationKey, timeoutMs, onQueued,
    wait = true, audience = null, channel = false, node = null, idleOnly = false,
  }) {
    if (!isId('member', memberId)) throw poolError('forbidden', 'member_author_required');
    if (state !== 'started') throw poolError('unavailable', 'team_pool_unavailable');
    if (!allowed(memberId, sessionId)) throw forbidden();
    const leaseModelId = leaseModel(model, { conversation: sessionId !== null, sessionId, channel });
    const allowedNodes = allowedNodesFor(audience ? channelNodes(audience, node, idleOnly)
      : sessionId === null ? savedList : readersOnly(savedList, sessionId));
    if (signal?.aborted) throw poolError('conflict', 'cancelled');
    const want = { conversationKey: conversationKey(), memberId, model: leaseModelId, wantsVision: wantsVision === true, allowedNodes };
    let requested = scheduler.requestLease(want);
    // A PC that failed this conversation is passed over for a while. With no other to serve it, a person asking again is the retry.
    if (wait && requested.error?.reason === 'no_eligible_node') requested = scheduler.requestLease({ ...want, retryAnyway: true });
    if (!requested.ok) throw fromRefusal(requested);
    const leaseId = requested.lease.lease_id; leaseSessions.set(leaseId, { sessionId, allowedNodes, ...(audience ? { audience } : {}) });
    if (requested.lease.state !== 'active') await waitQueued(requested.lease, { memberId, sessionId, signal, timeoutMs, onQueued, wait });
    return leaseId;
  }

  // A lease that was not active at once. `wait` false (a background caller that must never queue, such as the
  // conversation title) ends it now and refuses pool_busy; otherwise it waits, and is checked again when it turns active.
  async function waitQueued(lease, { memberId, sessionId, signal, timeoutMs, onQueued, wait }) {
    const leaseId = lease.lease_id;
    if (wait === false) {
      cancelQuietly(leaseId);
      throw poolError('unavailable', 'pool_busy', { retryable: true });
    }
    if (onQueued) {
      try { onQueued(lease); } catch (_error) { say('WARN', 'team.pool.on_queued_failed'); }
    }
    try { await waitForActive(leaseId, signal, timeoutMs); } catch (error) { cancelQuietly(leaseId); throw error; }
    if (!allowed(memberId, sessionId)) { cancelQuietly(leaseId); throw forbidden(); }
  }

  // `projectId` is the turn's filesystem binding, not its team project; the access
  // function resolves the conversation's project itself. `allowedNodes` is the
  // conversation's saved list (null or absent: any node). `wait: false` refuses a busy pool with pool_busy
  // instead of queueing (the conversation's automatic title; it never waits for a slot).
  async function acquire({ sessionId, projectId, memberId, model, wantsVision, allowedNodes, signal, wait } = {}) {
    const leaseId = await leaseFor({ memberId, model, wantsVision, allowedNodes, signal, timeoutMs: queueWaitMs, wait,
      sessionId: typeof sessionId === 'string' ? sessionId : '',
      conversationKey: () => `conv:${typeof projectId === 'string' && projectId ? projectId : '-'}:${sessionId}` });
    const lease = scheduler.getLease(leaseId);
    const info = lease?.model_info || null;
    const taken = scheduler.takeRouteToken(leaseId);
    if (!taken.ok) {
      cancelQuietly(leaseId);
      throw fromRefusal(taken);
    }
    // The leased model, so the turn is sized for it (slice 4f): not a secret, unlike the token.
    const leased = info ? { id: info.id, context_length: info.context_length ?? null } : null;
    // Row 174: the member whose computer serves the lease, for the team block's readers (not a secret either).
    const servedBy = scheduler.listNodes().find((node) => node.node_id === lease?.node_id)?.member_id ?? null;
    return { token: taken.token, release: releaser(leaseId), model: leased, servedBy };
  }

  // The team engine's lease (slice 4b): no conversation, with the scheduler's own
  // queue wait (10 minutes, spec N10). The member port's affinity value is folded
  // into one of 16 buckets, so a member holds at most 16 affinity keys and the raw
  // value leaves this function nowhere. Resolves the active lease's view and its
  // once-only releaser; no route token is taken.
  async function acquireEngine({ memberId, engineKey, model, wantsVision, signal, onQueued } = {}) {
    const leaseId = await leaseFor({ memberId, sessionId: null, model, wantsVision, signal, timeoutMs: null, onQueued,
      conversationKey: () => `engine:${memberId}:${engineBucket(engineKey)}` });
    return { lease: scheduler.getLease(leaseId), release: releaser(leaseId) };
  }

  // Row 223 Phase 3: an @Jenny reply in a channel (channel-jenny.js). `audience()` answers the Set of member ids who
  // may read the channel, asked at the lease request, at every dispatch (mayServe) and at every recheck: only their
  // PCs serve it. The asker must be allowed the pool (the team-level check, `mayUsePool(member, null)`); the
  // coordinator checks their channel rows itself. Queued like a conversation's turn (QUEUE_WAIT_MS). Resolves the
  // active lease's view, its once-only releaser and the member whose PC serves it. Row 226: `model` is the channel's own
  // ('' for the team default), `node` the one PC that may serve; `idleOnly` takes only an idle PC and never queues.
  async function acquireChannel({ memberId, channelId, rootId, audience, signal, onQueued, model = '', node = null, idleOnly = false } = {}) {
    if (typeof audience !== 'function') throw poolError('invalid', 'channel_audience_required');
    const leaseId = await leaseFor({ memberId, sessionId: null, model, wantsVision: false, signal, channel: true, node, idleOnly,
      wait: idleOnly !== true, timeoutMs: queueWaitMs, onQueued, audience, conversationKey: () => `chan:${channelId}:${rootId}` });
    const lease = scheduler.getLease(leaseId);
    const servedBy = scheduler.listNodes().find((node) => node.node_id === lease?.node_id)?.member_id ?? null;
    return { lease, release: releaser(leaseId), servedBy };
  }

  // Asks the access function again for every queued and active lease, with the
  // lease's member and the session it was requested for (null for a lease this
  // composition did not issue: the team-level check). The revoke fan-out calls it
  // on every membership or role change. Refused leases end: queued ones first,
  // across all members, so a freed slot never goes to a refused lease, then active
  // ones (`cancelLease` cancels a running job). A queued waiter rejects
  // role_forbidden. Each cancel is guarded on its own. With project files on, an active lease whose serving
  // node's owner may no longer read its conversation ends too, and a queued lease no node may serve now fails
  // as no_eligible_node (review H2). Returns how many ended.
  function recheckLeases() {
    if (state !== 'started') return 0;
    const sessionOf = (leaseId) => (leaseSessions.has(leaseId) ? leaseSessions.get(leaseId).sessionId : null);
    const nodeOwner = new Map(scheduler.listNodes().map((node) => [node.node_id, node.member_id]));
    const audienceOf = (leaseId) => leaseSessions.get(leaseId)?.audience ?? null;
    const channelLost = (lease) => lease.state === 'active' && audienceOf(lease.lease_id) !== null
      && nodeOwner.has(lease.node_id) && !inAudience(audienceOf(lease.lease_id), nodeOwner.get(lease.node_id));
    const nodeLostAccess = (lease) => channelLost(lease) || (nodesMustRead === true && lease.state === 'active'
      && sessionOf(lease.lease_id) !== null && nodeOwner.has(lease.node_id)
      && !mayRead(nodeOwner.get(lease.node_id), sessionOf(lease.lease_id)));
    const refused = scheduler.listLeases().filter((lease) => (lease.state === 'queued' || lease.state === 'active')
      && (!allowed(lease.member_id, sessionOf(lease.lease_id)) || nodeLostAccess(lease)));
    let ended = 0;
    let failed = 0;
    for (const wanted of ['queued', 'active']) {
      for (const lease of refused.filter((entry) => entry.state === wanted)) {
        try {
          waiters.get(lease.lease_id)?.(forbidden());
          if (cancelQuietly(lease.lease_id)) ended += 1;
        } catch (_error) {
          failed += 1;
        }
      }
    }
    if (nodesMustRead === true || [...leaseSessions.values()].some((entry) => entry.audience)) ended += dispatchAgain();
    if (failed > 0) say('WARN', 'team.pool.recheck_failed', { failed });
    if (ended > 0) say('INFO', 'team.pool.leases_rechecked', { ended });
    for (const hook of [...recheckHooks]) {
      try { hook(); } catch (_error) { say('WARN', 'team.pool.recheck_hook_failed'); }
    }
    return ended;
  }

  // Lets the scheduler dispatch again after who may read what changed; the queued leases it fails because
  // no node may serve them now are counted.
  function dispatchAgain() {
    if (typeof scheduler.rebalance !== 'function') return 0;
    const queued = scheduler.listLeases().filter((lease) => lease.state === 'queued').map((lease) => lease.lease_id);
    try { scheduler.rebalance(); } catch (_error) { say('WARN', 'team.pool.rebalance_failed'); return 0; }
    return queued.filter((id) => scheduler.getLease(id)?.reason === 'no_eligible_node').length;
  }

  // `listener()` runs after every recheckLeases that ran (not when the pool is not started). Returns its remover.
  function onRecheck(listener) {
    if (typeof listener !== 'function') throw new TypeError('onRecheck needs a function.');
    recheckHooks.add(listener);
    return () => { recheckHooks.delete(listener); };
  }

  // Idempotent: every queued and active lease is cancelled, every waiter rejected, nothing left.
  async function stop() {
    if (state === 'stopped' || state === 'stopping') return;
    state = 'stopping';
    clearInterval(sweepTimer);
    sweepTimer = null;
    for (const settle of [...waiters.values()]) settle(poolError('unavailable', 'cancelled'));
    for (const lease of scheduler.listLeases()) {
      if (lease.state === 'queued' || lease.state === 'active') {
        try { scheduler.cancelLease(lease.lease_id, { reason: 'cancelled' }); } catch (_error) { /* stop goes on */ }
      }
    }
    try { unsubscribe?.(); } catch (_error) { /* stop goes on */ }
    unsubscribe = null;
    gpuWaitView.dispose();
    recheckHooks.clear();
    lanes = null;
    try { await gateway.stop(); } catch (_error) { say('WARN', 'team.pool.gateway_stop_failed'); }
    leaseSessions.clear();
    bootKey = null;
    state = 'stopped';
  }

  // Row 223 Phase 5: the project default model reader (server/team/team-parked.js binds it); any failure reads as none.
  let projectModel = () => null;
  function projectModelOf(sessionId) {
    try { const value = projectModel(sessionId); return typeof value === 'string' && value ? value : null; } catch { return null; }
  }
  function bindProjectModel(reader) { projectModel = typeof reader === 'function' ? reader : () => null; }

  // Row 223 Phase 5: whether a conversation's turn could get a GPU now, by `acquire`'s own checks (the member, pool access,
  // the lease's model, the reader rule and the saved node list, and a node that may serve it, busy slots aside). Reads
  // only: nothing is queued. A waiting approval's Allow is kept as ready_waiting_gpu while this answers false.
  function eligible({ sessionId, memberId, model, allowedNodes } = {}) {
    try {
      if (!isId('member', memberId) || state !== 'started' || !allowed(memberId, sessionId)) return false;
      const leaseModelId = leaseModel(model, { conversation: true, sessionId });
      const nodes = allowedNodesFor(readersOnly(allowedNodes ?? null, sessionId));
      // The reader rule is already in `nodes` (the scheduler's own permit for a conversation lease).
      return scheduler.listNodes().some((node) => isEligible(node, { model: leaseModelId, wantsVision: false, allowedNodes: nodes },
        { ignoreSlots: true }));
    } catch (_error) {
      return false;
    }
  }

  // `leases`: the live leases whose session this composition remembers.
  function resources() {
    const held = gateway.resources();
    return { listening: held.listening, sockets: held.sockets,
      timers: held.timers + (sweepTimer ? 1 : 0) + waiters.size, waiters: waiters.size, leases: leaseSessions.size };
  }

  return Object.freeze({
    start, stop, bindRuntime, bindProjectModel, resources, scheduler, recheckLeases, onRecheck,
    // The per-boot key, for the sidecar's initialize secrets only; null after stop.
    modelCredential: () => bootKey,
    // Row 172: the model ids offered now, which a conversation may pick (server/team-conversation-preferences.js).
    // Row 223: where a conversation's turn waits for a GPU now (gpu-wait.js), for its snapshot.
    turnRoute: Object.freeze({ acquire, offeredModels: () => scheduler.poolSummary().models.map((entry) => entry.id),
      waitOf: gpuWaitView.waitOf, eligible }),
    engineRoute: Object.freeze({ acquire: acquireEngine }),
    channelRoute: Object.freeze({ acquire: acquireChannel }),
  });
}

module.exports = { ENGINE_KEY_PATTERN, createPoolComposition };
