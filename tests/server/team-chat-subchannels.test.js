'use strict';

// new-test-file: row 223 Phase 3 adds a new surface (a project's sub-channels in the chat store: create, names, the
// 16 live cap, removal); team-chat-channels.test.js covers custom channels through the router and
// team-chat-remove.test.js the project channel's removal. The operations and the authorization matrix are in
// team-chat-subchannels-authorize.test.js.
//
// TEAM_COLLABORATION_OVERHAUL_2026-12-07.md 3.3: `chan_psub_<project_id>_<16 base32>`, kind `project_sub`, schema 4.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { ALICE, ALICE_DEVICE, BOB, BOB_DEVICE, createChatFixture, assertFailure } = require('./helpers/team-chat-fixture');
const { LIMITS, subChannelProject } = require('../../services/host/team-chat-schema');

const ALPHA = 'project_alpha';
const BETA = 'project_beta';
const SUB_CAP = 16;
const INVALID = 'CMP-HOST-0001';
const FORBIDDEN = 'CMP-HOST-0003';
const LIMIT = 'CMP-HOST-0007';
const subId = (projectId) => new RegExp(`^chan_psub_${projectId}_[a-z2-7]{16}$`, 'u');

const open = (fx, options) => {
  const lines = [];
  const store = fx.openStore({ logger: (level, event, fields) => lines.push({ level, event, fields }), ...options });
  return { store, lines };
};
const input = (fx, extra = {}) => ({ actorId: ALICE, deviceId: ALICE_DEVICE, requestId: fx.newRequestId(), ...extra });
const create = (fx, store, projectId, name, extra = {}) => store.createSubChannel(input(fx, { projectId, name, ...extra }));
async function made(fx, store, projectId, name, extra) {
  const answer = await create(fx, store, projectId, name, extra);
  assert.equal(answer.ok, true, `create failed: ${JSON.stringify(answer)}`);
  return answer.channel_id;
}
const archive = (fx, store, channelId, on = true, extra = {}) => store.archiveChannel(input(fx, { channelId, on, ...extra }));
const reasonOf = (answer) => (answer.ok ? 'ok' : answer.error.reason);
const exists = (fx, ...parts) => fs.existsSync(path.join(fx.chatDir, ...parts));
const listedIds = (store) => store.listChannels().channels.map((info) => info.channel_id);

test('create: a sub-channel of a project has its own id, document, creator, profile and index row', async (t) => {
  const fx = createChatFixture(t);
  const { store, lines } = open(fx);
  await fx.createChannel(store);
  const answer = await create(fx, store, ALPHA, '  Release   plans ', { topic: 'What ships when' });
  assert.deepEqual(Object.keys(answer).sort(), ['channel_id', 'ok', 'replayed', 'rev']);
  assert.match(answer.channel_id, subId(ALPHA));
  assert.deepEqual([answer.rev, answer.replayed], [1, false]);
  assert.equal(subChannelProject(answer.channel_id), ALPHA);
  const doc = fx.readDoc(`${answer.channel_id}/channel.json`);
  assert.deepEqual([doc.schema_version, doc.kind, doc.project_id, doc.name, doc.topic, doc.created_by, doc.rev,
    doc.profile_rev, doc.archived, doc.participants], [5, 'project_sub', ALPHA, 'Release plans', 'What ships when', ALICE, 1, 1,
    null, null]);
  assert.deepEqual(doc.changes.map((change) => [change.kind, change.by, change.seq_after]), [['created', ALICE, 0]]);
  assert.deepEqual(fx.readDoc('index.json').channels.at(-1), { channel_id: answer.channel_id, kind: 'project_sub',
    created_at: doc.created_at });
  assert.deepEqual(lines.filter((line) => line.event === 'team_chat.channel_created').at(-1).fields,
    { kind: 'project_sub', channel_id: answer.channel_id });
  assert.equal(JSON.stringify(lines).includes('Release'), false, 'no name or topic reaches a log');
  // Two ids differ, and a restart reads the same document.
  const second = await made(fx, store, ALPHA, 'Second');
  assert.notEqual(second, answer.channel_id);
  const restarted = fx.openStore();
  assert.deepEqual(restarted.channelHeader(answer.channel_id).name, 'Release plans');
  assert.deepEqual(listedIds(restarted), ['chan_team', answer.channel_id, second]);
  // A message posts and reads in it like in any channel.
  await fx.postOk(restarted, { channelId: answer.channel_id, text: 'hello sub' });
  assert.equal(restarted.history(answer.channel_id, { limit: 5 }).messages[0].text, 'hello sub');
});

test('header and listing: a sub-channel carries its profile and project_id; no other kind gains project_id', async (t) => {
  const fx = createChatFixture(t);
  const store = fx.openStore();
  await fx.createChannel(store);
  await fx.createChannel(store, 'chan_project_alpha');
  const custom = (await store.createCustomChannel(input(fx, { name: 'Custom' }))).channel_id;
  const sub = await made(fx, store, ALPHA, 'Plans', { topic: 'Topic' });
  const header = store.channelHeader(sub);
  assert.deepEqual([header.kind, header.project_id, header.name, header.topic, header.created_by, header.archived_by,
    header.archived, header.rev], ['project_sub', ALPHA, 'Plans', 'Topic', ALICE, null, false, 1]);
  assert.deepEqual(header.changes.map((change) => change.kind), ['created']);
  const listed = new Map(store.listChannels().channels.map((info) => [info.channel_id, info]));
  const { ok, ...info } = header;
  assert.equal(ok, true);
  assert.deepEqual(listed.get(sub), info);
  assert.equal(Object.hasOwn(store.channelInfo(sub), 'project_id'), true);
  for (const id of ['chan_team', 'chan_project_alpha', custom]) {
    assert.equal(Object.hasOwn(listed.get(id), 'project_id'), false, `${id} has no project_id`);
  }
  assert.deepEqual(Object.keys(listed.get(custom)).sort(), ['archived', 'archived_by', 'broken', 'changes', 'channel_id',
    'created_by', 'floor_seq', 'jenny', 'jenny_log', 'kind', 'last_seq', 'name', 'pin_count', 'rev', 'topic']);
  assert.equal(Object.hasOwn(listed.get('chan_project_alpha'), 'name'), false);
  // An archive shows who archived it.
  assert.equal((await archive(fx, store, sub)).ok, true);
  assert.deepEqual([store.channelHeader(sub).archived, store.channelHeader(sub).archived_by], [true, ALICE]);
});

test('receipt: a retry with the same device and request id answers the same channel; a changed payload is refused', async (t) => {
  const fx = createChatFixture(t);
  const store = fx.openStore();
  const base = input(fx, { projectId: ALPHA, name: 'Plans', topic: 'one' });
  const first = await store.createSubChannel(base);
  const again = await store.createSubChannel(base);
  assert.deepEqual([again.ok, again.channel_id, again.rev, again.replayed], [true, first.channel_id, 1, true]);
  assert.deepEqual(listedIds(store), [first.channel_id]);
  for (const changed of [{ name: 'Other' }, { topic: 'two' }, { projectId: BETA }, { actorId: BOB }]) {
    const refused = await store.createSubChannel({ ...base, ...changed });
    assert.equal(reasonOf(refused), 'request_payload_changed', JSON.stringify(changed));
  }
  // Another device's request id is its own; the same id as a custom channel's create is a different payload.
  const bobs = await store.createSubChannel({ ...base, deviceId: BOB_DEVICE });
  assert.equal(reasonOf(bobs), 'team_chat_channel_name_taken');
  assert.equal(reasonOf(await store.createCustomChannel({ actorId: ALICE, deviceId: ALICE_DEVICE,
    requestId: base.requestId, name: 'Plans' })), 'ok', 'a custom create does not read a sub-channel receipt');
  assert.deepEqual(listedIds(store).length, 2);
});

test('input: a bad project id, name, topic or request is refused with the custom channel reasons', async (t) => {
  const fx = createChatFixture(t);
  const store = fx.openStore();
  for (const projectId of [undefined, null, '', 'general', 'project_', 'project_a b', `project_${'x'.repeat(200)}`, 7]) {
    assertFailure(await create(fx, store, projectId, 'Plans'), INVALID, 'team_chat_request_invalid');
  }
  for (const name of ['', '   ', '#plans', 'bell\u0007', 'left‮right', 'x'.repeat(LIMITS.CHANNEL_NAME_MAX + 1), 7, undefined]) {
    assertFailure(await create(fx, store, ALPHA, name), INVALID, 'team_chat_channel_name_invalid');
  }
  for (const topic of ['two\nlines', 'y'.repeat(LIMITS.CHANNEL_TOPIC_MAX + 1), 7]) {
    assertFailure(await create(fx, store, ALPHA, 'Plans', { topic }), INVALID, 'team_chat_channel_topic_invalid');
  }
  for (const bad of [{ actorId: 'nobody' }, { deviceId: 'nope' }, { requestId: 'not a token!' }]) {
    assertFailure(await store.createSubChannel({ ...input(fx, { projectId: ALPHA, name: 'Plans' }), ...bad }), INVALID,
      'team_chat_request_invalid');
  }
  assert.deepEqual(listedIds(store), []);
  assert.equal(reasonOf(await create(fx, store, ALPHA, 'Plans', { topic: '  padded  ' })), 'ok');
});

test('names: unique within the project (case ignored, archived included); free across projects and against team and custom names', async (t) => {
  const fx = createChatFixture(t);
  const store = fx.openStore();
  await fx.createChannel(store);
  const plans = await made(fx, store, ALPHA, 'Plans');
  assert.equal(reasonOf(await create(fx, store, ALPHA, 'plans')), 'team_chat_channel_name_taken');
  assert.equal(reasonOf(await create(fx, store, ALPHA, '  PLANS ')), 'team_chat_channel_name_taken');
  assert.equal((await archive(fx, store, plans)).ok, true);
  const taken = await create(fx, store, ALPHA, 'PLANS');
  assertFailure(taken, INVALID, 'team_chat_channel_name_taken');
  // Another project, the team channel's name and a custom channel's name are free.
  assert.equal(reasonOf(await create(fx, store, BETA, 'Plans')), 'ok');
  assert.equal(reasonOf(await create(fx, store, ALPHA, 'team')), 'ok');
  assert.equal((await store.createCustomChannel(input(fx, { name: 'Design' }))).ok, true);
  assert.equal(reasonOf(await create(fx, store, ALPHA, 'design')), 'ok');
  // The reverse: a sub-channel's name never blocks a custom channel, and a custom channel is not a sub-channel.
  assert.equal((await store.createCustomChannel(input(fx, { name: 'Plans' }))).ok, true);
  assert.equal(reasonOf(await store.createCustomChannel(input(fx, { name: 'plans' }))), 'team_chat_channel_name_taken');
  // Rename: to a name the project holds is refused, to a free one (or its own, case changed) allowed.
  const roadmap = await made(fx, store, ALPHA, 'Roadmap');
  const rename = (channelId, name) => store.updateChannel(input(fx, { channelId, name, expectedRev: store.channelHeader(channelId).rev }));
  assert.equal(reasonOf(await rename(roadmap, 'plans')), 'team_chat_channel_name_taken');
  assert.equal((await store.createCustomChannel(input(fx, { name: 'Shared' }))).ok, true);
  assert.equal(reasonOf(await rename(roadmap, 'SHARED')), 'ok', 'a custom channel name is free for a sub-channel');
  assert.equal(reasonOf(await rename(roadmap, 'shared')), 'ok');
  const topic = await store.updateChannel(input(fx, { channelId: roadmap, topic: 'new topic', expectedRev: store.channelHeader(roadmap).rev }));
  assert.equal(topic.ok, true);
  assert.deepEqual([store.channelHeader(roadmap).name, store.channelHeader(roadmap).topic], ['shared', 'new topic']);
  const betaPlans = (await create(fx, store, BETA, 'Beta only')).channel_id;
  assert.equal(reasonOf(await rename(betaPlans, 'Plans')), 'team_chat_channel_name_taken', 'beta already holds Plans');
  assert.equal(reasonOf(await rename(betaPlans, 'Roadmap')), 'ok', 'free in beta though alpha has one');
});

test('cap: 16 live sub-channels per project; archiving frees a place, unarchiving re-checks it; other projects and custom channels are separate', async (t) => {
  const fx = createChatFixture(t);
  const store = fx.openStore();
  const ids = [];
  for (let i = 0; i < SUB_CAP; i += 1) ids.push(await made(fx, store, ALPHA, `room ${i}`));
  const refused = await create(fx, store, ALPHA, 'one too many');
  assertFailure(refused, LIMIT, 'team_psub_cap');
  assert.equal(listedIds(store).length, SUB_CAP);
  assert.equal(reasonOf(await create(fx, store, BETA, 'one too many')), 'ok', 'the cap is per project');
  assert.equal((await archive(fx, store, ids[0])).ok, true);
  const replacement = await made(fx, store, ALPHA, 'replacement');
  assert.equal(reasonOf(await archive(fx, store, ids[0], false)), 'team_psub_cap');
  assert.equal(store.channelHeader(ids[0]).archived, true);
  assert.equal((await archive(fx, store, replacement)).ok, true);
  assert.equal((await archive(fx, store, ids[0], false)).ok, true);
  assertFailure(await create(fx, store, ALPHA, 'full again'), LIMIT, 'team_psub_cap');
  // 16 live ones leave the 32 custom channels untouched, and 32 custom channels do not count against a sub-channel.
  for (let i = 0; i < LIMITS.CUSTOM_CHANNELS_MAX; i += 1) {
    assert.equal((await store.createCustomChannel(input(fx, { name: `custom ${i}` }))).ok, true, `custom ${i}`);
  }
  assert.equal(reasonOf(await store.createCustomChannel(input(fx, { name: 'custom 33' }))), 'team_chat_channel_cap');
  assert.equal(reasonOf(await create(fx, store, BETA, 'after custom')), 'ok');
});

test('cap: the host-wide channel limit still applies to a sub-channel', async (t) => {
  const fx = createChatFixture(t);
  const store = fx.openStore();
  assert.equal((await fx.createChannel(store)).ok, true);
  // Fill the in-memory table to one place short of the cap with direct-conversation stand-ins.
  for (let i = store._channels.size; i < LIMITS.CHANNELS_MAX - 1; i += 1) {
    const channelId = `chan_dm_${String(i).padStart(64, '0')}`;
    store._channels.set(channelId, { doc: { channel_id: channelId, kind: 'dm', archived: null } });
  }
  assert.equal(reasonOf(await create(fx, store, ALPHA, 'last place')), 'ok');
  assertFailure(await create(fx, store, ALPHA, 'no place'), LIMIT, 'team_chat_storage_limit');
  assertFailure(await create(fx, store, BETA, 'no place either'), LIMIT, 'team_chat_storage_limit');
});

test('archive and rename: the sub-channel follows the custom channel rules; replays answer the same revision', async (t) => {
  const fx = createChatFixture(t);
  const { store } = open(fx);
  const sub = await made(fx, store, ALPHA, 'Plans');
  const base = input(fx, { channelId: sub, on: true });
  const first = await store.archiveChannel(base);
  assert.deepEqual([first.ok, first.changed, first.rev], [true, true, 2]);
  const replayed = await store.archiveChannel(base);
  assert.deepEqual([replayed.ok, replayed.rev, replayed.replayed], [true, 2, true]);
  assert.deepEqual((await archive(fx, store, sub)).changed, false, 'archiving an archived channel changes nothing');
  assert.equal(reasonOf(await store.updateChannel(input(fx, { channelId: sub, name: 'x', expectedRev: 2 }))), 'team_chat_archived');
  assert.equal(reasonOf(await fx.post(store, { channelId: sub })), 'team_chat_archived');
  assert.equal((await archive(fx, store, sub, false)).changed, true);
  assert.deepEqual(store.channelHeader(sub).changes.map((change) => change.kind), ['created', 'archived', 'unarchived']);
  // The project channel stays fixed for the actor operations.
  await fx.createChannel(store, 'chan_project_alpha');
  assert.equal(reasonOf(await archive(fx, store, 'chan_project_alpha')), 'team_chat_channel_fixed');
});

test('audit: an archive and an unarchive run the injected audit with the name before committing; a refusing audit changes nothing', async (t) => {
  const fx = createChatFixture(t);
  const store = fx.openStore();
  const sub = await made(fx, store, ALPHA, 'Plans');
  const seen = [];
  assert.equal((await archive(fx, store, sub, true, { audit: (name) => { seen.push(name); return { ok: true }; } })).ok, true);
  assert.deepEqual(seen, ['Plans']);
  const failing = () => ({ ok: false, error: { code: 'CMP-HOST-0005', reason: 'team_unavailable' } });
  assert.equal(reasonOf(await archive(fx, store, sub, false, { audit: failing })), 'team_unavailable');
  assert.equal(store.channelHeader(sub).archived, true);
  assert.equal(reasonOf(await archive(fx, store, sub, false, { audit: () => { throw new Error('boom'); } })), 'team_unavailable');
  assert.equal(store.channelHeader(sub).archived, true);
});

test('removeChannel: a member\'s delete (with an audit) takes an archived sub-channel only; the host\'s force takes any', async (t) => {
  const fx = createChatFixture(t);
  const { store, lines } = open(fx);
  const sub = await made(fx, store, ALPHA, 'Plans');
  await fx.postOk(store, { channelId: sub, text: 'bye' });
  const audited = [];
  const audit = (name) => { audited.push(name); return { ok: true }; };
  assertFailure(await store.removeChannel({ channelId: sub, audit }), FORBIDDEN, 'team_chat_channel_live');
  assert.deepEqual(audited, []);
  assert.equal((await archive(fx, store, sub)).ok, true);
  const failing = () => ({ ok: false, error: { code: 'CMP-HOST-0005', reason: 'team_unavailable' } });
  assert.equal(reasonOf(await store.removeChannel({ channelId: sub, audit: failing })), 'team_unavailable');
  assert.equal(exists(fx, sub), true, 'a refused audit removes nothing');
  const revBefore = store.channelHeader(sub).rev;
  assert.deepEqual(await store.removeChannel({ channelId: sub, audit }), { ok: true, removed: true, channel_rev: revBefore + 1 });
  assert.deepEqual(audited, ['Plans']);
  assert.equal(exists(fx, sub), false);
  assert.deepEqual(listedIds(store), []);
  // Forced: a live sub-channel goes, with no audit.
  const live = await made(fx, store, ALPHA, 'Live');
  assert.deepEqual((await store.removeChannel({ channelId: live, force: true })).removed, true);
  assert.equal(exists(fx, live), false);
  assert.equal(JSON.stringify(lines).includes('Plans'), false, 'no name in a log');
  // An unlisted one answers ok with nothing removed.
  assert.deepEqual(await store.removeChannel({ channelId: live, force: true }), { ok: true, removed: false });
});

test('removeProjectSubChannels: every sub-channel of the project goes with its folders; other projects, project and team channels stay', async (t) => {
  const fx = createChatFixture(t);
  const { store, lines } = open(fx);
  await fx.createChannel(store);
  await fx.createChannel(store, 'chan_project_alpha');
  const doomed = [await made(fx, store, ALPHA, 'One'), await made(fx, store, ALPHA, 'Two')];
  assert.equal((await archive(fx, store, doomed[1])).ok, true);
  const kept = await made(fx, store, BETA, 'One');
  const staged = await store.stageAttachment({ channelId: doomed[0], memberId: ALICE, name: 'plan.txt', mime: 'text/plain',
    bytes: Buffer.from('attachment bytes') });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  await fx.postOk(store, { channelId: doomed[0], attachmentIds: [staged.attachment.id] });
  assert.equal(exists(fx, 'blobs', doomed[0], staged.attachment.id), true);
  await fx.postOk(store, { channelId: kept, text: 'beta stays' });
  const answer = await store.removeProjectSubChannels({ projectId: ALPHA });
  assert.deepEqual(answer, { ok: true, removed: 2 });
  for (const channelId of doomed) {
    assert.equal(exists(fx, channelId), false, channelId);
    assert.equal(exists(fx, 'blobs', channelId), false, `${channelId} attachments`);
    assertFailure(store.channelHeader(channelId), FORBIDDEN, 'team_chat_not_found');
  }
  assert.deepEqual(listedIds(store), ['chan_team', 'chan_project_alpha', kept]);
  assert.deepEqual(fx.readDoc('index.json').channels.map((entry) => entry.channel_id), ['chan_team', 'chan_project_alpha', kept]);
  assert.equal(store.history(kept, { limit: 5 }).messages[0].text, 'beta stays');
  assert.deepEqual(lines.filter((line) => line.event === 'team_chat.channel_removed').map((line) => line.fields),
    [{ channel_id: doomed[0], left: 0 }, { channel_id: doomed[1], left: 0 }]);
  // Nothing left to remove, and a bad id, are answered; a restart reads the same.
  assert.deepEqual(await store.removeProjectSubChannels({ projectId: ALPHA }), { ok: true, removed: 0 });
  for (const projectId of [undefined, 'general', 'chan_project_alpha', 7]) {
    assertFailure(await store.removeProjectSubChannels({ projectId }), INVALID, 'team_chat_request_invalid');
  }
  assert.deepEqual(listedIds(fx.openStore()), ['chan_team', 'chan_project_alpha', kept]);
  // The name is free again in a new sub-channel of the same project.
  assert.equal(reasonOf(await create(fx, store, ALPHA, 'One')), 'ok');
});

test('start pass: a dead project\'s sub-channels go, a live project\'s stay, a throwing lookup keeps them; cut removals are finished', async (t) => {
  const fx = createChatFixture(t);
  const { store, lines } = open(fx);
  await fx.createChannel(store);
  await fx.createChannel(store, 'chan_project_live');
  const liveSub = await made(fx, store, 'project_live', 'Live');
  const goneSub = await made(fx, store, 'project_gone', 'Gone');
  const goneArchived = await made(fx, store, 'project_gone', 'Gone too');
  const cutSub = await made(fx, store, 'project_cut', 'Cut');
  assert.equal((await archive(fx, store, goneArchived)).ok, true);
  await fx.postOk(store, { channelId: goneSub, text: 'x' });
  const asked = [];
  const mark = lines.length;
  const answer = await store.removeDeadProjectChannels({ isLive: (projectId) => {
    asked.push(projectId);
    if (projectId === 'project_cut') throw new Error('lookup failed');
    return projectId === 'project_live';
  } });
  assert.deepEqual(answer, { ok: true, removed: 2, leftovers: 0 });
  assert.deepEqual([...new Set(asked)].sort(), ['project_cut', 'project_gone', 'project_live']);
  assert.deepEqual(listedIds(store), ['chan_team', 'chan_project_live', liveSub, cutSub]);
  for (const channelId of [goneSub, goneArchived]) assert.equal(exists(fx, channelId), false, channelId);
  assert.equal(JSON.stringify(lines.slice(mark)).includes('chan_psub'), false, 'the pass logs no channel id');
  assert.deepEqual(lines.filter((line) => line.event === 'team_chat.dead_channels_removed').map((line) => line.fields),
    [{ removed: 2, leftovers: 0 }]);
  // A removal cut after its index commit leaves a folder no row names; the next pass removes it.
  fx.control.failRemove = true;
  assert.deepEqual(await store.removeProjectSubChannels({ projectId: 'project_live' }), { ok: true, removed: 1 });
  fx.control.failRemove = false;
  assert.equal(exists(fx, liveSub, 'channel.json'), true, 'the folder is left');
  const restarted = fx.openStore();
  assert.deepEqual(listedIds(restarted), ['chan_team', 'chan_project_live', cutSub]);
  assert.deepEqual(await restarted.removeDeadProjectChannels({ isLive: () => true }), { ok: true, removed: 0, leftovers: 1 });
  assert.equal(exists(fx, liveSub), false);
});

test('one list names the channel kinds that carry a name and a topic: the team channel, a custom channel and a sub-channel', () => {
  const { PROFILE_KINDS } = require('../../services/host/team-chat-kinds');
  assert.deepEqual([...PROFILE_KINDS].sort(), ['channel', 'project_sub', 'team']);
});
