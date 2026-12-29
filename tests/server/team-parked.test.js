'use strict';

// new-test-file: row 223 Phase 5 durable team approvals (server/team/team-parked-store.js and team-parked.js), a new
// surface with no test file.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { LIMITS, STORE_FILES } = require('../../server/team/collab-contract');
const { createApprovalReview } = require('../../server/team/approval-review');
const { createTeamParked } = require('../../server/team/team-parked');
const { MAX_ENTRIES, createTeamParkedStore } = require('../../server/team/team-parked-store');

const P = 'project_alpha';
const ALICE = 'member_alice';
const BOB = 'member_bob';
const SESSION = 'sess_one';
const T0 = Date.parse('2026-12-07T10:00:00.000Z');
const HOUR = 3_600_000;
const TIMERS = { setInterval: () => ({ unref() {} }), clearInterval() {} };
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const REFUSED = Symbol('refused');
const settle = () => new Promise((resolve) => { setImmediate(resolve); });

function tempProfile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-team-parked-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function record(n = 1, extra = {}) {
  return { approval_id: `approval_sess_one_stream_1_call${n}`, parked_id: `parked_id${n}`, session_id: SESSION, stream_id: 'stream_1',
    call_id: `call${n}`, project_id: P, prompter_member_id: ALICE, tool_name: 'write_file', target_path: 'src/a.css',
    target_sha256: 'a'.repeat(64), target_existed: true, requested_reviewer: null, review_mode: 'any_writer', state: 'parked',
    decision: null, parked_at: '2026-12-07T10:00:00.000Z', expires_at: '2026-12-08T10:00:00.000Z', ...extra };
}

// ---------------------------------------------------------------- the store

test('store: a missing file opens empty, and a record round-trips across a new instance', (t) => {
  const dir = tempProfile(t);
  const store = createTeamParkedStore({ userDataPath: dir });
  assert.equal(store.available(), false);
  assert.equal(store.put(record(1)), false, 'a store that was never opened refuses writes');
  assert.equal(store.open(), true);
  assert.equal(store.available(), true);
  assert.deepEqual(store.list(), []);
  assert.equal(store.put(record(1)), true);
  assert.equal(store.put(record(2, { session_id: 'sess_two' })), true);
  const file = path.join(dir, STORE_FILES.parked_approvals);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(doc.entries.length, 2);
  assert.equal(fs.readFileSync(file, 'utf8').includes('\r'), false);
  const again = createTeamParkedStore({ userDataPath: dir });
  assert.equal(again.open(), true);
  assert.deepEqual(again.list().map((entry) => entry.approval_id), [record(1).approval_id, record(2).approval_id]);
  assert.deepEqual(again.get(record(1).approval_id), record(1));
});

test('store: get and list answer copies, list filters by session, remove is idempotent', (t) => {
  const store = createTeamParkedStore({ userDataPath: tempProfile(t) });
  store.open();
  store.put(record(1));
  store.put(record(2, { session_id: 'sess_two' }));
  store.get(record(1).approval_id).state = 'ready_waiting_gpu';
  store.list()[0].project_id = 'project_other';
  assert.deepEqual(store.get(record(1).approval_id), record(1));
  assert.equal(store.get('missing'), null);
  assert.deepEqual(store.list({ sessionId: 'sess_two' }).map((entry) => entry.parked_id), ['parked_id2']);
  assert.equal(store.remove(record(1).approval_id), true);
  assert.equal(store.remove(record(1).approval_id), true);
  assert.equal(store.get(record(1).approval_id), null);
});

test('store: an invalid record is refused, the 33rd is refused, replacing one at 32 is allowed', (t) => {
  const store = createTeamParkedStore({ userDataPath: tempProfile(t) });
  store.open();
  assert.equal(store.put({ ...record(1), extra: true }), false);
  assert.equal(store.put(record(1, { state: 'ready_waiting_gpu' })), false, 'an answered state needs a decision');
  assert.equal(store.put(record(1, { target_sha256: null })), false, 'an existing target needs a digest');
  assert.deepEqual(store.list(), []);
  assert.equal(MAX_ENTRIES, 32);
  for (let n = 1; n <= MAX_ENTRIES; n += 1) assert.equal(store.put(record(n)), true, `record ${n}`);
  assert.equal(store.put(record(33)), false);
  assert.equal(store.list().length, 32);
  assert.equal(store.put(record(5, { requested_reviewer: null, review_mode: 'second_eyes' })), true);
  assert.equal(store.list().length, 32);
  assert.equal(store.get(record(5).approval_id).review_mode, 'second_eyes');
  assert.equal(store.list().at(-1).approval_id, record(5).approval_id, 'a replaced record becomes the newest');
});

test('store: a corrupt, wrongly shaped or duplicated file is set aside and the store opens empty', (t) => {
  const bad = [
    ['broken json', '{not json'],
    ['wrong version', JSON.stringify({ schema_version: 99, entries: [] })],
    ['invalid record', JSON.stringify({ schema_version: 1, entries: [{ approval_id: 'x' }] })],
    ['duplicate ids', JSON.stringify({ schema_version: 1, entries: [record(1), record(1)] })],
    ['extra key', JSON.stringify({ schema_version: 1, entries: [], extra: 1 })],
  ];
  for (const [name, text] of bad) {
    const dir = tempProfile(t);
    const file = path.join(dir, STORE_FILES.parked_approvals);
    fs.writeFileSync(file, text);
    const lines = [];
    const store = createTeamParkedStore({ userDataPath: dir, now: () => 1234, logger: { log: (...line) => lines.push(line) } });
    assert.equal(store.open(), true, name);
    assert.deepEqual(store.list(), [], name);
    assert.equal(fs.existsSync(file), false, name);
    const aside = fs.readdirSync(dir).filter((entry) => /\.refused-1234\.json$/u.test(entry));
    assert.equal(aside.length, 1, name);
    assert.equal(fs.readFileSync(path.join(dir, aside[0]), 'utf8'), text, name);
    assert.equal(store.put(record(1)), true, `${name}: the store is usable again`);
  }
});

test('store: createTeamParkedStore needs a profile folder', () => {
  assert.throws(() => createTeamParkedStore({}), TypeError);
  assert.throws(() => createTeamParkedStore({ userDataPath: '' }), TypeError);
});

// ---------------------------------------------------------------- the team-parked fixture

function world(t, { policy = {}, writers = 2, files = {}, eligible = true, project = P, enabled = true, prompter = ALICE, isWriter = () => true } = {}) {
  const dir = tempProfile(t);
  const state = { clock: T0, files: new Map(Object.entries(files)), eligible, calls: { eligible: 0, answer: [], close: [] },
    audit: [], rows: new Map(), published: [], cards: new Map(), onRead: () => {} };
  const read = state.policy = { ok: true, review_mode: 'any_writer', protected_paths: [], approval_ttl_ms: LIMITS.APPROVAL_TTL_DEFAULT_MS, ...policy };
  const approvals = {
    projectOf: () => project,
    prompterFor: () => prompter,
    append(entry) { state.audit.push(entry); return { ok: true, seq: state.audit.length }; },
    log: () => [],
  };
  const review = createApprovalReview({ settings: { policyOf: () => read }, writersOf: () => writers, projectOf: () => project,
    backend: () => ({ hostRootBoundary: true }), clock: () => state.clock });
  const service = {
    attachParkedApprovals: () => () => {},
    async answerParkedApproval(_host, args) {
      state.calls.answer.push(args);
      if (state.failAnswer) return { ok: false };
      state.rows.get(args.parked_id).status = 'closing';
      return { ok: true };
    },
    async closeParked(_host, row, closingAs) { state.calls.close.push([row.parked_id, closingAs]); state.rows.get(row.parked_id).status = 'closing'; },
  };
  const parked = createTeamParked({
    userDataPath: dir, review, approvals, service, timers: TIMERS, clock: () => state.clock, enabled, isWriter,
    cardDigest: (approvalId) => state.cards.get(approvalId) ?? null,
    folders: { readListed: async (_project, relative) => {
      state.onRead();
      const bytes = state.files.get(relative);
      if (bytes === REFUSED) return { ok: false, reason: 'download_changed' }; // there, but the confined read refuses it
      return bytes === undefined ? { ok: false, absent: true } : { ok: true, size: bytes.length, bytes };
    } },
    pool: () => ({ turnRoute: { eligible: () => { state.calls.eligible += 1; return state.eligible; } } }),
    publish: (type, payload) => state.published.push([type, payload]),
  });
  const host = { sessionTurnActors: { seedResumeCaller: (...args) => { state.seeded = args; return () => { state.seeded = 'taken back'; }; } }, parkedDecisions: {
    get: (id) => state.rows.get(id) ?? null,
    list: ({ statuses }) => [...state.rows.values()].filter((row) => statuses.includes(row.status)),
  } };
  const detachers = parked.attach(host);
  t.after(() => detachers.forEach((detach) => detach()));
  const store = createTeamParkedStore({ userDataPath: dir });
  const meta = (n = 1) => { store.open(); return store.get(record(n).approval_id); };

  // The live card of call `n` opens: its file's digest is taken now (project-changes-track.js `cardOpened`).
  function openCard(n = 1, target = 'src/a.css') {
    const bytes = state.files.get(target);
    state.cards.set(record(n).approval_id, Promise.resolve(bytes === REFUSED ? { ok: false, path: target }
      : { ok: true, path: target, existed: bytes !== undefined, sha256: bytes === undefined ? null : sha(bytes) }));
  }
  // Row 186's wait for call `n` exists and the backend reports it parked; resolves once the record is written. The card
  // opened just before, unless the test opened it itself or asks for none.
  async function park(n = 1, { toolName = 'write_file', toolInput = { path: 'src/a.css' }, parkedAtMs = state.clock,
    expiresInMs = 7 * 24 * HOUR, card = true } = {}) {
    if (card && !state.cards.has(record(n).approval_id)) openCard(n, toolInput.path);
    const row = { parked_id: `parked_id${n}`, session_id: SESSION, turn_id: `turn${n}`, call_id: `call${n}`, tool_name: toolName, status: 'parked',
      preview: `write ${n}`, parked_at: parkedAtMs, expires_at: parkedAtMs + expiresInMs };
    state.rows.set(row.parked_id, row);
    parked.onParked({ approvalId: record(n).approval_id, streamId: 'stream_1', parked: row, toolInput });
    await settle();
    return row;
  }
  const command = (n = 1, params = {}) => ({ session_id: SESSION, params: { approval_id: record(n).approval_id,
    decision_revision: `parked_id${n}`, stream_id: 'stream_1', approved: true, ...params } });
  const answer = (n, params, memberId = BOB) => parked.answer({ command: command(n, params), memberId, recheck: () => null });
  const kinds = () => state.audit.map((entry) => entry.kind);
  return { state, parked, store, openCard, park, command, answer, meta, kinds, host, dir };
}

const reasonOf = (value) => value?.error?.reason ?? null;

// ---------------------------------------------------------------- park capture

test('onParked writes the record with the SHA-256 of the bytes read', async (t) => {
  const bytes = Buffer.from('body { color: red; }\n');
  const w = world(t, { files: { 'src/a.css': bytes }, policy: { review_mode: 'second_eyes' } });
  await w.park(1);
  assert.deepEqual(w.meta(1), record(1, { target_sha256: sha(bytes), review_mode: 'second_eyes',
    parked_at: '2026-12-07T10:00:00.000Z', expires_at: '2026-12-14T10:00:00.000Z' }));
  assert.ok(w.state.published.some(([type, payload]) => type === 'session_changed' && payload.session_id === SESSION));
});

test('onParked: a missing file is recorded as absent, a non-write tool has no target', async (t) => {
  const w = world(t);
  await w.park(1);
  assert.deepEqual([w.meta(1).target_path, w.meta(1).target_existed, w.meta(1).target_sha256], ['src/a.css', false, null]);
  await w.park(2, { toolName: 'read_file', toolInput: { path: 'src/a.css' } });
  assert.deepEqual([w.meta(2).target_path, w.meta(2).target_existed, w.meta(2).target_sha256], [null, null, null]);
});

test('onParked: the wait ends at the earlier of row 186 expiry and the project limit', async (t) => {
  const short = world(t, { policy: { approval_ttl_ms: 10 * 60_000 } });
  await short.park(1);
  assert.equal(short.meta(1).expires_at, '2026-12-07T10:10:00.000Z');
  const capped = world(t, { policy: { approval_ttl_ms: 7 * 24 * HOUR } });
  await capped.park(1, { expiresInMs: HOUR });
  assert.equal(capped.meta(1).expires_at, '2026-12-07T11:00:00.000Z');
});

test('onParked writes no record for a conversation in no project or with no known prompter', async (t) => {
  const outside = world(t, { project: null });
  await outside.park(1);
  assert.equal(outside.meta(1), null);
  const unknown = world(t, { prompter: null });
  await unknown.park(1);
  assert.equal(unknown.meta(1), null);
});

// JB-441 (a): a teammate's edit while the card was live is a changed file, not the file the card was about.
test('onParked keeps the digest of when the live card opened, and writes no record for a file with none', async (t) => {
  const w = world(t, { files: { 'src/a.css': Buffer.from('as read') } });
  w.openCard(1);
  w.state.files.set('src/a.css', Buffer.from('a teammate wrote this'));
  await w.park(1);
  assert.equal(w.meta(1).target_sha256, sha('as read'));
  assert.equal(reasonOf(await w.answer(1, {})), 'team_approval_target_changed');
  assert.deepEqual(w.state.calls.answer, []);
  await w.park(2, { card: false });
  assert.equal(w.meta(2), null, 'no digest: the sweep closes the wait');
  w.openCard(3, 'src/other.css');
  await w.park(3);
  assert.equal(w.meta(3), null, 'a digest of another file is none');
  await w.park(4, { card: false, toolName: 'read_file' });
  assert.notEqual(w.meta(4), null, 'a call that writes no file needs none');
});

// ---------------------------------------------------------------- mayPark

test('mayPark: only a conversation in a project, with a comparable write path, while enabled', (t) => {
  const w = world(t);
  const port = w.host.teamParking;
  assert.equal(port.graceMs, LIMITS.PARK_GRACE_MS);
  assert.equal(port.mayPark({ sessionId: SESSION, toolName: 'write_file', input: { path: 'src/a.css' } }), true);
  assert.equal(port.mayPark({ sessionId: SESSION, toolName: 'read_file', input: {} }), true);
  assert.equal(port.mayPark({ sessionId: SESSION, toolName: 'write_file', input: { path: '../x' } }), false);
  assert.equal(port.mayPark({ sessionId: SESSION, toolName: 'edit_file', input: { path: '.git/config' } }), false);
  assert.equal(port.mayPark({ sessionId: SESSION, toolName: 'write_file', input: {} }), false);
  assert.equal(world(t, { project: null }).host.teamParking.mayPark({ sessionId: SESSION, toolName: 'read_file' }), false);
  assert.equal(world(t, { enabled: false }).host.teamParking, undefined);
});

// ---------------------------------------------------------------- answers

test('answer: an unknown, mismatched or non-parked card is stale (null)', async (t) => {
  const w = world(t, { files: { 'src/a.css': Buffer.from('x') } });
  await w.park(1);
  assert.equal(await w.parked.answer({ command: { ...w.command(2) }, memberId: BOB, recheck: () => null }), null);
  assert.equal(await w.answer(1, { decision_revision: 'parked_other' }), null);
  assert.equal(await w.answer(1, { stream_id: 'stream_9' }), null);
  assert.equal(await w.parked.answer({ command: { ...w.command(1), session_id: 'sess_two' }, memberId: BOB, recheck: () => null }), null);
  assert.deepEqual(w.state.calls.answer, []);
  assert.equal(w.parked.isParked(record(1).approval_id, SESSION), true);
  assert.equal(w.parked.isParked(record(1).approval_id, 'sess_two'), false);
});

test('answer: Deny audits denied with the guidance length in code points, closes row 186 and drops the record', async (t) => {
  const w = world(t, { files: { 'src/a.css': Buffer.from('x') } });
  await w.park(1);
  await w.park(2);
  const withGuidance = await w.answer(1, { approved: false, guidance: 'use \u{1F600}\u{1F600} tokens' });
  assert.deepEqual(withGuidance, { ok: true, state: 'denied' });
  const plain = await w.answer(2, { approved: false });
  assert.deepEqual(plain, { ok: true, state: 'denied' });
  assert.deepEqual(w.state.audit.map((entry) => [entry.kind, entry.decision, entry.detail]),
    [['approval_decided', 'denied', { guidance_chars: 13 }], ['approval_decided', 'denied', null]]);
  assert.equal(w.state.audit[0].actor_member_id, BOB);
  assert.deepEqual(w.state.calls.answer.map((call) => call.decision), ['deny', 'deny']);
  assert.equal(w.meta(1), null);
  assert.equal(w.meta(2), null);
  assert.equal(w.state.calls.eligible, 0);
});

test('answer: a prompter may Deny their own write even under Second Eyes', async (t) => {
  const w = world(t, { policy: { review_mode: 'second_eyes' } });
  await w.park(1);
  assert.deepEqual(await w.answer(1, { approved: false }, ALICE), { ok: true, state: 'denied' });
});

test('answer: an Allow of a changed file closes the wait as changed and never asks the pool', async (t) => {
  const w = world(t, { files: { 'src/a.css': Buffer.from('before') } });
  await w.park(1);
  w.state.files.set('src/a.css', Buffer.from('after'));
  const refused = await w.answer(1, {});
  assert.equal(reasonOf(refused), 'team_approval_target_changed');
  assert.deepEqual(w.kinds(), ['approval_target_changed']);
  assert.deepEqual(w.state.calls.close, [['parked_id1', 'changed']]);
  assert.equal(w.state.calls.eligible, 0);
  assert.deepEqual(w.state.calls.answer, []);
  assert.equal(w.meta(1), null);
});

test('answer: a file created or removed since the park also counts as changed', async (t) => {
  const created = world(t);
  await created.park(1);
  created.state.files.set('src/a.css', Buffer.from('now here'));
  assert.equal(reasonOf(await created.answer(1, {})), 'team_approval_target_changed');
  const removed = world(t, { files: { 'src/a.css': Buffer.from('was here') } });
  await removed.park(1);
  removed.state.files.delete('src/a.css');
  assert.equal(reasonOf(await removed.answer(1, {})), 'team_approval_target_changed');
});

test('answer: an Allow of an unchanged file with an eligible GPU audits, then resumes row 186 and drops the record', async (t) => {
  const w = world(t, { files: { 'src/a.css': Buffer.from('same') } });
  await w.park(1);
  assert.deepEqual(await w.answer(1, {}), { ok: true });
  assert.deepEqual(w.kinds(), ['approval_decided']);
  assert.equal(w.state.audit[0].decision, 'approved');
  assert.equal(w.state.calls.eligible, 1);
  assert.deepEqual(w.state.calls.answer, [{ parked_id: 'parked_id1', decision: 'approve' }]);
  assert.equal(w.meta(1), null);
});

test('answer: an Allow kept for a GPU keeps what changed in the record during the file read (JB-441)', async (t) => {
  const w = world(t, { files: { 'src/a.css': Buffer.from('same') }, eligible: false });
  await w.park(1);
  const reviewer = { member_id: BOB, by: ALICE, at: '2026-12-07T10:00:00.000Z', note: 'please look' };
  w.state.onRead = () => { w.parked.tagParked({ sessionId: SESSION, approvalId: record(1).approval_id, reviewer }); };
  assert.deepEqual(await w.answer(1, {}), { ok: true, state: 'ready_waiting_gpu' });
  assert.deepEqual(w.meta(1).requested_reviewer, reviewer);
});

test('answer: an Allow with no eligible GPU keeps the decision as ready_waiting_gpu and resumes nothing', async (t) => {
  const w = world(t, { files: { 'src/a.css': Buffer.from('same') }, eligible: false });
  await w.park(1);
  assert.deepEqual(await w.answer(1, {}), { ok: true, state: 'ready_waiting_gpu' });
  assert.deepEqual(w.kinds(), ['approval_decided']);
  assert.deepEqual(w.state.calls.answer, []);
  const kept = w.meta(1);
  assert.equal(kept.state, 'ready_waiting_gpu');
  assert.deepEqual(kept.decision, { verdict: 'allow', by: BOB, at: '2026-12-07T10:00:00.000Z', guidance_present: false });
  const [shown] = w.parked.listFor(SESSION);
  assert.equal(shown.state, 'ready_waiting_gpu');
  assert.deepEqual(shown.decision, { verdict: 'allow', by: BOB, at: '2026-12-07T10:00:00.000Z' });
  assert.equal(shown.decision_revision, 'parked_id1');
  assert.equal(shown.target_path, 'src/a.css');
  // A kept Allow is resumed with Resume now, never allowed again; it can still be denied (withdrawn).
  assert.equal(reasonOf(await w.answer(1, {})), 'team_approval_not_waiting');
  assert.deepEqual(await w.answer(1, { approved: false }, ALICE), { ok: true, state: 'denied' });
  assert.deepEqual(w.state.calls.answer, [{ parked_id: 'parked_id1', decision: 'deny' }]);
  assert.deepEqual(w.kinds(), ['approval_decided', 'approval_decided']);
});

test('answer: Always, plan decisions and feedback are not accepted on a parked card', async (t) => {
  const w = world(t);
  await w.park(1);
  for (const extra of [{ always: true }, { plan_decision: 'approve' }, { feedback: 'no' }]) {
    assert.equal(reasonOf(await w.answer(1, extra)), 'invalid_command_parameters', JSON.stringify(extra));
  }
  assert.deepEqual(w.kinds(), []);
});

test('answer: Second Eyes refuses the prompter own Allow and audits nothing', async (t) => {
  const w = world(t, { policy: { review_mode: 'second_eyes' }, files: { 'src/a.css': Buffer.from('same') } });
  await w.park(1);
  assert.equal(reasonOf(await w.answer(1, {}, ALICE)), 'team_second_eyes_self_approval');
  assert.deepEqual(w.state.audit, []);
  assert.deepEqual(w.state.calls.answer, []);
  assert.equal(w.state.calls.eligible, 0);
  assert.notEqual(w.meta(1), null);
  const alone = world(t, { policy: { review_mode: 'second_eyes' }, writers: 1 });
  await alone.park(1);
  assert.equal(reasonOf(await alone.answer(1, {}, ALICE)), 'team_second_eyes_single_writer');
  // A different member's Allow passes the same checks.
  assert.deepEqual(await w.answer(1, {}, BOB), { ok: true });
});

test('answer: a wait past its expiry audits approval_expired, closes row 186 as expired and answers stale', async (t) => {
  const w = world(t, { policy: { approval_ttl_ms: 10 * 60_000 } });
  await w.park(1);
  w.state.clock = T0 + 11 * 60_000;
  assert.equal(await w.answer(1, {}), null);
  assert.deepEqual(w.kinds(), ['approval_expired']);
  assert.deepEqual(w.state.calls.close, [['parked_id1', 'expired']]);
  assert.equal(w.meta(1), null);
});

// ---------------------------------------------------------------- resume

test('resume: a ready_waiting_gpu record resumes once a GPU is eligible; a parked record is not ready', async (t) => {
  const w = world(t, { files: { 'src/a.css': Buffer.from('same') }, eligible: false });
  await w.park(1);
  await w.park(2);
  const resume = (n) => w.parked.resume({ command: w.command(n), memberId: BOB, recheck: () => null });
  assert.equal(reasonOf(await resume(2)), 'team_approval_not_ready');
  assert.equal(reasonOf(await resume(3)), 'team_approval_not_ready');
  await w.answer(1, {});
  assert.equal(reasonOf(await resume(1)), 'team_approval_waiting_gpu');
  assert.deepEqual(w.state.calls.answer, []);
  assert.equal(w.meta(1).state, 'ready_waiting_gpu');
  w.state.eligible = true;
  assert.deepEqual(await resume(1), { ok: true });
  assert.deepEqual(w.state.calls.answer, [{ parked_id: 'parked_id1', decision: 'approve' }]);
  assert.equal(w.meta(1), null);
  assert.notEqual(w.meta(2), null);
});

test('resume: a file changed while waiting for a GPU closes the wait as changed', async (t) => {
  const w = world(t, { files: { 'src/a.css': Buffer.from('same') }, eligible: false });
  await w.park(1);
  await w.answer(1, {});
  w.state.files.set('src/a.css', Buffer.from('different'));
  w.state.eligible = true;
  const eligibleBefore = w.state.calls.eligible;
  assert.equal(reasonOf(await w.parked.resume({ command: w.command(1), memberId: BOB, recheck: () => null })), 'team_approval_target_changed');
  assert.equal(w.state.calls.eligible, eligibleBefore + 1, 'Resume asks the read-only probe first; no lease is ever taken');
  assert.deepEqual(w.state.calls.close, [['parked_id1', 'changed']]);
  assert.equal(w.kinds().at(-1), 'approval_target_changed');
  assert.deepEqual(w.state.calls.answer, []);
});

test('resume: a record whose row 186 wait is gone is dropped and not ready', async (t) => {
  const w = world(t, { eligible: false });
  await w.park(1);
  await w.answer(1, {});
  w.state.rows.get('parked_id1').status = 'closing';
  assert.equal(reasonOf(await w.parked.resume({ command: w.command(1), memberId: BOB, recheck: () => null })), 'team_approval_not_ready');
  assert.equal(w.meta(1), null);
});

// ---------------------------------------------------------------- tagging and listing

test('tagParked names a reviewer on an open record and listFor shows it with the summary and protected path', async (t) => {
  const w = world(t, { policy: { protected_paths: ['src'] } });
  await w.park(1);
  const reviewer = { member_id: BOB, by: ALICE, at: '2026-12-07T10:00:00.000Z', note: 'please look' };
  assert.equal(w.parked.tagParked({ approvalId: record(1).approval_id, sessionId: 'sess_two', reviewer }), false);
  assert.equal(w.parked.tagParked({ approvalId: 'missing', sessionId: SESSION, reviewer }), false);
  assert.equal(w.parked.tagParked({ approvalId: record(1).approval_id, sessionId: SESSION, reviewer }), true);
  const [shown] = w.parked.listFor(SESSION);
  assert.deepEqual(shown.requested_reviewer, reviewer);
  assert.equal(shown.summary, 'write 1');
  assert.equal(shown.protected_path, 'src');
  assert.equal(shown.prompter_member_id, ALICE);
  assert.deepEqual(w.parked.listFor('sess_two'), []);
});

// ---------------------------------------------------------------- sweep

test('sweep: an expired record is audited and closed, a live one is left alone', async (t) => {
  const w = world(t, { policy: { approval_ttl_ms: 10 * 60_000 } });
  await w.park(1);
  await w.parked.sweep();
  assert.deepEqual(w.state.calls.close, []);
  assert.notEqual(w.meta(1), null);
  w.state.clock = T0 + 10 * 60_000;
  await w.parked.sweep();
  assert.deepEqual(w.kinds(), ['approval_expired']);
  assert.deepEqual(w.state.calls.close, [['parked_id1', 'expired']]);
  assert.equal(w.meta(1), null);
});

test('sweep: a row 186 wait with no team record is closed as an orphan', async (t) => {
  const w = world(t);
  w.state.rows.set('parked_orphan', { parked_id: 'parked_orphan', session_id: SESSION, status: 'parked', parked_at: T0 - 60_000 });
  await w.park(1);
  await w.parked.sweep();
  assert.deepEqual(w.state.calls.close, [], 'a wait under two minutes old may still be getting its record');
  w.state.rows.get('parked_orphan').parked_at = T0 - 3 * 60_000;
  await w.parked.sweep();
  assert.deepEqual(w.state.calls.close, [['parked_orphan', 'expired']]);
  assert.notEqual(w.meta(1), null, 'a wait with a record is not an orphan');
});

test('sweep: no orphan is closed while a record is still being written', async (t) => {
  const w = world(t);
  const row = { parked_id: 'parked_id1', session_id: SESSION, call_id: 'call1', tool_name: 'write_file', status: 'parked',
    parked_at: T0, expires_at: T0 + HOUR };
  w.state.rows.set(row.parked_id, row);
  w.openCard(1);
  w.parked.onParked({ approvalId: record(1).approval_id, streamId: 'stream_1', parked: row, toolInput: { path: 'src/a.css' } });
  await w.parked.sweep();
  assert.deepEqual(w.state.calls.close, []);
  await settle();
  assert.notEqual(w.meta(1), null);
});

test('sweep: a record whose row 186 wait is gone is dropped without closing anything', async (t) => {
  const w = world(t);
  await w.park(1);
  await w.park(2);
  w.state.rows.delete('parked_id1');
  w.state.rows.get('parked_id2').status = 'closing';
  await w.parked.sweep();
  assert.equal(w.meta(1), null);
  assert.equal(w.meta(2), null);
  assert.deepEqual(w.state.calls.close, []);
  assert.deepEqual(w.state.audit, []);
});

// ---------------------------------------------------------------- final review fixes

test('two answers at once: the second is stale and only one decision is audited', async (t) => {
  const w = world(t, { files: { 'src/a.css': Buffer.from('same') } });
  await w.park(1);
  const [first, second] = await Promise.all([w.answer(1, {}), w.answer(1, { approved: false }, ALICE)]);
  assert.deepEqual(first, { ok: true });
  assert.equal(reasonOf(second), 'decision_stale');
  assert.deepEqual(w.kinds(), ['approval_decided']);
});

test('an audited Allow that row 186 cannot apply is followed by approval_not_applied', async (t) => {
  const w = world(t, { files: { 'src/a.css': Buffer.from('same') } });
  await w.park(1);
  w.state.failAnswer = true;
  assert.equal(reasonOf(await w.answer(1, {})), 'decision_stale');
  assert.deepEqual(w.kinds(), ['approval_decided', 'approval_not_applied']);
  assert.equal(w.state.audit[1].detail.ref_seq, 1);
  assert.equal(w.state.seeded, 'taken back', 'the turn did not resume, so its caller is not left for a later one (JB-595)');
});

test('Resume now re-checks the role of the member who allowed it: one no longer a writer sends the card back to waiting', async (t) => {
  let writer = true;
  const w = world(t, { files: { 'src/a.css': Buffer.from('same') }, eligible: false, isWriter: () => writer });
  await w.park(1);
  await w.answer(1, {});
  writer = false;
  w.state.eligible = true;
  assert.equal(reasonOf(await w.parked.resume({ command: w.command(1), memberId: ALICE, recheck: () => null })), 'team_approval_not_ready');
  assert.deepEqual(w.state.calls.answer, []);
  assert.deepEqual([w.meta(1).state, w.meta(1).decision], ['parked', null]);
});

// JB-441 (b): the file read takes time; the giver's role and the policy are asked again after it.
test('Resume now: an Allow whose giver lost the role during the file read goes back to waiting', async (t) => {
  let writer = true;
  const w = world(t, { files: { 'src/a.css': Buffer.from('same') }, eligible: false, isWriter: () => writer });
  await w.park(1);
  await w.answer(1, {});
  Object.assign(w.state, { eligible: true, onRead: () => { writer = false; } });
  assert.equal(reasonOf(await w.parked.resume({ command: w.command(1), memberId: ALICE, recheck: () => null })), 'team_approval_not_ready');
  assert.deepEqual([w.state.calls.answer, w.meta(1).state, w.meta(1).decision], [[], 'parked', null]);
  writer = true;
  assert.notEqual(reasonOf(await w.answer(1, {})), null, 'the role goes again during this read');
  assert.deepEqual([w.state.calls.answer, w.kinds()], [[], ['approval_decided']], 'an Allow by one who is no writer is not audited');
});

test('a review policy tightened during the file read refuses the Allow and the resume', async (t) => {
  const w = world(t, { files: { 'src/a.css': Buffer.from('same') }, eligible: false });
  await w.park(1);
  await w.park(2);
  await w.answer(1, {}, ALICE);
  Object.assign(w.state, { eligible: true, onRead: () => { w.state.policy.review_mode = 'second_eyes'; } });
  assert.equal(reasonOf(await w.parked.resume({ command: w.command(1), memberId: BOB, recheck: () => null })), 'team_second_eyes_self_approval');
  assert.equal(w.meta(1).state, 'parked', 'the forbidden Allow is dropped (JB-526)');
  w.state.policy.review_mode = 'any_writer';
  assert.equal(reasonOf(await w.answer(2, {}, ALICE)), 'team_second_eyes_self_approval');
  assert.deepEqual([w.state.calls.answer, w.kinds()], [[], ['approval_decided']], 'only the first Allow is in the audit');
  Object.assign(w.state, { eligible: false, onRead: () => {} });
  await w.answer(2, {}, ALICE); // kept for a GPU under any_writer, then the policy forbids it: a peer may answer (JB-526)
  w.state.eligible = true;
  w.state.policy.review_mode = 'second_eyes';
  assert.deepEqual([await w.answer(2, {}, BOB), w.state.seeded], [{ ok: true }, [SESSION, ALICE, 'turn2']], 'and the resumed turn is the prompter\'s');
});

test('a target the confined read refuses (a hard link, a link) is never resumed: no record at park, changed at resume', async (t) => {
  const w = world(t, { files: { 'src/a.css': REFUSED } });
  await w.park(1);
  assert.equal(w.meta(1), null, 'no record: the sweep closes the wait');
  const v = world(t, { files: { 'src/a.css': Buffer.from('same') } });
  await v.park(1);
  v.state.files.set('src/a.css', REFUSED);
  assert.equal(reasonOf(await v.answer(1, {})), 'team_approval_target_changed');
  assert.deepEqual(v.state.calls.answer, []);
});

test('waiting cards carry text the client accepts: a summary loses its control characters; a target it cannot show is not parked', async (t) => {
  const w = world(t);
  const row = await w.park(1);
  row.preview = 'write\nsrc/a.css\u0007';
  assert.equal(w.parked.listFor(SESSION)[0].summary, 'write src/a.css ');
  assert.equal(w.host.teamParking.mayPark({ sessionId: SESSION, toolName: 'write_file', input: { path: 'src/a.css' } }), true);
  assert.equal(w.host.teamParking.mayPark({ sessionId: SESSION, toolName: 'write_file', input: { path: `src/${'a'.repeat(1100)}.css` } }), false);
});
