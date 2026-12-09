'use strict';

// new-test-file: row 223 Phase 3, the milestone pulse emitter (milestone-pulse.js) and the two hooks that feed it
// (the project audit's `onAppended`, team-approvals.js `onMilestone`). The approvals and audit test files are at their
// size ceiling, so the hook cases live here beside the emitter they serve.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { PULSE_EVENTS } = require('../../server/team/collab-contract');
const { FALLBACK, createMilestonePulse } = require('../../server/team/milestone-pulse');
const { PROJECT_AUDIT_FILE, ProjectAudit } = require('../../server/team/project-audit');
const { createTeamApprovals } = require('../../server/team/team-approvals');
const { createChatFixture, ALICE, ALICE_DEVICE } = require('./helpers/team-chat-fixture');

const P = 'project_alpha';
const MEMBER = 'member_alice';
const OTHER = 'member_carl';
const SESSION = 'sess_1800000000000_aaaaaaaaaaaa';
const SESSION_2 = 'sess_1800000000001_bbbbbbbbbbbb';
const HEX = 'abababababababab';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-pulse-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---- the emitter ----------------------------------------------------------------------------------------------

function emitter({ pulse = { enabled: true, events: [...PULSE_EVENTS] }, reply = { ok: true }, now = { value: 1_000_000 } } = {}) {
  const posts = [];
  const lines = [];
  const asked = [];
  const pulse_ = createMilestonePulse({
    settings: { pulseOf: (projectId) => { asked.push(projectId); return pulse; } },
    post: async (input) => { posts.push(input); if (reply instanceof Error) throw reply; return reply; },
    logger: (level, event, fields) => lines.push([level, event, fields]),
    clock: () => now.value, randomBytes: (size) => Buffer.alloc(size, 0xab),
  });
  return { pulse: pulse_, posts, lines, asked, now };
}
const base = { projectId: P, actorMemberId: MEMBER };

test('pulse: off by default posts nothing, whatever the event', async () => {
  const off = emitter({ pulse: { enabled: false, events: [...PULSE_EVENTS] } });
  for (const event of PULSE_EVENTS) await off.pulse.note({ ...base, event });
  const quiet = emitter({ pulse: { enabled: false, events: [] } });
  await quiet.pulse.note({ ...base, event: 'plan' });
  assert.deepEqual([off.posts, quiet.posts], [[], []]);
});

test('pulse: enabled but the event not listed posts nothing; a listed one posts', async () => {
  const { pulse, posts } = emitter({ pulse: { enabled: true, events: ['upload'] } });
  await pulse.note({ ...base, event: 'plan' });
  await pulse.note({ ...base, event: 'conversation', sessionId: SESSION });
  assert.deepEqual(posts, []);
  await pulse.note({ ...base, event: 'upload', count: 3 });
  assert.equal(posts.length, 1);
});

test('pulse: each event posts exactly this input to the project channel', async () => {
  const { pulse, posts } = emitter();
  await pulse.note({ ...base, event: 'plan', sessionId: SESSION, count: 9 });
  await pulse.note({ ...base, event: 'upload', count: 3 });
  await pulse.note({ ...base, event: 'conversation', sessionId: SESSION });
  await pulse.note({ ...base, event: 'approval', sessionId: SESSION });
  const link = [{ kind: 'conversation', session_id: SESSION }];
  const common = { channelId: `chan_${P}`, actorId: MEMBER, authorKind: 'system', requestId: `pulse_${HEX}` };
  assert.deepEqual(posts, [
    { ...common, text: 'Plan accepted', pulse: { event: 'plan', count: null }, refs: link },
    { ...common, text: 'Files uploaded', pulse: { event: 'upload', count: 3 }, refs: [] },
    { ...common, text: 'Project Chat started', pulse: { event: 'conversation', count: null }, refs: link },
    { ...common, text: 'Jenny is waiting for an approval', pulse: { event: 'approval', count: null }, refs: link },
  ]);
  assert.deepEqual(Object.keys(FALLBACK).sort(), [...PULSE_EVENTS].sort());
});

test('pulse: the real chat store keeps the row as a system row with its pulse (a member row would be refused)', async (t) => {
  const fx = createChatFixture(t);
  const store = fx.openStore();
  await fx.createChannel(store);
  const answers = [];
  // The host post's own shape (team-chat-commands.js hostPost), aimed at the fixture's one channel.
  const real = createMilestonePulse({ settings: { pulseOf: () => ({ enabled: true, events: ['plan'] }) },
    post: async ({ channelId: _project, ...input }) => {
      const answer = await store.post({ ...input, channelId: 'chan_team', deviceId: ALICE_DEVICE, mentions: [] });
      answers.push(answer);
      return answer;
    } });
  await real.note({ projectId: P, actorMemberId: ALICE, event: 'plan', sessionId: SESSION });
  assert.equal(answers[0].ok, true, JSON.stringify(answers[0]));
  const row = store.getMessage('chan_team', answers[0].message_id).message;
  assert.equal(row.author.kind, 'system');
  assert.deepEqual(row.pulse, { event: 'plan', count: null });
});

test('pulse: a request id is fresh random hex each time', async () => {
  const posts = [];
  const real = createMilestonePulse({ settings: { pulseOf: () => ({ enabled: true, events: ['plan'] }) },
    post: async (input) => { posts.push(input); return { ok: true }; } });
  await real.note({ ...base, event: 'plan' });
  await real.note({ ...base, event: 'plan' });
  assert.match(posts[0].requestId, /^pulse_[0-9a-f]{16}$/u);
  assert.notEqual(posts[0].requestId, posts[1].requestId);
});

test('pulse: an upload count is clamped to 1..1,000,000; other events and non-numbers carry none', async () => {
  const { pulse, posts } = emitter();
  for (const count of [0, -4, 7.9, 5_000_000, Number.NaN, '3', null]) await pulse.note({ ...base, event: 'upload', count });
  assert.deepEqual(posts.map((post) => post.pulse.count), [1, 1, 7, 1_000_000, null, null, null]);
});

test('pulse: an approval pulse goes once per conversation in ten minutes, and each conversation has its own', async () => {
  const { pulse, posts, now } = emitter();
  const approval = (sessionId) => pulse.note({ ...base, event: 'approval', sessionId });
  await approval(SESSION);
  await approval(SESSION);
  now.value += 9 * 60 * 1000;
  await approval(SESSION);
  assert.equal(posts.length, 1, 'inside ten minutes: one');
  await approval(SESSION_2);
  assert.equal(posts.length, 2, 'another conversation');
  now.value += 60 * 1000 + 1;
  await approval(SESSION);
  assert.equal(posts.length, 3, 'ten minutes on: again');
  // The other events are never throttled.
  await pulse.note({ ...base, event: 'plan' });
  await pulse.note({ ...base, event: 'plan' });
  assert.equal(posts.length, 5);
});

test('pulse: the throttle keeps at most 512 conversations, dropping the oldest', async () => {
  const { pulse, posts } = emitter();
  const session = (n) => `sess_${String(n).padStart(13, '0')}_aaaaaaaaaaaa`;
  for (let n = 0; n < 513; n += 1) await pulse.note({ ...base, event: 'approval', sessionId: session(n) });
  assert.equal(posts.length, 513);
  await pulse.note({ ...base, event: 'approval', sessionId: session(0) });
  assert.equal(posts.length, 514, 'the oldest was dropped, so it may pulse again');
  await pulse.note({ ...base, event: 'approval', sessionId: session(512) });
  assert.equal(posts.length, 514, 'the newest is still held');
});

test('pulse: a malformed project, member, event or conversation id posts nothing (and a bad link is left off)', async () => {
  const { pulse, posts, asked } = emitter();
  for (const input of [
    { ...base, projectId: 'project_general', event: 'plan' }, { ...base, projectId: '../x', event: 'plan' },
    { ...base, projectId: undefined, event: 'plan' }, { ...base, actorMemberId: 'alice', event: 'plan' },
    { ...base, actorMemberId: null, event: 'plan' }, { ...base, event: 'resolved' }, { ...base, event: undefined }, undefined,
  ]) await pulse.note(input);
  assert.deepEqual(posts, []);
  assert.deepEqual(asked, [], 'the settings are not even read');
  await pulse.note({ ...base, event: 'conversation', sessionId: 'not a session' });
  assert.deepEqual(posts.map((post) => post.refs), [[]]);
});

test('pulse: a refused or throwing post is logged once with the event and a reason word, and never rejects', async () => {
  const refused = emitter({ reply: { ok: false, error: { reason: 'team_chat_not_found', text: 'secret words' } } });
  await refused.pulse.note({ ...base, event: 'plan' });
  assert.deepEqual(refused.lines, [['WARN', 'team.pulse.failed', { event: 'plan', reason: 'team_chat_not_found' }]]);
  const odd = emitter({ reply: { ok: false } });
  await odd.pulse.note({ ...base, event: 'upload', count: 2 });
  assert.deepEqual(odd.lines, [['WARN', 'team.pulse.failed', { event: 'upload', reason: 'post_refused' }]]);
  const threw = emitter({ reply: new Error('C:\\secret\\path') });
  await assert.doesNotReject(threw.pulse.note({ ...base, event: 'approval', sessionId: SESSION }));
  assert.deepEqual(threw.lines, [['WARN', 'team.pulse.failed', { event: 'approval', reason: 'post_threw' }]]);
  const broken = createMilestonePulse({ settings: { pulseOf: () => { throw new Error('boom'); } }, post: async () => ({ ok: true }) });
  await assert.doesNotReject(broken.note({ ...base, event: 'plan' }));
});

test('pulse: after dispose nothing is posted', async () => {
  const { pulse, posts } = emitter();
  pulse.dispose();
  await pulse.note({ ...base, event: 'plan' });
  assert.deepEqual(posts, []);
});

// ---- the project audit hook ------------------------------------------------------------------------------------

const decided = (tool, decision) => ({ kind: 'approval_decided', project_id: P, session_id: SESSION, actor_member_id: MEMBER,
  prompter_member_id: OTHER, tool_name: tool, decision, detail: null });
const uploaded = (files) => ({ kind: 'files_uploaded', project_id: P, session_id: null, actor_member_id: MEMBER,
  prompter_member_id: null, tool_name: null, decision: null, detail: { files, bytes: 10, skipped: 0 } });

test('audit: onAppended gets a copy of the stored entry once the append is durable', (t) => {
  const heard = [];
  const audit = new ProjectAudit({ filePath: path.join(tempDir(t), PROJECT_AUDIT_FILE), onAppended: (entry) => {
    heard.push(entry);
    entry.detail = 'tampered';
  } });
  assert.deepEqual(audit.append(uploaded(4)), { ok: true, seq: 1 });
  assert.equal(heard.length, 1);
  assert.deepEqual([heard[0].seq, heard[0].kind, heard[0].project_id], [1, 'files_uploaded', P]);
  assert.equal(audit.read({ projectId: P }).entries[0].detail.files, 4, 'the hook cannot change the stored entry');
});

test('audit: a throwing onAppended changes nothing about the append; a refused append is never announced', (t) => {
  const heard = [];
  const audit = new ProjectAudit({ filePath: path.join(tempDir(t), PROJECT_AUDIT_FILE), onAppended: (entry) => {
    heard.push(entry.seq);
    throw new Error('listener bug');
  } });
  assert.deepEqual(audit.append(uploaded(1)), { ok: true, seq: 1 });
  assert.deepEqual(audit.append(uploaded(2)), { ok: true, seq: 2 });
  assert.throws(() => audit.append({ ...uploaded(1), kind: 'nonsense' }), TypeError);
  assert.deepEqual(heard, [1, 2]);
  assert.equal(audit.read({ projectId: P }).entries.length, 2);
  assert.equal(new ProjectAudit({ filePath: path.join(tempDir(t), PROJECT_AUDIT_FILE) }).append(uploaded(1)).ok, true, 'no hook: as before');
});

// ---- the approvals hook ----------------------------------------------------------------------------------------

function approvals(t, { prompter = MEMBER, project = P } = {}) {
  const backend = Object.assign(new EventEmitter(), {
    sessionStore: { peekActiveTurn: () => ({ user_message_id: 'm1' }),
      peekSessionMessages: () => [{ id: 'm1', author: prompter ? { kind: 'member', member_id: prompter } : null }] },
  });
  const published = [];
  const team = createTeamApprovals({ userDataPath: tempDir(t), authorize: () => ({ ok: false }),
    sessionProject: () => project, timers: { setInterval: () => null, clearInterval: () => {} } });
  team.open();
  const stops = team.attach({ core: { composition: { backend }, events: { publish: (type, payload) => published.push([type, payload]) } },
    store: { onMembershipChange: () => () => {}, listDevices: () => [], open: () => ({ ok: true }), getProject: () => ({ state: 'active' }) } });
  t.after(() => stops.forEach((stop) => stop()));
  const open = (approvalId, sessionId = SESSION) => backend.emit('chat-stream', { type: 'tool_approval_needed', sessionId,
    streamId: 'stream_1', approvalId, callId: 'call_1', toolName: 'write_file' });
  return { team, published, open };
}

test('approvals: onMilestone hears an approved exit_plan_mode decision, and nothing for a denial or another tool', (t) => {
  const { team } = approvals(t);
  const heard = [];
  team.onMilestone((input) => heard.push(input));
  team.append(decided('exit_plan_mode', 'denied'));
  team.append(decided('write_file', 'approved'));
  assert.deepEqual(heard, []);
  assert.equal(team.append(decided('exit_plan_mode', 'approved')).ok, true);
  assert.deepEqual(heard, [{ event: 'plan', projectId: P, actorMemberId: MEMBER, sessionId: SESSION, count: null }]);
  assert.equal(team.append({ ...decided('exit_plan_mode', 'approved'), plan_decision: 'rejected' }).ok, true);
  assert.equal(team.append({ ...decided('exit_plan_mode', 'approved'), plan_decision: 'accepted' }).ok, true);
  assert.equal(heard.length, 2, 'a rejected plan is not announced; an accepted one is');
});

test('approvals: an upload entry is heard with the file count and no conversation', (t) => {
  const { team } = approvals(t);
  const heard = [];
  team.onMilestone((input) => heard.push(input));
  team.append(uploaded(6));
  assert.deepEqual(heard, [{ event: 'upload', projectId: P, actorMemberId: MEMBER, sessionId: null, count: 6 }]);
  // Another audit kind (a download) is no milestone.
  team.append({ ...uploaded(2), kind: 'files_downloaded' });
  assert.equal(heard.length, 1);
});

test('approvals: an approval left with nobody watching is heard with the prompter, once per publish', (t) => {
  const { team, published, open } = approvals(t);
  const heard = [];
  team.onMilestone((input) => heard.push(input));
  open('approval_1');
  open('approval_1'); // seen open again: nothing more
  assert.deepEqual(heard, [{ event: 'approval', projectId: P, actorMemberId: MEMBER, sessionId: SESSION, count: null }]);
  assert.deepEqual(published.map(([type]) => type), ['approval_unattended']);
  open('approval_2');
  assert.equal(heard.length, 2, 'a second waiting approval is a second publish (the emitter throttles it)');
});

test('approvals: no prompter or no project means no milestone, and the publish still goes', (t) => {
  const noPrompter = approvals(t, { prompter: null });
  const heardA = [];
  noPrompter.team.onMilestone((input) => heardA.push(input));
  noPrompter.open('approval_1');
  assert.deepEqual([heardA, noPrompter.published.length], [[], 1]);
  const noProject = approvals(t, { project: 'project_general' });
  const heardB = [];
  noProject.team.onMilestone((input) => heardB.push(input));
  noProject.open('approval_1');
  assert.deepEqual([heardB, noProject.published.length], [[], 1]);
});

test('approvals: a throwing listener breaks neither the append, the publish nor the next listener; a remover stops one', (t) => {
  const { team, published, open } = approvals(t);
  const heard = [];
  team.onMilestone(() => { throw new Error('listener bug'); });
  team.onMilestone(async () => { throw new Error('async listener bug'); });
  const stop = team.onMilestone((input) => heard.push(input.event));
  assert.equal(team.append(uploaded(1)).ok, true);
  open('approval_1');
  assert.deepEqual(heard, ['upload', 'approval']);
  assert.deepEqual(published.map(([type]) => type), ['approval_unattended']);
  stop();
  team.append(uploaded(1));
  assert.deepEqual(heard, ['upload', 'approval']);
});

test('approvals: at most eight listeners; with none, nothing changes', (t) => {
  const { team } = approvals(t);
  assert.equal(team.append(uploaded(1)).ok, true, 'no listener: as before');
  const calls = [];
  const stops = Array.from({ length: 9 }, (_, n) => team.onMilestone(() => calls.push(n)));
  team.append(uploaded(1));
  assert.deepEqual(calls, [0, 1, 2, 3, 4, 5, 6, 7], 'the ninth is not kept');
  stops[8](); // a no-op remover
  assert.throws(() => team.onMilestone('not a function'), TypeError);
});
