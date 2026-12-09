'use strict';

// new-test-file: renderer-team-thread-marks.js is a new module (row 223 closeout, ledger L73): what this PC has read of each
// side-thread of a shared project conversation, kept in this window's localStorage and never sent to the host.

const test = require('node:test');
const assert = require('node:assert/strict');

const marks = require('../renderer/team/renderer-team-thread-marks');

const TEAM = 'team_one';
const ME = 'member_me';
const SESS = 'sess_' + 'a'.repeat(32);
const NOON = Date.UTC(2026, 11, 8, 12);
const before = new Date(NOON - 3_600_000).toISOString();
const after = new Date(NOON + 3_600_000).toISOString();
const summary = (reply_count, last_reply_at = before) => ({ reply_count, last_reply_at });

// A window with a localStorage of its own for one test; `fail` makes every write throw.
function storage(t, { seed = null, fail = false } = {}) {
  const data = new Map(seed === null ? [] : [[marks.KEY, typeof seed === 'string' ? seed : JSON.stringify(seed)]]);
  const was = globalThis.window;
  globalThis.window = { localStorage: { getItem: (key) => (data.has(key) ? data.get(key) : null), setItem: (key, value) => { if (fail) throw new Error('full'); data.set(key, String(value)); } } };
  marks.reset();
  t.after(() => { globalThis.window = was; marks.reset(); });
  return { raw: () => data.get(marks.KEY), saved: () => JSON.parse(data.get(marks.KEY)) };
}
const make = (over = {}) => marks.createMarks({ teamId: TEAM, me: () => ME, sessionId: SESS, now: () => NOON, ...over });

test('a thread older than this PC\'s first sight of the conversation starts as read; a later one is all new; reading clears it; a later reply is new again', (t) => {
  storage(t);
  const m = make();
  m.sync([{ root_id: 'old', reply_count: 4, last_reply_at: before }]);
  assert.equal(m.fresh('old', summary(4)), 0, 'an old thread is not marked (a fresh install marks nothing)');
  assert.equal(m.fresh('later', summary(2, after)), 2, 'no record and a last reply after the first sight: all new');
  assert.equal(m.fresh('unknown', summary(2, before)), 0, 'no record and an old last reply: read');
  assert.equal(m.fresh('old', summary(5, after)), 1, 'one reply since it was read');
  assert.equal(m.read('later', 2), true);
  assert.equal(m.read('later', 2), false, 'nothing changed: nothing written');
  assert.equal(m.fresh('later', summary(2, after)), 0);
  assert.equal(m.fresh('later', summary(3, after)), 1);
  assert.equal(m.seen('later', summary(3, after)), 2);
  assert.equal(m.fresh('later', null), 0, 'no summary, nothing new');
});

test('the record is per team, member and conversation, kept on this PC and read back after a restart', (t) => {
  const store = storage(t);
  const m = make();
  m.sync([]);
  m.read('r1', 3);
  assert.deepEqual(store.saved(), { v: 1, teams: { [TEAM]: { first: { [`${ME}|${SESS}`]: NOON }, threads: { [`${ME}|${SESS}|r1`]: { n: 3 } } } } }, 'ids and counts only: no text, no names');
  const another = (over) => { const o = make(over); o.sync([]); return o; };
  assert.equal(another({ me: () => 'member_other' }).fresh('r1', summary(5, after)), 5, 'another member of this PC has their own marks');
  assert.equal(another({ sessionId: 'sess_' + 'b'.repeat(32) }).fresh('r1', summary(5, after)), 5, 'another conversation has its own');
  assert.equal(another({ teamId: 'team_two' }).fresh('r1', summary(5, after)), 5, 'another team has its own');
  marks.reset(); // the app starts again: what it reads is what storage holds
  assert.equal(make().fresh('r1', summary(5, after)), 2);
});

test('at most 500 threads a team are kept, the one touched longest ago goes first; a thread read again moves to the end', (t) => {
  const store = storage(t);
  const m = make();
  for (let i = 0; i < marks.THREADS_MAX; i += 1) m.read('r' + i, 1);
  m.read('r0', 2); // touched again: now the newest
  m.read('extra', 1);
  const keys = Object.keys(store.saved().teams[TEAM].threads);
  assert.equal(keys.length, marks.THREADS_MAX);
  assert.ok(keys.includes(`${ME}|${SESS}|r0`) && keys.includes(`${ME}|${SESS}|extra`));
  assert.ok(!keys.includes(`${ME}|${SESS}|r1`), 'the oldest went');
  m.sync([{ root_id: 'r1', reply_count: 9, last_reply_at: before }]);
  assert.ok(Object.keys(store.saved().teams[TEAM].threads).length <= marks.THREADS_MAX, 'a sync keeps the bound');
});

test('a bad stored record reads as nothing kept; storage that is absent or full holds the marks for this run', (t) => {
  for (const seed of ['{not json', { v: 2, teams: { [TEAM]: { threads: { [`${ME}|${SESS}|r1`]: { n: 4 } } } } }, { v: 1, teams: [] }, 'null',
    { v: 1, teams: { [TEAM]: { first: { x: 'soon' }, threads: { [`${ME}|${SESS}|r1`]: { n: -1 }, [`${ME}|${SESS}|r2`]: 'x', [`${ME}|${SESS}|r3`]: { n: 1.5 } } } } }]) {
    storage(t, { seed });
    const m = make();
    m.sync([]);
    assert.equal(m.fresh('r1', summary(3, after)), 3, JSON.stringify(seed));
  }
  storage(t, { fail: true });
  const m = make();
  m.sync([]);
  m.read('r1', 2);
  assert.equal(m.fresh('r1', summary(3, after)), 1, 'held for this run');
  const was = globalThis.window;
  globalThis.window = undefined;
  t.after(() => { globalThis.window = was; });
  marks.reset();
  const bare = make();
  bare.read('r1', 2);
  assert.equal(bare.fresh('r1', summary(3, after)), 1, 'no storage at all: the run holds it');
});

test('nothing is kept before this member is known, or for a root id the key cannot hold', (t) => {
  const store = storage(t);
  const nobody = make({ me: () => '' });
  nobody.sync([{ root_id: 'r1', reply_count: 1, last_reply_at: before }]);
  assert.deepEqual([nobody.read('r1', 1), nobody.fresh('r1', summary(3, after)), store.raw()], [false, 0, undefined]);
  const m = make();
  assert.deepEqual([m.read('x'.repeat(700), 1), m.read('', 1), m.read(null, 1)], [false, false, false]);
  m.sync([]);
  assert.equal(m.read('x'.repeat(512), 1), true, 'the longest root id the host takes still has a record');
  assert.equal(m.fresh('x'.repeat(512), summary(3, after)), 2);
});

test('firstNewIndex: the first reply past what was read, skipping this member\'s own and deleted ones', () => {
  const by = (id, member_id, over = {}) => ({ id, author: { kind: 'member', member_id }, deleted: null, ...over });
  const replies = [by('r1', 'member_a'), by('r2', 'member_a'), by('r3', ME), by('r4', 'member_b', { deleted: { by: 'member_b', at: 1 } }), by('r5', 'member_b')];
  assert.equal(marks.firstNewIndex(replies, 1, ME), 1);
  assert.equal(marks.firstNewIndex(replies, 2, ME), 4, 'own and deleted replies do not start the new part');
  assert.equal(marks.firstNewIndex(replies, 5, ME), -1);
  assert.equal(marks.firstNewIndex(replies.slice(0, 3), 2, ME), -1, 'only your own reply is new: nothing to mark');
  assert.deepEqual([marks.firstNewIndex(null, 1, ME), marks.firstNewIndex(replies, null, ME), marks.firstNewIndex(replies, -1, ME)], [-1, -1, -1]);
});

// Final review: a draw asks for every row with a thread; the stored string is parsed once, not once per row.
test('storage is parsed once for many reads of the same stored string', (t) => {
  storage(t, { seed: { v: 1, teams: {} } });
  const m = make();
  m.sync([]);
  const real = JSON.parse;
  let parses = 0;
  JSON.parse = (...args) => { parses += 1; return real(...args); };
  t.after(() => { JSON.parse = real; });
  for (let i = 0; i < 50; i += 1) m.fresh('r' + i, summary(2, after));
  assert.ok(parses <= 1, `parsed ${parses} times`);
});
