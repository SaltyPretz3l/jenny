'use strict';

// new-test-file: a new surface (row 223 Phase 0: typed `kind: 'team_message'` rows and the session's team_status / team_pinned, session schema 30).
// The rule is pure and lives in services/backend/team-message-fields.js; the store, the migration step, the summary and the team host's snapshot
// projection all apply it. Nothing creates a team message yet (Phase 1 does), so these tests write the rows themselves.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const fields = require('../services/backend/team-message-fields');
const { normalizeMessageFields } = require('../services/backend/message-normalization');
const { migrateStorePayload, STORE_SCHEMA_VERSION } = require('../services/backend/session-store-migrations');
const { ElectronSessionStore } = require('../services/backend/electron-session-store');
const { buildSessionSummary } = require('../services/backend/session-summary-projection');
const { projectMessage } = require('../server/session-snapshots');
const contract = require('../server/team/collab-contract');
const chatSchema = require('../services/host/team-chat-schema');
const { cleanupTrackedResources, createTrackedTempDir } = require('./helpers/resource-cleanup');

test.afterEach(cleanupTrackedResources);

const ALICE = 'member_alice_01';
const BOB = 'member_bob_02';
const AT = '2026-12-07T10:00:00.000Z';
const AT2 = '2026-12-07T10:05:00.000Z';
const MSG_ID = 'msg_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const author = (memberId = ALICE) => ({ kind: 'member', member_id: memberId });
const TEAM_KEYS = ['mentions', 'refs', 'reactions', 'edited_at', 'edits', 'deleted', 'reply_count', 'last_reply_at'];
const DEFAULTS = { mentions: [], refs: [], reactions: {}, edited_at: null, edits: [], deleted: null, reply_count: 0, last_reply_at: null };

function teamRow(extra = {}) {
  return { id: 'tm_1', role: 'user', kind: 'team_message', content: 'Looks good to me', timestamp: AT, author: author(), ...extra };
}

/* ------------------------------------------------------------------ the pinned numbers */

test('the kind, statuses and limits equal the Phase 0 contract', () => {
  assert.equal(fields.TEAM_MESSAGE_KIND, 'team_message');
  assert.deepEqual([...fields.TEAM_STATUSES], [...contract.TEAM_STATUSES]);
  assert.equal(Object.isFrozen(fields.TEAM_STATUSES), true);
  assert.ok(STORE_SCHEMA_VERSION >= contract.SCHEMA_VERSIONS.session_store, 'the store is at or past the contract version');
  assert.deepEqual(
    [fields.LIMITS.MESSAGE_MAX_CHARS, fields.LIMITS.REFS_MAX, fields.LIMITS.EDITS_MAX],
    [contract.LIMITS.MESSAGE_MAX_CHARS, contract.LIMITS.MESSAGE_REFS_MAX, contract.LIMITS.MESSAGE_EDITS_MAX]
  );
  assert.equal(fields.LIMITS.MENTIONS_MAX, chatSchema.LIMITS.MENTIONS_MAX);
  assert.equal(fields.LIMITS.REACTIONS_MAX, chatSchema.LIMITS.REACTIONS_MAX);
});

/* ------------------------------------------------------------------ the message rule */

test('an admitted row keeps its valid fields, gains the defaults for the rest, and loses turn_id', () => {
  const refs = [{ kind: 'conversation', session_id: 'sess_abc' }, { kind: 'file', project_id: 'project_x', path: 'src/a.js', line: 12 },
    { kind: 'message', channel_id: 'chan_team', message_id: MSG_ID }];
  const given = { mentions: [BOB], refs, reactions: { '\u{1F44D}': [ALICE, BOB] }, edited_at: AT2, edits: [{ text: 'first draft', edited_at: AT }],
    reply_count: 3, last_reply_at: AT2, turn_id: 'turn_1' };
  const out = fields.applyTeamMessageRule(teamRow(given));
  assert.equal(out.kind, 'team_message');
  assert.deepEqual(out.author, author());
  assert.equal(Object.hasOwn(out, 'turn_id'), false);
  assert.deepEqual(TEAM_KEYS.map((key) => out[key]), [[BOB], refs, { '\u{1F44D}': [ALICE, BOB] }, AT2, [{ text: 'first draft', edited_at: AT }], null, 3, AT2]);
  assert.deepEqual(TEAM_KEYS.map((key) => fields.applyTeamMessageRule(teamRow())[key]), TEAM_KEYS.map((key) => DEFAULTS[key]));
  assert.equal(fields.applyTeamMessageRule(teamRow()).content, 'Looks good to me');
  assert.deepEqual(fields.applyTeamMessageRule(out), out, 'the rule is idempotent');
});

test('a row that claims the kind without being a user row with a valid author is marked rejected and drops its turn', () => {
  const claims = [
    ['assistant row', { role: 'assistant' }], ['tool row', { role: 'tool' }], ['system row', { role: 'system' }],
    ['no author', { author: undefined }], ['author with an extra key', { author: { ...author(), display_name: 'A' } }],
    ['author of another kind', { author: { kind: 'owner', member_id: ALICE } }], ['malformed member id', { author: author('device_x') }],
  ];
  for (const [label, extra] of claims) {
    const row = { ...teamRow({ mentions: [BOB], reactions: { '\u{1F44D}': [ALICE] }, reply_count: 2, turn_id: 'turn_1' }), ...extra };
    const out = fields.applyTeamMessageRule(row);
    assert.equal(out.kind, 'team_message_rejected', label);
    for (const key of TEAM_KEYS) assert.equal(Object.hasOwn(out, key), false, `${label}: ${key}`);
    assert.equal(Object.hasOwn(out, 'turn_id'), false, `${label}: a rejected row never carries a turn`);
    assert.equal(out.content, 'Looks good to me', label);
  }
});

test('every invalid field falls back to its own default and leaves the others alone', () => {
  const good = { mentions: [BOB], refs: [{ kind: 'conversation', session_id: 'sess_abc' }], reactions: { '\u{1F44D}': [ALICE] }, edited_at: AT, edits: [{ text: 'x', edited_at: AT }],
    reply_count: 4, last_reply_at: AT };
  const bad = {
    mentions: ['member_x', 'not a member'], refs: [{ kind: 'conversation', session_id: 'sess_abc', extra: 1 }], reactions: { plain: [ALICE] },
    edited_at: '2026-12-07T10:00:00Z', edits: [{ text: '', edited_at: AT }], deleted: { by: 'device_x', at: AT }, reply_count: -1, last_reply_at: 'yesterday',
  };
  for (const key of TEAM_KEYS) {
    const out = fields.applyTeamMessageRule(teamRow({ ...good, [key]: bad[key] ?? 'garbage' }));
    assert.deepEqual(out[key], DEFAULTS[key], key);
    for (const other of TEAM_KEYS.filter((name) => name !== key && name !== 'deleted')) assert.deepEqual(out[other], good[other], `${key} leaves ${other}`);
  }
  for (const count of [1.5, '2', Number.MAX_SAFE_INTEGER + 1, null, NaN]) assert.equal(fields.applyTeamMessageRule(teamRow({ reply_count: count })).reply_count, 0, String(count));
});

test('mentions are unique member ids only: Jenny and the channel are never mentioned, and more than 16 is invalid', () => {
  const members = (count) => Array.from({ length: count }, (_, at) => `member_m${at}`);
  const mentions = (value) => fields.applyTeamMessageRule(teamRow({ mentions: value })).mentions;
  assert.deepEqual(mentions([ALICE, BOB]), [ALICE, BOB]);
  assert.deepEqual(mentions(members(16)), members(16));
  assert.deepEqual(mentions(members(17)), []);
  for (const bad of [['jenny'], [BOB, 'jenny'], ['channel'], [BOB, BOB], 'member_a', [null]]) assert.deepEqual(mentions(bad), [], JSON.stringify(bad));
});

test('bounds: refs 8, reactions 20 keys of 1 to 32 characters, 64 reactors, 10 edits of 16000 code points', () => {
  const ref = (n) => ({ kind: 'conversation', session_id: `sess_${n}` });
  const refs = (value) => fields.applyTeamMessageRule(teamRow({ refs: value })).refs;
  assert.equal(refs(Array.from({ length: 8 }, (_, n) => ref(n))).length, 8);
  assert.deepEqual(refs(Array.from({ length: 9 }, (_, n) => ref(n))), []);
  const reacts = (value) => fields.applyTeamMessageRule(teamRow({ reactions: value })).reactions;
  const keys = (count) => Object.fromEntries(Array.from({ length: count }, (_, n) => [`é${n}`, [ALICE]]));
  assert.equal(Object.keys(reacts(keys(20))).length, 20);
  assert.deepEqual(reacts(keys(21)), {});
  const reactors = (count) => ({ '\u{1F44D}': Array.from({ length: count }, (_, n) => `member_r${n}`) });
  assert.equal(reacts(reactors(64))['\u{1F44D}'].length, 64);
  assert.deepEqual(reacts(reactors(65)), {});
  for (const bad of [{ '\u{1F44D}': [] }, { '\u{1F44D}': [ALICE, ALICE] }, { 'a bé': [ALICE] }, { ['é'.repeat(33)]: [ALICE] }, { '': [ALICE] }, []]) assert.deepEqual(reacts(bad), {}, JSON.stringify(bad));
  const edits = (value) => fields.applyTeamMessageRule(teamRow({ edits: value })).edits;
  const edit = (n) => ({ text: `v${n}`, edited_at: AT });
  assert.equal(edits(Array.from({ length: 10 }, (_, n) => edit(n))).length, 10);
  assert.deepEqual(edits(Array.from({ length: 11 }, (_, n) => edit(n))), []);
  assert.equal(edits([{ text: '\u{1F44D}'.repeat(16000), edited_at: AT }]).length, 1, 'code points, not UTF-16 units');
  assert.deepEqual(edits([{ text: '\u{1F44D}'.repeat(16001), edited_at: AT }]), []);
  assert.deepEqual(edits([{ text: 'x', edited_at: AT, extra: 1 }]), []);
});

test('refs, reactions and edits get the same verdict as the team chat schema, and a ref is rebuilt in its fixed key order', () => {
  const chatMessage = (extra) => ({
    id: MSG_ID, channel_id: 'chan_team', seq: 1, rev: 1, author: author(), created_at: AT, edited_at: null, text: 'hi', thread_root_id: null,
    reply_count: 0, last_reply_at: null, mentions: [], refs: [], attachments: [], edits: [], reactions: {}, pinned: null, deleted: null, served_by: null, ...extra,
  });
  const refSamples = [
    { kind: 'conversation', session_id: 'sess_abc' }, { kind: 'conversation', session_id: 'bad id' }, { kind: 'conversation', session_id: '' },
    { kind: 'conversation', session_id: 'a'.repeat(129) }, { kind: 'conversation' }, { kind: 'conversation', session_id: 's', extra: 1 },
    { kind: 'file', project_id: 'project_x', path: 'a/b.js', line: null }, { kind: 'file', project_id: 'project_x', path: 'a/b.js', line: 3 },
    { kind: 'file', project_id: 'project_x', path: 'a/b.js', line: 0 }, { kind: 'file', project_id: 'project_x', path: 'a/b.js', line: 1.5 },
    { kind: 'file', project_id: 'x', path: 'a/b.js', line: 1 }, { kind: 'file', project_id: 'project_x', path: '', line: 1 },
    { kind: 'file', project_id: 'project_x', path: 'a\nb', line: 1 }, { kind: 'file', project_id: 'project_x', path: 'p'.repeat(1025), line: 1 },
    { kind: 'file', project_id: 'project_x', path: 'a.js' },
    { kind: 'message', channel_id: 'chan_team', message_id: MSG_ID }, { kind: 'message', channel_id: 'chan_project_p1', message_id: MSG_ID },
    { kind: 'message', channel_id: `chan_dm_${'a'.repeat(64)}`, message_id: MSG_ID }, { kind: 'message', channel_id: 'chan_c_abcdefghijklmnop', message_id: MSG_ID },
    { kind: 'message', channel_id: 'chan_psub_project_p1_abcdefghijklmnop', message_id: MSG_ID }, { kind: 'message', channel_id: 'chan_nope', message_id: MSG_ID },
    { kind: 'message', channel_id: 'chan_team', message_id: 'msg_short' }, { kind: 'other' }, 'conversation', null, 7,
  ];
  for (const sample of refSamples) {
    const verdict = chatSchema.validateMessage(chatMessage({ refs: [sample] }), 'chan_team');
    const kept = fields.applyTeamMessageRule(teamRow({ refs: [sample] })).refs;
    assert.equal(kept.length === 1, verdict, JSON.stringify(sample));
    if (verdict) assert.deepEqual(kept, [sample]);
  }
  const reversed = { line: 4, path: 'a.js', project_id: 'project_x', kind: 'file' };
  assert.deepEqual(Object.keys(fields.applyTeamMessageRule(teamRow({ refs: [reversed] })).refs[0]), ['kind', 'project_id', 'path', 'line']);
  const reactionSamples = [{ '\u{1F44D}': [ALICE] }, { plain: [ALICE] }, { '\u{1F44D}': [] }, { '\u{1F44D}': [ALICE, ALICE] }, { '\u{1F44D} ': [ALICE] }, { '\u{1F44D}': ['jenny'] },
    { '\u{1F44D}': [ALICE], 'é': [BOB] }, {}];
  for (const sample of reactionSamples) {
    const verdict = chatSchema.validateMessage(chatMessage({ reactions: sample }), 'chan_team');
    assert.deepEqual(fields.applyTeamMessageRule(teamRow({ reactions: sample })).reactions, verdict ? sample : {}, JSON.stringify(sample));
  }
  for (const sample of [[{ text: 'a', edited_at: AT }], [{ text: '', edited_at: AT }], [{ text: 'a', edited_at: 'now' }], [{ text: 'a' }], 'x']) {
    const verdict = chatSchema.validateMessage(chatMessage({ edits: sample }), 'chan_team');
    assert.deepEqual(fields.applyTeamMessageRule(teamRow({ edits: sample })).edits, verdict ? sample : [], JSON.stringify(sample));
  }
});

test('a deleted row keeps its place and its stamp and nothing else', () => {
  const full = teamRow({
    mentions: [BOB], refs: [{ kind: 'conversation', session_id: 'sess_abc' }], reactions: { '\u{1F44D}': [ALICE] }, edits: [{ text: 'old', edited_at: AT }],
    edited_at: AT, deleted: { by: ALICE, at: AT2 }, reply_count: 2, last_reply_at: AT2, attachments: [{ id: 'att_1' }], visible_segments: [{ id: 's', text: 'Looks good to me' }],
  });
  const out = fields.applyTeamMessageRule(full);
  assert.equal(out.kind, 'team_message');
  assert.deepEqual(out.deleted, { by: ALICE, at: AT2 });
  assert.deepEqual([out.content, out.mentions, out.refs, out.reactions, out.edits, out.visible_segments, out.attachments], ['', [], [], {}, [], [], []]);
  assert.deepEqual([out.edited_at, out.reply_count, out.last_reply_at], [AT, 2, AT2], 'the edit time and the thread counters are not content');
  const { attachments: _a, visible_segments: _v, ...bare } = full;
  assert.deepEqual(Object.keys(fields.applyTeamMessageRule(bare)).filter((key) => key === 'attachments' || key === 'visible_segments'), [], 'a key the row lacks is not added');
  for (const bad of [{ by: ALICE }, { by: 'x', at: AT }, { by: ALICE, at: 'now' }, { by: ALICE, at: AT, why: 1 }, 'yes', true]) {
    assert.equal(fields.applyTeamMessageRule(teamRow({ deleted: bad })).deleted, null, JSON.stringify(bad));
  }
});

test('an ordinary row loses stray team-field keys and is otherwise returned as it was', () => {
  const plain = { id: 'u1', role: 'user', kind: '', content: 'a', turn_id: 't1' };
  assert.equal(fields.applyTeamMessageRule(plain), plain, 'nothing to remove: the same object');
  const stray = { ...plain, ...DEFAULTS, mentions: [BOB], reply_count: 9 };
  const out = fields.applyTeamMessageRule(stray);
  assert.deepEqual(out, plain);
  assert.notEqual(out, stray);
  for (const kind of ['tool_result', 'session_message', 'session_handoff', 'other']) {
    assert.deepEqual(fields.applyTeamMessageRule({ id: 'x', role: 'assistant', kind, deleted: { by: ALICE, at: AT } }), { id: 'x', role: 'assistant', kind });
  }
  assert.equal(fields.applyTeamMessageRule(null), null);
  assert.deepEqual(fields.applyTeamMessageRule([1]), [1]);
});

/* ------------------------------------------------------------------ the session fields */

test('team_status and team_pinned stay absent unless valid, and an invalid one is dropped', () => {
  assert.deepEqual(fields.applyTeamSessionFields({ id: 's' }), {});
  assert.deepEqual(fields.applyTeamSessionFields(null), {});
  for (const status of contract.TEAM_STATUSES) assert.deepEqual(fields.applyTeamSessionFields({ team_status: status }), { team_status: status });
  assert.deepEqual(fields.applyTeamSessionFields({ team_status: 'needs_review', team_pinned: false }), { team_status: 'needs_review', team_pinned: false });
  assert.deepEqual(fields.applyTeamSessionFields({ team_pinned: true }), { team_pinned: true });
  for (const bad of ['', 'done', 'ACTIVE', null, 1, ['active'], { a: 1 }]) assert.deepEqual(fields.applyTeamSessionFields({ team_status: bad }), {}, JSON.stringify(bad));
  for (const bad of ['true', 1, 0, null, []]) assert.deepEqual(fields.applyTeamSessionFields({ team_pinned: bad }), {}, JSON.stringify(bad));
});

/* ------------------------------------------------------------------ the migration step */

test('schema 30: the step applies the rule to every message and the session rule to the record, adding nothing', () => {
  assert.ok(STORE_SCHEMA_VERSION >= 30, 'the v30 step is part of the chain');
  const ordinary = { id: 'u0', role: 'user', content: 'plain' };
  const session = { id: 's', linked_session_ids: [], team_status: 'bogus', team_pinned: 'yes', messages: [ordinary, teamRow({ mentions: ['jenny'], turn_id: 't' }),
    { id: 'a1', role: 'assistant', content: 'x', kind: 'team_message' }, { id: 'u9', role: 'user', content: 'y', reply_count: 3 }] };
  const repaired = fields.repairSessionForV30(session);
  assert.equal(repaired.messages[0], ordinary, 'a row with nothing to repair is the same object');
  assert.deepEqual(repaired.messages[1].mentions, []);
  assert.equal(Object.hasOwn(repaired.messages[1], 'turn_id'), false);
  assert.deepEqual(repaired.messages.slice(2), [{ id: 'a1', role: 'assistant', content: 'x', kind: 'team_message_rejected' }, { id: 'u9', role: 'user', content: 'y' }]);
  assert.equal(Object.hasOwn(repaired, 'team_status') || Object.hasOwn(repaired, 'team_pinned'), false);
  assert.deepEqual(fields.repairSessionForV30({ id: 's' }), { id: 's' });
  assert.deepEqual(fields.repairSessionForV30({ id: 's', team_status: 'resolved', team_pinned: true }), { id: 's', team_status: 'resolved', team_pinned: true });
  assert.deepEqual(fields.repairSessionForV30(repaired), repaired, 'the step is idempotent');
  const payload = { schema_version: 29, sessions: { s: session, t: { id: 't', linked_session_ids: [], team_status: 'active' } } };
  const before = JSON.stringify(payload);
  const migrated = migrateStorePayload(payload);
  assert.equal(JSON.stringify(payload), before, 'the input is not mutated');
  assert.equal(migrated.schema_version, STORE_SCHEMA_VERSION);
  assert.deepEqual(migrated.sessions.s.messages.map((row) => row.kind), [undefined, 'team_message', 'team_message_rejected', undefined]);
  assert.equal(migrated.sessions.t.team_status, 'active');
  assert.equal(Object.hasOwn(migrated.sessions.s, 'team_status'), false);
});

/* ------------------------------------------------------------------ normalization, the store and the projections */

test('normalization applies the rule on every write and leaves an ordinary row as it was', () => {
  const out = normalizeMessageFields(teamRow({ mentions: [BOB, 'jenny'], turn_id: 'turn_9', reply_count: 2 }));
  assert.equal(out.kind, 'team_message');
  assert.deepEqual([out.mentions, out.reply_count, out.turn_id], [[], 2, undefined]);
  assert.deepEqual(normalizeMessageFields(out), out, 'normalizing twice changes nothing');
  assert.deepEqual(normalizeMessageFields({ ...teamRow(), role: 'assistant' }).kind, 'team_message_rejected');
  const ordinary = normalizeMessageFields({ id: 'u1', role: 'user', content: 'hi', turn_id: 'turn_1' });
  assert.deepEqual(TEAM_KEYS.filter((key) => Object.hasOwn(ordinary, key)), []);
  assert.equal(ordinary.turn_id, 'turn_1');
  assert.deepEqual(TEAM_KEYS.filter((key) => Object.hasOwn(normalizeMessageFields({ id: 'u2', role: 'user', content: 'hi', ...DEFAULTS }), key)), []);
  const deleted = normalizeMessageFields(teamRow({ deleted: { by: ALICE, at: AT }, visible_segments: [{ id: 's', text: 'secret' }], content: 'secret' }));
  assert.deepEqual([deleted.content, deleted.visible_segments, deleted.attachments], ['', [], []]);
});

function openStore() {
  const root = createTrackedTempDir('jenny-team-message-');
  const open = () => new ElectronSessionStore(path.join(root, 'sessions.json'), { writeDebounceMs: 0 });
  return { open, sessions: open() };
}

test('the store keeps team_message rows, a deleted one included, across a save and a reload; a stray key never lands on an ordinary row', () => {
  const { sessions, open } = openStore();
  const id = sessions.createSession({ title: 'Team room' }).id;
  sessions.appendMessage(id, teamRow({ id: 'tm_live', mentions: [BOB, 'jenny'], reactions: { '\u{1F44D}': [BOB] }, turn_id: 'turn_1' }));
  sessions.appendMessage(id, teamRow({ id: 'tm_gone', content: 'to be removed', deleted: { by: ALICE, at: AT2 }, edited_at: AT }));
  sessions.appendMessage(id, { id: 'a_1', role: 'assistant', content: 'Jenny answers', turn_id: 'turn_1', mentions: [BOB], reply_count: 5 });
  sessions.appendMessage(id, { id: 'u_2', role: 'user', content: 'a plain user row', refs: [{ kind: 'conversation', session_id: 'sess_abc' }] });
  sessions.flushSession(id);
  sessions.dispose();
  const rows = Object.fromEntries(open().getSession(id).messages.map((row) => [row.id, row]));
  assert.deepEqual(Object.keys(rows), ['tm_live', 'tm_gone', 'a_1', 'u_2']);
  assert.equal(rows.tm_live.kind, 'team_message');
  assert.deepEqual([rows.tm_live.mentions, rows.tm_live.reactions, Object.hasOwn(rows.tm_live, 'turn_id')], [[], { '\u{1F44D}': [BOB] }, false]);
  assert.deepEqual([rows.tm_gone.kind, rows.tm_gone.content, rows.tm_gone.deleted, rows.tm_gone.edited_at], ['team_message', '', { by: ALICE, at: AT2 }, AT]);
  for (const key of ['a_1', 'u_2']) assert.deepEqual(TEAM_KEYS.filter((name) => Object.hasOwn(rows[key], name)), [], key);
  assert.equal(rows.a_1.turn_id, 'turn_1');
});

test('team_status and team_pinned are stored and summarized only when valid, and a generic patch cannot set them', () => {
  const { sessions, open } = openStore();
  const id = sessions.createSession({ title: 'Team room' }).id;
  const plain = sessions.createSession({ title: 'Ordinary' }).id;
  for (const key of ['team_status', 'team_pinned']) {
    assert.equal(Object.hasOwn(sessions.getSession(id), key) || Object.hasOwn(sessions.getSessionSummary(id), key), false, `a new chat has no ${key}`);
  }
  sessions.updateSession(id, { title: 'Renamed', team_status: 'resolved', team_pinned: true });
  assert.deepEqual([sessions.getSession(id).title, Object.hasOwn(sessions.getSession(id), 'team_status'), Object.hasOwn(sessions.getSession(id), 'team_pinned')], ['Renamed', false, false]);
  // The dedicated writer is Phase 7's; the record seam it will use is the store's own.
  sessions._updateSessionRecord(id, { team_status: 'needs_review', team_pinned: true }, { bumpUpdatedAt: false });
  assert.deepEqual([sessions.getSession(id).team_status, sessions.getSession(id).team_pinned], ['needs_review', true]);
  assert.deepEqual([sessions.getSessionSummary(id).team_status, sessions.getSessionSummary(id).team_pinned], ['needs_review', true]);
  sessions._updateSessionRecord(id, { team_status: 'bogus', team_pinned: 'yes' }, { bumpUpdatedAt: false });
  assert.equal(Object.hasOwn(sessions.getSession(id), 'team_status') || Object.hasOwn(sessions.getSession(id), 'team_pinned'), false);
  sessions._updateSessionRecord(id, { team_status: 'active', team_pinned: false }, { bumpUpdatedAt: false });
  sessions.flushSession(id);
  sessions.dispose();
  const reopened = open();
  assert.deepEqual([reopened.getSession(id).team_status, reopened.getSession(id).team_pinned], ['active', false]);
  assert.deepEqual([reopened.getSessionSummary(id).team_status, reopened.getSessionSummary(id).team_pinned], ['active', false]);
  assert.equal(Object.hasOwn(reopened.getSessionSummary(plain), 'team_status') || Object.hasOwn(reopened.getSessionSummary(plain), 'team_pinned'), false);
  assert.equal(Object.hasOwn(buildSessionSummary({ ...reopened.getSession(plain), team_status: 'nope', team_pinned: 1 }), 'team_status'), false);
});

test('the team host snapshot projects the team fields on a team_message row only', () => {
  const row = normalizeMessageFields(teamRow({ mentions: [BOB], refs: [{ kind: 'conversation', session_id: 'sess_abc' }], reactions: { '\u{1F44D}': [BOB] },
    edits: [{ text: 'v1', edited_at: AT }], edited_at: AT2, reply_count: 1, last_reply_at: AT2 }));
  const projected = projectMessage({ ...row, turn_id: 'turn_leak' });
  assert.equal(projected.kind, 'team_message');
  assert.deepEqual(TEAM_KEYS.map((key) => projected[key]), TEAM_KEYS.map((key) => row[key]));
  assert.deepEqual(projected.author, author());
  assert.equal(Object.hasOwn(projected, 'turn_id'), false, 'a team message never carries a turn id');
  const deleted = projectMessage({ ...row, deleted: { by: ALICE, at: AT2 }, content: 'leak', reactions: { '\u{1F44D}': [BOB] } });
  assert.deepEqual([deleted.content, deleted.reactions, deleted.refs, deleted.deleted], ['', {}, [], { by: ALICE, at: AT2 }]);
  const forged = projectMessage({ id: 'a', role: 'assistant', kind: 'team_message', content: 'x', mentions: [BOB], author: author() });
  assert.deepEqual([forged.kind, TEAM_KEYS.filter((key) => Object.hasOwn(forged, key)), Object.hasOwn(forged, 'author')], ['team_message_rejected', [], false]);
  const ordinary = projectMessage({ id: 'u', role: 'user', kind: '', content: 'x', reply_count: 4, mentions: [BOB] });
  assert.deepEqual(TEAM_KEYS.filter((key) => Object.hasOwn(ordinary, key)), []);
});

/* ------------------------------------------------------------------ the release-compat fixtures (tests/release-compat/test_session_store_compat.js pins the rest) */

function openFixture(name) {
  const root = createTrackedTempDir(`jenny-team-message-${name}-`);
  fs.cpSync(path.join(__dirname, 'release-compat', 'fixtures', name, 'sessions'), path.join(root, 'sessions'), { recursive: true });
  return new ElectronSessionStore(path.join(root, 'sessions.json'), { sessionJournal: true });
}

test('the v31 fixture loads its journaled team_message row and its chat status and pin; no other chat has them', () => {
  const store = openFixture('userdata-v31-current');
  assert.equal(store.hasPendingMigrations(), false);
  const second = store.getSession('sess_v23_second');
  const row = second.messages[2];
  assert.deepEqual([row.id, row.kind, row.mentions, row.refs, row.reactions, row.edited_at, row.edits, row.deleted, row.reply_count, row.last_reply_at, Object.hasOwn(row, 'turn_id')],
    ['b_team_1', 'team_message', ['member_fixture_v30_peer'], [{ kind: 'conversation', session_id: 'sess_v23_journaled' }], { '\u{1F44D}': ['member_fixture_v30_peer'] },
      '2026-10-05T12:00:19.000Z', [{ text: 'Can someone review the plan?', edited_at: '2026-10-05T12:00:19.000Z' }], null, 1, '2026-10-05T12:00:20.000Z', false]);
  assert.deepEqual(second.messages.slice(0, 2).map((message) => TEAM_KEYS.filter((key) => Object.hasOwn(message, key))), [[], []]);
  for (const [id, expected] of [['sess_v23_second', ['needs_review', true]], ['sess_v23_journaled', [undefined, undefined]]]) {
    assert.deepEqual([store.getSession(id).team_status, store.getSession(id).team_pinned, store.getSessionSummary(id).team_status, store.getSessionSummary(id).team_pinned], [...expected, ...expected], id);
  }
});

test('the v29 fixture migrates to the current schema without gaining a team message or a team status', async () => {
  const store = openFixture('userdata-v29-current');
  assert.equal(store.hasPendingMigrations(), true);
  assert.equal((await store.runPendingMigrations({ batchSize: 1 })).success, true);
  for (const id of ['sess_v23_second', 'sess_v23_journaled']) {
    const chat = store.getSession(id);
    assert.deepEqual([chat.messages.some((message) => message.kind === 'team_message'), Object.hasOwn(chat, 'team_status'), Object.hasOwn(chat, 'team_pinned'),
      Object.hasOwn(store.getSessionSummary(id), 'team_status')], [false, false, false, false], id);
  }
});

test('row 223: a regenerate or an edit keeps teammate messages posted after the turn, lifted above its prompt', () => {
  const { resolveReanchoredHistory } = require('../services/backend/session-turn-events');
  const team = (id) => ({ id, role: 'user', kind: 'team_message', content: id, author: author(BOB) });
  const messages = [{ id: 'q', role: 'user', content: 'ask' }, { id: 'a', role: 'assistant', content: 'answer' }, team('t1'),
    { id: 'r', role: 'user', kind: 'team_message_rejected', content: '' }, team('t2')];
  for (const preserveSupersededTurn of [false, true]) {
    const out = resolveReanchoredHistory({ messages, targetIndex: 0, targetId: 'q', survivingTarget: messages[0], turnEvents: [],
      preserveSupersededTurn, targetUnchanged: true });
    assert.deepEqual(out.messages.slice(0, 4).map((one) => one.id), ['t1', 'r', 't2', 'q'], `preserve ${preserveSupersededTurn}`);
  }
});
