'use strict';

// new-test-file: row 223 Phase 3, the project settings store and its two operations (project-settings*.js); a new
// surface, with no existing test file.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { hostFailure, validateCommand } = require('../../server/api-contract');
const { LIMITS, PULSE_EVENTS, STORE_DIRS } = require('../../server/team/collab-contract');
const { defaultSettings, validateSettingsDoc } = require('../../server/team/collab-schemas');
const { createProjectSettings } = require('../../server/team/project-settings');
const { createProjectSettingsStore } = require('../../server/team/project-settings-store');
const { createCollabCast } = require('./helpers/team-collab-cast');

const P = 'project_alpha';
const OWNER = 'member_owner';
const ADMIN = 'member_admin';

function tempProfile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-project-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const folderOf = (profile) => path.join(profile, STORE_DIRS.project_policy);
const fileOf = (profile, projectId = P) => path.join(folderOf(profile), `${projectId}.json`);
const entriesOf = (profile) => (fs.existsSync(folderOf(profile)) ? fs.readdirSync(folderOf(profile)).sort() : []);
const logger = () => { const lines = []; return { lines, log: (level, event, fields) => lines.push([level, event, fields]) }; };

function stored(projectId, patch = {}) {
  return { ...defaultSettings(projectId), ...patch };
}
function seed(profile, doc, projectId = P) {
  fs.mkdirSync(folderOf(profile), { recursive: true });
  fs.writeFileSync(fileOf(profile, projectId), typeof doc === 'string' ? doc : JSON.stringify(doc));
}

// ---- the store ----------------------------------------------------------------------------------------------

test('store: a missing file reads as the default document, rev 0, pulse off with all four events', (t) => {
  const store = createProjectSettingsStore({ userDataPath: tempProfile(t) });
  assert.deepEqual(store.read(P), { ok: true, settings: defaultSettings(P) });
  assert.equal(store.read(P).settings.rev, 0);
  assert.deepEqual(store.read(P).settings.pulse, { enabled: false, events: [...PULSE_EVENTS] });
});

test('store: a write round-trips through the file, atomically, into a new store', (t) => {
  const profile = tempProfile(t);
  const doc = stored(P, { rev: 3, pulse: { enabled: true, events: ['upload'] }, updated_by: OWNER, updated_at: '2026-12-07T10:00:00.000Z' });
  assert.deepEqual(createProjectSettingsStore({ userDataPath: profile }).write(P, doc), { ok: true });
  assert.deepEqual(entriesOf(profile), [`${P}.json`], 'no temp file is left');
  assert.deepEqual(JSON.parse(fs.readFileSync(fileOf(profile), 'utf8')), doc);
  assert.deepEqual(createProjectSettingsStore({ userDataPath: profile }).read(P), { ok: true, settings: doc });
});

test('store: a document that does not validate is refused and writes nothing', (t) => {
  const profile = tempProfile(t);
  const store = createProjectSettingsStore({ userDataPath: profile });
  for (const bad of [stored(P, { review_mode: 'nobody' }), stored('project_other'), { ...stored(P), extra: 1 }, null]) {
    const answer = store.write(P, bad);
    assert.equal(answer.ok, false);
    assert.equal(answer.error.reason, 'team_settings_write_failed');
    assert.equal(answer.error.retryable, true);
  }
  assert.equal(store.write('../escape', stored(P)).error.reason, 'team_settings_write_failed');
  assert.deepEqual(entriesOf(profile), []);
});

test('store: a project id is checked before it touches a path', (t) => {
  const profile = tempProfile(t);
  const store = createProjectSettingsStore({ userDataPath: profile });
  for (const id of ['../x', 'project_a/b', 'project_general', '', 'project_', null, 7]) {
    assert.equal(store.read(id).ok, false, String(id));
    assert.equal(store.read(id).error.reason, 'team_settings_unavailable');
    assert.equal(store.remove(id), false);
  }
});

test('store: reads are cached (at most 64 documents) and the cache never hands out its own object', (t) => {
  const profile = tempProfile(t);
  const store = createProjectSettingsStore({ userDataPath: profile });
  store.write(P, stored(P, { rev: 1 }));
  fs.writeFileSync(fileOf(profile), JSON.stringify(stored(P, { rev: 9 })));
  assert.equal(store.read(P).settings.rev, 1, 'served from the cache, not the changed file');
  const handed = store.read(P).settings;
  handed.rev = 77;
  handed.pulse.events.length = 0;
  assert.equal(store.read(P).settings.rev, 1);
  assert.equal(store.read(P).settings.pulse.events.length, 4);
  // Past 64 documents the oldest is dropped, so its changed file is read again.
  for (let index = 0; index < 64; index += 1) store.write(`project_c${index}`, stored(`project_c${index}`));
  assert.equal(store.read(P).settings.rev, 9, 'evicted: read from the file');
});

test('store: a file refused for its content is set aside once and the project reads as the default', (t) => {
  const profile = tempProfile(t);
  const log = logger();
  const store = createProjectSettingsStore({ userDataPath: profile, logger: log.log, now: () => 1234 });
  seed(profile, '{ not json');
  assert.deepEqual(store.read(P), { ok: true, settings: defaultSettings(P) });
  assert.deepEqual(entriesOf(profile), [`${P}.refused-1234.json`]);
  assert.deepEqual(store.read(P), { ok: true, settings: defaultSettings(P) }, 'read again: nothing more is set aside');
  assert.deepEqual(entriesOf(profile), [`${P}.refused-1234.json`]);
  assert.equal(log.lines.filter(([, event]) => event === 'team_project_settings.set_aside').length, 1);
  assert.deepEqual(log.lines[0][2], { project_id: P, reason: 'unreadable' });
  // Valid JSON of the wrong shape, and another project's document, are set aside too.
  const other = createProjectSettingsStore({ userDataPath: profile, now: () => 5678 });
  seed(profile, { ...stored(P), review_mode: 'nobody' });
  assert.equal(other.read(P).settings.rev, 0);
  seed(profile, stored('project_beta', { rev: 4 }), P);
  assert.equal(createProjectSettingsStore({ userDataPath: profile, now: () => 9999 }).read(P).settings.rev, 0);
  assert.deepEqual(entriesOf(profile), [`${P}.refused-1234.json`, `${P}.refused-5678.json`, `${P}.refused-9999.json`]);
  // The set-aside file is no longer the project's document: a write now makes a fresh one.
  assert.deepEqual(store.write(P, stored(P, { rev: 1 })), { ok: true });
  assert.equal(createProjectSettingsStore({ userDataPath: profile }).read(P).settings.rev, 1);
});

test('store: a newer schema is never touched and reads as unavailable', (t) => {
  const profile = tempProfile(t);
  const log = logger();
  const store = createProjectSettingsStore({ userDataPath: profile, logger: log.log });
  const newer = JSON.stringify({ ...stored(P), schema_version: 3 });
  seed(profile, newer);
  const answer = store.read(P);
  assert.equal(answer.ok, false);
  assert.equal(answer.error.reason, 'team_settings_unavailable');
  assert.equal(fs.readFileSync(fileOf(profile), 'utf8'), newer, 'the file is as it was');
  assert.deepEqual(entriesOf(profile), [`${P}.json`]);
  assert.ok(log.lines.some(([, event]) => event === 'team_project_settings.schema_newer'));
});

test('store: a hard-linked file is never read, and a symbolic link is never followed', (t) => {
  const profile = tempProfile(t);
  const outside = path.join(profile, 'elsewhere.json');
  fs.writeFileSync(outside, JSON.stringify(stored(P, { rev: 5 })));
  fs.mkdirSync(folderOf(profile), { recursive: true });
  fs.linkSync(outside, fileOf(profile));
  const store = createProjectSettingsStore({ userDataPath: profile, now: () => 1 });
  assert.equal(store.read(P).settings.rev, 0, 'the linked document is not read');
  assert.deepEqual(entriesOf(profile), [`${P}.refused-1.json`]);
  assert.equal(JSON.parse(fs.readFileSync(outside, 'utf8')).rev, 5, 'the link target is left alone');
  let linked = true;
  try { fs.symlinkSync(outside, fileOf(profile, 'project_beta')); } catch { linked = false; }
  if (linked) {
    assert.equal(createProjectSettingsStore({ userDataPath: profile, now: () => 2 }).read('project_beta').settings.rev, 0);
    assert.equal(JSON.parse(fs.readFileSync(outside, 'utf8')).rev, 5);
  }
});

test('store: remove deletes the file and its set-aside copies and forgets the cache; another project is untouched', (t) => {
  const profile = tempProfile(t);
  const store = createProjectSettingsStore({ userDataPath: profile, now: () => 7 });
  assert.equal(store.remove(P), true, 'nothing to remove is fine');
  seed(profile, '{ broken');
  store.read(P);
  store.write(P, stored(P, { rev: 2 }));
  store.write('project_beta', stored('project_beta', { rev: 1 }));
  assert.deepEqual(entriesOf(profile), [`${P}.json`, `${P}.refused-7.json`, 'project_beta.json']);
  assert.equal(store.remove(P), true);
  assert.deepEqual(entriesOf(profile), ['project_beta.json']);
  assert.equal(store.read(P).settings.rev, 0, 'forgotten, not served from the cache');
  assert.equal(store.read('project_beta').settings.rev, 1);
});

test('store: prune removes the files of projects that are gone, keeps the rest, and keeps a file when the check throws', (t) => {
  const profile = tempProfile(t);
  const store = createProjectSettingsStore({ userDataPath: profile, now: () => 3 });
  for (const id of ['project_live', 'project_dead', 'project_odd']) store.write(id, stored(id));
  fs.writeFileSync(path.join(folderOf(profile), 'project_dead.refused-3.json'), '{}');
  fs.writeFileSync(path.join(folderOf(profile), 'notes.txt'), 'x');
  const removed = store.prune((id) => {
    if (id === 'project_odd') throw new Error('directory busy');
    return id === 'project_live';
  });
  assert.equal(removed, 2, 'the dead project and its set-aside copy');
  assert.deepEqual(entriesOf(profile), ['notes.txt', 'project_live.json', 'project_odd.json']);
  assert.equal(store.read('project_dead').settings.rev, 0);
  assert.equal(createProjectSettingsStore({ userDataPath: tempProfile(t) }).prune(() => false), 0, 'no folder: nothing');
});

// ---- the operations -----------------------------------------------------------------------------------------

function operations(t, { clock = () => Date.parse('2026-12-07T12:00:00.000Z'), ...ports } = {}) {
  const profile = tempProfile(t);
  const cast = createCollabCast();
  const store = createProjectSettingsStore({ userDataPath: profile });
  const published = [];
  const settings = createProjectSettings({ store, directory: cast.fixture.directory, clock, ...ports });
  const call = (operation, params, actor = OWNER) => settings.dispatch({ operation, params },
    { params, publish: (type, payload, options) => published.push({ type, payload, options }),
      actor: { member_id: actor, owner: actor === OWNER, device_id: 'device_x' } });
  return { call, cast, published, profile, settings, store };
}
const set = (call, expected, pulse, actor) => call('team.project.settings.set', { project_id: P, expected_rev: expected, pulse }, actor);

test('settings: handles the two operations; only the get is a read', (t) => {
  const { settings } = operations(t);
  assert.equal(settings.handles('team.project.settings.get'), true);
  assert.equal(settings.handles('team.project.settings.set'), true);
  assert.equal(settings.handles('team.project.rules.list'), false);
  assert.equal(settings.isRead('team.project.settings.get'), true);
  assert.equal(settings.isRead('team.project.settings.set'), false);
});

test('settings: get answers the document without its schema version; a fresh project is rev 0 and off', async (t) => {
  const { call } = operations(t);
  const answer = await call('team.project.settings.get', { project_id: P });
  assert.equal(answer.ok, true);
  const { schema_version: version, ...rest } = defaultSettings(P);
  assert.equal(version, 2);
  assert.deepEqual(answer.settings, { ...rest, deps: { state: 'none', prepared_at: null, prepared_by: null, reason: null } }); // row 145 E1
  assert.equal(Object.hasOwn(answer.settings, 'schema_version'), false);
});

test('settings: set bumps the rev, stamps the admin and the time, orders the events and publishes to the project', async (t) => {
  const { call, published, store } = operations(t);
  const answer = await set(call, 0, { enabled: true, events: ['approval', 'plan', 'upload'] }, ADMIN);
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.settings.pulse, { enabled: true, events: ['plan', 'upload', 'approval'] }, 'PULSE_EVENTS order');
  assert.equal(answer.settings.rev, 1);
  assert.equal(answer.settings.updated_by, ADMIN);
  assert.equal(answer.settings.updated_at, '2026-12-07T12:00:00.000Z');
  assert.equal(Object.hasOwn(answer.settings, 'schema_version'), false);
  assert.deepEqual(store.read(P).settings, { ...answer.settings, schema_version: 2 });
  assert.equal(published.length, 1);
  assert.equal(published[0].type, 'team_project_settings_changed');
  assert.deepEqual(published[0].payload, { project_id: P, rev: 1 });
  assert.equal(published[0].options.bucket, `project:${P}`);
  // Every other field of the document is as it was.
  const { pulse, rev, updated_by: by, updated_at: at, ...others } = answer.settings;
  const { pulse: p0, rev: r0, updated_by: b0, updated_at: a0, schema_version: v0, ...original } = defaultSettings(P);
  assert.deepEqual(others, original);
  assert.deepEqual([r0, b0, a0, v0, p0.enabled], [0, null, null, 2, false]);
  assert.deepEqual([rev, by, at, pulse.enabled], [1, ADMIN, '2026-12-07T12:00:00.000Z', true]);
});

test('settings: the event reaches the project members and never an outsider', async (t) => {
  const { call, published, cast } = operations(t);
  await set(call, 0, { enabled: true, events: ['plan'] });
  const audience = published[0].options.audience;
  const ids = (personas) => personas.map((persona) => cast.actors[persona].member_id).sort();
  assert.deepEqual([...audience].sort(), ids(['owner', 'admin', 'writer', 'writer2', 'reader', 'read_only']));
  assert.equal(audience.has(cast.actors.outsider.member_id), false, 'member_out holds no row in project_alpha');
  assert.equal(audience.has(cast.actors.pending.member_id), false);
});

test('settings: a set against a stale rev is a conflict and changes nothing; a repeated set still bumps the rev', async (t) => {
  const { call, published, store } = operations(t);
  assert.equal((await set(call, 0, { enabled: true, events: ['plan'] })).settings.rev, 1);
  const stale = await set(call, 0, { enabled: false, events: [] });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.reason, 'team_settings_conflict');
  assert.equal(stale.error.code, hostFailure('conflict', 'x').error.code);
  assert.equal(store.read(P).settings.rev, 1);
  assert.equal(published.length, 1, 'a refused set publishes nothing');
  const same = await set(call, 1, { enabled: true, events: ['plan'] });
  assert.equal(same.settings.rev, 2, 'equal to the stored pulse: still a new revision');
  assert.equal(published.length, 2);
});

test('settings: a settings file that cannot be used answers its failure and writes nothing', async (t) => {
  const { call, profile, published } = operations(t);
  seed(profile, JSON.stringify({ ...stored(P), schema_version: 3 }));
  for (const answer of [await call('team.project.settings.get', { project_id: P }),
    await set(call, 0, { enabled: true, events: [] })]) {
    assert.equal(answer.ok, false);
    assert.equal(answer.error.reason, 'team_settings_unavailable');
  }
  assert.equal(published.length, 0);
});

test('settings: a failing write answers team_settings_write_failed and publishes nothing', async (t) => {
  const { call, profile, published } = operations(t);
  fs.writeFileSync(folderOf(profile), 'not a folder'); // a file where the store's folder goes: nothing can be written
  const answer = await set(call, 0, { enabled: true, events: [] });
  assert.equal(answer.ok, false);
  assert.equal(['team_settings_write_failed', 'team_settings_unavailable'].includes(answer.error.reason), true);
  assert.equal(published.length, 0);
});

test('settings: pulseOf reads the stored pulse and fails quiet', async (t) => {
  const { call, profile, settings } = operations(t);
  assert.deepEqual(settings.pulseOf(P), { enabled: false, events: [...PULSE_EVENTS] });
  await set(call, 0, { enabled: true, events: ['upload', 'plan'] });
  assert.deepEqual(settings.pulseOf(P), { enabled: true, events: ['plan', 'upload'] });
  assert.deepEqual(settings.pulseOf('not a project'), { enabled: false, events: [] });
  seed(profile, JSON.stringify({ ...stored('project_beta'), schema_version: 3 }), 'project_beta');
  assert.deepEqual(settings.pulseOf('project_beta'), { enabled: false, events: [] }, 'an unusable file: no pulse');
});

const envelope = (params, operation = 'team.project.settings.set') => ({ api_version: 1, operation, request_id: 'request_1',
  client_id: 'client_1', boot_epoch: 'boot_1', session_id: 'session_1', params });

test('settings: the schema takes the pulse and the four review settings, any one with project_id and expected_rev', () => {
  const base = { project_id: P, expected_rev: 0 };
  const pulse = { enabled: true, events: ['plan'] };
  const ok = (extra) => validateCommand(envelope({ ...base, ...extra })).ok;
  assert.equal(ok({ pulse }), true);
  assert.equal(ok({ review_mode: 'second_eyes' }), true);
  assert.equal(ok({ review_mode: 'any_writer' }), true);
  assert.equal(ok({ protected_paths: [] }), true);
  assert.equal(ok({ protected_paths: ['config', 'src/secrets'] }), true);
  assert.equal(ok({ approval_ttl_ms: 600000 }), true);
  assert.equal(ok({ approval_ttl_ms: 604800000 }), true);
  assert.equal(ok({ default_model: null }), true);
  assert.equal(ok({ default_model: 'qwen-32b' }), true);
  assert.equal(ok({ pulse, review_mode: 'second_eyes', protected_paths: ['a'], approval_ttl_ms: 3600000, default_model: null }), true);
  const refused = [{}, { review_mode: 'nobody' }, { review_mode: null }, { protected_paths: 'config' },
    { protected_paths: Array.from({ length: 33 }, (_x, index) => `p${index}`) }, { protected_paths: [''] },
    { protected_paths: ['x'.repeat(513)] }, { protected_paths: [3] }, { approval_ttl_ms: 599999 },
    { approval_ttl_ms: 604800001 }, { approval_ttl_ms: 1000.5 }, { approval_ttl_ms: '600000' }, { default_model: '' },
    { default_model: 'x'.repeat(201) }, { default_model: 7 }, { execution_mode: 'off' }, { pulse, extra: 1 },
    { pulse: { enabled: true, events: ['plan'], x: 1 } }, { pulse: { enabled: true, events: ['nope'] } },
    { pulse: { enabled: true, events: ['plan', 'plan'] } }];
  for (const extra of refused) {
    assert.deepEqual(validateCommand(envelope({ ...base, ...extra })), { ok: false, reason: 'invalid_command_parameters' },
      JSON.stringify(extra));
  }
  assert.equal(validateCommand(envelope({ project_id: P, pulse })).ok, false, 'expected_rev is required');
  assert.equal(validateCommand(envelope({ expected_rev: 0, pulse })).ok, false, 'project_id is required');
  assert.equal(validateCommand(envelope({ ...base, protected_paths: ['x'.repeat(512)] })).ok, true);
  assert.equal(validateCommand(envelope({ ...base, default_model: 'x'.repeat(200) })).ok, true);
  const get = envelope({ project_id: P }, 'team.project.settings.get');
  assert.equal(validateCommand(get).ok, true);
  assert.equal(validateCommand({ ...get, params: { project_id: P, review_mode: 'x' } }).ok, false);
});

test('settings: approval.resolve takes guidance, team.project.ask takes a note and a tag, approval.resume has its own shape', () => {
  const resolve = { stream_id: 'stream_1', approval_id: 'a:b:c', decision_revision: 'rev_1', approved: false };
  const run = (operation, params) => validateCommand(envelope(params, operation));
  assert.equal(run('approval.resolve', resolve).ok, true);
  assert.equal(run('approval.resolve', { ...resolve, guidance: 'Use the staging folder' }).ok, true);
  assert.equal(run('approval.resolve', { ...resolve, guidance: 'g'.repeat(1600) }).ok, true);
  for (const guidance of ['', 'g'.repeat(1601), 5, null]) assert.equal(run('approval.resolve', { ...resolve, guidance }).ok, false);
  const ask = { project_id: P, session_id: 'session_1', member_id: 'member_a' };
  assert.equal(run('team.project.ask', ask).ok, true);
  assert.equal(run('team.project.ask', { ...ask, note: 'n'.repeat(400), tag_approval: true }).ok, true);
  assert.equal(run('team.project.ask', { ...ask, note: '' }).ok, true, 'an empty note is within the schema');
  for (const extra of [{ note: 'n'.repeat(401) }, { note: 4 }, { tag_approval: 'yes' }, { tag: true }]) {
    assert.equal(run('team.project.ask', { ...ask, ...extra }).ok, false, JSON.stringify(extra));
  }
  const resume = { approval_id: 'sess:stream:call', decision_revision: 'rev_1' };
  assert.equal(run('team.project.approval.resume', resume).ok, true);
  assert.equal(run('team.project.approval.resume', { ...resume, approval_id: 'a'.repeat(512) }).ok, true);
  for (const bad of [{ approval_id: resume.approval_id }, { decision_revision: 'rev_1' }, { ...resume, approval_id: '' },
    { ...resume, approval_id: 'a'.repeat(513) }, { ...resume, decision_revision: 'bad rev' }, { ...resume, project_id: P }]) {
    assert.equal(run('team.project.approval.resume', bad).ok, false, JSON.stringify(bad));
  }
  assert.equal(validateCommand({ ...envelope(resume, 'team.project.approval.resume'), session_id: undefined }).ok, false,
    'the conversation is the envelope\'s session');
});

// ---- the review settings ------------------------------------------------------------------------------------

const auditRecorder = (answer = { ok: true }) => {
  const entries = [];
  return { entries, audit: (entry) => { entries.push(entry); return typeof answer === 'function' ? answer(entry) : answer; } };
};
const setPolicy = (call, expected, patch, actor) => call('team.project.settings.set',
  { project_id: P, expected_rev: expected, ...patch }, actor);

test('settings: a set changes only the fields it carries and keeps the others', async (t) => {
  const { call, store } = operations(t, { audit: auditRecorder().audit, writersOf: () => 3 });
  const first = await setPolicy(call, 0, { pulse: { enabled: true, events: ['plan'] }, protected_paths: ['config'] }, ADMIN);
  assert.equal(first.ok, true);
  const second = await setPolicy(call, 1, { approval_ttl_ms: 3600000 }, ADMIN);
  assert.equal(second.ok, true);
  assert.deepEqual(second.settings.pulse, { enabled: true, events: ['plan'] }, 'the pulse is as it was');
  assert.deepEqual(second.settings.protected_paths, ['config']);
  assert.equal(second.settings.approval_ttl_ms, 3600000);
  assert.equal(second.settings.review_mode, 'any_writer');
  assert.equal(second.settings.default_model, null);
  assert.deepEqual(store.read(P).settings, { ...second.settings, schema_version: 2 });
  const third = await setPolicy(call, 2, { default_model: '  qwen-32b  ' }, ADMIN);
  assert.equal(third.settings.default_model, 'qwen-32b', 'trimmed');
  assert.equal((await setPolicy(call, 3, { default_model: null }, ADMIN)).settings.default_model, null);
});

test('settings: a default model must be null or 1 to 200 code points with no control character', async (t) => {
  const { call } = operations(t, { audit: auditRecorder().audit, writersOf: () => 3 });
  let rev = 0;
  for (const bad of ['   ', 'a\nb', 'a\u0000b', 'x'.repeat(201), '\u007f']) {
    const answer = await setPolicy(call, rev, { default_model: bad });
    assert.equal(answer.ok, false, JSON.stringify(bad));
    assert.equal(answer.error.reason, 'invalid_command_parameters');
  }
  assert.equal((await setPolicy(call, rev, { default_model: '\u{1F600}'.repeat(200) })).ok, true, '200 code points');
  rev += 1;
  assert.equal((await setPolicy(call, rev, { default_model: '\u{1F600}'.repeat(201) })).error.reason, 'invalid_command_parameters');
});

test('settings: a protected path list with a hidden segment, a tilde or a case-insensitive repeat is refused', async (t) => {
  const { call, store } = operations(t, { audit: auditRecorder().audit, writersOf: () => 3 });
  for (const list of [['.git'], ['src/.env'], ['CONFI~1'], ['config', 'CONFIG'], ['Config/Prod', 'config/prod'], ['a/../b'], ['/abs']]) {
    const answer = await setPolicy(call, 0, { protected_paths: list });
    assert.equal(answer.ok, false, JSON.stringify(list));
    assert.equal(answer.error.reason, 'team_protected_path_invalid', JSON.stringify(list));
  }
  assert.equal(store.read(P).settings.rev, 0, 'nothing was written');
  const kept = await setPolicy(call, 0, { protected_paths: ['config', 'src/secrets'] });
  assert.deepEqual(kept.settings.protected_paths, ['config', 'src/secrets'], 'stored exactly as given, in order');
});

test('settings: Second Eyes needs two writers to be switched on, and switching back is always allowed', async (t) => {
  const log = auditRecorder();
  let writers = 1;
  const { call, store } = operations(t, { audit: log.audit, writersOf: () => writers });
  const refused = await setPolicy(call, 0, { review_mode: 'second_eyes' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.reason, 'team_policy_needs_two_writers');
  assert.equal(refused.error.code, hostFailure('conflict', 'x').error.code);
  assert.equal(store.read(P).settings.rev, 0);
  assert.equal(log.entries.length, 0, 'a refused change is not audited');
  // A change that does not touch the mode is allowed at one writer; so is a re-send of the current mode.
  assert.equal((await setPolicy(call, 0, { review_mode: 'any_writer' })).settings.rev, 1);
  writers = 2;
  const on = await setPolicy(call, 1, { review_mode: 'second_eyes' });
  assert.equal(on.ok, true);
  assert.equal(on.settings.review_mode, 'second_eyes');
  writers = 1;
  assert.equal((await setPolicy(call, 2, { review_mode: 'second_eyes', approval_ttl_ms: 3600000 })).ok, true,
    'keeping second_eyes while writers dropped to one is allowed');
  const back = await setPolicy(call, 3, { review_mode: 'any_writer' });
  assert.equal(back.ok, true);
  assert.equal(back.settings.review_mode, 'any_writer');
  assert.equal(store.read(P).settings.rev, 4);
});

test('settings: a policy change is audited before the write, with counts and no text', async (t) => {
  const seenRev = [];
  let probe = () => null;
  const entries = [];
  const audit = (entry) => { seenRev.push(probe()); entries.push(entry); return { ok: true }; };
  const { call, store } = operations(t, { audit, writersOf: () => 2 });
  probe = () => store.read(P).settings.rev;
  const answer = await setPolicy(call, 0, { review_mode: 'second_eyes', protected_paths: ['config', 'src/secrets'],
    approval_ttl_ms: 5400000, default_model: 'qwen-32b' }, ADMIN);
  assert.equal(answer.ok, true);
  assert.deepEqual(seenRev, [0], 'the audit ran while the document was still at its old revision');
  assert.deepEqual(entries, [{ kind: 'review_policy_changed', project_id: P, actor_member_id: ADMIN,
    detail: { rev: 1, second_eyes: 1, protected_paths: 2, approval_ttl_minutes: 90, default_model: 1, carried: 0 } }]);
  assert.equal(JSON.stringify(entries).includes('config'), false);
  assert.equal(JSON.stringify(entries).includes('qwen'), false);
  // Switching back: second_eyes 0, a cleared list and no model; the wait is as it was.
  const off = await setPolicy(call, 1, { review_mode: 'any_writer', protected_paths: [], default_model: null }, ADMIN);
  assert.equal(off.ok, true);
  assert.deepEqual(entries[1].detail, { rev: 2, second_eyes: 0, protected_paths: 0, approval_ttl_minutes: 90, default_model: 0, carried: 0 });
  // Row 225 wave 4: the carried names are audited like the policy (a count), kept in the list's own order, and only
  // the two carriable names are taken.
  const carried = await call('team.project.settings.set', { project_id: P, expected_rev: 2, carried_names: ['.vscode', '.github'] }, ADMIN);
  assert.deepEqual(carried.settings.carried_names, ['.github', '.vscode']);
  assert.equal(entries[2].detail.carried, 2);
  for (const bad of [['.git'], ['.env'], ['.GitHub'], ['.github', '.github'], '.github']) {
    const refused = await call('team.project.settings.set', { project_id: P, expected_rev: 3, carried_names: bad }, ADMIN);
    assert.equal(refused.ok, false, JSON.stringify(bad));
  }
  assert.equal(entries.length, 3, 'a refused change is not audited');
  assert.equal(store.read(P).settings.rev, 3);
});

test('row 225: a schema 1 settings file (no carried_names) still reads, carrying nothing, and is written as schema 2 at its next change', async (t) => {
  const { call, store, profile } = operations(t, { audit: () => ({ ok: true }), writersOf: () => 2 });
  const { carried_names: _none, ...old } = stored(P, { protected_paths: ['config'] });
  seed(profile, JSON.stringify({ ...old, schema_version: 1 }));
  const read = store.read(P);
  assert.equal(read.ok, true);
  assert.deepEqual([read.settings.schema_version, read.settings.carried_names, read.settings.protected_paths], [2, [], ['config']]);
  assert.equal(JSON.parse(fs.readFileSync(fileOf(profile), 'utf8')).schema_version, 1, 'a read rewrites nothing');
  const set = await call('team.project.settings.set', { project_id: P, expected_rev: read.settings.rev, carried_names: ['.github'] }, ADMIN);
  assert.equal(set.ok, true);
  const onDisk = JSON.parse(fs.readFileSync(fileOf(profile), 'utf8'));
  assert.deepEqual([onDisk.schema_version, onDisk.carried_names, onDisk.protected_paths], [2, ['.github'], ['config']]);
  // A schema 1 file that does carry the key is not a schema 1 file.
  assert.equal(validateSettingsDoc({ ...stored(P), schema_version: 1 }, P).ok, false);
  assert.equal(validateSettingsDoc({ ...stored(P), carried_names: ['.git'] }, P).ok, false);
});

test('settings: a pulse-only change, or a policy set to its current value, writes no audit entry', async (t) => {
  const log = auditRecorder();
  const { call } = operations(t, { audit: log.audit, writersOf: () => 2 });
  assert.equal((await setPolicy(call, 0, { pulse: { enabled: true, events: ['plan'] } })).ok, true);
  assert.equal((await setPolicy(call, 1, { review_mode: 'any_writer', protected_paths: [], default_model: null,
    approval_ttl_ms: LIMITS.APPROVAL_TTL_DEFAULT_MS })).ok, true);
  assert.equal(log.entries.length, 0);
  assert.equal((await setPolicy(call, 2, { protected_paths: ['a', 'b'] })).ok, true);
  assert.equal((await setPolicy(call, 3, { protected_paths: ['b', 'a'] })).ok, true, 'a reorder is a change');
  assert.equal(log.entries.length, 2);
});

test('settings: an audit that answers { ok: true, seq } (what the project audit gives) is accepted', async (t) => {
  const { call } = operations(t, { audit: () => ({ ok: true, seq: 9 }), writersOf: () => 2 });
  assert.equal((await setPolicy(call, 0, { review_mode: 'second_eyes' })).ok, true);
});

test('settings: an audit that is missing, throws or does not answer ok leaves nothing written and the rev unchanged', async (t) => {
  const answers = [undefined, () => { throw new Error('disk'); }, () => ({ ok: false }), () => null, () => ({ ok: 'yes' })];
  for (const [index, answer] of answers.entries()) {
    const withAudit = index === 0 ? {} : { audit: auditRecorder(answer).audit };
    const { call, store, published } = operations(t, { ...withAudit, writersOf: () => 2 });
    const refused = await setPolicy(call, 0, { review_mode: 'second_eyes' });
    assert.equal(refused.ok, false, String(index));
    assert.equal(refused.error.reason, 'team_audit_unavailable', String(index));
    assert.equal(store.read(P).settings.rev, 0);
    assert.equal(store.read(P).settings.review_mode, 'any_writer');
    assert.equal(published.length, 0);
    // The pulse needs no audit.
    assert.equal((await setPolicy(call, 0, { pulse: { enabled: true, events: [] } })).ok, true, String(index));
  }
});

test('settings: a stale rev is refused before the guard or the audit runs', async (t) => {
  const log = auditRecorder();
  const { call } = operations(t, { audit: log.audit, writersOf: () => 1 });
  const stale = await setPolicy(call, 5, { review_mode: 'second_eyes' });
  assert.equal(stale.error.reason, 'team_settings_conflict');
  assert.equal(log.entries.length, 0);
});

test('settings: policyOf answers the stored policy as a copy, the defaults on a missing file, and ok false on a broken store', async (t) => {
  const { call, profile, settings } = operations(t, { audit: auditRecorder().audit, writersOf: () => 2 });
  const defaults = { review_mode: 'any_writer', protected_paths: [], approval_ttl_ms: LIMITS.APPROVAL_TTL_DEFAULT_MS, default_model: null };
  assert.deepEqual(settings.policyOf(P), { ok: true, ...defaults }, 'a missing file reads as the default document');
  await setPolicy(call, 0, { review_mode: 'second_eyes', protected_paths: ['config'], approval_ttl_ms: 3600000, default_model: 'm1' });
  const policy = settings.policyOf(P);
  assert.deepEqual(policy, { ok: true, review_mode: 'second_eyes', protected_paths: ['config'], approval_ttl_ms: 3600000, default_model: 'm1' });
  policy.protected_paths.push('x');
  assert.deepEqual(settings.policyOf(P).protected_paths, ['config'], 'a copy');
  assert.deepEqual(settings.policyOf('not a project'), { ok: false, ...defaults });
  seed(profile, JSON.stringify({ ...stored('project_beta'), schema_version: 3 }), 'project_beta');
  assert.deepEqual(settings.policyOf('project_beta'), { ok: false, ...defaults });
  const broken = createProjectSettings({ store: { read: () => { throw new Error('boom'); }, write: () => ({ ok: true }) },
    directory: {} });
  assert.deepEqual(broken.policyOf(P), { ok: false, ...defaults });
});

test('settings: the registry rows pass the right personas on project_alpha', (t) => {
  const cast = createCollabCast();
  const alpha = cast.resources.project(P);
  const verdicts = (action, resource) => cast.PERSONAS.map((persona) => cast.verdict(persona, action, resource));
  assert.deepEqual(verdicts('project.settings.read', alpha),
    ['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'member_pending', 'member_revoked', 'role_forbidden', 'team_not_found']);
  assert.deepEqual(verdicts('project.settings', alpha),
    ['ok', 'ok', 'role_forbidden', 'role_forbidden', 'role_forbidden', 'role_forbidden', 'member_pending',
      'member_revoked', 'role_forbidden', 'team_not_found']);
  // A reader row is not enough to set: the project role refuses it before the write.
  assert.equal(cast.verdict('read_only', 'project.settings', alpha), 'role_forbidden');
  // A project being deleted refuses both rows to everyone who holds a row in it.
  const gone = cast.resources.project('project_gone');
  for (const action of ['project.settings.read', 'project.settings']) {
    assert.notEqual(cast.verdict('admin', action, gone), 'ok', action);
    assert.notEqual(cast.verdict('writer', action, gone), 'ok', action);
  }
  assert.ok(t);
});

test('settings: a single-owner host refuses both rows', (t) => {
  const cast = createCollabCast();
  const { authorize, actor } = cast.singleOwner();
  for (const action of ['project.settings.read', 'project.settings']) {
    const answer = authorize(actor, action, { kind: 'project', id: P });
    assert.equal(answer.ok, false, action);
    assert.equal(answer.error.reason, 'team_not_found', action);
  }
  assert.ok(t);
});
