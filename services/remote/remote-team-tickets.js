'use strict';

// A team's tickets from a phone with Full control (row 277, G22): the owner's list, a project's list, one ticket with
// its comments, and the changes a project writer may make. Deleting one for good, its trash and starting work from one
// stay on the PC.
const { remoteError } = require('./remote-errors');
const { ids, isRecord, list, count, line, body, stamp, token, nameFor } = require('./remote-team-projection');

const TEXT_MAX = 8000;
const COMMENT_MAX = 4000;
const ENTRIES_MAX = 200;
const FIELDS = Object.freeze(['title', 'text', 'state', 'assignee', 'label', 'due']);

const day = (value) => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : '');

function createRemoteTeamTickets({ door }) {
  const { callFull, op, assertMayWrite, namesOf, projectsOf } = door;
  const at = (params, more = {}) => ({ team_id: params.team_id, project_id: params.project_id, number: params.number, ...more });

  function rowOf(row, names, projectId = '') {
    if (!isRecord(row) || count(row.number) < 1) return null;
    const assignee = ids.member(row.assignee);
    return {
      number: row.number, project_id: ids.project(row.project_id) || projectId, title: line(row.title, 240), state: token(row.state),
      assignee, assignee_name: nameFor(names, assignee), label: line(row.label, 48), due: day(row.due), updated_at: stamp(row.updated_at),
      comments: count(row.comments), suggested: row.suggested === true, following: row.following === true, news: isRecord(row.news),
    };
  }

  function entryOf(row, names) {
    if (!isRecord(row)) return null;
    const out = { kind: token(row.kind), by: nameFor(names, ids.member(row.by)), at: stamp(row.at) };
    if (row.kind === 'comment') return row.gone === true ? { ...out, gone: true } : { ...out, text: body(row.text, COMMENT_MAX), edited: Boolean(row.edited_at) };
    if (row.kind === 'assignee') return { ...out, to: nameFor(names, ids.member(row.to)) };
    if (row.kind === 'state' || row.kind === 'label' || row.kind === 'due') return { ...out, to: line(row.to, 48) };
    return out;
  }

  function ticketOf(ticket, names, projectId) {
    const row = rowOf(ticket, names, projectId);
    if (!row) throw remoteError('not_found');
    return {
      ...row, revision: Number.isSafeInteger(ticket.rev) ? ticket.rev : 0, text: body(ticket.text, TEXT_MAX),
      created_by: nameFor(names, ids.member(ticket.created_by)), created_at: stamp(ticket.created_at),
      chats: list(ticket.chats, 20).filter((chat) => isRecord(chat) && chat.gone !== true).map((chat) => ({ session_id: ids.session(chat.session_id), title: line(chat.title, 240) })),
      files: [...new Set(list(ticket.work, 100).filter(isRecord).map((entry) => line(entry.path, 1024)))],
      suggestion: isRecord(ticket.suggestion)
        ? { id: line(ticket.suggestion.id, 80), state: token(ticket.suggestion.state), because: body(ticket.suggestion.because, 2000) } : null,
      // Newest last; the earlier ones of a long history are on the PC.
      activity: list(ticket.activity, 1000).slice(-ENTRIES_MAX).map((entry) => entryOf(entry, names)).filter(Boolean),
      more: ticket.more === true || (Array.isArray(ticket.activity) && ticket.activity.length > ENTRIES_MAX),
    };
  }

  const one = async (params, answer) => ({ ticket: ticketOf(answer.ticket, await namesOf(params.team_id), params.project_id) });

  async function mine(_actor, params) {
    const [answer, names, view] = await Promise.all([
      callFull('ticketsMine', { team_id: params.team_id }), namesOf(params.team_id), projectsOf(params.team_id).catch(() => null),
    ]);
    const projectName = (id) => view?.projects.find((row) => row.project_id === id)?.name || '';
    return {
      partial: answer.partial === true,
      tickets: list(answer.tickets, 500).map((row) => rowOf(row, names)).filter(Boolean).map((row) => ({ ...row, project_name: projectName(row.project_id) })),
    };
  }

  async function listOf(_actor, params) {
    const payload = { team_id: params.team_id, project_id: params.project_id, group: params.group };
    for (const key of ['find', 'cursor']) if (params[key] !== undefined) payload[key] = params[key];
    const [answer, names] = await Promise.all([callFull('ticketsList', payload), namesOf(params.team_id)]);
    const counts = isRecord(answer.counts) ? answer.counts : {};
    return {
      tickets: list(answer.tickets, 500).map((row) => rowOf(row, names, params.project_id)).filter(Boolean),
      next: typeof answer.next === 'string' ? line(answer.next, 200) : '',
      counts: { open: count(counts.todo) + count(counts.doing) + count(counts.review), done: count(counts.done), wont: count(counts.wont) },
      labels: list(answer.labels, 40).map((label) => line(label, 48)).filter(Boolean),
    };
  }

  // Opening one marks its news as seen, as on the PC.
  async function get(_actor, params) {
    const answer = await callFull('ticketGet', at(params));
    if (isRecord(answer.ticket?.news)) void callFull('ticketSeen', at(params)).catch(() => {});
    return one(params, answer);
  }

  async function create(_actor, params) {
    assertMayWrite(params.team_id, params.project_id);
    const payload = { team_id: params.team_id, project_id: params.project_id };
    for (const key of FIELDS) if (params[key] !== undefined) payload[key] = params[key];
    return one(params, await callFull('ticketCreate', payload));
  }

  async function update(_actor, params) {
    assertMayWrite(params.team_id, params.project_id);
    const payload = at(params, { expected_rev: params.revision });
    const changed = FIELDS.filter((key) => params[key] !== undefined);
    if (changed.length === 0) throw remoteError('invalid_request', 'bad_params');
    for (const key of changed) payload[key] = params[key];
    return one(params, await callFull('ticketUpdate', payload));
  }

  const comment = async (_actor, params) => one(params, await callFull('ticketComment', at(params, { text: params.text })));
  const follow = async (_actor, params) => ({ following: (await callFull('ticketFollow', at(params, { on: params.on }))).following === true });
  const remove = async (_actor, params) => { await callFull('ticketDelete', at(params, { expected_rev: params.revision })); return { done: true }; };
  const restore = async (_actor, params) => one(params, await callFull('ticketRestore', at(params)));

  async function decide(_actor, params) {
    assertMayWrite(params.team_id, params.project_id);
    await callFull('ticketSuggestion', {
      team_id: params.team_id, project_id: params.project_id, id: params.suggestion_id, decision: params.accept ? 'accept' : 'dismiss',
    });
    return { done: true };
  }

  return Object.freeze({
    'team.tickets.mine': op(mine), 'team.tickets.list': op(listOf), 'team.ticket.get': op(get), 'team.ticket.create': op(create),
    'team.ticket.update': op(update), 'team.ticket.comment': op(comment), 'team.ticket.follow': op(follow),
    'team.ticket.delete': op(remove), 'team.ticket.restore': op(restore), 'team.ticket.decide': op(decide),
  });
}

module.exports = { createRemoteTeamTickets };
