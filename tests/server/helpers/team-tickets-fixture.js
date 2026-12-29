'use strict';

// Row 272: a team host's tickets as a request meets them: the parameter schema, the one authorization function, the team commands with
// their limiters, and the real receipt store (which refuses an answer over 4 KiB), over the shared cast (team-collab-cast.js) and a
// fresh temp profile. `call(persona, operation, params)` is one request. The chat store and the session store are small stand-ins.
// Each request the host takes must be one the member client would send, and each answer and event one it accepts
// (services/team/ipc-methods-tickets.js, ticket-answers.js), so the two halves cannot drift apart.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { validateCommand, hostFailure } = require('../../../server/api-contract');
const { CommandReceipts } = require('../../../server/command-receipts');
const { createRateLimiter } = require('../../../server/team/rate-limit');
const { resolveCommand } = require('../../../server/team/operation-registry');
const { createRouteGuard } = require('../../../server/team/route-guard');
const { STORE_DIRS } = require('../../../server/team/collab-contract');
const { channelAudience, projectAudience } = require('../../../server/team/project-visibility');
const { createTeamCommands, TEAM_TICKET_LIMIT } = require('../../../server/team/team-commands');
const { createTicketHost } = require('../../../server/team/tickets/ticket-host');
const { PROJECT_OPERATIONS, hostParams, validatePayload } = require('../../../services/team/ipc-methods');
const { checkedRuleEvent, projectAnswer } = require('../../../services/team/project-answers');
const { createCollabCast } = require('./team-collab-cast');

const P = 'project_alpha';
const TEAM = 'team_fakeTeam000000000';
const START = Date.parse('2026-12-23T12:00:00.000Z');

const METHOD_OF = new Map(Object.entries(PROJECT_OPERATIONS).map(([method, operation]) => [operation, method]));

function assertClientTakes(operation, params, answer) {
  const method = METHOD_OF.get(operation);
  const payload = validatePayload(method, { team_id: TEAM, ...params });
  assert.equal(payload.ok, true, `the client would send ${method}`);
  assert.deepEqual(hostParams(payload.value), params);
  const taken = projectAnswer(operation, answer, params);
  assert.equal(taken.ok, true, `the client takes the answer of ${operation}: ${JSON.stringify(answer).slice(0, 400)}`);
  for (const key of Object.keys(answer)) if (key !== 'request_id') assert.ok(Object.hasOwn(taken, key), `${operation} answers ${key}, which the client drops`);
}

function createTicketsFixture(t, { env = {}, profile = null, now = START, ticketLimit = null, listLimit = null, storageLimits = null } = {}) {
  const dir = profile ?? fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-tickets-')));
  if (!profile) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cast = createCollabCast();
  const { directory } = cast.fixture;
  const state = { now, auditFails: false, requests: 0 };
  const events = [];
  const audits = [];
  const lines = [];
  const messages = new Map(); // `${channel}/${id}` -> message
  const sessions = { sess_alpha_1: { project_id: P, title: 'Login work', rows: [] }, sess_beta_1: { project_id: 'project_beta', title: 'Beta', rows: [] } };
  const backend = { sessionStore: {
    peekSessionSummary: (id) => (sessions[id] ? { id, project_id: sessions[id].project_id, title: sessions[id].title } : null),
    peekSessionMessages: (id) => sessions[id]?.rows ?? null,
  } };
  const publish = (type, payload, options) => {
    assert.ok(checkedRuleEvent(type, payload), `the client takes ${type}: ${JSON.stringify(payload)}`);
    events.push({ type, payload, to: [...options.audience].sort(), bucket: options.bucket });
  };
  const names = { member_a: 'Ada', member_b: 'Bea', member_owner: 'Olu', member_reader: 'Rae' };
  const host = createTicketHost({
    userDataPath: dir, members: { directory, snapshot: () => ({ projects: [{ project_id: P, state: 'active' }, { project_id: 'project_beta', state: 'active' }] }) },
    audit: (entry) => { if (state.auditFails) return { ok: false }; audits.push(entry); return { ok: true, seq: audits.length }; },
    authorize: cast.authorize, publish, backend: () => backend,
    chat: () => ({ getMessage: (channel, id) => (messages.has(`${channel}/${id}`) ? { ok: true, message: messages.get(`${channel}/${id}`) } : { ok: false }) }),
    channelAudience: (id) => channelAudience(directory, id), sessionAudience: (id) => projectAudience(directory, sessions[id]?.project_id),
    nameOf: (id) => names[id] ?? null, logger: (level, event, fields) => lines.push([level, event, fields]), clock: () => state.now, env, storageLimits,
  });
  t.after(() => host.dispose());
  const commands = createTeamCommands({ store: { snapshot: () => null, rename: () => null }, invites: { create: () => null }, directory, settings: host.commands,
    ...(listLimit ? { listLimiter: createRateLimiter(listLimit) } : {}),
    ticketLimiter: createRateLimiter(ticketLimit ?? { ...TEAM_TICKET_LIMIT, limit: 100_000 }) });
  const receipts = new CommandReceipts({ filePath: path.join(dir, `receipts-${process.hrtime.bigint()}.json`), now: () => state.now });

  // One request as the wire and the router take it.
  async function call(persona, operation, params = {}, { requestId = `req_${state.requests += 1}` } = {}) {
    const checked = validateCommand({ api_version: 1, operation, request_id: requestId, client_id: 'client_1', boot_epoch: 'boot_1', params });
    if (!checked.ok) return hostFailure('invalid', checked.reason);
    const command = checked.value;
    const actor = cast.actors[persona];
    const context = { deviceId: actor.device_id, actor, guard: createRouteGuard({ authorize: cast.authorize, actor }) };
    const wanted = resolveCommand(command);
    const verdict = cast.authorize(actor, wanted.action, wanted.resource);
    if (!verdict.ok) return verdict;
    const answer = await commands.dispatch(command, context, { runReceipt: (one, ctx, run) => receipts.run(one, ctx.deviceId, run), publish });
    if (answer.ok) assertClientTakes(operation, params, answer);
    return answer;
  }
  const ticket = (persona, name, params) => call(persona, `team.project.tickets.${name}`, { project_id: P, ...params });
  const folder = (projectId = P) => path.join(dir, STORE_DIRS.project_tickets, projectId);
  return { dir, cast, state, events, audits, lines, messages, sessions, backend, host, commands, call, ticket, folder,
    reasonOf: (answer) => (answer.ok ? 'ok' : answer.error.reason), advance: (ms) => { state.now += ms; },
    ticketFile: (number) => path.join(folder(), 't', `${number}.json`), takeEvents: () => events.splice(0, events.length) };
}

module.exports = { P, START, createTicketsFixture };
