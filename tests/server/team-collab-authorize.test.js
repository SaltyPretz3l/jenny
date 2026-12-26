'use strict';

// new-test-file: row 223/145 shared authorization cast
//
// The authorization table of the 26 registry rows Phase 0 reserved for rows 223 and 145 (COLLAB_ACTIONS), run against
// the shared cast in helpers/team-collab-cast.js. Every verdict below is written out by hand from the registry's
// columns (OM, OMR, O), the row's minimum project role and the cast's project roles, so a registry or authorizer change
// that moves a cell fails here. The single-owner host is shown unaffected at the end.

const assert = require('node:assert/strict');
const test = require('node:test');

const { PARAM_SCHEMAS } = require('../../server/api-contract');
const { COLLAB_ACTIONS } = require('../../server/team/collab-contract');
const { ACTIONS, OPERATION_ACTIONS, actionForOperation, resolveCommand } = require('../../server/team/operation-registry');
const { createAuthorizer, createSingleOwnerDirectory } = require('../../server/team/authorize');
const { createCollabCast } = require('./helpers/team-collab-cast');

const OK = 'ok';
const REVOKED = 'member_revoked';
const PENDING = 'member_pending';
const FORBIDDEN = 'role_forbidden';
const NOT_FOUND = 'team_not_found';
const CHAT_NOT_FOUND = 'team_chat_not_found';
const READ_ONLY = 'team_project_read_only';
const DELETING = 'team_project_deleting';

const PERSONAS = ['owner', 'admin', 'writer', 'writer2', 'reader', 'read_only', 'pending', 'revoked', 'invite', 'outsider'];

// Each row lists the ten personas in PERSONAS order, for the action's natural resource in project_alpha.
// A writer-level row on a conversation or project: a reader is refused for the project role, a read-only team member
// by the row's own column (OM) before any project check, and the outsider holds no row in alpha.
const WRITER_ROW = [OK, OK, OK, OK, READ_ONLY, FORBIDDEN, PENDING, REVOKED, FORBIDDEN, NOT_FOUND];
// A reader-level row (OMR): every person with a row in alpha passes, the read-only member as a reader.
const READER_ROW = [OK, OK, OK, OK, OK, OK, PENDING, REVOKED, FORBIDDEN, NOT_FOUND];
// An admin-level row (OM): only the two admins; a writer or reader is role_forbidden, never read-only.
const ADMIN_ROW = [OK, OK, FORBIDDEN, FORBIDDEN, FORBIDDEN, FORBIDDEN, PENDING, REVOKED, FORBIDDEN, NOT_FOUND];
// A team-level row (OMR, no project): every active member passes, the outsider included.
const TEAM_READ_ROW = [OK, OK, OK, OK, OK, OK, PENDING, REVOKED, FORBIDDEN, OK];

const EXPECTED_ALPHA = {
  'conversation.message': WRITER_ROW,
  'conversation.queue': WRITER_ROW,
  'conversation.typing': WRITER_ROW,
  'conversation.thread.read': READER_ROW,
  'conversation.thread': WRITER_ROW,
  'conversation.catch_up': WRITER_ROW,
  'conversation.lifecycle': WRITER_ROW,
  'chat.psub.create': WRITER_ROW,
  // The project channel chan_project_alpha: project column none, so a reader passes; the outsider cannot see it and a
  // channel that is not visible reads team_chat_not_found.
  'chat.jenny': [OK, OK, OK, OK, OK, FORBIDDEN, PENDING, REVOKED, FORBIDDEN, CHAT_NOT_FOUND],
  'chat.jenny.project': WRITER_ROW,
  'chat.brief.project': ADMIN_ROW, // row 226: a project channel's daily brief, asked on the channel's project
  'project.brain.read': READER_ROW,
  'project.brain': WRITER_ROW,
  'project.brain.admin': ADMIN_ROW,
  'project.settings.read': READER_ROW,
  'project.settings': ADMIN_ROW,
  'project.changes.read': READER_ROW,
  'project.changes': WRITER_ROW,
  'search.unified': TEAM_READ_ROW,
  'execution.read': TEAM_READ_ROW,
  // Owner column only.
  'execution.manage': [OK, FORBIDDEN, FORBIDDEN, FORBIDDEN, FORBIDDEN, FORBIDDEN, PENDING, REVOKED, FORBIDDEN, FORBIDDEN],
  'project.env.prepare': ADMIN_ROW,
  'project.git.read': READER_ROW,
  'project.git.write': WRITER_ROW,
  'project.runner.read': READER_ROW,
  'project.runner': WRITER_ROW,
  'project.runner.admin': ADMIN_ROW,
  // Row 272: project tickets. A reader comments; the team read-only member reads and follows only.
  'project.tickets.read': READER_ROW,
  'project.tickets.comment': [OK, OK, OK, OK, OK, FORBIDDEN, PENDING, REVOKED, FORBIDDEN, NOT_FOUND],
  'project.tickets': WRITER_ROW,
  'project.tickets.admin': ADMIN_ROW,
  'tickets.mine': TEAM_READ_ROW,
};

// A collab action's natural resource in project_alpha.
function naturalResource(cast, action) {
  const kind = ACTIONS[action].resource;
  if (kind === 'session') return cast.resources.session('sess_alpha_1');
  if (kind === 'project') return cast.resources.project('project_alpha');
  if (kind === 'channel') return cast.resources.channel('chan_project_alpha');
  return cast.resources.team();
}

function verdicts(cast, action, resource) {
  return PERSONAS.map((persona) => cast.verdict(persona, action, resource));
}

test('the cast lists the ten personas in order, each with its own device', () => {
  const cast = createCollabCast();
  assert.deepEqual(cast.PERSONAS, PERSONAS);
  const devices = new Set(PERSONAS.map((persona) => cast.actors[persona].device_id));
  assert.equal(devices.size, PERSONAS.length);
  assert.equal(cast.actors.owner.member_id, 'member_owner');
  assert.equal(cast.actors.invite.member_id, null);
});

test('the expected table names exactly the reserved rows', () => {
  assert.deepEqual(Object.keys(EXPECTED_ALPHA).sort(), [...COLLAB_ACTIONS].sort());
  for (const action of COLLAB_ACTIONS) assert.equal(EXPECTED_ALPHA[action].length, PERSONAS.length, action);
});

test('1: every reserved action on its natural resource in project_alpha, for all ten personas', () => {
  const cast = createCollabCast();
  for (const action of COLLAB_ACTIONS) {
    const got = verdicts(cast, action, naturalResource(cast, action));
    assert.deepEqual(got, EXPECTED_ALPHA[action], action);
  }
});

test('1: thread read and message answer the way the spec words them', () => {
  const cast = createCollabCast();
  const session = cast.resources.session('sess_alpha_1');
  assert.deepEqual(verdicts(cast, 'conversation.thread.read', session),
    [OK, OK, OK, OK, OK, OK, 'member_pending', 'member_revoked', 'role_forbidden', 'team_not_found']);
  // A reader has a row in the project and is refused for the project role; the read-only team member is refused earlier,
  // by its own column (OM), so the reason is role_forbidden and not team_project_read_only.
  assert.equal(cast.verdict('reader', 'conversation.message', session), 'team_project_read_only');
  assert.equal(cast.verdict('read_only', 'conversation.message', session), 'role_forbidden');
});

test('1: a conversation action in a session the lookup does not know is the owner alone (General)', () => {
  const cast = createCollabCast();
  const unknown = cast.resources.session('sess_unknown');
  // An unknown conversation reads as General: the owner passes a reader row there, nobody else sees it.
  assert.equal(cast.verdict('owner', 'conversation.thread.read', unknown), OK);
  for (const persona of ['admin', 'writer', 'writer2', 'reader', 'read_only', 'outsider']) {
    assert.equal(cast.verdict(persona, 'conversation.thread.read', unknown), NOT_FOUND, persona);
  }
});

test('2: cross-project isolation: beta resources are not found for people with no beta row', () => {
  const cast = createCollabCast();
  const rank = { reader: 1, writer: 2, admin: 3 };
  for (const action of COLLAB_ACTIONS) {
    const kind = ACTIONS[action].resource;
    if (kind !== 'session' && kind !== 'project') continue;
    const resource = kind === 'session' ? cast.resources.session('sess_beta_1') : cast.resources.project('project_beta');
    for (const persona of ['owner', 'admin', 'writer', 'reader', 'read_only']) {
      // The owner-any rows are limited to project.delete: nothing reserved here lets the owner into another project.
      const column = ACTIONS[action];
      const expected = persona === 'read_only' && !column.read_only ? FORBIDDEN : NOT_FOUND;
      assert.equal(cast.verdict(persona, action, resource), expected, `${persona} ${action}`);
    }
    // The outsider writes in beta: a row passes at its minimum role, an admin row is role_forbidden.
    const need = ACTIONS[action].project;
    const outsider = rank.writer >= rank[need] ? OK : FORBIDDEN;
    assert.equal(cast.verdict('outsider', action, resource), outsider, `outsider ${action}`);
  }
});

test('2: the outsider is not found in alpha and the alpha people are not found in beta, on the same action', () => {
  const cast = createCollabCast();
  assert.equal(cast.verdict('outsider', 'project.brain', cast.resources.project('project_alpha')), NOT_FOUND);
  assert.equal(cast.verdict('outsider', 'project.brain', cast.resources.project('project_beta')), OK);
  assert.equal(cast.verdict('writer', 'project.brain', cast.resources.project('project_alpha')), OK);
  assert.equal(cast.verdict('writer', 'project.brain', cast.resources.project('project_beta')), NOT_FOUND);
  // A channel of another project reads team_chat_not_found.
  assert.equal(cast.verdict('writer', 'chat.jenny', cast.resources.channel('chan_project_beta')), CHAT_NOT_FOUND);
  assert.equal(cast.verdict('outsider', 'chat.jenny', cast.resources.channel('chan_project_beta')), OK);
});

test('3: a deleting project is not found for every active member, on every project-resource reserved action', () => {
  const cast = createCollabCast();
  const projectActions = COLLAB_ACTIONS.filter((action) => ACTIONS[action].resource === 'project');
  assert.equal(projectActions.length, 20); // row 226: chat.brief.project; row 272: the four ticket rows
  const gone = cast.resources.project('project_gone');
  for (const action of projectActions) {
    for (const persona of ['owner', 'admin', 'writer', 'writer2', 'reader', 'read_only', 'outsider']) {
      // A team-project row (teamProject): the owner's deleting-project exception does not reach it either. The
      // read-only member is refused by the row's column first on an OM row, and not-found on an OMR row; the person
      // in a deleting project is not found because no project role is read from a project that is not active.
      const column = ACTIONS[action];
      const expected = persona === 'read_only' && !column.read_only ? FORBIDDEN : NOT_FOUND;
      assert.equal(cast.verdict(persona, action, gone), expected, `${persona} ${action}`);
    }
    // The column check comes before the project: pending, invite and revoked answer their own reason.
    assert.equal(cast.verdict('pending', action, gone), PENDING, action);
    assert.equal(cast.verdict('invite', action, gone), FORBIDDEN, action);
    assert.equal(cast.verdict('revoked', action, gone), REVOKED, action);
  }
});

test('3: a deleting project still reads for its owner on a row that is not team-project only', () => {
  // Contrast: the existing project.read row (not reserved here) lets the owner see a deleting project read only.
  const cast = createCollabCast();
  assert.equal(cast.verdict('owner', 'project.read', cast.resources.project('project_gone')), OK);
  assert.equal(cast.verdict('owner', 'project.write', cast.resources.project('project_gone')), DELETING);
});

test('4: GPU spend: @Jenny on the team channel is for people who may post, never for a read-only member', () => {
  const cast = createCollabCast();
  const team = cast.resources.channel('chan_team');
  assert.deepEqual(verdicts(cast, 'chat.jenny', team),
    [OK, OK, OK, OK, OK, FORBIDDEN, PENDING, REVOKED, FORBIDDEN, OK]);
  // A custom channel has the team channel's audience.
  assert.deepEqual(verdicts(cast, 'chat.jenny', cast.resources.channel('chan_c_abcdefghijklmnop')),
    [OK, OK, OK, OK, OK, FORBIDDEN, PENDING, REVOKED, FORBIDDEN, OK]);
});

test('4: GPU spend: @Jenny in a project channel also needs a writer of that project', () => {
  const cast = createCollabCast();
  const alpha = cast.resources.project('project_alpha');
  assert.equal(cast.verdict('writer', 'chat.jenny.project', alpha), OK);
  assert.equal(cast.verdict('writer2', 'chat.jenny.project', alpha), OK);
  assert.equal(cast.verdict('reader', 'chat.jenny.project', alpha), READ_ONLY);
  assert.equal(cast.verdict('read_only', 'chat.jenny.project', alpha), FORBIDDEN);
  // The reader may still post in the channel, so the first of the two checks passes and the second refuses.
  assert.equal(cast.verdict('reader', 'chat.jenny', cast.resources.channel('chan_project_alpha')), OK);
});

test('4: GPU spend: @Jenny in a direct conversation is refused by the one function, after visibility', () => {
  // chat.jenny is a no-direct row (row 223, C8): the two participants see the DM and are refused with
  // team_jenny_not_in_dm; everyone else still reads it as not found, so the refusal leaks nothing.
  const cast = createCollabCast();
  const dm = cast.resources.channel('dm_writer_writer2');
  const NOT_IN_DM = 'team_jenny_not_in_dm';
  assert.deepEqual(verdicts(cast, 'chat.jenny', dm),
    [CHAT_NOT_FOUND, CHAT_NOT_FOUND, NOT_IN_DM, NOT_IN_DM, CHAT_NOT_FOUND, FORBIDDEN, PENDING, REVOKED, FORBIDDEN,
      CHAT_NOT_FOUND]);
  // The same two may still post there (chat.write), so only Jenny is refused.
  assert.equal(cast.verdict('writer', 'chat.write', dm), OK);
});

test('5: admin-only rows pass the two project admins; the owner column passes the owner alone', () => {
  const cast = createCollabCast();
  const alpha = cast.resources.project('project_alpha');
  for (const action of ['project.settings', 'project.brain.admin', 'project.env.prepare', 'project.runner.admin']) {
    for (const persona of PERSONAS) {
      assert.equal(cast.verdict(persona, action, alpha) === OK, persona === 'owner' || persona === 'admin', `${persona} ${action}`);
    }
  }
  for (const persona of PERSONAS) {
    assert.equal(cast.verdict(persona, 'execution.manage', cast.resources.team()) === OK, persona === 'owner', persona);
  }
  const readers = ['owner', 'admin', 'writer', 'writer2', 'reader', 'read_only', 'outsider'];
  for (const action of ['execution.read', 'search.unified']) {
    for (const persona of PERSONAS) {
      assert.equal(cast.verdict(persona, action, cast.resources.team()) === OK, readers.includes(persona), `${persona} ${action}`);
    }
  }
});

test('6: a revoked writer is refused on the next call', () => {
  const cast = createCollabCast();
  const session = cast.resources.session('sess_alpha_1');
  assert.equal(cast.verdict('writer', 'conversation.message', session), OK);
  cast.fixture.setState(cast.actors.writer.device_id, 'revoked');
  assert.equal(cast.verdict('writer', 'conversation.message', session), REVOKED);
  assert.equal(cast.verdict('writer2', 'conversation.message', session), OK);
});

test('6: a writer demoted to reader in the project loses message but keeps the thread read', () => {
  const cast = createCollabCast();
  const session = cast.resources.session('sess_alpha_1');
  assert.equal(cast.verdict('writer', 'conversation.message', session), OK);
  cast.fixture.setProjectRole('member_a', 'project_alpha', 'reader');
  assert.equal(cast.verdict('writer', 'conversation.message', session), READ_ONLY);
  assert.equal(cast.verdict('writer', 'conversation.thread.read', session), OK);
  cast.fixture.setProjectRole('member_a', 'project_alpha', null);
  assert.equal(cast.verdict('writer', 'conversation.thread.read', session), NOT_FOUND);
});

test('6: a degraded directory is unavailable for everyone but the owner', () => {
  const cast = createCollabCast();
  const session = cast.resources.session('sess_alpha_1');
  cast.fixture.setDegraded(true);
  for (const persona of PERSONAS.filter((name) => name !== 'owner')) {
    const result = cast.authorize(cast.actors[persona], 'conversation.thread.read', session);
    assert.equal(result.ok, false, persona);
    assert.equal(result.error.reason, 'team_unavailable', persona);
    assert.equal(result.error.retryable, true, persona);
  }
  assert.equal(cast.verdict('owner', 'conversation.thread.read', session), OK);
  cast.fixture.setDegraded(false);
  assert.equal(cast.verdict('writer', 'conversation.thread.read', session), OK);
});

test('7: the single-owner host answers every other action as a fresh single-owner authorizer does', () => {
  const cast = createCollabCast();
  const { authorize, actor } = cast.singleOwner();
  const fresh = createAuthorizer({ directory: createSingleOwnerDirectory() }).authorize;
  const resourceFor = (kind) => {
    if (kind === 'device' || kind === 'invite') return { kind, id: actor.device_id };
    if (kind === 'channel') return { kind, id: 'chan_team' };
    return { kind, id: kind === 'team' ? '' : `${kind}_1` };
  };
  const others = Object.keys(ACTIONS).filter((action) => !COLLAB_ACTIONS.includes(action));
  assert.ok(others.length > 50);
  for (const action of others) {
    const resource = resourceFor(ACTIONS[action].resource);
    assert.deepEqual(authorize(actor, action, resource), fresh(actor, action, resource), action);
  }
});

test('7: every reserved action is ok for the single owner on its own kind of resource, except the team-project rows', () => {
  const cast = createCollabCast();
  const { authorize, actor } = cast.singleOwner();
  for (const action of COLLAB_ACTIONS) {
    const kind = ACTIONS[action].resource;
    const resource = kind === 'channel' ? { kind, id: 'chan_team' } : { kind, id: kind === 'team' ? '' : `${kind}_1` };
    const result = authorize(actor, action, resource);
    if (kind === 'project') {
      // OPEN QUESTION (report): the spec expected ok here. Phase 0 put every new project-resource row in
      // TEAM_PROJECT_ONLY, and a team-project row needs an active team project, which the single-owner directory (it
      // has no projectState) never has, so these rows read team_not_found on a single-owner host. That keeps the
      // new project operations unreachable there; the registry is asserted as it is.
      assert.equal(result.ok, false, action);
      assert.equal(result.error.reason, NOT_FOUND, action);
    } else {
      assert.deepEqual(result, { ok: true }, action);
    }
  }
});

test('7: no reserved action has an operation mapped unless that operation has a parameter schema', () => {
  // An operation with no PARAM_SCHEMAS entry cannot be validated, so no command reaches it; a reserved row mapped
  // before its schema exists would be reachable on a single-owner host with nothing guarding it.
  for (const [operation, entry] of Object.entries(OPERATION_ACTIONS)) {
    if (typeof entry !== 'string' || !COLLAB_ACTIONS.includes(entry)) continue;
    assert.ok(Object.hasOwn(PARAM_SCHEMAS, operation), `${operation} -> ${entry} has no PARAM_SCHEMAS entry`);
  }
});

// Row 223 Phase 4: the per-operation mapping on top of EXPECTED_ALPHA. An operation maps to its planned action
// (actionForOperation), the command names that action's resource (resolveCommand: the envelope session, a project id or
// a channel id), and each persona's verdict on it is the action's row in the table above, not a second table.
const OPERATION_ROWS = [
  ['team.project.brief.get', 'project.brain.read'],
  ['team.project.decisions.list', 'project.brain.read'],
  ['team.project.brief.set', 'project.brain'],
  ['team.project.decisions.add', 'project.brain'],
  ['team.project.decisions.update', 'project.brain'],
  ['team.project.decisions.archive', 'project.brain'],
  ['team.project.decisions.delete', 'project.brain.admin'],
  ['team.project.decisions.restore', 'project.brain.admin'],
  ['team.project.catch_up', 'conversation.catch_up'],
  ['team.project.catch_up_cancel', 'conversation.catch_up'],
  ['team.chat.catch_up', 'chat.jenny'],
  ['team.chat.catch_up_cancel', 'chat.jenny'],
  // Row 145 E1: the execution switchboard.
  ['team.execution.status', 'execution.read'],
  ['team.execution.set', 'execution.manage'],
  ['team.project.execution.set', 'project.settings'],
  ['team.project.env.prepare', 'project.env.prepare'],
  // Row 272: project tickets.
  ...['list', 'get', 'activity', 'seen', 'follow'].map((name) => [`team.project.tickets.${name}`, 'project.tickets.read']),
  ...['comment', 'comment_edit', 'comment_delete'].map((name) => [`team.project.tickets.${name}`, 'project.tickets.comment']),
  ...['create', 'update', 'suggestion'].map((name) => [`team.project.tickets.${name}`, 'project.tickets']),
  ...['delete', 'restore', 'trash'].map((name) => [`team.project.tickets.${name}`, 'project.tickets.admin']),
  ['team.tickets.mine', 'tickets.mine'],
  ['team.tickets.sources', 'tickets.mine'],
];

// The command a client sends for `operation`, aimed at project_alpha (its conversation or project channel).
function commandFor(operation, channelId = 'chan_project_alpha') {
  if (operation === 'team.project.catch_up' || operation === 'team.project.catch_up_cancel') {
    const extra = operation.endsWith('_cancel') ? { catch_up_id: 'cu_AAAAAAAAAAAAAAAA' } : {};
    return { operation, session_id: 'sess_alpha_1', params: { project_id: 'project_alpha', session_id: 'sess_alpha_1', ...extra } };
  }
  if (operation === 'team.chat.catch_up') return { operation, params: { channel_id: channelId } };
  if (operation === 'team.chat.catch_up_cancel') return { operation, params: { channel_id: channelId, catch_up_id: 'cu_AAAAAAAAAAAAAAAA' } };
  return { operation, params: { project_id: 'project_alpha' } };
}

test('8: each brain and catch-up operation maps to its planned action and resource, and every persona gets that row', () => {
  const cast = createCollabCast();
  for (const [operation, action] of OPERATION_ROWS) {
    assert.equal(actionForOperation(operation, {}), action, operation);
    const resolved = resolveCommand(commandFor(operation));
    assert.equal(resolved.action, action, operation);
    assert.deepEqual(resolved.resource, naturalResource(cast, action), `${operation}: the row's own resource`);
    assert.deepEqual(verdicts(cast, resolved.action, resolved.resource), EXPECTED_ALPHA[action], operation);
    // The same operation is a registry-mapped, schema-checked command (a validated command is all the router sees).
    assert.ok(Object.hasOwn(PARAM_SCHEMAS, operation), `${operation} has a parameter schema`);
  }
});

test('8: readers and the read-only member are refused every brain write and the conversation catch-up', () => {
  const cast = createCollabCast();
  const writes = OPERATION_ROWS.filter(([, action]) => action === 'project.brain' || action === 'project.brain.admin'
    || action === 'conversation.catch_up');
  assert.equal(writes.length, 8); // + team.project.catch_up_cancel
  for (const [operation] of writes) {
    const { action, resource } = resolveCommand(commandFor(operation));
    // A reader is refused for the project role; the read-only member by the row's own column, before the project.
    assert.equal(cast.verdict('reader', action, resource), action === 'project.brain.admin' ? FORBIDDEN : READ_ONLY, operation);
    assert.equal(cast.verdict('read_only', action, resource), FORBIDDEN, operation);
    assert.equal(cast.verdict('outsider', action, resource), NOT_FOUND, operation);
  }
  // Both reads stay open to the reader and the read-only member (the project's readers), never to the outsider.
  for (const operation of ['team.project.brief.get', 'team.project.decisions.list']) {
    const { action, resource } = resolveCommand(commandFor(operation));
    for (const persona of ['reader', 'read_only']) assert.equal(cast.verdict(persona, action, resource), OK, `${persona} ${operation}`);
    assert.equal(cast.verdict('outsider', action, resource), NOT_FOUND, operation);
  }
  // A channel recap spends a GPU turn: a reader may be in the channel (chat.jenny) but is refused the project's row
  // (chat.jenny.project, which the coordinator asks on the channel's project); the read-only member is refused both.
  const alpha = cast.resources.project('project_alpha');
  assert.equal(cast.verdict('reader', 'chat.jenny.project', alpha), READ_ONLY);
  assert.equal(cast.verdict('read_only', 'chat.jenny.project', alpha), FORBIDDEN);
  assert.equal(cast.verdict('read_only', 'chat.jenny', cast.resources.channel('chan_project_alpha')), FORBIDDEN);
});

test('8: only the two project admins pass delete and restore; a writer writes and archives but never deletes', () => {
  const cast = createCollabCast();
  for (const operation of ['team.project.decisions.delete', 'team.project.decisions.restore']) {
    const { action, resource } = resolveCommand(commandFor(operation));
    for (const persona of PERSONAS) {
      assert.equal(cast.verdict(persona, action, resource) === OK, persona === 'owner' || persona === 'admin', `${persona} ${operation}`);
    }
    for (const persona of ['writer', 'writer2']) assert.equal(cast.verdict(persona, action, resource), FORBIDDEN, `${persona} ${operation}`);
  }
  for (const operation of ['team.project.brief.set', 'team.project.decisions.add', 'team.project.decisions.update',
    'team.project.decisions.archive']) {
    const { action, resource } = resolveCommand(commandFor(operation));
    for (const persona of ['owner', 'admin', 'writer', 'writer2']) assert.equal(cast.verdict(persona, action, resource), OK, `${persona} ${operation}`);
  }
});

test('8: a channel recap in a direct conversation is refused to its two people, and not found to everyone else', () => {
  const cast = createCollabCast();
  const dm = cast.resources.channel('dm_writer_writer2').id;
  const { action, resource } = resolveCommand(commandFor('team.chat.catch_up', dm));
  assert.equal(action, 'chat.jenny');
  assert.equal(cast.verdict('writer', action, resource), 'team_jenny_not_in_dm');
  assert.equal(cast.verdict('writer2', action, resource), 'team_jenny_not_in_dm');
  for (const persona of ['owner', 'admin', 'reader', 'outsider']) assert.equal(cast.verdict(persona, action, resource), CHAT_NOT_FOUND, persona);
});
