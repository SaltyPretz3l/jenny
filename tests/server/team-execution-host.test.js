'use strict';

// new-test-file: row 145 E1, the team host's Docker coordinator (server/team/execution/team-execution-host.js) and the
// profile document of its two switches (execution-store.js); a new surface with no test file of its own. Every Docker
// call goes to a fake launcher: no test here runs `docker`.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createTeamExecutionHost, depsIdOf, mirrorIdOf } = require('../../server/team/execution/team-execution-host');
const { createExecutionStore } = require('../../server/team/execution/execution-store');
const { folderCovers, isRuleTool, ruleTarget } = require('../../server/team/project-rules-match');
const { DockerLauncher } = require('../../services/execution/docker-launcher');
const { ExecutionReceipts } = require('../../services/execution/execution-receipts');
const { sandboxError } = require('../../services/execution/sandbox-errors');
const { fakeLauncher } = require('../helpers/desktop-sandbox-lifecycle-fixture');

const ALPHA = 'project_alpha';
const BETA = 'project_beta';
const GAMMA = 'project_gamma';
const OWNER = 'member_owner';
const NOW = Date.parse('2026-12-13T10:00:00.000Z');
const CONTAINER = 'c'.repeat(64);
const ON = Object.freeze({ enabled: true, allowDepPrepare: false });

function tempProfile(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-team-exec-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The desktop lifecycle fake, with the volumes and owned containers a reconcile reads kept in `state`.
function launcherFake({ detectError = null, cleanupError = null, owned = [], mirrors = [], deps = [] } = {}) {
  const launcher = fakeLauncher();
  const { calls } = launcher;
  const state = { detectError, cleanupError, owned: [...owned], mirrors: [...mirrors], deps: [...deps] };
  return Object.assign(launcher, {
    state,
    hasPendingCommands: () => false,
    async detect() { calls.push(['detect']); if (state.detectError) throw state.detectError; return { engine: 'linux', architecture: 'amd64' }; },
    async listOwned() { calls.push(['listOwned']); return [...state.owned]; },
    async stopAndRemove(id) {
      calls.push(['stopAndRemove', id]);
      if (state.cleanupError) throw state.cleanupError;
      state.owned = state.owned.filter((item) => item !== id);
      return { cleanupConfirmed: true };
    },
    async listMirrorVolumes() { calls.push(['listMirrorVolumes']); return [...state.mirrors]; },
    async removeMirrorVolume(id) { calls.push(['removeMirrorVolume', id]); state.mirrors = state.mirrors.filter((item) => item !== id); },
    async listDepsVolumes() { calls.push(['listDepsVolumes']); return [...state.deps]; },
    async removeDepsVolume(id) { calls.push(['removeDepsVolume', id]); state.deps = state.deps.filter((item) => item !== id); },
  });
}

const settingsRow = (mode, review = 'any_writer') => ({ ok: true, execution_mode: mode, review_mode: review });

function hostFor(t, {
  seed, container = false, projectsRoot = true, launcher = launcherFake(), factory = null, audit = () => ({ ok: true }),
  settings = { [ALPHA]: settingsRow('copy'), [BETA]: settingsRow('synced') }, projects = [ALPHA, BETA], profile = null,
} = {}) {
  const dir = profile || tempProfile(t);
  const factoryCalls = [];
  const published = [];
  const audits = [];
  const builds = [];
  const fx = { profile: dir, launcher, factoryCalls, published, audits, builds, settings, projects };
  fx.host = createTeamExecutionHost({
    profileDir: dir, projectsRoot: projectsRoot ? path.join(dir, 'projects') : null, seed, isContainer: () => container,
    launcherFactory: factory || ((options) => { factoryCalls.push(options); return launcher; }),
    // A macrotask boundary, so a preparing host is still preparing when a test's next call lands.
    buildContext: async ({ outputDirectory }) => {
      builds.push(outputDirectory);
      await new Promise((resolve) => { setImmediate(resolve); });
      return { directory: dir, digest: 'b'.repeat(64) };
    },
    sourceRoot: dir,
    projects: () => fx.projects.map((id) => ({ project_id: id, name: `Name of ${id}` })),
    settingsOf: (id) => fx.settings[id] ?? { ok: false },
    depsOf: (id) => fx.deps?.[id] ?? (id === ALPHA ? { state: 'ready' } : null),
    publish: (type, payload, options) => published.push({ type, payload, options }),
    audit: (entry) => { audits.push({ entry, onDisk: readDoc(dir) }); return audit(entry); },
    audience: () => new Set([OWNER, 'member_a']),
    clock: () => NOW, platform: 'linux',
  });
  t.after(() => fx.host.dispose());
  return fx;
}

const settingsFile = (profile) => path.join(profile, 'team-execution', 'settings.json');
function readDoc(profile) {
  try { return JSON.parse(fs.readFileSync(settingsFile(profile), 'utf8')); } catch { return null; }
}
const reasonOf = (answer) => answer?.error?.reason;
const owner = { member_id: OWNER, owner: true, device_id: 'device_owner' };

async function readyHost(t, options = {}) {
  const fx = hostFor(t, { seed: ON, ...options });
  await fx.host.start();
  await fx.host.whenSettled();
  assert.equal(fx.host.view({}).state, 'ready', JSON.stringify(fx.host.view({})));
  return fx;
}

// ---- 1-3: no Docker, an unsupported platform, a host inside a container ------------------------------------------

test('1 no Docker: detect fails with docker_missing, the state says so, admit refuses, nothing but the fake ran', async (t) => {
  const launcher = launcherFake({ detectError: sandboxError('docker_missing') });
  const fx = hostFor(t, { seed: ON, launcher });
  await fx.host.start();
  await fx.host.whenSettled();
  assert.deepEqual(fx.host.view({}), { enabled: true, allow_dep_prepare: false, state: 'unavailable', reason: 'docker_missing' });
  assert.equal(reasonOf(fx.host.admit({ projectId: ALPHA, surface: 'jenny' })), 'team_execution_unavailable');
  assert.deepEqual(launcher.calls.map(([name]) => name), ['detect']);
  assert.equal(fx.factoryCalls.length, 1);
  assert.match(fx.factoryCalls[0].ownerId, /^[a-f0-9]{32}$/u);
  assert.deepEqual(fx.builds, [], 'no image context is built');
});

test('2 unsupported platform: detect fails with platform_unsupported and admit refuses', async (t) => {
  const fx = hostFor(t, { seed: ON, launcher: launcherFake({ detectError: sandboxError('platform_unsupported') }) });
  await fx.host.start();
  await fx.host.whenSettled();
  assert.deepEqual([fx.host.view({}).state, fx.host.view({}).reason], ['unavailable', 'platform_unsupported']);
  assert.equal(reasonOf(fx.host.admit({ projectId: ALPHA, surface: 'runner' })), 'team_execution_unavailable');
});

test('3 inside a container: enabling refuses, the state names the container, the launcher factory is never called', async (t) => {
  const fx = hostFor(t, { container: true });
  await fx.host.start();
  assert.deepEqual(fx.host.view({}), { enabled: false, allow_dep_prepare: false, state: 'unavailable', reason: 'team_host_in_container' });
  const refused = await fx.host.set({ enabled: true }, owner);
  assert.equal(reasonOf(refused), 'team_execution_unavailable');
  assert.equal(readDoc(fx.profile), null, 'nothing is written');
  assert.deepEqual(fx.audits, [], 'a refused change is not audited');
  assert.deepEqual(await fx.host.set({ retry: true }, owner).then((answer) => answer.execution.state), 'unavailable');
  await fx.host.whenSettled();
  assert.equal(fx.factoryCalls.length, 0);
  assert.equal(reasonOf(fx.host.admit({ projectId: ALPHA, surface: 'jenny' })), 'team_execution_off');
  // A seeded switch inside a container stays unavailable and never reaches Docker either.
  const seeded = hostFor(t, { container: true, seed: ON });
  await seeded.host.start();
  await seeded.host.whenSettled();
  assert.deepEqual([seeded.host.view({}).state, seeded.host.view({}).reason], ['unavailable', 'team_host_in_container']);
  assert.equal(reasonOf(seeded.host.admit({ projectId: ALPHA, surface: 'jenny' })), 'team_execution_unavailable');
  assert.equal(seeded.factoryCalls.length, 0);
});

// ---- 4-6: the switch off, a project not opted in, the runner's copy-only rule -------------------------------------

test('4 execution off on a fresh profile: start makes no launcher call and creates nothing; admit is off', async (t) => {
  const fx = hostFor(t);
  await fx.host.start();
  assert.deepEqual(fx.host.view({}), { enabled: false, allow_dep_prepare: false, state: 'disabled', reason: '' });
  assert.equal(fx.factoryCalls.length, 0);
  assert.deepEqual(fx.launcher.calls, []);
  assert.equal(fs.existsSync(path.join(fx.profile, 'team-execution')), false, 'no directory on a fresh profile');
  for (const surface of ['jenny', 'runner']) assert.equal(reasonOf(fx.host.admit({ projectId: ALPHA, surface })), 'team_execution_off');
  assert.equal(fx.host.enabled(), false);
});

test('5 a project not opted in, or whose settings cannot be read, is never admitted', async (t) => {
  const fx = await readyHost(t);
  fx.settings[ALPHA] = settingsRow('off');
  assert.equal(reasonOf(fx.host.admit({ projectId: ALPHA, surface: 'jenny' })), 'team_execution_off');
  fx.settings[ALPHA] = { ok: false };
  assert.equal(reasonOf(fx.host.admit({ projectId: ALPHA, surface: 'jenny' })), 'team_execution_off');
  fx.settings[ALPHA] = { ok: true, execution_mode: 'everything', review_mode: 'any_writer' };
  assert.equal(reasonOf(fx.host.admit({ projectId: ALPHA, surface: 'jenny' })), 'team_execution_off');
  assert.equal(reasonOf(fx.host.admit({ projectId: 'project_missing', surface: 'jenny' })), 'team_execution_off');
  assert.equal(reasonOf(fx.host.admit({ projectId: '../x', surface: 'jenny' })), 'team_execution_off');
  fx.settings[GAMMA] = settingsRow('copy');
  const throwing = hostFor(t, { seed: ON });
  throwing.settings = new Proxy({}, { get() { throw new Error('settings store broken'); } });
  await throwing.host.start();
  await throwing.host.whenSettled();
  assert.equal(reasonOf(throwing.host.admit({ projectId: ALPHA, surface: 'jenny' })), 'team_execution_off');
  const admitted = fx.host.admit({ projectId: GAMMA, surface: 'robot' });
  assert.equal(reasonOf(admitted), 'team_execution_unavailable', 'an unknown surface refuses');
});

test('6 the runner: synced refused under Second Eyes and in a copy project; without a mode it admits copy', async (t) => {
  const fx = await readyHost(t);
  fx.settings[BETA] = settingsRow('synced', 'second_eyes');
  assert.equal(reasonOf(fx.host.admit({ projectId: BETA, surface: 'runner', mode: 'synced' })), 'team_runner_copy_only');
  assert.equal(reasonOf(fx.host.admit({ projectId: ALPHA, surface: 'runner', mode: 'synced' })), 'team_runner_copy_only');
  const copy = fx.host.admit({ projectId: BETA, surface: 'runner' });
  assert.deepEqual([copy.ok, copy.mode], [true, 'copy']);
  copy.release();
  fx.settings[BETA] = settingsRow('synced');
  const synced = fx.host.admit({ projectId: BETA, surface: 'runner', mode: 'synced' });
  assert.deepEqual([synced.ok, synced.mode], [true, 'synced']);
  synced.release();
  // Jenny takes the project's own mode, whatever the caller asks for, Second Eyes included (its approval guards it).
  fx.settings[BETA] = settingsRow('synced', 'second_eyes');
  const jenny = fx.host.admit({ projectId: BETA, surface: 'jenny', mode: 'copy' });
  assert.deepEqual([jenny.ok, jenny.mode], [true, 'synced']);
  jenny.release();
  const own = fx.host.admit({ projectId: ALPHA, surface: 'jenny', mode: 'synced' });
  assert.deepEqual([own.ok, own.mode], [true, 'copy']);
  own.release();
  fx.settings[BETA] = settingsRow('synced', 'someone_else');
  assert.equal(reasonOf(fx.host.admit({ projectId: BETA, surface: 'runner', mode: 'synced' })), 'team_runner_copy_only',
    'an unknown review mode reads as Second Eyes');
});

// ---- 7-9: the one-off approval, file rules, no host process -------------------------------------------------------

test('7 a command needs a person\'s one-off Allow: no record, a rule, always, another tool or a Second Eyes self-allow is false', async (t) => {
  const { host } = hostFor(t);
  const allow = { tool_name: 'run_command', decision: 'approved', approver_member_id: 'member_b', prompter_member_id: 'member_a' };
  assert.equal(host.oneOffApproval(allow), true);
  assert.equal(host.oneOffApproval({ ...allow, review_mode: 'second_eyes' }), true, 'another writer under Second Eyes');
  for (const bad of [undefined, null, 'approved', [], {}, { ...allow, rule_seq: 3 }, { ...allow, source: 'rule' },
    { ...allow, always: 'rule' }, { ...allow, always: 'ask' }, { ...allow, decision: 'always' }, { ...allow, decision: 'denied' },
    { ...allow, tool_name: 'write_file' }, { ...allow, tool_name: 'edit_file' }, { ...allow, approver_member_id: '' },
    { ...allow, approver_member_id: null }, { ...allow, review_mode: 'second_eyes', approver_member_id: 'member_a' },
    { ...allow, review_mode: 'second_eyes', prompter_member_id: null }, { ...allow, review_mode: 'nobody' }]) {
    assert.equal(host.oneOffApproval(bad), false, JSON.stringify(bad));
  }
});

test('8 file rules never cover a command: a rule over the whole project does not answer a run_command call', () => {
  assert.equal(isRuleTool('run_command'), false);
  for (const input of [{ command: 'npm test' }, { command: 'npm test', path: 'src/a.js' }, { command: 'x', file_path: 'a.txt' }]) {
    const target = ruleTarget('run_command', input, { root: '/srv/projects/alpha', platform: 'linux' });
    assert.equal(target, null, JSON.stringify(input));
    assert.equal(folderCovers(null, target), false, 'a rule for anywhere in the project covers nothing here');
  }
  assert.deepEqual(ruleTarget('write_file', { path: 'src/a.js' }, { platform: 'linux' }), ['src', 'a.js'], 'the control');
});

test('9 no host subprocess fallback: a launcher factory that throws, and a real launcher with no docker, spawn nothing', async (t) => {
  const throwing = hostFor(t, { seed: ON, factory: () => { throw new Error('no launcher'); } });
  await throwing.host.start();
  await throwing.host.whenSettled();
  assert.equal(throwing.host.view({}).state, 'unavailable');
  assert.equal(reasonOf(throwing.host.admit({ projectId: ALPHA, surface: 'jenny' })), 'team_execution_unavailable');
  assert.equal(throwing.host.removeProject(ALPHA), true);
  assert.equal((await throwing.host.set({ retry: true }, owner)).ok, true);
  await throwing.host.whenSettled();
  await throwing.host.dispose();

  const spawned = [];
  const real = hostFor(t, { seed: ON, factory: (options) => new DockerLauncher({ ...options, platform: 'win32',
    env: { PATH: '', Path: '', ProgramFiles: path.join(os.tmpdir(), 'no-such-program-files') },
    spawnImpl: (...args) => { spawned.push(args); throw new Error('spawn must not be reached'); } }) });
  await real.host.start();
  await real.host.whenSettled();
  assert.deepEqual([real.host.view({}).state, real.host.view({}).reason], ['unavailable', 'docker_missing']);
  assert.equal(reasonOf(real.host.admit({ projectId: ALPHA, surface: 'jenny' })), 'team_execution_unavailable');
  assert.equal(real.host.removeProject(BETA), true);
  await real.host.set({ retry: true }, owner);
  await real.host.whenSettled();
  await real.host.set({ enabled: false }, owner);
  await real.host.dispose();
  assert.deepEqual(spawned, [], 'the spawn spy saw nothing');
});

// ---- 10-11: slots and restart reconciliation ------------------------------------------------------------------------

test('10 slots: one job per project, two on the host, and a release frees exactly one', async (t) => {
  const fx = await readyHost(t);
  fx.settings[GAMMA] = settingsRow('copy');
  const first = fx.host.admit({ projectId: ALPHA, surface: 'jenny' });
  assert.equal(first.ok, true);
  assert.equal(reasonOf(fx.host.admit({ projectId: ALPHA, surface: 'runner' })), 'team_execution_busy');
  assert.equal(fx.host.admit({ projectId: ALPHA, surface: 'runner' }).error.code, 'CMP-HOST-0004');
  const second = fx.host.admit({ projectId: BETA, surface: 'jenny' });
  assert.equal(second.ok, true);
  assert.equal(reasonOf(fx.host.admit({ projectId: GAMMA, surface: 'jenny' })), 'team_execution_busy', 'the host-wide cap');
  first.release();
  first.release();
  const third = fx.host.admit({ projectId: GAMMA, surface: 'jenny' });
  assert.equal(third.ok, true, 'one slot came back');
  assert.equal(reasonOf(fx.host.admit({ projectId: ALPHA, surface: 'jenny' })), 'team_execution_busy', 'a second release freed nothing');
  // While a job holds a slot the owner's switch cannot move.
  assert.equal(reasonOf(await fx.host.set({ enabled: false }, owner)), 'team_execution_busy');
  second.release();
  third.release();
  assert.equal((await fx.host.set({ enabled: false }, owner)).ok, true);
});

test('11 restart: pending receipts become reconciled and interrupted, owned containers go, nothing is resubmitted', async (t) => {
  const profile = tempProfile(t);
  const receipts = new ExecutionReceipts(path.join(profile, 'team-execution'));
  receipts.append('admitted', { request_id: 'req_one', job_id: 'job_one' });
  receipts.append('admitted', { request_id: 'req_two', job_id: 'job_two' });
  receipts.append('terminal', { request_id: 'req_two', job_id: 'job_two' }, { status: 'completed' });
  const launcher = launcherFake({ owned: [CONTAINER] });
  const fx = hostFor(t, { seed: ON, launcher, profile });
  await fx.host.start();
  await fx.host.whenSettled();
  assert.equal(fx.host.view({}).state, 'ready');
  assert.deepEqual(launcher.calls.filter(([name]) => name === 'stopAndRemove'), [['stopAndRemove', CONTAINER]]);
  assert.equal(launcher.calls.some(([name]) => name === 'create'), false, 'nothing is resubmitted');
  const after = new ExecutionReceipts(path.join(profile, 'team-execution'));
  assert.deepEqual(after.pending(), []);
  const reconciled = after.records.filter((item) => item.kind === 'reconciled');
  assert.deepEqual(reconciled.map((item) => [item.binding.request_id, item.result]),
    [['req_one', { status: 'interrupted', cleanup_confirmed: true }]]);
  assert.equal(launcher.calls.some(([name]) => name === 'build'), true);
  assert.deepEqual(launcher.calls.filter(([name]) => name === 'ensureVolume').length, 1);
});

test('11 a container that will not go leaves recovery-required; a retry after the daemon recovers is ready', async (t) => {
  const launcher = launcherFake({ owned: [CONTAINER], cleanupError: sandboxError('docker_operation_failed') });
  const fx = hostFor(t, { seed: ON, launcher });
  await fx.host.start();
  await fx.host.whenSettled();
  assert.deepEqual([fx.host.view({}).state, fx.host.view({}).reason], ['recovery-required', 'sandbox_cleanup_unconfirmed']);
  assert.equal(reasonOf(fx.host.admit({ projectId: ALPHA, surface: 'jenny' })), 'team_execution_unavailable');
  launcher.state.cleanupError = null;
  const retried = await fx.host.set({ retry: true }, owner);
  assert.equal(retried.ok, true);
  await fx.host.whenSettled();
  assert.equal(fx.host.view({}).state, 'ready');
  const states = fx.published.filter((event) => event.type === 'team_execution_status').map((event) => event.payload.state);
  assert.deepEqual(states.slice(-2), ['preparing', 'ready']);
  // A retry when ready is a no-op answer.
  const calls = launcher.calls.length;
  assert.equal((await fx.host.set({ retry: true }, owner)).execution.state, 'ready');
  assert.equal(launcher.calls.length, calls);
});

test('11 a disabled profile with a pending receipt reconciles at start and ends disabled', async (t) => {
  const profile = tempProfile(t);
  new ExecutionReceipts(path.join(profile, 'team-execution')).append('admitted', { request_id: 'req_left' });
  const fx = hostFor(t, { profile });
  await fx.host.start();
  await fx.host.whenSettled();
  assert.deepEqual(fx.host.view({}), { enabled: false, allow_dep_prepare: false, state: 'disabled', reason: '' });
  assert.deepEqual(new ExecutionReceipts(path.join(profile, 'team-execution')).pending(), []);
  assert.equal(fx.launcher.calls.some(([name]) => name === 'build'), false, 'nothing is prepared while off');
});

test('11 a switch turned on while start() waits for the recovery check runs one refresh, not two', async (t) => {
  const profile = tempProfile(t);
  // A leftover project id makes the recovery check true without a file read, so set() lands while start() awaits it.
  assert.equal(createExecutionStore({ profileDir: profile }).addLeftover(ALPHA).ok, true);
  const launcher = launcherFake();
  let inReconcile = 0;
  let maxReconciles = 0;
  const listOwned = launcher.listOwned;
  launcher.listOwned = async () => {
    inReconcile += 1;
    maxReconciles = Math.max(maxReconciles, inReconcile);
    await new Promise((resolve) => { setImmediate(resolve); });
    try { return await listOwned.call(launcher); } finally { inReconcile -= 1; }
  };
  const fx = hostFor(t, { launcher, profile });
  const started = fx.host.start();
  const answer = await fx.host.set({ enabled: true }, owner);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  await started;
  await fx.host.whenSettled();
  assert.equal(fx.host.view({}).state, 'ready', JSON.stringify(fx.host.view({})));
  assert.equal(launcher.calls.filter(([name]) => name === 'build').length, 1, 'one image build');
  assert.equal(fx.builds.length, 1, 'one build context');
  assert.equal(maxReconciles, 1, 'never two reconciles at once');
});

// ---- 12: the owner's switch --------------------------------------------------------------------------------------

test('12 set: the audit comes before the document, and an audit that does not answer ok leaves it untouched', async (t) => {
  const fx = hostFor(t);
  await fx.host.start();
  const answer = await fx.host.set({ enabled: true }, owner);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.execution.state, 'preparing');
  assert.equal(answer.execution.enabled, true);
  assert.deepEqual(fx.audits.map(({ entry, onDisk }) => [entry, onDisk]),
    [[{ kind: 'execution_changed', actor_member_id: OWNER, detail: 'enabled=1 dep_prepare=0' }, null]]);
  assert.deepEqual(readDoc(fx.profile), { schema_version: 1, enabled: true, allow_dep_prepare: false, leftover: [],
    updated_by: OWNER, updated_at: '2026-12-13T10:00:00.000Z' });
  await fx.host.whenSettled();
  assert.equal(fx.host.view({}).state, 'ready');
  for (const refusal of [() => ({ ok: false }), () => null, () => { throw new Error('disk'); }, () => ({ ok: 'yes' })]) {
    const refused = hostFor(t, { audit: refusal });
    await refused.host.start();
    assert.equal(reasonOf(await refused.host.set({ enabled: true }, owner)), 'team_audit_unavailable');
    assert.equal(readDoc(refused.profile), null);
    assert.equal(refused.host.view({}).enabled, false);
    assert.equal(refused.factoryCalls.length, 0);
  }
});

test('12 set: prepare without commands is invalid; turning off clears both, reconciles and ends disabled', async (t) => {
  const fx = await readyHost(t, { launcher: launcherFake() });
  for (const params of [{ enabled: false, allow_dep_prepare: true }, { retry: true, enabled: true }, {}, { other: 1 }]) {
    assert.equal(reasonOf(await fx.host.set(params, owner)), 'team_execution_invalid', JSON.stringify(params));
  }
  assert.equal((await fx.host.set({ allow_dep_prepare: true }, owner)).execution.allow_dep_prepare, true);
  assert.equal(fx.audits.at(-1).entry.detail, 'enabled=1 dep_prepare=1');
  fx.launcher.state.owned = [CONTAINER];
  const off = await fx.host.set({ enabled: false }, owner);
  assert.equal(off.ok, true);
  assert.deepEqual(fx.host.view({}), { enabled: false, allow_dep_prepare: false, state: 'disabled', reason: '' });
  assert.equal(fx.audits.at(-1).entry.detail, 'enabled=0 dep_prepare=0');
  assert.deepEqual(fx.launcher.state.owned, [], 'every owned container was stopped and removed');
  assert.deepEqual([readDoc(fx.profile).enabled, readDoc(fx.profile).allow_dep_prepare], [false, false]);
  assert.equal(reasonOf(await fx.host.set({ allow_dep_prepare: true }, owner)), 'team_execution_invalid');
  const audited = fx.audits.length;
  assert.equal((await fx.host.set({ enabled: false }, owner)).ok, true, 'unchanged');
  assert.equal(fx.audits.length, audited, 'an unchanged switch writes no audit entry');
});

test('12 set: a transition in flight is busy, no projects root refuses, and the event carries no project list', async (t) => {
  const fx = hostFor(t);
  await fx.host.start();
  assert.equal((await fx.host.set({ enabled: true }, owner)).ok, true);
  assert.equal(reasonOf(await fx.host.set({ enabled: false }, owner)), 'team_execution_busy', 'still preparing');
  await fx.host.whenSettled();
  const events = fx.published.filter((event) => event.type === 'team_execution_status');
  assert.ok(events.length >= 2);
  for (const event of events) {
    assert.deepEqual(Object.keys(event.payload).sort(), ['allow_dep_prepare', 'enabled', 'reason', 'state']);
    assert.equal(event.options.ephemeral, true);
    assert.deepEqual([...event.options.audience].sort(), ['member_a', OWNER]);
  }
  assert.deepEqual(events.map((event) => event.payload.state).slice(-1), ['ready']);
  const rootless = hostFor(t, { projectsRoot: false });
  await rootless.host.start();
  assert.equal(reasonOf(await rootless.host.set({ enabled: true }, owner)), 'team_execution_no_projects_root');
  assert.equal(readDoc(rootless.profile), null);
});

test('12 the view: projects only for the owner, each with its name, mode and dependencies', async (t) => {
  const fx = await readyHost(t);
  assert.equal(Object.hasOwn(fx.host.view({ owner: false }), 'projects'), false);
  assert.deepEqual(fx.host.view({ owner: true }).projects, [
    { project_id: ALPHA, name: `Name of ${ALPHA}`, mode: 'copy', deps: 'ready' },
    { project_id: BETA, name: `Name of ${BETA}`, mode: 'synced', deps: 'none' }]);
});

// ---- 13: the store ------------------------------------------------------------------------------------------------

test('13 store: a corrupt, newer or contradictory document reads as both off and is set aside', (t) => {
  for (const [index, text] of ['{ broken', JSON.stringify({ schema_version: 2, enabled: true, allow_dep_prepare: false, leftover: [], updated_by: null, updated_at: null }),
    JSON.stringify({ schema_version: 1, enabled: false, allow_dep_prepare: true, leftover: [], updated_by: null, updated_at: null }),
    JSON.stringify({ schema_version: 1, enabled: true, allow_dep_prepare: false, leftover: ['../x'], updated_by: null, updated_at: null }),
    JSON.stringify({ schema_version: 1, enabled: true, allow_dep_prepare: false, leftover: [], updated_by: null, updated_at: null, extra: 1 }),
    'x'.repeat(17 * 1024)].entries()) {
    const profile = tempProfile(t);
    fs.mkdirSync(path.join(profile, 'team-execution'), { recursive: true });
    fs.writeFileSync(settingsFile(profile), text);
    const store = createExecutionStore({ profileDir: profile, seed: ON, clock: () => 1234 });
    const read = store.read();
    assert.deepEqual([read.enabled, read.allow_dep_prepare], [false, false], String(index));
    assert.deepEqual(fs.readdirSync(path.join(profile, 'team-execution')).sort(), ['settings.refused-1234.json'], String(index));
  }
});

test('13 store: absent reads the seed once and writes it; a valid document wins over the seed afterwards', (t) => {
  const profile = tempProfile(t);
  assert.deepEqual(createExecutionStore({ profileDir: profile }).read().enabled, false, 'no seed: off');
  assert.equal(fs.existsSync(path.join(profile, 'team-execution')), false, 'an absent off seed writes nothing');
  const seeded = createExecutionStore({ profileDir: profile, seed: { enabled: true, allowDepPrepare: true } }).read();
  assert.deepEqual([seeded.enabled, seeded.allow_dep_prepare], [true, true]);
  assert.equal(readDoc(profile).enabled, true, 'the seed is written the first time');
  const store = createExecutionStore({ profileDir: profile, seed: ON });
  assert.deepEqual(store.write({ enabled: false, allow_dep_prepare: false, updated_by: OWNER }), { ok: true });
  assert.equal(createExecutionStore({ profileDir: profile, seed: ON }).read().enabled, false, 'the document wins');
  assert.equal(createExecutionStore({ profileDir: tempProfile(t), seed: { enabled: false, allowDepPrepare: true } }).read().allow_dep_prepare, false);
  // The leftover list is bounded at 64, newest kept.
  for (let index = 0; index < 70; index += 1) store.addLeftover(`project_${index}`);
  const leftover = createExecutionStore({ profileDir: profile }).read().leftover;
  assert.equal(leftover.length, 64);
  assert.deepEqual([leftover[0], leftover.at(-1)], ['project_6', 'project_69']);
  assert.equal(store.addLeftover('../evil').ok, false);
});

// ---- 14: a deleted project's volumes ---------------------------------------------------------------------------------

test('14 removeProject removes both volumes once Docker was reached, and records a leftover when it never was', async (t) => {
  const launcher = launcherFake({ mirrors: [mirrorIdOf(ALPHA), mirrorIdOf(BETA)], deps: [depsIdOf(ALPHA)] });
  const fx = await readyHost(t, { launcher });
  assert.deepEqual(launcher.state.mirrors, [mirrorIdOf(BETA)], 'the copy project\'s mirror went at the first reconcile');
  assert.equal(fx.host.removeProject(ALPHA), true);
  await fx.host.whenSettled();
  assert.deepEqual(launcher.state.deps, []);
  assert.ok(launcher.calls.some(([name, id]) => name === 'removeMirrorVolume' && id === mirrorIdOf(ALPHA)));
  assert.deepEqual(createExecutionStore({ profileDir: fx.profile }).read().leftover, []);
  assert.notEqual(mirrorIdOf(ALPHA), depsIdOf(ALPHA));
  assert.match(mirrorIdOf(ALPHA), /^[a-f0-9]{16}$/u);

  // A host whose owner once set the switch (so volumes may exist), off now, with Docker not reached in this run.
  const coldProfile = tempProfile(t);
  assert.equal(createExecutionStore({ profileDir: coldProfile, clock: () => NOW }).write({ enabled: false, allow_dep_prepare: false, updated_by: OWNER }).ok, true);
  const cold = hostFor(t, { profile: coldProfile });
  await cold.host.start();
  assert.equal(cold.host.removeProject(GAMMA), true);
  await cold.host.whenSettled();
  assert.deepEqual(createExecutionStore({ profileDir: cold.profile }).read().leftover, [GAMMA]);
  assert.equal(cold.factoryCalls.length, 0, 'no Docker was reached for it');
  assert.equal(cold.host.removeProject('not a project'), false);
  // The next start reconciles the leftover: both volumes of the deleted project go, then the list is empty.
  const next = hostFor(t, { profile: cold.profile, launcher: launcherFake({ mirrors: [mirrorIdOf(GAMMA)], deps: [depsIdOf(GAMMA)] }) });
  await next.host.start();
  await next.host.whenSettled();
  assert.deepEqual([next.launcher.state.mirrors, next.launcher.state.deps], [[], []]);
  assert.deepEqual(createExecutionStore({ profileDir: cold.profile }).read().leftover, []);
  assert.equal(next.host.view({}).state, 'disabled');
});

test('a command and a dependency prepare never share a project: each refuses as busy while the other runs', async (t) => {
  const fx = await readyHost(t, { seed: { enabled: true, allowDepPrepare: true } });
  assert.equal(fx.host.prepareGate(ALPHA).ok, true);
  const running = fx.host.admit({ projectId: ALPHA, surface: 'jenny' });
  assert.equal(running.ok, true);
  assert.equal(reasonOf(fx.host.prepareGate(ALPHA)), 'team_execution_busy', 'no prepare under a running command');
  assert.equal(fx.host.prepareGate(BETA).ok, true, 'another project is not held');
  running.release();
  fx.deps = { [ALPHA]: { state: 'running' } };
  assert.equal(reasonOf(fx.host.admit({ projectId: ALPHA, surface: 'jenny' })), 'team_execution_busy', 'no command under a running prepare');
  fx.deps = null;
  assert.equal(fx.host.admit({ projectId: ALPHA, surface: 'jenny' }).ok, true);
});

test('JB-499: a dependency build not confirmed gone stops admission until the recovery path removes it, also after a restart', async (t) => {
  const launcher = launcherFake();
  const fx = await readyHost(t, { launcher, seed: { enabled: true, allowDepPrepare: true } });
  const gate = fx.host.prepareGate(ALPHA);
  const close = gate.track();
  launcher.state.owned = [CONTAINER];
  close(false);
  assert.deepEqual([fx.host.view({}).state, fx.host.view({}).reason], ['recovery-required', 'sandbox_cleanup_unconfirmed']);
  assert.equal(reasonOf(fx.host.admit({ projectId: BETA, surface: 'jenny' })), 'team_execution_unavailable');
  assert.equal(new ExecutionReceipts(path.join(fx.profile, 'team-execution')).pending().length, 1, 'a restart reconciles it too');
  await fx.host.set({ retry: true }, owner);
  await fx.host.whenSettled();
  assert.equal(fx.host.view({}).state, 'ready');
  assert.deepEqual(launcher.state.owned, []);
  assert.deepEqual(new ExecutionReceipts(path.join(fx.profile, 'team-execution')).pending(), []);
});

test('the owner list always names a project: an unknown name falls back to the project id', async (t) => {
  const host = createTeamExecutionHost({ profileDir: tempProfile(t), isContainer: () => false, projects: () => [{ project_id: ALPHA, name: null }],
    settingsOf: () => settingsRow('copy') });
  assert.deepEqual(host.view({ owner: true }).projects, [{ project_id: ALPHA, name: ALPHA, mode: 'copy', deps: 'none' }]);
});

test('review fixes: a report that throws refuses a command, a bad name falls back, a never-enabled host records no leftover', async (t) => {
  const fx = await readyHost(t);
  fx.deps = new Proxy({}, { get() { throw new Error('unreadable'); } });
  assert.equal(reasonOf(fx.host.admit({ projectId: ALPHA, surface: 'jenny' })), 'team_execution_busy', 'a doubt about the prepare refuses');
  const host = createTeamExecutionHost({ profileDir: tempProfile(t), isContainer: () => false, settingsOf: () => settingsRow('off'),
    projects: () => [{ project_id: ALPHA, name: 'x'.repeat(201) }, { project_id: BETA, name: 'a\u0007b' }] });
  assert.deepEqual(host.view({ owner: true }).projects.map((row) => row.name), [ALPHA, BETA]);
  const off = hostFor(t, {});
  await off.host.start();
  assert.equal(off.host.removeProject(ALPHA), true);
  assert.equal(readDoc(off.profile), null, 'no leftover is written, so the next start still needs no Docker');
  assert.deepEqual(off.factoryCalls, []);
});
