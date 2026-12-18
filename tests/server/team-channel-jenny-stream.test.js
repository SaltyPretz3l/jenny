'use strict';

// new-test-file: the live frames and the stored scope note of an @Jenny reply need a stepping clock (so every text
// delta flushes a frame) and an audience counter, and team-channel-jenny.test.js is at its 600-line cap.
//
// server/team/channel-jenny.js over the shared cast, a real chat store and a scripted pool: the channel audience is
// computed once per reply, a writing frame carries only what was added (`at`, `add`), the stored `scope_note`
// says whether the project's brief and decisions were put in the prompt, and a recap asks for no more than its card
// can show and can be cancelled by the member who asked for it.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createChannelJenny } = require('../../server/team/channel-jenny');
const { RECAP_MAX_TOKENS } = require('../../server/team/catch-up-context');
const { LIMITS } = require('../../server/team/collab-contract');
const { brainBlockText } = require('../../server/team/project-brain-block');
const { channelAudience } = require('../../server/team/project-visibility');
const { createCollabCast } = require('./helpers/team-collab-cast');
const { pollUntil } = require('./helpers/poll-wait');
const { createChatFixture } = require('./helpers/team-chat-fixture');

const ALPHA = 'chan_project_alpha';
const sse = (frames) => frames.map((frame) => `data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`).join('');
const chunks = (...parts) => sse([...parts.map((content) => ({ choices: [{ delta: { content } }] })), '[DONE]']);
async function settle(jenny) {
  await pollUntil(() => jenny.inFlight() === 0, { timeoutMs: 3000, stepMs: 2 });
}

// Each request body is kept; an answer of 'hang' never finishes.
function scriptedScheduler(answers, bodies = []) {
  let jobs = 0;
  return {
    createJob(_leaseId, { requestBytes } = {}) {
      jobs += 1;
      if (requestBytes) bodies.push(JSON.parse(requestBytes.toString('utf8')));
      return { ok: true, job: { job_id: `job_${jobs}` } };
    },
    watchJob(_jobId, listener) {
      const answer = answers.shift() ?? chunks('fallback');
      let live = true;
      setImmediate(() => {
        if (!live || answer === 'hang') return;
        listener({ type: 'data', bytes: Buffer.from(answer) });
        if (live) listener({ type: 'state', state: 'done' });
      });
      return () => { live = false; };
    },
    cancelJob() {},
  };
}

// The coordinator over the cast and a scripted pool. The clock moves 300 ms at every reading, so each text delta
// is past the 250 ms frame interval and sends its own frame. `audienceCalls` counts the audience rule's evaluations.
async function setup(t, { answers = [], brain = async () => null, fileTools = () => false, files = () => null, lease = null } = {}) {
  const cast = createCollabCast();
  const chat = createChatFixture(t);
  const store = chat.openStore();
  for (const id of ['chan_team', ALPHA]) await chat.createChannel(store, id);
  const published = [];
  const [bodies, released, acquired] = [[], [], []];
  const audienceCalls = { count: 0 };
  let now = 1_800_000_000_000;
  const route = { scheduler: scriptedScheduler(answers, bodies), channelRoute: {
    async acquire(input) {
      acquired.push(input);
      return { lease: lease ?? { lease_id: 'lease_1', model: 'alpha' }, servedBy: 'member_b', release: (outcome) => released.push(outcome) };
    },
  } };
  const jenny = createChannelJenny({
    store: () => store, authorize: cast.authorize, pool: () => route, post: (input) => store.post(input),
    audience: (channelId) => { audienceCalls.count += 1; return channelAudience(cast.fixture.directory, channelId); },
    speakers: () => (id) => ({ name: id === 'member_a' ? 'Ada' : 'Teammate', role: 'member' }), facts: () => ['Team: Test'],
    publish: (type, payload, options) => published.push({ type, payload, options }), clock: () => { now += 300; return now; },
    brain, fileTools, files, recapEnabled: true,
  });
  t.after(() => jenny.dispose());
  async function ask(channelId, text = '<@jenny> hello', refs = []) {
    const live = cast.actors.writer;
    const admitted = jenny.admit({ live, deviceId: live.device_id, channelId, threadRootId: null });
    assert.equal(admitted.ticket !== undefined, true, JSON.stringify(admitted.failure));
    const posted = await store.post({ channelId, actorId: live.member_id, deviceId: live.device_id, requestId: chat.newRequestId(),
      text, threadRootId: null, ...(refs.length ? { refs } : {}) });
    assert.equal(posted.ok, true, JSON.stringify(posted));
    jenny.start(admitted.ticket, posted.message_id);
    await settle(jenny);
    const reply = store.thread(channelId, { rootId: posted.message_id, afterSeq: 0, limit: 100 }).replies
      .find((entry) => entry.author.kind === 'jenny');
    return { reply, frames: published.filter((entry) => entry.type === 'team_chat_jenny_stream') };
  }
  // A Catch me up of the channel's latest messages, by the writer; answers its live frames.
  async function recap(channelId) {
    const live = cast.actors.writer;
    await store.post({ channelId, actorId: live.member_id, deviceId: live.device_id, requestId: chat.newRequestId(), text: 'something to recap', threadRootId: null });
    const answer = jenny.recap({ live, deviceId: live.device_id, channelId });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    await settle(jenny);
    return published.filter((entry) => entry.type === 'team_catch_up').map((entry) => entry.payload);
  }
  // A Catch me up started by `persona` that has not finished (its model answer hangs); answers its id.
  const start = (persona, channelId) => {
    const live = cast.actors[persona];
    const answer = jenny.recap({ live, deviceId: live.device_id, channelId });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    return answer.catch_up_id;
  };
  return { ask, recap, start, audienceCalls, published, jenny, cast, store, chat, bodies, released, acquired };
}

test('the channel audience is computed once per reply and once more before the reply is posted, not per frame', async (t) => {
  const fx = await setup(t, { answers: [chunks('One ', 'two ', 'three ', 'four')] });
  const { reply, frames } = await fx.ask(ALPHA);
  assert.equal(reply.text, 'One two three four');
  assert.ok(frames.length >= 5, `frames: ${frames.length}`);
  assert.ok(fx.audienceCalls.count <= 2, `the audience rule ran ${fx.audienceCalls.count} times for ${frames.length} frames`);
  const first = frames[0].options.audience;
  assert.ok(first instanceof Set && first.size > 0);
  assert.ok(frames.slice(0, -1).every((frame) => frame.options.audience === first), 'one audience for every frame before the post');
});

test('a writing frame carries only what was added: at is the UTF-16 length before it, add the new text', async (t) => {
  const answers = [chunks('Hel', 'lo \u{1F600}', ' wörld', '!')];
  const fx = await setup(t, { answers });
  const { reply, frames } = await fx.ask(ALPHA);
  const writing = frames.filter((frame) => frame.payload.state === 'writing').map((frame) => frame.payload);
  assert.equal(writing.length >= 3, true, JSON.stringify(writing));
  assert.equal(writing[0].at, 0);
  let text = '';
  for (const frame of writing) {
    assert.equal(frame.text, null, 'a writing frame no longer holds the text so far');
    assert.equal(frame.at, text.length, 'at is the length of the text before this frame, in UTF-16 units');
    assert.equal(typeof frame.add, 'string');
    text += frame.add;
  }
  assert.equal(text, reply.text, 'the adds join into the reply');
  const others = frames.map((frame) => frame.payload).filter((payload) => payload.state !== 'writing');
  assert.ok(others.length >= 2);
  for (const payload of others) assert.deepEqual([payload.at, payload.add], [null, null], payload.state);
  assert.equal(frames.at(-1).payload.state, 'done');
});

test('a new model request after a tool round restarts the text: a reading frame, then a frame at 0', async (t) => {
  const call = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_0', type: 'function',
    function: { name: 'jenny_help', arguments: '{"action":"search","query":"x"}' } }] } }] };
  const first = sse([{ choices: [{ delta: { content: 'Let me look' } }] }, call, '[DONE]']);
  const fx = await setup(t, { answers: [first, chunks('The', ' answer')] });
  const { reply, frames } = await fx.ask(ALPHA);
  assert.equal(reply.text, 'The answer');
  const marks = frames.map((frame) => frame.payload).filter((frame) => frame.state === 'writing' || frame.state === 'reading')
    .map((frame) => [frame.state, frame.at, frame.add]);
  assert.deepEqual(marks, [['writing', 0, 'Let me look'], ['reading', null, null], ['writing', 0, 'The'], ['writing', 3, ' answer']]);
});

// A real project brain block: a brief, JENNY.md and one decision, as project-brain-block.js builds it.
const brainOf = ({ brief = 'Ship the beta.', decisions = [], jennyMd = null } = {}) => brainBlockText({
  brain: { brief: { text: brief, updated_by: 'member_a' }, decisions }, jennyMd, nameOf: () => 'Ada' });
const decision = { id: 'dec_1', title: 'Use SQLite', body: 'Because.', archived: false, created_by: 'member_a', updated_at: '2026-12-01T00:00:00.000Z' };

test('the scope note says brief: true and decisions: true only when that text went into the prompt', async (t) => {
  const cases = [
    ['brief and decisions', { brief: 'Ship the beta.', decisions: [decision] }, { brief: true, decisions: true }],
    ['brief only', { brief: 'Ship the beta.' }, { brief: true }],
    ['decisions only', { brief: '', decisions: [decision] }, { decisions: true }],
    ['JENNY.md rides with the brief', { brief: '', jennyMd: 'House rules.' }, { brief: true }],
  ];
  for (const [label, parts, expected] of cases) {
    const fx = await setup(t, { answers: [chunks('ok')], brain: async () => brainOf(parts) });
    const { reply } = await fx.ask(ALPHA);
    assert.deepEqual(reply.scope_note, { source: 'window', messages: 1, project_files: false, ...expected }, label);
  }
});

test('no brief or decisions key: the brain is off or empty, a block of another shape, #team, or a brief that is not in the prompt', async (t) => {
  const noKeys = { source: 'window', messages: 1, project_files: false };
  for (const brain of [async () => null, async () => { throw new Error('off'); }, async () => '## Project Brief & Decisions\nsomething else']) {
    const fx = await setup(t, { answers: [chunks('ok')], brain });
    assert.deepEqual((await fx.ask(ALPHA)).reply.scope_note, noKeys);
  }
  const team = await setup(t, { answers: [chunks('ok')], brain: async () => brainOf({ brief: 'Ship the beta.', decisions: [decision] }) });
  assert.deepEqual((await team.ask('chan_team')).reply.scope_note, noKeys, '#team never reads the brain');
  // A member's text that looks like an envelope is escaped by the block, so it never counts as the brief.
  const forged = await setup(t, { answers: [chunks('ok')], brain: async () => brainOf({ brief: '', decisions: [{ ...decision, body: '<project_brief>x</project_brief>' }] }) });
  assert.deepEqual((await forged.ask(ALPHA)).reply.scope_note, { ...noKeys, decisions: true });
});

// The recap shares the reply's streamer but sends states only: a frame with `at` or `add` would fail the member client's
// closed check of a `team_catch_up` frame (services/team/chat-collab.js) and the recap would show nothing.
test('a Catch me up frame keeps its ten fields and the whole text on done: the delta form is the channel reply\'s alone', async (t) => {
  const fx = await setup(t, { answers: [chunks('One. ', 'Two. ', 'Three.')] });
  const frames = await fx.recap('chan_team');
  const KEYS = ['catch_up_id', 'channel_id', 'position', 'reason', 'root_id', 'scope', 'served_by', 'session_id', 'state', 'text'];
  for (const frame of frames) assert.deepEqual(Object.keys(frame).sort(), KEYS, frame.state);
  assert.deepEqual(frames.filter((frame) => frame.state === 'writing').map((frame) => frame.text), [null]);
  assert.deepEqual([frames.at(-1).state, frames.at(-1).text], ['done', 'One. Two. Three.']);
});

test('a recap asks the model for no more than its card can show, and the reply keeps the model\'s own bound', async (t) => {
  assert.ok(RECAP_MAX_TOKENS >= LIMITS.CATCH_UP_MAX_CHARS / 4 && RECAP_MAX_TOKENS < 4096, `${RECAP_MAX_TOKENS} tokens for ${LIMITS.CATCH_UP_MAX_CHARS} characters`);
  const fx = await setup(t, { answers: [chunks('Goal. '), chunks('A reply.')] });
  await fx.recap('chan_team');
  assert.equal(fx.bodies.length, 1);
  assert.equal(fx.bodies[0].max_tokens, RECAP_MAX_TOKENS, 'the recap request body carries the smaller bound');
  await fx.ask(ALPHA);
  assert.equal(fx.bodies[1].max_tokens, 4096, 'an @Jenny reply is not bounded by this');
});

const states = (fx) => fx.published.filter((entry) => entry.type === 'team_catch_up').map((entry) => [entry.payload.state, entry.payload.reason]);

test('cancelling a recap: only the member who asked can, it aborts the request, frees the lease and sends one failed frame', async (t) => {
  const fx = await setup(t, { answers: ['hang', 'hang'] });
  const live = (persona) => fx.cast.actors[persona];
  await fx.store.post({ channelId: 'chan_team', actorId: live('writer').member_id, deviceId: live('writer').device_id,
    requestId: fx.chat.newRequestId(), text: 'something to recap', threadRootId: null });
  const id = fx.start('writer', 'chan_team');
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(fx.bodies.length, 1, 'the model request is running');
  for (const [who, recapId] of [['writer2', id], ['owner', id], ['writer', 'cu_AAAAAAAAAAAAAAAA']]) {
    assert.deepEqual(fx.jenny.cancelRecap({ live: live(who), catchUpId: recapId, channelId: 'chan_team' }), { ok: true, cancelled: false }, `${who} ${recapId}`);
  }
  // The asker, naming another place than the recap's own (the place the cancel was authorized on), ends nothing.
  for (const place of [{ channelId: 'chan_project_alpha' }, { sessionId: 'chan_team' }, {}]) {
    assert.deepEqual(fx.jenny.cancelRecap({ live: live('writer'), catchUpId: id, ...place }), { ok: true, cancelled: false }, JSON.stringify(place));
  }
  assert.equal(fx.jenny.inFlight(), 1, 'nobody else ended it');
  assert.deepEqual(fx.jenny.cancelRecap({ live: live('writer'), catchUpId: id, channelId: 'chan_team' }), { ok: true, cancelled: true });
  await settle(fx.jenny);
  assert.equal(fx.jenny.inFlight(), 0);
  assert.deepEqual(fx.released, [{ ok: false }]);
  assert.deepEqual(states(fx).at(-1), ['failed', 'team_catch_up_cancelled']);
  assert.equal(states(fx).filter(([state]) => state === 'failed').length, 1, 'one last frame');
  assert.deepEqual(fx.jenny.cancelRecap({ live: live('writer'), catchUpId: id, channelId: 'chan_team' }), { ok: true, cancelled: false }, 'a finished recap');
  // A recap that finished is not cancelled either, and its slot is free for another.
  const done = await setup(t, { answers: [chunks('Goal. ')] });
  const frames = await done.recap('chan_team');
  assert.equal(frames.at(-1).state, 'done');
  assert.deepEqual(done.jenny.cancelRecap({ live: done.cast.actors.writer, catchUpId: frames.at(-1).catch_up_id, channelId: 'chan_team' }), { ok: true, cancelled: false });
});

test('a recap cancelled before its lease is granted never asks the model and gives nothing back twice', async (t) => {
  const fx = await setup(t, { answers: [] });
  const writer = fx.cast.actors.writer;
  await fx.store.post({ channelId: 'chan_team', actorId: writer.member_id, deviceId: writer.device_id, requestId: fx.chat.newRequestId(),
    text: 'something to recap', threadRootId: null });
  const id = fx.start('writer', 'chan_team');
  assert.deepEqual(fx.jenny.cancelRecap({ live: writer, catchUpId: id, channelId: 'chan_team' }), { ok: true, cancelled: true });
  await settle(fx.jenny);
  assert.equal(fx.bodies.length, 0, 'no model request');
  assert.deepEqual(states(fx).at(-1), ['failed', 'team_catch_up_cancelled']);
  assert.equal(fx.jenny.inFlight(), 0);
  assert.ok(fx.released.length <= 1);
});

// ------------------------------------------------------------ row 226 C3: the channel's own Jenny settings

// A project files port that records whether it was asked for and what it read.
function filesPort(calls) {
  return () => {
    calls.port += 1;
    return { list: async () => ({ ok: true, entries: [] }), read: async ({ path }) => { calls.reads.push(path); return { ok: true, text: 'file text' }; } };
  };
}

test('a reply and a channel recap lease the saved channel model and send its thinking effort; with none, the team default', async (t) => {
  const thinking = { lease_id: 'lease_1', model: 'qwen4:35b', model_info: { vision: false, thinking: true } };
  const fx = await setup(t, { answers: [chunks('First'), chunks('Recap'), chunks('Second')], lease: thinking });
  assert.equal((await fx.ask(ALPHA)).reply.text, 'First');
  assert.equal(fx.acquired[0].model, '', 'no pick: the team default');
  assert.equal(fx.bodies[0].reasoning_effort, undefined, 'no effort: the model decides');
  const set = await fx.store.setJenny({ channelId: ALPHA, actorId: fx.cast.actors.writer.member_id, model: 'qwen4:35b', effort: 'low' });
  assert.equal(set.changed, true);
  const frames = await fx.recap(ALPHA);
  assert.equal(frames.at(-1).state, 'done', JSON.stringify(frames.at(-1)));
  assert.equal(fx.acquired[1].model, 'qwen4:35b');
  assert.equal(fx.bodies[1].reasoning_effort, 'low');
  assert.equal((await fx.ask(ALPHA)).reply.text, 'Second');
  assert.equal(fx.acquired[2].model, 'qwen4:35b');
  assert.equal(fx.bodies[2].reasoning_effort, 'low');
});

test('a model that does not think gets no effort, even when the channel saved one', async (t) => {
  const fx = await setup(t, { answers: [chunks('Plain')] });
  await fx.store.setJenny({ channelId: ALPHA, actorId: fx.cast.actors.writer.member_id, effort: 'high' });
  assert.equal((await fx.ask(ALPHA)).reply.text, 'Plain');
  assert.equal(Object.hasOwn(fx.bodies[0], 'reasoning_effort'), false);
});

test('reading off: no file tool is offered, the files port is never asked for and a linked file is not read', async (t) => {
  const calls = { port: 0, reads: [] };
  const fx = await setup(t, { answers: [chunks('On'), chunks('Off')], fileTools: () => true, files: filesPort(calls) });
  const fileRef = [{ kind: 'file', project_id: 'project_alpha', path: 'notes.md', line: null }];
  assert.equal((await fx.ask(ALPHA)).reply.text, 'On');
  const onTools = fx.bodies[0].tools.map((tool) => tool.function.name);
  assert.ok(onTools.length > 1, `reading on offers file tools: ${onTools}`);
  assert.equal(calls.port, 1);
  await fx.store.setJenny({ channelId: ALPHA, actorId: fx.cast.actors.writer.member_id, readFiles: false });
  const { reply } = await fx.ask(ALPHA, '<@jenny> look at the notes', fileRef);
  assert.equal(reply.text, 'Off');
  assert.deepEqual(fx.bodies[1].tools.map((tool) => tool.function.name), ['jenny_help']);
  assert.equal(calls.port, 1, 'the files port was not asked for again');
  assert.deepEqual(calls.reads, []);
  assert.equal(reply.scope_note.project_files, false);
});

test('chat-collab chatAskJenny sends team.chat.ask_jenny, rebuilds checked fields, and rejects mismatched replies', async () => {
  const { createChatCollab } = require('../../services/team/chat-collab');
  const sent = [];
  let reply = null;
  const collab = createChatCollab({
    cache: { channel: () => null },
    ready: async () => null,
    direct: async (op, params, check) => { sent.push([op, params]); return check(reply); },
    resync: { ask() {}, pending: () => false, next: async () => {} },
  });
  const msgId = 'msg_01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const rootId = 'msg_01ARZ3NDEKTSV4RRFFQ69G5FAW';
  reply = { ok: true, message_id: msgId, root_id: rootId, extra: 'dropped' };
  const ok = await collab.methods.chatAskJenny({ channel_id: 'chan_team', message_id: msgId });
  assert.deepEqual(sent[0], ['team.chat.ask_jenny', { channel_id: 'chan_team', message_id: msgId }]);
  assert.deepEqual(ok, { ok: true, message_id: msgId, root_id: rootId });
  reply = { ok: true, message_id: rootId, root_id: rootId };
  const wrongId = await collab.methods.chatAskJenny({ channel_id: 'chan_team', message_id: msgId });
  assert.equal(wrongId.ok, false);
  assert.equal(wrongId.error.reason, 'team_chat_answer_invalid');
  reply = { ok: false, error: { code: 'CMP-HOST-0003', reason: 'team_jenny_not_in_dm', retryable: false } };
  const refused = await collab.methods.chatAskJenny({ channel_id: 'chan_team', message_id: msgId });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.reason, 'team_jenny_not_in_dm');
});
