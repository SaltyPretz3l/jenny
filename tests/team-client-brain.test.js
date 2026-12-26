'use strict';

// new-test-file: row 223 Phase 4 on the member client (the project brain and Catch me up): ten IPC methods with closed
// payload and answer checks, the brain_changed push and the catch_up chat frame. No existing client test file covers
// these surfaces, and team-client-collab, team-ipc-contract and team-project-ipc are at or near the line cap.
//
// Payloads run through the real validator and, once, through the real main handlers over a real host (nothing may be
// sent); the answers run through project-answers.js and the real team projects client over a fake manager; the chat
// method and the frame run through the real chat client behind tests/helpers/team-chat-fake-host.js.

const assert = require('node:assert/strict');
const test = require('node:test');

const TEAM_DESCRIPTORS = require('../services/ipc-contract/descriptors-team');
const { CHAT_OPERATIONS, PROJECT_OPERATIONS, validatePayload } = require('../services/team/ipc-methods');
const { checkedRuleEvent, projectAnswer } = require('../services/team/project-answers');
const { createTeamProjects } = require('../services/team/team-projects');
const { registerTeam } = require('../services/main/team-registration');
const { parseInvite } = require('../server/team/invites');
const { createTeamClientHost } = require('./helpers/team-client-host');
const { ME, OTHER, setupChatClient, settleChats } = require('./helpers/team-chat-fake-host');

const TEAM = 'team_fakeTeam000000000';
const PROJECT = 'project_alpha';
const OTHER_PROJECT = 'project_beta';
const SESSION = 'sess_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ROOT = 'msg_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const DEC = 'dec_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const DEC2 = 'dec_01ARZ3NDEKTSV4RRFFQ69G5FAW';
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const decId = (n) => `dec_01ARZ3NDEKTSV4RRFFQ69G5F${CROCKFORD[n % 32]}${CROCKFORD[Math.floor(n / 32)]}`;
const CUID = 'cu_AAAAAAAAAAAAAAAA';
const AT = '2026-12-07T10:00:00.000Z';
const LATER = '2026-12-07T11:00:00.000Z';
const PROJECT_CHANNEL = `chan_${PROJECT}`; // a project's channel is `chan_<project_id>`

const turn = () => new Promise((resolve) => { setImmediate(resolve); });
const refused = (answer, reason) => answer.ok === false && answer.error.reason === reason;
const ok = (method, payload) => validatePayload(method, payload);
const ref = (kind) => (kind === 'message' ? { kind: 'message', channel_id: PROJECT_CHANNEL, message_id: ROOT }
  : { kind: 'turn', session_id: SESSION, message_id: 'msg_1' });

const BASE = { team_id: TEAM, project_id: PROJECT };
const CHANGE = { ...BASE, expected_rev: 3, decision_id: DEC };
const BRAIN_METHODS = ['projectBriefGet', 'projectDecisionsList', 'projectBriefSet', 'projectDecisionAdd', 'projectDecisionUpdate',
  'projectDecisionArchive', 'projectDecisionDelete', 'projectDecisionRestore', 'projectCatchUp'];

// ----------------------------------------------------------------------------- the tables

test('the nine project methods and chatCatchUp each have a descriptor and one host operation', () => {
  const expected = { projectBriefGet: 'team.project.brief.get', projectDecisionsList: 'team.project.decisions.list',
    projectBriefSet: 'team.project.brief.set', projectDecisionAdd: 'team.project.decisions.add',
    projectDecisionUpdate: 'team.project.decisions.update', projectDecisionArchive: 'team.project.decisions.archive',
    projectDecisionDelete: 'team.project.decisions.delete', projectDecisionRestore: 'team.project.decisions.restore',
    projectCatchUp: 'team.project.catch_up', projectCatchUpCancel: 'team.project.catch_up_cancel' };
  for (const [method, operation] of Object.entries(expected)) assert.equal(PROJECT_OPERATIONS[method], operation, method);
  assert.equal(CHAT_OPERATIONS.chatCatchUp, 'team.chat.catch_up');
  assert.equal(CHAT_OPERATIONS.chatCatchUpCancel, 'team.chat.catch_up_cancel');
  const kebab = (name) => name.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`);
  for (const method of [...Object.keys(expected), 'chatCatchUp']) {
    assert.deepEqual({ ...TEAM_DESCRIPTORS[`team.${method}`] }, { kind: 'invoke', channel: `team:${kebab(method)}` }, method);
  }
});

// ----------------------------------------------------------------------------- payloads

test('projectBriefGet and projectDecisionsList take exactly a team and a project', () => {
  for (const method of ['projectBriefGet', 'projectDecisionsList']) {
    assert.deepEqual(ok(method, BASE), { ok: true, value: BASE });
    for (const bad of [{ team_id: TEAM }, { ...BASE, extra: 1 }, { ...BASE, project_id: 'chan_team' }, { ...BASE, project_id: 'project_general' },
      { ...BASE, team_id: 'nope' }, null, [], 'x']) assert.equal(ok(method, bad).ok, false, `${method} ${JSON.stringify(bad)}`);
  }
});

test('projectBriefSet: a revision, a brief of at most 12,000 code points and the JENNY.md switch, closed', () => {
  const good = { ...BASE, expected_rev: 0, text: 'Ship it\n\tin steps', include_jenny_md: true };
  assert.deepEqual(ok('projectBriefSet', good), { ok: true, value: good });
  assert.equal(ok('projectBriefSet', { ...good, text: '' }).ok, true);
  assert.equal(ok('projectBriefSet', { ...good, text: '\u{1F600}'.repeat(12000) }).ok, true, 'code points, not units');
  const bad = [{ ...good, text: 'x'.repeat(12001) }, { ...good, text: '\u{1F600}'.repeat(12001) }, { ...good, text: 5 }, { ...good, text: 'a\u0007b' },
    { ...good, text: 'a\ud800' }, { ...good, expected_rev: -1 }, { ...good, expected_rev: 1.5 }, { ...good, expected_rev: '1' },
    { ...good, include_jenny_md: 'yes' }, { ...good, extra: 1 }, { ...good, project_id: 'x' }];
  for (const key of ['expected_rev', 'text', 'include_jenny_md', 'project_id']) { const { [key]: _gone, ...rest } = good; bad.push(rest); }
  for (const payload of bad) assert.equal(ok('projectBriefSet', payload).ok, false, JSON.stringify(payload).slice(0, 120));
});

test('projectDecisionAdd: a title of 1 to 120 code points, a body of at most 1,000, an optional closed source_ref', () => {
  const good = { ...BASE, expected_rev: 1, title: 'Use Postgres', body: 'Because it is boring.\nAnd good.' };
  assert.deepEqual(ok('projectDecisionAdd', good), { ok: true, value: good });
  assert.equal(ok('projectDecisionAdd', { ...good, body: '' }).ok, true);
  assert.equal(ok('projectDecisionAdd', { ...good, title: '\u{1F600}'.repeat(120), body: '\u{1F600}'.repeat(1000) }).ok, true);
  for (const kind of ['message', 'turn']) assert.equal(ok('projectDecisionAdd', { ...good, source_ref: ref(kind) }).ok, true, kind);
  const bad = [{ ...good, title: '' }, { ...good, title: '   ' }, { ...good, title: 'x'.repeat(121) }, { ...good, title: 'two\nlines' },
    { ...good, title: 'bell\u0007' }, { ...good, title: 'a\ud800' }, { ...good, title: 7 }, { ...good, body: 'x'.repeat(1001) },
    { ...good, body: 'a\u0007' }, { ...good, body: null }, { ...good, expected_rev: -1 }, { ...good, extra: 1 },
    { ...good, source_ref: null }, { ...good, source_ref: {} }, { ...good, source_ref: { kind: 'file', path: 'a' } },
    { ...good, source_ref: { ...ref('message'), extra: 1 } }, { ...good, source_ref: { ...ref('message'), channel_id: '../x' } },
    { ...good, source_ref: { ...ref('message'), message_id: 'msg_1' } }, { ...good, source_ref: { kind: 'message', channel_id: PROJECT_CHANNEL } },
    { ...good, source_ref: { ...ref('turn'), session_id: 'chan_team' } }, { ...good, source_ref: { ...ref('turn'), message_id: 'has space' } },
    { ...good, source_ref: { kind: 'turn', channel_id: PROJECT_CHANNEL, message_id: 'msg_1' } }, { ...good, source_ref: 'message' }];
  for (const key of ['title', 'body', 'expected_rev']) { const { [key]: _gone, ...rest } = good; bad.push(rest); }
  for (const payload of bad) assert.equal(ok('projectDecisionAdd', payload).ok, false, JSON.stringify(payload).slice(0, 160));
});

test('projectDecisionUpdate needs at least one of title and body; the three state changes take only the decision', () => {
  const update = { ...CHANGE, title: 'New title' };
  assert.deepEqual(ok('projectDecisionUpdate', update), { ok: true, value: update });
  assert.equal(ok('projectDecisionUpdate', { ...CHANGE, body: '' }).ok, true);
  assert.equal(ok('projectDecisionUpdate', { ...CHANGE, title: 'T', body: 'B' }).ok, true);
  const bad = [CHANGE, { ...update, title: '' }, { ...update, body: 'x'.repeat(1001) }, { ...update, decision_id: 'dec_x' },
    { ...update, decision_id: 'msg_01ARZ3NDEKTSV4RRFFQ69G5FAV' }, { ...update, expected_rev: -1 }, { ...update, extra: 1 }];
  for (const payload of bad) assert.equal(ok('projectDecisionUpdate', payload).ok, false, JSON.stringify(payload));
  for (const method of ['projectDecisionArchive', 'projectDecisionDelete', 'projectDecisionRestore']) {
    assert.deepEqual(ok(method, CHANGE), { ok: true, value: CHANGE });
    const worse = [{ ...CHANGE, title: 'x' }, { ...CHANGE, decision_id: 'dec_x' }, { ...CHANGE, decision_id: DEC.toLowerCase() },
      { ...CHANGE, expected_rev: 1.5 }, { ...CHANGE, project_id: 'nope' }, { ...BASE, decision_id: DEC }, { ...BASE, expected_rev: 1 }];
    for (const payload of worse) assert.equal(ok(method, payload).ok, false, `${method} ${JSON.stringify(payload)}`);
  }
});

test('projectCatchUp takes a project and a conversation; chatCatchUp a channel and an optional thread root', () => {
  const up = { ...BASE, session_id: SESSION };
  assert.deepEqual(ok('projectCatchUp', up), { ok: true, value: up });
  for (const bad of [BASE, { ...up, session_id: 'chan_team' }, { ...up, root_id: ROOT }, { ...up, extra: 1 }, { ...up, project_id: 'x' }]) {
    assert.equal(ok('projectCatchUp', bad).ok, false, JSON.stringify(bad));
  }
  const chat = { team_id: TEAM, channel_id: 'chan_team' };
  assert.deepEqual(ok('chatCatchUp', chat), { ok: true, value: chat });
  assert.deepEqual(ok('chatCatchUp', { ...chat, root_id: ROOT }), { ok: true, value: { ...chat, root_id: ROOT } });
  for (const bad of [{ team_id: TEAM }, { ...chat, channel_id: '../etc' }, { ...chat, root_id: 'msg_1' }, { ...chat, root_id: null },
    { ...chat, extra: 1 }, { ...chat, session_id: SESSION }, { ...chat, team_id: 'nope' }, null, []]) {
    assert.equal(ok('chatCatchUp', bad).ok, false, JSON.stringify(bad));
  }
});

// A real host behind the real main handlers: every bad payload is refused with not one host request.
test('a bad payload for any of the ten methods is refused in main with zero host requests', async (t) => {
  const host = await createTeamClientHost(t);
  const handlers = new Map();
  const shutdown = [];
  t.after(() => Promise.allSettled(shutdown.map((task) => task())));
  registerTeam({ handle: (channel, fn) => handlers.set(channel, fn) }, {
    featureFlags: { team: true }, userDataPath: host.userData, getSecureStore: () => host.secureStore, readOfflineMode: () => 'disabled',
    sendBridgeEvent: (path, payload) => { if (path === 'team.onState') host.states.push(JSON.parse(JSON.stringify(payload))); },
    authorization: { authorize: () => true }, getMainLifecycle: () => ({ registerShutdownTask: (task) => shutdown.push(task) }),
    log: host.log, serviceOptions: host.serviceOptions(),
  });
  const kebab = (name) => name.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`);
  const call = (method, payload) => handlers.get(`team:${kebab(method)}`)({ sender: {} }, payload);
  const { invite } = await host.invite({ kind: 'owner_first' });
  const teamId = parseInvite(invite).team_id;
  assert.equal((await call('join', { invite, display_name: 'Olive Owner', label: 'Desk' })).ok, true);
  await host.waitForState(teamId, 'online');
  const before = host.env.logs.length;
  const spawns = host.memberSpawner.spawns.length;
  const team = { team_id: teamId, project_id: PROJECT };
  const bad = [['projectBriefGet', { ...team, extra: 1 }], ['projectDecisionsList', { team_id: teamId }],
    ['projectBriefSet', { ...team, expected_rev: 0, text: 'x'.repeat(12001), include_jenny_md: false }],
    ['projectBriefSet', { ...team, expected_rev: -1, text: '', include_jenny_md: false }],
    ['projectDecisionAdd', { ...team, expected_rev: 0, title: '', body: '' }],
    ['projectDecisionAdd', { ...team, expected_rev: 0, title: 'T', body: '', source_ref: { kind: 'file' } }],
    ['projectDecisionUpdate', { ...team, expected_rev: 0, decision_id: DEC }],
    ['projectDecisionArchive', { ...team, expected_rev: 0, decision_id: 'dec_x' }],
    ['projectDecisionDelete', { ...team, expected_rev: 0 }], ['projectDecisionRestore', { ...team, expected_rev: 0, decision_id: DEC, extra: 1 }],
    ['projectCatchUp', { ...team, session_id: 'nope' }], ['chatCatchUp', { team_id: teamId, channel_id: '../x' }],
    ['chatCatchUp', { team_id: teamId, channel_id: 'chan_team', root_id: 'msg_1' }]];
  for (const [method, payload] of bad) {
    const answer = await call(method, payload);
    assert.equal(answer.ok, false, `${method} ${JSON.stringify(payload).slice(0, 80)}`);
    assert.equal(answer.error.code, 'invalid_request', method);
  }
  assert.deepEqual(host.env.logs.slice(before).filter((line) => line.event.startsWith('team_command')), []);
  assert.equal(host.memberSpawner.spawns.length, spawns);
});

// ----------------------------------------------------------------------------- answers

const BRIEF = (extra = {}) => ({ text: 'Ship it', updated_by: ME.member_id, updated_at: AT, rev: 2, include_jenny_md: false, ...extra });
const DECISION = (extra = {}) => ({ id: DEC, title: 'Use Postgres', body: 'Because.', created_by: ME.member_id, created_at: AT,
  updated_at: LATER, source_ref: null, archived: false, ...extra });
const WRITES = ['set', 'add', 'update', 'archive', 'delete', 'restore'];
const writeOperation = (name) => (name === 'set' ? 'team.project.brief.set' : `team.project.decisions.${name}`);
const asked = { project_id: PROJECT };
const invalid = (answer) => refused(answer, 'team_answer_invalid');

// L25. Fault: a key the brain's answers do not name was dropped, not refused as the other closed answers do.
test('every brain answer is rebuilt from its checked fields, and one with a key it does not name is refused', () => {
  const refused = (answer) => answer.ok === false && answer.error.reason === 'team_answer_invalid';
  const full = { ok: true, rev: 4, brief: BRIEF(), decisions: [DECISION(), DECISION({ id: DEC2, source_ref: ref('message'), archived: true }),
    DECISION({ id: 'dec_01ARZ3NDEKTSV4RRFFQ69G5FAX', source_ref: ref('turn'), body: '' })] };
  for (const name of WRITES) {
    assert.deepEqual(projectAnswer(writeOperation(name), structuredClone(full), asked), full, name);
    assert.ok(refused(projectAnswer(writeOperation(name), { ...full, leak: 1 }, asked)), name);
  }
  assert.deepEqual(projectAnswer('team.project.brief.get', { ok: true, rev: 4, brief: BRIEF(), jenny_md_available: true }, asked),
    { ok: true, rev: 4, brief: BRIEF(), jenny_md_available: true });
  assert.deepEqual(projectAnswer('team.project.decisions.list', { ok: true, rev: 0, decisions: [] }, asked), { ok: true, rev: 0, decisions: [] });
  assert.ok(refused(projectAnswer('team.project.brief.get', { ok: true, rev: 4, brief: BRIEF(), jenny_md_available: true, leak: 1 }, asked)));
  assert.ok(refused(projectAnswer('team.project.decisions.list', { ok: true, rev: 0, decisions: [], leak: 1 }, asked)));
  const fresh = BRIEF({ text: '', updated_by: null, updated_at: null, rev: 0 });
  assert.deepEqual(projectAnswer('team.project.brief.get', { ok: true, rev: 0, brief: fresh, jenny_md_available: false }, asked).brief, fresh);
  const thirty = Array.from({ length: 30 }, (_, n) => DECISION({ id: decId(n) }));
  assert.equal(new Set(thirty.map((one) => one.id)).size, 30, 'the fixture ids are distinct');
  assert.equal(projectAnswer('team.project.decisions.list', { ok: true, rev: 1, decisions: thirty }, asked).ok, true, '30 decisions pass');
});

test('a brain answer that fails any check is the invalid answer, whatever the operation', () => {
  const good = { ok: true, rev: 4, brief: BRIEF(), decisions: [DECISION()] };
  const thirtyOne = Array.from({ length: 31 }, (_, n) => DECISION({ id: decId(n) }));
  const decisionBad = [{ id: 'dec_x' }, { id: DEC.toLowerCase() }, { id: 'msg_01ARZ3NDEKTSV4RRFFQ69G5FAV' }, { id: undefined }, { title: '' }, { title: 'x'.repeat(121) },
    { title: 'two\nlines' }, { body: 'x'.repeat(1001) }, { body: 'a\u0007' }, { body: undefined }, { created_by: 'someone' }, { created_at: 'yesterday' },
    { updated_at: 'now' }, { updated_at: '2026-12-07T09:00:00.000Z' }, { archived: 'no' }, { archived: undefined }, { extra: 1 },
    { source_ref: undefined }, { source_ref: {} }, { source_ref: { kind: 'file', path: 'a' } }, { source_ref: { ...ref('message'), extra: 1 } },
    { source_ref: { kind: 'message', channel_id: PROJECT_CHANNEL } }, { source_ref: { ...ref('message'), channel_id: 'chan_nope' } },
    { source_ref: { ...ref('message'), message_id: 'msg_1' } }, { source_ref: { ...ref('turn'), session_id: 'chan_team' } },
    { source_ref: { kind: 'turn', channel_id: PROJECT_CHANNEL, message_id: 'msg_1' } }, { source_ref: 'message' },
    // The wrong project: a source in another project's channel or sub-channel.
    { source_ref: { ...ref('message'), channel_id: `chan_${OTHER_PROJECT}` } },
    { source_ref: { ...ref('message'), channel_id: `chan_psub_${OTHER_PROJECT}_abcdefghijklmnop` } }];
  const briefBad = [{ text: 'x'.repeat(12001) }, { text: '\u{1F600}'.repeat(12001) }, { text: 5 }, { text: 'a\u0007' }, { text: 'a\ud800' },
    { updated_by: 'someone' }, { updated_by: null }, { updated_at: null }, { updated_at: 'yesterday' }, { rev: -1 }, { rev: 'x' },
    { include_jenny_md: 'no' }, { include_jenny_md: undefined }, { extra: 1 }, { rev: undefined }];
  const answers = [{ ...good, rev: -1 }, { ...good, rev: 'x' }, { ...good, rev: undefined }, { ...good, brief: undefined }, { ...good, brief: null },
    { ...good, decisions: undefined }, { ...good, decisions: 'x' }, { ...good, decisions: [null] }, { ...good, decisions: thirtyOne },
    { ...good, decisions: [DECISION(), DECISION()] },
    ...decisionBad.map((change) => ({ ...good, decisions: [DECISION(change)] })),
    ...briefBad.map((change) => ({ ...good, brief: BRIEF(change) }))];
  for (const [index, answer] of answers.entries()) {
    for (const name of WRITES) assert.ok(invalid(projectAnswer(writeOperation(name), answer, asked)), `${name} #${index}`);
  }
  assert.ok(invalid(projectAnswer('team.project.decisions.list', { ok: true, rev: 1, decisions: thirtyOne }, asked)), '31 decisions');
  assert.ok(invalid(projectAnswer('team.project.decisions.list', { ok: true, rev: 1, decisions: [DECISION({ source_ref: { ...ref('message'),
    channel_id: `chan_${OTHER_PROJECT}` } })] }, asked)), 'a source in another project');
  assert.equal(projectAnswer('team.project.decisions.list', { ok: true, rev: 1, decisions: [DECISION({ source_ref: { ...ref('message'),
    channel_id: `chan_psub_${PROJECT}_abcdefghijklmnop` } })] }, asked).ok, true, 'a source in its own sub-channel');
  assert.ok(invalid(projectAnswer('team.project.brief.get', { ok: true, rev: 1, brief: BRIEF({ text: 'x'.repeat(12001) }), jenny_md_available: true }, asked)));
  assert.ok(invalid(projectAnswer('team.project.brief.get', { ok: true, rev: 1, brief: BRIEF({ extra: 1 }), jenny_md_available: true }, asked)));
  assert.ok(invalid(projectAnswer('team.project.brief.get', { ok: true, rev: 1, brief: BRIEF(), jenny_md_available: 'yes' }, asked)));
  assert.ok(invalid(projectAnswer('team.project.brief.get', { ok: true, rev: 1, brief: BRIEF() }, asked)));
  assert.ok(invalid(projectAnswer('team.project.decisions.list', { ok: true, decisions: [] }, asked)));
});

test('a catch_up answer is exactly its id, cu_ and 16 URL-safe characters; a host refusal keeps only code and reason', () => {
  assert.deepEqual(projectAnswer('team.project.catch_up', { ok: true, catch_up_id: CUID }, asked), { ok: true, catch_up_id: CUID });
  // Its cancel answers whether something was ended, and nothing else.
  for (const cancelled of [true, false]) assert.deepEqual(projectAnswer('team.project.catch_up_cancel', { ok: true, cancelled }, asked), { ok: true, cancelled });
  for (const bad of [{ ok: true }, { ok: true, cancelled: 1 }, { ok: true, cancelled: true, leak: 1 }]) assert.ok(invalid(projectAnswer('team.project.catch_up_cancel', bad, asked)), JSON.stringify(bad));
  assert.ok(invalid(projectAnswer('team.project.catch_up', { ok: true, catch_up_id: CUID, leak: 1 }, asked)), 'a key it does not name');
  for (const id of ['cu_AAAAAAAAAAAAAAA', 'cu_AAAAAAAAAAAAAAAAA', 'xx_AAAAAAAAAAAAAAAA', 'cu_AAAAAAAAAAAAAAA!', 'cu_', '', 7, null, undefined, ['cu_AAAAAAAAAAAAAAAA']]) {
    assert.ok(invalid(projectAnswer('team.project.catch_up', { ok: true, catch_up_id: id }, asked)), String(id));
  }
  assert.deepEqual(projectAnswer('team.project.brief.set', { ok: false, error: { code: 'CMP-HOST-0003', reason: 'team_brain_conflict', secret: 'x' } }, asked),
    { ok: false, error: { code: 'CMP-HOST-0003', reason: 'team_brain_conflict' } });
});

// ----------------------------------------------------------------------------- the project client

function fakeProjects(answer) {
  let handler = () => {};
  const sent = [];
  const manager = { snapshot: () => ({ state: 'online', member_state: 'active', role: 'member' }),
    onEvent: (fn) => { handler = fn; return () => {}; },
    command: async (operation, params, options) => { sent.push({ operation, params, options }); return answer(operation, params); } };
  const pushes = [];
  const logs = [];
  const timers = { setTimeout: () => ({ unref() {} }), clearTimeout() {} };
  const projects = createTeamProjects({ push: (p) => pushes.push(p), log: (level, event, fields) => logs.push({ level, event, fields }), timers });
  projects.connectionChanged(TEAM, manager);
  return { projects, pushes, logs, sent, fire: (event) => handler(event) };
}
const brainAnswer = (operation) => {
  if (operation === 'team.project.brief.get') return { ok: true, rev: 3, brief: BRIEF(), jenny_md_available: false };
  if (operation === 'team.project.decisions.list') return { ok: true, rev: 3, decisions: [DECISION()] };
  if (operation === 'team.project.catch_up') return { ok: true, catch_up_id: CUID };
  return operation.startsWith('team.project.') ? { ok: true, rev: 4, brief: BRIEF(), decisions: [DECISION()] } : { ok: true };
};

test('each project brain method sends its one host operation with the host params and answers the checked result', async () => {
  const f = fakeProjects(brainAnswer);
  const calls = [['projectBriefGet', {}, 'team.project.brief.get'], ['projectDecisionsList', {}, 'team.project.decisions.list'],
    ['projectBriefSet', { expected_rev: 3, text: 'T', include_jenny_md: true }, 'team.project.brief.set'],
    ['projectDecisionAdd', { expected_rev: 3, title: 'T', body: 'B', source_ref: ref('message') }, 'team.project.decisions.add'],
    ['projectDecisionUpdate', { expected_rev: 3, decision_id: DEC, body: 'B' }, 'team.project.decisions.update'],
    ['projectDecisionArchive', { expected_rev: 3, decision_id: DEC }, 'team.project.decisions.archive'],
    ['projectDecisionDelete', { expected_rev: 3, decision_id: DEC }, 'team.project.decisions.delete'],
    ['projectDecisionRestore', { expected_rev: 3, decision_id: DEC }, 'team.project.decisions.restore']];
  for (const [method, params, operation] of calls) {
    const before = f.sent.length;
    const answer = await f.projects.call(method, { team_id: TEAM, project_id: PROJECT, ...params });
    assert.equal(answer.ok, true, `${method} ${JSON.stringify(answer)}`);
    const sent = f.sent.slice(before).filter((one) => one.operation === operation);
    assert.deepEqual(sent.map((one) => one.params), [{ project_id: PROJECT, ...params }], method);
    assert.equal(sent[0].options, undefined, `${method} carries no conversation envelope`);
  }
  assert.deepEqual(await f.projects.call('projectBriefGet', { team_id: TEAM, project_id: PROJECT }),
    { ok: true, rev: 3, brief: BRIEF(), jenny_md_available: false });
  await f.projects.stopAll();
});

test('projectCatchUp sends the project and the conversation, and the envelope names the conversation like a send', async () => {
  const f = fakeProjects(brainAnswer);
  const answer = await f.projects.call('projectCatchUp', { team_id: TEAM, project_id: PROJECT, session_id: SESSION });
  assert.deepEqual(answer, { ok: true, catch_up_id: CUID });
  const sent = f.sent.filter((one) => one.operation === 'team.project.catch_up');
  assert.deepEqual(sent.map((one) => [one.params, one.options]), [[{ project_id: PROJECT, session_id: SESSION },
    { envelope: { session_id: SESSION } }]]);
  await f.projects.stopAll();
});

test('a hostile brain answer reaches the renderer as an invalid answer; a refusal as its reason; nothing is cached', async () => {
  let answer = { ok: true, rev: 4, brief: BRIEF(), decisions: [DECISION({ id: 'dec_x' })] };
  const f = fakeProjects(() => answer);
  const ask = () => f.projects.call('projectDecisionArchive', { team_id: TEAM, project_id: PROJECT, expected_rev: 3, decision_id: DEC });
  assert.ok(invalid(await ask()));
  answer = { ok: true, rev: 4, brief: BRIEF({ text: 'x'.repeat(12001) }), decisions: [] };
  assert.ok(invalid(await ask()));
  answer = { ok: false, error: { code: 'CMP-HOST-0003', reason: 'team_brain_conflict', secret: 'x' } };
  assert.deepEqual(await ask(), { ok: false, error: { code: 'CMP-HOST-0003', reason: 'team_brain_conflict' } });
  answer = { ok: true, rev: 5, brief: BRIEF(), decisions: [DECISION()] };
  assert.equal((await ask()).rev, 5);
  const reads = f.sent.length;
  await ask();
  assert.equal(f.sent.length, reads + 1, 'every call goes to the host: no answer is kept in main');
  await f.projects.stopAll();
});

test('team_project_brain_changed is pushed as kind brain_changed with its project and revision only', async () => {
  const f = fakeProjects(() => ({ ok: true }));
  f.fire({ event_type: 'team_project_brain_changed', project_id: PROJECT, rev: 4, extra: 'dropped', cursor: 9 });
  f.fire({ event_type: 'team_project_brain_changed', project_id: 'nope', rev: 4 });
  f.fire({ event_type: 'team_project_brain_changed', project_id: PROJECT, rev: -1 });
  f.fire({ event_type: 'team_project_brain_changed', project_id: PROJECT });
  await turn();
  assert.deepEqual(f.pushes, [{ team_id: TEAM, kind: 'brain_changed', project_id: PROJECT, rev: 4 }]);
  assert.equal(f.logs.filter((line) => line.event === 'team.projects.event_refused').length, 3);
  assert.deepEqual(checkedRuleEvent('team_project_brain_changed', { project_id: PROJECT, rev: 0 }), { kind: 'brain_changed', project_id: PROJECT, rev: 0 });
  await f.projects.stopAll();
});

test('the project client neither forwards nor logs a team_catch_up frame (the chat client owns it)', async () => {
  const f = fakeProjects(() => ({ ok: true }));
  f.fire({ event_type: 'team_catch_up', catch_up_id: CUID, channel_id: null, session_id: SESSION, root_id: null, state: 'writing', text: 'x',
    position: null, served_by: null, reason: null, scope: null });
  await turn();
  assert.deepEqual(f.pushes, []);
  assert.deepEqual(f.logs.filter((line) => /refused|dropped/u.test(line.event)), []);
  await f.projects.stopAll();
});

// ----------------------------------------------------------------------------- chatCatchUp and the catch_up frame

async function ready(t) {
  const s = await setupChatClient(t, { prefix: 'jenny-team-brain-' });
  assert.equal((await s.call('chatOverview')).ok, true);
  await settleChats(s.chats, s.teamId, s.timers);
  return s;
}

test('chatCatchUp sends its host operation unchanged and answers the checked id; a bad answer is refused; a refusal keeps its reason', async (t) => {
  const s = await ready(t);
  s.manager.hook = async ({ operation }) => (operation === 'team.chat.catch_up' ? { ok: true, catch_up_id: CUID, leak: 'x' } : null);
  assert.deepEqual(await s.call('chatCatchUp', { channel_id: 'chan_team' }), { ok: true, catch_up_id: CUID });
  assert.deepEqual(await s.call('chatCatchUp', { channel_id: 'chan_team', root_id: ROOT }), { ok: true, catch_up_id: CUID });
  assert.deepEqual(s.sent('team.chat.catch_up').map((call) => call.params), [{ channel_id: 'chan_team' }, { channel_id: 'chan_team', root_id: ROOT }]);
  for (const bad of [{ ok: true }, { ok: true, catch_up_id: 'cu_short' }, { ok: true, catch_up_id: 7 }, { ok: true, catch_up_id: `${CUID}A` },
    { ok: true, catch_up_id: 'xx_AAAAAAAAAAAAAAAA' }]) {
    s.manager.hook = async ({ operation }) => (operation === 'team.chat.catch_up' ? bad : null);
    assert.ok(refused(await s.call('chatCatchUp', { channel_id: 'chan_team' }), 'team_chat_answer_invalid'), JSON.stringify(bad));
  }
  s.manager.hook = async ({ operation }) => (operation === 'team.chat.catch_up'
    ? { ok: false, error: { code: 'CMP-HOST-0001', reason: 'team_catch_up_empty', secret: 'leak' } } : null);
  assert.deepEqual(await s.call('chatCatchUp', { channel_id: 'chan_team' }), { ok: false, error: { code: 'CMP-HOST-0001', reason: 'team_catch_up_empty' } });
  const sentBefore = s.sent('team.chat.catch_up').length;
  assert.equal((await s.call('chatCatchUp', { channel_id: '../x' })).error.reason, 'team_request_invalid');
  assert.equal(s.sent('team.chat.catch_up').length, sentBefore, 'a bad payload sends nothing');
  s.manager.setState('offline');
  assert.equal((await s.call('chatCatchUp', { channel_id: 'chan_team' })).error.reason, 'team_not_connected');
});

test('chatCatchUpCancel sends the channel and the id unchanged and answers { ok, cancelled } from a checked boolean only', async (t) => {
  const s = await ready(t);
  const params = { channel_id: 'chan_team', catch_up_id: CUID };
  s.manager.hook = async ({ operation }) => (operation === 'team.chat.catch_up_cancel' ? { ok: true, cancelled: true, leak: 'x' } : null);
  assert.deepEqual(await s.call('chatCatchUpCancel', params), { ok: true, cancelled: true });
  s.manager.hook = async ({ operation }) => (operation === 'team.chat.catch_up_cancel' ? { ok: true, cancelled: false } : null);
  assert.deepEqual(await s.call('chatCatchUpCancel', params), { ok: true, cancelled: false });
  assert.deepEqual(s.sent('team.chat.catch_up_cancel').map((call) => call.params), [params, params]);
  for (const bad of [{ ok: true }, { ok: true, cancelled: 1 }, { ok: true, cancelled: 'yes' }, { ok: true, cancelled: null }]) {
    s.manager.hook = async ({ operation }) => (operation === 'team.chat.catch_up_cancel' ? bad : null);
    assert.ok(refused(await s.call('chatCatchUpCancel', params), 'team_chat_answer_invalid'), JSON.stringify(bad));
  }
  const sentBefore = s.sent('team.chat.catch_up_cancel').length;
  for (const bad of [{ channel_id: 'chan_team' }, { catch_up_id: CUID }, { ...params, catch_up_id: 'cu_short' }, { ...params, channel_id: '../x' }, { ...params, extra: 1 }]) {
    assert.equal((await s.call('chatCatchUpCancel', bad)).error.reason, 'team_request_invalid', JSON.stringify(bad));
  }
  assert.equal(s.sent('team.chat.catch_up_cancel').length, sentBefore, 'a bad payload sends nothing');
  s.manager.hook = async ({ operation }) => (operation === 'team.chat.catch_up_cancel'
    ? { ok: false, error: { code: 'CMP-HOST-0001', reason: 'team_catch_up_empty', secret: 'leak' } } : null);
  assert.deepEqual(await s.call('chatCatchUpCancel', params), { ok: false, error: { code: 'CMP-HOST-0001', reason: 'team_catch_up_empty' } });
});

const CHANNEL_FRAME = (extra = {}) => ({ catch_up_id: CUID, channel_id: 'chan_team', session_id: null, root_id: ROOT, state: 'writing',
  text: 'So far', position: null, served_by: OTHER.member_id, reason: null, scope: { source: 'thread', messages: 12 }, ...extra });
const SESSION_FRAME = (extra = {}) => ({ catch_up_id: CUID, channel_id: null, session_id: SESSION, root_id: null, state: 'done',
  text: 'Done.', position: null, served_by: OTHER.member_id, reason: null, scope: { source: 'conversation', messages: 8 }, ...extra });

test('a good catch_up frame is pushed as type catch_up with exactly its ten fields, for a cached channel and for a conversation, never cached', async (t) => {
  const s = await ready(t);
  s.pushes.length = 0;
  s.event('team_catch_up', { ...CHANNEL_FRAME(), api_version: 1 });
  s.event('team_catch_up', SESSION_FRAME());
  const more = [CHANNEL_FRAME({ state: 'waiting', text: null, served_by: null, scope: null, position: 2, root_id: null }),
    CHANNEL_FRAME({ state: 'failed', text: null, served_by: null, scope: null, reason: 'team_catch_up_empty' }),
    CHANNEL_FRAME({ state: 'done', scope: { source: 'thread', messages: 41, partial: true } }), CHANNEL_FRAME({ scope: { source: 'window', messages: 40 } }), CHANNEL_FRAME({ text: '\u{1F600}'.repeat(4000) })];
  for (const frame of more) s.event('team_catch_up', frame);
  await s.chats.idle(s.teamId);
  const got = s.ofType('catch_up');
  assert.equal(got.length, 7);
  assert.deepEqual(got.map((entry) => entry.scope).filter((scope) => scope?.partial), [{ source: 'thread', messages: 41, partial: true }]);
  assert.deepEqual(got[0], { team_id: s.teamId, type: 'catch_up', ...CHANNEL_FRAME() });
  assert.deepEqual(got[1], { team_id: s.teamId, type: 'catch_up', ...SESSION_FRAME() });
  assert.equal(JSON.stringify(s.chats.cacheOf(s.teamId)).includes('So far'), false, 'nothing of it is cached');
  assert.equal(JSON.stringify(s.chats.cacheOf(s.teamId)).includes('Done.'), false);
});

test('a catch_up frame that fails any check is dropped, without a resync', async (t) => {
  const s = await ready(t);
  s.pushes.length = 0;
  const bad = [
    CHANNEL_FRAME({ channel_id: 'chan_project_project_unlisted' }), CHANNEL_FRAME({ channel_id: '../etc' }), CHANNEL_FRAME({ extra: 'field' }),
    CHANNEL_FRAME({ text: 'x'.repeat(4001) }), CHANNEL_FRAME({ text: '\u{1F600}'.repeat(4001) }), CHANNEL_FRAME({ text: 5 }), CHANNEL_FRAME({ text: 'a\ud800' }),
    CHANNEL_FRAME({ state: 'reading' }), CHANNEL_FRAME({ state: 'thinking' }), CHANNEL_FRAME({ state: null }),
    CHANNEL_FRAME({ session_id: SESSION }), SESSION_FRAME({ channel_id: 'chan_team' }), SESSION_FRAME({ channel_id: null, session_id: null }),
    CHANNEL_FRAME({ channel_id: null }), SESSION_FRAME({ session_id: 'chan_team' }), SESSION_FRAME({ session_id: '../x' }),
    SESSION_FRAME({ root_id: ROOT }), CHANNEL_FRAME({ root_id: 'msg_1' }), CHANNEL_FRAME({ catch_up_id: 'cu_short' }), CHANNEL_FRAME({ catch_up_id: 7 }),
    CHANNEL_FRAME({ position: 0 }), CHANNEL_FRAME({ position: 1.5 }), CHANNEL_FRAME({ position: '2' }), CHANNEL_FRAME({ served_by: 'someone' }),
    CHANNEL_FRAME({ reason: 'Not A Word' }), CHANNEL_FRAME({ reason: 5 }), CHANNEL_FRAME({ scope: { source: 'files', messages: 3 } }),
    CHANNEL_FRAME({ scope: { source: 'thread', messages: 0 } }), CHANNEL_FRAME({ scope: { source: 'thread', messages: 1.5 } }),
    CHANNEL_FRAME({ scope: { source: 'thread', messages: 3, partial: false } }), CHANNEL_FRAME({ scope: { source: 'thread', messages: 3, partial: 1 } }),
    CHANNEL_FRAME({ scope: { source: 'thread', messages: 3, partial: 'true' } }), CHANNEL_FRAME({ scope: { source: 'thread', partial: true } }),
    CHANNEL_FRAME({ scope: { source: 'thread' } }), CHANNEL_FRAME({ scope: { source: 'thread', messages: 3, extra: 1 } }), CHANNEL_FRAME({ scope: 'thread' }),
    CHANNEL_FRAME({ catch_up_id: undefined }), CHANNEL_FRAME({ scope: undefined }), CHANNEL_FRAME({ text: undefined }), CHANNEL_FRAME({ reason: undefined }),
  ];
  for (const frame of bad) s.event('team_catch_up', frame);
  s.event('team_catch_up', null);
  await s.chats.idle(s.teamId);
  assert.deepEqual(s.ofType('catch_up'), []);
  assert.equal(s.sent('team.chat.overview').length, 1, 'a bad live frame asks no resync');
});

test('during a resync or before the cache is loaded a channel catch_up frame is dropped, a conversation one still goes, none buffered', async (t) => {
  const s = await setupChatClient(t, { prefix: 'jenny-team-brain-' });
  let release = null;
  s.manager.hook = async ({ operation, dispatch }) => (operation === 'team.chat.overview' && !release
    ? new Promise((resolve) => { release = () => resolve(dispatch()); }) : null);
  const opened = s.call('chatOverview');
  for (let n = 0; n < 50 && release === null; n += 1) await turn();
  assert.ok(release, 'the first overview is held');
  for (let n = 0; n < 1001; n += 1) s.event('team_catch_up', CHANNEL_FRAME());
  s.event('team_catch_up', SESSION_FRAME());
  await turn();
  await turn();
  release();
  assert.equal((await opened).ok, true);
  await settleChats(s.chats, s.teamId, s.timers);
  assert.deepEqual(s.ofType('catch_up'), [{ team_id: s.teamId, type: 'catch_up', ...SESSION_FRAME() }], 'only the conversation frame, once');
  assert.equal(s.sent('team.chat.overview').length, 1, 'the frames did not overflow the buffer into a second resync');
});
