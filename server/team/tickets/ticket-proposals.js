'use strict';

// Row 272: what Jenny has suggested about a project's tickets and nobody has answered. Nothing here changes a ticket by itself, Full
// auto and file rules included: a suggestion waits until a member with write access takes it or refuses it, and the first answer wins.
//
// - A move waits on its ticket (`suggestion`): the state it was made for is kept, so a ticket that has moved since drops it.
// - A drafted ticket waits in the project's `drafts.json`, at most TICKET_DRAFTS_MAX of them (the oldest go). It keeps the message it came
//   from and the member whose turn it was (the prompter). `read` beside them names the replies that were given the project's tickets.
// Both are gone after TICKET_DRAFT_TTL_MS. Accepting writes the project audit first (accepter and prompter), then makes the change a
// person's change is made with. Logs carry ids, counts and reason words.

const { hostFailure } = require('../../api-contract');
const { isIso } = require('../../../services/host/team-chat-schema');
const { LIMITS, SCHEMA_VERSIONS } = require('../collab-contract');
const { checkVersion, closed, fail, isCollabId, newCollabId } = require('../collab-schemas');
const { isId } = require('../ids');
const { safeLogger } = require('../safe-logger');
const { linkedRow } = require('./ticket-index');
const { isClosedState, isSource, isText, isTitle } = require('./ticket-schema');
const { readTicketsBlock } = require('./ticket-block');

const DRAFT_KEYS = ['id', 'source', 'title', 'text', 'prompter_member_id', 'at'];
const READ_MAX = 200;
const ALIKE = 0.6; // of the words of both titles

const isRead = (item) => isSource(item);
const isDraft = (draft) => closed(draft, DRAFT_KEYS) && isCollabId('sug_', draft.id) && isSource(draft.source) && isTitle(draft.title)
  && isText(draft.text) && isId('member', draft.prompter_member_id) && isIso(draft.at);

/** The check of a project's drafts file (ticket-store.js). */
function validateDrafts(doc, projectId) {
  const version = checkVersion(doc, SCHEMA_VERSIONS.project_ticket);
  if (version) return version;
  return closed(doc, ['schema_version', 'project_id', 'drafts', 'read']) && doc.project_id === projectId
    && Array.isArray(doc.drafts) && doc.drafts.length <= LIMITS.TICKET_DRAFTS_MAX && doc.drafts.every(isDraft)
    && Array.isArray(doc.read) && doc.read.length <= READ_MAX && doc.read.every(isRead) ? { ok: true } : fail('shape_invalid');
}

const conversationOf = (source) => (source.kind === 'message' ? source.channel_id : source.session_id);
const wordsOf = (title) => new Set(title.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

// The open tickets as the words of their titles, read once for every draft compared with them.
const openTitles = (rows) => rows.filter((row) => row.deleted_at === null && !isClosedState(row.state)).map((row) => ({ number: row.number, words: wordsOf(row.title) }));

// The open ticket whose title says much the same, or null: most of the words of both.
function looksLike(title, titles) {
  const words = wordsOf(title);
  let best = null;
  let bestShare = ALIKE;
  if (words.size === 0) return null;
  for (const { number, words: other } of titles) {
    let same = 0;
    for (const word of words) if (other.has(word)) same += 1;
    const share = same / (words.size + other.size - same);
    if (share >= bestShare && (best === null || share > bestShare)) { best = number; bestShare = share; }
  }
  return best;
}

/** apply, make, moved, announce, newFields: ticket-commands.js. keepSource(source, projectId): the source when the ticket may name it, else null. */
function createTicketProposals({ store, apply, make, moved, announce, newFields, keepSource, logger, clock, randomBytes }) {
  const log = safeLogger(logger);
  const fresh = (at) => Date.parse(at) > clock() - LIMITS.TICKET_DRAFT_TTL_MS;
  const spent = () => hostFailure('conflict', 'team_ticket_suggestion_closed');
  const newId = () => newCollabId('sug_', clock(), randomBytes);
  const nowIso = () => new Date(clock()).toISOString();
  const standing = (project) => {
    const held = project.drafts();
    return { drafts: held.drafts.filter((draft) => fresh(draft.at)), read: held.read };
  };

  /** A conversation's waiting drafts as shown, and its replies that were given the tickets. */
  function shown(project, conversation) {
    const held = standing(project);
    const here = (item) => conversationOf(item.source ?? item) === conversation;
    const drafts = held.drafts.filter(here);
    const titles = drafts.length > 0 ? openTitles([...project.rows()]) : [];
    return { read: held.read.filter(here).map((item) => item.message_id),
      drafts: drafts.map((draft) => ({ id: draft.id, project_id: project.projectId, message_id: draft.source.message_id,
        title: draft.title, text: draft.text, looks_like: looksLike(draft.title, titles), at: draft.at })) };
  }

  // Stores what one reply asked for. Synchronous, with an open handle.
  function keep(project, { source, prompter, asked, read }) {
    const { projectId } = project;
    const conversation = conversationOf(source);
    const held = standing(project);
    const known = (draft) => held.drafts.some((one) => conversationOf(one.source) === conversation && one.title.toLowerCase() === draft.title.toLowerCase());
    const made = (asked?.drafts ?? []).filter((draft) => !known(draft))
      .map((draft) => ({ id: newId(), source, title: draft.title, text: draft.text, prompter_member_id: prompter, at: nowIso() }));
    if (made.length > 0 || read) {
      const written = project.putDrafts({ drafts: [...held.drafts, ...made].slice(-LIMITS.TICKET_DRAFTS_MAX),
        read: read ? [...held.read, source].slice(-READ_MAX) : held.read });
      if (!written.ok) return written;
      announce({ projectId, number: 0, rev: 0, change: 'suggested' });
    }
    const row = asked?.state && source.kind === 'turn' ? linkedRow(project.rows(), source.session_id) : null;
    let move = false;
    if (row && row.state !== asked.state.to) {
      move = apply(project, { number: row.number, by: prompter }, (ticket) => {
        ticket.suggestion = { id: newId(), state: asked.state.to, from: ticket.state, because: asked.state.because, prompter_member_id: prompter,
          session_id: source.session_id, message_id: source.message_id, at: nowIso() };
        return { change: 'suggested' };
      }).ok;
    }
    if (made.length > 0 || move) log('INFO', 'team_tickets.suggested', { project_id: projectId, drafts: made.length, move });
    return { ok: true };
  }

  /**
   * One completed reply: its `tickets` block, for `prompter`. stillAllowed() is asked after the wait. `read`: the reply was given the
   * project's tickets. Never throws; a failure costs the suggestion only and is one logged reason.
   */
  async function record({ projectId, source, prompter, text, read = false, stillAllowed = () => true }) {
    try {
      const asked = typeof text === 'string' && text.includes('```') ? readTicketsBlock(text) : null;
      if ((asked === null && !read) || !isSource(source) || !isId('member', prompter)) return false;
      const answer = await store.open(projectId);
      if (!answer.ok || stillAllowed() !== true) {
        log('INFO', 'team_tickets.suggestion_not_recorded', { project_id: projectId, reason: answer.ok ? 'forbidden' : 'unavailable' });
        return false;
      }
      return keep(answer.project, { source, prompter, asked, read }).ok;
    } catch {
      log('WARN', 'team_tickets.suggestion_not_recorded', { project_id: projectId, reason: 'failed' });
      return false;
    }
  }

  // A drafted ticket taken or refused. It leaves the drafts first, so no second answer finds it, and is put back when it cannot be made.
  function decideDraft(project, held, draft, { params, actor }) {
    const accept = params.decision === 'accept';
    const fields = accept ? newFields({ title: params.title ?? draft.title, text: params.text ?? draft.text }) : null;
    if (accept && !fields) return hostFailure('invalid', 'invalid_command_parameters');
    const written = project.putDrafts({ drafts: held.drafts.filter((one) => one !== draft), read: held.read });
    if (!written.ok) return written;
    const told = () => announce({ projectId: project.projectId, number: 0, rev: 0, change: 'suggested' });
    if (!accept) { told(); return { ok: true, ticket: null }; }
    const made = make(project, fields, { by: actor.member_id, assignee: params.assignee ?? null, source: keepSource(draft.source, project.projectId),
      prompter: { prompter_member_id: draft.prompter_member_id, session_id: draft.source.kind === 'turn' ? draft.source.session_id : null } });
    if (!made.ok) project.putDrafts(held);
    return made;
  }

  function decideMove(project, row, { params, actor }) {
    return apply(project, { number: row.number, by: actor.member_id }, (ticket, who) => {
      const waiting = ticket.suggestion;
      if (waiting?.id !== params.id || waiting.from !== ticket.state || !fresh(waiting.at)) return spent();
      if (params.decision === 'dismiss') {
        ticket.suggestion = null;
        return { change: 'suggested' };
      }
      const done = moved(project, ticket, waiting.state, who, { suggested: true });
      return done.ok === false ? done : { change: 'moved', told: new Map(done.members.map((memberId) => [memberId, 'moved'])),
        audit: { kind: 'ticket_suggestion_accepted', prompter_member_id: waiting.prompter_member_id, session_id: waiting.session_id } };
    });
  }

  /** `team.project.tickets.suggestion`, with an open handle: { ok: true, ticket } (null for a refused draft) or a refusal. */
  function decide(project, call) {
    const held = standing(project);
    const draft = held.drafts.find((one) => one.id === call.params.id);
    if (draft) return decideDraft(project, held, draft, call);
    if (['title', 'text', 'assignee'].some((key) => call.params[key] !== undefined)) return spent();
    for (const row of project.rows()) if (row.suggested?.id === call.params.id && row.deleted_at === null) return decideMove(project, row, call);
    return spent();
  }

  return Object.freeze({ decide, fresh, record, shown });
}

module.exports = { createTicketProposals, validateDrafts };
