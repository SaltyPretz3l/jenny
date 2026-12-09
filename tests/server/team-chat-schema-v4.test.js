'use strict';

// new-test-file: the channel record's schema 4 is a new surface (row 223 Phase 0, the `project_sub` kind and the
// channel's `project_id`); team-chat-store.test.js sits at the line cap and no test file covers the pure schema.
//
// Schema 4 is read-compatible with versions 1 to 3 and fail-closed everywhere until Phase 3 wires the sub-channel
// (its audience rule is checked in team-project-visibility.test.js). Row 226 C1: schema 5 adds the channel's Jenny
// settings and their log (team-chat-jenny-prefs.js); versions 1 to 4 read as the defaults.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const schema = require('../../services/host/team-chat-schema');
const { ALICE, BOB, assertFailure, createChatFixture } = require('./helpers/team-chat-fixture');

const PROJECT = `project_${'0123456789abcdef'.repeat(2)}`;
const SUFFIX = 'abcdefghijklmnop';
const SUB_ID = `chan_psub_${PROJECT}_${SUFFIX}`;
const AT = '2026-12-07T10:00:00.000Z';

function subDoc(overrides = {}) {
  return { ...schema.emptyChannelDoc(SUB_ID, 'project_sub', AT), name: 'plans', created_by: ALICE, ...overrides };
}

const DEFAULTS = Object.freeze({ model: null, reasoning_effort: null, read_files: true });
// A current document as an older version wrote it: without the keys that version had not added yet.
function asVersion(doc, version) {
  const { jenny: _jenny, jenny_log: _log, ...v4 } = doc;
  if (version === 4) return { ...v4, schema_version: 4 };
  const { project_id: _project, ...v3 } = v4;
  return { ...v3, schema_version: version };
}

test('channelKind answers project_sub for a sub-channel id and for no look-alike', () => {
  assert.equal(SUB_ID.length, 67);
  assert.equal(schema.channelKind(SUB_ID), 'project_sub');
  for (const bad of [`chan_psub_${PROJECT}_abcdefghijklmno`, `chan_psub_${PROJECT}_abcdefghijklmnopq`,
    `chan_psub_${PROJECT}_ABCDEFGHIJKLMNOP`, `chan_psub_${PROJECT}_abcdefghijklmn18`, `chan_psub_project__${SUFFIX}`,
    `chan_psub_general_${SUFFIX}`, `chan_psub_${PROJECT}`, 'chan_psub_']) {
    assert.equal(schema.channelKind(bad), null, bad);
  }
  assert.equal(schema.channelKind(`chan_${PROJECT}`), 'project');
});

test('subChannelProject and subChannelId round trip and refuse bad input', () => {
  assert.equal(schema.subChannelProject(SUB_ID), PROJECT);
  assert.equal(schema.subChannelId(PROJECT, SUFFIX), SUB_ID);
  assert.equal(schema.subChannelProject(schema.subChannelId('project_a_b-c', SUFFIX)), 'project_a_b-c');
  for (const bad of [null, undefined, 7, '', 'chan_team', `chan_${PROJECT}`, `chan_psub_${PROJECT}_short`]) {
    assert.equal(schema.subChannelProject(bad), null, String(bad));
  }
  for (const [project, suffix] of [['general', SUFFIX], ['project_', SUFFIX], [`${PROJECT}!`, SUFFIX], [PROJECT, 'short'],
    [PROJECT, SUFFIX.toUpperCase()], [PROJECT, `${SUFFIX}a`], [PROJECT, 'abcdefghijklmn01'], [null, SUFFIX], [PROJECT, null]]) {
    assert.throws(() => schema.subChannelId(project, suffix), TypeError, `${project} ${suffix}`);
  }
});

test('channelProject: a project channel and a sub-channel name their project, every other id none', () => {
  assert.equal(schema.channelProject(`chan_${PROJECT}`), PROJECT);
  assert.equal(schema.channelProject(SUB_ID), PROJECT);
  assert.equal(schema.channelProject(schema.subChannelId('project_a_b-c', SUFFIX)), 'project_a_b-c');
  const dm = `chan_dm_${'a'.repeat(64)}`;
  for (const other of ['chan_team', 'chan_c_aaaaaaaaaaaaaaaa', dm, null, undefined, 7, '', 'chan_', 'chan_project_', `chan_psub_${PROJECT}_short`]) {
    assert.equal(schema.channelProject(other), null, String(other));
  }
});

test('version 4: a well-formed project_sub document is accepted', () => {
  const doc = subDoc();
  assert.equal(doc.project_id, PROJECT);
  assert.deepEqual(schema.validateChannelDoc(doc, SUB_ID), { ok: true });
  assert.deepEqual(schema.validateChannelDoc(schema.currentChannelDoc(doc), SUB_ID), { ok: true });
});

test('version 4: a project_sub needs its own project id, a name and a creator', () => {
  for (const overrides of [{ project_id: null }, { project_id: 'project_other' }, { project_id: `${PROJECT}x` },
    { project_id: undefined }, { name: null }, { name: '' }, { name: '#plans' }, { created_by: null },
    { created_by: 'not_a_member' }]) {
    const doc = subDoc(overrides);
    if (overrides.project_id === undefined && 'project_id' in overrides) delete doc.project_id;
    assert.equal(schema.validateChannelDoc(doc, SUB_ID).ok, false, JSON.stringify(overrides));
  }
  assert.equal(schema.validateChannelDoc({ ...subDoc(), extra: 1 }, SUB_ID).ok, false, 'unknown keys are refused');
});

test('version 4: every other kind carries project_id null and nothing else', () => {
  for (const [id, kind] of [['chan_team', 'team'], [`chan_${PROJECT}`, 'project'], ['chan_c_abcdefghijklmnop', 'channel']]) {
    const doc = schema.emptyChannelDoc(id, kind, AT);
    assert.equal(doc.project_id, null);
    if (kind === 'channel') Object.assign(doc, { name: 'plans', created_by: ALICE });
    assert.deepEqual(schema.validateChannelDoc(doc, id), { ok: true }, kind);
    assert.equal(schema.validateChannelDoc({ ...doc, project_id: PROJECT }, id).ok, false, `${kind} with a project id`);
  }
});

test('versions 1 to 3 are read and carried forward with project_id null and nothing else changed', () => {
  const current = schema.emptyChannelDoc('chan_team', 'team', AT);
  const v3 = asVersion(current, 3);
  assert.deepEqual(schema.validateChannelDoc(v3, 'chan_team'), { ok: true });
  assert.deepEqual(schema.currentChannelDoc(v3), current);
  const custom = { ...v3, channel_id: 'chan_c_abcdefghijklmnop', kind: 'channel', name: 'plans', created_by: ALICE };
  assert.deepEqual(schema.validateChannelDoc(custom, 'chan_c_abcdefghijklmnop'), { ok: true });
  assert.deepEqual(schema.currentChannelDoc(custom), { ...custom, schema_version: 5, project_id: null, jenny: DEFAULTS,
    jenny_log: [] });
  // A version 2 record (no profile) still goes through the version 3 carry, then gains project_id.
  const v2 = { ...v3, schema_version: 2 };
  for (const key of ['name', 'topic', 'created_by', 'changes', 'profile_rev']) delete v2[key];
  assert.deepEqual(schema.validateChannelDoc(v2, 'chan_team'), { ok: true });
  assert.deepEqual(schema.currentChannelDoc(v2), current);
});

test('a version 3 document cannot be a project_sub, and a newer version is a schema refusal', () => {
  assert.equal(schema.validateChannelDoc(asVersion(subDoc(), 3), SUB_ID).ok, false);
  assert.equal(schema.validateChannelDoc({ ...subDoc(), schema_version: 6 }, SUB_ID).schema, true);
});

test('the index accepts a project_sub entry for a matching id only', () => {
  const entry = { channel_id: SUB_ID, kind: 'project_sub', created_at: AT };
  assert.deepEqual(schema.validateIndexDoc({ schema_version: 1, channels: [entry] }), { ok: true });
  assert.equal(schema.validateIndexDoc({ schema_version: 1, channels: [{ ...entry, kind: 'channel' }] }).ok, false);
});

test('the store refuses to create a project_sub for now and writes nothing', async (t) => {
  const fx = createChatFixture(t);
  const store = fx.openStore();
  const before = fx.snapshotTree();
  assertFailure(await store.createChannel({ channelId: SUB_ID }), 'CMP-HOST-0003', 'team_chat_not_found');
  assert.deepEqual(fx.snapshotTree(), before);
});

test('the store loads a version 3 record and writes the current version with project_id null on the next write', async (t) => {
  const fx = createChatFixture(t);
  const first = fx.openStore();
  await fx.createChannel(first);
  await fx.postOk(first);
  const doc = fx.readDoc('chan_team/channel.json');
  assert.equal(doc.schema_version, 5);
  fx.writeDoc('chan_team/channel.json', asVersion(doc, 3));
  const store = fx.openStore();
  assert.equal(fx.readDoc('chan_team/channel.json').schema_version, 3, 'reading writes nothing');
  await fx.postOk(store);
  const written = fx.readDoc('chan_team/channel.json');
  assert.deepEqual([written.schema_version, written.project_id, written.jenny], [5, null, DEFAULTS]);
});

// ------------------------------------------------------------ row 226 C1: the channel's Jenny settings (schema 5)

const DM_ID = schema.dmChannelId([ALICE, BOB]);

test('version 5: every channel is made with the Jenny defaults and an empty log', () => {
  assert.equal(schema.CHANNEL_SCHEMA_VERSION, 5);
  for (const [id, kind] of [['chan_team', 'team'], [`chan_${PROJECT}`, 'project'], [SUB_ID, 'project_sub'], [DM_ID, 'dm']]) {
    const doc = kind === 'project_sub' ? subDoc() : schema.emptyChannelDoc(id, kind, AT, kind === 'dm' ? [ALICE, BOB] : null);
    assert.equal(doc.schema_version, 5);
    assert.deepEqual([doc.jenny, doc.jenny_log], [DEFAULTS, []], kind);
    assert.deepEqual(schema.validateChannelDoc(doc, id), { ok: true }, kind);
  }
});

test('version 5: a malformed setting, log entry or oversized log is refused; a direct conversation keeps the defaults', () => {
  const entry = { by: ALICE, at: AT, model: 'qwen4:35b' };
  const good = { ...schema.emptyChannelDoc('chan_team', 'team', AT), jenny: { model: 'qwen4:35b', reasoning_effort: 'high',
    read_files: false }, jenny_log: [entry, { by: BOB, at: AT, effort: null, read_files: true }] };
  assert.deepEqual(schema.validateChannelDoc(good, 'chan_team'), { ok: true });
  for (const jenny of [null, {}, { ...DEFAULTS, extra: 1 }, { ...DEFAULTS, model: '' }, { ...DEFAULTS, model: 'team-pool' },
    { ...DEFAULTS, model: ' padded' }, { ...DEFAULTS, reasoning_effort: 'default' }, { ...DEFAULTS, reasoning_effort: 'xhigh' },
    { ...DEFAULTS, read_files: 'yes' }, { model: null, read_files: true }]) {
    assert.equal(schema.validateChannelDoc({ ...good, jenny }, 'chan_team').ok, false, JSON.stringify(jenny));
  }
  for (const bad of [{ by: ALICE, at: AT }, { ...entry, by: 'nobody' }, { ...entry, at: '2026-12-07' }, { ...entry, extra: 1 },
    { ...entry, model: 7 }, { by: ALICE, at: AT, effort: 'max' }, { by: ALICE, at: AT, read_files: null }]) {
    assert.equal(schema.validateChannelDoc({ ...good, jenny_log: [bad] }, 'chan_team').ok, false, JSON.stringify(bad));
  }
  assert.equal(schema.validateChannelDoc({ ...good, jenny_log: Array.from({ length: 51 }, () => entry) }, 'chan_team').ok, false);
  const { jenny_log: _log, ...missing } = good;
  assert.equal(schema.validateChannelDoc(missing, 'chan_team').ok, false, 'a version 5 record holds both keys');
  const dm = schema.emptyChannelDoc(DM_ID, 'dm', AT, [ALICE, BOB]);
  assert.equal(schema.validateChannelDoc({ ...dm, jenny: { ...DEFAULTS, read_files: false } }, DM_ID).ok, false);
  assert.equal(schema.validateChannelDoc({ ...dm, jenny_log: [entry] }, DM_ID).ok, false);
});

test('a version 4 record reads as the defaults, and is written as version 5 only by its next write', async (t) => {
  const fx = createChatFixture(t);
  const first = fx.openStore();
  await fx.createChannel(first);
  const v4 = asVersion(fx.readDoc('chan_team/channel.json'), 4);
  assert.deepEqual(schema.validateChannelDoc(v4, 'chan_team'), { ok: true });
  assert.deepEqual(schema.currentChannelDoc(v4), { ...v4, schema_version: 5, jenny: DEFAULTS, jenny_log: [] });
  fx.writeDoc('chan_team/channel.json', v4);
  const store = fx.openStore();
  const header = store.channelHeader('chan_team');
  assert.deepEqual([header.jenny, header.jenny_log], [DEFAULTS, []]);
  assert.equal(fx.readDoc('chan_team/channel.json').schema_version, 4, 'reading writes nothing');
  await fx.postOk(store);
  const written = fx.readDoc('chan_team/channel.json');
  assert.deepEqual([written.schema_version, written.jenny, written.jenny_log], [5, DEFAULTS, []]);
});

test('setJenny changes the settings, logs only the changed keys and bumps the revision; the same values change nothing', async (t) => {
  const fx = createChatFixture(t);
  const store = fx.openStore();
  await fx.createChannel(store);
  const before = store.channelHeader('chan_team').rev;
  const set = await store.setJenny({ channelId: 'chan_team', actorId: ALICE, model: 'qwen4:35b', effort: 'high' });
  assert.equal(set.ok, true);
  assert.equal(set.changed, true);
  assert.equal(set.rev, before + 1);
  assert.deepEqual(set.jenny, { model: 'qwen4:35b', reasoning_effort: 'high', read_files: true });
  assert.deepEqual(set.entry, { by: ALICE, at: new Date(fx.now()).toISOString(), model: 'qwen4:35b', effort: 'high' });
  assert.deepEqual(store.channelHeader('chan_team').jenny, set.jenny);
  fx.takeWrites();
  const same = await store.setJenny({ channelId: 'chan_team', actorId: BOB, model: 'qwen4:35b', effort: 'high', readFiles: true });
  assert.deepEqual(same, { ok: true, rev: set.rev, jenny: set.jenny, changed: false, entry: null });
  assert.deepEqual(fx.takeWrites(), [], 'no change writes nothing');
  const back = await store.setJenny({ channelId: 'chan_team', actorId: BOB, model: null, effort: 'default', readFiles: false });
  assert.deepEqual(back.jenny, { model: null, reasoning_effort: null, read_files: false });
  assert.deepEqual(back.entry, { by: BOB, at: back.entry.at, model: null, effort: null, read_files: false });
  const stored = fx.readDoc('chan_team/channel.json');
  assert.deepEqual([stored.jenny, stored.jenny_log.length, stored.rev], [back.jenny, 2, back.rev]);
});

test('setJenny refuses bad input, a direct conversation and an archived channel, writing nothing', async (t) => {
  const fx = createChatFixture(t);
  const store = fx.openStore();
  await fx.createChannel(store);
  await store.openDirect({ memberIds: [ALICE, BOB] });
  const made = await store.createCustomChannel({ actorId: ALICE, deviceId: 'device_alice1', requestId: 'req_c1', name: 'plans' });
  await store.archiveChannel({ channelId: made.channel_id });
  fx.takeWrites();
  for (const input of [{}, { model: '' }, { model: 'team-pool' }, { model: 7 }, { effort: 'max' }, { readFiles: 'no' }]) {
    assertFailure(await store.setJenny({ channelId: 'chan_team', actorId: ALICE, ...input }), 'CMP-HOST-0001', 'team_chat_request_invalid');
  }
  assertFailure(await store.setJenny({ channelId: 'chan_team', actorId: 'nobody', readFiles: false }), 'CMP-HOST-0001', 'team_chat_request_invalid');
  assertFailure(await store.setJenny({ channelId: DM_ID, actorId: ALICE, readFiles: false }), 'CMP-HOST-0003', 'team_jenny_not_in_dm');
  assertFailure(await store.setJenny({ channelId: made.channel_id, actorId: ALICE, readFiles: false }), 'CMP-HOST-0003', 'team_chat_archived');
  assertFailure(await store.setJenny({ channelId: 'chan_c_zzzzzzzzzzzzzzzz', actorId: ALICE, readFiles: false }), 'CMP-HOST-0003', 'team_chat_not_found');
  assert.deepEqual(fx.takeWrites(), []);
  // A project's own channel has no profile, and still holds its settings.
  await fx.createChannel(store, `chan_${PROJECT}`);
  const project = await store.setJenny({ channelId: `chan_${PROJECT}`, actorId: ALICE, readFiles: false });
  assert.deepEqual([project.changed, project.jenny.read_files], [true, false]);
  assert.equal(fx.readDoc(`chan_${PROJECT}/channel.json`).jenny.read_files, false);
});

test('the log keeps the newest 50 changes, and deleting a channel takes its settings with it', async (t) => {
  const fx = createChatFixture(t);
  const store = fx.openStore();
  const made = await store.createCustomChannel({ actorId: ALICE, deviceId: 'device_alice1', requestId: 'req_c1', name: 'plans' });
  const channelId = made.channel_id;
  for (let at = 0; at < 51; at += 1) {
    fx.advance(1000);
    assert.equal((await store.setJenny({ channelId, actorId: ALICE, readFiles: at % 2 === 1 })).changed, true);
  }
  const log = store.channelHeader(channelId).jenny_log;
  assert.equal(log.length, 50);
  assert.equal(log[0].read_files, true, 'the first entry (read_files false) was dropped');
  assert.equal(log[49].at, new Date(fx.now()).toISOString());
  await store.archiveChannel({ channelId });
  assert.equal((await store.removeChannel({ channelId })).removed, true);
  assert.equal(fs.existsSync(path.join(fx.chatDir, channelId, 'channel.json')), false);
  assertFailure(store.channelHeader(channelId), 'CMP-HOST-0003', 'team_chat_not_found');
  const again = await store.createCustomChannel({ actorId: ALICE, deviceId: 'device_alice1', requestId: 'req_c2', name: 'plans2' });
  assert.deepEqual(store.channelHeader(again.channel_id).jenny, DEFAULTS, 'a new channel starts from the defaults');
});
