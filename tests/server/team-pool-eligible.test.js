'use strict';
// new-test-file: row 223 Phase 5 pool eligibility and the project default model (server/team/pool-composition.js); team-pool-composition.test.js is at or near its 600-line cap

const assert = require('node:assert/strict');
const test = require('node:test');

const { composePool: compose, model, poolTurn: turn } = require('./helpers/team-pool-fixture');

const MEMBER = 'member_alice';
const OWNER_B = 'member_bob';

function addNode(scheduler, { deviceId = 'device_one', memberId = OWNER_B, slots = 1, models = [model('alpha')] } = {}) {
  const result = scheduler.registerNode({ deviceId, memberId, slots, models });
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.node_id;
}

// The question the approval wait asks: could this conversation's turn get a GPU now?
const ask = (pool, extra = {}) => pool.turnRoute.eligible({ sessionId: 'session_1', memberId: MEMBER, model: 'alpha', ...extra });

// ---- turnRoute.eligible -----------------------------------------------------------------

test('eligible is false before the pool starts and after it stops, true once a node offers the model', async (t) => {
  const { pool, scheduler } = compose(t);
  addNode(scheduler);
  assert.equal(ask(pool), false, 'not started');
  await pool.start();
  assert.equal(ask(pool), true);
  await pool.stop();
  assert.equal(ask(pool), false, 'stopped');
});

test('eligible is false for a member the pool refuses, an unknown member, and a pool access function that throws', async (t) => {
  const refused = new Set();
  let boom = false;
  const calls = [];
  const { pool, scheduler } = compose(t, { mayUsePool: (memberId, sessionId) => {
    calls.push([memberId, sessionId]);
    if (boom) throw new Error('directory broke');
    return !refused.has(memberId);
  } });
  await pool.start();
  addNode(scheduler);
  assert.equal(ask(pool), true);
  assert.deepEqual(calls, [[MEMBER, 'session_1']], 'the access function hears the conversation');
  refused.add(MEMBER);
  assert.equal(ask(pool), false, 'refused');
  refused.clear();
  assert.equal(ask(pool, { memberId: 'not-a-member' }), false);
  assert.equal(ask(pool, { memberId: undefined }), false);
  boom = true;
  assert.equal(ask(pool), false, 'a throw reads as refused');
});

test('eligible is false when no online node advertises the model, or the only node that does is paused', async (t) => {
  const { pool, scheduler } = compose(t);
  await pool.start();
  assert.equal(ask(pool), false, 'no node at all');
  const nodeA = addNode(scheduler, { deviceId: 'device_a', models: [model('alpha')] });
  assert.equal(ask(pool, { model: 'beta' }), false, 'nobody offers beta');
  assert.equal(ask(pool, { model: 'alpha' }), true);
  scheduler.setNodePaused(nodeA, { on: true });
  assert.equal(ask(pool), false, 'a paused PC cannot serve it');
  scheduler.setNodePaused(nodeA, { on: false });
  assert.equal(ask(pool), true);
});

test('eligible is true while every slot is busy, and asking never takes, queues or changes a lease', async (t) => {
  const { pool, scheduler } = compose(t);
  await pool.start();
  addNode(scheduler, { slots: 1 });
  const busy = await pool.turnRoute.acquire(turn());
  assert.equal(scheduler.poolSummary().online_slots, 1);
  const before = JSON.stringify(scheduler.listLeases());
  assert.equal(ask(pool, { sessionId: 'session_2' }), true, 'the slot is taken, the PC could still serve it');
  assert.equal(ask(pool), true);
  assert.equal(JSON.stringify(scheduler.listLeases()), before, 'no lease was requested');
  assert.equal(pool.resources().waiters, 0);
  busy.release({ ok: true });
  assert.equal(scheduler.listLeases().filter((lease) => lease.state === 'queued').length, 0);
});

test('eligible follows the saved node list and the reader rule', async (t) => {
  const readers = new Set([OWNER_B]);
  const { pool, scheduler } = compose(t, { nodesMustRead: true, mayReadConversation: (memberId) => readers.has(memberId) });
  await pool.start();
  const nodeB = addNode(scheduler, { deviceId: 'device_b', memberId: OWNER_B });
  const nodeC = addNode(scheduler, { deviceId: 'device_c', memberId: 'member_carl' });
  assert.equal(ask(pool), true, 'a reader\'s PC serves it');
  assert.equal(ask(pool, { allowedNodes: [nodeB] }), true);
  assert.equal(ask(pool, { allowedNodes: [nodeC] }), false, 'the listed PC\'s owner may not read this conversation');
  assert.equal(ask(pool, { allowedNodes: ['node_unregistered00'] }), false, 'a list naming no registered PC');
  assert.equal(ask(pool, { allowedNodes: [] }), false, 'a malformed list');
  readers.delete(OWNER_B);
  assert.equal(ask(pool), false, 'no PC whose owner may read it');
});

// ---- bindProjectModel -------------------------------------------------------------------

// Acquire for a conversation that has no model of its own.
const acquireDefault = (pool, extra = {}) => pool.turnRoute.acquire(turn({ model: '', ...extra }));
const modelOf = (scheduler) => scheduler.listLeases().at(-1)?.model;

test('a conversation with no model of its own leases the project\'s model when a PC offers it', async (t) => {
  const { pool, scheduler } = compose(t);
  await pool.start();
  addNode(scheduler, { slots: 2, models: [model('alpha'), model('beta')] });
  const asked = [];
  pool.bindProjectModel((sessionId) => { asked.push(sessionId); return 'beta'; });
  const handle = await acquireDefault(pool);
  assert.deepEqual(asked, ['session_1']);
  assert.equal(modelOf(scheduler), 'beta');
  handle.release({ ok: true });
  assert.equal(ask(pool, { model: '' }), true, 'eligible reads the same model');
});

test('an unoffered project model is refused as team_project_model_offline, never swapped; eligible says no', async (t) => {
  const { pool, scheduler } = compose(t);
  await pool.start();
  addNode(scheduler, { models: [model('alpha')] });
  pool.bindProjectModel(() => 'gamma');
  await assert.rejects(acquireDefault(pool), (error) => error.reason === 'team_project_model_offline' && error.kind === 'limit');
  assert.deepEqual(scheduler.listLeases(), [], 'no lease');
  assert.equal(ask(pool, { model: '' }), false);
});

test('a conversation\'s own model wins over the project\'s, and the team engine route never reads it', async (t) => {
  const { pool, scheduler } = compose(t);
  await pool.start();
  addNode(scheduler, { slots: 2, models: [model('alpha'), model('beta')] });
  const asked = [];
  pool.bindProjectModel((sessionId) => { asked.push(sessionId); return 'beta'; });
  (await pool.turnRoute.acquire(turn({ model: 'alpha' }))).release({ ok: true });
  assert.equal(modelOf(scheduler), 'alpha');
  assert.deepEqual(asked, [], 'its own model: the project is not even asked');
  // An own model nobody offers is still its own refusal, not the project's.
  await assert.rejects(pool.turnRoute.acquire(turn({ model: 'delta' })), (error) => error.reason === 'conversation_model_offline');
  // The team engine route (no conversation) never reads the project model.
  for (const engineModel of ['alpha', '']) {
    (await pool.engineRoute.acquire({ memberId: MEMBER, engineKey: 'A'.repeat(43), model: engineModel, wantsVision: false })).release({ ok: true });
  }
  assert.deepEqual(asked, [], 'the engine route never asks');
});

test('a reader that fails, answers nothing or is unbound reads as no project model', async (t) => {
  const { pool, scheduler } = compose(t);
  await pool.start();
  addNode(scheduler, { models: [model('alpha')] });
  for (const reader of [() => { throw new Error('settings broke'); }, () => null, () => '', () => 7, undefined]) {
    pool.bindProjectModel(reader);
    (await acquireDefault(pool, { sessionId: `session_${Math.random().toString(36).slice(2, 8)}` })).release({ ok: true });
    assert.equal(modelOf(scheduler), 'alpha', String(reader));
  }
});

// ---- channelRoute: the channel's own model, one PC, idle only (row 226 C3, C4) ---------------------------------------

const AUDIENCE = new Set([MEMBER, OWNER_B, 'member_carl']);
const channelAsk = (pool, extra = {}) => pool.channelRoute.acquire({ memberId: MEMBER, channelId: 'chan_team', rootId: 'msg_1',
  audience: () => AUDIENCE, ...extra });

test('a channel lease takes the channel\'s own model; one no online PC offers is channel_model_offline, never swapped', async (t) => {
  const { pool, scheduler } = compose(t);
  await pool.start();
  addNode(scheduler, { slots: 2, models: [model('alpha'), model('beta')] });
  (await channelAsk(pool, { model: 'beta' })).release({ ok: true });
  assert.equal(modelOf(scheduler), 'beta');
  const leases = scheduler.listLeases().length;
  await assert.rejects(channelAsk(pool, { model: 'gamma' }), (error) => error.reason === 'channel_model_offline'
    && error.kind === 'limit' && error.retryable === false);
  assert.equal(scheduler.listLeases().length, leases, 'no lease for a model nobody offers');
  // No model of its own: today's path (here the only model is not unique, so Automatic picks).
  (await channelAsk(pool)).release({ ok: true });
  assert.ok(['alpha', 'beta'].includes(modelOf(scheduler)));
});

test('node: only that PC serves the channel lease, and a PC outside the channel audience is refused', async (t) => {
  const { pool, scheduler } = compose(t);
  await pool.start();
  const nodeB = addNode(scheduler, { deviceId: 'device_b', memberId: OWNER_B, slots: 2 });
  const nodeC = addNode(scheduler, { deviceId: 'device_c', memberId: 'member_carl', slots: 2 });
  const nodeD = addNode(scheduler, { deviceId: 'device_d', memberId: 'member_dora', slots: 2 });
  for (const node of [nodeC, nodeB]) {
    const handle = await channelAsk(pool, { node });
    assert.equal(handle.lease.node_id, node);
    handle.release({ ok: true });
  }
  await assert.rejects(channelAsk(pool, { node: nodeD }), (error) => error.reason === 'channel_no_audience_node',
    'a PC whose member cannot read the channel');
  await assert.rejects(channelAsk(pool, { node: 'node_unregistered00' }), (error) => error.reason === 'channel_no_audience_node');
  // The audience is still asked at every recheck: the chosen PC's member leaving the channel ends the lease.
  const audience = new Set(AUDIENCE);
  const held = await channelAsk(pool, { node: nodeC, audience: () => audience });
  audience.delete('member_carl');
  assert.equal(pool.recheckLeases(), 1);
  assert.notEqual(scheduler.getLease(held.lease.lease_id).state, 'active');
});

test('idleOnly: only an online, unpaused PC running nothing serves, and a busy pool is pool_busy without queueing', async (t) => {
  const { pool, scheduler } = compose(t);
  await pool.start();
  const nodeB = addNode(scheduler, { deviceId: 'device_b', memberId: OWNER_B, slots: 2 });
  const nodeC = addNode(scheduler, { deviceId: 'device_c', memberId: 'member_carl', slots: 1 });
  const first = await channelAsk(pool, { node: nodeB });
  // nodeB has a free slot but runs something: only nodeC is idle.
  const idle = await channelAsk(pool, { idleOnly: true, rootId: 'msg_2' });
  assert.equal(idle.lease.node_id, nodeC);
  const before = scheduler.listLeases().length;
  await assert.rejects(channelAsk(pool, { idleOnly: true, rootId: 'msg_3' }), (error) => error.reason === 'pool_busy'
    && error.retryable === true);
  assert.equal(scheduler.listLeases().filter((lease) => lease.state === 'queued').length, 0, 'nothing queued');
  assert.equal(scheduler.listLeases().length, before, 'no lease requested');
  idle.release({ ok: true });
  scheduler.setNodePaused(nodeC, { on: true });
  await assert.rejects(channelAsk(pool, { idleOnly: true, rootId: 'msg_4' }), (error) => error.reason === 'pool_busy',
    'a paused PC is not idle');
  first.release({ ok: true });
  const freed = await channelAsk(pool, { idleOnly: true, rootId: 'msg_5' });
  assert.equal(freed.lease.node_id, nodeB);
  freed.release({ ok: true });
  // With a node named, idle only narrows that one PC.
  scheduler.setNodePaused(nodeC, { on: false });
  const busyAgain = await channelAsk(pool, { node: nodeC });
  await assert.rejects(channelAsk(pool, { node: nodeC, idleOnly: true, rootId: 'msg_6' }), (error) => error.reason === 'pool_busy');
  busyAgain.release({ ok: true });
  assert.equal(pool.resources().waiters, 0);
});

// JB-234 (owner decision): a conversation's turn is leased only to a PC whose member can read it, whether or not
// project file tools are on. The pool host passes the read check alone.
test('a conversation turn goes only to a PC whose member can read it, with project file tools off', async (t) => {
  const readers = new Set([OWNER_B]);
  const { pool, scheduler } = compose(t, { mayReadConversation: (memberId) => readers.has(memberId) });
  await pool.start();
  addNode(scheduler, { deviceId: 'device_c', memberId: 'member_carl', slots: 2 });
  assert.equal(ask(pool), false, 'only a non-reader shares a GPU');
  await assert.rejects(pool.turnRoute.acquire(turn()), { reason: 'file_tools_no_reader_node' });
  const nodeB = addNode(scheduler, { deviceId: 'device_b', memberId: OWNER_B });
  assert.equal(ask(pool), true);
  const handle = await pool.turnRoute.acquire(turn());
  assert.equal(scheduler.listLeases().at(-1).node_id, nodeB, 'the reader\'s PC serves it, never the free outsider');
  handle.release({ ok: true });
  const engine = await pool.engineRoute.acquire({ memberId: MEMBER, model: 'alpha', wantsVision: false });
  assert.equal(engine.lease.state, 'active', 'the team engine carries no conversation and keeps any PC');
  engine.release({ ok: true });
});

test('a PC that failed a conversation is passed over while another can serve it, and tried again when none can', async (t) => {
  const { pool, scheduler } = compose(t);
  await pool.start();
  const serves = async () => {
    const handle = await pool.turnRoute.acquire(turn());
    return { handle, lease: scheduler.listLeases().at(-1) };
  };
  const only = addNode(scheduler);
  const { lease } = await serves();
  const { job } = scheduler.createJob(lease.lease_id, { requestBytes: Buffer.from('{}') });
  scheduler.claim(only, 1);
  assert.equal(scheduler.failJob(job.job_id, only, 'engine_error').ok, true);
  const other = addNode(scheduler, { deviceId: 'device_two', memberId: 'member_carl' });
  const passed = await serves();
  assert.equal(passed.lease.node_id, other);
  passed.handle.release({ ok: true });
  scheduler.setNodePaused(other, { on: true });
  const again = await serves();
  assert.equal(again.lease.node_id, only, 'the only PC left serves the next ask');
  again.handle.release({ ok: true });
});
