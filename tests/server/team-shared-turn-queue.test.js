'use strict';

// new-test-file: row 223 Phase 1 (C3, C4) adds the shared Next up queue of a project conversation
// (server/team/shared-turn-queue.js, services/backend/session-team-queue.js) and retires the driver seat on a team
// host. Through the real router on the team project fixture: P has Alice admin, Carl writer, Rae reader; Q has Bob
// admin.

const assert = require('node:assert/strict');
const test = require('node:test');

const { LIMITS } = require('../../server/team/collab-contract');
const { RESUME_EVENT } = require('../../server/team/shared-turn-queue');
const { QUEUE_MAX, readTeamQueue, teamQueueField, writeTeamQueue } = require('../../services/backend/session-team-queue');
const { dataFrames } = require('./helpers/session-scope-fixture');
const { BOUNDED, reasonOf, setup } = require('./helpers/team-approvals-fixture');
const { pollUntil } = require('./helpers/poll-wait');
require('./helpers/no-disk-flush').stubForFile();

const EVENT = 'team_conv_queue_changed';
const ask = (s, who, prompt, sessionId = s.sP) => s.send(who, 'chat.send', { prompt }, { session_id: sessionId });
const queueOp = (s, who, operation, params, sessionId = s.sP) => s.send(who, `team.project.queue.${operation}`,
  { project_id: s.P, session_id: sessionId, ...params }, { session_id: sessionId });
const queueOf = async (s, who = 'alice', sessionId = s.sP) => (await s.look(who, sessionId)).snapshot.queue;
const frames = (response) => dataFrames(response.frames).filter((frame) => frame.event_type === EVENT);
const stored = (s, sessionId = s.sP) => readTeamQueue(s.h.backend.sessionStore, sessionId);

// The running stream of a conversation, ended as the backend ends a turn.
function endTurn(s, sessionId = s.sP) {
  const streamId = s.h.backend.sessionStore.peekActiveTurn(sessionId)?.stream_id;
  assert.ok(streamId, 'a turn runs');
  assert.equal(s.h.backend.finish(streamId), true);
}

async function until(check, label) {
  if (!(await pollUntil(check, { timeoutMs: 2000, stepMs: 10 }))) assert.fail(`timed out waiting for ${label}`);
}

// An ask that starts a turn. The fixture's backend writes the prompt row without its author; the real runtime stamps
// it (services/backend/message-author.js), so the test does too.
async function running(s, who = 'carl', prompt = 'first ask') {
  const answer = await ask(s, who, prompt);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.queued, undefined, 'nothing ran: the ask starts a turn');
  const store = s.h.backend.sessionStore;
  assert.ok(store.updateMessage(s.sP, store.peekActiveTurn(s.sP).user_message_id,
    { author: { kind: 'member', member_id: s.member(who) } }));
  return answer;
}

test('no driver seat: any writer asks without a lease; an ask during a turn joins Next up and starts when it ends', BOUNDED, async (t) => {
  const s = await setup(t);
  const alice = s.h.attach('alice');
  await running(s);
  assert.equal(s.h.leases, undefined, 'team host holds no control leases');
  const queued = await ask(s, 'alice', 'second ask, secret words');
  assert.equal(queued.ok, true, JSON.stringify(queued));
  assert.deepEqual([queued.queued, queued.position, queued.session_id], [true, 1, s.sP]);
  assert.match(queued.queue_id, /^q_[0-9A-HJKMNP-TV-Z]{26}$/u);
  assert.equal(s.h.backend.startCalls.length, 1, 'the queued ask did not start a turn');
  const listed = await queueOf(s, 'rae');
  assert.equal(listed.length, 1);
  assert.deepEqual(Object.keys(listed[0]).sort(),
    ['attachment_ids', 'board_id', 'created_at', 'member_id', 'position', 'prompt', 'queue_id']);
  assert.deepEqual([listed[0].member_id, listed[0].prompt, listed[0].position], [s.member('alice'), 'second ask, secret words', 1]);
  const seen = frames(alice);
  assert.deepEqual(seen.at(-1).size, 1);
  assert.equal(JSON.stringify(seen).includes('secret words'), false, 'an event carries no prompt');
  // A reader asks nothing.
  assert.equal(reasonOf(await ask(s, 'rae', 'reader ask')), 'role_forbidden');

  endTurn(s);
  await until(() => s.h.backend.startCalls.length === 2, 'the queued ask to start');
  assert.equal(s.h.backend.startCalls[1].prompt, 'second ask, secret words');
  assert.deepEqual(stored(s), []);
  assert.deepEqual(await queueOf(s), []);
  await until(() => frames(alice).at(-1)?.size === 0, 'the emptied queue to be published');
});

test('the queue holds eight; an ask while asks already wait joins behind them even when nothing runs', BOUNDED, async (t) => {
  const s = await setup(t);
  await running(s);
  for (let i = 1; i <= LIMITS.QUEUE_MAX; i += 1) {
    const answer = await ask(s, i % 2 ? 'alice' : 'carl', `ask ${i}`);
    assert.equal(answer.position, i, JSON.stringify(answer));
  }
  assert.equal(reasonOf(await ask(s, 'alice', 'one too many')), 'team_queue_full');
  assert.equal(stored(s).length, QUEUE_MAX);
  assert.equal(QUEUE_MAX, LIMITS.QUEUE_MAX, 'the store bounds the queue as the contract does');
  endTurn(s);
  await until(() => s.h.backend.startCalls.length === 2, 'the head to start');
  assert.equal(s.h.backend.startCalls[1].prompt, 'ask 1');
  assert.equal(stored(s).length, QUEUE_MAX - 1, 'one at a time');
});

test('edit is the author\'s; remove and reorder the author\'s or a project admin\'s; an unknown id is not found', BOUNDED, async (t) => {
  const s = await setup(t);
  await running(s, 'alice');
  const carls = (await ask(s, 'carl', 'carl ask')).queue_id;
  const alices = (await ask(s, 'alice', 'alice ask')).queue_id;
  assert.equal(reasonOf(await queueOp(s, 'alice', 'edit', { queue_id: carls, prompt: 'admin words' })), 'team_queue_not_author');
  assert.equal(reasonOf(await queueOp(s, 'carl', 'edit', { queue_id: alices, prompt: 'x' })), 'team_queue_not_author');
  assert.equal(reasonOf(await queueOp(s, 'carl', 'remove', { queue_id: alices })), 'team_queue_not_author');
  assert.equal(reasonOf(await queueOp(s, 'rae', 'remove', { queue_id: carls })), 'role_forbidden');
  const edited = await queueOp(s, 'carl', 'edit', { queue_id: carls, prompt: 'carl ask, edited' });
  assert.deepEqual([edited.ok, edited.queue_id, edited.size], [true, carls, 2], JSON.stringify(edited));
  assert.equal((await queueOf(s))[0].prompt, 'carl ask, edited');
  assert.equal(reasonOf(await queueOp(s, 'carl', 'edit', { queue_id: carls, prompt: 'bad \u0000 text' })), 'team_queue_prompt_invalid');
  assert.equal((await queueOp(s, 'carl', 'reorder', { queue_id: carls, position: 2 })).ok, true);
  assert.deepEqual((await queueOf(s)).map((entry) => entry.queue_id), [alices, carls]);
  assert.equal((await queueOp(s, 'alice', 'reorder', { queue_id: carls, position: 1 })).ok, true, 'an admin moves any ask');
  assert.equal((await queueOp(s, 'alice', 'remove', { queue_id: carls })).ok, true, 'an admin removes any ask');
  assert.deepEqual((await queueOf(s)).map((entry) => entry.queue_id), [alices]);
  assert.equal(reasonOf(await queueOp(s, 'alice', 'remove', { queue_id: carls })), 'team_queue_not_found');
  // The two conversation ids must agree, and the conversation must be in the project.
  const mismatched = await s.send('alice', 'team.project.queue.remove', { project_id: s.P, session_id: s.sP2, queue_id: alices },
    { session_id: s.sP });
  assert.equal(reasonOf(mismatched), 'team_not_found');
  assert.equal(reasonOf(await queueOp(s, 'bob', 'remove', { queue_id: alices }, s.sQ)), 'team_not_found');
});

test('an ask whose member lost the conversation is dropped when its turn comes, and the next one starts', BOUNDED, async (t) => {
  const s = await setup(t);
  const alice = s.h.attach('alice');
  await running(s, 'alice');
  const carls = (await ask(s, 'carl', 'carl ask')).queue_id;
  await ask(s, 'alice', 'alice ask');
  await s.h.ok(s.h.send('alice', 'team.project.members.remove', { project_id: s.P, member_id: s.member('carl') }));
  endTurn(s);
  await until(() => s.h.backend.startCalls.length === 2, 'the next ask to start');
  assert.equal(s.h.backend.startCalls[1].prompt, 'alice ask');
  await until(() => frames(alice).some((frame) => frame.dropped?.includes(carls)), 'the drop to be published');
  assert.deepEqual(stored(s), []);
});

test('the prompter or a project admin stops a turn without a lease; another writer may not', BOUNDED, async (t) => {
  const s = await setup(t);
  await running(s, 'carl');
  const streamId = s.h.backend.sessionStore.peekActiveTurn(s.sP).stream_id;
  const stop = (who) => s.send(who, 'chat.cancel', { stream_id: streamId }, { session_id: s.sP });
  assert.equal(reasonOf(await stop('rae')), 'role_forbidden');
  const stopped = await stop('carl');
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  assert.equal(s.h.backend.sessionStore.peekActiveTurn(s.sP), null);
  await running(s, 'alice', 'another');
  const next = s.h.backend.sessionStore.peekActiveTurn(s.sP).stream_id;
  assert.equal(reasonOf(await s.send('carl', 'chat.cancel', { stream_id: next }, { session_id: s.sP })), 'team_stop_forbidden');
  assert.equal((await s.send('alice', 'chat.cancel', { stream_id: next }, { session_id: s.sP })).ok, true);
});

test('a queue a restart left behind moves on once the conversation is read; the store keeps it bounded', BOUNDED, async (t) => {
  const s = await setup(t);
  const store = s.h.backend.sessionStore;
  const entry = (n) => ({ queue_id: `q_01M98T08HTD84BB20Y1JYYH6${String(n).padStart(2, '0')}`, member_id: s.member('carl'),
    device_id: s.device('carl'), prompt: `left ask ${n}`, board_id: null, attachment_ids: [], created_at: new Date().toISOString() });
  const before = store.getSession(s.sP).updated_at;
  assert.equal(writeTeamQueue(store, s.sP, [entry(10), entry(11)]), true);
  assert.equal(store.getSession(s.sP).updated_at, before, 'a queue change is not recency');
  assert.equal(Object.hasOwn(store.peekSessionSummary(s.sP), 'team_queue'), false, 'not in the summary');
  store.updateSession(s.sP, { team_queue: [] });
  assert.equal(stored(s).length, 2, 'the generic update cannot write it');
  await queueOf(s);
  await until(() => s.h.backend.startCalls.length === 1, 'the left ask to start');
  assert.equal(s.h.backend.startCalls[0].prompt, 'left ask 10');
  assert.equal(stored(s).length, 1);

  const bad = [{ ...entry(1), extra: true }, { ...entry(2), prompt: '' }, { ...entry(3), attachment_ids: 'x' }, null,
    ...Array.from({ length: 10 }, (_, n) => entry(20 + n))];
  const kept = teamQueueField({ team_queue: bad }).team_queue;
  assert.equal(kept.length, QUEUE_MAX);
  assert.equal(kept[0].prompt, 'left ask 20');
  assert.deepEqual(teamQueueField({ team_queue: [] }), {});
  assert.deepEqual(teamQueueField({}), {});
});

// ---- where a turn waits for a shared GPU (server/team/gpu-wait.js) ----

const { createGpuWaitFeed, createGpuWaitView, gpuWaits, sessionOfKey } = require('../../server/team/gpu-wait');

function fakeScheduler() {
  const listeners = new Set();
  const s = { leases: [], nodes: [], listLeases: () => s.leases, listNodes: () => s.nodes,
    onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); }, change: () => { for (const fn of listeners) fn({ type: 'queue' }); },
    listeners };
  return s;
}
const lease = (key, position, state = 'queued') => ({ conversation_key: key, position: state === 'queued' ? position : null, state });

test('a conversation\'s GPU wait: its best place in the pool queue, and the PC when exactly one serves', () => {
  assert.deepEqual([sessionOfKey('conv:project_a:sess_1'), sessionOfKey('conv:-:sess_2'), sessionOfKey('engine:x'), sessionOfKey(null)],
    ['sess_1', 'sess_2', null, null]);
  const s = fakeScheduler();
  s.leases = [lease('conv:project_a:sess_1', 3), lease('conv:project_a:sess_1', 2), lease('conv:-:sess_2', 1, 'active'),
    lease('engine:member_x', 1)];
  s.nodes = [{ node_id: 'n1', member_id: 'member_dot' }];
  assert.deepEqual([...gpuWaits(s)], [['sess_1', { position: 2, member_id: 'member_dot' }]]);
  s.nodes.push({ node_id: 'n2', member_id: 'member_lena' });
  assert.deepEqual([...gpuWaits(s)], [['sess_1', { position: 2, member_id: null }]], 'several PCs: no single one');
  assert.deepEqual([...gpuWaits({ listLeases: () => { throw new Error('gone'); }, listNodes: () => [] })], []);
});

test('the GPU wait view works the map out once between two scheduler changes, then again after a change or its age (L74)', () => {
  const s = fakeScheduler();
  let looked = 0;
  const listLeases = s.listLeases;
  s.listLeases = () => { looked += 1; return listLeases(); };
  s.nodes = [{ node_id: 'n1', member_id: 'member_dot' }];
  s.leases = [lease('conv:p:sess_1', 2)];
  let time = 1000;
  const view = createGpuWaitView(s, { now: () => time, maxAgeMs: 500 });
  assert.equal(looked, 0, 'nothing is worked out or listened to before the first read');
  assert.equal(s.listeners.size, 0);
  for (let n = 0; n < 25; n += 1) assert.deepEqual(view.waitOf('sess_1'), { position: 2, member_id: 'member_dot' });
  assert.equal(view.waitOf('sess_none'), null);
  assert.equal(looked, 1, 'twenty-six reads, one look at the scheduler');
  assert.equal(s.listeners.size, 1);
  s.leases = [lease('conv:p:sess_1', 1)];
  s.change();
  for (let n = 0; n < 10; n += 1) assert.equal(view.waitOf('sess_1').position, 1);
  assert.equal(looked, 2, 'a change is looked at once');
  time += 500;
  view.waitOf('sess_1');
  assert.equal(looked, 3, 'a kept map older than its bound is worked out again');
  time -= 5000; // a clock stepped back never keeps a map
  view.waitOf('sess_1');
  assert.equal(looked, 4);
  view.dispose();
  assert.equal(s.listeners.size, 0);
  view.waitOf('sess_1');
  view.waitOf('sess_1');
  assert.equal(looked, 6, 'after dispose every read looks again and nothing listens');
  assert.equal(s.listeners.size, 0);
});

test('a GPU wait view that cannot listen keeps nothing', () => {
  const s = fakeScheduler();
  s.onChange = () => { throw new RangeError('Too many pool listeners.'); };
  let looked = 0;
  const listLeases = s.listLeases;
  s.listLeases = () => { looked += 1; return listLeases(); };
  s.leases = [lease('conv:p:sess_1', 3)];
  const view = createGpuWaitView(s, { now: () => 0 });
  assert.equal(view.waitOf('sess_1').position, 3);
  s.leases = [lease('conv:p:sess_1', 1)];
  assert.equal(view.waitOf('sess_1').position, 1, 'never stale without a change signal');
  assert.equal(looked, 2);
});

test('the GPU wait feed tells the audience when the wait moves, once, and null when it ends; dispose unhooks', () => {
  const s = fakeScheduler();
  s.nodes = [{ node_id: 'n1', member_id: 'member_dot' }];
  const told = [];
  const audience = new Set(['member_a']);
  const dispose = createGpuWaitFeed({ scheduler: s, publish: (type, payload, options) => told.push({ type, payload, options }),
    audienceOf: (id) => (id === 'sess_1' ? audience : new Set()) });
  s.leases = [lease('conv:p:sess_1', 2), lease('conv:p:sess_9', 1)];
  s.change();
  s.change();
  s.leases = [lease('conv:p:sess_1', 1)];
  s.change();
  s.leases = [];
  s.change();
  assert.deepEqual(told.map((entry) => entry.payload), [{ session_id: 'sess_1', position: 2, member_id: 'member_dot' },
    { session_id: 'sess_1', position: 1, member_id: 'member_dot' }, { session_id: 'sess_1', position: null, member_id: null }]);
  assert.deepEqual([told[0].type, told[0].options.bucket, told[0].options.ephemeral, [...told[0].options.audience]],
    ['team_conv_gpu_wait', 'session:sess_1', true, ['member_a']]);
  dispose();
  assert.equal(s.listeners.size, 0);
});

test('the queue never strands: a long settle, disk pressure and a failed write each look again every five seconds', async () => {
  const { createSharedTurnQueue } = require('../../server/team/shared-turn-queue');
  const { createConversationGate } = require('../../server/team/conversation-gate');
  const timers = []; // [ms, fn]
  const record = { team_queue: [{ queue_id: 'q_0123456789ABCDEFGHJKMNPQRS', member_id: 'member_carl', device_id: 'device_carl',
    prompt: 'waiting', board_id: null, attachment_ids: [], created_at: '2026-12-07T10:00:00.000Z' }] };
  let writes = 0;
  const state = { busy: true, admit: true, writeOk: true };
  const store = { peekSession: () => record, peekSessionSummary: () => ({ project_id: 'project_p' }),
    _updateSessionRecord: (_id, patch) => { writes += 1; if (!state.writeOk) return null; record.team_queue = patch.team_queue; return {}; } };
  const started = [];
  const backend = { sessionStore: store };
  const conversationGate = createConversationGate({ identity: () => null, backend });
  const q = createSharedTurnQueue({ backend, authorize: () => ({ ok: true }), allows: () => true,
    conversationGate, receipts: {}, runReceipt: () => null, queue: { run: (_id, fn) => fn() }, publish: () => {},
    currentRevision: () => 'r', bumpRevision: () => 'r', sessionBusy: () => state.busy, canAdmit: () => state.admit,
    submitTurn: async (turn) => { started.push(turn.prompt); return { ok: true }; },
    timers: { setTimeout: (fn, ms) => { timers.push([ms, fn]); return {}; }, clearTimeout: () => {} } });
  const fire = async () => { const [ms, fn] = timers.shift(); fn(); await new Promise((resolve) => setImmediate(resolve)); return ms; };
  q.settled('sess_x');
  assert.equal(await fire(), 50);
  for (let i = 0; i < 40; i += 1) assert.equal(await fire(), 250);
  assert.equal(await fire(), 5000, 'past ten seconds of a busy conversation: every five seconds');
  state.busy = false;
  state.admit = false;
  assert.equal(await fire(), 5000);
  assert.equal(timers[0][0], 5000, 'disk pressure looks again later');
  state.admit = true;
  state.writeOk = false;
  await fire();
  assert.deepEqual([writes, started.length, timers[0][0]], [1, 0, 5000], 'a failed write starts nothing and looks again');
  state.writeOk = true;
  await fire();
  assert.deepEqual(started, ['waiting']);
  assert.equal(record.team_queue.length, 0);
  q.dispose();
});

test('a queue a restart left behind moves on at team start with no read: only waiting asks start, never a turn that was running', BOUNDED, async (t) => {
  const s = await setup(t);
  const store = s.h.backend.sessionStore;
  const entry = (n, who = 'carl') => ({ queue_id: `q_01M98T08HTD84BB20Y1JYYH6${String(n).padStart(2, '0')}`, member_id: s.member(who),
    device_id: s.device(who), prompt: `left ask ${n}`, board_id: null, attachment_ids: [], created_at: new Date().toISOString() });
  // A turn runs in one conversation; its queue and another conversation's are the ones a restart left.
  await running(s, 'alice', 'was running');
  assert.equal(writeTeamQueue(store, s.sP, [entry(10), entry(11)]), true);
  assert.equal(writeTeamQueue(store, s.sP2, [entry(12, 'alice')]), true);
  const calls = s.h.backend.startCalls.length;
  s.h.backend.emit(RESUME_EVENT);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(s.h.backend.startCalls.slice(calls).map((call) => call.prompt), ['left ask 12'], 'the idle conversation moves on; the busy one waits');
  assert.equal(stored(s, s.sP2).length, 0);
  assert.equal(stored(s).length, 2, 'the busy conversation keeps its asks');
  endTurn(s);
  await until(() => s.h.backend.startCalls.some((call) => call.prompt === 'left ask 10'), 'the busy conversation\'s head to start when its turn ends');
});

// A host start: the sharing PCs have not connected again yet, so the pool's probe says no until one does.
function afterStart({ asks, writers = () => true }) {
  const { createSharedTurnQueue } = require('../../server/team/shared-turn-queue');
  const { createConversationGate } = require('../../server/team/conversation-gate');
  const record = { team_queue: asks.map((name, n) => ({ queue_id: `q_0123456789ABCDEFGHJKMNPQR${n}`, member_id: `member_${name}`,
    device_id: `device_${name}`, prompt: `ask of ${name}`, board_id: null, attachment_ids: [], created_at: '2026-12-07T10:00:00.000Z' })) };
  const state = { at: 1000, gpu: false, started: [], probes: [] };
  const timers = new Map(); // id -> [due, fn]
  let next = 0;
  const store = { peekSession: () => record, getSessionIds: () => ['sess_x'], peekSessionSummary: () => ({ project_id: 'project_p', preferred_model: 'm1' }),
    _updateSessionRecord: (_id, patch) => { record.team_queue = patch.team_queue; return {}; } };
  const backend = { sessionStore: store, turnRoute: { eligible: (want) => { state.probes.push(want); return state.gpu; } } };
  const q = createSharedTurnQueue({ backend, authorize: (actor) => ({ ok: writers(actor.device_id) }), allows: () => true,
    conversationGate: createConversationGate({ identity: () => null, backend }), receipts: {}, runReceipt: () => null,
    queue: { run: (_id, fn) => fn() }, publish: () => {}, currentRevision: () => 'r', bumpRevision: () => 'r', sessionBusy: () => false,
    canAdmit: () => true, submitTurn: async (turn) => { state.started.push(turn.prompt); return { ok: true }; }, now: () => state.at,
    timers: { setTimeout: (fn, ms) => { next += 1; timers.set(next, [state.at + ms, fn]); return next; }, clearTimeout: (id) => timers.delete(id) } });
  // Runs the clock forward, firing what falls due.
  const pass = async (ms) => {
    const end = state.at + ms;
    for (;;) {
      const due = [...timers].filter(([, [at]]) => at <= end).sort((a, b) => a[1][0] - b[1][0])[0];
      if (!due) break;
      timers.delete(due[0]);
      state.at = due[1][0];
      due[1][1]();
      await new Promise((resolve) => setImmediate(resolve));
    }
    state.at = end;
  };
  return { q, state, record, timers, pass };
}

test('after a host start a waiting ask waits for a sharing PC, then runs in order', async () => {
  const { q, state, record, pass } = afterStart({ asks: ['carl', 'alice'] });
  assert.equal(q.resumeStored(), 1);
  await pass(5000);
  assert.deepEqual([state.started, record.team_queue.length], [[], 2], 'no PC yet: nothing starts or leaves the queue');
  assert.deepEqual(state.probes[0], { sessionId: 'sess_x', memberId: 'member_carl', model: 'm1', allowedNodes: null });
  state.gpu = true;
  await pass(1000);
  assert.deepEqual(state.started, ['ask of carl']);
  q.settled('sess_x');
  await pass(1000);
  assert.deepEqual(state.started, ['ask of carl', 'ask of alice']);
  q.dispose();
});

test('the wait for a sharing PC ends after ninety seconds, never holds an ask whose member lost the right, and dispose clears it', async () => {
  const none = afterStart({ asks: ['carl'] });
  none.q.resumeStored();
  await none.pass(89000);
  assert.deepEqual(none.state.started, []);
  await none.pass(2000);
  assert.deepEqual(none.state.started, ['ask of carl'], 'it starts as before and says no PC was there');
  none.q.dispose();

  const lost = afterStart({ asks: ['carl', 'alice'], writers: (device) => device !== 'device_carl' });
  lost.q.resumeStored();
  await lost.pass(100);
  assert.deepEqual(lost.record.team_queue.map((entry) => entry.member_id), ['member_alice'], 'dropped at once; the next one waits');
  assert.deepEqual(lost.state.started, []);
  assert.equal(lost.timers.size, 1);
  lost.q.dispose();
  assert.equal(lost.timers.size, 0);
});
