'use strict';

// new-test-file: row 223 Phase 4 project brain store, operations and block
//
// The project brain of a team host: the store (project-brain-store.js over project-doc-store.js), the eight operations
// and the kill switch (project-brain.js). The block Jenny reads (project-brain-block.js, `blockFor`) and the confined
// JENNY.md read have their own file, team-project-brain-block.test.js. Everything runs in a fresh temp profile with the
// shared cast (helpers/team-collab-cast.js) as the one authorization function.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { LIMITS, STORE_DIRS } = require('../../server/team/collab-contract');
const { emptyBrainDoc, validateBrainDoc } = require('../../server/team/collab-schemas');
const { createProjectBrain, projectBrainEnabled } = require('../../server/team/project-brain');
const { createProjectBrainStore } = require('../../server/team/project-brain-store');
const { createChatFixture } = require('./helpers/team-chat-fixture');
const { createCollabCast } = require('./helpers/team-collab-cast');
const { linkDirectory } = require('../helpers/platform-skips');

const P = 'project_alpha';
const NOW = Date.parse('2026-12-07T12:00:00.000Z');
const ALL_OPERATIONS = ['team.project.brief.get', 'team.project.decisions.list', 'team.project.brief.set', 'team.project.decisions.add',
  'team.project.decisions.update', 'team.project.decisions.archive', 'team.project.decisions.delete', 'team.project.decisions.restore'];

function tempDir(t, prefix = 'jenny-brain-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const folderOf = (profile) => path.join(profile, STORE_DIRS.project_brain);
const fileOf = (profile, projectId = P) => path.join(folderOf(profile), `${projectId}.json`);
const entriesOf = (profile) => (fs.existsSync(folderOf(profile)) ? fs.readdirSync(folderOf(profile)).sort() : []);
const recorder = () => { const lines = []; return { lines, log: (level, event, fields) => lines.push([level, event, fields]) }; };
const reasonOf = (answer) => (answer.ok === true ? 'ok' : answer.error.reason);

function stored(patch = {}, projectId = P) {
  return { ...emptyBrainDoc(projectId), ...patch };
}
function seed(profile, doc, projectId = P) {
  fs.mkdirSync(folderOf(profile), { recursive: true });
  fs.writeFileSync(fileOf(profile, projectId), typeof doc === 'string' ? doc : JSON.stringify(doc));
}

// ---- the store ----------------------------------------------------------------------------------------------

test('store: a missing file reads as the empty brain, rev 0, and a read creates no file or folder', (t) => {
  const profile = tempDir(t);
  const store = createProjectBrainStore({ userDataPath: profile });
  const answer = store.read(P);
  assert.deepEqual(answer, { ok: true, brain: emptyBrainDoc(P) });
  assert.equal(answer.brain.rev, 0);
  assert.deepEqual(answer.brain.brief, { text: '', updated_by: null, updated_at: null, rev: 0, include_jenny_md: false });
  assert.deepEqual(answer.brain.decisions, []);
  assert.equal(fs.existsSync(folderOf(profile)), false, 'not even the folder is made by a read');
  assert.equal(validateBrainDoc(answer.brain, P).ok, true);
});

test('store: a valid write round-trips as JSON under team-project-brain, atomically, and a bad document writes nothing', (t) => {
  const profile = tempDir(t);
  const doc = stored({ rev: 3, brief: { text: 'We ship on Fridays', updated_by: 'member_a', updated_at: '2026-12-07T10:00:00.000Z', rev: 2,
    include_jenny_md: true } });
  assert.deepEqual(createProjectBrainStore({ userDataPath: profile }).write(P, doc), { ok: true });
  assert.deepEqual(entriesOf(profile), [`${P}.json`], 'no temp file is left');
  assert.equal(STORE_DIRS.project_brain, 'team-project-brain');
  assert.deepEqual(JSON.parse(fs.readFileSync(fileOf(profile), 'utf8')), doc);
  assert.deepEqual(createProjectBrainStore({ userDataPath: profile }).read(P), { ok: true, brain: doc });
  const store = createProjectBrainStore({ userDataPath: profile });
  for (const bad of [stored({}, 'project_other'), { ...doc, extra: 1 }, null]) {
    assert.equal(store.write(P, bad).error.reason, 'team_brain_write_failed');
  }
  assert.equal(store.write('../escape', doc).error.reason, 'team_brain_write_failed');
  assert.deepEqual(entriesOf(profile), [`${P}.json`]);
});

test('store: broken JSON, a failing document and an oversized file are each set aside once, and the project reads empty', (t) => {
  const cases = [
    ['broken JSON', '{ not json'],
    ['a document that fails validateBrainDoc', JSON.stringify({ ...stored(), extra: 1 })],
    ["another project's document", JSON.stringify(stored({ rev: 4 }, 'project_beta'))],
    ['a file over 256 KiB', `{"pad":"${'x'.repeat(LIMITS.BRAIN_FILE_MAX_BYTES)}"}`],
  ];
  for (const [name, content] of cases) {
    const profile = tempDir(t);
    const log = recorder();
    const store = createProjectBrainStore({ userDataPath: profile, logger: log.log, now: () => 1234 });
    seed(profile, content);
    assert.deepEqual(store.read(P), { ok: true, brain: emptyBrainDoc(P) }, name);
    assert.deepEqual(entriesOf(profile), [`${P}.refused-1234.json`], name);
    assert.deepEqual(store.read(P), { ok: true, brain: emptyBrainDoc(P) }, `${name}: read again`);
    assert.deepEqual(entriesOf(profile), [`${P}.refused-1234.json`], `${name}: nothing more is set aside`);
    assert.equal(log.lines.filter(([, event]) => event === 'team_project_brain.set_aside').length, 1, name);
    // The set-aside file is not the project's document: a write now makes a fresh one.
    assert.deepEqual(store.write(P, stored({ rev: 1 })), { ok: true }, name);
    assert.deepEqual(entriesOf(profile), [`${P}.json`, `${P}.refused-1234.json`], name);
  }
});

test('store: a symbolic link in place of the file is set aside and never followed', (t) => {
  const profile = tempDir(t);
  const outside = path.join(profile, 'elsewhere.json');
  fs.writeFileSync(outside, JSON.stringify(stored({ rev: 5 })));
  fs.mkdirSync(folderOf(profile), { recursive: true });
  try { fs.symlinkSync(outside, fileOf(profile), 'file'); } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') { t.skip('this OS refuses to create a file symbolic link'); return; }
    throw error;
  }
  const store = createProjectBrainStore({ userDataPath: profile, now: () => 77 });
  assert.equal(store.read(P).brain.rev, 0, 'the linked document is not read');
  assert.deepEqual(entriesOf(profile), [`${P}.refused-77.json`]);
  assert.equal(JSON.parse(fs.readFileSync(outside, 'utf8')).rev, 5, 'the link target is left alone');
});

test('store: a directory link (a junction on Windows) in place of the file is set aside and never followed', (t) => {
  const profile = tempDir(t);
  const outside = path.join(profile, 'elsewhere');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'note.txt'), 'untouched');
  fs.mkdirSync(folderOf(profile), { recursive: true });
  linkDirectory(outside, fileOf(profile));
  const store = createProjectBrainStore({ userDataPath: profile, now: () => 88 });
  assert.deepEqual(store.read(P), { ok: true, brain: emptyBrainDoc(P) });
  assert.deepEqual(entriesOf(profile), [`${P}.refused-88.json`]);
  assert.equal(fs.readFileSync(path.join(outside, 'note.txt'), 'utf8'), 'untouched', 'the link target is left alone');
});

test('store: a newer schema_version is never touched and reads as team_brain_unavailable', (t) => {
  const profile = tempDir(t);
  const log = recorder();
  const store = createProjectBrainStore({ userDataPath: profile, logger: log.log });
  const newer = JSON.stringify({ ...stored(), schema_version: 2, from_the_future: true });
  seed(profile, newer);
  const answer = store.read(P);
  assert.equal(answer.ok, false);
  assert.equal(answer.error.reason, 'team_brain_unavailable');
  assert.equal(fs.readFileSync(fileOf(profile), 'utf8'), newer, 'the file is as it was');
  assert.deepEqual(entriesOf(profile), [`${P}.json`]);
  assert.ok(log.lines.some(([, event]) => event === 'team_project_brain.schema_newer'));
  // A non-integer version is the content's fault, not a newer build's: it is set aside.
  seed(profile, JSON.stringify({ ...stored(), schema_version: 'two' }), 'project_beta');
  assert.equal(createProjectBrainStore({ userDataPath: profile, now: () => 5 }).read('project_beta').ok, true);
});

test('store: remove deletes the file and its set-aside copies; prune drops dead projects and keeps everything when the check throws', (t) => {
  const profile = tempDir(t);
  const store = createProjectBrainStore({ userDataPath: profile, now: () => 7 });
  assert.equal(store.remove(P), true, 'nothing to remove is fine');
  seed(profile, '{ broken');
  store.read(P);
  store.write(P, stored({ rev: 2 }));
  store.write('project_beta', stored({ rev: 1 }, 'project_beta'));
  assert.deepEqual(entriesOf(profile), [`${P}.json`, `${P}.refused-7.json`, 'project_beta.json']);
  assert.equal(store.remove(P), true);
  assert.deepEqual(entriesOf(profile), ['project_beta.json'], 'another project is untouched');
  assert.equal(store.read(P).brain.rev, 0, 'forgotten, not served from the cache');

  const other = tempDir(t);
  const pruning = createProjectBrainStore({ userDataPath: other, now: () => 3 });
  for (const id of ['project_live', 'project_dead', 'project_odd']) pruning.write(id, stored({}, id));
  fs.writeFileSync(path.join(folderOf(other), 'project_dead.refused-3.json'), '{}');
  assert.equal(pruning.prune((id) => id === 'project_live' || id === 'project_odd'), 2, 'the dead project and its set-aside copy');
  assert.deepEqual(entriesOf(other), ['project_live.json', 'project_odd.json']);
  assert.equal(pruning.prune(() => { throw new Error('directory busy'); }), 0, 'a check that throws keeps everything');
  assert.deepEqual(entriesOf(other), ['project_live.json', 'project_odd.json']);
  assert.equal(createProjectBrainStore({ userDataPath: tempDir(t) }).prune(() => false), 0, 'no folder: nothing');
});

// ---- the operations -----------------------------------------------------------------------------------------

// One brain over a real store and the cast. `audit` and `store.write` record their order; the audit callback also reads
// the file as it is on disk at that moment, to prove nothing is written before the audit.
function operations(t, options = {}) {
  const profile = options.profile ?? tempDir(t);
  const cast = createCollabCast();
  const log = options.log ?? recorder();
  const realStore = createProjectBrainStore({ userDataPath: profile, logger: log.log, now: () => 1234 });
  const events = [];
  const store = options.store ?? { ...realStore, write: (id, doc) => { events.push(['write', doc.rev]); return realStore.write(id, doc); } };
  const audits = [];
  const control = { audit: 'ok' };
  const diskRev = () => (fs.existsSync(fileOf(profile)) ? JSON.parse(fs.readFileSync(fileOf(profile), 'utf8')).rev : null);
  const audit = (entry) => {
    if (control.audit === 'throw') throw new Error('audit store closed');
    audits.push(entry);
    events.push(['audit', entry.detail?.rev, diskRev()]);
    return control.audit === 'ok' ? { ok: true } : { ok: false };
  };
  const published = [];
  let tick = NOW;
  const brain = createProjectBrain({ store, directory: cast.fixture.directory, audit, authorize: cast.authorize,
    nameOf: (id) => `Name of ${id}`, logger: log.log, clock: () => { tick += 1000; return tick; }, ...(options.brain ?? {}) });
  const actorOf = (persona) => ({ member_id: cast.actors[persona].member_id, device_id: cast.actors[persona].device_id });
  const publish = (type, payload, opts) => published.push({ type, payload, options: opts });
  const call = (operation, params = {}, persona = 'writer') => brain.dispatch({ operation },
    { params: { project_id: P, ...params }, actor: actorOf(persona), publish });
  // A write at the document's current rev, unless the params name another.
  const write = (operation, params = {}, persona = 'writer') => call(operation, { expected_rev: realStore.read(P).brain.rev, ...params }, persona);
  const doc = () => realStore.read(P).brain;
  const add = async (title, body = 'because', params = {}) => (await write('team.project.decisions.add', { title, body, ...params }));
  return { audits, brain, call, cast, control, doc, events, log, profile, published, store: realStore, write, add };
}

test('brief.get answers the rev, the brief and whether JENNY.md is available (file tools on and a confined read offered)', async (t) => {
  const readListed = async () => ({ ok: false });
  const cases = [
    [{ fileTools: () => true, folders: { readListed } }, true],
    [{ fileTools: () => false, folders: { readListed } }, false],
    [{ fileTools: () => true, folders: {} }, false],
    [{ fileTools: () => true, folders: null }, false],
    [{ fileTools: () => { throw new Error('locate'); }, folders: { readListed } }, false],
    [{}, false],
  ];
  for (const [brainOptions, available] of cases) {
    const { call, write } = operations(t, { brain: brainOptions });
    const empty = await call('team.project.brief.get');
    assert.deepEqual(empty, { ok: true, rev: 0, brief: emptyBrainDoc(P).brief, jenny_md_available: available });
    await write('team.project.brief.set', { text: 'Hello', include_jenny_md: true });
    const got = await call('team.project.brief.get');
    assert.deepEqual([got.ok, got.rev, got.brief.text, got.brief.include_jenny_md, got.jenny_md_available], [true, 1, 'Hello', true, available]);
  }
});

test('brief.set stores the text, stamps who and when, bumps both revisions, and a stale expected_rev conflicts and writes nothing', async (t) => {
  const { audits, call, doc, profile, published, write } = operations(t);
  const first = await write('team.project.brief.set', { text: 'Ship on Fridays\tno exceptions\r\nthanks', include_jenny_md: true });
  assert.deepEqual([first.ok, first.rev, first.brief.rev], [true, 1, 1]);
  assert.deepEqual(doc().brief, { text: 'Ship on Fridays\tno exceptions\r\nthanks', updated_by: 'member_a',
    updated_at: new Date(NOW + 1000).toISOString(), rev: 1, include_jenny_md: true });
  const second = await write('team.project.brief.set', { text: 'Ship on Thursdays', include_jenny_md: false }, 'admin');
  assert.deepEqual([second.ok, second.rev, second.brief.rev, second.brief.include_jenny_md], [true, 2, 2, false]);
  assert.equal(doc().brief.updated_by, 'member_admin');
  assert.equal(doc().rev, 2);
  const before = fs.readFileSync(fileOf(profile), 'utf8');
  const auditsBefore = audits.length;
  const eventsBefore = published.length;
  for (const stale of [0, 1, 3]) {
    const answer = await call('team.project.brief.set', { expected_rev: stale, text: 'Lost update', include_jenny_md: false });
    assert.equal(reasonOf(answer), 'team_brain_conflict', `expected_rev ${stale}`);
  }
  assert.equal(fs.readFileSync(fileOf(profile), 'utf8'), before, 'the file is as it was');
  assert.deepEqual([audits.length, published.length], [auditsBefore, eventsBefore], 'nothing audited or announced');
});

test('brief.set bounds the text: 12,000 code points, no control character but tab, LF and CR, well-formed', async (t) => {
  const { doc, write } = operations(t);
  const set = (text) => write('team.project.brief.set', { text, include_jenny_md: false });
  for (const bad of ['x'.repeat(12001), '\u{1F600}'.repeat(12001), 'a\u0000b', 'a\u0007b', 'a\u001bb', 'a\u007fb', 'lone \ud800 surrogate', 7, null]) {
    assert.equal(reasonOf(await set(bad)), 'invalid_command_parameters', JSON.stringify(bad)?.slice(0, 30));
  }
  assert.equal(doc().rev, 0, 'nothing was written');
  assert.equal((await set('x'.repeat(12000))).ok, true, 'exactly the limit');
  assert.equal((await set('\u{1F600}'.repeat(12000))).ok, true, 'counted in code points, not UTF-16 units');
  assert.equal((await set('tab\there\nnew line\r\n')).ok, true);
  assert.equal((await set('')).ok, true, 'an empty brief clears it');
  assert.equal(doc().brief.text, '');
  assert.equal(doc().rev, 4);
});

test('decisions.add stores a trimmed, id-stamped decision; the 31st (archived ones count) and an over-size document are team_brain_full', async (t) => {
  const { add, call, doc, write } = operations(t);
  const added = await add('  Use Postgres  ', 'It is already deployed.');
  assert.equal(added.ok, true);
  const [first] = doc().decisions;
  assert.match(first.id, /^dec_[A-Za-z0-9_-]+$/u);
  assert.deepEqual({ ...first, id: undefined }, { id: undefined, title: 'Use Postgres', body: 'It is already deployed.',
    created_by: 'member_a', created_at: new Date(NOW + 1000).toISOString(), updated_at: new Date(NOW + 1000).toISOString(),
    source_ref: null, archived: false });
  assert.deepEqual([added.rev, added.decisions.length], [1, 1]);
  for (const bad of [['', 'b'], ['   ', 'b'], ['a'.repeat(121), 'b'], ['two\nlines', 'b'], ['ok', 'x'.repeat(1001)], ['ok', 'bad\u0000'], [7, 'b']]) {
    assert.equal(reasonOf(await add(...bad)), 'invalid_command_parameters', JSON.stringify(bad).slice(0, 40));
  }
  assert.equal((await add('t'.repeat(120), 'b'.repeat(1000))).ok, true, 'the limits themselves');
  for (let index = 2; index < LIMITS.DECISIONS_MAX; index += 1) assert.equal((await add(`Decision ${index}`)).ok, true, String(index));
  assert.equal(doc().decisions.length, 30);
  // Archive two: they still count.
  for (const decision of doc().decisions.slice(0, 2)) {
    assert.equal((await write('team.project.decisions.archive', { decision_id: decision.id })).ok, true);
  }
  const rev = doc().rev;
  assert.equal(reasonOf(await add('The 31st')), 'team_brain_full');
  assert.equal(doc().rev, rev);
  assert.equal(doc().decisions.length, 30);
  assert.equal(reasonOf(await call('team.project.decisions.add', { expected_rev: 0, title: 'x', body: 'y' })), 'team_brain_conflict');
});

test('decisions.add: a document that would pass 256 KiB is team_brain_full, audits nothing and writes nothing', async (t) => {
  // Through the operations the bounds (12,000-point brief, 30 decisions of 1,120 points) keep a document near 190 KiB, so
  // the file bound is a second line of defence: a store that hands back an over-size document reaches it.
  const huge = stored({ brief: { text: 'x'.repeat(LIMITS.BRAIN_FILE_MAX_BYTES), updated_by: null, updated_at: null, rev: 0, include_jenny_md: false } });
  const writes = [];
  const store = { read: () => ({ ok: true, brain: structuredClone(huge) }), write: (...args) => { writes.push(args); return { ok: true }; } };
  const { add, audits, published } = operations(t, { store });
  assert.equal(reasonOf(await add('One more')), 'team_brain_full');
  assert.deepEqual([writes.length, audits.length, published.length], [0, 0, 0]);
});

// The chat store and the session stub the source re-check reads. Messages: one in each of #team, the project's channel,
// its sub-channel and project_beta's channel; one deleted.
async function sourceWorld(t) {
  const fx = createChatFixture(t);
  const chat = fx.openStore();
  for (const id of ['chan_team', 'chan_project_alpha', 'chan_project_beta']) await fx.createChannel(chat, id);
  const sub = await chat.createSubChannel({ actorId: 'member_alice', deviceId: 'device_alice1', requestId: fx.newRequestId(),
    projectId: P, name: 'design' });
  assert.equal(sub.ok, true);
  const say = async (channelId) => (await fx.postOk(chat, { channelId, text: 'a decision was made here' })).message_id;
  const ids = { team: await say('chan_team'), alpha: await say('chan_project_alpha'), sub: await say(sub.channel_id),
    beta: await say('chan_project_beta'), gone: await say('chan_project_alpha') };
  assert.equal((await fx.del(chat, { channelId: 'chan_project_alpha', messageId: ids.gone })).ok, true);
  const rows = {
    sess_alpha_1: [{ id: 'row_one' }, { turn_id: 'turn_two' }, { id: 'row_rejected', kind: 'team_message_rejected' },
      { id: 'row_deleted', kind: 'team_message', deleted: { by: 'member_a' } }],
    sess_beta_1: [{ id: 'row_beta' }],
  };
  const projects = { sess_alpha_1: P, sess_beta_1: 'project_beta' };
  const backend = () => ({ sessionStore: { peekSessionSummary: (id) => (projects[id] ? { project_id: projects[id] } : null),
    peekSessionMessages: (id) => rows[id] ?? [] } });
  return { chat: () => chat, backend, ids, subId: sub.channel_id, rows, projects, fx, store: chat };
}

// Row 223 Phase 7 (C6).
test('the list marks a decision whose source is gone: a deleted message, a deleted row, a deleted conversation', async (t) => {
  const world = await sourceWorld(t);
  const { add, call } = operations(t, { brain: { chat: world.chat, backend: world.backend } });
  const turn = (messageId) => ({ source_ref: { kind: 'turn', session_id: 'sess_alpha_1', message_id: messageId } });
  assert.equal((await add('From a message', 'b', { source_ref: { kind: 'message', channel_id: 'chan_project_alpha', message_id: world.ids.alpha } })).ok, true);
  assert.equal((await add('From a row', 'b', turn('row_one'))).ok, true);
  assert.equal((await add('From a turn', 'b', turn('turn_two'))).ok, true);
  assert.equal((await add('No source', 'b')).ok, true);
  const gone = async () => (await call('team.project.decisions.list', {}, 'reader')).decisions.map((item) => [item.title, item.source_gone === true]);
  const all = (flags) => ['From a message', 'From a row', 'From a turn', 'No source'].map((title, index) => [title, flags[index]]);
  assert.deepEqual((await gone()).sort(), all([false, false, false, false]));
  assert.equal((await call('team.project.decisions.list', {}, 'reader')).decisions.some((item) => Object.hasOwn(item, 'source_gone')), false);
  assert.equal((await world.fx.del(world.store, { channelId: 'chan_project_alpha', messageId: world.ids.alpha })).ok, true);
  world.rows.sess_alpha_1.shift();
  assert.deepEqual((await gone()).sort(), all([true, true, false, false]));
  delete world.projects.sess_alpha_1; // the conversation was deleted
  assert.deepEqual((await gone()).sort(), all([true, true, true, false]));
});

test('source_ref: a message must be live, in a channel of this project, and readable by the saver\'s device', async (t) => {
  const world = await sourceWorld(t);
  const { add, call, doc, cast } = operations(t, { brain: { chat: world.chat, backend: world.backend } });
  const message = (channelId, messageId) => ({ source_ref: { kind: 'message', channel_id: channelId, message_id: messageId } });
  assert.equal((await add('From the project channel', 'b', message('chan_project_alpha', world.ids.alpha))).ok, true);
  assert.equal((await add('From a sub-channel', 'b', message(world.subId, world.ids.sub))).ok, true);
  assert.deepEqual(doc().decisions.map((item) => item.source_ref), [
    { kind: 'message', channel_id: 'chan_project_alpha', message_id: world.ids.alpha },
    { kind: 'message', channel_id: world.subId, message_id: world.ids.sub }]);
  const refused = [
    ['a message in #team', message('chan_team', world.ids.team)],
    ["a message in another project's channel", message('chan_project_beta', world.ids.beta)],
    ["another project's sub-channel", message('chan_psub_project_beta_aaaaaaaaaaaaaaaa', world.ids.beta)],
    ['a deleted message', message('chan_project_alpha', world.ids.gone)],
    ['an unknown message id', message('chan_project_alpha', 'msg_unknown')],
    ["a message id of another channel", message('chan_project_alpha', world.ids.team)],
  ];
  for (const [name, params] of refused) assert.equal(reasonOf(await add(`Refused ${name}`, 'b', params)), 'team_brain_source_invalid', name);
  // The saver's own device must be allowed to read the channel now: an outsider's, and a device revoked since, are not.
  const asOutsider = await call('team.project.decisions.add', { expected_rev: doc().rev, title: 'By an outsider', body: 'b',
    ...message('chan_project_alpha', world.ids.alpha) }, 'outsider');
  assert.equal(reasonOf(asOutsider), 'team_brain_source_invalid');
  cast.fixture.setState(cast.actors.writer.device_id, 'revoked');
  assert.equal(reasonOf(await add('By a revoked device', 'b', message('chan_project_alpha', world.ids.alpha))), 'team_brain_source_invalid');
  assert.equal(doc().decisions.length, 2, 'every refused source wrote nothing');
});

test('source_ref: a turn must be a row of a conversation of this project that the saver may read', async (t) => {
  const world = await sourceWorld(t);
  const { add, call, doc } = operations(t, { brain: { chat: world.chat, backend: world.backend } });
  const turn = (sessionId, messageId) => ({ source_ref: { kind: 'turn', session_id: sessionId, message_id: messageId } });
  assert.equal((await add('By row id', 'b', turn('sess_alpha_1', 'row_one'))).ok, true);
  assert.equal((await add('By turn id', 'b', turn('sess_alpha_1', 'turn_two'))).ok, true);
  assert.deepEqual(doc().decisions.map((item) => item.source_ref.message_id), ['row_one', 'turn_two']);
  for (const [name, params] of [
    ['a conversation of project_beta', turn('sess_beta_1', 'row_beta')],
    ["a row of another project's conversation, named in this one", turn('sess_alpha_1', 'row_beta')],
    ['an unknown conversation', turn('sess_unknown', 'row_one')],
    ['an unknown row', turn('sess_alpha_1', 'row_nope')],
    ['a rejected row', turn('sess_alpha_1', 'row_rejected')],
    ['a deleted row', turn('sess_alpha_1', 'row_deleted')],
  ]) assert.equal(reasonOf(await add(`Refused ${name}`, 'b', params)), 'team_brain_source_invalid', name);
  const asOutsider = await call('team.project.decisions.add', { expected_rev: doc().rev, title: 'By an outsider', body: 'b',
    ...turn('sess_alpha_1', 'row_one') }, 'outsider');
  assert.equal(reasonOf(asOutsider), 'team_brain_source_invalid', 'the saver may not read the conversation');
  const noBackend = operations(t);
  assert.equal(reasonOf(await noBackend.add('No backend', 'b', turn('sess_alpha_1', 'row_one'))), 'team_brain_source_invalid');
  assert.equal(doc().decisions.length, 2);
});

test('update, archive, restore and delete: each decision change answers its own refusals', async (t) => {
  const { add, doc, write } = operations(t);
  await add('First', 'one');
  await add('Second', 'two');
  const [one, two] = doc().decisions.map((item) => item.id);
  const update = (params) => write('team.project.decisions.update', params);
  assert.equal((await update({ decision_id: one, title: '  First, revised  ' })).ok, true);
  assert.deepEqual([doc().decisions[0].title, doc().decisions[0].body], ['First, revised', 'one'], 'a title alone leaves the body');
  assert.equal((await update({ decision_id: one, body: 'one, revised' })).ok, true);
  assert.deepEqual([doc().decisions[0].title, doc().decisions[0].body], ['First, revised', 'one, revised']);
  assert.equal((await update({ decision_id: one, title: 'Both', body: 'both' })).ok, true);
  assert.equal(doc().decisions[0].created_by, 'member_a');
  assert.ok(doc().decisions[0].updated_at > doc().decisions[0].created_at);
  assert.equal(reasonOf(await update({ decision_id: one, title: '' })), 'invalid_command_parameters');
  assert.equal(reasonOf(await update({ decision_id: one, body: 'x'.repeat(1001) })), 'invalid_command_parameters');
  assert.equal(reasonOf(await update({ decision_id: 'dec_unknown', title: 'x' })), 'team_decision_not_found');
  // Archive: an archived decision cannot be updated or archived again.
  assert.equal((await write('team.project.decisions.archive', { decision_id: one })).ok, true);
  assert.equal(doc().decisions[0].archived, true);
  assert.equal(reasonOf(await update({ decision_id: one, title: 'x' })), 'team_decision_not_found');
  assert.equal(reasonOf(await write('team.project.decisions.archive', { decision_id: one })), 'team_decision_not_found');
  assert.equal(reasonOf(await write('team.project.decisions.archive', { decision_id: 'dec_unknown' })), 'team_decision_not_found');
  // Delete: only an archived decision is removed; an active one is team_decision_not_archived.
  assert.equal(reasonOf(await write('team.project.decisions.delete', { decision_id: two }, 'admin')), 'team_decision_not_archived');
  assert.equal(doc().decisions.length, 2);
  // Restore: an archived one comes back and is active again; an active one is not found.
  assert.equal(reasonOf(await write('team.project.decisions.restore', { decision_id: two }, 'admin')), 'team_decision_not_found');
  assert.equal((await write('team.project.decisions.restore', { decision_id: one }, 'admin')).ok, true);
  assert.equal(doc().decisions[0].archived, false);
  assert.equal((await update({ decision_id: one, title: 'Active again' })).ok, true);
  assert.equal((await write('team.project.decisions.archive', { decision_id: one })).ok, true);
  const removed = await write('team.project.decisions.delete', { decision_id: one }, 'admin');
  assert.equal(removed.ok, true);
  assert.deepEqual(doc().decisions.map((item) => item.id), [two]);
  assert.equal(reasonOf(await write('team.project.decisions.delete', { decision_id: one }, 'admin')), 'team_decision_not_found');
});

test('decisions.list answers the rev and every decision, archived ones included', async (t) => {
  const { add, call, doc, write } = operations(t);
  await add('Kept', 'a');
  await add('Archived', 'b');
  await write('team.project.decisions.archive', { decision_id: doc().decisions[1].id });
  const listed = await call('team.project.decisions.list', {}, 'reader');
  assert.deepEqual([listed.ok, listed.rev, listed.decisions.map((item) => [item.title, item.archived])], [true, 3, [['Kept', false], ['Archived', true]]]);
  listed.decisions[0].title = 'mutated by the caller';
  assert.equal(doc().decisions[0].title, 'Kept', 'a caller never holds the store\'s own object');
});

test('every write appends one audit entry before the store write: the kind, the project, the actor and the new rev, nothing else', async (t) => {
  const { add, audits, doc, events, write } = operations(t);
  await write('team.project.brief.set', { text: 'zz-brief-canary', include_jenny_md: false });
  await add('zz-title-canary', 'zz-body-canary');
  const id = doc().decisions[0].id;
  await write('team.project.decisions.update', { decision_id: id, body: 'new' }, 'writer2');
  await write('team.project.decisions.archive', { decision_id: id });
  await write('team.project.decisions.restore', { decision_id: id }, 'admin');
  await write('team.project.decisions.archive', { decision_id: id });
  await write('team.project.decisions.delete', { decision_id: id }, 'owner');
  assert.deepEqual(audits, [
    { kind: 'brain_brief_changed', project_id: P, actor_member_id: 'member_a', detail: { rev: 1 } },
    { kind: 'brain_decision_added', project_id: P, actor_member_id: 'member_a', detail: { rev: 2 } },
    { kind: 'brain_decision_changed', project_id: P, actor_member_id: 'member_b', detail: { rev: 3 } },
    { kind: 'brain_decision_archived', project_id: P, actor_member_id: 'member_a', detail: { rev: 4 } },
    { kind: 'brain_decision_restored', project_id: P, actor_member_id: 'member_admin', detail: { rev: 5 } },
    { kind: 'brain_decision_archived', project_id: P, actor_member_id: 'member_a', detail: { rev: 6 } },
    { kind: 'brain_decision_deleted', project_id: P, actor_member_id: 'member_owner', detail: { rev: 7 } },
  ]);
  assert.equal(JSON.stringify(audits).includes('canary'), false, 'no text rides the audit');
  // Audit first, then write, for every change; on the first audit nothing was on disk, then always the previous rev.
  assert.deepEqual(events, [1, 2, 3, 4, 5, 6, 7].flatMap((rev) => [['audit', rev, rev === 1 ? null : rev - 1], ['write', rev]]));
});

test('an audit that cannot be written refuses the change, with the file unchanged and nothing announced', async (t) => {
  const { add, audits, control, doc, events, profile, published, write } = operations(t);
  await add('Active', 'body');
  await add('Archived', 'body');
  const [active, archived] = doc().decisions.map((item) => item.id);
  await write('team.project.decisions.archive', { decision_id: archived });
  const before = fs.readFileSync(fileOf(profile), 'utf8');
  const writes = () => events.filter(([kind]) => kind === 'write').length;
  const marks = [writes(), published.length, audits.length];
  for (const mode of ['fail', 'throw']) {
    control.audit = mode;
    for (const [operation, params, persona] of [['team.project.brief.set', { text: 'new', include_jenny_md: false }],
      ['team.project.decisions.add', { title: 'New', body: 'b' }], ['team.project.decisions.update', { decision_id: active, title: 'New' }],
      ['team.project.decisions.archive', { decision_id: active }], ['team.project.decisions.restore', { decision_id: archived }, 'admin'],
      ['team.project.decisions.delete', { decision_id: archived }, 'admin']]) {
      const answer = await write(operation, params, persona);
      assert.equal(reasonOf(answer), 'team_audit_unavailable', `${mode} ${operation}`);
      assert.equal(answer.error.retryable, true);
    }
  }
  assert.equal(fs.readFileSync(fileOf(profile), 'utf8'), before, 'the file is unchanged');
  assert.deepEqual([writes(), published.length], [marks[0], marks[1]], 'no write, no event');
  assert.equal(audits.length - marks[2], 6, 'each change refused for a failed audit did try it first (a throwing audit records nothing)');
  control.audit = 'ok';
  assert.equal((await write('team.project.brief.set', { text: 'now it works', include_jenny_md: false })).ok, true);
});

test('every successful write tells the project audience team_project_brain_changed with the id and rev only', async (t) => {
  const { add, doc, published, call, write } = operations(t);
  await call('team.project.brief.get');
  await call('team.project.decisions.list');
  assert.deepEqual(published, [], 'a read announces nothing');
  await write('team.project.brief.set', { text: 'Hello', include_jenny_md: false });
  await add('One', 'b');
  await write('team.project.decisions.archive', { decision_id: doc().decisions[0].id });
  await write('team.project.decisions.restore', { decision_id: doc().decisions[0].id }, 'admin');
  await call('team.project.brief.set', { expected_rev: 0, text: 'stale', include_jenny_md: false });
  assert.equal(published.length, 4, 'a refused write announces nothing');
  assert.deepEqual(published.map((event) => [event.type, event.payload]),
    [1, 2, 3, 4].map((rev) => ['team_project_brain_changed', { project_id: P, rev }]));
  for (const { options } of published) {
    assert.deepEqual(Object.keys(options).sort(), ['audience', 'bucket']);
    assert.equal(options.bucket, 'project:project_alpha');
    assert.ok(options.audience instanceof Set);
    for (const member of ['member_owner', 'member_admin', 'member_a', 'member_b', 'member_reader', 'member_ro']) {
      assert.equal(options.audience.has(member), true, member);
    }
    for (const member of ['member_out', 'member_pending', 'member_revoked']) assert.equal(options.audience.has(member), false, member);
  }
  // A publish that throws never fails the change.
  const throwing = operations(t);
  const answer = await throwing.brain.dispatch({ operation: 'team.project.brief.set' }, { params: { project_id: P, expected_rev: 0, text: 'x',
    include_jenny_md: false }, actor: { member_id: 'member_a', device_id: throwing.cast.actors.writer.device_id },
  publish: () => { throw new Error('socket'); } });
  assert.equal(answer.ok, true);
});

test('off: every operation answers team_brain_off, Jenny reads nothing, and the kill switches are named', async (t) => {
  const { brain, call, doc, store } = operations(t, { brain: { enabled: false } });
  store.write(P, stored({ rev: 1, brief: { text: 'visible if it were on', updated_by: null, updated_at: null, rev: 1, include_jenny_md: false } }));
  for (const operation of ALL_OPERATIONS) {
    const answer = await call(operation, { expected_rev: 1, text: 'x', include_jenny_md: false, title: 't', body: 'b', decision_id: 'dec_x' });
    assert.deepEqual([answer.ok, answer.error?.reason, answer.error?.retryable], [false, 'team_brain_off', false], operation);
  }
  assert.equal(await brain.blockFor(P), null);
  assert.equal(doc().rev, 1, 'nothing changed');
  assert.equal(projectBrainEnabled({ JENNY_ENABLE_TEAM_PROJECT_BRAIN: '0' }), false);
  assert.equal(projectBrainEnabled({ JENNY_ENABLE_TEAM_COLLAB: '0' }), false);
  assert.equal(projectBrainEnabled({}), true);
  assert.equal(projectBrainEnabled({ JENNY_ENABLE_TEAM_PROJECT_BRAIN: '1', JENNY_ENABLE_TEAM_COLLAB: '1' }), true);
  const on = operations(t, { brain: { enabled: true } });
  assert.deepEqual(ALL_OPERATIONS.filter((operation) => on.brain.handles(operation)), ALL_OPERATIONS);
  assert.equal(on.brain.handles('team.project.settings.get'), false);
  assert.deepEqual(ALL_OPERATIONS.filter((operation) => on.brain.isRead(operation)), ['team.project.brief.get', 'team.project.decisions.list']);
  assert.equal(reasonOf(await on.brain.dispatch({ operation: 'team.project.nope' }, { params: { project_id: P }, actor: {}, publish() {} })), 'unsupported_operation');
});

test('logs carry ids, counts and reason words, never a brief, a title, a body, a name or a path', async (t) => {
  const CANARIES = ['zz-brief-canary', 'zz-title-canary', 'zz-body-canary', 'zz-name-canary', 'zz-message-canary', 'zz-jenny-md-canary'];
  const profile = tempDir(t, 'jenny-brain-zz-path-canary-');
  const folders = { readListed: async () => ({ ok: true, size: 20, bytes: Buffer.from('zz-jenny-md-canary') }) };
  const world = { getMessage: () => ({ ok: true, message: { text: 'zz-message-canary', deleted: { by: 'member_a' } } }) };
  const { add, call, doc, log, write, brain } = operations(t, { profile, brain: { nameOf: () => 'zz-name-canary', folders,
    fileTools: () => true, chat: () => world } });
  await write('team.project.brief.set', { text: 'zz-brief-canary', include_jenny_md: true });
  await add('zz-title-canary', 'zz-body-canary');
  await add('zz-title-canary two', 'zz-body-canary', { source_ref: { kind: 'message', channel_id: 'chan_project_alpha', message_id: 'msg_zz' } });
  await write('team.project.decisions.update', { decision_id: doc().decisions[0].id, title: 'zz-title-canary updated', body: 'zz-body-canary' });
  await call('team.project.brief.set', { expected_rev: 0, text: 'zz-brief-canary stale', include_jenny_md: false });
  assert.ok((await brain.blockFor(P)).includes('zz-name-canary'), 'the block does carry them: only the logs may not');
  // A store file refused for its content logs a reason word, not the file's path or text.
  seed(profile, 'zz-brief-canary { broken', 'project_beta');
  createProjectBrainStore({ userDataPath: profile, logger: log.log }).read('project_beta');
  // A failing confined read logs the project id only.
  const failing = operations(t, { profile: tempDir(t, 'jenny-brain-zz-path-canary-'), log, brain: { fileTools: () => true,
    folders: { readListed: async () => { throw new Error(`zz-jenny-md-canary at ${profile}`); } } } });
  await failing.write('team.project.brief.set', { text: 'zz-brief-canary', include_jenny_md: true });
  assert.equal(await failing.brain.blockFor(P), null);
  assert.ok(log.lines.length >= 6, 'something was logged');
  const text = JSON.stringify(log.lines);
  for (const canary of [...CANARIES, 'zz-path-canary', profile, path.basename(profile)]) assert.equal(text.includes(canary), false, canary);
  for (const [level, event, fields] of log.lines) {
    assert.match(level, /^(INFO|WARN)$/u);
    assert.match(event, /^team_project_brain\./u);
    for (const value of Object.values(fields)) assert.ok(typeof value === 'number' || /^[a-z0-9_]{1,64}$/u.test(value), `${event}: ${value}`);
  }
});
