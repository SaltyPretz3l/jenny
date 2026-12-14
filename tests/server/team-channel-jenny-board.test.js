'use strict';

// new-test-file: row 223 Phase 7 C5 adds a new surface to @Jenny in channels: a board linked on a project-channel ask
// is read, and Jenny's `board` blocks become proposals (server/team/channel-jenny-board.js). team-channel-jenny.test.js
// is at its line cap, and this lane needs a real board store, proposals host and project audit beside the chat store.
//
// Over the shared cast's real authorizer, a real chat store, the real board store, proposals host and project audit in a
// temp profile, and a scripted pool scheduler: which board is read, who may read it, what Jenny may only propose, and
// what the logs never hold.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createChannelJenny } = require('../../server/team/channel-jenny');
const { createChannelBoardPort } = require('../../server/team/boards/board-turn-ports');
const { createHostProposals } = require('../../server/team/boards/board-proposals-host');
const { createTeamBoards } = require('../../server/team/boards/team-boards');
const { PROJECT_AUDIT_FILE, ProjectAudit } = require('../../server/team/project-audit');
const { channelAudience } = require('../../server/team/project-visibility');
const { removeTreeSync } = require('../../services/fs-remove-no-follow');
const { isScopeNote } = require('../../services/host/team-chat-extras');
const { createCollabCast } = require('./helpers/team-collab-cast');
const { pollUntil } = require('./helpers/poll-wait');
const { createChatFixture } = require('./helpers/team-chat-fixture');
const { batch, must, note } = require('./helpers/team-board-kit');
require('./helpers/no-disk-flush').stubForFile();

const [ALPHA, ASK_TEXT, CANARY, CANARY_2, CANARY_BETA] = ['chan_project_alpha', '<@jenny> what is on the board?',
  'zebra-quartz-71', 'otter-basalt-42', 'heron-cobalt-93'];
const NO_BOARD = 'board_00000000-0000-4000-8000-000000000999';
const sse = (frames) => frames.map((frame) => `data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`).join('');
const textAnswer = (text) => sse([{ choices: [{ delta: { content: text } }] }, '[DONE]']);
const PROPOSING = textAnswer('Here is a change for the board.\n```board\nnote A new idea from Jenny\n```\n');
async function settle(jenny) {
  await pollUntil(() => jenny.inFlight() === 0, { timeoutMs: 3000, stepMs: 2 });
}

function scriptedScheduler(answers) {
  const bodies = [];
  let jobs = 0;
  return {
    bodies,
    createJob(_leaseId, { requestBytes }) {
      bodies.push(JSON.parse(requestBytes.toString('utf8')));
      jobs += 1;
      return { ok: true, job: { job_id: `job_${jobs}` } };
    },
    watchJob(_jobId, listener) {
      const answer = answers.shift() ?? textAnswer('fallback');
      let live = true;
      setImmediate(() => {
        if (!live) return;
        listener({ type: 'data', bytes: Buffer.from(answer) });
        if (live) listener({ type: 'state', state: 'done' });
      });
      return () => { live = false; };
    },
    cancelJob() {},
  };
}

// The coordinator over the cast, a real chat store, the real board store and a scripted pool. `readBoard(persona)` is
// asked for every board.read the coordinator makes; `port` replaces the board port when a test needs a failing one.
async function setup(t, { answers = [], noBoards = false, portOver = null } = {}) {
  const cast = createCollabCast();
  const chat = createChatFixture(t);
  const store = chat.openStore();
  for (const id of ['chan_team', ALPHA]) await chat.createChannel(store, id);
  const custom = await store.createCustomChannel({ actorId: 'member_owner', deviceId: 'device_owner', requestId: 'req_custom',
    name: 'general chat' });
  const sub = await store.createSubChannel({ actorId: 'member_a', deviceId: 'device_a', requestId: 'req_sub',
    projectId: 'project_alpha', name: 'design' });
  assert.equal(custom.ok && sub.ok, true);

  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-channel-board-')));
  t.after(() => removeTreeSync(profile));
  const logs = [];
  const logger = (level, event, fields) => logs.push(JSON.stringify([level, event, fields]));
  const boards = createTeamBoards({ userDataPath: profile });
  const audit = new ProjectAudit({ filePath: path.join(profile, PROJECT_AUDIT_FILE), logger: () => {} });
  const proposals = createHostProposals({ boards, audit: (entry) => audit.append(entry), batchRefusal: () => null, logger });
  const seed = async (projectId, name, text) => {
    const made = (await must(boards.create({ projectId, actor: 'member_a', name }), 'create')).board;
    await must(boards.apply({ projectId, boardId: made.id, actor: 'member_a', batch: batch(note(text)) }), 'seed');
    return made.id;
  };
  const board = await seed('project_alpha', 'Plan', `Remember ${CANARY} first`);
  const second = await seed('project_alpha', 'Other plan', `Remember ${CANARY_2} second`);
  const beta = await seed('project_beta', 'Beta plan', `Remember ${CANARY_BETA} beta`);
  const realPort = createChannelBoardPort({ boards, proposals, logger });
  const port = portOver ? portOver(realPort) : realPort;

  const state = { readDenied: false, denyAfter: null, boardReads: 0 };
  const authorize = (actor, action, resource) => {
    if (action === 'board.read') {
      state.boardReads += 1;
      if (state.readDenied || (state.denyAfter !== null && state.boardReads > state.denyAfter)) {
        return { ok: false, error: { reason: 'role_forbidden' } };
      }
    }
    return cast.authorize(actor, action, resource);
  };
  const scheduler = scriptedScheduler(answers);
  const route = { scheduler, channelRoute: {
    async acquire() { return { lease: { lease_id: 'lease_1', model: 'alpha' }, servedBy: 'member_b', release: () => {} }; },
  } };
  const jenny = createChannelJenny({
    store: () => store, authorize, audience: (channelId) => channelAudience(cast.fixture.directory, channelId),
    pool: () => route, post: (input) => store.post(input), speakers: () => (id) => ({ name: id === 'member_a' ? 'Ada' : 'Teammate', role: 'member' }),
    facts: () => ['Team: Test'], logger, boards: noBoards ? undefined : () => port,
  });
  t.after(() => jenny.dispose());

  async function ask(channelId, refs, { persona = 'writer' } = {}) {
    const live = cast.actors[persona];
    const admitted = jenny.admit({ live, deviceId: live.device_id, channelId, threadRootId: null });
    assert.equal(admitted.ticket !== undefined, true, JSON.stringify(admitted.failure));
    const posted = await store.post({ channelId, actorId: live.member_id, deviceId: live.device_id, requestId: chat.newRequestId(),
      text: ASK_TEXT, threadRootId: null, refs });
    assert.equal(posted.ok, true, JSON.stringify(posted));
    jenny.start(admitted.ticket, posted.message_id);
    await settle(jenny);
    const reply = store.thread(channelId, { rootId: posted.message_id, afterSeq: 0, limit: 100 }).replies
      .find((entry) => entry.author.kind === 'jenny');
    return { reply, request: JSON.stringify(scheduler.bodies.at(-1) ?? null), requests: scheduler.bodies.length };
  }
  const refOf = (projectId, boardId) => ({ kind: 'board', project_id: projectId, board_id: boardId });
  const pending = async () => (await must(proposals.list({ projectId: 'project_alpha', boardId: board }), 'list')).proposals;
  const revOf = async (boardId, projectId = 'project_alpha') => (await must(boards.get({ projectId, boardId }), 'get')).board.rev;
  return { cast, store, jenny, ask, refOf, logs, board, second, beta, state, proposals, audit, boards, pending, revOf, sub: sub.channel_id,
    custom: custom.channel_id };
}

test('a board linked on a project-channel ask is read and may be proposed to; the board itself does not move', async (t) => {
  for (const where of ['alpha', 'sub']) {
    const fx = await setup(t, { answers: [PROPOSING] });
    const channelId = where === 'alpha' ? ALPHA : fx.sub;
    const rev = await fx.revOf(fx.board);
    const { reply, request } = await fx.ask(channelId, [fx.refOf('project_alpha', fx.board)]);
    assert.ok(reply, where);
    assert.ok(request.includes(CANARY), `${where}: the board's text went to the model`);
    assert.ok(request.includes('Board now:') && request.includes('propose changes to the board'), `${where}: the section holds the board`);
    assert.ok(request.includes('nothing changes until then'), `${where}: the system text says a member decides`);
    assert.equal(reply.scope_note.board, true, where);
    assert.deepEqual({ ...reply.scope_note, messages: 1 }, { source: 'window', messages: 1, project_files: false, board: true });

    const listed = await fx.pending();
    assert.equal(listed.length, 1, `${where}: one pending proposal`);
    assert.deepEqual([listed[0].open, listed[0].prompterMemberId, listed[0].sessionId, listed[0].messageId],
      [true, 'member_a', null, reply.id], `${where}: the proposal names the posted reply, for the asker, with no conversation`);
    assert.equal(await fx.revOf(fx.board), rev, `${where}: a proposal writes nothing to the board`);
  }
});

test('no board.read, a board that does not exist, and a board of another project: the reply goes out with no board', async (t) => {
  const cases = [
    ['no board.read', (fx) => { fx.state.readDenied = true; return fx.refOf('project_alpha', fx.board); }],
    ['unknown board', (fx) => fx.refOf('project_alpha', NO_BOARD)],
    ['another project\'s board', (fx) => fx.refOf('project_beta', fx.beta)],
  ];
  for (const [name, refFor] of cases) {
    const fx = await setup(t, { answers: [PROPOSING] });
    const ref = refFor(fx);
    const { reply, request, requests } = await fx.ask(ALPHA, [ref]);
    assert.equal(requests, 1, name);
    assert.ok(reply, `${name}: the reply is posted`);
    assert.equal(Object.hasOwn(reply.scope_note, 'board'), false, name);
    for (const word of [CANARY, CANARY_BETA, 'Board now:']) assert.ok(!request.includes(word), `${name}: ${word} not sent`);
    assert.equal((await fx.pending()).length, 0, `${name}: no proposal`);
    assert.equal((await must(fx.proposals.list({ projectId: 'project_beta', boardId: fx.beta }))).proposals.length, 0, name);
  }
});

test('#team and a custom channel: a board link stays a link', async (t) => {
  for (const where of ['team', 'custom']) {
    const fx = await setup(t, { answers: [PROPOSING] });
    const channelId = where === 'team' ? 'chan_team' : fx.custom;
    const { reply, request } = await fx.ask(channelId, [fx.refOf('project_alpha', fx.board)]);
    assert.ok(reply, where);
    assert.equal(Object.hasOwn(reply.scope_note, 'board'), false, where);
    assert.ok(!request.includes(CANARY) && !request.includes('Board now:'), where);
    assert.equal((await fx.pending()).length, 0, where);
    assert.equal(fx.state.boardReads, 0, `${where}: board.read is never asked`);
  }
});

test('an asker who loses board.read between the context and the reply records no proposal', async (t) => {
  const fx = await setup(t, { answers: [PROPOSING] });
  fx.state.denyAfter = 1; // the context build reads once; the check before the proposal is the second
  const { reply, request } = await fx.ask(ALPHA, [fx.refOf('project_alpha', fx.board)]);
  assert.ok(request.includes(CANARY), 'the board was read while the asker could');
  assert.ok(reply, 'the reply is still posted');
  assert.equal((await fx.pending()).length, 0);
  assert.ok(fx.logs.some((line) => line.includes('team_jenny.board_proposal_not_recorded')));
});

test('two board refs: only the first one of the channel\'s project is used', async (t) => {
  const fx = await setup(t, { answers: [PROPOSING] });
  const { reply, request } = await fx.ask(ALPHA, [fx.refOf('project_beta', fx.beta), fx.refOf('project_alpha', fx.board),
    fx.refOf('project_alpha', fx.second)]);
  assert.ok(reply);
  assert.ok(request.includes(CANARY));
  assert.ok(!request.includes(CANARY_2) && !request.includes(CANARY_BETA));
  assert.equal((await fx.pending()).length, 1);
  assert.equal((await must(fx.proposals.list({ projectId: 'project_alpha', boardId: fx.second }))).proposals.length, 0);
});

test('a host with no board port behaves as before, and a proposal that cannot be recorded never fails the reply', async (t) => {
  const none = await setup(t, { answers: [PROPOSING], noBoards: true });
  const plain = await none.ask(ALPHA, [none.refOf('project_alpha', none.board)]);
  assert.ok(plain.reply);
  assert.equal(Object.hasOwn(plain.reply.scope_note, 'board'), false);
  assert.ok(!plain.request.includes(CANARY));

  const failing = await setup(t, { answers: [PROPOSING], portOver: (port) => ({ service: port.service,
    record: async () => ({ ok: false, reason: 'io' }) }) });
  const { reply } = await failing.ask(ALPHA, [failing.refOf('project_alpha', failing.board)]);
  assert.ok(reply, 'the reply stays posted');
  assert.equal(reply.scope_note.board, true);
  assert.ok(failing.logs.some((line) => line.includes('team_jenny.board_proposal_not_recorded') && line.includes('"reason":"io"')));
  assert.equal((await failing.pending()).length, 0);
});

test('a member who accepts the recorded proposal is audited with the asker as prompter and no conversation', async (t) => {
  const fx = await setup(t, { answers: [PROPOSING] });
  const { reply } = await fx.ask(ALPHA, [fx.refOf('project_alpha', fx.board)]);
  assert.ok(reply);
  const [proposal] = await fx.pending();
  const accepted = await must(fx.proposals.decide({ projectId: 'project_alpha', boardId: fx.board, proposalId: proposal.id,
    action: 'accept_additions', actor: 'member_b', recheck: () => null }), 'accept');
  assert.equal(accepted.applied, 1);
  assert.equal(await fx.revOf(fx.board), 2, 'the member\'s acceptance is what wrote the board');
  const entries = fx.audit.read({ projectId: 'project_alpha' }).entries.filter((entry) => entry.kind === 'board_proposal_accepted');
  assert.equal(entries.length, 1);
  assert.deepEqual([entries[0].session_id, entries[0].prompter_member_id, entries[0].actor_member_id, entries[0].board_id],
    [null, 'member_a', 'member_b', fx.board]);
});

test('no log line holds a card\'s text, a board name or an id', async (t) => {
  const fx = await setup(t, { answers: [PROPOSING, textAnswer('Nothing to propose.')] });
  await fx.ask(ALPHA, [fx.refOf('project_alpha', fx.board)]);
  fx.state.denyAfter = 0;
  await fx.ask(ALPHA, [fx.refOf('project_alpha', fx.board)]);
  const all = fx.logs.join('\n');
  assert.ok(fx.logs.length > 0);
  for (const word of [CANARY, 'Plan', fx.board, 'A new idea from Jenny']) assert.ok(!all.includes(word), `the logs hold ${word}`);
});

test('a scope note may carry `board: true`, and nothing else in that place', () => {
  const note = { source: 'window', messages: 3, project_files: false };
  assert.equal(isScopeNote(note), true, 'a note stored before C5 stays valid');
  assert.equal(isScopeNote({ ...note, board: true }), true);
  for (const board of [false, 'yes', 1, null, undefined]) assert.equal(isScopeNote({ ...note, board }), false, String(board));
  assert.equal(isScopeNote({ ...note, board: true, extra: 1 }), false);
});
