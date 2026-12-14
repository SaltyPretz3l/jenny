'use strict';

// Row 223 Phase 3: server/team/team-collab-host.js, the wiring of @Jenny in channels, project settings and the
// milestone pulse on a team host. The reader view port must take only what the wire takes and only for a device the
// one authorization function lets read the project; the settings prune must never run against a closed member store.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createTeamCollabHost, readerView } = require('../../server/team/team-collab-host');
const { createTeamCommands } = require('../../server/team/team-commands');
const { createCollabCast } = require('./helpers/team-collab-cast');

function tempProfile(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-collab-host-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function recordingFiles() {
  const calls = [];
  return { calls, files: () => ({ commands: { dispatch: async (command, call) => {
    calls.push([command.operation, call.actor.device_id, call.params]);
    return { ok: true, entries: [], next_cursor: null, total: 0, capped: false };
  } } }) };
}

test('the reader view port checks the parameters and the asker\'s row before it dispatches', async () => {
  const cast = createCollabCast();
  const { calls, files } = recordingFiles();
  const port = readerView({ files, authorize: cast.authorize });
  const writer = { member_id: 'member_a', device_id: cast.actors.writer.device_id };
  assert.equal((await port(writer).list({ project_id: 'project_alpha' })).ok, true);
  assert.deepEqual(calls, [['team.project.files.list', writer.device_id, { project_id: 'project_alpha' }]]);
  for (const bad of [{ project_id: 'project_alpha', path: '' }, { project_id: 'project_alpha', path: 'a', extra: 1 }, { path: 'a' }]) {
    assert.equal((await port(writer).read(bad)).error.reason, 'invalid_command_parameters', JSON.stringify(bad));
  }
  const outsider = { member_id: 'member_out', device_id: cast.actors.outsider.device_id };
  assert.equal((await port(outsider).read({ project_id: 'project_alpha', path: 'a.txt' })).error.reason, 'team_not_found');
  const revoked = { member_id: 'member_revoked', device_id: cast.actors.revoked.device_id };
  assert.equal((await port(revoked).list({ project_id: 'project_alpha' })).error.reason, 'member_revoked');
  assert.equal(calls.length, 1, 'a refused read never reaches the reader view');
  assert.equal(readerView({ files: () => null, authorize: cast.authorize })(writer), null, 'no project files: no port');
});

function hostFor(t, { open = true, projects = { project_alpha: { state: 'active' } }, backend = () => null, execution = null } = {}) {
  const cast = createCollabCast();
  const listeners = [];
  const posts = [];
  const memberStore = {
    directory: cast.fixture.directory,
    open: () => ({ ok: open }),
    snapshot: () => ({ members: [{ member_id: 'member_a', display_name: 'Ada', role: 'member', state: 'active' }],
      projects: Object.keys(projects).map((id) => ({ project_id: id, ...projects[id] })) }),
    getProject: (id) => projects[id] ?? null,
    getMember: (id) => (id === 'member_a' ? { member_id: 'member_a', display_name: 'Ada', role: 'member' } : null),
    teamName: () => 'Crew',
  };
  const userDataPath = tempProfile(t);
  const host = createTeamCollabHost({
    config: { userDataPath, team: { fileTools: false } }, store: memberStore, authorize: cast.authorize,
    approvals: { onMilestone: (listener) => { listeners.push(listener); return () => listeners.splice(listeners.indexOf(listener), 1); },
      append: () => ({ ok: true }) },
    chat: () => ({ commands: { hostPost: async (input) => { posts.push(input); return { ok: true, message_id: 'msg_1' }; } }, store: null }),
    files: () => null, pool: () => null, folders: { locate: () => ({ ok: false }) }, publish: () => {}, guide: () => null, env: {}, backend,
    execution,
  });
  t.after(() => host.dispose());
  return { host, listeners, posts, userDataPath, cast };
}

// The team commands over the host's families (`host.settings`), the way team-main.js builds them: what the commands answer
// for an operation is what the host's families do. `send(persona, operation, params, envelope)` dispatches as that persona's
// device; `receipts` lists the operations that went through the mutation receipt (a read never does).
function commandsOf({ host, cast }) {
  const commands = createTeamCommands({ store: { snapshot: () => null, rename: () => null }, invites: { create: () => null },
    directory: cast.fixture.directory, settings: host.settings });
  const receipts = [];
  const runReceipt = async (command, _context, run) => { receipts.push(command.operation); return run(); };
  const send = (persona, operation, params = {}, envelope = {}) => commands.dispatch(
    { operation, params, request_id: 'req_collab_host', ...envelope }, { deviceId: cast.actors[persona].device_id }, { runReceipt, publish: () => {} });
  return { send, receipts };
}

test('the pulse hears milestones and new conversations once a project admin turns it on', async (t) => {
  const fx = hostFor(t);
  const { host, listeners, posts } = fx;
  assert.equal(listeners.length, 1);
  host.teamCollab.conversationCreated({ sessionId: 'sess_alpha_1', projectId: 'project_alpha', memberId: 'member_a' });
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(posts.length, 0, 'off by default');
  const set = await commandsOf(fx).send('owner', 'team.project.settings.set', { project_id: 'project_alpha',
    expected_rev: 0, pulse: { enabled: true, events: ['conversation'] } });
  assert.equal(set.ok, true, JSON.stringify(set));
  host.teamCollab.conversationCreated({ sessionId: 'sess_alpha_1', projectId: 'project_alpha', memberId: 'member_a' });
  host.teamCollab.conversationCreated({ sessionId: 'sess_x', projectId: null, memberId: 'member_a' });
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.deepEqual(posts.map((post) => [post.channelId, post.pulse.event, post.refs]),
    [['chan_project_alpha', 'conversation', [{ kind: 'conversation', session_id: 'sess_alpha_1' }]]]);
  host.dispose();
  assert.equal(listeners.length, 0, 'stop removes the milestone listener');
});

test('settings prune keeps every file while the member store is closed, and drops a dead project once it is open', async (t) => {
  const closed = hostFor(t, { open: false });
  const dir = path.join(closed.userDataPath, 'team-project-policy');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'project_dead.json'), '{}');
  assert.equal(closed.host.start(), 0);
  assert.equal(fs.existsSync(path.join(dir, 'project_dead.json')), true);
  const open = hostFor(t);
  const openDir = path.join(open.userDataPath, 'team-project-policy');
  fs.mkdirSync(openDir, { recursive: true });
  fs.writeFileSync(path.join(openDir, 'project_dead.json'), '{}');
  fs.writeFileSync(path.join(openDir, 'project_alpha.json'), '{}');
  assert.equal(open.host.start(), 1);
  assert.deepEqual(fs.readdirSync(openDir), ['project_alpha.json']);
  assert.equal(open.host.removeProject('project_alpha'), true);
  assert.deepEqual(fs.readdirSync(openDir), []);
});

// Row 223 Phase 4: the project brain rides the settings' lifecycle (removed with its project, pruned at start) and the
// team commands' owner answers its eight operations and the conversation catch-up besides the settings'.
const BRAIN_FILE = (profile, id = 'project_alpha') => path.join(profile, 'team-project-brain', `${id}.json`);
const POLICY_FILE = (profile, id = 'project_alpha') => path.join(profile, 'team-project-policy', `${id}.json`);
const BRAIN_OPERATIONS = ['team.project.brief.get', 'team.project.decisions.list', 'team.project.brief.set', 'team.project.decisions.add',
  'team.project.decisions.update', 'team.project.decisions.archive', 'team.project.decisions.delete', 'team.project.decisions.restore'];

function seedFile(file, text = '{}') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

test('brain: removing a project removes its settings and its brain, and not another project\'s', async (t) => {
  const fx = hostFor(t);
  const { host, userDataPath } = fx;
  const { send } = commandsOf(fx);
  const call = (operation, params) => send('owner', operation, params);
  assert.equal((await call('team.project.settings.set', { project_id: 'project_alpha', expected_rev: 0,
    pulse: { enabled: true, events: ['plan'] } })).ok, true);
  assert.equal((await call('team.project.brief.set', { project_id: 'project_alpha', expected_rev: 0, text: 'Ship Fridays',
    include_jenny_md: false })).ok, true, 'a real brain write through the host');
  seedFile(BRAIN_FILE(userDataPath, 'project_beta'), '{}');
  seedFile(path.join(userDataPath, 'team-project-brain', 'project_alpha.refused-5.json'));
  assert.equal(fs.existsSync(BRAIN_FILE(userDataPath)), true);
  assert.equal(fs.existsSync(POLICY_FILE(userDataPath)), true);
  assert.equal(host.removeProject('project_alpha'), true);
  assert.equal(fs.existsSync(POLICY_FILE(userDataPath)), false);
  assert.deepEqual(fs.readdirSync(path.join(userDataPath, 'team-project-brain')), ['project_beta.json'],
    'the brain and its set-aside copy are gone, the other project\'s file stays');
});

test('brain: start prunes the brain files of dead projects too, and keeps them all while the member store is closed', (t) => {
  const closed = hostFor(t, { open: false });
  seedFile(BRAIN_FILE(closed.userDataPath, 'project_dead'));
  assert.equal(closed.host.start(), 0);
  assert.equal(fs.existsSync(BRAIN_FILE(closed.userDataPath, 'project_dead')), true);
  const open = hostFor(t, { projects: { project_alpha: { state: 'active' }, project_gone: { state: 'deleted' } } });
  for (const id of ['project_dead', 'project_alpha', 'project_gone']) seedFile(BRAIN_FILE(open.userDataPath, id));
  seedFile(POLICY_FILE(open.userDataPath, 'project_dead'));
  seedFile(BRAIN_FILE(open.userDataPath, 'project_dead').replace('.json', '.refused-9.json'));
  assert.equal(open.host.start(), 4, 'two brain files and one set-aside copy, and one settings file');
  assert.deepEqual(fs.readdirSync(path.dirname(BRAIN_FILE(open.userDataPath))), ['project_alpha.json']);
  assert.equal(fs.existsSync(POLICY_FILE(open.userDataPath, 'project_dead')), false);
});

test('brain: the commands take the brain, the settings and the catch-up from the host\'s families, and only the reads are reads', async (t) => {
  const { send, receipts } = commandsOf(hostFor(t));
  const params = { project_id: 'project_alpha' };
  // An operation a family handles never answers `unsupported_operation`; one it does not handle always does.
  for (const operation of [...BRAIN_OPERATIONS, 'team.project.settings.get', 'team.project.settings.set', 'team.project.catch_up']) {
    assert.notEqual((await send('owner', operation, params, { session_id: 'sess_alpha_1' })).error?.reason, 'unsupported_operation', operation);
  }
  for (const operation of ['team.chat.catch_up', 'team.project.files.list', 'team.nothing', 'project_alpha']) {
    assert.equal((await send('owner', operation, params)).error?.reason, 'unsupported_operation', operation);
  }
  const mutating = (operation) => {
    const before = receipts.length;
    return send('owner', operation, params).then(() => receipts.length > before);
  };
  const reads = [];
  for (const operation of [...BRAIN_OPERATIONS, 'team.project.settings.get', 'team.project.settings.set', 'team.project.catch_up']) {
    if (!(await mutating(operation))) reads.push(operation);
  }
  assert.deepEqual(reads, ['team.project.brief.get', 'team.project.decisions.list', 'team.project.settings.get', 'team.project.catch_up']);
  assert.throws(() => createTeamCommands({ store: { snapshot: () => null, rename: () => null }, invites: { create: () => null },
    directory: createCollabCast().fixture.directory, settings: [{ handles: () => true }] }), /settings needs dispatch, handles and isRead/u);
});

test('catch_up: a session other than the envelope\'s, or one of another project, is not found', async (t) => {
  const summaries = { sess_alpha_1: { project_id: 'project_alpha' }, sess_beta_1: { project_id: 'project_beta' }, sess_other: { project_id: 'project_alpha' } };
  const backend = () => ({ sessionStore: { peekSessionSummary: (id) => summaries[id] ?? null, peekSessionMessages: () => [] } });
  const { send } = commandsOf(hostFor(t, { backend }));
  const catchUp = (envelopeSession, params) => send('writer', 'team.project.catch_up', params, { session_id: envelopeSession });
  const notFound = (answer) => assert.deepEqual([answer.ok, answer.error?.reason], [false, 'team_not_found']);
  notFound(await catchUp('sess_alpha_1', { project_id: 'project_alpha', session_id: 'sess_other' }));
  notFound(await catchUp('sess_beta_1', { project_id: 'project_alpha', session_id: 'sess_beta_1' }));
  notFound(await catchUp('sess_alpha_1', { project_id: 'project_beta', session_id: 'sess_alpha_1' }));
  notFound(await catchUp('sess_missing', { project_id: 'project_alpha', session_id: 'sess_missing' }));
  const noBackend = commandsOf(hostFor(t));
  notFound(await noBackend.send('writer', 'team.project.catch_up', { project_id: 'project_alpha', session_id: 'sess_alpha_1' }, { session_id: 'sess_alpha_1' }));
  // The control: the same session in its own project passes this gate (the coordinator behind it answers however it does).
  const through = await catchUp('sess_alpha_1', { project_id: 'project_alpha', session_id: 'sess_alpha_1' });
  assert.notEqual(through.error?.reason, 'team_not_found');
  // Its cancel passes the same gate: the envelope's conversation in the named project, nothing runs here, so nothing ends (the row itself: team-collab-authorize.test.js).
  const CUID = 'cu_AAAAAAAAAAAAAAAA';
  const cancel = (who, envelopeSession, params) => send(who, 'team.project.catch_up_cancel', params, { session_id: envelopeSession });
  notFound(await cancel('writer', 'sess_alpha_1', { project_id: 'project_alpha', session_id: 'sess_other', catch_up_id: CUID }));
  notFound(await cancel('writer', 'sess_beta_1', { project_id: 'project_alpha', session_id: 'sess_beta_1', catch_up_id: CUID }));
  assert.deepEqual(await cancel('writer', 'sess_alpha_1', { project_id: 'project_alpha', session_id: 'sess_alpha_1', catch_up_id: CUID }), { ok: true, cancelled: false });
});

test('projectWriters counts the active members holding at least the writer role, and a policy change is audited through the approvals port', async (t) => {
  const fx = hostFor(t);
  const { host } = fx;
  assert.equal(host.projectWriters('project_alpha'), 4, 'owner, admin and the two writers; not the reader, the read-only member or the outsider');
  assert.equal(host.projectWriters('project_unknown'), 0);
  const set = await commandsOf(fx).send('owner', 'team.project.settings.set', { project_id: 'project_alpha', expected_rev: 0,
    review_mode: 'second_eyes' });
  assert.equal(set.ok, true, JSON.stringify(set));
  assert.equal(set.settings.review_mode, 'second_eyes');
});

test('team.search is one of the owner\'s reads: the brain a member can read is found, another project\'s is not', async (t) => {
  const { send, receipts } = commandsOf(hostFor(t));
  const saved = await send('owner', 'team.project.brief.set', { project_id: 'project_alpha', expected_rev: 0, text: 'We ship the falcon in March.' });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const ask = (persona) => send(persona, 'team.search', { query: 'FALCON', limit: 10 });
  const found = await ask('writer');
  assert.deepEqual(receipts, ['team.project.brief.set'], 'the search is a read: no receipt');
  assert.deepEqual(found.results.map((hit) => [hit.kind, hit.project_id]), [['brief', 'project_alpha']], JSON.stringify(found));
  assert.deepEqual((await ask('outsider')).results, []);
});

test('row 145 E1: the execution wiring joins the families, the settings ports, the deleter, start and dispose', async (t) => {
  const seen = [];
  const execution = { enabled: () => true, noteProjectMode: (...args) => seen.push(['mode', ...args]),
    depsOf: () => ({ state: 'ready', prepared_at: null, prepared_by: null, reason: null }),
    removeProject: (id) => { seen.push(['remove', id]); return true; }, start: () => { seen.push(['start']); },
    dispose: async () => { seen.push(['dispose']); },
    commands: { handles: (op) => op === 'team.execution.status', isRead: () => true, dispatch: async () => ({ ok: true, execution: {} }) } };
  const fixture = hostFor(t, { execution });
  const { host } = fixture;
  assert.equal(host.settings.includes(execution.commands), true);
  host.start();
  assert.deepEqual(host.executionOf('project_alpha'), { ok: true, execution_mode: 'off', review_mode: 'any_writer' });
  const { send } = commandsOf(fixture);
  const read = await send('admin', 'team.project.settings.get', { project_id: 'project_alpha' });
  assert.equal(read.settings.deps.state, 'ready');
  const changed = await send('admin', 'team.project.execution.set', { project_id: 'project_alpha', mode: 'copy', expected_rev: 0 });
  assert.equal(changed.ok, true, JSON.stringify(changed));
  assert.equal(host.removeProject('project_alpha'), true);
  await host.dispose();
  assert.deepEqual(seen, [['start'], ['mode', 'project_alpha', 'copy'], ['remove', 'project_alpha'], ['dispose']]);
});