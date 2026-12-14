'use strict';

// Row 223 Phase 3: the @Jenny channel coordinator (server/team/channel-jenny.js) as a security boundary, over the
// shared ten-persona cast's real authorizer and audience rule, a real chat store, a scripted pool scheduler and, at
// the end, the real pool composition's channel route. What the parts do alone (stream parser, tools, context) is in
// team-channel-jenny-parts.test.js.

const assert = require('node:assert/strict');
const test = require('node:test');

const { chatBucket } = require('../../server/team/authorize');
const { createChannelJenny, channelJennyEnabled } = require('../../server/team/channel-jenny');
const { LIMITS } = require('../../server/team/collab-contract');
const { channelAudience } = require('../../server/team/project-visibility');
const { createCollabCast } = require('./helpers/team-collab-cast');
const { pollUntil } = require('./helpers/poll-wait');
const { createChatFixture } = require('./helpers/team-chat-fixture');
const { composePool, model } = require('./helpers/team-pool-fixture');
require('./helpers/no-disk-flush').stubForFile();

const [ALPHA, SECRET, FILE_SECRET] = ['chan_project_alpha', 'zebra-quartz-71', 'file-text-kiwi-55'];
const sse = (frames) => frames.map((frame) => `data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`).join('');
const textAnswer = (text) => sse([{ choices: [{ delta: { content: text } }] }, '[DONE]']);
const toolAnswer = (calls) => sse([{ choices: [{ delta: { tool_calls: calls.map((call, index) => ({ index, id: `call_${index}`,
  type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } })) } }] }, '[DONE]']);
const tick = () => new Promise((resolve) => { setImmediate(resolve); });
const settle = (jenny) => pollUntil(() => jenny.inFlight() === 0, { timeoutMs: 3000, stepMs: 2 });

// A scheduler that answers each job with the next scripted stream; records every request body and cancel.
function scriptedScheduler(answers) {
  const [bodies, cancelled] = [[], []];
  let jobs = 0;
  return {
    bodies, cancelled,
    createJob(_leaseId, { requestBytes }) {
      bodies.push(JSON.parse(requestBytes.toString('utf8')));
      jobs += 1;
      return { ok: true, job: { job_id: `job_${jobs}` } };
    },
    watchJob(jobId, listener) {
      const answer = answers.shift() ?? textAnswer('fallback');
      let live = true;
      setImmediate(() => {
        if (!live) return;
        if (answer === 'hang') return;
        listener({ type: 'data', bytes: Buffer.from(answer) });
        if (live) listener({ type: 'state', state: 'done' });
      });
      return () => { live = false; };
    },
    cancelJob(jobId) { cancelled.push(jobId); },
  };
}

// The coordinator over the cast, a real chat store and a scripted pool.
async function setup(t, { answers = [], fileTools = false, enabled = true, withPool = true, authorize = null, brain = null,
  conversations = null, recapEnabled = true } = {}) {
  const cast = createCollabCast();
  const chat = createChatFixture(t);
  const store = chat.openStore();
  for (const id of ['chan_team', ALPHA, 'chan_project_beta']) await chat.createChannel(store, id);
  const custom = await store.createCustomChannel({ actorId: 'member_owner', deviceId: 'device_owner', requestId: 'req_custom',
    name: 'general chat' });
  const sub = await store.createSubChannel({ actorId: 'member_a', deviceId: 'device_a', requestId: 'req_sub',
    projectId: 'project_alpha', name: 'design' });
  assert.equal(custom.ok && sub.ok, true);
  const scheduler = scriptedScheduler(answers);
  const acquired = [];
  const released = [];
  const route = {
    scheduler,
    channelRoute: {
      async acquire(input) {
        acquired.push(input);
        return { lease: { lease_id: 'lease_1', model: 'alpha' }, servedBy: 'member_b', release: (outcome) => released.push(outcome) };
      },
    },
  };
  const published = [];
  const logs = [];
  const fileCalls = [];
  const posts = [];
  const brainCalls = [];
  const files = (actor) => ({
    list: async (params) => { fileCalls.push(['list', actor, params]); return { ok: true, entries: [{ path: 'notes.txt', kind: 'file', size: 9 }], next_cursor: null, total: 1, capped: false }; },
    read: async (params) => { fileCalls.push(['read', actor, params]); return { ok: true, path: params.path, size: 9, text: FILE_SECRET, truncated: false, binary: false }; },
  });
  const audience = (channelId) => channelAudience(cast.fixture.directory, channelId);
  const jenny = createChannelJenny({
    store: () => store, authorize: authorize ? authorize(cast) : cast.authorize, audience, pool: () => (withPool ? route : null),
    post: (input) => { posts.push(input); return store.post(input); }, files, guide: { search: () => ({ ok: true, results: [] }), read: () => ({ ok: false }) },
    fileTools: () => fileTools, speakers: () => (id) => ({ name: id === 'member_a' ? 'Ada' : 'Teammate', role: 'member' }),
    facts: () => ['Team: Test'], publish: (type, payload, options) => published.push({ type, payload, options }),
    logger: (level, event, fields) => logs.push(JSON.stringify([level, event, fields])), enabled, recapEnabled, conversations,
    brain: async (projectId) => { brainCalls.push(projectId); return brain ? brain(projectId) : null; },
  });
  t.after(() => jenny.dispose());
  // Posts as a persona, admitting Jenny the way the chat dispatcher does; answers { admitted, message, failure }.
  async function ask(persona, channelId, { text = `<@jenny> ${SECRET}`, threadRootId = null } = {}) {
    const live = cast.actors[persona];
    const admitted = jenny.admit({ live, deviceId: live.device_id, channelId, threadRootId });
    if (admitted.failure) return { failure: admitted.failure.error.reason };
    const posted = await store.post({ channelId, actorId: live.member_id, deviceId: live.device_id, requestId: chat.newRequestId(),
      text, threadRootId });
    assert.equal(posted.ok, true, JSON.stringify(posted));
    jenny.start(admitted.ticket, posted.message_id);
    return { message: posted };
  }
  return { cast, chat, store, jenny, scheduler, acquired, released, published, logs, fileCalls, audience, ask, posts, brainCalls,
    custom: custom.channel_id, sub: sub.channel_id };
}

const repliesOf = (store, channelId, rootId) => store.thread(channelId, { rootId, afterSeq: 0, limit: 100 }).replies
  .filter((reply) => reply.author.kind === 'jenny');

test('who may ask: every persona on #team, a project channel, another project and a direct conversation', async (t) => {
  const fx = await setup(t);
  const admitOf = (persona, channelId) => {
    const live = fx.cast.actors[persona];
    const answer = fx.jenny.admit({ live, deviceId: live.device_id, channelId, threadRootId: null });
    if (answer.ticket) fx.jenny.cancel(answer.ticket);
    return answer.ticket ? 'ok' : answer.failure.error.reason;
  };
  const dm = fx.cast.resources.channel('dm_writer_writer2').id;
  const expected = {
    // persona: [#team, project_alpha channel, project_alpha sub-channel, project_beta channel, direct]
    owner: ['ok', 'ok', 'ok', 'team_chat_not_found', 'team_jenny_not_in_dm'],
    admin: ['ok', 'ok', 'ok', 'team_chat_not_found', 'team_jenny_not_in_dm'],
    writer: ['ok', 'ok', 'ok', 'team_chat_not_found', 'team_jenny_not_in_dm'],
    writer2: ['ok', 'ok', 'ok', 'team_chat_not_found', 'team_jenny_not_in_dm'],
    reader: ['ok', 'team_jenny_forbidden', 'team_jenny_forbidden', 'team_chat_not_found', 'team_jenny_not_in_dm'],
    read_only: ['team_jenny_forbidden', 'team_jenny_forbidden', 'team_jenny_forbidden', 'team_jenny_forbidden', 'team_jenny_not_in_dm'],
    pending: ['member_pending', 'member_pending', 'member_pending', 'member_pending', 'team_jenny_not_in_dm'],
    revoked: ['member_revoked', 'member_revoked', 'member_revoked', 'member_revoked', 'team_jenny_not_in_dm'],
    invite: ['team_jenny_forbidden', 'team_jenny_forbidden', 'team_jenny_forbidden', 'team_jenny_forbidden', 'team_jenny_not_in_dm'],
    outsider: ['ok', 'team_chat_not_found', 'team_chat_not_found', 'ok', 'team_jenny_not_in_dm'],
  };
  assert.deepEqual(Object.keys(expected), fx.cast.PERSONAS);
  for (const [persona, row] of Object.entries(expected)) {
    assert.deepEqual([admitOf(persona, 'chan_team'), admitOf(persona, ALPHA), admitOf(persona, fx.sub),
      admitOf(persona, 'chan_project_beta'), admitOf(persona, dm)], row, persona);
  }
  assert.equal(fx.jenny.inFlight(), 0, 'every cancelled ticket was given back');
});

test('off: the kill switches, a host with no pool, and a disposed coordinator answer team_jenny_unavailable', async (t) => {
  assert.equal(channelJennyEnabled({}), true);
  assert.equal(channelJennyEnabled({ JENNY_ENABLE_TEAM_CHANNEL_JENNY: '0' }), false);
  assert.equal(channelJennyEnabled({ JENNY_ENABLE_TEAM_COLLAB: '0' }), false);
  for (const options of [{ enabled: false }, { withPool: false }]) {
    const fx = await setup(t, options);
    assert.deepEqual(await fx.ask('writer', 'chan_team'), { failure: 'team_jenny_unavailable' });
  }
  const fx = await setup(t);
  fx.jenny.dispose();
  assert.deepEqual(await fx.ask('writer', 'chan_team'), { failure: 'team_jenny_unavailable' });
});

test('a main-channel ask gets the first reply of a thread under it; the stream goes to the channel audience only', async (t) => {
  const fx = await setup(t, { answers: [textAnswer('Hello from Jenny')] });
  const { message } = await fx.ask('writer', ALPHA);
  await settle(fx.jenny);
  const [reply] = repliesOf(fx.store, ALPHA, message.message_id);
  assert.equal(reply.text, 'Hello from Jenny');
  assert.equal(reply.thread_root_id, message.message_id);
  assert.equal(reply.author.member_id, 'member_a');
  assert.equal(reply.served_by, 'member_b');
  assert.deepEqual(reply.scope_note, { source: 'window', messages: 1, project_files: false });
  const frames = fx.published.filter((entry) => entry.type === 'team_chat_jenny_stream');
  const states = frames.map((frame) => frame.payload.state).filter((state, at, all) => state !== all[at - 1]);
  assert.equal(states[0], 'waiting');
  assert.equal(states.at(-1), 'done');
  assert.ok(states.every((state) => ['waiting', 'writing', 'done'].includes(state)), states.join());
  assert.equal(frames.at(-1).payload.message_id, reply.id);
  const members = [...fx.audience(ALPHA)].sort();
  for (const frame of frames) {
    assert.deepEqual([...frame.options.audience].sort(), members);
    assert.equal(frame.options.ephemeral, true);
  }
  assert.ok(!members.includes('member_out'), 'another project\'s member never hears the stream');
  assert.deepEqual(fx.released, [{ ok: true }]);
});

test('an ask inside a thread is answered in that thread; one reply per thread at a time', async (t) => {
  const fx = await setup(t, { answers: ['hang', textAnswer('second')] });
  const root = await fx.store.post({ channelId: 'chan_team', actorId: 'member_a', deviceId: 'device_a', requestId: 'req_root', text: 'root' });
  const first = await fx.ask('writer', 'chan_team', { threadRootId: root.message_id });
  assert.ok(first.message);
  assert.deepEqual(await fx.ask('writer2', 'chan_team', { threadRootId: root.message_id }), { failure: 'team_jenny_busy' });
  fx.jenny.dispose();
  await settle(fx.jenny);
  assert.equal(repliesOf(fx.store, 'chan_team', root.message_id).length, 0, 'an aborted reply posts nothing');
  assert.deepEqual(fx.released, [{ ok: false }]);
});

test('busy bounds: two replies per member, eight on the host', async (t) => {
  const fx = await setup(t, { answers: Array(12).fill('hang') });
  assert.ok((await fx.ask('writer', 'chan_team')).message);
  assert.ok((await fx.ask('writer', 'chan_team')).message);
  assert.deepEqual(await fx.ask('writer', 'chan_team'), { failure: 'team_jenny_busy' });
  for (const persona of ['owner', 'owner', 'admin', 'admin', 'writer2', 'writer2']) assert.ok((await fx.ask(persona, 'chan_team')).message, persona);
  assert.equal(fx.jenny.inFlight(), LIMITS.JENNY_IN_FLIGHT_MAX);
  assert.deepEqual(await fx.ask('outsider', 'chan_team'), { failure: 'team_jenny_busy' });
});

test('#team and a custom channel never see project files: no file tool offered and the files port is never called', async (t) => {
  for (const channel of ['chan_team', 'custom']) {
    const fx = await setup(t, { fileTools: true, answers: [toolAnswer([{ name: 'read_file', args: { path: 'notes.txt' } }]), textAnswer('done')] });
    const channelId = channel === 'custom' ? fx.custom : channel;
    await fx.ask('writer', channelId);
    await settle(fx.jenny);
    assert.deepEqual(fx.scheduler.bodies[0].tools.map((tool) => tool.function.name), ['jenny_help'], channel);
    assert.match(fx.scheduler.bodies[0].messages[0].content, /cannot read project files/u);
    assert.equal(fx.fileCalls.length, 0, `${channel}: the files port was never asked`);
    const toolTurn = fx.scheduler.bodies[1].messages.find((entry) => entry.role === 'tool');
    assert.match(toolTurn.content, /^Not available:/u);
    assert.ok(!JSON.stringify(fx.scheduler.bodies).includes(FILE_SECRET));
  }
});

test('a project channel reads its files through the asker\'s own device; write tools are refused by name', async (t) => {
  const writes = ['write_file', 'edit_file', 'run_command', 'apply_patch', 'bash'];
  const fx = await setup(t, { fileTools: true, answers: [
    toolAnswer([{ name: 'read_file', args: { path: 'notes.txt' } }, ...writes.slice(0, 3).map((name) => ({ name, args: { path: 'x' } }))]),
    toolAnswer(writes.slice(3).map((name) => ({ name, args: { command: 'rm -rf /' } }))), textAnswer('read it')] });
  const { message } = await fx.ask('writer', fx.sub);
  await settle(fx.jenny);
  assert.deepEqual(fx.scheduler.bodies[0].tools.map((tool) => tool.function.name).sort(),
    ['glob_files', 'grep_search', 'jenny_help', 'list_dir', 'read_file']);
  assert.deepEqual(fx.fileCalls.map(([kind, actor, params]) => [kind, actor.device_id, params.project_id]),
    [['read', fx.cast.actors.writer.device_id, 'project_alpha']]);
  const tools = fx.scheduler.bodies[2].messages.filter((entry) => entry.role === 'tool').map((entry) => entry.content);
  assert.equal(tools[0].includes(FILE_SECRET), true);
  assert.equal(tools.slice(1).every((content) => content.startsWith('Not available:')), true);
  const [reply] = repliesOf(fx.store, fx.sub, message.message_id);
  assert.deepEqual(reply.scope_note, { source: 'window', messages: 1, project_files: true });
  // F9: files offered but never opened are not claimed on the reply line.
  const idle = await setup(t, { fileTools: true, answers: [textAnswer('no files needed')] });
  const asked = await idle.ask('writer', idle.sub).then(async (answer) => { await settle(idle.jenny); return answer; });
  assert.equal(repliesOf(idle.store, idle.sub, asked.message.message_id)[0].scope_note.project_files, false);
});

test('the pool lease is asked with the channel audience for every channel kind', async (t) => {
  const fx = await setup(t, { answers: Array(4).fill(textAnswer('ok')) });
  for (const channelId of ['chan_team', fx.custom, ALPHA, fx.sub]) {
    await fx.ask('writer', channelId);
    await settle(fx.jenny);
  }
  assert.equal(fx.acquired.length, 4);
  for (const input of fx.acquired) {
    assert.deepEqual([...input.audience()].sort(), [...fx.audience(input.channelId)].sort(), input.channelId);
  }
  const alpha = fx.acquired.find((input) => input.channelId === ALPHA).audience();
  assert.equal(alpha.has('member_out'), false);
  assert.equal(fx.acquired.find((input) => input.channelId === 'chan_team').audience().has('member_out'), true);
});

test('rights are asked again: a writer demoted after the lease gets no reply and the lease ends failed', async (t) => {
  let demoted = false;
  const fx = await setup(t, { answers: [textAnswer('should not post')], authorize: (cast) => (actor, action, resource) => (
    demoted && action === 'chat.jenny.project' ? { ok: false, error: { reason: 'team_project_read_only' } } : cast.authorize(actor, action, resource)) });
  const original = fx.acquired.push.bind(fx.acquired);
  fx.acquired.push = (input) => { demoted = true; return original(input); };
  const { message } = await fx.ask('writer', ALPHA);
  await settle(fx.jenny);
  assert.equal(repliesOf(fx.store, ALPHA, message.message_id).length, 0);
  assert.equal(fx.published.at(-1).payload.state, 'failed');
  assert.equal(fx.published.at(-1).payload.reason, 'team_jenny_forbidden');
  assert.deepEqual(fx.released, [{ ok: false }]);
});

test('a channel archived after the lease gets no model request and no reply; the lease ends failed', async (t) => {
  const fx = await setup(t, { answers: [textAnswer('should not post')] });
  const original = fx.acquired.push.bind(fx.acquired);
  fx.acquired.push = (input) => { fx.store.archiveChannel({ channelId: ALPHA }); return original(input); };
  await fx.ask('writer', ALPHA);
  await settle(fx.jenny);
  assert.equal(fx.scheduler.bodies.length, 0, 'no model request once the channel is archived');
  assert.deepEqual([fx.published.at(-1).payload.state, fx.published.at(-1).payload.reason], ['failed', 'team_chat_archived']);
  assert.deepEqual(fx.released, [{ ok: false }]);
});

test('the last model request offers no tools, so a model that keeps calling tools still answers', async (t) => {
  const loop = toolAnswer([{ name: 'jenny_help', args: { action: 'search', query: 'roles' } }]);
  const fx = await setup(t, { answers: [...Array(LIMITS.JENNY_MODEL_REQUESTS_MAX - 1).fill(loop), textAnswer('final')] });
  const { message } = await fx.ask('writer', 'chan_team');
  await settle(fx.jenny);
  assert.equal(fx.scheduler.bodies.length, LIMITS.JENNY_MODEL_REQUESTS_MAX);
  assert.equal(fx.scheduler.bodies.at(-1).tools, undefined);
  assert.equal(repliesOf(fx.store, 'chan_team', message.message_id)[0].text, 'final');
});

test('context bounds hold end to end and no log line carries words, names, paths or replies', async (t) => {
  const fx = await setup(t, { answers: [textAnswer(`reply ${SECRET}`)] });
  const root = await fx.store.post({ channelId: 'chan_team', actorId: 'member_a', deviceId: 'device_a', requestId: 'req_r', text: `root ${SECRET}` });
  for (let i = 0; i < 50; i += 1) {
    await fx.store.post({ channelId: 'chan_team', actorId: 'member_b', deviceId: 'device_b', requestId: `req_${i}`,
      text: `${'long words '.repeat(120)} ${i}`, threadRootId: root.message_id });
  }
  await fx.ask('writer', 'chan_team', { threadRootId: root.message_id });
  await settle(fx.jenny);
  const [body] = fx.scheduler.bodies;
  const sent = body.messages.slice(1).map((entry) => entry.content).join('');
  assert.ok(Buffer.byteLength(sent) <= LIMITS.CHANNEL_THREAD_READ_BYTES + 1024, `thread scope sent ${Buffer.byteLength(sent)} bytes`);
  assert.ok(sent.includes(`root ${SECRET}`), 'the root is always kept');
  assert.ok(!/ 0<\/channel_message>/u.test(sent), 'the oldest replies go first');
  const reply = repliesOf(fx.store, 'chan_team', root.message_id)[0];
  assert.equal(reply.scope_note.source, 'thread');
  assert.ok(reply.scope_note.messages <= 41);
  assert.ok(fx.logs.length > 0);
  for (const line of fx.logs) {
    for (const forbidden of [SECRET, 'Ada', 'notes.txt', 'long words', FILE_SECRET]) assert.ok(!line.includes(forbidden), line);
  }
});

test('the real pool channel route: only a node of a member in the channel audience serves, and leaving it ends the lease', async (t) => {
  const audienceSet = new Set(['member_alice', 'member_bob']);
  const { pool, scheduler } = composePool(t);
  await pool.start();
  const outside = scheduler.registerNode({ deviceId: 'device_out', memberId: 'member_carol', slots: 1, models: [model('alpha')] });
  assert.equal(outside.ok, true);
  await assert.rejects(pool.channelRoute.acquire({ memberId: 'member_alice', channelId: ALPHA, rootId: 'msg_1',
    audience: () => audienceSet }), (error) => error.reason === 'channel_no_audience_node',
    'a node outside the audience is never a candidate');
  const inside = scheduler.registerNode({ deviceId: 'device_bob', memberId: 'member_bob', slots: 1, models: [model('alpha')] });
  assert.equal(inside.ok, true);
  const handle = await pool.channelRoute.acquire({ memberId: 'member_alice', channelId: ALPHA, rootId: 'msg_1', audience: () => audienceSet });
  assert.equal(handle.servedBy, 'member_bob');
  assert.equal(handle.lease.node_id, inside.node_id);
  assert.equal(pool.recheckLeases(), 0, 'still in the audience');
  audienceSet.delete('member_bob');
  assert.equal(pool.recheckLeases(), 1, 'the serving member left the channel: the lease ends');
  assert.ok(['cancelled', 'ended', 'failed'].includes(scheduler.getLease(handle.lease.lease_id).state));
  await tick();
});

// ---------------------------------------------------------------- Phase 4: the brain in project channels, Catch me up

const [BRAIN, RECAP_SECRET] = ['## Project Brief & Decisions\nBRAIN-CANARY-93\nsecond line', 'recap-words-orchid-44'];

const asker = (fx, persona, channelId, extra = {}) => {
  const live = fx.cast.actors[persona];
  return fx.jenny.recap({ live, deviceId: live.device_id, channelId, ...extra });
};
const say = async (fx, channelId, text, extra = {}) => (await fx.store.post({ channelId, actorId: 'member_a', deviceId: 'device_a',
  requestId: fx.chat.newRequestId(), text, ...extra })).message_id;
const catchUps = (fx) => fx.published.filter((entry) => entry.type === 'team_catch_up');
const reasonOf = (answer) => (answer.ok ? 'ok' : answer.error.reason);
const ended = (fx) => [catchUps(fx).at(-1).payload.state, catchUps(fx).at(-1).payload.reason];
const recapped = async (fx, persona, channelId, extra) => { const answer = asker(fx, persona, channelId, extra); await settle(fx.jenny); return answer; };

test('the brain: a project channel and a sub-channel reply read it; #team and a custom channel never ask for it', async (t) => {
  for (const channel of ['alpha', 'sub', 'team', 'custom']) {
    const fx = await setup(t, { brain: async () => BRAIN, answers: [textAnswer('ok')] });
    const channelId = { alpha: ALPHA, sub: fx.sub, team: 'chan_team', custom: fx.custom }[channel];
    await fx.ask('writer', channelId);
    await settle(fx.jenny);
    const system = fx.scheduler.bodies[0].messages[0].content;
    const project = channel === 'alpha' || channel === 'sub';
    assert.equal(system.endsWith(BRAIN), project, channel);
    assert.deepEqual(fx.brainCalls, project ? ['project_alpha'] : [], channel);
    assert.equal(JSON.stringify(fx.scheduler.bodies).includes('BRAIN-CANARY-93'), project, channel);
  }
});

test('a brain port that throws or answers nothing still gives a reply without brain text', async (t) => {
  for (const brain of [async () => { throw new Error('brain down'); }, async () => null]) {
    const fx = await setup(t, { brain, answers: [textAnswer('still answered')] });
    const { message } = await fx.ask('writer', ALPHA);
    await settle(fx.jenny);
    assert.equal(repliesOf(fx.store, ALPHA, message.message_id)[0].text, 'still answered');
    assert.match(fx.scheduler.bodies[0].messages[0].content, /This request:\nTeam: Test$/u);
  }
});

test('recap of a channel answers at once, then asks the model once with no tools and the transcript', async (t) => {
  const fx = await setup(t, { answers: [textAnswer('Goal\n- ship it')] });
  await say(fx, 'chan_team', `we decided ${RECAP_SECRET}`);
  const answer = await recapped(fx, 'writer', 'chan_team');
  assert.deepEqual(Object.keys(answer).sort(), ['catch_up_id', 'ok']);
  assert.equal(answer.ok, true);
  assert.match(answer.catch_up_id, /^cu_[A-Za-z0-9_-]+$/u);
  assert.equal(fx.scheduler.bodies.length, 1);
  const [body] = fx.scheduler.bodies;
  assert.ok(!body.tools || body.tools.length === 0, 'a recap offers no tool');
  assert.deepEqual(body.messages.map((entry) => entry.role), ['system', 'user']);
  assert.match(body.messages[0].content, /^## Catch me up\n/u);
  for (const heading of ['Goal', 'Key decisions', 'Files changed', 'Waiting now']) assert.ok(body.messages[0].content.includes(heading), heading);
  assert.ok(body.messages[1].content.includes(`we decided ${RECAP_SECRET}`));
  assert.deepEqual(fx.released, [{ ok: true }]);
});

test('recap who: #team and a custom channel take every active writing member; a project one only writers and admins', async (t) => {
  const open = { owner: 'ok', admin: 'ok', writer: 'ok', writer2: 'ok', reader: 'ok', outsider: 'ok', read_only: 'team_jenny_forbidden' };
  const project = { owner: 'ok', admin: 'ok', writer: 'ok', writer2: 'ok', reader: 'team_jenny_forbidden',
    read_only: 'team_jenny_forbidden', outsider: 'team_chat_not_found' };
  const allowed = await setup(t);
  const refused = await setup(t);
  for (const fx of [allowed, refused]) for (const channelId of ['chan_team', fx.custom, ALPHA, fx.sub]) await say(fx, channelId, 'hello');
  let okCount = 0;
  for (const [fx, wanted] of [[allowed, 'ok'], [refused, 'refusal']]) {
    for (const [name, channelId, table] of [['team', 'chan_team', open], ['custom', fx.custom, open], ['alpha', ALPHA, project], ['sub', fx.sub, project]]) {
      for (const [persona, expected] of Object.entries(table)) {
        if ((expected === 'ok') !== (wanted === 'ok')) continue;
        assert.equal(reasonOf(asker(fx, persona, channelId)), expected, `${persona} on ${name}`);
        if (expected === 'ok') { okCount += 1; await settle(fx.jenny); }
      }
    }
  }
  assert.equal(allowed.acquired.length, okCount, 'each allowed ask reached the pool once');
  assert.equal(refused.acquired.length, 0, 'a refused ask never reaches the pool');
  assert.equal(refused.scheduler.bodies.length, 0);
  assert.equal(catchUps(refused).length, 0);
  assert.equal(refused.jenny.inFlight(), 0);
});

test('recap refusals: a direct conversation, an archived channel, a reply or unknown id as the thread root; none spends a GPU turn', async (t) => {
  const fx = await setup(t);
  const [dm, root] = [fx.cast.resources.channel('dm_writer_writer2').id, await say(fx, 'chan_team', 'root')];
  const reply = await say(fx, 'chan_team', 'reply', { threadRootId: root });
  assert.equal(reasonOf(asker(fx, 'writer', dm)), 'team_jenny_not_in_dm');
  assert.equal(reasonOf(asker(fx, 'writer', 'chan_team', { rootId: reply })), 'team_catch_up_empty');
  assert.equal(reasonOf(asker(fx, 'writer', 'chan_team', { rootId: 'msg_missing_1' })), 'team_catch_up_empty');
  await fx.store.archiveChannel({ channelId: ALPHA });
  assert.equal(reasonOf(asker(fx, 'writer', ALPHA)), 'team_chat_archived');
  assert.equal(fx.acquired.length + fx.scheduler.bodies.length + catchUps(fx).length, 0);
  assert.equal(fx.jenny.inFlight(), 0);
  assert.equal(asker(fx, 'writer', 'chan_team', { rootId: root }).ok, true, 'a real thread root is accepted');
  await settle(fx.jenny);
});

test('recap is off with recapEnabled false, with no pool and once disposed', async (t) => {
  for (const options of [{ recapEnabled: false }, { withPool: false }, { disposed: true }]) {
    const fx = await setup(t, options);
    await say(fx, 'chan_team', 'hello');
    if (options.disposed) fx.jenny.dispose();
    assert.equal(reasonOf(asker(fx, 'writer', 'chan_team')), 'team_jenny_unavailable');
    assert.equal(fx.acquired.length, 0);
  }
});

test('recap busy: one per member per scope, and recaps share the per-member and host bounds with @Jenny replies', async (t) => {
  const fx = await setup(t, { answers: Array(20).fill('hang') });
  for (const channelId of ['chan_team', fx.custom, ALPHA]) await say(fx, channelId, 'hello');
  assert.equal(asker(fx, 'writer', 'chan_team').ok, true);
  assert.equal(reasonOf(asker(fx, 'writer', 'chan_team')), 'team_jenny_busy', 'the same scope while one runs');
  assert.equal(asker(fx, 'writer', fx.custom).ok, true, 'another scope is the second of two');
  assert.equal(reasonOf(asker(fx, 'writer', ALPHA)), 'team_jenny_busy', 'a member has two');
  assert.deepEqual(await fx.ask('writer', 'chan_team'), { failure: 'team_jenny_busy' });
  // An @Jenny reply in flight and one recap fill a member's two.
  assert.ok((await fx.ask('writer2', 'chan_team')).message);
  assert.equal(asker(fx, 'writer2', 'chan_team').ok, true);
  assert.equal(reasonOf(asker(fx, 'writer2', fx.custom)), 'team_jenny_busy');
  assert.equal(fx.jenny.inFlight(), 4);
  // Host bound: eight in flight in all.
  for (const persona of ['owner', 'admin']) {
    assert.equal(asker(fx, persona, 'chan_team').ok, true, persona);
    assert.equal(asker(fx, persona, fx.custom).ok, true, persona);
  }
  assert.equal(fx.jenny.inFlight(), LIMITS.JENNY_IN_FLIGHT_MAX);
  assert.equal(reasonOf(asker(fx, 'reader', 'chan_team')), 'team_jenny_busy');
  assert.deepEqual(await fx.ask('reader', 'chan_team'), { failure: 'team_jenny_busy' });
});

test('recap frames go to the asking member alone, live only, and end in done with the text, served_by and scope', async (t) => {
  const fx = await setup(t, { answers: [textAnswer(`Goal\n- ${RECAP_SECRET}`)] });
  await say(fx, 'chan_team', 'one');
  await say(fx, 'chan_team', 'two');
  const { catch_up_id: id } = await recapped(fx, 'writer', 'chan_team');
  const frames = catchUps(fx);
  const states = frames.map((frame) => frame.payload.state).filter((state, at, all) => state !== all[at - 1]);
  assert.deepEqual([states[0], states.at(-1)], ['waiting', 'done']);
  assert.ok(states.every((state) => ['waiting', 'writing', 'done'].includes(state)), states.join());
  assert.ok(frames.filter((f) => f.payload.state === 'writing').every((f, at) => at === 0 && f.payload.text === null), 'one writing frame, no text');
  for (const frame of frames) {
    // The red run asserted the channel audience here and failed: a recap is private to the asker.
    assert.deepEqual([...frame.options.audience], ['member_a']);
    assert.equal(frame.options.ephemeral, true);
    assert.equal(frame.options.bucket, chatBucket('chan_team'));
    assert.equal(frame.payload.catch_up_id, id);
    assert.equal(frame.payload.channel_id, 'chan_team');
  }
  assert.ok(fx.audience('chan_team').size > 1, 'the channel has other readers who never hear it');
  const done = frames.at(-1).payload;
  assert.deepEqual([done.text, done.served_by, done.scope], [`Goal\n- ${RECAP_SECRET}`, 'member_b', { source: 'window', messages: 2 }]);
});

test('a recap text is cut to 4000 characters; a model failure and an empty channel send failed with a reason word', async (t) => {
  const long = await setup(t, { answers: [textAnswer('é'.repeat(5000))] });
  await say(long, 'chan_team', 'hello');
  await recapped(long, 'writer', 'chan_team');
  assert.equal([...catchUps(long).at(-1).payload.text].length, LIMITS.CATCH_UP_MAX_CHARS);
  const broken = await setup(t);
  await say(broken, 'chan_team', 'hello');
  broken.scheduler.createJob = () => ({ ok: false, error: { reason: 'team_pool_unavailable' } });
  await recapped(broken, 'writer', 'chan_team');
  assert.deepEqual(ended(broken), ['failed', 'team_pool_unavailable']);
  assert.deepEqual(broken.released, [{ ok: false }]);
  const empty = await setup(t);
  assert.equal((await recapped(empty, 'writer', 'chan_team')).ok, true);
  assert.deepEqual(ended(empty), ['failed', 'team_catch_up_empty']);
  assert.equal(empty.acquired.length, 0, 'nothing to recap spends no GPU turn');
});

test('a recap is never stored: no post, no new message, no thread reply, and a thread recap reads root and replies', async (t) => {
  const fx = await setup(t, { answers: [textAnswer('Goal\n- a'), textAnswer('Goal\n- b')] });
  const root = await say(fx, 'chan_team', 'thread root words');
  await say(fx, 'chan_team', 'a reply words', { threadRootId: root });
  const snapshot = () => JSON.stringify([fx.store.history('chan_team', { limit: 50 }), fx.store.thread('chan_team', { rootId: root, afterSeq: 0, limit: 50 })]);
  const before = snapshot();
  await recapped(fx, 'writer', 'chan_team');
  await recapped(fx, 'writer', 'chan_team', { rootId: root });
  assert.equal(fx.posts.length, 0, 'store.post is never called');
  assert.equal(snapshot(), before);
  assert.equal(fx.scheduler.bodies.length, 2);
  assert.ok(fx.scheduler.bodies[1].messages[1].content.includes('a reply words'));
  assert.deepEqual(catchUps(fx).at(-1).payload.scope, { source: 'thread', messages: 2 });
  assert.equal(catchUps(fx).at(-1).payload.root_id, root);
});

test('the recap lease is asked with the channel audience and given back once: ok on done', async (t) => {
  const fx = await setup(t, { answers: [textAnswer('Goal\n- a'), textAnswer('Goal\n- b')] });
  for (const channelId of ['chan_team', ALPHA]) { await say(fx, channelId, 'hello'); asker(fx, 'writer', channelId); await settle(fx.jenny); }
  assert.deepEqual(fx.acquired.map((input) => input.memberId), ['member_a', 'member_a']);
  for (const input of fx.acquired) assert.deepEqual([...input.audience()].sort(), [...fx.audience(input.channelId)].sort(), input.channelId);
  assert.equal(fx.acquired[1].audience().has('member_out'), false, 'a project channel recap never leaves the project');
  assert.deepEqual(fx.released, [{ ok: true }, { ok: true }]);
});

test('recap rights are asked again after the lease: a demoted writer and an archived channel get failed and no done frame', async (t) => {
  let demoted = false;
  const fx = await setup(t, { answers: [textAnswer('x'), textAnswer('x')], authorize: (cast) => (actor, action, resource) => (
    demoted && action === 'chat.jenny.project' ? { ok: false, error: { reason: 'team_project_read_only' } } : cast.authorize(actor, action, resource)) });
  for (const channelId of [ALPHA, fx.sub]) await say(fx, channelId, 'hello');
  const original = fx.acquired.push.bind(fx.acquired);
  fx.acquired.push = (input) => { if (input.channelId === ALPHA) demoted = true; else fx.store.archiveChannel({ channelId: fx.sub }); return original(input); };
  await recapped(fx, 'writer', ALPHA);
  demoted = false;
  await recapped(fx, 'writer', fx.sub);
  const last = (channelId) => catchUps(fx).filter((frame) => frame.payload.channel_id === channelId);
  assert.deepEqual([last(ALPHA).at(-1).payload.state, last(ALPHA).at(-1).payload.reason], ['failed', 'team_jenny_forbidden']);
  assert.deepEqual([last(fx.sub).at(-1).payload.state, last(fx.sub).at(-1).payload.reason], ['failed', 'team_chat_archived']);
  assert.equal(catchUps(fx).some((frame) => frame.payload.state === 'done'), false);
  assert.equal(fx.scheduler.bodies.length, 0, 'no model request once the right is gone');
  assert.deepEqual(fx.released, [{ ok: false }, { ok: false }]);
});

test('a conversation recap: allowed decides, the transcript feeds the model, the audience and bucket are the conversation\'s', async (t) => {
  const state = { allowed: true, transcript: { transcript: '<message from="Ada">plan words</message>', facts: ['Approvals waiting for a person: 1'],
    scope: { source: 'conversation', messages: 1 } } };
  const [calls, readers] = [[], new Set(['member_a', 'member_b'])];
  const conversations = { allowed: (deviceId, sessionId) => { calls.push(['allowed', deviceId, sessionId]); return state.allowed; },
    audience: () => readers, transcript: async () => state.transcript };
  const fx = await setup(t, { conversations, answers: [textAnswer('Goal\n- plan'), textAnswer('x')] });
  const writer = fx.cast.actors.writer;
  const recap = () => fx.jenny.recap({ live: writer, deviceId: writer.device_id, sessionId: 'sess_alpha_1' });
  state.allowed = false;
  assert.equal(reasonOf(recap()), 'team_jenny_forbidden');
  assert.equal(fx.acquired.length + fx.scheduler.bodies.length, 0, 'a refused ask never reaches the pool');
  state.allowed = true;
  assert.equal(recap().ok, true);
  await settle(fx.jenny);
  assert.deepEqual(calls[0], ['allowed', writer.device_id, 'sess_alpha_1']);
  assert.equal(fx.acquired[0].audience(), readers);
  assert.match(fx.scheduler.bodies[0].messages[0].content, /a Project Chat[\s\S]*Approvals waiting for a person: 1$/u);
  assert.equal(fx.scheduler.bodies[0].messages[1].content, state.transcript.transcript);
  const frames = catchUps(fx);
  for (const frame of frames) {
    assert.deepEqual([...frame.options.audience], ['member_a']);
    assert.equal(frame.options.bucket, 'session:sess_alpha_1');
    assert.deepEqual([frame.payload.session_id, frame.payload.channel_id], ['sess_alpha_1', null]);
  }
  assert.deepEqual([frames.at(-1).payload.state, frames.at(-1).payload.text, frames.at(-1).payload.scope], ['done', 'Goal\n- plan', state.transcript.scope]);
  // Demoted after the lease: failed, no done frame, lease ended not ok.
  const original = fx.acquired.push.bind(fx.acquired);
  fx.acquired.push = (input) => { state.allowed = false; return original(input); };
  assert.equal(recap().ok, true);
  await settle(fx.jenny);
  assert.deepEqual(ended(fx), ['failed', 'team_jenny_forbidden']);
  assert.deepEqual(fx.released.at(-1), { ok: false });
  // Nothing to recap: failed, and no lease was asked.
  state.allowed = true;
  state.transcript = null;
  const asked = fx.acquired.length;
  assert.equal(recap().ok, true);
  await settle(fx.jenny);
  assert.deepEqual([...ended(fx), fx.acquired.length], ['failed', 'team_catch_up_empty', asked]);
});

test('no log line carries message text, a name, a path or a recap text', async (t) => {
  const fx = await setup(t, { answers: [textAnswer(`Goal\n- ${RECAP_SECRET}`)] });
  await say(fx, 'chan_team', `words ${SECRET}`);
  await recapped(fx, 'writer', 'chan_team');
  asker(fx, 'writer', ALPHA);
  asker(fx, 'writer', fx.custom, { rootId: 'msg_missing_1' });
  assert.ok(fx.logs.some((line) => line.includes('team_catch_up')), 'the recap logged counts');
  for (const line of fx.logs) {
    for (const forbidden of [SECRET, RECAP_SECRET, 'Ada', 'Teammate', 'words']) assert.ok(!line.includes(forbidden), line);
  }
});
