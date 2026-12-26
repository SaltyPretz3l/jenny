'use strict';

// new-test-file: row 223's frozen store validators for the project brain, the project policy and the side-threads
// (server/team/collab-schemas.js), a new surface; the work stores (snapshots, runner, queue entry, parked approval)
// are in team-collab-schemas-work.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const contract = require('../../server/team/collab-contract');
const schemas = require('../../server/team/collab-schemas');

const { LIMITS } = contract;
const PROJECT = 'project_alpha';
const SESSION = 'sess_abc123';
const MEMBER = 'member_alice';
const OTHER = 'member_bob';
const T1 = '2026-12-07T10:00:00.000Z';
const T2 = '2026-12-07T11:00:00.000Z';
const id = (prefix, n) => schemas.newCollabId(prefix, 1_800_000_000_000 + n, () => crypto.randomBytes(10));
const refused = (result, reason) => {
  assert.equal(result.ok, false);
  if (reason) assert.equal(result.reason, reason);
  return result;
};

test('newCollabId makes prefix plus 26 Crockford characters that sort by time, and refuses other prefixes', () => {
  const bytes = Buffer.alloc(10, 7);
  const first = schemas.newCollabId('dec_', 1000, () => bytes);
  const later = schemas.newCollabId('dec_', 2000, () => bytes);
  assert.match(first, /^dec_[0-9A-HJKMNP-TV-Z]{26}$/u);
  assert.ok(first < later);
  for (const prefix of ['dec_', 'thr_', 'snap_', 'pre_', 'run_', 'q_', 'sug_']) {
    assert.match(schemas.newCollabId(prefix, 5, () => bytes), new RegExp(`^${prefix}[0-9A-HJKMNP-TV-Z]{26}$`, 'u'));
  }
  assert.throws(() => schemas.newCollabId('msg_', 5, () => bytes), TypeError);
  assert.throws(() => schemas.newCollabId('dec_', 5, () => Buffer.alloc(9)), TypeError);
});

// ---- brain ----

const decision = (n = 1, extra = {}) => ({
  id: id('dec_', n), title: `Decision ${n}`, body: 'Because.', created_by: MEMBER, created_at: T1, updated_at: T2,
  source_ref: null, archived: false, ...extra,
});
const brain = () => ({
  ...schemas.emptyBrainDoc(PROJECT),
  decisions: [decision(1), decision(2, { source_ref: { kind: 'turn', session_id: SESSION, message_id: 'turn_1-a' } }),
    decision(3, { source_ref: { kind: 'message', channel_id: 'chan_team', message_id: `msg_${'0'.repeat(26)}` } })],
});

test('an empty brain and a filled brain validate', () => {
  assert.deepEqual(schemas.validateBrainDoc(schemas.emptyBrainDoc(PROJECT), PROJECT), { ok: true });
  assert.deepEqual(schemas.validateBrainDoc(brain(), PROJECT), { ok: true });
  const doc = brain();
  doc.brief = { text: 'Line one\n\tline two\r\n', updated_by: OTHER, updated_at: T2, rev: 3, include_jenny_md: true };
  doc.rev = 3;
  assert.deepEqual(schemas.validateBrainDoc(doc, PROJECT), { ok: true });
  assert.equal(schemas.emptyBrainDoc(PROJECT).brief.include_jenny_md, false);
});

test('a brain refuses a wrong version as schema, and a wrong shape as malformed', () => {
  const doc = brain();
  doc.schema_version = 2;
  assert.deepEqual(schemas.validateBrainDoc(doc, PROJECT), { ok: false, reason: 'unsupported_schema', schema: true });
  doc.schema_version = '1';
  assert.equal(schemas.validateBrainDoc(doc, PROJECT).schema, false);
  assert.equal(refused(schemas.validateBrainDoc(null, PROJECT)).reason, 'not_object');
  assert.equal(refused(schemas.validateBrainDoc([], PROJECT)).reason, 'not_object');
});

test('a brain is a closed record and belongs to its project', () => {
  for (const mutate of [
    (d) => { d.extra = 1; },
    (d) => { delete d.rev; },
    (d) => { d.project_id = 'project_other'; },
    (d) => { d.rev = -1; },
    (d) => { d.brief.extra = 1; },
    (d) => { d.brief.include_jenny_md = 'yes'; },
    (d) => { d.brief.updated_by = 'alice'; },
    (d) => { d.brief.updated_by = MEMBER; },
    (d) => { d.brief.rev = 1.5; },
    (d) => { d.decisions[0].extra = 1; },
    (d) => { d.decisions[0].id = 'dec_short'; },
    (d) => { d.decisions[0].id = d.decisions[1].id; },
    (d) => { d.decisions[0].title = ''; },
    (d) => { d.decisions[0].title = 'two\nlines'; },
    (d) => { d.decisions[0].title = '   '; },
    (d) => { d.decisions[0].created_by = 'nobody'; },
    (d) => { d.decisions[0].created_at = '2026-12-07'; },
    (d) => { d.decisions[0].updated_at = '2026-12-07T09:00:00.000Z'; },
    (d) => { d.decisions[0].archived = 0; },
    (d) => { d.decisions[0].source_ref = {}; },
    (d) => { d.decisions[1].source_ref.session_id = 'conv_1'; },
    (d) => { d.decisions[1].source_ref.message_id = 'a b'; },
    (d) => { d.decisions[2].source_ref.channel_id = 'chan_nope'; },
    (d) => { d.decisions[2].source_ref.message_id = 'msg_short'; },
    (d) => { d.decisions[2].source_ref.kind = 'file'; },
  ]) {
    const doc = brain();
    mutate(doc);
    refused(schemas.validateBrainDoc(doc, PROJECT), 'shape_invalid');
  }
});

test('a brain holds its text, count and byte bounds', () => {
  const at = (mutate) => { const doc = brain(); mutate(doc); return schemas.validateBrainDoc(doc, PROJECT); };
  assert.equal(at((d) => { d.brief.text = 'a'.repeat(LIMITS.BRIEF_MAX_CHARS); }).ok, true);
  assert.equal(at((d) => { d.brief.text = 'a'.repeat(LIMITS.BRIEF_MAX_CHARS + 1); }).ok, false);
  assert.equal(at((d) => { d.brief.text = '\u{1F600}'.repeat(LIMITS.BRIEF_MAX_CHARS); }).ok, true, 'code points, not units');
  assert.equal(at((d) => { d.brief.text = 'bad\u0000'; }).ok, false);
  assert.equal(at((d) => { d.brief.text = 'bad\u001b[0m'; }).ok, false);
  assert.equal(at((d) => { d.brief.text = 'lone\ud800'; }).ok, false);
  assert.equal(at((d) => { d.decisions[0].title = 'a'.repeat(LIMITS.DECISION_TITLE_MAX_CHARS); }).ok, true);
  assert.equal(at((d) => { d.decisions[0].title = 'a'.repeat(LIMITS.DECISION_TITLE_MAX_CHARS + 1); }).ok, false);
  assert.equal(at((d) => { d.decisions[0].body = ''; }).ok, true);
  assert.equal(at((d) => { d.decisions[0].body = 'a'.repeat(LIMITS.DECISION_BODY_MAX_CHARS); }).ok, true);
  assert.equal(at((d) => { d.decisions[0].body = 'a'.repeat(LIMITS.DECISION_BODY_MAX_CHARS + 1); }).ok, false);
  assert.equal(at((d) => { d.decisions[0].body = 'x\u0007'; }).ok, false);
  const many = (count) => (d) => { d.decisions = Array.from({ length: count }, (_, i) => decision(i + 10)); };
  assert.equal(at(many(LIMITS.DECISIONS_MAX)).ok, true);
  assert.equal(at(many(LIMITS.DECISIONS_MAX + 1)).ok, false);
});

test('the largest brain the limits allow fits under the file byte cap', () => {
  // The cap (BRAIN_FILE_MAX_BYTES) is the last line of defence: the text limits alone keep a valid brain under it.
  const doc = brain();
  doc.brief.text = '\u{1F600}'.repeat(LIMITS.BRIEF_MAX_CHARS);
  doc.decisions = Array.from({ length: LIMITS.DECISIONS_MAX }, (_, i) => decision(i + 1, {
    title: '\u{1F600}'.repeat(LIMITS.DECISION_TITLE_MAX_CHARS), body: '\u{1F600}'.repeat(LIMITS.DECISION_BODY_MAX_CHARS) }));
  assert.ok(Buffer.byteLength(JSON.stringify(doc)) < LIMITS.BRAIN_FILE_MAX_BYTES);
  assert.equal(schemas.validateBrainDoc(doc, PROJECT).ok, true);
});

// ---- settings ----

test('default settings validate, with pulse and execution off', () => {
  const doc = schemas.defaultSettings(PROJECT);
  assert.deepEqual(schemas.validateSettingsDoc(doc, PROJECT), { ok: true });
  assert.equal(doc.rev, 0);
  assert.equal(doc.review_mode, 'any_writer');
  assert.deepEqual(doc.protected_paths, []);
  assert.equal(doc.approval_ttl_ms, LIMITS.APPROVAL_TTL_DEFAULT_MS);
  assert.equal(doc.default_model, null);
  assert.equal(doc.pulse.enabled, false, 'the pulse is off by default');
  assert.deepEqual(doc.pulse.events, [...contract.PULSE_EVENTS]);
  assert.equal(doc.execution_mode, 'off', 'execution is off by default');
  assert.equal(doc.updated_by, null);
  assert.equal(doc.updated_at, null);
});

test('settings accept every enum value and refuse anything else', () => {
  const doc = () => ({ ...schemas.defaultSettings(PROJECT), rev: 4, updated_by: MEMBER, updated_at: T1 });
  for (const review_mode of contract.REVIEW_MODES) assert.equal(schemas.validateSettingsDoc({ ...doc(), review_mode }, PROJECT).ok, true);
  for (const execution_mode of contract.EXECUTION_MODES) {
    assert.equal(schemas.validateSettingsDoc({ ...doc(), execution_mode }, PROJECT).ok, true);
  }
  assert.equal(schemas.validateSettingsDoc({ ...doc(), review_mode: 'nobody' }, PROJECT).ok, false);
  assert.equal(schemas.validateSettingsDoc({ ...doc(), execution_mode: 'docker' }, PROJECT).ok, false);
  assert.equal(schemas.validateSettingsDoc({ ...doc(), default_model: 'llama-3 8B' }, PROJECT).ok, true);
  assert.equal(schemas.validateSettingsDoc({ ...doc(), default_model: '' }, PROJECT).ok, false);
  assert.equal(schemas.validateSettingsDoc({ ...doc(), default_model: 'm'.repeat(200) }, PROJECT).ok, true);
  assert.equal(schemas.validateSettingsDoc({ ...doc(), default_model: 'm'.repeat(201) }, PROJECT).ok, false);
  assert.equal(schemas.validateSettingsDoc({ ...doc(), default_model: 'a\nb' }, PROJECT).ok, false);
  assert.equal(schemas.validateSettingsDoc({ ...doc(), default_model: 5 }, PROJECT).ok, false);
});

test('settings hold the approval wait range, the protected paths and the pulse subset', () => {
  const base = { ...schemas.defaultSettings(PROJECT), rev: 1, updated_by: MEMBER, updated_at: T1 };
  const check = (patch) => schemas.validateSettingsDoc({ ...base, ...patch }, PROJECT);
  assert.equal(check({ approval_ttl_ms: LIMITS.APPROVAL_TTL_MIN_MS }).ok, true);
  assert.equal(check({ approval_ttl_ms: LIMITS.APPROVAL_TTL_MAX_MS }).ok, true);
  assert.equal(check({ approval_ttl_ms: LIMITS.APPROVAL_TTL_MIN_MS - 1 }).ok, false);
  assert.equal(check({ approval_ttl_ms: LIMITS.APPROVAL_TTL_MAX_MS + 1 }).ok, false);
  assert.equal(check({ approval_ttl_ms: 1.5e6 }).ok, true);
  assert.equal(check({ approval_ttl_ms: 1e6 + 0.5 }).ok, false);
  assert.equal(check({ approval_ttl_ms: '600000' }).ok, false);
  assert.equal(check({ protected_paths: ['config', 'docs/secret.md'] }).ok, true);
  assert.equal(check({ protected_paths: ['config', 'CONFIG'] }).ok, false);
  assert.equal(check({ protected_paths: ['.git'] }).ok, false);
  assert.equal(check({ protected_paths: Array.from({ length: LIMITS.PROTECTED_PATHS_MAX + 1 }, (_, i) => `d${i}`) }).ok, false);
  assert.equal(check({ pulse: { enabled: true, events: ['plan', 'approval'] } }).ok, true);
  assert.equal(check({ pulse: { enabled: true, events: [] } }).ok, true);
  assert.equal(check({ pulse: { enabled: true, events: ['plan', 'plan'] } }).ok, false);
  assert.equal(check({ pulse: { enabled: true, events: ['mood'] } }).ok, false);
  assert.equal(check({ pulse: { enabled: 1, events: [] } }).ok, false);
  assert.equal(check({ pulse: { enabled: true, events: [], extra: 1 } }).ok, false);
});

test('settings are closed, versioned, bound to their project and stamp both or neither', () => {
  const doc = schemas.defaultSettings(PROJECT);
  assert.equal(schemas.validateSettingsDoc({ ...doc, extra: 1 }, PROJECT).ok, false);
  assert.equal(schemas.validateSettingsDoc({ ...doc, project_id: 'project_x' }, PROJECT).ok, false);
  assert.equal(schemas.validateSettingsDoc({ ...doc, rev: -1 }, PROJECT).ok, false);
  assert.equal(schemas.validateSettingsDoc({ ...doc, updated_by: MEMBER }, PROJECT).ok, false);
  assert.equal(schemas.validateSettingsDoc({ ...doc, updated_at: T1 }, PROJECT).ok, false);
  assert.deepEqual(schemas.validateSettingsDoc({ ...doc, schema_version: 9 }, PROJECT),
    { ok: false, reason: 'unsupported_schema', schema: true });
  const missing = { ...doc };
  delete missing.pulse;
  assert.equal(schemas.validateSettingsDoc(missing, PROJECT).ok, false);
});

// ---- threads ----

const reply = (n = 1, extra = {}) => ({
  id: id('thr_', n), author: { kind: 'member', member_id: MEMBER }, text: `Reply ${n}`, created_at: T1, edited_at: null,
  edits: [], reactions: {}, deleted: null, ...extra,
});
const threads = () => ({
  ...schemas.emptyThreadsDoc(SESSION),
  threads: [
    { root_id: 'msg_01', root_kind: 'message', created_at: T1, reply_count: 2, last_reply_at: T2,
      replies: [reply(1), reply(2, { edited_at: T2, edits: [{ text: 'old', edited_at: T2 }], reactions: { '\u{1F44D}': [MEMBER, OTHER] } })] },
    { root_id: 'turn:abc-1', root_kind: 'turn', created_at: T1, reply_count: 1, last_reply_at: T2,
      replies: [reply(3), reply(4, { text: '', deleted: { by: MEMBER, at: T2 } })] },
  ],
});

test('an empty threads document and a filled one validate', () => {
  assert.deepEqual(schemas.validateThreadsDoc(schemas.emptyThreadsDoc(SESSION), SESSION), { ok: true });
  assert.deepEqual(schemas.validateThreadsDoc(threads(), SESSION), { ok: true });
});

test('threads are closed, versioned and bound to their conversation', () => {
  const at = (mutate) => { const doc = threads(); mutate(doc); return schemas.validateThreadsDoc(doc, SESSION); };
  assert.deepEqual(at((d) => { d.schema_version = 2; }), { ok: false, reason: 'unsupported_schema', schema: true });
  assert.equal(at((d) => { d.extra = 1; }).ok, false);
  assert.equal(at((d) => { d.session_id = 'sess_other'; }).ok, false);
  assert.equal(at((d) => { d.rev = 'x'; }).ok, false);
  assert.equal(schemas.validateThreadsDoc(threads(), 'sess_other').ok, false);
  assert.equal(schemas.validateThreadsDoc({ ...threads(), session_id: 'conv_1' }, 'conv_1').ok, false);
  assert.equal(at((d) => { d.threads[0].extra = 1; }).ok, false);
  assert.equal(at((d) => { d.threads[0].replies[0].extra = 1; }).ok, false);
  assert.equal(at((d) => { d.threads[0].root_kind = 'file'; }).ok, false);
  assert.equal(at((d) => { d.threads[0].root_id = ''; }).ok, false);
  assert.equal(at((d) => { d.threads[0].root_id = 'a b'; }).ok, false);
  assert.equal(at((d) => { d.threads[0].root_id = 'a'.repeat(513); }).ok, false);
  assert.equal(at((d) => { d.threads[0].root_id = 'approval_s_t_fn.read:0/' + 'a'.repeat(488); }).ok, true, 'as wide as an approval id');
  assert.equal(at((d) => { d.threads[1].root_id = d.threads[0].root_id; }).ok, false, 'root ids are unique');
  assert.equal(at((d) => { d.threads[0].replies[1].id = d.threads[0].replies[0].id; }).ok, false, 'reply ids are unique');
  assert.equal(at((d) => { d.threads[1].replies[0].id = d.threads[0].replies[0].id; }).ok, false, 'across threads too');
  assert.equal(at((d) => { d.threads[0].replies[0].id = 'msg_x'; }).ok, false);
  assert.equal(at((d) => { d.threads[0].replies[0].author = { kind: 'jenny', member_id: MEMBER }; }).ok, false);
  assert.equal(at((d) => { d.threads[0].replies[0].author.member_id = 'bob'; }).ok, false);
});

test('a thread count must equal its live replies and its last-reply stamp must follow', () => {
  const at = (mutate) => { const doc = threads(); mutate(doc); return schemas.validateThreadsDoc(doc, SESSION); };
  assert.equal(at((d) => { d.threads[0].reply_count = 3; }).ok, false);
  assert.equal(at((d) => { d.threads[1].reply_count = 2; }).ok, false, 'a deleted reply is not live');
  assert.equal(at((d) => { d.threads[0].last_reply_at = null; }).ok, false);
  assert.equal(at((d) => { d.threads[0].last_reply_at = 'now'; }).ok, false);
  assert.equal(at((d) => { d.threads[0].replies = []; d.threads[0].reply_count = 0; d.threads[0].last_reply_at = null; }).ok, true);
  assert.equal(at((d) => { d.threads[0].replies = []; d.threads[0].reply_count = 0; }).ok, false);
});

test('a reply holds its text, edit, reaction and delete rules', () => {
  const at = (index, patch) => {
    const doc = threads();
    doc.threads[0].replies[index] = { ...doc.threads[0].replies[index], ...patch };
    doc.threads[0].reply_count = doc.threads[0].replies.filter((item) => item.deleted === null).length;
    return schemas.validateThreadsDoc(doc, SESSION);
  };
  assert.equal(at(0, { text: '' }).ok, false, 'a live reply has text');
  assert.equal(at(0, { text: '   ' }).ok, false);
  assert.equal(at(0, { text: 'x'.repeat(LIMITS.REPLY_MAX_CHARS) }).ok, true);
  assert.equal(at(0, { text: 'x'.repeat(LIMITS.REPLY_MAX_CHARS + 1) }).ok, false);
  assert.equal(at(0, { text: 'bad\u0000' }).ok, false);
  assert.equal(at(0, { edited_at: 'later' }).ok, false);
  assert.equal(at(0, { edits: Array.from({ length: LIMITS.MESSAGE_EDITS_MAX }, () => ({ text: 'o', edited_at: T1 })) }).ok, true);
  assert.equal(at(0, { edits: Array.from({ length: LIMITS.MESSAGE_EDITS_MAX + 1 }, () => ({ text: 'o', edited_at: T1 })) }).ok, false);
  assert.equal(at(0, { edits: [{ text: 'o' }] }).ok, false);
  assert.equal(at(0, { reactions: { a: [MEMBER] } }).ok, false, 'an ASCII key is refused');
  assert.equal(at(0, { reactions: { '\u{1F44D}': [MEMBER, MEMBER] } }).ok, false);
  assert.equal(at(0, { reactions: { '\u{1F44D}': [] } }).ok, false);
  assert.equal(at(0, { deleted: { by: MEMBER } }).ok, false);
  assert.equal(at(0, { deleted: { by: MEMBER, at: T2 }, text: '' }).ok, true);
  assert.equal(at(0, { deleted: { by: MEMBER, at: T2 }, text: 'still here' }).ok, false);
  assert.equal(at(0, { deleted: { by: MEMBER, at: T2 }, text: '', edits: [{ text: 'o', edited_at: T1 }] }).ok, false);
  assert.equal(at(0, { deleted: { by: MEMBER, at: T2 }, text: '', reactions: { '\u{1F44D}': [MEMBER] } }).ok, false);
});

test('threads and replies are bounded in count', () => {
  const oneThread = (n, replies = []) => ({ root_id: `msg_${n}`, root_kind: 'message', created_at: T1,
    reply_count: replies.length, last_reply_at: replies.length > 0 ? T2 : null, replies });
  const doc = (count) => ({ ...schemas.emptyThreadsDoc(SESSION), threads: Array.from({ length: count }, (_, n) => oneThread(n)) });
  assert.equal(schemas.validateThreadsDoc(doc(LIMITS.THREADS_PER_CONVERSATION_MAX), SESSION).ok, true);
  assert.equal(schemas.validateThreadsDoc(doc(LIMITS.THREADS_PER_CONVERSATION_MAX + 1), SESSION).ok, false);
  const replies = (count) => Array.from({ length: count }, (_, n) => reply(n));
  const full = { ...schemas.emptyThreadsDoc(SESSION), threads: [oneThread(1, replies(LIMITS.REPLIES_PER_THREAD_MAX))] };
  assert.equal(schemas.validateThreadsDoc(full, SESSION).ok, true);
  const over = { ...schemas.emptyThreadsDoc(SESSION), threads: [oneThread(1, replies(LIMITS.REPLIES_PER_THREAD_MAX + 1))] };
  assert.equal(schemas.validateThreadsDoc(over, SESSION).ok, false);
});

test('a reply may carry mentions (members, each once, at most 16); a deleted one carries none; an earlier reply without them stays valid', () => {
  const at = (mutate) => { const doc = threads(); mutate(doc); return schemas.validateThreadsDoc(doc, SESSION).ok; };
  const first = (d) => d.threads[0].replies[0];
  assert.equal(at((d) => { first(d).mentions = [OTHER, MEMBER]; }), true);
  assert.equal(at((d) => { first(d).mentions = []; }), true);
  assert.equal(at(() => {}), true, 'a reply written before mentions existed');
  assert.equal(at((d) => { first(d).mentions = [OTHER, OTHER]; }), false, 'each once');
  assert.equal(at((d) => { first(d).mentions = ['jenny']; }), false, 'members only');
  assert.equal(at((d) => { first(d).mentions = 'member'; }), false);
  assert.equal(at((d) => { first(d).mentions = Array.from({ length: 17 }, (_, n) => `member_m${n}`); }), false);
  assert.equal(at((d) => { first(d).mentions = Array.from({ length: 16 }, (_, n) => `member_m${n}`); }), true);
  assert.equal(at((d) => { d.threads[1].replies[1].mentions = [OTHER]; }), false, 'a deleted reply keeps no mention');
  assert.equal(at((d) => { first(d).other = 1; }), false, 'still closed');
});
