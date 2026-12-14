'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  MAX_OPERATIONS_PER_ROOT,
  RootRunBudgetStore,
  readPortableBudgetSnapshot,
} = require('../../services/session-runtime/budgets');
const { createRuntimeStoreIO } = require('../../services/session-runtime/store');

const FINGERPRINT = 'a'.repeat(64);

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-runtime-budget-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function clock() {
  let time = Date.parse('2026-09-09T00:00:00.000Z');
  return () => new Date(time += 1000);
}

function creation(overrides = {}) {
  return {
    rootRunId: 'root_run_1',
    authorityFingerprint: FINGERPRINT,
    allowedProviderIds: ['ollama', 'openai'],
    limits: { inference_requests: 4, input_tokens: 400, output_tokens: 200 },
    ...overrides,
  };
}

function reservation(overrides = {}) {
  return {
    rootRunId: 'root_run_1',
    workId: 'work_1',
    attemptId: 'attempt_1',
    operationId: 'operation_1',
    providerId: 'ollama',
    maxima: { inference_requests: 1, input_tokens: 100, output_tokens: 50 },
    ...overrides,
  };
}

function settlement(overrides = {}) {
  return {
    rootRunId: 'root_run_1',
    workId: 'work_1',
    attemptId: 'attempt_1',
    operationId: 'operation_1',
    consumption: 'known',
    usage: { inference_requests: 1, input_tokens: 75, output_tokens: 25 },
    ...overrides,
  };
}

function ownerDirectory(root, rootRunId) {
  return path.join(root, createHash('sha256').update(rootRunId).digest('hex'));
}

function faultingIO() {
  const base = createRuntimeStoreIO();
  let failure = null;
  return {
    ...base,
    failOnce(position) { failure = position; },
    writeJsonAtomic(filePath, value) {
      if (failure === 'before') {
        failure = null;
        throw new Error('before write');
      }
      base.writeJsonAtomic(filePath, value);
      if (failure === 'after') {
        failure = null;
        throw new Error('after write');
      }
    },
  };
}

test('create is durable, exact, idempotent, and never implicit', t => {
  const root = makeRoot(t);
  const store = new RootRunBudgetStore(root, { now: clock() });

  assert.throws(() => store.get('root_run_1'), { code: 'budget_not_found' });
  const first = store.create(creation({ allowedProviderIds: ['openai', 'ollama'] }));
  assert.equal(first.created, true);
  assert.deepEqual(first.record.allowed_provider_ids, ['ollama', 'openai']);
  assert.equal(store.create(creation()).created, false);
  assert.throws(() => store.create(creation({ authorityFingerprint: 'b'.repeat(64) })),
    { code: 'budget_root_id_conflict' });
  assert.equal(store.snapshot().root_record_count, 1);
  assert.deepEqual(store.inspect('root_run_1').reservations, []);
});

test('restart sweeps stale atomic-write temp files without blocking budget use', t => {
  const root = makeRoot(t);
  const first = new RootRunBudgetStore(root, { now: clock() });
  const created = first.create(creation()).record;
  const temp = path.join(ownerDirectory(root, 'root_run_1'),
    '.runtime-deadbeefdeadbeefdeadbeef.tmp');
  fs.writeFileSync(temp, 'stale');

  const reopened = new RootRunBudgetStore(root, { now: clock() });
  assert.equal(reopened.snapshot().read_only, false);
  assert.deepEqual(reopened.get('root_run_1'), created);
  assert.equal(fs.existsSync(temp), false);
  assert.equal(reopened.reserve(reservation()).created, true);
});

test('case-distinct root IDs use distinct hash-owned directories', t => {
  const root = makeRoot(t);
  const store = new RootRunBudgetStore(root, { now: clock() });
  store.create(creation());
  store.create(creation({ rootRunId: 'ROOT_RUN_1' }));

  assert.equal(store.get('root_run_1').root_run_id, 'root_run_1');
  assert.equal(store.get('ROOT_RUN_1').root_run_id, 'ROOT_RUN_1');
  assert.notEqual(ownerDirectory(root, 'root_run_1'), ownerDirectory(root, 'ROOT_RUN_1'));
  assert.equal(fs.readdirSync(root).length, 2);
});

test('a write failure blocks the owner until exact before/after state is recovered', t => {
  const root = makeRoot(t);
  const io = faultingIO();
  const store = new RootRunBudgetStore(root, { io, now: clock() });
  io.failOnce('before');
  assert.throws(() => store.create(creation()), { code: 'budget_write_uncertain' });
  assert.equal(store.snapshot().read_only, true);
  assert.throws(() => store.reserve(reservation()), { code: 'budget_write_uncertain' });

  const recovered = store.recover();
  assert.equal(recovered.read_only, false);
  assert.equal(store.get('root_run_1').revision, 1);

  io.failOnce('before');
  assert.throws(() => store.reserve(reservation()), { code: 'budget_write_uncertain' });
  store.recover();
  assert.equal(store.inspect('root_run_1').reservation_count, 0);
  assert.equal(store.reserve(reservation()).created, true);
});

test('restart after a pre-write create crash recovers an empty unpublished directory', t => {
  const root = makeRoot(t);
  const io = faultingIO();
  const first = new RootRunBudgetStore(root, { io, now: clock() });
  io.failOnce('before');
  assert.throws(() => first.create(creation()), { code: 'budget_write_uncertain' });

  const directory = ownerDirectory(root, 'root_run_1');
  assert.deepEqual(fs.readdirSync(directory), []);
  const reopened = new RootRunBudgetStore(root, { now: clock() });
  assert.equal(reopened.snapshot().read_only, false);
  assert.equal(reopened.create(creation()).created, true);
  assert.deepEqual(fs.readdirSync(directory), ['record.json']);
});

test('recovery must persist known settlement overage before admitting any later reservation', t => {
  const root = makeRoot(t);
  const io = faultingIO();
  const store = new RootRunBudgetStore(root, { io, now: clock() });
  store.create(creation({ limits: { inference_requests: 4, input_tokens: 100, output_tokens: 200 } }));
  store.reserve(reservation({ maxima: { inference_requests: 1, input_tokens: 50, output_tokens: 50 } }));
  io.failOnce('before');
  assert.throws(() => store.settle(settlement({
    usage: { inference_requests: 1, input_tokens: 150, output_tokens: 25 },
  })), { code: 'budget_write_uncertain' });
  io.failOnce('before');
  assert.throws(() => store.recover(), { code: 'budget_recovery_failed' });
  assert.equal(store.snapshot().read_only, true);
  store.recover();
  assert.equal(store.get('root_run_1').charged.input_tokens, 150);
  assert.equal(store.get('root_run_1').over_limit, true);
  assert.throws(() => store.reserve(reservation({ operationId: 'operation_2',
    maxima: { inference_requests: 1, input_tokens: 50, output_tokens: 25 } })), { code: 'budget_exhausted' });
  assert.equal(new RootRunBudgetStore(root).get('root_run_1').charged.input_tokens, 150);
});

test('restart observes an after-write commit and conservatively charges held reservations', t => {
  const root = makeRoot(t);
  const io = faultingIO();
  const first = new RootRunBudgetStore(root, { io, now: clock() });
  first.create(creation());
  io.failOnce('after');
  assert.throws(() => first.reserve(reservation()), { code: 'budget_write_uncertain' });
  assert.equal(first.snapshot().read_only, true);

  const reopened = new RootRunBudgetStore(root, { now: clock() });
  const inspected = reopened.inspect('root_run_1');
  assert.equal(inspected.unresolved_reservation_count, 1);
  assert.deepEqual(inspected.charged,
    { inference_requests: 1, input_tokens: 100, output_tokens: 50 });
});

test('duplicate reserve and settlement are idempotent while conflicts fail closed', t => {
  const store = new RootRunBudgetStore(makeRoot(t), { now: clock() });
  store.create(creation());
  assert.equal(store.reserve(reservation()).created, true);
  assert.equal(store.reserve(reservation()).created, false);
  assert.throws(() => store.reserve(reservation({ workId: 'work_other' })),
    { code: 'budget_reservation_conflict' });
  assert.throws(() => store.reserve(reservation({
    maxima: { inference_requests: 2, input_tokens: 100, output_tokens: 50 },
  })), { code: 'budget_reservation_invalid' });

  assert.equal(store.settle(settlement()).changed, true);
  assert.equal(store.settle(settlement()).changed, false);
  assert.equal(store.reserve(reservation()).created, false);
  assert.throws(() => store.settle(settlement({
    usage: { inference_requests: 1, input_tokens: 76, output_tokens: 25 },
  })), { code: 'budget_settlement_conflict' });
});

test('unknown consumption retains the full reservation charge across restart', t => {
  const root = makeRoot(t);
  const first = new RootRunBudgetStore(root, { now: clock() });
  first.create(creation());
  first.reserve(reservation());
  first.settle(settlement({ consumption: 'unknown', usage: null }));

  const reopened = new RootRunBudgetStore(root, { now: clock() });
  const inspected = reopened.inspect('root_run_1');
  assert.equal(inspected.unresolved_reservation_count, 0);
  assert.equal(inspected.unknown_consumption_count, 1);
  assert.deepEqual(inspected.charged,
    { inference_requests: 1, input_tokens: 100, output_tokens: 50 });
});

test('provider rejection, exhausted limits, and actual overage stop later dispatch', t => {
  const store = new RootRunBudgetStore(makeRoot(t), { now: clock() });
  store.create(creation({
    allowedProviderIds: ['ollama'],
    limits: { inference_requests: 3, input_tokens: 100, output_tokens: 100 },
  }));
  assert.throws(() => store.reserve(reservation({ providerId: 'openai' })),
    { code: 'budget_provider_not_allowed' });
  store.reserve(reservation({
    maxima: { inference_requests: 1, input_tokens: 50, output_tokens: 25 },
  }));
  store.settle(settlement({
    usage: { inference_requests: 1, input_tokens: 150, output_tokens: 20 },
  }));
  const inspected = store.inspect('root_run_1');
  assert.equal(inspected.over_limit, true);
  assert.equal(inspected.charged.input_tokens, 150);
  assert.throws(() => store.reserve(reservation({
    workId: 'work_2', attemptId: 'attempt_2', operationId: 'operation_2',
    maxima: { inference_requests: 1, input_tokens: 0, output_tokens: 0 },
  })), { code: 'budget_exhausted' });

  const disabled = new RootRunBudgetStore(makeRoot(t), { now: clock() });
  disabled.create(creation({ rootRunId: 'disabled', allowedProviderIds: ['ollama'],
    limits: { inference_requests: 0, input_tokens: 0, output_tokens: 0 } }));
  assert.throws(() => disabled.reserve(reservation({ rootRunId: 'disabled' })),
    { code: 'budget_exhausted' });
});

test('settlement records aggregate actual overage above the bounded root limit', t => {
  const store = new RootRunBudgetStore(makeRoot(t), { now: clock() });
  store.create(creation({
    allowedProviderIds: ['ollama'],
    limits: { inference_requests: 2, input_tokens: 2, output_tokens: 2 },
  }));
  store.reserve(reservation({
    maxima: { inference_requests: 1, input_tokens: 1, output_tokens: 1 },
  }));
  store.reserve(reservation({
    workId: 'work_2', attemptId: 'attempt_2', operationId: 'operation_2',
    maxima: { inference_requests: 1, input_tokens: 1, output_tokens: 1 },
  }));

  store.settle(settlement({
    usage: { inference_requests: 1, input_tokens: 1_000_000_000_000, output_tokens: 1 },
  }));
  store.settle(settlement({
    workId: 'work_2', attemptId: 'attempt_2', operationId: 'operation_2',
    usage: { inference_requests: 1, input_tokens: 1_000_000_000_000, output_tokens: 1 },
  }));

  const inspected = store.inspect('root_run_1');
  assert.equal(inspected.over_limit, true);
  assert.equal(inspected.charged.input_tokens, 2_000_000_000_000);
});

test('descendant work shares the root budget without creating child budgets', t => {
  const store = new RootRunBudgetStore(makeRoot(t), { now: clock() });
  store.create(creation());
  store.reserve(reservation());
  store.reserve(reservation({
    workId: 'child_work', attemptId: 'child_attempt', operationId: 'child_operation',
  }));

  const inspected = store.inspect('root_run_1', { limit: 1 });
  assert.equal(inspected.reservation_count, 2);
  assert.equal(inspected.next_offset, 1);
  assert.deepEqual(inspected.charged,
    { inference_requests: 2, input_tokens: 200, output_tokens: 100 });
  assert.equal(store.snapshot().root_record_count, 1);
});

test('operation capacity is validated from durable data before another reservation', t => {
  const root = makeRoot(t);
  const io = createRuntimeStoreIO();
  const store = new RootRunBudgetStore(root, { io, now: clock() });
  store.create(creation({
    limits: { inference_requests: MAX_OPERATIONS_PER_ROOT + 1,
      input_tokens: MAX_OPERATIONS_PER_ROOT + 1,
      output_tokens: MAX_OPERATIONS_PER_ROOT + 1 },
  }));
  const record = clone(store.get('root_run_1'));
  record.reservations = Array.from({ length: MAX_OPERATIONS_PER_ROOT }, (_, index) => ({
    work_id: `work_${index}`,
    attempt_id: `attempt_${index}`,
    operation_id: `operation_${index}`,
    provider_id: 'ollama',
    maxima: { inference_requests: 1, input_tokens: 1, output_tokens: 1 },
    settlement: null,
  }));
  record.charged = { inference_requests: MAX_OPERATIONS_PER_ROOT,
    input_tokens: MAX_OPERATIONS_PER_ROOT, output_tokens: MAX_OPERATIONS_PER_ROOT };
  record.revision += 1;
  io.writeJsonAtomic(path.join(ownerDirectory(root, 'root_run_1'), 'record.json'), record);

  assert.throws(() => store.reserve(reservation({ operationId: 'operation_over' })),
    { code: 'budget_operation_capacity' });
});

test('future or unindexed owner data is preserved and never overwritten', t => {
  const root = makeRoot(t);
  const futureId = 'future_root';
  const directory = ownerDirectory(root, futureId);
  fs.mkdirSync(directory);
  const future = { schema_version: 2, root_run_id: futureId, future: 'preserve-me' };
  fs.writeFileSync(path.join(directory, 'record.json'), JSON.stringify(future));

  const blocked = new RootRunBudgetStore(root, { now: clock() });
  assert.equal(blocked.snapshot().read_only, true);
  assert.equal(blocked.snapshot().reason, 'budget_future_schema');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'record.json'), 'utf8')), future);

  const liveRoot = makeRoot(t);
  const live = new RootRunBudgetStore(liveRoot, { now: clock() });
  const intruder = ownerDirectory(liveRoot, 'root_run_1');
  fs.mkdirSync(intruder);
  fs.writeFileSync(path.join(intruder, 'record.json'), JSON.stringify(future));
  assert.throws(() => live.create(creation()), error => error?.code === 'budget_create_failed');
  assert.equal(live.snapshot().read_only, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(intruder, 'record.json'), 'utf8')), future);
});

test('portable export treats a missing budget root as empty and still fails closed on an unsafe root', t => {
  const userData = makeRoot(t);
  const root = path.join(userData, 'session-runtime-budgets');
  const store = new RootRunBudgetStore(root, { now: clock() });
  fs.rmSync(root, { recursive: true, force: true });
  assert.deepEqual(store.exportPortableSnapshot(), { schema_version: 1, records: [] });
  assert.deepEqual(readPortableBudgetSnapshot(root), { schema_version: 1, records: [] });
  assert.equal(store.snapshot().read_only, false);

  fs.writeFileSync(root, '');
  assert.throws(() => store.exportPortableSnapshot(), { code: 'budget_root_changed' });
  assert.throws(() => readPortableBudgetSnapshot(root), { code: 'budget_root_changed' });
  fs.rmSync(root, { force: true });
  const outside = path.join(userData, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, root, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => store.exportPortableSnapshot(), { code: 'budget_root_changed' });
  assert.throws(() => readPortableBudgetSnapshot(root), { code: 'budget_root_changed' });

  const registeredRoot = makeRoot(t);
  const registered = new RootRunBudgetStore(registeredRoot, { now: clock() });
  registered.create(creation());
  fs.rmSync(registeredRoot, { recursive: true, force: true });
  assert.throws(() => registered.exportPortableSnapshot(), { code: 'budget_root_changed' });
});

test('portable budgets reader rejects a record path replaced during its descriptor read', t => {
  const root = makeRoot(t);
  new RootRunBudgetStore(root).create(creation());
  const target = path.join(root, fs.readdirSync(root)[0], 'record.json');
  const backup = `${root}-original`;
  t.after(() => fs.rmSync(backup, { force: true }));
  const bytes = fs.readFileSync(target);
  const open = fs.openSync;
  let swapped = false;
  fs.openSync = (file, ...args) => {
    const descriptor = open(file, ...args);
    if (file === target && !swapped) {
      swapped = true;
      fs.renameSync(target, backup);
      fs.writeFileSync(target, bytes);
    }
    return descriptor;
  };
  try { assert.throws(() => readPortableBudgetSnapshot(root), /budget_record_unreadable/); }
  finally { fs.openSync = open; }
  assert.equal(swapped, true);
});

test('retire removes a settled root budget and refuses while any reservation is unsettled', t => {
  const root = makeRoot(t);
  const store = new RootRunBudgetStore(root, { now: clock() });
  store.create(creation());
  store.reserve(reservation());
  assert.throws(() => store.retire('root_run_1'), { code: 'budget_unsettled' });
  assert.equal(store.snapshot().root_record_count, 1);
  store.settle(settlement());
  assert.equal(store.retire('root_run_1'), true);
  assert.equal(store.retire('root_run_1'), false);
  assert.equal(store.snapshot().root_record_count, 0);
  const reopened = new RootRunBudgetStore(root, { now: clock() });
  assert.equal(reopened.snapshot().read_only, false);
  assert.equal(reopened.snapshot().root_record_count, 0);
});

function countRecordReads() {
  const open = fs.openSync;
  const readFile = fs.readFileSync;
  const counter = { opens: 0, readFiles: 0 };
  fs.openSync = (file, flags, ...rest) => {
    if (path.basename(String(file)) === 'record.json') counter.opens += 1;
    return open(file, flags, ...rest);
  };
  fs.readFileSync = (file, ...rest) => {
    if (path.basename(String(file)) === 'record.json') counter.readFiles += 1;
    return readFile(file, ...rest);
  };
  counter.restore = () => { fs.openSync = open; fs.readFileSync = readFile; };
  return counter;
}

test('reserve and settle rounds after startup never re-read record.json', t => {
  const root = makeRoot(t);
  new RootRunBudgetStore(root, { now: clock() }).create(creation({
    limits: { inference_requests: 100, input_tokens: 100_000, output_tokens: 100_000 },
  }));
  const counter = countRecordReads();
  t.after(() => counter.restore());
  const store = new RootRunBudgetStore(root, { now: clock() });
  const startup = counter.opens + counter.readFiles;
  assert.equal(startup, 1);
  for (let round = 0; round < 50; round += 1) {
    const ids = { workId: `work_${round}`, attemptId: `attempt_${round}`, operationId: `operation_${round}` };
    assert.equal(store.reserve(reservation(ids)).created, true);
    assert.equal(store.settle(settlement(ids)).changed, true);
  }
  assert.equal(store.get('root_run_1').reservations.length, 50);
  assert.equal(counter.opens + counter.readFiles - startup, 0);
  counter.restore();
  assert.deepEqual(new RootRunBudgetStore(root).get('root_run_1'), store.get('root_run_1'));
});

test('an out-of-band rewrite of the same size is observed by the next call', t => {
  const root = makeRoot(t);
  const io = createRuntimeStoreIO();
  const store = new RootRunBudgetStore(root, { io, now: clock() });
  store.create(creation());
  store.reserve(reservation());
  const record = clone(store.get('root_run_1'));
  const file = path.join(ownerDirectory(root, 'root_run_1'), 'record.json');
  const before = fs.statSync(file).size;
  record.updated_at = '2030-01-01T00:00:00.000Z';
  io.writeJsonAtomic(file, record);
  assert.equal(fs.statSync(file).size, before);
  assert.equal(store.get('root_run_1').updated_at, '2030-01-01T00:00:00.000Z');
});

test('without a stable file identity every call reads record.json again', t => {
  const root = makeRoot(t);
  new RootRunBudgetStore(root, { now: clock() }).create(creation());
  const stat = fs.statSync;
  fs.statSync = (file, options) => {
    const result = stat(file, options);
    return options?.bigint && path.basename(String(file)) === 'record.json'
      ? Object.assign(Object.create(Object.getPrototypeOf(result)), result, { ino: 0n }) : result;
  };
  const counter = countRecordReads();
  t.after(() => { fs.statSync = stat; counter.restore(); });
  const store = new RootRunBudgetStore(root, { now: clock() });
  store.reserve(reservation());
  store.settle(settlement());
  store.get('root_run_1');
  // Startup, then each call reads, and each write is read back: 1 + (1 + 1) * 2 + 1.
  assert.equal(counter.opens, 6);
  assert.equal(store.get('root_run_1').charged.input_tokens, 75);
});

test('a write the file stat cannot prove is read back and fails closed', t => {
  const io = faultingIO();
  const store = new RootRunBudgetStore(makeRoot(t), { io: { ...io, writeJsonAtomic() {} }, now: clock() });
  assert.throws(() => store.create(creation()), { code: 'budget_write_uncertain' });
  const live = new RootRunBudgetStore(makeRoot(t), { io, now: clock() });
  live.create(creation());
  live.io = { ...io, writeJsonAtomic() {} };
  assert.throws(() => live.reserve(reservation()), { code: 'budget_write_uncertain' });
  assert.equal(live.snapshot().read_only, true);
});

test('budget snapshots are shared frozen values that callers cannot change', t => {
  const store = new RootRunBudgetStore(makeRoot(t), { now: clock() });
  store.create(creation());
  const { record, reservation: reserved } = store.reserve(reservation());
  assert.equal(store.get('root_run_1'), record);
  for (const value of [record, record.charged, record.limits, record.reservations, reserved, reserved.maxima]) {
    assert.equal(Object.isFrozen(value), true);
  }
  assert.throws(() => { record.charged.input_tokens = 0; }, TypeError);
  const settled = store.settle(settlement()).reservation;
  assert.equal(Object.isFrozen(settled.settlement.usage), true);
  assert.equal(store.get('root_run_1').charged.input_tokens, 75);
});

test('the record cache keeps only the most recently used roots', () => {
  const { BudgetRecordCache } = require('../../services/session-runtime/budgets-record-persistence');
  const cache = new BudgetRecordCache({ maxEntries: 2 });
  const key = (ino) => Object.freeze({ dev: 1n, ino, size: 1n, mtimeNs: 1n, ctimeNs: 1n });
  const record = { reservations: [] };
  cache.store('a', key(1n), record);
  cache.store('b', key(2n), record);
  assert.ok(cache.lookup('a', key(1n)), 'a hit refreshes a');
  cache.store('c', key(3n), record);
  assert.deepEqual([...cache.entries.keys()], ['a', 'c'], 'b was least recently used');
  assert.equal(cache.lookup('b', key(2n)), null);
  assert.equal(new BudgetRecordCache().maxEntries, 64);
});
