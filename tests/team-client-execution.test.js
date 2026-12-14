'use strict';

// new-test-file: row 145 Phase E1 (C1/C3), the desktop client seam for the Team host's command operations; it spans four
// tables (payloads, admin answers, project answers and events, the service's state push) and the files that cover them,
// tests/team-ipc-contract.test.js (599 lines) and tests/team-project-ipc.test.js (600), are at their line cap.
//
// Four methods (executionStatus, executionSet, projectExecutionSet, projectEnvPrepare), the project settings' `execution_mode`
// and `deps`, a pending approval's `exec`, the two events (`team_exec_output`, `team_execution_status`) and the reason words.
// Payloads run through the real validator, answers through the real answer modules, the events through the real
// conversation client and the real team service over a fake manager.

const assert = require('node:assert/strict');
const test = require('node:test');

const { ADMIN_OPERATIONS, adminAnswer, checkedExecution } = require('../services/team/admin-answers');
const { HOST_OPERATIONS, PROJECT_OPERATIONS, validatePayload } = require('../services/team/ipc-methods');
const { checkedEvent, projectAnswer } = require('../services/team/project-answers');
const { createProjectConversations } = require('../services/team/project-conversations');
const { PROJECT_REASONS } = require('../services/team/project-reasons');
const { ALLOWED_TEAM_METHODS } = require('../services/remote/remote-team-proxy');
const { createTeamService } = require('../services/team/team-service');
const { saveClientFile } = require('../services/team/client-file');
const { createMemorySecureStore, tempProfile } = require('./helpers/team-client-host');
const { fakeManagers, savedRecord } = require('./helpers/team-force-local-world');
const { fakeTimers } = require('./helpers/team-project-client-host');

const TEAM = 'team_fakeTeam000000000';
const PROJECT = 'project_alpha';
const SESSION = 'sess_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ME = 'member_aaaaaaaaaaaaaaaaaaaaaaaa';
const AT = '2026-12-07T10:00:00.000Z';

const ok = (method, payload) => validatePayload(method, payload);
const invalid = (answer) => answer.ok === false && answer.error.reason === 'team_answer_invalid';

// ----------------------------------------------------------------------------- the four methods

test('executionStatus, executionSet, projectExecutionSet and projectEnvPrepare are mapped to their host operations', () => {
  assert.equal(HOST_OPERATIONS.executionStatus, 'team.execution.status');
  assert.equal(HOST_OPERATIONS.executionSet, 'team.execution.set');
  assert.equal(PROJECT_OPERATIONS.projectExecutionSet, 'team.project.execution.set');
  assert.equal(PROJECT_OPERATIONS.projectEnvPrepare, 'team.project.env.prepare');
  assert.ok(ADMIN_OPERATIONS.includes('team.execution.status') && ADMIN_OPERATIONS.includes('team.execution.set'));
});

test('executionStatus takes the team and nothing else', () => {
  assert.deepEqual(ok('executionStatus', { team_id: TEAM }), { ok: true, value: { team_id: TEAM } });
  for (const bad of [undefined, null, {}, { team_id: 'x' }, { team_id: TEAM, extra: 1 }, { team_id: TEAM, project_id: PROJECT }]) {
    assert.equal(ok('executionStatus', bad).ok, false, JSON.stringify(bad));
  }
});

test('executionSet takes at least one of enabled, allow_dep_prepare and retry (true), and no other key', () => {
  for (const extra of [{ enabled: true }, { enabled: false }, { allow_dep_prepare: true }, { retry: true }, { enabled: true, allow_dep_prepare: false },
    { enabled: true, allow_dep_prepare: true, retry: true }]) {
    assert.deepEqual(ok('executionSet', { team_id: TEAM, ...extra }), { ok: true, value: { team_id: TEAM, ...extra } }, JSON.stringify(extra));
  }
  for (const bad of [{ team_id: TEAM }, { team_id: TEAM, extra: 1 }, { team_id: TEAM, enabled: 'yes' }, { team_id: TEAM, enabled: 1 },
    { team_id: TEAM, allow_dep_prepare: null }, { team_id: TEAM, retry: false }, { team_id: TEAM, retry: 1 }, { enabled: true },
    { team_id: TEAM, enabled: true, project_id: PROJECT }]) {
    assert.equal(ok('executionSet', bad).ok, false, JSON.stringify(bad));
  }
});

test('projectExecutionSet takes the project, expected_rev and a mode of off, copy or synced', () => {
  const base = { team_id: TEAM, project_id: PROJECT, expected_rev: 2 };
  for (const mode of ['off', 'copy', 'synced']) assert.deepEqual(ok('projectExecutionSet', { ...base, mode }), { ok: true, value: { ...base, mode } }, mode);
  for (const bad of [base, { ...base, mode: 'Synced' }, { ...base, mode: 'on' }, { ...base, mode: null }, { ...base, mode: 'copy', extra: 1 },
    { team_id: TEAM, project_id: PROJECT, mode: 'copy' }, { ...base, mode: 'copy', expected_rev: -1 }, { ...base, mode: 'copy', expected_rev: 1.5 },
    { team_id: TEAM, expected_rev: 2, mode: 'copy' }, { ...base, mode: 'copy', project_id: 'x' }]) {
    assert.equal(ok('projectExecutionSet', bad).ok, false, JSON.stringify(bad));
  }
});

test('projectEnvPrepare takes the ids projectSettingsGet takes', () => {
  assert.deepEqual(ok('projectEnvPrepare', { team_id: TEAM, project_id: PROJECT }), { ok: true, value: { team_id: TEAM, project_id: PROJECT } });
  for (const bad of [{ team_id: TEAM }, { team_id: TEAM, project_id: PROJECT, expected_rev: 1 }, { team_id: TEAM, project_id: 'x' }]) {
    assert.equal(ok('projectEnvPrepare', bad).ok, false, JSON.stringify(bad));
  }
});

test('a paired device cannot call any of the four: Remote Control\'s allow list (services/remote/remote-team-proxy.js) lacks them', () => {
  for (const method of ['executionStatus', 'executionSet', 'projectExecutionSet', 'projectEnvPrepare']) {
    assert.equal(ALLOWED_TEAM_METHODS.has(method), false, method);
  }
});

// ----------------------------------------------------------------------------- the team-level answers

const EXECUTION = { enabled: true, allow_dep_prepare: false, state: 'ready', reason: '' };
const PROJECT_ROW = { project_id: PROJECT, name: 'Alpha', mode: 'copy', deps: 'ready' };

test('team.execution.status and .set answer exactly { ok, execution }, an unexpected key dropped', () => {
  for (const operation of ['team.execution.status', 'team.execution.set']) {
    const full = { ...EXECUTION, projects: [PROJECT_ROW], secret: 'x' };
    assert.deepEqual(adminAnswer(operation, { ok: true, execution: full, device_id: 'device_x' }),
      { ok: true, execution: { ...EXECUTION, projects: [PROJECT_ROW] } }, operation);
    assert.deepEqual(adminAnswer(operation, { ok: true, execution: { ...EXECUTION, projects: [{ ...PROJECT_ROW, extra: 1 }] } }),
      { ok: true, execution: { ...EXECUTION, projects: [PROJECT_ROW] } }, 'a project row drops its extra key');
    assert.deepEqual(adminAnswer(operation, { ok: true, execution: EXECUTION }), { ok: true, execution: EXECUTION }, 'projects are optional');
    for (const state of ['disabled', 'unavailable', 'preparing', 'ready', 'recovery-required']) {
      assert.equal(adminAnswer(operation, { ok: true, execution: { ...EXECUTION, state } }).ok, true, state);
    }
    const bad = [{ state: 'running' }, { state: undefined }, { enabled: 'true' }, { enabled: undefined }, { allow_dep_prepare: 1 }, { reason: 'Docker Missing' },
      { reason: 'a'.repeat(101) }, { reason: 'docker-missing' }, { reason: null }, { reason: undefined }, { projects: 'x' },
      { projects: Array.from({ length: 65 }, () => PROJECT_ROW) }, { projects: [{ ...PROJECT_ROW, mode: 'all' }] }, { projects: [{ ...PROJECT_ROW, deps: 'ok' }] },
      { projects: [{ ...PROJECT_ROW, name: 'n'.repeat(201) }] }, { projects: [{ ...PROJECT_ROW, name: undefined }] }, { projects: [{ ...PROJECT_ROW, project_id: 'x' }] }];
    for (const change of bad) {
      assert.ok(invalid(adminAnswer(operation, { ok: true, execution: { ...EXECUTION, ...change } })), `${operation} ${JSON.stringify(change).slice(0, 80)}`);
    }
    assert.equal(adminAnswer(operation, { ok: true, execution: { ...EXECUTION, projects: Array.from({ length: 64 }, () => PROJECT_ROW) } }).ok, true, '64 rows');
    assert.ok(invalid(adminAnswer(operation, { ok: true })), 'no execution');
    assert.ok(invalid(adminAnswer(operation, { ok: true, execution: null })));
    assert.deepEqual(adminAnswer(operation, { ok: false, error: { code: 'CMP-HOST-0003', reason: 'team_execution_unavailable', extra: 1 } }),
      { ok: false, error: { code: 'CMP-HOST-0003', reason: 'team_execution_unavailable' } });
  }
});

test('checkedExecution keeps the four status keys of an event and never the project rows', () => {
  assert.deepEqual(checkedExecution({ event_type: 'team_execution_status', ...EXECUTION, projects: [PROJECT_ROW], x: 1 }), EXECUTION);
  assert.equal(checkedExecution({ ...EXECUTION, state: 'nope' }), null);
  assert.equal(checkedExecution(null), null);
  assert.equal(checkedExecution({ enabled: true }), null);
});

// ----------------------------------------------------------------------------- the project answers

const DEPS = { state: 'ready', prepared_at: 1_765_000_000_000, prepared_by: ME, reason: null };
const NO_DEPS = { state: 'none', prepared_at: null, prepared_by: null, reason: null };
const HOST_SETTINGS = (extra = {}) => ({ project_id: PROJECT, rev: 3, review_mode: 'second_eyes', protected_paths: ['config'], approval_ttl_ms: 3_600_000,
  default_model: null, pulse: { enabled: false, events: [] }, execution_mode: 'synced', deps: DEPS, updated_by: ME, updated_at: AT, ...extra });
const settings = (operation, change) => projectAnswer(operation, { ok: true, settings: HOST_SETTINGS(change) }, { project_id: PROJECT });

test('the settings keep execution_mode and deps, in a get and in every set; an older host reads off and no dependencies', () => {
  for (const operation of ['team.project.settings.get', 'team.project.settings.set', 'team.project.execution.set']) {
    const answer = settings(operation, {});
    assert.equal(answer.ok, true, operation);
    assert.equal(answer.settings.execution_mode, 'synced', operation);
    assert.deepEqual(answer.settings.deps, DEPS, operation);
    const older = projectAnswer(operation, { ok: true, settings: (({ execution_mode: _m, deps: _d, ...rest }) => rest)(HOST_SETTINGS()) }, { project_id: PROJECT });
    assert.equal(older.ok, true, `${operation} older host`);
    assert.equal(older.settings.execution_mode, 'off');
    assert.deepEqual(older.settings.deps, NO_DEPS);
    for (const mode of ['off', 'copy', 'synced']) assert.equal(settings(operation, { execution_mode: mode }).settings.execution_mode, mode);
    for (const change of [{ execution_mode: 'on' }, { execution_mode: null }, { execution_mode: 1 }, { deps: { ...DEPS, state: 'busy' } }, { deps: 'ready' },
      { deps: { ...DEPS, prepared_at: -1 } }, { deps: { ...DEPS, prepared_at: '1' } }, { deps: { ...DEPS, prepared_by: 7 } }, { deps: { ...DEPS, reason: 'No Manifests' } },
      { deps: { ...DEPS, reason: 'a'.repeat(101) } }, { deps: { state: 'ready' } }]) {
      assert.ok(invalid(settings(operation, change)), `${operation} ${JSON.stringify(change).slice(0, 80)}`);
    }
  }
  assert.deepEqual(settings('team.project.settings.get', { deps: { ...DEPS, extra: 1 } }).settings.deps, DEPS, 'an unexpected deps key is dropped');
});

test('team.project.env.prepare answers exactly { ok, deps }', () => {
  assert.deepEqual(projectAnswer('team.project.env.prepare', { ok: true, deps: { ...DEPS, extra: 1 }, internal: 'x' }, { project_id: PROJECT }), { ok: true, deps: DEPS });
  for (const state of ['none', 'running', 'ready', 'stale', 'failed']) {
    assert.equal(projectAnswer('team.project.env.prepare', { ok: true, deps: { ...DEPS, state } }).ok, true, state);
  }
  assert.deepEqual(projectAnswer('team.project.env.prepare', { ok: true, deps: { state: 'failed', prepared_at: null, prepared_by: null, reason: 'team_dep_no_manifests' } }).deps.reason, 'team_dep_no_manifests');
  for (const answer of [{ ok: true }, { ok: true, deps: null }, { ok: true, deps: { ...DEPS, state: 'x' } }, { ok: true, deps: { ...DEPS, reason: 'a-b' } }]) {
    assert.ok(invalid(projectAnswer('team.project.env.prepare', answer)), JSON.stringify(answer));
  }
  assert.deepEqual(projectAnswer('team.project.env.prepare', { ok: false, error: { code: 'CMP-HOST-0003', reason: 'team_dep_busy', extra: 1 } }),
    { ok: false, error: { code: 'CMP-HOST-0003', reason: 'team_dep_busy' } });
});

// ----------------------------------------------------------------------------- a pending approval's exec

const PENDING = { approval_id: 'approval_x', decision_revision: 'rev_1', stream_id: 'stream_1', tool_name: 'run_command', call_id: 'call_1',
  summary: 'npm test', prompter_member_id: ME };
const EXEC = { cwd: 'packages/app', mode: 'synced', limit_seconds: 120, protected_paths: ['config', 'src/secrets'] };
const snapshotOf = (pending) => projectAnswer('sessions.snapshot', { ok: true, snapshot: { cursor: 4,
  session: { session_id: SESSION, title: 'T', revision: 'r1', plan_mode: false }, messages: [], message_count: 0, has_more: false, active_turn: null,
  pending_approvals: [pending], pending_questions: [] } });

test('a pending approval keeps a valid exec as it is, and without one it carries none', () => {
  const kept = snapshotOf({ ...PENDING, exec: EXEC });
  assert.equal(kept.ok, true, JSON.stringify(kept));
  assert.deepEqual(kept.snapshot.pending_approvals[0].exec, EXEC);
  for (const exec of [{ ...EXEC, cwd: '' }, { ...EXEC, cwd: '.' }, { ...EXEC, mode: 'copy', limit_seconds: 1, protected_paths: [] },
    { ...EXEC, protected_paths: Array.from({ length: 32 }, (_, index) => `dir${index}`) }, { ...EXEC, cwd: 'x'.repeat(400) }]) {
    assert.deepEqual(snapshotOf({ ...PENDING, exec }).snapshot.pending_approvals[0].exec, exec, JSON.stringify(exec).slice(0, 60));
  }
  const absent = snapshotOf(PENDING);
  assert.equal(absent.ok, true);
  assert.equal(Object.hasOwn(absent.snapshot.pending_approvals[0], 'exec'), false, 'absent stays absent');
});

test('a pending approval with a bad exec is refused whole, as a bad collision or reviewer is', () => {
  const bad = [{ ...EXEC, extra: 1 }, { ...EXEC, mode: 'off' }, { ...EXEC, mode: 'Synced' }, { ...EXEC, limit_seconds: 0 }, { ...EXEC, limit_seconds: 121 },
    { ...EXEC, limit_seconds: 1.5 }, { ...EXEC, limit_seconds: '60' }, { ...EXEC, cwd: 'x'.repeat(401) }, { ...EXEC, cwd: '/etc' }, { ...EXEC, cwd: 'C:\\x' },
    { ...EXEC, cwd: '..' }, { ...EXEC, cwd: 'a/../b' }, { ...EXEC, cwd: 'a\nb' }, { ...EXEC, cwd: null }, { ...EXEC, protected_paths: 'config' },
    { ...EXEC, protected_paths: Array.from({ length: 33 }, (_, index) => `dir${index}`) }, { ...EXEC, protected_paths: ['x'.repeat(201)] },
    { ...EXEC, protected_paths: [''] }, { ...EXEC, protected_paths: [5] }, { mode: 'copy', limit_seconds: 5, protected_paths: [] }, null, 'x', []];
  for (const exec of bad) assert.ok(invalid(snapshotOf({ ...PENDING, exec })), JSON.stringify(exec)?.slice(0, 80));
});

// ----------------------------------------------------------------------------- events

const OUTPUT = { session_id: SESSION, call_id: 'call_1', seq: 0, stream: 'stdout', text: 'ok\n  1 passing\n' };

test('team_exec_output is rebuilt; a malformed one is dropped', () => {
  assert.deepEqual(checkedEvent('team_exec_output', { ...OUTPUT, client_id: 'client_x', device_id: 'device_x' }), OUTPUT);
  assert.deepEqual(checkedEvent('team_exec_output', { ...OUTPUT, stream: 'stderr', seq: 41, text: '' }), { ...OUTPUT, stream: 'stderr', seq: 41, text: '' });
  assert.equal(checkedEvent('team_exec_output', { ...OUTPUT, text: 'x'.repeat(65536) }).text.length, 65536);
  for (const change of [{ text: 'x'.repeat(65537) }, { text: 5 }, { text: undefined }, { seq: -1 }, { seq: 1.5 }, { seq: '1' }, { seq: undefined }, { stream: 'stdin' },
    { stream: undefined }, { call_id: 5 }, { call_id: '' }, { call_id: undefined }, { session_id: 'sess bad' }, { session_id: undefined }]) {
    assert.equal(checkedEvent('team_exec_output', { ...OUTPUT, ...change }), null, JSON.stringify(change).slice(0, 60));
  }
});

function openConversation() {
  const sent = [];
  const manager = { command: async (operation, params, options) => {
    sent.push(operation);
    return operation === 'sessions.snapshot' ? { ok: true, snapshot: { cursor: 1, session: { session_id: SESSION, title: 'T', revision: 'boot:1', plan_mode: false },
      messages: [], message_count: 0, has_more: false, active_turn: null, pending_approvals: [], pending_questions: [] } }
      : { ok: true, viewing: true, viewers: [], params, options };
  } };
  const pushes = [];
  const conv = createProjectConversations({ manager, teamId: 'team_a', online: () => true, timers: fakeTimers(), push: (payload) => pushes.push(payload) });
  return { conv, pushes, sent };
}

test('an open conversation receives team_exec_output as a conversation_event, with no snapshot read; a malformed one and one for another conversation are not forwarded', async () => {
  const { conv, pushes, sent } = openConversation();
  await conv.call('conversationOpen', { session_id: SESSION });
  const before = [pushes.length, sent.length];
  conv.onEvent({ event_type: 'team_exec_output', ...OUTPUT, client_id: 'client_x' });
  assert.deepEqual(pushes.slice(before[0]), [{ team_id: 'team_a', kind: 'conversation_event', session_id: SESSION, event_type: 'team_exec_output', event: OUTPUT }]);
  assert.equal(sent.length, before[1], 'live output reads nothing');
  const [count] = [pushes.length];
  conv.onEvent({ event_type: 'team_exec_output', ...OUTPUT, seq: -1 });
  conv.onEvent({ event_type: 'team_exec_output', ...OUTPUT, stream: 'stdin' });
  conv.onEvent({ event_type: 'team_exec_output', ...OUTPUT, session_id: 'sess_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' });
  assert.equal(pushes.length, count);
});

// team_execution_status is team-wide: team-service.js keeps the latest per team and pushes it in the state push.
function serviceOver(t, count = 1) {
  const userDataPath = tempProfile(t, 'jenny-team-execution-');
  const secureStore = createMemorySecureStore();
  const records = Array.from({ length: count }, () => savedRecord());
  for (const record of records) {
    assert.equal(saveClientFile(userDataPath, record).ok, true);
    secureStore.values.set(`team_device_key:${record.team_id}`, `seed-of-${record.team_id}`);
  }
  const managers = fakeManagers();
  const states = [];
  const service = createTeamService({ userDataPath, getSecureStore: () => secureStore, createManager: managers.createManager,
    sendState: (snapshot) => states.push(JSON.parse(JSON.stringify(snapshot))), spawnChild: () => { throw new Error('no child expected'); }, now: () => 1_000_000 });
  t.after(() => service.stopAll().catch(() => {}));
  return { service, managers, records, states };
}
const publish = (manager, event) => manager.listeners.forEach((listener) => listener(event));

test('a team_execution_status event reaches the state push under executions[team_id], without the project rows; a bad one changes nothing', async (t) => {
  const w = serviceOver(t, 2);
  await w.service.startExisting();
  const [first, second] = w.managers.made;
  const [a, b] = [first.teamId, second.teamId];
  assert.deepEqual(w.service.snapshot().executions, {}, 'nothing before an event');
  const pushes = w.states.length;
  publish(first, { event_type: 'team_execution_status', ...EXECUTION, projects: [PROJECT_ROW], secret: 'x' });
  assert.deepEqual(w.service.snapshot().executions, { [a]: EXECUTION });
  assert.deepEqual(w.states.at(-1).executions, { [a]: EXECUTION }, 'pushed to the renderer');
  assert.equal(w.states.length, pushes + 1);
  publish(first, { event_type: 'team_execution_status', ...EXECUTION });
  assert.equal(w.states.length, pushes + 1, 'the same status again pushes nothing');
  publish(first, { event_type: 'team_execution_status', ...EXECUTION, state: 'bogus' });
  publish(first, { event_type: 'team_execution_status', enabled: true });
  publish(first, { event_type: 'team_pool_nodes', ...EXECUTION });
  assert.deepEqual(w.service.snapshot().executions, { [a]: EXECUTION }, 'a malformed event or another type changes nothing');
  publish(second, { event_type: 'team_execution_status', enabled: false, allow_dep_prepare: false, state: 'unavailable', reason: 'docker_missing' });
  assert.deepEqual(w.service.snapshot().executions[b], { enabled: false, allow_dep_prepare: false, state: 'unavailable', reason: 'docker_missing' });
  assert.equal(w.service.snapshot().executions[a].state, 'ready', 'one team\'s status never overwrites another\'s');
});

test('a team that goes away takes its execution status with it', async (t) => {
  const w = serviceOver(t, 1);
  await w.service.startExisting();
  const [teamId] = w.records.map((record) => record.team_id);
  publish(w.managers.made[0], { event_type: 'team_execution_status', ...EXECUTION });
  assert.deepEqual(Object.keys(w.service.snapshot().executions), [teamId]);
  assert.deepEqual(await w.service.handle('removeTeam', { team_id: teamId }), { ok: true });
  assert.deepEqual(w.service.snapshot().executions, {});
});

// ----------------------------------------------------------------------------- reason words

test('the reason words the renderer may now receive are on the closed list', () => {
  for (const word of ['team_execution_unavailable', 'team_execution_off', 'team_dep_prepare_off', 'team_execution_busy', 'team_execution_invalid',
    'team_execution_no_projects_root', 'team_execution_write_failed', 'team_dep_busy', 'team_dep_no_manifests', 'team_dep_manifest_invalid',
    'team_dep_manifests_too_large', 'team_dep_manifest_ambiguous']) {
    assert.ok(PROJECT_REASONS.includes(word), word);
  }
});
