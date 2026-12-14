'use strict';

// new-test-file: row 145 E1, the four execution operations on a team host (server/team/execution/execution-commands.js,
// the `team.project.execution.set` path of project-settings.js, execution-wiring.js), their schemas, rows, event and the
// router's authorization; a new surface. tests/server/team-project-settings.test.js is near its 600-line cap. Every
// Docker call goes to a fake launcher.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { validateCommand } = require('../../server/api-contract');
const { REASONS } = require('../../server/team/collab-contract');
const { createEventScope, DEFAULT_BUCKET } = require('../../server/team/event-scope');
const { resolveCommand } = require('../../server/team/operation-registry');
const { createProjectSettings } = require('../../server/team/project-settings');
const { createProjectSettingsStore } = require('../../server/team/project-settings-store');
const { createTeamCommands } = require('../../server/team/team-commands');
const { createExecutionCommands } = require('../../server/team/execution/execution-commands');
const { createTeamExecutionHost } = require('../../server/team/execution/team-execution-host');
const { createExecutionWiring } = require('../../server/team/execution/execution-wiring');
const { fakeLauncher } = require('../helpers/desktop-sandbox-lifecycle-fixture');
const { createCollabCast } = require('./helpers/team-collab-cast');

const P = 'project_alpha';
const NOW = Date.parse('2026-12-13T10:00:00.000Z');
const NO_DEPS = Object.freeze({ state: 'none', prepared_at: null, prepared_by: null, reason: null });

function tempProfile(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-team-exec-cmd-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function quietLauncher() {
  return Object.assign(fakeLauncher(), { hasPendingCommands: () => false, async listDepsVolumes() { return []; },
    async removeDepsVolume() {} });
}

// The project settings and the execution commands as the team commands route them (team-main.js through the collab
// host's families), over the shared cast: `send(persona, operation, params)` is that persona's device.
function fixture(t, { seed, projectAudit = () => ({ ok: true }), depPort = null, deps = {} } = {}) {
  const cast = createCollabCast();
  const profile = tempProfile(t);
  const settingsStore = createProjectSettingsStore({ userDataPath: profile });
  const fx = { cast, profile, settingsStore, projectAudits: [], modeNotes: [], published: [], depPort, deps, hostAudits: [] };
  const settings = createProjectSettings({ store: settingsStore, directory: cast.fixture.directory, clock: () => NOW, writersOf: () => 4,
    audit: (entry) => { fx.projectAudits.push({ entry, rev: settingsStore.read(entry.project_id).settings.rev }); return projectAudit(entry); },
    executionEnabled: () => fx.host.enabled(), onModeChanged: (id, mode) => fx.modeNotes.push([id, mode]),
    depsOf: (id) => fx.deps[id] });
  fx.settings = settings;
  fx.host = createTeamExecutionHost({ profileDir: profile, projectsRoot: path.join(profile, 'projects'), seed,
    isContainer: () => false, launcherFactory: () => quietLauncher(),
    buildContext: async () => ({ directory: profile, digest: 'b'.repeat(64) }), sourceRoot: profile,
    projects: () => [{ project_id: P, name: 'Alpha' }], settingsOf: (id) => settings.executionOf(id),
    depsOf: (id) => fx.deps[id] ?? null, audit: (entry) => { fx.hostAudits.push(entry); return { ok: true }; },
    publish: () => {}, audience: () => new Set(['member_owner']), clock: () => NOW, platform: 'linux' });
  t.after(() => fx.host.dispose());
  const executionCommands = createExecutionCommands({ host: fx.host, settingsOf: (id) => settings.executionOf(id),
    depPrepare: () => fx.depPort });
  fx.commands = createTeamCommands({ store: { snapshot: () => null, rename: () => null }, invites: { create: () => null },
    directory: cast.fixture.directory, settings: [settings, executionCommands] });
  fx.receipts = [];
  fx.send = (persona, operation, params = {}) => fx.commands.dispatch({ operation, params, request_id: 'req_exec' },
    { deviceId: cast.actors[persona].device_id }, { runReceipt: async (command, _context, run) => { fx.receipts.push(command.operation); return run(); },
      publish: (type, payload, options) => fx.published.push({ type, payload, options }) });
  fx.ready = async () => { await fx.host.start(); await fx.host.whenSettled(); assert.equal(fx.host.view({}).state, 'ready'); };
  return fx;
}
const reasonOf = (answer) => answer?.error?.reason;
const setMode = (fx, mode, rev = 0, persona = 'admin') => fx.send(persona, 'team.project.execution.set', { project_id: P, mode, expected_rev: rev });
const prepare = (fx, persona = 'admin') => fx.send(persona, 'team.project.env.prepare', { project_id: P });

// ---- the family, the schemas, the rows ---------------------------------------------------------------------------

test('the execution family handles its three operations; only the status is a read; settings handles the mode', (t) => {
  const fx = fixture(t);
  const family = createExecutionCommands({ host: fx.host, settingsOf: () => ({ ok: false }) });
  for (const operation of ['team.execution.status', 'team.execution.set', 'team.project.env.prepare']) assert.equal(family.handles(operation), true);
  assert.equal(family.handles('team.project.execution.set'), false);
  assert.deepEqual(['team.execution.status', 'team.execution.set', 'team.project.env.prepare'].filter((op) => family.isRead(op)),
    ['team.execution.status']);
  assert.equal(fx.settings.handles('team.project.execution.set'), true);
  assert.equal(fx.settings.isRead('team.project.execution.set'), false);
});

test('the schemas: closed params, no conversation needed; set takes at least one switch or retry', () => {
  const run = (operation, params, extra = {}) => validateCommand({ api_version: 1, operation, request_id: 'r1', client_id: 'c1',
    boot_epoch: 'b1', params, ...extra }).ok;
  assert.equal(run('team.execution.status', {}), true);
  assert.equal(run('team.execution.status', { projects: true }), false);
  for (const params of [{ enabled: true }, { allow_dep_prepare: false }, { retry: true }, { enabled: true, allow_dep_prepare: true }]) {
    assert.equal(run('team.execution.set', params), true, JSON.stringify(params));
  }
  for (const params of [{}, { retry: false }, { enabled: 'yes' }, { enabled: true, extra: 1 }]) {
    assert.equal(run('team.execution.set', params), false, JSON.stringify(params));
  }
  assert.equal(run('team.project.execution.set', { project_id: P, mode: 'synced', expected_rev: 0 }), true);
  for (const params of [{ project_id: P, mode: 'docker', expected_rev: 0 }, { project_id: P, mode: 'copy' }, { project_id: 'x', mode: 'copy', expected_rev: 0 },
    { project_id: P, mode: 'copy', expected_rev: -1 }, { project_id: P, mode: 'copy', expected_rev: 0, review_mode: 'x' }]) {
    assert.equal(run('team.project.execution.set', params), false, JSON.stringify(params));
  }
  assert.equal(run('team.project.env.prepare', { project_id: P }), true);
  assert.equal(run('team.project.env.prepare', { project_id: P, command: 'npm ci' }), false);
  for (const reason of ['team_execution_busy', 'team_execution_invalid', 'team_execution_no_projects_root', 'team_execution_write_failed']) {
    assert.ok(REASONS.includes(reason), reason);
  }
});

test('the router\'s rows: the owner alone sets the switch, every active member reads it, project admins set a mode and prepare', () => {
  const cast = createCollabCast();
  const verdicts = (operation, params = {}) => {
    const { action, resource } = resolveCommand({ operation, params });
    return cast.PERSONAS.map((persona) => cast.verdict(persona, action, resource));
  };
  assert.deepEqual(verdicts('team.execution.set', { enabled: true }), ['ok', 'role_forbidden', 'role_forbidden', 'role_forbidden',
    'role_forbidden', 'role_forbidden', 'member_pending', 'member_revoked', 'role_forbidden', 'role_forbidden']);
  assert.deepEqual(verdicts('team.execution.status'), ['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'member_pending', 'member_revoked',
    'role_forbidden', 'ok']);
  const admins = ['ok', 'ok', 'role_forbidden', 'role_forbidden', 'role_forbidden', 'role_forbidden', 'member_pending',
    'member_revoked', 'role_forbidden', 'team_not_found'];
  assert.deepEqual(verdicts('team.project.execution.set', { project_id: P, mode: 'copy', expected_rev: 0 }), admins);
  assert.deepEqual(verdicts('team.project.env.prepare', { project_id: P }), admins);
  assert.equal(cast.verdict('owner', 'project.env.prepare', cast.resources.project('project_gone')) === 'ok', false);
});

test('the status event is scoped by its publisher and reaches an active member on the default bucket', () => {
  const cast = createCollabCast();
  const scope = createEventScope({ sessionScope: { audience: () => new Set() } });
  const audience = new Set(['member_owner', 'member_a']);
  assert.deepEqual(scope('team_execution_status', { enabled: true }, { audience, ephemeral: true }), { audience, ephemeral: true });
  assert.equal(scope('team_execution_status', { enabled: true }), null, 'no audience: dropped');
  const { sessionScope } = require('../../server/team/authorize').createAuthorizer({ directory: cast.fixture.directory });
  const writer = sessionScope.identity(cast.actors.writer);
  assert.equal(writer.mayReceive('member_a', { bucket: DEFAULT_BUCKET, type: 'team_execution_status' }), true);
  assert.equal(writer.mayReceive('member_a', { bucket: DEFAULT_BUCKET, type: 'team_exec_output' }), false);
});

// ---- 4: the switch off ---------------------------------------------------------------------------------------------

test('4 execution off: a project mode other than off, and a dependency prepare, are refused as off', async (t) => {
  const fx = fixture(t, { depPort: { start: () => assert.fail('never reached') } });
  await fx.host.start();
  assert.equal(reasonOf(await setMode(fx, 'copy')), 'team_execution_off');
  assert.equal(reasonOf(await setMode(fx, 'synced')), 'team_execution_off');
  assert.equal(reasonOf(await prepare(fx)), 'team_execution_off');
  assert.deepEqual(fx.projectAudits, []);
  assert.equal(fx.settingsStore.read(P).settings.rev, 0);
  const off = await setMode(fx, 'off');
  assert.equal(off.ok, true, 'off is always allowed and, unchanged, writes nothing');
  assert.equal(off.settings.rev, 0);
  assert.deepEqual(off.settings.deps, NO_DEPS);
});

// ---- team.execution.status / .set ----------------------------------------------------------------------------------

test('status answers from memory; projects only for the owner; set goes through the receipt and status does not', async (t) => {
  const fx = fixture(t);
  await fx.host.start();
  const status = await fx.send('owner', 'team.execution.status');
  assert.deepEqual(status.execution, { enabled: false, allow_dep_prepare: false, state: 'disabled', reason: '',
    projects: [{ project_id: P, name: 'Alpha', mode: 'off', deps: 'none' }] });
  assert.equal(Object.hasOwn((await fx.send('writer', 'team.execution.status')).execution, 'projects'), false);
  const on = await fx.send('owner', 'team.execution.set', { enabled: true });
  assert.equal(on.ok, true, JSON.stringify(on));
  assert.equal(on.execution.state, 'preparing');
  assert.deepEqual(fx.hostAudits.map((entry) => entry.actor_member_id), ['member_owner']);
  assert.deepEqual(fx.receipts, ['team.execution.set']);
  await fx.host.whenSettled();
  assert.equal((await fx.send('owner', 'team.execution.status')).execution.state, 'ready');
});

// ---- team.project.execution.set -------------------------------------------------------------------------------------

test('a mode change: stale rev conflicts, the audit runs first with a number, the write stamps the admin and is announced', async (t) => {
  const fx = fixture(t, { seed: { enabled: true, allowDepPrepare: false } });
  await fx.ready();
  assert.equal(reasonOf(await setMode(fx, 'copy', 3)), 'team_settings_conflict');
  const copy = await setMode(fx, 'copy', 0);
  assert.equal(copy.ok, true, JSON.stringify(copy));
  assert.deepEqual([copy.settings.execution_mode, copy.settings.rev, copy.settings.updated_by, copy.settings.updated_at],
    ['copy', 1, 'member_admin', '2026-12-13T10:00:00.000Z']);
  assert.deepEqual(copy.settings.deps, NO_DEPS);
  assert.equal(Object.hasOwn(copy.settings, 'schema_version'), false);
  assert.deepEqual(fx.projectAudits, [{ entry: { kind: 'execution_mode_changed', project_id: P, actor_member_id: 'member_admin',
    detail: { mode: 1 } }, rev: 0 }], 'audited while the document was still at its old revision');
  assert.deepEqual(fx.published.map((event) => [event.type, event.payload]), [['team_project_settings_changed', { project_id: P, rev: 1 }]]);
  assert.deepEqual(fx.modeNotes, [[P, 'copy']]);
  assert.equal((await setMode(fx, 'synced', 1)).settings.execution_mode, 'synced');
  assert.deepEqual(fx.projectAudits.at(-1).entry.detail, { mode: 2 });
  const same = await setMode(fx, 'synced', 2);
  assert.deepEqual([same.ok, same.settings.rev], [true, 2]);
  assert.equal(fx.projectAudits.length, 2, 'an unchanged mode writes no audit entry');
  assert.equal((await setMode(fx, 'off', 2)).settings.execution_mode, 'off');
  assert.deepEqual(fx.projectAudits.at(-1).entry.detail, { mode: 0 });
  assert.deepEqual(fx.settings.executionOf(P), { ok: true, execution_mode: 'off', review_mode: 'any_writer' });
  assert.deepEqual(fx.settings.executionOf('not a project'), { ok: false });
});

test('a mode change whose audit does not answer ok writes nothing; settings.set still refuses execution_mode', async (t) => {
  for (const projectAudit of [() => ({ ok: false }), () => { throw new Error('disk'); }, () => null]) {
    const fx = fixture(t, { seed: { enabled: true, allowDepPrepare: false }, projectAudit });
    await fx.ready();
    assert.equal(reasonOf(await setMode(fx, 'copy')), 'team_audit_unavailable');
    assert.equal(fx.settingsStore.read(P).settings.execution_mode, 'off');
    assert.deepEqual([fx.published, fx.modeNotes], [[], []]);
  }
  assert.equal(validateCommand({ api_version: 1, operation: 'team.project.settings.set', request_id: 'r1', client_id: 'c1', boot_epoch: 'b1',
    params: { project_id: P, expected_rev: 0, execution_mode: 'copy' } }).ok, false);
});

test('the settings read carries the dependency report from the port, or none', async (t) => {
  const fx = fixture(t, { deps: { [P]: { state: 'ready', prepared_at: 1797066000000, prepared_by: 'member_admin',
    reason: null, extra: 'dropped' } } });
  const read = await fx.send('reader', 'team.project.settings.get', { project_id: P });
  assert.deepEqual(read.settings.deps, { state: 'ready', prepared_at: 1797066000000, prepared_by: 'member_admin', reason: null });
  fx.deps[P] = { state: 'exploded', prepared_at: 7, prepared_by: 'Bob Smith', reason: 'Has a Space' };
  assert.deepEqual((await fx.send('reader', 'team.project.settings.get', { project_id: P })).settings.deps, NO_DEPS);
  fx.deps = new Proxy({}, { get() { throw new Error('port broken'); } });
  assert.deepEqual((await fx.send('reader', 'team.project.settings.get', { project_id: P })).settings.deps, NO_DEPS);
  const plain = createProjectSettings({ store: fx.settingsStore, directory: fx.cast.fixture.directory });
  const answer = await plain.dispatch({ operation: 'team.project.settings.get' }, { params: { project_id: P }, actor: {} });
  assert.deepEqual(answer.settings.deps, NO_DEPS, 'no port: none');
  assert.equal(reasonOf(await plain.dispatch({ operation: 'team.project.execution.set' },
    { params: { project_id: P, mode: 'copy', expected_rev: 0 }, actor: { member_id: 'member_admin' } })), 'team_execution_off', 'no host port: off');
});

// ---- team.project.env.prepare ----------------------------------------------------------------------------------------

test('dependency prepare refuses in order: host off, prepare off, not ready, project off, no port; then the port answers', async (t) => {
  const started = [];
  const fx = fixture(t, { seed: { enabled: true, allowDepPrepare: false } });
  assert.equal(reasonOf(await prepare(fx)), 'team_dep_prepare_off', 'the switch is on but prepare is not');
  await fx.host.start();
  await fx.host.whenSettled();
  assert.equal((await fx.send('owner', 'team.execution.set', { allow_dep_prepare: true })).ok, true);
  assert.equal(reasonOf(await prepare(fx)), 'team_execution_off', 'the project has commands off');
  await setMode(fx, 'copy');
  assert.equal(reasonOf(await prepare(fx)), 'team_execution_unavailable', 'no dependency port in this slice');
  fx.depPort = { start: async (projectId, actor) => { started.push([projectId, actor.member_id]); return { ok: true, deps: { state: 'running' } }; } };
  assert.deepEqual(await prepare(fx), { ok: true, deps: { state: 'running' } });
  assert.deepEqual(started, [[P, 'member_admin']]);
  fx.depPort = { start: () => { throw new Error('boom'); } };
  assert.equal(reasonOf(await prepare(fx)), 'team_execution_unavailable');
  // Not ready: the daemon went away and the owner pressed Check again.
  const unready = fixture(t, { seed: { enabled: true, allowDepPrepare: true }, depPort: { start: () => assert.fail('never') } });
  assert.equal(reasonOf(await prepare(unready)), 'team_execution_unavailable', 'not started: not ready');
  const offHost = fixture(t, { depPort: { start: () => assert.fail('never') } });
  await offHost.host.start();
  assert.equal(reasonOf(await prepare(offHost)), 'team_execution_off');
});

// ---- the wiring ---------------------------------------------------------------------------------------------------------

test('the wiring builds the coordinator and its family from the host config, the member store and the collab host', async (t) => {
  const profile = tempProfile(t);
  const appended = [];
  const memberStore = {
    rev: () => 5,
    audit: { highestStoreRev: () => 5, append: (entries) => { appended.push(...entries); return { ok: true, seqs: [1] }; } },
    directory: { activeMemberIds: () => ['member_owner', 'member_a'] },
    snapshot: () => ({ projects: [{ project_id: P, state: 'active' }, { project_id: 'project_old', state: 'deleted' }] }),
  };
  const published = [];
  const wiring = createExecutionWiring({ config: { userDataPath: profile, team: { projectsRoot: path.join(profile, 'projects') } },
    store: memberStore, publish: (type, payload, options) => published.push({ type, payload, options }), clock: () => NOW,
    collab: () => ({ executionOf: () => ({ ok: true, execution_mode: 'copy', review_mode: 'any_writer' }), projectNames: () => new Map([[P, 'Alpha']]) }),
    options: { isContainer: () => false, launcherFactory: () => quietLauncher(),
      buildContext: async () => ({ directory: profile, digest: 'b'.repeat(64) }) } });
  t.after(() => wiring.dispose());
  assert.equal(wiring.commands.handles('team.execution.set'), true);
  await wiring.start();
  assert.equal(wiring.enabled(), false);
  assert.deepEqual(wiring.host.view({ owner: true }).projects, [{ project_id: P, name: 'Alpha', mode: 'copy', deps: 'none' }]);
  const on = await wiring.host.set({ enabled: true }, { member_id: 'member_owner', owner: true });
  assert.equal(on.ok, true, JSON.stringify(on));
  assert.deepEqual(appended.map((entry) => [entry.kind, entry.actor_member_id, entry.detail, entry.store_rev]),
    [['execution_changed', 'member_owner', 'enabled=1 dep_prepare=0', 5]]);
  await wiring.host.whenSettled();
  assert.equal(wiring.enabled(), true);
  assert.deepEqual([...published.at(-1).options.audience].sort(), ['member_a', 'member_owner']);
  assert.equal(wiring.removeProject(P), true);
  assert.deepEqual(wiring.depsOf(P), NO_DEPS, 'the dependency prepare is wired: no prepare yet');
  // The wired prepare passes the coordinator's own checks first: dependency prepare is off.
  assert.equal(reasonOf(await wiring.commands.dispatch({ operation: 'team.project.env.prepare' },
    { params: { project_id: P }, actor: { member_id: 'member_owner', owner: true } })), 'team_dep_prepare_off');
});

test('the wiring hands the dependency prepare the live launcher and image, the folder, the gate and the project audit', async (t) => {
  const profile = tempProfile(t);
  const folder = path.join(profile, 'projects', P);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'package.json'), '{"name":"alpha"}');
  fs.writeFileSync(path.join(folder, 'package-lock.json'), '{"lockfileVersion":3}');
  const audits = [];
  const announced = [];
  const built = [];
  const memberStore = { rev: () => 1, audit: { highestStoreRev: () => 1, append: () => ({ ok: true, seqs: [1] }) },
    directory: { activeMemberIds: () => ['member_owner'] }, snapshot: () => ({ projects: [{ project_id: P, state: 'active' }] }) };
  const launcher = quietLauncher();
  const wiring = createExecutionWiring({ config: { userDataPath: profile, team: { projectsRoot: path.join(profile, 'projects'),
    execution: { enabled: true, allowDepPrepare: true } } }, store: memberStore, publish: () => {}, clock: () => NOW,
    collab: () => ({ executionOf: () => ({ ok: true, execution_mode: 'copy', review_mode: 'any_writer' }), projectNames: () => new Map(),
      announceSettings: (id) => announced.push(id) }),
    locate: (id) => (id === P ? { ok: true, path: fs.realpathSync.native(folder) } : { ok: false }),
    projectAudit: (entry) => { audits.push(entry); return { ok: true }; },
    options: { isContainer: () => false, launcherFactory: () => launcher,
      buildContext: async () => ({ directory: profile, digest: 'b'.repeat(64) }),
      depBuilder: async (input) => { built.push([input.launcher === launcher, input.imageId, input.depsId]); return { status: 'ready' }; } } });
  t.after(() => wiring.dispose());
  assert.equal(wiring.host.launcher(), null, 'not ready: no launcher for the prepare');
  await wiring.start();
  await wiring.host.whenSettled();
  const started = await wiring.commands.dispatch({ operation: 'team.project.env.prepare' },
    { params: { project_id: P }, actor: { member_id: 'member_admin', owner: false } });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(reasonOf(await wiring.host.set({ enabled: false }, { member_id: 'member_owner', owner: true })), 'team_execution_busy',
    'the switch cannot move while a prepare runs');
  await wiring.dispose();
  assert.deepEqual(built, [[true, 'sha256:' + 'a'.repeat(64), require('../../server/team/execution/team-execution-host').depsIdOf(P)]]);
  assert.deepEqual(audits.map((entry) => [entry.kind, entry.project_id, entry.actor_member_id]),
    [['env_prepare_started', P, 'member_admin'], ['env_prepare_finished', P, 'member_admin']]);
  assert.equal(wiring.depsOf(P).state, 'ready');
  assert.ok(announced.includes(P));
});
test('the member audit log, schema 8: execution_changed with its machine detail; a schema 7 file opens, an older one holding it is refused', (t) => {
  const { AUDIT_SCHEMA_VERSION, AuditLog, EXECUTION_AUDIT_KINDS } = require('../../server/team/audit-log');
  assert.equal(AUDIT_SCHEMA_VERSION, 8);
  assert.deepEqual(EXECUTION_AUDIT_KINDS, ['execution_changed']);
  const dir = tempProfile(t);
  const stored = (kind) => ({ seq: 1, at: 1, kind, actor_member_id: null, subject_member_id: null, subject_device_id: null,
    name: null, detail: null, store_rev: 3, applied: true, project_id: null });
  const file = path.join(dir, 'team-audit.json');
  fs.writeFileSync(file, JSON.stringify({ schema_version: 7, floor_seq: 1, next_seq: 2, entries: [stored('channel_brief_run')] }));
  const log = new AuditLog({ filePath: file });
  assert.deepEqual(log.read({ cursor: 0 }).entries, [stored('channel_brief_run')]);
  for (const detail of ['enabled=1 dep_prepare=0', 'enabled=0 dep_prepare=0', 'enabled=1 dep_prepare=1']) {
    assert.equal(log.append([{ kind: 'execution_changed', actor_member_id: 'member_owner', detail, store_rev: 3 }]).ok, true, detail);
  }
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).schema_version, 8);
  assert.throws(() => log.append([{ kind: 'execution_changed', detail: '/srv/projects/alpha', store_rev: 3 }]));
  for (const version of [2, 6, 7]) {
    const old = path.join(dir, `old-${version}.json`);
    const bytes = JSON.stringify({ schema_version: version, floor_seq: 1, next_seq: 2, entries: [stored('execution_changed')] });
    fs.writeFileSync(old, bytes);
    assert.equal(new AuditLog({ filePath: old }).read({ cursor: 0 }).error.reason, 'team_unavailable', String(version));
    assert.equal(fs.readFileSync(old, 'utf8'), bytes, 'a refused file is never rewritten');
  }
});