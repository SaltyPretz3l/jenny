'use strict';

// The Team conversation proxy of Desktop Remote Control (row 229 R4.1). A paired
// phone reads and writes the conversations of the teams Desktop has joined
// THROUGH Desktop's own team service: the phone never talks to a team host and
// never holds a team key. Desktop's role on the team, enforced by the host,
// decides what is allowed; this module adds no authority.
//
// - Every call to the team service goes through `call`, which refuses a method
//   outside ALLOWED_TEAM_METHODS (remote-team-methods.js). What a phone with
//   Full control adds goes through `door.callFull` and a closed list of its own.
// - Every answer is rebuilt field by field into a fresh object with bounded
//   strings; a team answer is data and is never spread into a phone answer.
// - A conversation a phone opens holds one of Desktop's viewer slots; the slot
//   is released when the last phone leaves, is revoked or the runtime stops.
// - "Know" facts (own role, project roles, names, ids) come from reads already
//   made and are used to refuse early (deny only); the host still decides.
const { remoteError, isRemoteError } = require('./remote-errors');
const { ALLOWED_TEAM_METHODS, FULL_TEAM_METHODS, mapFullFailure } = require('./remote-team-methods');
const {
  TEAM_ROLES, PROJECT_ROLES, JENNY_TOKEN, ids, isRecord, list, count, token, line, body, channelKind, projectOfChannel,
  mapFailure, askWire, conversationRow, publicRow, channelMessage, projectSnapshot, allowRefusal, refusalError,
  threadRows, threadView,
} = require('./remote-team-projection');

const CACHE_TTL_MS = 30 * 1000;
const MIN_REFRESH_MS = 2 * 1000;
const CACHE_MAX = 96;
const SESSION_MAP_MAX = 1024;
const SLOTS_PER_DEVICE = 4;
const INBOX_MAX = 50;
const GUIDANCE_MAX_CHARS = 800;
function createRemoteTeamProxy({ getService = () => null, isForceLocal = () => false, now = Date.now } = {}) {
  const cache = new Map();
  const sessionProjects = new Map();
  const slots = new Map(); // `team\nsession` -> Set of device ids
  const owned = new Map(); // device id -> Set of slot keys, oldest first
  const closing = new Set();

  // ---- the one door to the team service ------------------------------------------------------

  function service() {
    try {
      const found = getService();
      return found && typeof found.handle === 'function' ? found : null;
    } catch {
      return null;
    }
  }

  function assertAvailable() {
    let held;
    try { held = isForceLocal() === true; } catch { held = false; }
    if (held) throw remoteError('force_local');
    if (!service()) throw remoteError('team_unavailable');
  }

  const through = (allowed, failure) => async (method, payload) => {
    if (!allowed.has(method)) throw new TypeError('team_method_not_allowed');
    assertAvailable();
    let answer;
    try {
      // Remote Control holds conversations apart from Desktop's own window (JB-004).
      answer = await service().handle(method, payload, { holder: 'remote' });
    } catch {
      throw remoteError('team_unavailable');
    }
    if (failure === null && isRecord(answer)) return answer;
    if (!isRecord(answer) || answer.ok !== true) throw failure ? failure(answer) : remoteError('team_unavailable');
    return answer;
  };
  const call = through(ALLOWED_TEAM_METHODS, (answer) => mapFailure(answer && answer.error));
  // The same door, but a refusal is answered as said (for the caller that reads its reason).
  const send = through(ALLOWED_TEAM_METHODS, null);

  const op = (fn) => async (actor, params) => {
    assertAvailable();
    try {
      return await fn(actor, params);
    } catch (err) {
      throw isRemoteError(err) ? err : remoteError('not_reachable', 'team_error');
    }
  };

  // ---- remembered reads ----------------------------------------------------------------------

  function remember(key, value) {
    cache.delete(key);
    cache.set(key, { at: now(), value });
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return value;
  }

  function recall(key, { any = false, within = CACHE_TTL_MS } = {}) {
    const hit = cache.get(key);
    return hit && (any || now() - hit.at < within) ? hit.value : null;
  }

  const forget = (kind, teamId) => cache.delete(`${kind}\n${teamId}`);

  function noteSession(teamId, sessionId, projectId) {
    if (!sessionId || !projectId) return;
    const key = `${teamId}\n${sessionId}`;
    sessionProjects.delete(key);
    sessionProjects.set(key, projectId);
    while (sessionProjects.size > SESSION_MAP_MAX) sessionProjects.delete(sessionProjects.keys().next().value);
  }

  // The joined teams, from `status`, as { team_id, name, state, role, member_id } rows.
  function ingestStatus(rows) {
    const known = new Map();
    for (const row of list(rows, 16)) {
      const teamId = isRecord(row) ? ids.team(row.team_id) : '';
      const state = isRecord(row) ? token(row.state) : '';
      if (!teamId || state === 'deleted') continue;
      known.set(teamId, {
        team_id: teamId,
        name: line(row.team_name, 80),
        state,
        role: TEAM_ROLES.has(row.role) ? row.role : '',
        member_id: ids.member(row.member_id),
      });
    }
    return remember('status', known);
  }

  async function identities(force = false) {
    const hit = force ? null : recall('status');
    return hit || ingestStatus((await call('status', {})).teams);
  }

  const identityOf = async (teamId) => (await identities().catch(() => null))?.get(teamId) || null;

  async function overviewOf(teamId, force = false) {
    const key = `overview\n${teamId}`;
    const hit = force ? null : recall(key);
    if (hit) return hit;
    const answer = await call('chatOverview', { team_id: teamId });
    const members = new Map();
    let host = '';
    for (const row of list(answer.members, 64)) {
      const id = isRecord(row) ? ids.member(row.member_id) : '';
      if (id) members.set(id, line(row.display_name, 80));
      if (id && row.role === 'owner' && !host) host = line(row.display_name, 80);
    }
    const channels = [];
    for (const row of list(answer.channels, 400)) {
      const channelId = isRecord(row) ? ids.channel(row.channel_id) : '';
      const kind = channelKind(channelId);
      if (!kind) continue;
      channels.push({
        channel_id: channelId,
        kind,
        name: line(row.name, 160),
        archived: row.archived === true,
        unread: count(row.unread),
        mention: row.mention === true,
        project_id: kind === 'project_sub' ? ids.project(row.project_id) : projectOfChannel(channelId),
        participants: list(row.participants, 8).map(ids.member).filter(Boolean),
      });
    }
    return remember(key, { members, channels, host });
  }

  async function projectsOf(teamId, force = false) {
    const key = `projects\n${teamId}`;
    const hit = force ? null : recall(key);
    if (hit) return hit;
    const answer = await call('projectList', { team_id: teamId });
    const projects = list(answer.projects, 128).map((row) => ({
      project_id: isRecord(row) ? ids.project(row.id) : '',
      name: line(row?.name, 80),
      role: PROJECT_ROLES.has(row?.role) ? row.role : '',
    })).filter((row) => row.project_id);
    const activity = isRecord(answer.activity) ? answer.activity : {};
    const conversations = list(answer.conversations, 500).map((row) => conversationRow(row, activity, '')).filter(Boolean);
    for (const row of conversations) noteSession(teamId, row.session_id, row.project_id);
    return remember(key, { projects, conversations });
  }

  const namesOf = async (teamId) => (recall(`overview\n${teamId}`, { any: true })
    || await overviewOf(teamId).catch(() => null))?.members || new Map();

  // ---- refusals from known facts (deny only) -------------------------------------------------

  function knownProjectRole(teamId, projectId) {
    const view = recall(`projects\n${teamId}`);
    return view?.projects.find((row) => row.project_id === projectId)?.role || '';
  }

  function assertMayWrite(teamId, projectId) {
    const own = recall('status')?.get(teamId);
    const reader = (own && own.role === 'read_only') || (projectId && knownProjectRole(teamId, projectId) === 'reader');
    if (reader) throw remoteError('desktop_only', 'team_read_only');
  }

  // ---- projections ---------------------------------------------------------------------------

  function teamView(identity) {
    const overview = recall(`overview\n${identity.team_id}`, { any: true });
    const projects = recall(`projects\n${identity.team_id}`, { any: true });
    return {
      team_id: identity.team_id,
      name: identity.name,
      state: identity.state,
      role: identity.role,
      can_write: identity.role === 'owner' || identity.role === 'member',
      unread_count: overview ? overview.channels.filter((c) => !c.archived).reduce((sum, c) => sum + c.unread, 0) : 0,
      waiting_count: projects ? projects.conversations.reduce((sum, c) => sum + c.waiting_approvals + c.waiting_questions, 0) : 0,
      // This PC's own member id (a DM is named by the others) and the owner's display name ("Hosted by ...").
      member_id: identity.member_id || '',
      host_name: overview ? overview.host || '' : '',
    };
  }

  // ---- viewer slots --------------------------------------------------------------------------

  const slotKey = (teamId, sessionId) => `${teamId}\n${sessionId}`;
  const holds = (deviceId, teamId, sessionId) => slots.get(slotKey(teamId, sessionId))?.has(deviceId) === true;

  function release(deviceId, key) {
    const mine = owned.get(deviceId);
    if (mine) { mine.delete(key); if (mine.size === 0) owned.delete(deviceId); }
    const holders = slots.get(key);
    if (!holders || !holders.delete(deviceId) || holders.size > 0) return;
    slots.delete(key);
    closeHost(key);
  }

  // Closing is best effort: a stopped service or Force local has closed it already.
  function closeHost(key) {
    const [teamId, sessionId] = key.split('\n');
    const pending = call('conversationClose', { team_id: teamId, session_id: sessionId }).catch(() => {});
    closing.add(pending);
    void pending.finally(() => closing.delete(pending));
  }

  function takeSlot(deviceId, teamId, sessionId) {
    const key = slotKey(teamId, sessionId);
    if (!slots.has(key)) slots.set(key, new Set());
    slots.get(key).add(deviceId);
    const mine = owned.get(deviceId) || new Set();
    mine.delete(key);
    mine.add(key);
    owned.set(deviceId, mine);
    while (mine.size > SLOTS_PER_DEVICE) release(deviceId, mine.values().next().value);
  }

  function closeDevice(deviceId) {
    for (const key of [...(owned.get(deviceId) || [])]) release(deviceId, key);
  }

  function closeAll() {
    for (const deviceId of [...owned.keys()]) closeDevice(deviceId);
  }

  // Desktop (or the host) ended a conversation: forget it without closing again.
  function forgetSlot(teamId, sessionId) {
    const key = slotKey(teamId, sessionId);
    for (const deviceId of slots.get(key) || []) owned.get(deviceId)?.delete(key);
    slots.delete(key);
  }

  // ---- operations ----------------------------------------------------------------------------

  async function teamList() {
    const known = await identities(true);
    const teams = [];
    for (const identity of known.values()) {
      if (identity.state === 'online') {
        await overviewOf(identity.team_id, true).catch(() => null);
        await projectsOf(identity.team_id, true).catch(() => null);
      }
      teams.push(teamView(identity));
    }
    return { teams };
  }

  async function channelsList(_actor, params) {
    const overview = await overviewOf(params.team_id, true);
    const projects = recall(`projects\n${params.team_id}`, { any: true });
    const projectName = (id) => projects?.projects.find((row) => row.project_id === id)?.name || '';
    const nameOfMember = (id) => overview.members.get(id) || '';
    const live = overview.channels.filter((row) => !row.archived);
    return {
      channels: live.filter((row) => row.kind !== 'dm').map((row) => {
        const out = {
          channel_id: row.channel_id,
          kind: row.kind,
          name: row.name || (row.kind === 'project' ? projectName(row.project_id) : ''),
          unread: row.unread,
          mention: row.mention,
        };
        if (row.project_id) out.project_id = row.project_id;
        return out;
      }),
      dms: live.filter((row) => row.kind === 'dm').map((row) => ({
        channel_id: row.channel_id,
        participants: row.participants.map((id) => ({ member_id: id, display_name: nameOfMember(id) })),
        unread: row.unread,
      })),
      members: [...overview.members].map(([id, name]) => ({ member_id: id, display_name: name })),
    };
  }

  async function channelMessages(_actor, params) {
    const thread = params.root_id !== undefined;
    if (thread && params.before_seq !== undefined) throw remoteError('invalid_request', 'bad_params');
    const payload = { team_id: params.team_id, channel_id: params.channel_id };
    if (thread) payload.root_id = params.root_id;
    if (params.before_seq !== undefined) payload.before_seq = params.before_seq;
    if (params.limit !== undefined) payload.limit = params.limit;
    const answer = await call(thread ? 'chatThread' : 'chatHistory', payload);
    const names = await namesOf(params.team_id);
    const ctx = { names, me: (await identityOf(params.team_id))?.member_id || '' };
    const out = {
      messages: list(thread ? answer.replies : answer.messages, 100).map((row) => channelMessage(row, ctx)).filter(Boolean),
      has_more: answer.has_more === true,
    };
    const root = thread ? channelMessage(answer.root, ctx) : null;
    if (root) out.root = root;
    return out;
  }

  async function channelPost(_actor, params) {
    const kind = channelKind(params.channel_id);
    let text = params.text;
    if (kind === 'dm') {
      // Jenny is not available in direct messages: her word stays plain text and her token is refused.
      if (text.includes(JENNY_TOKEN)) throw remoteError('invalid_request', 'jenny_not_in_dm');
    } else {
      text = askWire(text);
    }
    assertMayWrite(params.team_id, projectOfChannel(params.channel_id));
    const payload = { team_id: params.team_id, channel_id: params.channel_id, text };
    if (params.thread_root_id !== undefined) payload.thread_root_id = params.thread_root_id;
    const answer = await call('chatPost', payload);
    const entryId = ids.entry(answer.entry_id);
    if (!entryId) throw remoteError('not_reachable', 'team_error');
    return { queued: true, entry_id: entryId };
  }

  async function channelReact(_actor, params) {
    assertMayWrite(params.team_id, projectOfChannel(params.channel_id));
    const answer = await call('chatReact', {
      team_id: params.team_id, channel_id: params.channel_id, message_id: params.message_id, emoji: params.emoji, on: params.on,
    });
    return { rev: Number.isSafeInteger(answer.rev) && answer.rev >= 0 ? answer.rev : 0 };
  }

  async function dmOpen(_actor, params) {
    assertMayWrite(params.team_id, '');
    const answer = await call('chatDmOpen', { team_id: params.team_id, member_ids: [...params.member_ids] });
    const channelId = ids.channel(answer.channel_id);
    if (channelKind(channelId) !== 'dm') throw remoteError('not_reachable', 'team_error');
    forget('overview', params.team_id);
    return { channel_id: channelId };
  }

  async function projectsList(_actor, params) {
    const view = await projectsOf(params.team_id, true);
    return { projects: view.projects.map((row) => ({ ...row })), conversations: view.conversations.map(publicRow) };
  }

  async function projectConversations(_actor, params) {
    const answer = await call('projectConversations', { team_id: params.team_id, project_id: params.project_id });
    const known = recall(`projects\n${params.team_id}`, { any: true });
    const running = new Map((known?.conversations || []).map((row) => [row.session_id, row.running]));
    const rows = list(answer.conversations, 500).map((row) => conversationRow(row, {}, params.project_id)).filter(Boolean);
    for (const row of rows) {
      noteSession(params.team_id, row.session_id, row.project_id);
      row.running = running.get(row.session_id) === true;
    }
    return { conversations: rows.map(publicRow) };
  }

  async function conversationSnapshot(actor, params) {
    const identity = await identityOf(params.team_id);
    const key = slotKey(params.team_id, params.session_id);
    let view = await projectsOf(params.team_id).catch(() => null);
    // A conversation the cached list does not know yet: read the list again, at most every MIN_REFRESH_MS.
    if (!sessionProjects.has(key) && !recall(`projects\n${params.team_id}`, { within: MIN_REFRESH_MS })) {
      view = await projectsOf(params.team_id, true).catch(() => view);
    }
    const payload = { team_id: params.team_id, session_id: params.session_id };
    if (params.before_message_id !== undefined) payload.before_message_id = params.before_message_id;
    const answer = await call('conversationOpen', payload);
    takeSlot(actor.device_id, params.team_id, params.session_id);
    const raw = isRecord(answer.snapshot) ? answer.snapshot : {};
    const projectId = sessionProjects.get(key) || ids.project(raw.session?.project_id);
    return projectSnapshot(raw, {
      sessionId: params.session_id,
      projectId,
      role: view?.projects.find((row) => row.project_id === projectId)?.role || '',
      teamRole: identity?.role || '',
      me: identity?.member_id || '',
      names: await namesOf(params.team_id),
      review: isRecord(raw.review) ? { mode: raw.review.mode } : null,
    });
  }

  async function conversationClose(actor, params) {
    release(actor.device_id, slotKey(params.team_id, params.session_id));
    return { closed: true };
  }

  async function messagePost(_actor, params) {
    assertMayWrite(params.team_id, params.project_id);
    const payload = { team_id: params.team_id, project_id: params.project_id, session_id: params.session_id, text: params.text };
    if (params.client_message_id !== undefined) payload.client_message_id = params.client_message_id;
    const answer = await call('conversationMessagePost', payload);
    return { message_id: ids.printable(answer.message_id).slice(0, 256), revision: line(answer.revision, 160) };
  }

  async function askJenny(actor, params) {
    assertMayWrite(params.team_id, params.project_id);
    // A send needs the conversation open on this PC: open it for this phone first.
    if (!holds(actor.device_id, params.team_id, params.session_id)) {
      await call('conversationOpen', { team_id: params.team_id, session_id: params.session_id });
      takeSlot(actor.device_id, params.team_id, params.session_id);
    }
    const answer = await call('conversationSend', { team_id: params.team_id, session_id: params.session_id, prompt: params.prompt });
    const out = { revision: line(answer.revision, 160) };
    if (ids.word(answer.turn_id)) out.turn_id = answer.turn_id;
    if (answer.queued === true) {
      out.queued = true;
      out.queue_id = ids.queue(answer.queue_id);
      out.position = count(answer.position);
    }
    return out;
  }

  async function queueRemove(_actor, params) {
    assertMayWrite(params.team_id, params.project_id);
    const answer = await call('conversationQueueRemove', {
      team_id: params.team_id, project_id: params.project_id, session_id: params.session_id, queue_id: params.queue_id,
    });
    return { queue_id: ids.queue(answer.queue_id) || params.queue_id, size: count(answer.size) };
  }

  async function threadRead(_actor, params) {
    const payload = { team_id: params.team_id, project_id: params.project_id, session_id: params.session_id };
    if (params.root_id !== undefined) payload.root_id = params.root_id;
    const answer = await call('conversationThreadRead', payload);
    const names = await namesOf(params.team_id);
    const out = {};
    if (Array.isArray(answer.threads)) out.threads = threadRows(answer.threads);
    if (isRecord(answer.thread)) out.thread = threadView(answer.thread, names);
    return out;
  }

  async function threadPost(_actor, params) {
    assertMayWrite(params.team_id, params.project_id);
    const answer = await call('conversationThreadPost', {
      team_id: params.team_id, project_id: params.project_id, session_id: params.session_id,
      root_id: params.root_id, root_kind: params.root_kind, text: params.text,
    });
    return { reply_id: ids.printable(answer.reply_id), reply_count: count(answer.reply_count) };
  }

  // `conversationOpen` does not wait for the view it sends, so the decision can reach the host first: it is sent again
  // after a fresh look (a round trip behind that view), twice at most (JB-527).
  async function decide(payload, look) {
    for (let attempt = 0; ; attempt += 1) {
      const answer = await send('conversationDecide', payload);
      if (answer.ok === true) return;
      if (answer.error?.reason !== 'approval_not_viewing' || attempt >= 2) throw mapFailure(answer.error);
      await look();
    }
  }

  async function approvalResolve(actor, params) {
    if (params.decision !== 'approve_once' && params.decision !== 'deny' && params.decision !== 'deny_guided') {
      throw remoteError('desktop_only', 'always_allow');
    }
    assertMayWrite(params.team_id, sessionProjects.get(slotKey(params.team_id, params.session_id)) || '');
    const { team_id, session_id, stream_id, approval_id, decision_revision } = params;
    const payload = { team_id, session_id, stream_id, approval_id, decision_revision, approved: params.decision === 'approve_once' };
    if (params.decision === 'deny_guided') {
      const guidance = String(params.guidance || '').trim();
      if (Array.from(guidance).length > GUIDANCE_MAX_CHARS) throw remoteError('invalid_request', 'guidance_too_long');
      payload.guidance = guidance;
    }
    // The host takes a decision only from a viewer; Allow once is also checked against its row now (R5.2). This look
    // takes no viewer slot (it evicts no room) and is let go after: Desktop's own view is held apart (JB-004).
    let looked = false;
    const look = () => { looked = true; return call('conversationOpen', { team_id, session_id }); };
    try {
      if (params.decision === 'approve_once') {
        const open = await look();
        const refusal = allowRefusal(open.snapshot, approval_id, decision_revision, params.display_digest);
        if (refusal) throw refusalError(refusal);
      } else if (!holds(actor.device_id, team_id, session_id)) {
        await look();
      }
      await decide(payload, look);
    } finally {
      // Read after the awaits: a phone may have opened or closed its own look meanwhile (JB-026).
      if (looked && !slots.has(slotKey(team_id, session_id))) closeHost(slotKey(team_id, session_id));
    }
    return { resolved: true, decision: params.decision };
  }

  const handlers = Object.freeze({
    'team.list': op(teamList),
    'team.channels.list': op(channelsList),
    'team.channel.messages': op(channelMessages),
    'team.channel.post': op(channelPost),
    'team.channel.react': op(channelReact),
    'team.dm.open': op(dmOpen),
    'team.projects.list': op(projectsList),
    'team.project.conversations': op(projectConversations),
    'team.project.conversation.snapshot': op(conversationSnapshot),
    'team.project.conversation.close': op(conversationClose),
    'team.project.message.post': op(messagePost),
    'team.project.ask_jenny': op(askJenny),
    'team.project.queue.remove': op(queueRemove),
    'team.project.thread.read': op(threadRead),
    'team.project.thread.post': op(threadPost),
    'team.project.approval.resolve': op(approvalResolve),
  });

  // ---- what the rest of Remote Control reads -------------------------------------------------

  // The bootstrap's teams_summary: empty, never an error, while no team is there.
  async function summary() {
    try {
      assertAvailable();
      return (await teamList()).teams;
    } catch {
      return [];
    }
  }

  // Team conversations that wait for an answer, from lists already read; nothing is opened.
  async function inboxItems() {
    try {
      assertAvailable();
      const items = [];
      for (const identity of (await identities()).values()) {
        if (identity.state !== 'online') continue;
        const view = await projectsOf(identity.team_id).catch(() => null);
        for (const row of view?.conversations || []) {
          if (row.waiting_approvals < 1 || items.length >= INBOX_MAX) continue;
          const item = {
            kind: 'team_approval', team_id: identity.team_id, team_name: identity.name, project_id: row.project_id,
            session_id: row.session_id, title: row.title, count: row.waiting_approvals,
          };
          if (row.since) item.since = row.since;
          items.push(item);
        }
      }
      return items;
    } catch {
      return [];
    }
  }

  async function isJoined(teamId) {
    try { return (await identities()).has(teamId); } catch { return false; }
  }

  // Desktop can read the channel (listed, not archived); a fresh list is read once when it is not there.
  async function canReadChannel(teamId, channelId) {
    try {
      let overview = await overviewOf(teamId);
      const listed = () => overview.channels.some((row) => row.channel_id === channelId);
      if (!listed() && !recall(`overview\n${teamId}`, { within: MIN_REFRESH_MS })) overview = await overviewOf(teamId, true);
      return overview.channels.some((row) => row.channel_id === channelId && !row.archived);
    } catch {
      return false;
    }
  }

  function projectMessages(teamId, records) {
    const names = recall(`overview\n${teamId}`, { any: true })?.members || new Map();
    const ctx = { names, me: recall('status', { any: true })?.get(teamId)?.member_id || '' };
    return list(records, 100).map((record) => channelMessage(record, ctx)).filter(Boolean);
  }

  return Object.freeze({
    handlers,
    // For the adapters of Full control (remote-team-adapters.js), which share what is remembered here.
    door: Object.freeze({
      callFull: through(FULL_TEAM_METHODS, mapFullFailure), op, assertMayWrite, forget, forgetSlot, namesOf, identityOf, projectsOf,
    }),
    summary,
    inboxItems,
    isJoined,
    canReadChannel,
    projectMessages,
    projectStatus: (rows) => [...ingestStatus(rows).values()].map(teamView),
    invalidate: forget,
    isOpenByPhone: (teamId, sessionId) => slots.has(slotKey(teamId, sessionId)),
    forgetSlot,
    closeDevice,
    closeAll,
    idle: () => Promise.allSettled([...closing]).then(() => undefined),
  });
}

module.exports = { createRemoteTeamProxy, ALLOWED_TEAM_METHODS };
