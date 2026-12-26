'use strict';

/* Row 257 1E: the durable per-root-run wake budget (services/session-runtime/wake-budget.js).
 * A fake runtime-store IO holds the file in memory so reload, corruption and write failure are exact. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { createWakeBudgetStore } = require('../../services/session-runtime/wake-budget');

const ROOT = path.join('runtime', 'dir');
const FILE = path.join(ROOT, 'wake-budget.json');

function memoryIo({ failWrites = false } = {}) {
  const state = { files: new Map(), writes: 0, reads: [], failWrites };
  return {
    state,
    readJson: (file, options) => {
      state.reads.push({ file, options });
      if (!state.files.has(file)) return { status: 'missing' };
      try { return { status: 'ok', value: JSON.parse(state.files.get(file)) }; } catch (error) { return { status: 'corrupt', error }; }
    },
    writeJsonAtomic: (file, value) => {
      if (state.failWrites) throw new Error('disk full');
      state.writes += 1;
      state.files.set(file, JSON.stringify(value));
    },
  };
}

function make(io, extra = {}) {
  const logs = [];
  let tick = 0;
  const store = createWakeBudgetStore({
    io, root: ROOT, now: () => Date.parse('2026-12-20T10:00:00.000Z') + (tick += 1000), log: (level, event, details) => logs.push({ level, event, details }), ...extra,
  });
  return { store, logs };
}

test('charges persist and a fresh store on the same IO reads them back', () => {
  const io = memoryIo();
  const { store } = make(io);
  assert.equal(store.count('root_1'), 0);
  store.charge('root_1');
  store.charge('root_1');
  store.charge('root_2');
  assert.equal(store.count('root_1'), 2);
  const saved = JSON.parse(io.state.files.get(FILE));
  assert.equal(saved.schema_version, 1);
  assert.equal(saved.roots.root_1.wakes, 2);
  assert.match(saved.roots.root_1.updated_at, /^2026-12-20T/);
  const reloaded = make(io).store;
  assert.equal(reloaded.count('root_1'), 2);
  assert.equal(reloaded.count('root_2'), 1);
});

test('the file is read once, lazily, with the 256 KiB bound', () => {
  const io = memoryIo();
  const { store } = make(io);
  assert.equal(io.state.reads.length, 0, 'nothing is read at construction');
  store.count('a');
  store.exhausted('a');
  store.charge('a');
  assert.equal(io.state.reads.length, 1);
  assert.deepEqual(io.state.reads[0], { file: FILE, options: { maxBytes: 262144 } });
});

test('a root is exhausted at the limit (12 by default)', () => {
  const { store } = make(memoryIo());
  for (let n = 0; n < 11; n += 1) store.charge('root_1');
  assert.equal(store.exhausted('root_1'), false);
  store.charge('root_1');
  assert.equal(store.exhausted('root_1'), true);
  const small = make(memoryIo(), { limit: 2 }).store;
  small.charge('r');
  small.charge('r');
  assert.equal(small.exhausted('r'), true);
});

test('beyond maxRoots the oldest updated_at is dropped', () => {
  const io = memoryIo();
  const { store } = make(io, { maxRoots: 3 });
  for (const id of ['r1', 'r2', 'r3']) store.charge(id);
  store.charge('r1'); // r1 is now the freshest, r2 the oldest
  store.charge('r4');
  assert.equal(store.count('r2'), 0);
  assert.equal(store.count('r1'), 2);
  assert.equal(store.count('r3'), 1);
  assert.equal(store.count('r4'), 1);
  assert.equal(Object.keys(JSON.parse(io.state.files.get(FILE)).roots).length, 3);
});

test('a missing, corrupt or wrong-schema file reads as empty and is logged once', () => {
  for (const content of [null, '{not json', JSON.stringify({ schema_version: 2, roots: { r: { wakes: 5, updated_at: 'x' } } }),
    JSON.stringify({ schema_version: 1, roots: 'nope' })]) {
    const io = memoryIo();
    if (content !== null) io.state.files.set(FILE, content);
    const { store, logs } = make(io);
    assert.equal(store.count('r'), 0);
    assert.equal(store.exhausted('r'), false);
    store.count('r');
    const unreadable = logs.filter((entry) => entry.event === 'chat_messaging.wake_budget_unreadable');
    assert.equal(unreadable.length, content === null ? 0 : 1, 'logged once, and not for a plain missing file');
    store.charge('r');
    assert.equal(store.count('r'), 1, 'a bad file never blocks new charges');
  }
});

test('a write failure keeps the in-memory count, logs, and never throws', () => {
  const io = memoryIo({ failWrites: true });
  const { store, logs } = make(io);
  assert.doesNotThrow(() => store.charge('root_1'));
  assert.doesNotThrow(() => store.charge('root_1'));
  assert.equal(store.count('root_1'), 2);
  const failed = logs.filter((entry) => entry.event === 'chat_messaging.wake_budget_persist_failed');
  assert.ok(failed.length >= 1);
  assert.deepEqual(Object.keys(failed[0].details), ['reason'], 'ids and reasons only');
});

test('an IO that throws on read reads as empty', () => {
  const io = { readJson: () => { throw new Error('locked'); }, writeJsonAtomic: () => {} };
  const { store } = make(io);
  assert.equal(store.count('r'), 0);
  store.charge('r');
  assert.equal(store.count('r'), 1);
});

test('invalid root ids are ignored', () => {
  const io = memoryIo();
  const { store } = make(io);
  for (const bad of ['', 'a b', 'x'.repeat(129), 'a/b', '../etc', null, undefined, 42, {}, 'a\nb']) {
    store.charge(bad);
    assert.equal(store.count(bad), 0);
    assert.equal(store.exhausted(bad), false);
  }
  assert.equal(io.state.writes, 0, 'nothing is written for an ignored id');
  store.charge('x'.repeat(128));
  store.charge('Root_1.a:b-c');
  assert.equal(store.count('x'.repeat(128)), 1);
  assert.equal(store.count('Root_1.a:b-c'), 1);
});

test('an id that looks like a prototype key is an ordinary root', () => {
  const { store } = make(memoryIo());
  store.charge('__proto__');
  store.charge('constructor');
  assert.equal(store.count('__proto__'), 1);
  assert.equal(store.count('constructor'), 1);
  assert.equal(store.count('toString'), 0);
});

test('without an IO the store is in memory with the same API', () => {
  const { store } = make(null);
  store.charge('root_1');
  assert.equal(store.count('root_1'), 1);
  assert.equal(store.exhausted('root_1'), false);
});

test('hand-edited entries with bad counts are dropped on load', () => {
  const io = memoryIo();
  io.state.files.set(FILE, JSON.stringify({ schema_version: 1, roots: {
    good: { wakes: 3, updated_at: '2026-12-20T09:00:00.000Z' },
    negative: { wakes: -1, updated_at: '2026-12-20T09:00:00.000Z' },
    fractional: { wakes: 1.5, updated_at: '2026-12-20T09:00:00.000Z' },
    'bad id!': { wakes: 2, updated_at: '2026-12-20T09:00:00.000Z' },
    notObject: 7,
  } }));
  const { store } = make(io);
  assert.equal(store.count('good'), 3);
  assert.equal(store.count('negative'), 0);
  assert.equal(store.count('fractional'), 0);
  assert.equal(store.count('bad id!'), 0);
});

test('a newer build\'s file is never overwritten; its charges count in memory only', () => {
  const io = memoryIo();
  const newer = JSON.stringify({ schema_version: 2, roots: { r: { wakes: 5, updated_at: 'x' } } });
  io.state.files.set(FILE, newer);
  const { store } = make(io);
  store.charge('r');
  assert.equal(store.count('r'), 1);
  assert.equal(io.state.files.get(FILE), newer, 'the newer file is left as it was');
});

test('charge by a count and entries hand the counts to another store', () => {
  const { store: memory } = make(null);
  memory.charge('r', 3);
  memory.charge('s');
  const io = memoryIo();
  const { store: durable } = make(io);
  for (const [id, wakes] of memory.entries()) durable.charge(id, wakes);
  assert.deepEqual([durable.count('r'), durable.count('s')], [3, 1]);
  durable.charge('r', 0);
  durable.charge('r', -2);
  assert.equal(durable.count('r'), 3, 'a count below one charges nothing');
});
