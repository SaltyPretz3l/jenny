'use strict';
// new-test-file: parked approval records are a new store (row 186); store.test.js is past 600 lines

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { ParkedDecisionStore, ParkedDecisionStoreError, toParkedView, PARKED_DECISION_LIMITS, PARKED_STATUSES,
  upgradeDocument } = require('../../services/session-runtime/parked-decisions');
const { createRuntimeStoreIO } = require('../../services/session-runtime/store-io');

const LIFETIME = PARKED_DECISION_LIMITS.lifetimeMs;
const PROOF = { checkpoint_id: 'cp_1', effective_args_sha256: 'b'.repeat(64) };

function fixture(t, { start = 1000, ...options } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-parked-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = { at: start };
  const file = path.join(dir, 'parked-decisions.json');
  const open = extra => new ParkedDecisionStore(dir, { now: () => clock.at, ...options, ...extra });
  return { dir, file, clock, open, store: open() };
}
const fields = (patch = {}) => ({ trigger: 'away', session_id: 'session_1', project_id: 'project_1',
  work_id: 'work_1', turn_id: 'turn_1', call_id: 'call_1', tool_name: 'write_file',
  policy_decision_id: 'policy_1', decision_id: 'decision_1', visible_input_sha256: 'a'.repeat(64),
  preview: 'write notes.txt', origin: { application_turn: '', label: '' }, ...patch });
const numbered = (n, patch = {}) => fields({ work_id: `work_${n}`, call_id: `call_${n}`, ...patch });
const onDisk = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function faultIO() {
  const base = createRuntimeStoreIO();
  let fail = false;
  return { ...base, failNext: () => { fail = true; }, writeJsonAtomic(file, value) {
    if (fail) { fail = false; throw new Error('disk full'); }
    base.writeJsonAtomic(file, value);
  } };
}
function validRecord(overrides = {}) {
  return { schema_version: 2, parked_id: 'parked_x1', kind: 'tool_approval', status: 'parked', closing_as: null,
    trigger: 'away', session_id: 'session_1', work_id: 'work_x', turn_id: 'turn_1', call_id: 'call_x',
    tool_name: 'write_file', project_id: null, policy_decision_id: '', decision_id: 'decision_1',
    checkpoint_id: 'cp_1', visible_input_sha256: 'a'.repeat(64), effective_args_sha256: 'b'.repeat(64),
    preview: 'p', origin: { application_turn: 'wake', label: 'l' }, parked_at: 5, expires_at: 5 + LIFETIME,
    granted_at: null, guidance: null, ...overrides };
}

test('begin, confirm, approve and remove round trip; the file holds what get returns', t => {
  const { store, file } = fixture(t);
  assert.equal(fs.existsSync(file), false);
  const begun = store.begin(fields());
  assert.match(begun.parked_id, /^parked_[0-9a-f-]{36}$/u);
  assert.deepEqual({ ...begun, parked_id: 'x', origin: { ...begun.origin } }, validRecord({ parked_id: 'x', status: 'parking',
    work_id: 'work_1', call_id: 'call_1', project_id: 'project_1', policy_decision_id: 'policy_1', checkpoint_id: '',
    effective_args_sha256: '', preview: 'write notes.txt', origin: { application_turn: '', label: '' },
    parked_at: 1000, expires_at: 1000 + LIFETIME }));
  const confirmed = store.confirm(begun.parked_id, PROOF);
  assert.equal(confirmed.status, 'parked');
  assert.equal(confirmed.checkpoint_id, 'cp_1');
  assert.equal(confirmed.effective_args_sha256, 'b'.repeat(64));
  const approved = store.approve(begun.parked_id);
  assert.equal(approved.status, 'approved');
  assert.equal(approved.granted_at, 1000);
  assert.deepEqual(onDisk(file), { schema_version: 2, records: [store.get(begun.parked_id)] });
  assert.equal(store.remove(begun.parked_id), true);
  assert.equal(store.remove(begun.parked_id), false);
  assert.equal(store.get(begun.parked_id), null);
  assert.deepEqual(onDisk(file), { schema_version: 2, records: [] });
});

test('a reopened store sees the same records in the same order in every status', t => {
  const { store, open, clock } = fixture(t);
  const ids = [1, 2, 3, 4].map(n => { clock.at += 10; return store.begin(numbered(n, { session_id: `session_${n}` })).parked_id; });
  store.confirm(ids[1], PROOF);
  store.confirm(ids[2], PROOF);
  store.approve(ids[2]);
  store.confirm(ids[3], PROOF);
  store.close(ids[3], 'denied');
  const reopened = open();
  assert.deepEqual(reopened.list({ statuses: PARKED_STATUSES }), store.list({ statuses: PARKED_STATUSES }));
  assert.deepEqual(reopened.list({ statuses: PARKED_STATUSES }).map(r => r.status), ['parking', 'parked', 'approved', 'closing']);
  assert.deepEqual(reopened.list({ statuses: PARKED_STATUSES }).map(r => r.parked_id), ids);
});

test('compare-and-set refusals return null and leave the file bytes unchanged', t => {
  const { store, file } = fixture(t);
  const { parked_id: id } = store.begin(fields());
  const before = fs.readFileSync(file);
  assert.equal(store.approve(id), null);
  assert.equal(store.revert(id), null);
  assert.equal(store.confirm('parked_missing', PROOF), null);
  assert.equal(store.approve('parked_missing'), null);
  assert.equal(store.revert('parked_missing'), null);
  assert.equal(store.close('parked_missing', 'denied'), null);
  assert.deepEqual(fs.readFileSync(file), before);
  store.confirm(id, PROOF);
  const confirmedBytes = fs.readFileSync(file);
  assert.equal(store.confirm(id, PROOF), null);
  assert.equal(store.revert(id), null);
  store.close(id, 'denied');
  const closedBytes = fs.readFileSync(file);
  assert.equal(store.approve(id), null);
  assert.equal(store.confirm(id, PROOF), null);
  assert.equal(store.close(id, 'expired'), null);
  assert.deepEqual(fs.readFileSync(file), closedBytes);
  assert.notDeepEqual(before, confirmedBytes);
  assert.throws(() => store.confirm(id, { checkpoint_id: '', effective_args_sha256: 'b'.repeat(64) }), { code: 'invalid' });
  assert.throws(() => store.confirm(id, { ...PROOF, extra: 1 }), { code: 'invalid' });
  assert.throws(() => store.close(id, 'bogus'), { code: 'invalid' });
  assert.throws(() => store.approve(7), { code: 'invalid' });
});

test('an expired record is never approved, is listed by expired(), and closing records are skipped', t => {
  const { store, clock } = fixture(t);
  const { parked_id: id } = store.begin(fields());
  store.confirm(id, PROOF);
  clock.at = 1000 + LIFETIME - 1;
  assert.deepEqual(store.expired().map(r => r.parked_id), []);
  clock.at = 1000 + LIFETIME;
  assert.equal(store.approve(id), null);
  assert.equal(store.get(id).status, 'parked');
  assert.deepEqual(store.expired().map(r => r.parked_id), [id]);
  assert.deepEqual(store.expired(1000 + LIFETIME - 1), []);
  store.close(id, 'expired');
  assert.deepEqual(store.expired(), []);
});

test('close twice with the same reason writes once; revert restores parked and clears granted_at', t => {
  const { store, file } = fixture(t);
  const { parked_id: id } = store.begin(fields());
  store.confirm(id, PROOF);
  assert.equal(store.approve(id).granted_at, 1000);
  const reverted = store.revert(id);
  assert.equal(reverted.status, 'parked');
  assert.equal(reverted.granted_at, null);
  store.approve(id);
  const closed = store.close(id, 'denied');
  assert.deepEqual([closed.status, closed.closing_as, closed.granted_at], ['closing', 'denied', null]);
  const bytes = fs.readFileSync(file);
  const mtime = fs.statSync(file).mtimeMs;
  assert.deepEqual(store.close(id, 'denied'), closed);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  assert.equal(store.close(id, 'expired'), null);
  assert.throws(() => store.close(id, 'ignored'), { code: 'invalid' });
  const other = store.begin(fields({ work_id: 'work_changed', call_id: 'call_changed' }));
  assert.equal(store.close(other.parked_id, 'changed').closing_as, 'changed');
});

test('caps: total, per chat with the oldest record, and room once the oldest is closing', t => {
  const { store, clock } = fixture(t);
  const first = store.begin(numbered(1));
  const later = [];
  for (let n = 2; n <= 4; n += 1) { clock.at += 1; later.push(store.begin(numbered(n))); }
  clock.at += 1;
  // `oldest` is the oldest one still waiting: none yet, then the first, never one the owner has allowed.
  assert.throws(() => store.begin(numbered(5)), error => error.code === 'capacity' && error.scope === 'session' && error.oldest === null);
  for (const record of [first, ...later]) store.confirm(record.parked_id, PROOF);
  assert.throws(() => store.begin(numbered(5)), error => error instanceof ParkedDecisionStoreError
    && error.code === 'capacity' && error.scope === 'session' && error.oldest.parked_id === first.parked_id
    && Object.isFrozen(error.oldest));
  store.approve(first.parked_id);
  assert.throws(() => store.begin(numbered(5)), error => error.code === 'capacity' && error.oldest.parked_id === later[0].parked_id);
  assert.deepEqual(store.counts('session_1'), { total: 4, session: 4 });
  // A record on its way out (its cancel is not confirmed yet) frees its place in the chat, not in the total.
  store.close(first.parked_id, 'expired');
  assert.deepEqual(store.counts('session_1'), { total: 4, session: 3 });
  assert.equal(store.begin(numbered(5)).status, 'parking');
  assert.throws(() => store.begin(numbered(50)), error => error.code === 'capacity' && error.scope === 'session'
    && error.oldest.work_id === 'work_2');
  for (let n = 6; n <= 32; n += 1) store.begin(numbered(n, { session_id: `session_${n}` }));
  assert.equal(store.counts('session_1').total, 32);
  assert.throws(() => store.begin(numbered(40, { session_id: 'session_1' })), { code: 'capacity', scope: 'total' });
  assert.throws(() => store.begin(numbered(41, { session_id: 'session_new' })), error => error.code === 'capacity'
    && error.scope === 'total' && error.oldest === undefined);
});

test('a second record for the same work and call is a duplicate in any status', t => {
  const { store, open } = fixture(t);
  const { parked_id: id } = store.begin(fields());
  assert.throws(() => store.begin(fields({ decision_id: 'other' })), { code: 'duplicate' });
  store.close(id, 'denied');
  assert.equal(open().get(id).checkpoint_id, '');
  assert.throws(() => store.begin(fields()), { code: 'duplicate' });
  assert.equal(store.begin(fields({ call_id: 'call_2' })).status, 'parking');
  assert.equal(store.findForCall({ work_id: 'work_1', call_id: 'call_1' }).parked_id, id);
  assert.equal(store.findForCall({ work_id: 'work_1', call_id: 'nope' }), null);
});

test('begin validates every field, clips preview and label, and bounds the record', t => {
  const { store } = fixture(t);
  const good = fields();
  for (const key of Object.keys(good)) {
    const missing = { ...good };
    delete missing[key];
    assert.throws(() => store.begin(missing), { code: 'invalid' }, `missing ${key}`);
  }
  const wrong = { trigger: 'later', session_id: '', project_id: 7, work_id: 'a\nb', turn_id: 5, call_id: null,
    tool_name: 'x'.repeat(257), policy_decision_id: 3, decision_id: '', visible_input_sha256: 'A'.repeat(64),
    preview: 5, origin: { application_turn: 'other', label: '' } };
  for (const [key, value] of Object.entries(wrong)) {
    assert.throws(() => store.begin({ ...good, [key]: value }), { code: 'invalid' }, `bad ${key}`);
  }
  for (const origin of [{ application_turn: '' }, { application_turn: '', label: 1 }, { application_turn: '', label: '', x: 1 }]) {
    assert.throws(() => store.begin({ ...good, origin }), { code: 'invalid' });
  }
  assert.throws(() => store.begin({ ...good, extra: 1 }), { code: 'invalid' });
  assert.throws(() => store.begin(null), { code: 'invalid' });
  assert.throws(() => store.begin({ ...good, preview: 'bad\u0000text' }), { code: 'invalid' });
  assert.throws(() => store.begin({ ...good, visible_input_sha256: 'a'.repeat(63) }), error => error.code === 'invalid'
    && !String(error.message).includes('aaaa'));
  const clipped = store.begin({ ...good, project_id: null, policy_decision_id: '', preview: 'p'.repeat(300),
    origin: { application_turn: 'digest', label: 'l'.repeat(200) } });
  assert.equal(clipped.preview.length, 240);
  assert.equal(clipped.origin.label.length, 120);
  assert.equal(clipped.project_id, null);
  const pairs = store.begin(numbered(2, { preview: `${'p'.repeat(239)}\u{1F600}` }));
  assert.equal(pairs.preview.length, 239);
});

test('corrupt, non-object, version 0 and newer-version files make the store unavailable and untouched', t => {
  for (const content of ['{not json', '[]', '{"schema_version":1}', JSON.stringify({ schema_version: 0, records: [] }),
    JSON.stringify({ schema_version: 3, records: [] }), JSON.stringify({ schema_version: 1.5, records: [] })]) {
    const { file, open } = fixture(t);
    fs.writeFileSync(file, content);
    const store = open();
    assert.equal(store.available(), false, content);
    assert.deepEqual(store.counts('session_1'), { total: 32, session: 4 });
    assert.equal(store.get('parked_x1'), null);
    assert.equal(store.findForCall({ work_id: 'a', call_id: 'b' }), null);
    assert.deepEqual(store.list(), []);
    assert.deepEqual(store.expired(Number.MAX_SAFE_INTEGER), []);
    for (const mutate of [() => store.begin(fields()), () => store.confirm('parked_x1', PROOF), () => store.approve('parked_x1'),
      () => store.revert('parked_x1'), () => store.close('parked_x1', 'denied'), () => store.remove('parked_x1'),
      () => store.removeForSession('session_1')]) {
      assert.throws(mutate, { code: 'unavailable' });
    }
    assert.equal(fs.readFileSync(file, 'utf8'), content);
  }
  assert.throws(() => upgradeDocument({ schema_version: 0, records: [] }), /unknown_version/u);
  assert.deepEqual(upgradeDocument({ schema_version: 2, records: [] }), { schema_version: 2, records: [] });
});

test('a version 1 file is upgraded: every record gains an unset guidance and the next change writes version 2 (R5.3)', t => {
  const { file, open } = fixture(t);
  const { guidance: _unset, ...v1 } = validRecord({ schema_version: 1 });
  fs.writeFileSync(file, JSON.stringify({ schema_version: 1, records: [v1, 'junk'] }));
  const store = open();
  assert.equal(store.available(), true);
  assert.deepEqual(store.get('parked_x1'), validRecord());
  assert.equal(fs.readFileSync(file, 'utf8').includes('"schema_version":1'), true, 'reading does not rewrite');
  store.approve('parked_x1');
  assert.equal(onDisk(file).schema_version, 2);
  assert.equal(onDisk(file).records.length, 1);
});

test('a guided Deny is stored on an approved record only, bounded, and cleared by revert and close (R5.3)', t => {
  const { store, file, open } = fixture(t);
  const { parked_id: id } = store.begin(fields());
  store.confirm(id, PROOF);
  assert.throws(() => store.approve(id, { guidance: '' }), { code: 'invalid' });
  assert.throws(() => store.approve(id, { guidance: 7 }), { code: 'invalid' });
  const long = 'g'.repeat(PARKED_DECISION_LIMITS.guidanceChars + 50);
  const approved = store.approve(id, { guidance: long });
  assert.equal(approved.status, 'approved');
  assert.equal(approved.guidance.length, PARKED_DECISION_LIMITS.guidanceChars);
  assert.equal(open().get(id).guidance, approved.guidance, 'it survives a restart');
  assert.equal(store.revert(id).guidance, null);
  assert.equal(store.approve(id).guidance, null, 'a plain approve is an Allow');
  store.revert(id);
  store.approve(id, { guidance: 'Use the copy.' });
  assert.equal(store.close(id, 'denied').guidance, null);
  // A hand-edited file cannot put guidance on a record that is not approved: it is dropped on load.
  fs.writeFileSync(file, JSON.stringify({ schema_version: 2, records: [validRecord({ guidance: 'x' })] }));
  assert.deepEqual(open().list(), []);
});

test('invalid and duplicate records are dropped on load and the next change rewrites the file', t => {
  const { file, open } = fixture(t);
  const good = validRecord();
  fs.writeFileSync(file, JSON.stringify({ schema_version: 1, records: [validRecord({ parked_id: 'parked_bad', status: 'weird' }),
    good, validRecord({ parked_id: 'parked_x1' }), validRecord({ parked_id: 'parked_x2' }), 'junk'] }));
  const warnings = [];
  const store = open({ logger: { warn: (event, info) => warnings.push([event, info]) } });
  assert.deepEqual(store.list({ statuses: PARKED_STATUSES }).map(r => r.parked_id), ['parked_x1']);
  assert.deepEqual(warnings.map(([event, info]) => [event, info.reason]), [['parked_decisions.record_dropped', 'invalid'],
    ['parked_decisions.record_dropped', 'duplicate_id'], ['parked_decisions.record_dropped', 'duplicate_call'],
    ['parked_decisions.record_dropped', 'invalid']]);
  assert.equal(onDisk(file).records.length, 5);
  store.begin(fields());
  assert.deepEqual(onDisk(file).records.map(r => r.parked_id).filter(id => id === 'parked_bad' || id === 'parked_x2'), []);
  assert.equal(onDisk(file).records.length, 2);
});

test('more than 32 stored records keep the first 32', t => {
  const { file, open } = fixture(t);
  const records = Array.from({ length: 35 }, (_, n) => validRecord({ parked_id: `parked_${n}`, work_id: `w${n}`,
    call_id: `c${n}`, session_id: `s${n}` }));
  fs.writeFileSync(file, JSON.stringify({ schema_version: 1, records }));
  const store = open();
  assert.equal(store.counts('s0').total, 32);
  assert.equal(store.get('parked_32'), null);
});

test('a failed write rolls back, throws write_failed and leaves the store usable', t => {
  const io = faultIO();
  const { store, file } = fixture(t, { io });
  const kept = store.begin(fields());
  store.confirm(kept.parked_id, PROOF);
  const before = store.counts('session_1');
  const bytes = fs.readFileSync(file);
  for (const attempt of [() => store.begin(numbered(2)), () => store.approve(kept.parked_id),
    () => store.close(kept.parked_id, 'denied'), () => store.remove(kept.parked_id), () => store.removeForSession('session_1')]) {
    io.failNext();
    assert.throws(attempt, { code: 'write_failed' });
    assert.deepEqual(store.counts('session_1'), before);
    assert.equal(store.get(kept.parked_id).status, 'parked');
    assert.deepEqual(fs.readFileSync(file), bytes);
  }
  assert.equal(store.available(), true);
  assert.equal(store.begin(numbered(2)).status, 'parking');
});

test('toParkedView drops exactly the six private keys and returned records are frozen', t => {
  const { store } = fixture(t);
  const { parked_id: id } = store.begin(fields());
  store.confirm(id, PROOF);
  const record = store.approve(id);
  const view = toParkedView(record);
  assert.deepEqual(Object.keys(record).filter(key => !(key in view)).sort(),
    ['checkpoint_id', 'decision_id', 'effective_args_sha256', 'granted_at', 'guidance', 'visible_input_sha256']);
  assert.deepEqual(Object.keys(view).filter(key => !(key in record)), []);
  assert.equal(Object.isFrozen(view), true);
  assert.equal(Object.isFrozen(view.origin), true);
  assert.throws(() => { record.status = 'parked'; }, TypeError);
  assert.throws(() => { record.origin.label = 'x'; }, TypeError);
  assert.throws(() => { store.list({ statuses: PARKED_STATUSES })[0].tool_name = 'x'; }, TypeError);
  assert.equal(store.get(id).status, 'approved');
});

test('list filters by chat and status; removeForSession deletes only that chat', t => {
  const { store, open, clock } = fixture(t);
  const a = store.begin(numbered(1, { session_id: 'chat_a' }));
  clock.at += 5;
  const b = store.begin(numbered(2, { session_id: 'chat_b' }));
  clock.at += 5;
  const c = store.begin(numbered(3, { session_id: 'chat_a' }));
  assert.deepEqual(store.list(), []);
  store.confirm(a.parked_id, PROOF);
  store.confirm(b.parked_id, PROOF);
  store.confirm(c.parked_id, PROOF);
  store.approve(c.parked_id);
  assert.deepEqual(store.list().map(r => r.parked_id), [a.parked_id, b.parked_id]);
  assert.deepEqual(store.list({ session_id: 'chat_a' }).map(r => r.parked_id), [a.parked_id]);
  assert.deepEqual(store.list({ session_id: 'chat_a', statuses: ['parked', 'approved'] }).map(r => r.parked_id),
    [a.parked_id, c.parked_id]);
  assert.throws(() => store.list({ statuses: ['nope'] }), { code: 'invalid' });
  assert.equal(store.removeForSession('chat_a'), 2);
  assert.equal(store.removeForSession('chat_a'), 0);
  assert.deepEqual(open().list({ statuses: PARKED_STATUSES }).map(r => r.parked_id), [b.parked_id]);
});
