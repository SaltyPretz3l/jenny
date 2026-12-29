'use strict';

// Row 272: the operations on a team project's tickets (TEAM_TICKETS_SPEC_2026-12-23.md section 4). The router has authorized the
// row before anything here runs:
//
// | operation (team.project.tickets.*)                    | row                     | who                              |
// |-------------------------------------------------------|-------------------------|----------------------------------|
// | list, get, activity, seen, follow                      | project.tickets.read    | readers, team read-only included |
// | comment, comment_edit, comment_delete                  | project.tickets.comment | readers, not team read-only      |
// | create, update, suggestion                             | project.tickets         | writers                          |
// | delete, restore, trash                                 | project.tickets.admin   | project admins                   |
// | team.tickets.mine, team.tickets.sources                | tickets.mine            | anyone; each project asked here  |
//
// (`team.project.tickets.work` is the router's, ticket-work.js: it makes a conversation.)
//
// Every operation waits once, for the project's rows (`store.open`); the caller's row is asked again right after it (`call.recheck`)
// and from there to the write nothing waits, so no other change comes between. The handler adds only what the registry cannot say:
// the author-only rule of a comment, who may have a ticket (an active writer of the project), and the bounds.
//
// `update` and `delete` name the ticket's `expected_rev`. `seen` and `follow` change the caller's own mark alone: no new rev, no event.
// Every other change tells the project's audience `team_project_tickets_changed` (ids and one word) and, for a comment, a move or a
// ticket given to someone, each member it is news to `team_ticket_news`, on their devices alone. A delete and a restore are written
// in the project audit first; a ticket's other history is its own (`activity`).
//
// A change runs inside the command's receipt, which holds at most 4 KiB, so it answers the ticket's number alone; `complete` then puts the
// ticket itself in the answer, as it is now (an exact retry reads it again, and changes nothing).
//
// Off: `JENNY_ENABLE_TEAM_TICKETS=0` or `JENNY_ENABLE_TEAM_COLLAB=0` answers `team_tickets_off`; what is stored stays.
// Logs carry ids, counts and reason words, never a title, a text, a label or a name.

const crypto = require('node:crypto');

const { hostFailure } = require('../../api-contract');
const { isFeatureEnabledByDefault } = require('../../../services/feature-flags');
const { LIMITS } = require('../collab-contract');
const { PROJECT_BUCKET } = require('../event-scope');
const { effectiveProjectRole, projectAudience, projectIdVisible, roleAtLeast } = require('../project-visibility');
const { safeLogger } = require('../safe-logger');
const { holders, labelsOf, linkedRow, listPage, sizesOf } = require('./ticket-index');
const { createTicketProposals } = require('./ticket-proposals');
const { createTicketSources } = require('./ticket-sources');
const {
  addComment, addEntry, addWork, commentsOf, isClosedState, isComment, isDay, isSource, isTag, isText, isTitle, newTicket, rowOf, setAssignee, setField,
  setFollow, setState,
} = require('./ticket-schema');

const PREFIX = 'team.project.tickets.';
const MINE = 'team.tickets.mine';
const SOURCES = 'team.tickets.sources';
const MARKS = new Set(['seen', 'follow'].map((name) => `${PREFIX}${name}`));
const READS = new Set([...['list', 'get', 'activity', 'seen', 'follow', 'trash'].map((name) => `${PREFIX}${name}`), MINE, SOURCES]);
const WRITES = new Set(['comment', 'comment_edit', 'comment_delete', 'create', 'update', 'suggestion', 'delete', 'restore'].map((name) => `${PREFIX}${name}`));
const CHANGED_EVENT = 'team_project_tickets_changed';
const NEWS_EVENT = 'team_ticket_news';
const MINE_MAX = 500;
const CHAT_TITLE_MAX = 200;

/** Whether project tickets are on (the kill switches, default on). */
function ticketsEnabled(env = process.env) {
  return isFeatureEnabledByDefault(env.JENNY_ENABLE_TEAM_TICKETS, true) && isFeatureEnabledByDefault(env.JENNY_ENABLE_TEAM_COLLAB, true);
}

const attempt = (read, fallback = null) => { try { return read(); } catch { return fallback; } };
const invalid = () => hostFailure('invalid', 'invalid_command_parameters');
const notFound = () => hostFailure('forbidden', 'team_ticket_not_found');
const full = () => hostFailure('limit', 'team_ticket_limit');
const oneLine = (text) => text.slice(0, CHAT_TITLE_MAX).toWellFormed().replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ');
const own = (params, key) => Object.hasOwn(params, key) && params[key] !== undefined;

/**
 * store: ticket-store.js. directory: the member directory. audit(entry): the project audit's append ({ ok }). authorize: the one
 * authorization function. chat(): the chat store. sessions(): the session store. channelAudience, sessionAudience: who may read one
 * now. projects(): the team's active project ids. publish(type, payload, options): the host's event stream.
 */
function createTicketCommands({
  store, directory, audit, authorize, publish, chat = () => null, sessions = () => null, channelAudience = () => new Set(),
  sessionAudience = () => new Set(), projects = () => [], logger = null, clock = Date.now, randomBytes = crypto.randomBytes,
  enabled = ticketsEnabled(),
} = {}) {
  if (!store || typeof store.open !== 'function' || typeof audit !== 'function' || typeof authorize !== 'function' || typeof publish !== 'function') {
    throw new TypeError('createTicketCommands requires a store, audit, authorize and publish.');
  }
  const log = safeLogger(logger);
  const nowIso = () => new Date(clock()).toISOString();
  const roleIn = (projectId, memberId) => attempt(() => effectiveProjectRole(directory, directory.memberActor(memberId), projectId));
  // Who may have a ticket: someone who could move it.
  const canHold = (projectId) => (memberId) => attempt(() => directory.activeMemberIds().includes(memberId), false) && roleAtLeast(roleIn(projectId, memberId), 'writer');
  const audienceOf = (projectId) => projectAudience(directory, projectId);
  const mayRead = (deviceId, projectId) => attempt(() => authorize({ device_id: deviceId }, 'project.tickets.read', { kind: 'project', id: projectId })?.ok === true, false);
  // Projects the device's member can see and whose tickets their row lets them read, as of now.
  function visibleProjects(deviceId) {
    const live = attempt(() => directory.liveActor(deviceId));
    return attempt(() => projects(), []).filter((id) => attempt(() => projectIdVisible(directory, live, id), false) && mayRead(deviceId, id));
  }

  // ---- what a member sees ----

  function rowView(row, memberId, holds) {
    const follow = row.follows.find((item) => item.member_id === memberId) ?? null;
    return { number: row.number, rev: row.rev, title: row.title, state: row.state, assignee: row.assignee,
      holder_left: row.assignee !== null && !holds(row.assignee), label: row.label, due: row.due, created_by: row.created_by,
      created_at: row.created_at, updated_at: row.updated_at, closed_at: row.closed_at, comments: row.comments, suggested: row.suggested !== null && proposals.fresh(row.suggested.at),
      following: follow?.on === true, news: follow?.news ? { ...follow.news } : null };
  }

  // The newest entries before `before` that fit a page, oldest first.
  function activityPage(ticket, before = Infinity) {
    const older = ticket.activity.filter((entry) => entry.seq < before);
    const page = [];
    let bytes = 0;
    for (let at = older.length - 1; at >= 0 && page.length < LIMITS.TICKET_ACTIVITY_PAGE; at -= 1) {
      bytes += Buffer.byteLength(JSON.stringify(older[at]), 'utf8') + 1;
      if (page.length > 0 && bytes > LIMITS.TICKET_ACTIVITY_BYTES) break;
      page.unshift(older[at]);
    }
    return { activity: page, more: page.length < older.length };
  }

  function chatView(chat, projectId) {
    const summary = attempt(() => sessions()?.peekSessionSummary?.(chat.session_id));
    const here = summary?.project_id === projectId;
    return { session_id: chat.session_id, title: here && typeof summary.title === 'string' ? oneLine(summary.title) : null, gone: !here, by: chat.by, at: chat.at };
  }

  function ticketView(ticket, memberId) {
    const { suggestion } = ticket;
    // Asked again on every read: who may read that conversation can have narrowed since the link was made (JB-394).
    const source = ticket.source && sources.shared(ticket.source, audienceOf(ticket.project_id)) ? ticket.source : null;
    return { ...rowView(rowOf(ticket), memberId, holders(canHold(ticket.project_id))), text: ticket.text, source,
      chats: ticket.chats.map((item) => chatView(item, ticket.project_id)), work: ticket.work,
      suggestion: suggestion && proposals.fresh(suggestion.at) ? { id: suggestion.id, state: suggestion.state, because: suggestion.because, at: suggestion.at } : null,
      ...activityPage(ticket) };
  }

  // ---- telling people ----

  function send(type, payload, audience, projectId) {
    if (audience.size === 0) return;
    try { publish(type, payload, { audience, bucket: `${PROJECT_BUCKET}${projectId}` }); } catch {
      log('WARN', 'team_tickets.publish_failed', { project_id: projectId });
    }
  }

  // told: Map of member id -> 'assigned' | 'commented' | 'moved'.
  function announce({ projectId, number, rev, change, by = null, told = new Map() }) {
    const audience = audienceOf(projectId);
    send(CHANGED_EVENT, { project_id: projectId, number, rev, change }, audience, projectId);
    for (const [memberId, what] of told) {
      if (audience.has(memberId)) send(NEWS_EVENT, { project_id: projectId, number, change: what, actor_member_id: by }, new Set([memberId]), projectId);
    }
  }

  const audited = (entry, projectId, number, by) => attempt(() => audit({ ...entry, project_id: projectId, actor_member_id: by,
    detail: { ticket: number } }))?.ok === true;
  const auditFailed = () => hostFailure('unavailable', 'team_audit_unavailable', '', true);

  // ---- one change ----

  // The project's handle, with the caller's row asked again after the wait.
  async function opened(call) {
    const answer = await store.open(call.params.project_id);
    if (!answer.ok) return answer;
    return call.recheck?.() ?? answer;
  }

  /**
   * Reads one ticket, lets `mutate(ticket, who, project)` change it, and writes, audits and tells. `mutate` answers a refusal, or
   * { change, told, audit } (`audit`: the entry's kind and its own fields, written before the ticket). `standing: false` is for a restore, the only change of a deleted ticket. Synchronous: call it with an open handle.
   */
  function apply(project, { number, expectedRev, by, standing = true }, mutate) {
    const got = project.get(number);
    if (!got.ok) return got;
    const { ticket } = got;
    if (ticket === null || (ticket.deleted === null) !== standing) return notFound();
    if (expectedRev !== undefined && expectedRev !== ticket.rev) return hostFailure('conflict', 'team_ticket_conflict');
    const outcome = mutate(ticket, { by, at: nowIso() }, project);
    if (outcome.ok === false) return outcome;
    if (outcome.change === null) return { ok: true, ticket }; // nothing to change: no write, no event
    ticket.rev += 1;
    ticket.updated_at = nowIso();
    // Soft-delete may grow a ticket slightly with the deleted stamp; never trap a full store from deleting.
    // Audit runs inside `before` after storage/shape checks pass, so a refused write leaves no phantom audit row.
    const written = project.put(ticket, {
      by,
      bypassCap: outcome.change === 'deleted',
      before: outcome.audit ? () => (audited(outcome.audit, project.projectId, number, by) ? null : auditFailed()) : undefined,
    });
    if (!written.ok) return written;
    announce({ projectId: project.projectId, number, rev: ticket.rev, change: outcome.change, by, told: outcome.told });
    log('INFO', 'team_tickets.changed', { project_id: project.projectId, number, rev: ticket.rev, change: outcome.change });
    return { ok: true, ticket };
  }

  async function changeOne(call, options, mutate) {
    const answer = await opened(call);
    if (!answer.ok) return answer;
    const done = apply(answer.project, { number: call.params.number, by: call.actor.member_id, ...options }, mutate);
    return done.ok ? { ok: true, number: done.ticket.number } : done;
  }

  // Room for one more open or closed ticket.
  const hasRoom = (project, state) => {
    const { open, closed } = sizesOf(project.rows());
    return isClosedState(state) ? closed < LIMITS.TICKETS_CLOSED_MAX : open < LIMITS.TICKETS_OPEN_MAX;
  };
  const toldAll = (members, change) => new Map(members.map((memberId) => [memberId, change]));
  const cleaned = (value) => (typeof value === 'string' ? value.trim() : value);

  // Moves a ticket when there is room where it goes; { members } or a refusal.
  function moved(project, ticket, state, who, options) {
    if (isClosedState(state) !== isClosedState(ticket.state) && !hasRoom(project, state)) return full();
    return { members: setState(ticket, state, who, options) };
  }

  // The fields of a create, checked and cleaned, or null.
  function newFields(params) {
    const fields = { title: cleaned(params.title), text: params.text, label: cleaned(params.label ?? null), due: params.due ?? null };
    return isTitle(fields.title) && isText(fields.text) && (fields.label === null || isTag(fields.label)) && (fields.due === null || isDay(fields.due)) ? fields : null;
  }

  /** A new ticket, with an open handle. Answers { ok: true, ticket } or a refusal. */
  function make(project, fields, { by, assignee = null, source = null, prompter = null }) {
    if (!hasRoom(project, 'todo')) return full();
    if (assignee !== null && !canHold(project.projectId)(assignee)) return hostFailure('invalid', 'team_ticket_assignee_invalid');
    const who = { by, at: nowIso() };
    let told = [];
    // Audited first (a drafted ticket names its prompter), for the number the store gives next.
    const made = project.add((number) => {
      const ticket = newTicket({ projectId: project.projectId, number, ...fields, source }, who);
      told = setAssignee(ticket, assignee, who);
      return ticket;
    }, prompter === null ? undefined : (number) => (audited({ kind: 'ticket_suggestion_accepted', ...prompter }, project.projectId, number, by) ? null : auditFailed()), { by });
    if (!made.ok) return made;
    announce({ projectId: project.projectId, number: made.ticket.number, rev: 1, change: 'created', by, told: toldAll(told, 'assigned') });
    log('INFO', 'team_tickets.changed', { project_id: project.projectId, number: made.ticket.number, rev: 1, change: 'created' });
    return made;
  }

  const proposals = createTicketProposals({ store, apply, make, moved, announce, newFields, logger, clock, randomBytes,
    keepSource: (source, projectId) => (sources.shared(source, audienceOf(projectId)) ? source : null) });
  const sources = createTicketSources({ store, chat, sessions, authorize, channelAudience, sessionAudience, visibleProjects, shown: proposals.shown });

  // ---- operations ----

  // A ticket that is there to read: not one deleted, and not a number nobody has.
  function standingTicket(project, number) {
    const got = project.get(number);
    return got.ok && (got.ticket === null || got.ticket.deleted !== null) ? notFound() : got;
  }

  // A reader's own mark on a ticket: no new rev and no event.
  async function mark(call, change) {
    const answer = await opened(call);
    if (!answer.ok) return answer;
    const got = standingTicket(answer.project, call.params.number);
    if (!got.ok) return got;
    if (change(got.ticket) === false) return { ok: true };
    return answer.project.put(got.ticket, { by: call.actor.member_id });
  }

  function ownComment(ticket, seq, by) {
    const entry = ticket.activity.find((item) => item.seq === seq && item.kind === 'comment' && !item.gone);
    if (!entry) return { refused: notFound() };
    return entry.by === by ? { entry } : { refused: hostFailure('forbidden', 'team_ticket_not_author') };
  }

  const handlers = {
    async list(call) {
      const { params, actor } = call;
      const answer = await opened(call);
      if (!answer.ok) return answer;
      const rows = [...answer.project.rows()];
      const hold = canHold(params.project_id);
      const holds = holders(hold);
      const page = listPage(rows, params, { canHold: hold, view: (row) => rowView(row, actor.member_id, holds) });
      return page ? { ok: true, ...page, labels: labelsOf(rows) } : invalid();
    },
    async get(call) {
      const answer = await opened(call);
      if (!answer.ok) return answer;
      const got = standingTicket(answer.project, call.params.number);
      return got.ok ? { ok: true, ticket: ticketView(got.ticket, call.actor.member_id) } : got;
    },
    async activity(call) {
      const answer = await opened(call);
      if (!answer.ok) return answer;
      const got = standingTicket(answer.project, call.params.number);
      return got.ok ? { ok: true, ...activityPage(got.ticket, call.params.before) } : got;
    },
    seen: (call) => mark(call, (ticket) => {
      const follow = ticket.follows.find((item) => item.member_id === call.actor.member_id);
      if (!follow || follow.news === null) return false;
      follow.news = null;
      return true;
    }),
    async follow(call) {
      const { on } = call.params;
      const done = await mark(call, (ticket) => {
        if ((ticket.follows.find((item) => item.member_id === call.actor.member_id)?.on === true) === on) return false;
        setFollow(ticket, call.actor.member_id, on);
        return true;
      });
      return done.ok ? { ok: true, following: on } : done;
    },
    async trash(call) {
      const answer = await opened(call);
      if (!answer.ok) return answer;
      const holds = holders(canHold(call.params.project_id));
      const rows = [...answer.project.rows()].filter((row) => row.deleted_at !== null).sort((a, b) => (a.deleted_at < b.deleted_at ? 1 : -1));
      return { ok: true, tickets: rows.slice(0, LIMITS.TICKET_PAGE_ROWS).map((row) => ({ ...rowView(row, call.actor.member_id, holds), deleted_at: row.deleted_at })) };
    },
    comment: (call) => (isComment(call.params.text) ? changeOne(call, {}, (ticket, who) => {
      if (commentsOf(ticket).length >= LIMITS.TICKET_COMMENTS_MAX) return hostFailure('limit', 'team_ticket_comment_limit');
      return { change: 'commented', told: toldAll(addComment(ticket, call.params.text, who), 'commented') };
    }) : invalid()),
    comment_edit: (call) => (isComment(call.params.text) ? changeOne(call, {}, (ticket, who) => {
      const { entry, refused } = ownComment(ticket, call.params.seq, who.by);
      if (refused) return refused;
      if (entry.text === call.params.text) return { change: null };
      Object.assign(entry, { text: call.params.text, edited_at: who.at });
      return { change: 'commented' };
    }) : invalid()),
    comment_delete: (call) => changeOne(call, {}, (ticket, who) => {
      const { entry, refused } = ownComment(ticket, call.params.seq, who.by);
      if (refused) return refused;
      Object.assign(entry, { text: '', gone: true });
      return { change: 'commented' };
    }),
    async create(call) {
      const { params, actor } = call;
      const fields = newFields(params);
      if (!fields || (own(params, 'source') && !isSource(params.source))) return invalid();
      const answer = await opened(call);
      if (!answer.ok) return answer;
      if (own(params, 'source') && !sources.readable(params.source, actor.device_id)) return hostFailure('invalid', 'team_ticket_source_invalid');
      const kept = own(params, 'source') && sources.shared(params.source, audienceOf(params.project_id));
      const made = make(answer.project, fields, { by: actor.member_id, assignee: params.assignee ?? null, source: kept ? params.source : null });
      return made.ok ? { ok: true, number: made.ticket.number, source_kept: kept } : made;
    },
    update(call) {
      const { params } = call;
      const next = Object.fromEntries(['title', 'text', 'state', 'assignee', 'label', 'due'].filter((key) => own(params, key))
        .map((key) => [key, key === 'title' || key === 'label' ? cleaned(params[key]) : params[key]]));
      if ((own(next, 'title') && !isTitle(next.title)) || (own(next, 'text') && !isText(next.text))
        || (own(next, 'label') && next.label !== null && !isTag(next.label)) || (own(next, 'due') && next.due !== null && !isDay(next.due))) return invalid();
      return changeOne(call, { expectedRev: params.expected_rev }, (ticket, who, project) => {
        const before = ticket.last_seq;
        let change = 'updated';
        const told = new Map();
        for (const field of ['title', 'text', 'label', 'due']) if (own(next, field)) setField(ticket, field, next[field], who);
        if (own(next, 'state') && next.state !== ticket.state) {
          const done = moved(project, ticket, next.state, who);
          if (done.ok === false) return done;
          for (const memberId of done.members) told.set(memberId, 'moved');
          change = 'moved';
        }
        if (own(next, 'assignee') && next.assignee !== ticket.assignee) {
          if (next.assignee !== null && !canHold(params.project_id)(next.assignee)) return hostFailure('invalid', 'team_ticket_assignee_invalid');
          for (const memberId of setAssignee(ticket, next.assignee, who)) told.set(memberId, 'assigned');
          change = 'assigned';
        }
        return { change: ticket.last_seq === before ? null : change, told };
      });
    },
    async delete(call) {
      const done = await changeOne(call, { expectedRev: call.params.expected_rev }, (ticket, who) => {
        addEntry(ticket, who, 'deleted');
        Object.assign(ticket, { deleted: { by: who.by, at: who.at }, suggestion: null });
        for (const follow of ticket.follows) follow.news = null;
        return { change: 'deleted', audit: { kind: 'ticket_deleted' } };
      });
      return done.ok ? { ok: true } : done;
    },
    restore: (call) => changeOne(call, { standing: false }, (ticket, who, project) => {
      if (!hasRoom(project, ticket.state)) return full();
      addEntry(ticket, who, 'restored');
      ticket.deleted = null;
      return { change: 'restored', audit: { kind: 'ticket_restored' } };
    }),
    async suggestion(call) {
      const answer = await opened(call);
      if (!answer.ok) return answer;
      const done = proposals.decide(answer.project, call);
      return done.ok ? { ok: true, number: done.ticket?.number ?? null } : done;
    },
  };

  // Work on this: `check` answers the new chat's title for a ticket that can take one, `link` writes the chat on the ticket.
  const work = Object.freeze({
    async check({ projectId, number, denial }) {
      if (!enabled) return hostFailure('unavailable', 'team_tickets_off');
      const answer = await store.open(projectId);
      if (!answer.ok) return answer;
      const denied = denial();
      if (denied) return denied;
      const got = standingTicket(answer.project, number);
      if (!got.ok) return got;
      if (got.ticket.chats.length >= LIMITS.TICKET_CHATS_MAX) return full();
      return { ok: true, title: `#${number} ${got.ticket.title}` };
    },
    async link({ projectId, number, sessionId, actor, denial }) {
      const answer = await store.open(projectId);
      const denied = answer.ok ? denial() : answer;
      if (denied) return denied;
      const done = apply(answer.project, { number, by: actor.member_id }, (ticket, who, project) => {
        if (ticket.chats.length >= LIMITS.TICKET_CHATS_MAX) return full();
        ticket.chats.push({ session_id: sessionId, by: who.by, at: who.at });
        addEntry(ticket, who, 'chat', { session_id: sessionId });
        const told = new Map();
        if (ticket.assignee === null && canHold(projectId)(who.by)) setAssignee(ticket, who.by, who);
        if (ticket.state === 'todo') for (const memberId of moved(project, ticket, 'doing', who).members) told.set(memberId, 'moved');
        return { change: 'linked', told };
      });
      if (!done.ok) log('WARN', 'team_tickets.link_failed', { project_id: projectId, number, reason: done.error?.reason });
      return done.ok ? { ok: true } : done;
    },
    // The caller hands no recheck of its own: the ticket goes to a member who may read the project now.
    complete: (answer, who) => complete(answer, { ...who, recheck: () => (audienceOf(who.projectId).has(who.memberId) ? null : notFound()) }),
  });

  // A change to a file made in a chat that belongs to a ticket: the ticket keeps its own small copy (change records are capped). Never
  // throws and never holds the change up; it raises no `updated_at` of its own beyond the ticket's rev.
  async function noteChange(projectId, entry) {
    try {
      if (!enabled || typeof entry?.session_id !== 'string') return;
      const answer = await store.open(projectId);
      const row = answer.ok ? linkedRow(answer.project.rows(), entry.session_id) : null;
      if (!row) return;
      const revert = entry.source === 'revert';
      apply(answer.project, { number: row.number, by: null }, (ticket) => {
        addWork(ticket, { path: entry.path, session_id: entry.session_id, prompter_member_id: entry.prompter_member_id ?? null,
          approver_member_id: entry.approver_member_id ?? null, rule: Number.isSafeInteger(entry.rule_seq), reverted: revert, at: nowIso() });
        return { change: 'linked' };
      });
    } catch {
      log('WARN', 'team_tickets.work_not_noted', { project_id: projectId });
    }
  }

  // The open tickets the caller has, and those they follow with news, in every project they can read.
  async function mine(call) {
    const { member_id: memberId, device_id: deviceId } = call.actor;
    const answers = [];
    for (const projectId of visibleProjects(deviceId)) answers.push([projectId, await store.open(projectId)]);
    const visible = new Set(visibleProjects(deviceId));
    const tickets = [];
    let partial = false;
    for (const [projectId, answer] of answers) {
      if (!visible.has(projectId)) continue;
      if (!answer.ok) { partial = true; continue; }
      const holds = holders(canHold(projectId));
      for (const row of answer.project.rows()) {
        if (row.deleted_at !== null) continue;
        const has = row.assignee === memberId && !isClosedState(row.state);
        if (!has && !row.follows.some((follow) => follow.member_id === memberId && follow.on && follow.news !== null)) continue;
        if (tickets.length >= MINE_MAX) return { ok: true, tickets, partial: true };
        tickets.push({ ...rowView(row, memberId, holds), project_id: projectId });
      }
    }
    return { ok: true, tickets, partial };
  }

  /**
   * A change's answer with the ticket it names (`number`) in place of the number; any other answer as it is. A receipt is
   * replayed for a day, so the caller's row is asked again after the wait and a deleted ticket is not shown (JB-465).
   */
  async function complete(answer, { projectId, memberId, recheck }) {
    if (answer?.ok !== true || !Object.hasOwn(answer, 'number')) return answer;
    const { number, ...rest } = answer;
    if (number === null) return { ...rest, ticket: null };
    const opening = await store.open(projectId);
    if (!opening.ok) return opening;
    const denied = recheck();
    if (denied) return denied;
    const got = standingTicket(opening.project, number);
    return got.ok ? { ...rest, ticket: ticketView(got.ticket, memberId) } : got;
  }

  async function dispatch(command, call) {
    if (!enabled) return hostFailure('unavailable', 'team_tickets_off');
    if (command.operation === MINE) return mine(call);
    if (command.operation === SOURCES) return sources.list(call);
    const name = command.operation.startsWith(PREFIX) ? command.operation.slice(PREFIX.length) : '';
    return Object.hasOwn(handlers, name) ? handlers[name](call) : hostFailure('invalid', 'unsupported_operation');
  }

  return Object.freeze({
    enabled,
    handles: (operation) => READS.has(operation) || WRITES.has(operation),
    isRead: (operation) => READS.has(operation),
    // The list reads count with the team's other list reads; changes and file-writing marks count on the ticket limiter (JB-730).
    writeLimit: (operation) => WRITES.has(operation) || MARKS.has(operation),
    dispatch, complete,
    /** Work on this (ticket-work.js), the change copies (project-changes-track.js) and Jenny's suggestions (team-collab-host.js). */
    work, noteChange, suggest: proposals.record, mayRead,
    memberReads: (memberId, projectId) => audienceOf(projectId).has(memberId),
  });
}

module.exports = { CHANGED_EVENT, NEWS_EVENT, createTicketCommands, ticketsEnabled };
