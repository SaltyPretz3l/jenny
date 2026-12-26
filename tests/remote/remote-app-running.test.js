'use strict';

// new-test-file: schedules, Jenny's settings and saved permissions from a phone (row 277, G13, G14 and G17), over the
// real config service, schedule service and rule stores.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { ShellConfigService } = require('../../services/shell-config-service');
const { createPrimaryScheduleService } = require('../../services/primary-schedule-service');
const { PRIMARY_SETTINGS_KEYS } = require('../../services/primary-settings-contract');
const { FileAccessRuleStore } = require('../../services/tools/file-access-rules');
const { ProjectToolRuleStore } = require('../../services/tools/project-tool-rules');
const { ToolPermissionStore } = require('../../services/tools/tool-permission-store');
const { createAuthority, contentRules } = require('../../services/remote/remote-authority');
const { createDeviceActor } = require('../../services/remote/remote-policy');
const { createSessionAccess } = require('../../services/remote/remote-session-access');
const { createRemoteSchedulesAdapter } = require('../../services/remote/remote-schedules-adapter');
const { createRemoteSettingsAdapter } = require('../../services/remote/remote-settings-adapter');
const { createRemoteRulesAdapter } = require('../../services/remote/remote-rules-adapter');
const { cleanupTrackedResources, createTrackedTempDir } = require('../helpers/resource-cleanup');

test.afterEach(async () => cleanupTrackedResources());

const refused = (reason, detail = null) => (error) => {
  assert.deepEqual([error.reason, error.detail], [reason, detail]);
  return true;
};
const ACTOR = createDeviceActor({ deviceId: `rdev_${'A'.repeat(16)}`, transport: 'loopback_https', sessionEpoch: 'e1' });
const context = (checked) => ({ authority: createAuthority({ stateFor: () => 'on', isChecked: () => checked, noteUse: () => {}, armedFullAuto: () => {} }, ACTOR, {}) });
const FULL = context(false);
const CHECKED = context(true);
// Monday 2026-11-02 07:00 local.
const NOW = new Date(2026, 10, 2, 7, 0).getTime();
const DAILY = { type: 'daily_at', daily_at: '08:00', weekdays: [1, 3] };

function rig({ session = {}, flags = {} } = {}) {
  const directory = createTrackedTempDir('jenny-remote-running-');
  const configService = new ShellConfigService({ userDataPath: directory, env: {} });
  const chat = { id: 'sess_primary', title: 'Jenny', session_role: 'primary', ...session };
  const calls = { held: [], announced: 0, events: [], applied: 0 };
  const backend = {
    configService,
    featureFlags: flags,
    sessionStore: { getSessionSummary: (id) => (id === chat.id ? { ...chat } : null), listSessions: () => [chat] },
    activeStreams: new Map(),
    primaryChatControls: {
      primarySessionId: () => chat.id,
      recordScheduleEvent: (event) => { calls.events.push(event.kind); return true; },
    },
    primaryScheduledChecks: {
      listHeld: () => calls.held,
      runHeld: async () => calls.answer || { ok: true },
      skipHeld: async (id) => { calls.skipped = id; return { ok: true }; },
    },
    homeAssistantService: { announceReminders: () => { calls.announced += 1; } },
    refreshManagedConfig: async () => { calls.applied += 1; },
  };
  backend.primarySchedules = createPrimaryScheduleService({
    shellConfigService: () => configService, controls: () => backend.primaryChatControls, featureFlags: () => flags, now: () => NOW,
  });
  const sessionAccess = createSessionAccess({ backendService: backend });
  return { directory, configService, backend, sessionAccess, chat, calls };
}

const runner = (handlers) => async (operation, params = {}, ctx = FULL) => handlers[operation](ACTOR, params, ctx);

test('a phone keeps reminders and checks as Home does, each by its own limits', async () => {
  const h = rig();
  const run = runner(createRemoteSchedulesAdapter({ backendService: h.backend, sessionAccess: h.sessionAccess, now: () => NOW }).handlers);
  const often = { type: 'interval_minutes', interval_minutes: 5 };
  const reminder = (await run('schedules.create', { kind: 'reminder', label: ' Stretch ', words: '', cadence: often })).schedule;
  assert.deepEqual([reminder.kind, reminder.label, reminder.on, reminder.cadence], ['reminder', 'Stretch', true, often]);
  assert.match(reminder.next_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d$/);
  await assert.rejects(run('schedules.create', { kind: 'check', label: 'Look', words: 'Look', cadence: often }), refused('invalid_request', 'bad_schedule'), 'a check waits longer');
  const check = (await run('schedules.create', { kind: 'check', label: 'Morning', words: 'What finished?', cadence: DAILY })).schedule;
  assert.deepEqual([check.kind, check.words, check.cadence, check.next_at], ['check', 'What finished?', DAILY, '2026-11-02T08:00']);
  const list = await run('schedules.list');
  assert.deepEqual([list.today, list.can_add_check, list.schedules.map((row) => row.kind).sort()], ['2026-11-02', true, ['check', 'reminder']]);
  // Changing one thing leaves the rest.
  const off = (await run('schedules.update', { id: check.id, on: false })).schedule;
  assert.deepEqual([off.on, off.words, off.next_at], [false, 'What finished?', '']);
  const renamed = (await run('schedules.update', { id: reminder.id, label: 'Walk' })).schedule;
  assert.deepEqual([renamed.label, renamed.cadence], ['Walk', often]);
  await assert.rejects(run('schedules.create', { kind: 'reminder', label: 'x', words: '', cadence: { type: 'once_at', once_at: '2020-01-01T08:00' } }), refused('invalid_request', 'bad_schedule'));
  await assert.rejects(run('schedules.create', { kind: 'reminder', label: '  ', words: '', cadence: often }), refused('invalid_request', 'bad_schedule'));
  assert.deepEqual(await run('schedules.delete', { id: check.id }), { deleted: true });
  await assert.rejects(run('schedules.delete', { id: check.id }), refused('not_found'));
  assert.ok(h.calls.announced >= 5, 'Home on the PC is told each time');
  assert.equal(h.calls.events.at(-1), 'schedule_cancelled');
});

test('a held check says why, and runs or is skipped only when it still waits', async () => {
  const h = rig();
  const run = runner(createRemoteSchedulesAdapter({ backendService: h.backend, sessionAccess: h.sessionAccess, now: () => NOW }).handlers);
  const { schedule } = await run('schedules.create', { kind: 'check', label: 'Morning', words: 'What finished?', cadence: DAILY });
  h.calls.held = [{ reminder_id: schedule.id, reason: 'model_too_small' }];
  assert.equal((await run('schedules.list')).schedules[0].held, 'model_too_small');
  h.calls.held = [{ reminder_id: schedule.id, reason: 'Something in words' }];
  assert.equal((await run('schedules.list')).schedules[0].held, 'waiting');
  assert.deepEqual(await run('schedules.run_held', { id: schedule.id }), { done: true });
  h.calls.answer = { ok: false, reason: 'still_waiting' };
  await assert.rejects(run('schedules.run_held', { id: schedule.id }), refused('invalid_request', 'still_waiting'));
  assert.deepEqual(await run('schedules.skip_held', { id: schedule.id }), { done: true });
  assert.equal(h.calls.skipped, schedule.id);
});

test('a check in a chat that may use the mouse asks for the check of the phone; a locked-down Jenny chat has none', async () => {
  const cadence = DAILY;
  const h = rig({ session: { tool_category_overrides: { computer_use: true } } });
  const run = runner(createRemoteSchedulesAdapter({ backendService: h.backend, sessionAccess: h.sessionAccess, now: () => NOW }).handlers);
  const create = (ctx) => run('schedules.create', { kind: 'check', label: 'Look', words: 'Look at it', cadence }, ctx);
  await assert.rejects(create(FULL), (error) => error.reason === 'check_needed');
  const { schedule } = await create(CHECKED);
  await run('schedules.update', { id: schedule.id, label: 'Look again' });
  await assert.rejects(run('schedules.update', { id: schedule.id, cadence: { type: 'once_at', once_at: '2026-11-02T07:02' } }), (error) => error.reason === 'check_needed');
  await run('schedules.update', { id: schedule.id, on: false });
  await assert.rejects(run('schedules.update', { id: schedule.id, on: true }), (error) => error.reason === 'check_needed');
  await assert.rejects(run('schedules.run_held', { id: schedule.id }), (error) => error.reason === 'check_needed');
  h.chat.lockdown = true;
  assert.deepEqual(await run('schedules.list'), { today: '2026-11-02', schedules: [], can_add_check: false });
  await assert.rejects(run('schedules.delete', { id: schedule.id }), refused('not_found'));
  await assert.rejects(create(CHECKED), refused('invalid_request', 'checks_off'));
});

test('a phone reads and changes exactly the settings on the closed list', async () => {
  const h = rig();
  let window = { ok: false, reason: 'unavailable' };
  const appServices = {
    applyFeatureSettingsPatch: async () => ({ ok: true }),
    getAppearanceRelay: () => ({ read: async () => { h.calls.asked = (h.calls.asked || 0) + 1; return window; }, apply: async () => window }),
  };
  const run = runner(createRemoteSettingsAdapter({ backendService: h.backend, appServices }).handlers);
  const rows = (await run('settings.list')).settings;
  assert.deepEqual(rows.map((row) => row.key).sort(), [...PRIMARY_SETTINGS_KEYS].sort());
  assert.equal(h.calls.asked, 1, 'one question to the window');
  assert.deepEqual(rows.filter((row) => !row.available).map((row) => row.group), ['appearance', 'appearance', 'appearance', 'appearance']);
  assert.ok(!rows.some((row) => /remote|key|token|permission_mode|secret/.test(row.key)));
  const clock = (await run('settings.change', { key: 'time_format_24h', value: true })).setting;
  assert.equal(clock.value, true);
  assert.equal((await run('settings.list')).settings.find((row) => row.key === 'time_format_24h').value, true);
  await assert.rejects(run('settings.change', { key: 'time_format_24h', value: 'yes' }), (error) => error.reason === 'invalid_request');
  await assert.rejects(run('settings.change', { key: 'remote_control', value: true }), refused('desktop_only'));
  const palette = rows.find((row) => row.group === 'appearance').key;
  await assert.rejects(run('settings.change', { key: palette, value: 'midnight' }), (error) => error.reason === 'invalid_request');
  window = { ok: true, values: {}, options: {} };
  // Only turning the question off needs the check.
  assert.equal(contentRules('settings.change', { key: 'memory_ask_before_saving', value: false }).length, 1);
  assert.equal(contentRules('settings.change', { key: 'memory_ask_before_saving', value: true }).length, 0);
  assert.equal(contentRules('projects.create', { path: 'D:\\work' }).length, 1);
  assert.equal(contentRules('projects.create', { name: 'Ideas' }).length, 0);
});

test('the rules of a locked-down Jenny chat are neither listed nor removed, whatever name is asked for', async () => {
  const h = rig();
  const gone = [];
  Object.assign(h.backend.primaryChatControls, {
    getState: () => ({
      ok: true, session_id: h.chat.id, rules: [{ rule_id: 'r1', action: 'send_message', effect: 'allow' }], permissions: [{ permission_id: 'l1', project_id: '*' }],
    }),
    revokeActionRule: ({ rule_id: id }) => { gone.push(id); return { ok: id === 'r1' }; },
    revokeLaunch: ({ permission_id: id }) => { gone.push(id); return { ok: id === 'l1' }; },
  });
  const run = runner(createRemoteRulesAdapter({ backendService: h.backend, sessionAccess: h.sessionAccess }).handlers);
  const both = [{ kind: 'jenny_rule', id: 'r1' }, { kind: 'jenny_launch', id: 'l1' }];
  h.chat.lockdown = true;
  assert.deepEqual((await run('rules.list')).rules, []);
  for (const params of [...both, { kind: 'jenny_rule', id: 'none' }]) await assert.rejects(run('rules.remove', params), refused('not_found'));
  assert.deepEqual(gone, [], 'its own store is not even asked');
  h.chat.lockdown = false;
  assert.equal((await run('rules.list')).rules.length, 2);
  for (const params of both) assert.deepEqual(await run('rules.remove', params), { removed: true });
  assert.deepEqual(gone, ['r1', 'l1']);
});

test('every saved rule is one plain list, and each kind goes from its own store', async () => {
  const h = rig();
  const at = (...parts) => path.join(h.directory, ...parts);
  for (const folder of ['app', 'Reference', path.join('Reference', 'private')]) fs.mkdirSync(at(folder), { recursive: true });
  const real = fs.realpathSync.native(h.directory);
  const authority = { project_id: 'project_alpha', root_path: path.join(real, 'app'), root_id: 'root_1', root_revision: 1, device_id: '7', inode: '11' };
  const store = new ToolPermissionStore(at('tool-permissions.json'));
  store.fileAccessRules = new FileAccessRuleStore(at('file-access-rules.json'));
  store.projectToolRules = new ProjectToolRuleStore(at('project-tool-rules.json'), { mcpServers: () => [], onChange: () => {} });
  store.setPolicy('delete_file', 'deny');
  store.grantAlwaysAllow('write_file', {}, authority);
  const readable = store.fileAccessRules.save({ authority, targetPath: path.join(real, 'Reference'), kind: 'folder', expectedRevision: 0 });
  store.fileAccessRules.saveExclusion({ projectId: 'project_alpha', ruleId: readable.id, targetPath: path.join(real, 'Reference', 'private'), kind: 'folder', expectedRevision: 1 });
  Object.assign(h.backend, {
    toolPermissionStore: store,
    projectService: { list: () => [{ id: 'project_alpha', name: 'Alpha' }] },
    projectAuthority: { captureProjectRecordAsync: async (project) => { assert.equal(project.id, 'project_alpha'); return authority; } },
  });
  const run = runner(createRemoteRulesAdapter({ backendService: h.backend, sessionAccess: h.sessionAccess }).handlers);
  const { rules, truncated } = await run('rules.list');
  assert.equal(truncated, false);
  const of = (kind) => rules.find((row) => row.kind === kind);
  assert.deepEqual([of('policy').subject, of('policy').effect, of('policy').loosens], ['delete_file', 'deny', true]);
  assert.deepEqual([of('grant').tool, of('grant').project, of('grant').effect, of('grant').loosens], ['write_file', 'Alpha', 'allow', false]);
  assert.deepEqual([of('file').tool, of('file').subject], ['folder', path.join(real, 'Reference')]);
  assert.deepEqual([of('file_exclusion').effect, of('file_exclusion').subject], ['deny', path.join(real, 'Reference', 'private')]);
  const drop = (row) => run('rules.remove', { kind: row.kind, id: row.id, ...(row.project_id ? { project_id: row.project_id } : {}) });
  // Taking an exception away would give Jenny files to read: only the PC does that.
  await assert.rejects(drop(of('file_exclusion')), refused('desktop_only'));
  for (const kind of ['policy', 'grant', 'file']) assert.deepEqual(await drop(of(kind)), { removed: true }, kind);
  await assert.rejects(drop(of('grant')), refused('not_found'));
  assert.deepEqual((await run('rules.list')).rules, []);
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.ok(h.calls.applied >= 2, 'the running engine reads its rules again');
});
