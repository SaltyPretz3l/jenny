'use strict';

// new-test-file: team-chat-subchannels.test.js (the store) plus these would pass 600 lines; this one is the
// authorization matrix, the operations and the project-delete cascade of row 223 Phase 3's project sub-channels.
//
// A sub-channel (`chan_psub_<project_id>_<16 base32>`) is seen by exactly the members of its project, made by a
// project writer and managed by its creator or a project admin; the team owner has no part in it without a project
// row. Run over the shared ten-person cast (helpers/team-collab-cast.js) and a real chat store.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { channelMembers } = require('../../server/team/authorize');
const { activeProjectRole, channelAudience, channelVisible } = require('../../server/team/project-visibility');
const { createChannelOps } = require('../../services/host/team-chat-channel-ops');
const { TeamChatStore } = require('../../services/host/team-chat-store');
const { subChannelId } = require('../../services/host/team-chat-schema');
const { createCollabCast, PERSONAS } = require('./helpers/team-collab-cast');
const { createChatFixture } = require('./helpers/team-chat-fixture');
const { createTeamProjectFixture } = require('./helpers/team-project-fixture');
const { createFixture } = require('./helpers/team-store-fixture');
const { chatAudit } = require('../../services/host/team-chat-host');

const SUFFIX = 'abcdefghijklmnop';
const ALPHA_SUB = subChannelId('project_alpha', SUFFIX);
const BETA_SUB = subChannelId('project_beta', SUFFIX);
const GONE_SUB = subChannelId('project_gone', SUFFIX);
const ALPHA_MEMBERS = ['member_a', 'member_admin', 'member_b', 'member_owner', 'member_reader', 'member_ro'];
const OK = 'ok';
const FORBIDDEN = 'role_forbidden';
const sorted = (values) => [...values].sort();
const reasonOf = (answer) => (answer.ok ? OK : answer.error.reason);

test('visibility: exactly the members of the project see its sub-channel; the audience is the project channel\'s', () => {
  const cast = createCollabCast();
  const { directory } = cast.fixture;
  const seen = (id) => PERSONAS.filter((persona) => channelVisible(directory, cast.actors[persona], id));
  assert.deepEqual(seen(ALPHA_SUB), ['owner', 'admin', 'writer', 'writer2', 'reader', 'read_only']);
  assert.deepEqual(seen(BETA_SUB), ['outsider']);
  assert.deepEqual(seen('chan_project_alpha'), seen(ALPHA_SUB));
  assert.deepEqual(sorted(channelAudience(directory, ALPHA_SUB)), ALPHA_MEMBERS);
  assert.deepEqual(sorted(channelAudience(directory, ALPHA_SUB)), sorted(channelAudience(directory, 'chan_project_alpha')));
  assert.deepEqual(sorted(channelMembers(directory, ALPHA_SUB)), ALPHA_MEMBERS);
  assert.deepEqual([...channelAudience(directory, BETA_SUB)], ['member_out']);
  // A project that is not active, a malformed id and an unknown project give nobody.
  for (const id of [GONE_SUB, `chan_psub_project_nowhere_${SUFFIX}`, `chan_psub_project_alpha_${SUFFIX.toUpperCase()}`,
    'chan_psub_project_alpha', 'chan_psub_']) {
    assert.deepEqual(seen(id), [], id);
    assert.equal(channelAudience(directory, id).size, 0, id);
  }
  assert.equal(activeProjectRole(directory, cast.actors.writer, 'project_alpha'), 'writer');
  assert.equal(activeProjectRole(directory, cast.actors.owner, 'project_beta'), null);
});

test('the authorizer: reading a sub-channel and the manage row, for every persona, in alpha and (the outsider) in beta', () => {
  const cast = createCollabCast();
  const alpha = cast.resources.channel(ALPHA_SUB);
  const row = (action) => PERSONAS.map((persona) => cast.verdict(persona, action, alpha));
  assert.deepEqual(row('chat.read'), [OK, OK, OK, OK, OK, OK, 'member_pending', 'member_revoked', FORBIDDEN, 'team_chat_not_found']);
  assert.deepEqual(row('chat.channel.manage'), [OK, OK, OK, OK, OK, FORBIDDEN, 'member_pending', 'member_revoked', FORBIDDEN,
    'team_chat_not_found']);
  const beta = cast.resources.channel(BETA_SUB);
  assert.equal(cast.verdict('outsider', 'chat.read', beta), OK);
  for (const persona of ['owner', 'admin', 'writer', 'reader']) {
    assert.equal(cast.verdict(persona, 'chat.read', beta), 'team_chat_not_found', persona);
  }
  assert.equal(cast.verdict('owner', 'chat.read', cast.resources.channel(GONE_SUB)), 'team_chat_not_found');
  // The single-owner host never sees a sub-channel.
  const single = cast.singleOwner();
  assert.equal(single.authorize(single.actor, 'chat.read', alpha).ok, false);
});

test('chat.psub.create: a project writer or admin of an active team project; nobody else', () => {
  const cast = createCollabCast();
  const alpha = cast.resources.project('project_alpha');
  assert.deepEqual(PERSONAS.map((persona) => cast.verdict(persona, 'chat.psub.create', alpha)),
    [OK, OK, OK, OK, 'team_project_read_only', FORBIDDEN, 'member_pending', 'member_revoked', FORBIDDEN, 'team_not_found']);
  assert.equal(cast.verdict('outsider', 'chat.psub.create', cast.resources.project('project_beta')), OK);
  assert.equal(cast.verdict('writer', 'chat.psub.create', cast.resources.project('project_beta')), 'team_not_found');
  const gone = cast.resources.project('project_gone');
  for (const persona of ['owner', 'admin', 'writer', 'writer2', 'reader', 'outsider']) {
    assert.equal(cast.verdict(persona, 'chat.psub.create', gone), 'team_not_found', persona);
  }
  const single = cast.singleOwner();
  const refused = single.authorize(single.actor, 'chat.psub.create', alpha);
  assert.equal(refused.ok, false, 'a single-owner host has no team project');
});

// The operation handlers over the cast's directory and a real chat store. `run(persona, operation, params)` calls one
// handler as the dispatcher does; `published` and `audits` record what it announced and audited.
function opsFixture(t, { audit = true } = {}) {
  const fx = createChatFixture(t);
  const store = fx.openStore();
  const cast = createCollabCast();
  const { directory } = cast.fixture;
  const published = [];
  const audits = [];
  const ops = createChannelOps({ store, audience: (id) => channelMembers(directory, id),
    roleOf: (live, projectId) => activeProjectRole(directory, live, projectId),
    ...(audit ? { audit: (entry) => { audits.push(entry); return { ok: true }; } } : {}) });
  const publish = (type, payload, options) => published.push({ type, payload, options });
  const keyOf = (live) => ({ actorId: live.member_id, deviceId: live.device_id, requestId: fx.newRequestId() });
  const run = (persona, operation, params, key = keyOf(cast.actors[persona])) => ops[operation]({ params,
    actor: { member_id: cast.actors[persona].member_id, owner: persona === 'owner' }, live: cast.actors[persona], key, publish });
  const create = async (persona, name, projectId = 'project_alpha') => {
    const made = await run(persona, 'team.chat.psub_create', { project_id: projectId, name });
    assert.equal(made.ok, true, JSON.stringify(made));
    return made.channel_id;
  };
  const update = (persona, id, fields) => run(persona, 'team.chat.channel_update',
    { channel_id: id, expected_rev: store.channelHeader(id).rev, ...fields });
  const archive = (persona, id, on = true) => run(persona, 'team.chat.channel_archive', { channel_id: id, on });
  const remove = (persona, id) => run(persona, 'team.chat.channel_delete', { channel_id: id });
  return { fx, store, cast, directory, published, audits, run, create, update, archive, remove, keyOf };
}

test('team.chat.psub_create: a writer or admin of the project makes one; every other persona is role_forbidden', async (t) => {
  const f = await opsFixture(t);
  const verdicts = {};
  for (const persona of PERSONAS) {
    if (!f.cast.actors[persona].member_id) continue;
    const answer = await f.run(persona, 'team.chat.psub_create', { project_id: 'project_alpha', name: `room of ${persona}` });
    verdicts[persona] = reasonOf(answer);
    if (answer.ok) assert.deepEqual(Object.keys(answer).sort(), ['channel_id', 'ok', 'rev']);
  }
  assert.deepEqual(verdicts, { owner: OK, admin: OK, writer: OK, writer2: OK, reader: FORBIDDEN, read_only: FORBIDDEN,
    pending: FORBIDDEN, revoked: FORBIDDEN, outsider: FORBIDDEN });
  // The outsider writes in beta only, and a project the caller has no role in makes nothing.
  assert.equal(reasonOf(await f.run('outsider', 'team.chat.psub_create', { project_id: 'project_beta', name: 'beta room' })), OK);
  assert.equal(reasonOf(await f.run('writer', 'team.chat.psub_create', { project_id: 'project_beta', name: 'not mine' })), FORBIDDEN);
  assert.equal(reasonOf(await f.run('owner', 'team.chat.psub_create', { project_id: 'project_beta', name: 'owner is no one here' })), FORBIDDEN);
  assert.equal(reasonOf(await f.run('writer', 'team.chat.psub_create', { project_id: 'project_gone', name: 'dying' })), FORBIDDEN);
  assert.equal(f.store.listChannels().channels.filter((info) => info.kind === 'project_sub').length, 5);
  // A caller with no roleOf is no one: nothing is made.
  const blind = createChannelOps({ store: f.store, audience: () => new Set() });
  const refused = await blind['team.chat.psub_create']({ params: { project_id: 'project_alpha', name: 'x' }, live: f.cast.actors.writer,
    actor: { member_id: 'member_a', owner: false }, key: f.keyOf(f.cast.actors.writer), publish: () => {} });
  assert.equal(reasonOf(refused), FORBIDDEN);
  // A role lookup that throws is no role.
  const throwing = createChannelOps({ store: f.store, audience: () => new Set(), roleOf: () => { throw new Error('boom'); } });
  const failed = await throwing['team.chat.psub_create']({ params: { project_id: 'project_alpha', name: 'y' }, live: f.cast.actors.writer,
    actor: { member_id: 'member_a', owner: false }, key: f.keyOf(f.cast.actors.writer), publish: () => {} });
  assert.equal(reasonOf(failed), FORBIDDEN);
});

test('team.chat.psub_create: names, the cap and the receipt answer as the store does; one created event reaches the project', async (t) => {
  const f = await opsFixture(t);
  const key = f.keyOf(f.cast.actors.writer);
  const params = { project_id: 'project_alpha', name: 'Plans', topic: 'Next steps' };
  const made = await f.run('writer', 'team.chat.psub_create', params, key);
  assert.equal(made.ok, true);
  assert.match(made.channel_id, /^chan_psub_project_alpha_[a-z2-7]{16}$/u);
  assert.equal(made.rev, 1);
  const [event, ...rest] = f.published;
  assert.equal(rest.length, 0);
  assert.equal(event.type, 'team_chat_channel');
  assert.deepEqual([event.payload.reason, event.payload.channel_id, event.payload.name, event.payload.topic,
    event.payload.created_by, event.payload.channel_rev], ['created', made.channel_id, 'Plans', 'Next steps', 'member_a', 1]);
  assert.deepEqual(sorted(event.options.audience), ALPHA_MEMBERS);
  assert.equal(event.options.bucket, `teamchat:${made.channel_id}`);
  // The same request again answers the channel and announces nothing; a changed payload is refused.
  assert.deepEqual(await f.run('writer', 'team.chat.psub_create', params, key), { ok: true, channel_id: made.channel_id, rev: 1 });
  assert.equal(reasonOf(await f.run('writer', 'team.chat.psub_create', { ...params, name: 'Other' }, key)), 'request_payload_changed');
  assert.equal(f.published.length, 1);
  assert.equal(reasonOf(await f.run('writer2', 'team.chat.psub_create', { project_id: 'project_alpha', name: 'PLANS' })),
    'team_chat_channel_name_taken');
  assert.equal(reasonOf(await f.run('writer2', 'team.chat.psub_create', { project_id: 'project_alpha', name: '#bad' })),
    'team_chat_channel_name_invalid');
  for (let i = 1; i < 16; i += 1) await f.create('writer', `room ${i}`);
  assert.equal(reasonOf(await f.run('writer', 'team.chat.psub_create', { project_id: 'project_alpha', name: 'seventeenth' })),
    'team_psub_cap');
  assert.equal(f.published.length, 16, 'a refusal announces nothing');
});

test('manage rules: the creator while a writer, a project admin; never another writer, a demoted creator or the owner with no row', async (t) => {
  const f = await opsFixture(t);
  const sub = await f.create('writer', 'Plans');
  const refusedAll = async (label, calls) => {
    for (const [persona, call] of calls) assert.equal(reasonOf(await call(persona)), FORBIDDEN, `${label}: ${persona}`);
  };
  // Update: another writer, a reader, a read-only member and an outsider are refused; the creator and an admin pass.
  await refusedAll('update', ['writer2', 'reader', 'read_only', 'outsider'].map((persona) => [persona,
    (who) => f.update(who, sub, { name: `by ${persona}` })]));
  assert.equal(reasonOf(await f.update('writer', sub, { name: 'Plans two' })), OK);
  assert.equal(reasonOf(await f.update('admin', sub, { topic: 'by an admin' })), OK);
  assert.equal(reasonOf(await f.update('owner', sub, { name: 'Plans three' })), OK, 'the owner is an admin of project_alpha');
  // The owner with no row in the project acts as nobody: `actor.owner` grants nothing.
  f.cast.fixture.setProjectRole('member_owner', 'project_alpha', null);
  await refusedAll('owner without a row', [['owner', (who) => f.update(who, sub, { name: 'Owner way' })],
    ['owner', (who) => f.archive(who, sub)], ['owner', (who) => f.remove(who, sub)]]);
  f.cast.fixture.setProjectRole('member_owner', 'project_alpha', 'admin');
  // A creator demoted to reader loses the right; promoted again, regains it.
  f.cast.fixture.setProjectRole('member_a', 'project_alpha', 'reader');
  await refusedAll('demoted creator', [['writer', (who) => f.update(who, sub, { name: 'Still me' })],
    ['writer', (who) => f.archive(who, sub)]]);
  f.cast.fixture.setProjectRole('member_a', 'project_alpha', null);
  await refusedAll('creator out of the project', [['writer', (who) => f.update(who, sub, { name: 'Gone' })]]);
  f.cast.fixture.setProjectRole('member_a', 'project_alpha', 'writer');
  // Archive: the creator and an admin; another writer is refused.
  assert.equal(reasonOf(await f.archive('writer2', sub)), FORBIDDEN);
  assert.equal(reasonOf(await f.archive('writer', sub)), OK);
  assert.equal(f.store.channelHeader(sub).archived, true);
  // Unarchive and delete are the admin's alone.
  await refusedAll('unarchive', ['writer', 'writer2', 'reader'].map((persona) => [persona, (who) => f.archive(who, sub, false)]));
  await refusedAll('delete', ['writer', 'writer2', 'reader'].map((persona) => [persona, (who) => f.remove(who, sub)]));
  assert.equal(reasonOf(await f.archive('admin', sub, false)), OK);
  assert.equal(f.store.channelHeader(sub).archived, false);
  // A live sub-channel is not deleted, even by an admin; an archived one is, by an admin only.
  assert.equal(reasonOf(await f.remove('admin', sub)), 'team_chat_channel_live');
  assert.equal(reasonOf(await f.archive('admin', sub)), OK);
  assert.equal(reasonOf(await f.remove('owner', sub)), OK, 'the owner is an admin of project_alpha');
  assert.equal(f.store.channelHeader(sub).ok, false);
  // The project channel and a direct conversation stay fixed; a custom channel keeps its own rules.
  await f.fx.createChannel(f.store, 'chan_project_alpha');
  assert.equal(reasonOf(await f.update('admin', 'chan_project_alpha', { name: 'x' })), 'team_chat_channel_fixed');
  assert.equal(reasonOf(await f.archive('owner', 'chan_project_alpha')), 'team_chat_channel_fixed');
  assert.equal(reasonOf(await f.remove('owner', 'chan_project_alpha')), 'team_chat_channel_fixed');
  const custom = (await f.run('writer2', 'team.chat.channel_create', { name: 'Custom' })).channel_id;
  assert.equal(reasonOf(await f.update('admin', custom, { name: 'Custom 2' })), FORBIDDEN, 'an ordinary member is no creator');
  assert.equal(reasonOf(await f.update('owner', custom, { name: 'Custom 2' })), OK, 'the owner acts on a custom channel');
});

test('events: every change goes to the sub-channel\'s audience only, and the audience shrinks when a member leaves the project', async (t) => {
  const f = await opsFixture(t);
  const sub = await f.create('writer', 'Plans');
  const last = () => f.published.at(-1);
  assert.deepEqual(sorted(last().options.audience), ALPHA_MEMBERS);
  assert.equal(reasonOf(await f.update('writer', sub, { name: 'Plans 2' })), OK);
  assert.deepEqual([last().payload.reason, last().payload.name, last().payload.channel_rev], ['updated', 'Plans 2', 2]);
  assert.deepEqual(sorted(last().options.audience), ALPHA_MEMBERS);
  // A refused call and an unchanged update announce nothing.
  const before = f.published.length;
  assert.equal(reasonOf(await f.update('writer2', sub, { name: 'no' })), FORBIDDEN);
  assert.equal(reasonOf(await f.update('writer', sub, { name: 'Plans 2' })), OK);
  assert.equal(f.published.length, before);
  // The reader leaves the project: no access to the sub-channel, no event.
  const { directory } = f;
  assert.equal(channelVisible(directory, f.cast.actors.reader, sub), true);
  f.cast.fixture.setProjectRole('member_reader', 'project_alpha', null);
  assert.equal(channelVisible(directory, f.cast.actors.reader, sub), false);
  assert.equal(f.cast.verdict('reader', 'chat.read', f.cast.resources.channel(sub)), 'team_chat_not_found');
  assert.equal(f.cast.verdict('reader', 'chat.channel.manage', f.cast.resources.channel(sub)), 'team_chat_not_found');
  assert.equal(channelAudience(directory, sub).has('member_reader'), false);
  assert.equal(reasonOf(await f.archive('writer', sub)), OK);
  assert.deepEqual([last().payload.reason, sorted(last().options.audience)],
    ['archived', ALPHA_MEMBERS.filter((id) => id !== 'member_reader')]);
  // A revoked person never counts; a project removed from the team leaves no audience at all.
  f.cast.fixture.setState('device_b1', 'revoked');
  assert.equal(channelAudience(directory, sub).has('member_b'), false);
  assert.equal(reasonOf(await f.archive('admin', sub, false)), OK);
  assert.equal(sorted(last().options.audience).includes('member_b'), false);
  // A delete announces `removed` to the audience it had before the removal.
  assert.equal(reasonOf(await f.archive('admin', sub)), OK);
  assert.equal(reasonOf(await f.remove('admin', sub)), OK);
  assert.deepEqual([last().payload.reason, last().payload.channel_id, sorted(last().options.audience)],
    ['removed', sub, ALPHA_MEMBERS.filter((id) => id !== 'member_reader' && id !== 'member_b')]);
  assert.equal(last().payload.channel_rev > 0, true);
});

test('audit: archive, unarchive and delete of a sub-channel write one entry each, before the change; a failing audit changes nothing', async (t) => {
  const f = await opsFixture(t);
  const sub = await f.create('writer', 'Plans');
  assert.equal(reasonOf(await f.archive('writer', sub)), OK);
  assert.equal(reasonOf(await f.archive('admin', sub, false)), OK);
  assert.equal(reasonOf(await f.archive('admin', sub)), OK);
  assert.equal(reasonOf(await f.remove('admin', sub)), OK);
  assert.deepEqual(f.audits.map((entry) => [entry.kind, entry.actor_member_id, entry.channel_id, entry.name]), [
    ['chat_channel_archived', 'member_a', sub, 'Plans'], ['chat_channel_unarchived', 'member_admin', sub, 'Plans'],
    ['chat_channel_archived', 'member_admin', sub, 'Plans'], ['chat_channel_deleted', 'member_admin', sub, 'Plans']]);
  // An update and a refused call write none; an archive that changes nothing writes none.
  const other = await f.create('writer', 'Other');
  const before = f.audits.length;
  assert.equal(reasonOf(await f.update('writer', other, { name: 'Other 2' })), OK);
  assert.equal(reasonOf(await f.archive('writer2', other)), FORBIDDEN);
  assert.equal(reasonOf(await f.archive('admin', other, false)), OK, 'unarchiving a live channel changes nothing');
  assert.equal(f.audits.length, before);
  // With no audit wired, nothing that needs an entry is written.
  const bare = await opsFixture(t, { audit: false });
  const kept = await bare.create('writer', 'Kept');
  assert.equal(reasonOf(await bare.archive('writer', kept)), 'team_unavailable');
  assert.equal(bare.store.channelHeader(kept).archived, false);
  assert.equal(reasonOf(await bare.remove('admin', kept)), 'team_chat_channel_live');
});

test('audit log: the chat audit of the host writes a sub-channel id; look-alikes and key-like detail text are still refused', async () => {
  const fx = createFixture(null);
  const store = fx.openStore();
  const owner = await fx.bootstrapOwner(store, 'Olive Owner');
  const audit = chatAudit(store);
  const entry = (channelId) => ({ kind: 'chat_channel_archived', actor_member_id: owner.member_id, channel_id: channelId, name: 'Plans' });
  assert.equal(audit(entry('chan_c_abcdefghijklmnop')).ok, true, 'a custom channel');
  assert.equal(audit(entry(ALPHA_SUB)).ok, true, 'a sub-channel');
  for (const lookAlike of [`chan_psub_project_alpha_${'x'.repeat(40)}`, `chan_psub_project_alpha_${SUFFIX.toUpperCase()}`,
    `chan_psub_${'a'.repeat(60)}`, 'chan_psub_project_alpha_abcdefghijklmnop_and_a_long_tail_of_more_letters']) {
    assert.equal(audit(entry(lookAlike)).ok, false, lookAlike);
  }
  assert.throws(() => store.audit.append([{ kind: 'chat_channel_archived', actor_member_id: owner.member_id, name: 'P',
    detail: `channel_id=${ALPHA_SUB} ${'k'.repeat(40)}`, store_rev: store.rev() }]), TypeError);
  const details = store.audit.read({ limit: 20 }).entries.filter((item) => item.kind === 'chat_channel_archived')
    .map((item) => item.detail);
  assert.deepEqual(details, ['channel_id=chan_c_abcdefghijklmnop', `channel_id=${ALPHA_SUB}`]);
});

// A team project fixture whose chat store is the real one, as the E67 test of team-project-delete.test.js builds it.
async function projectHost(t) {
  const h = await createTeamProjectFixture(t);
  const profileDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-psub-delete-')));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const chat = new TeamChatStore({ profileDir, logger: h.fx.logger });
  assert.equal(chat.open().ok, true);
  assert.equal((await chat.createChannel({ channelId: 'chan_team' })).ok, true);
  h.state.chat = chat;
  const author = { actorId: h.seats.carl.member_id, deviceId: h.seats.carl.device_id };
  let counter = 0;
  const make = async (projectId, name) => {
    counter += 1;
    const made = await chat.createSubChannel({ ...author, requestId: `req_${counter}`, projectId, name });
    assert.equal(made.ok, true, JSON.stringify(made));
    return made.channel_id;
  };
  return { h, chat, make, chatDir: path.join(profileDir, 'team-chat') };
}

test('project delete: every sub-channel of the project goes with its channel, folders included; other projects keep theirs', async (t) => {
  const { h, chat, make, chatDir } = await projectHost(t);
  const id = await h.sharedProject('Apollo');
  const other = await h.sharedProject('Gemini');
  const doomed = [await make(id, 'Plans'), await make(id, 'Notes')];
  assert.equal((await chat.archiveChannel({ channelId: doomed[1] })).ok, true);
  const kept = await make(other, 'Plans');
  await h.ok(h.send('alice', 'team.project.delete', { project_id: id }));
  for (const channelId of doomed) {
    for (const where of [channelId, path.join('blobs', channelId)]) assert.equal(fs.existsSync(path.join(chatDir, where)), false, where);
    assert.equal(chat.channelHeader(channelId).error.reason, 'team_chat_not_found');
  }
  assert.deepEqual(chat.listChannels().channels.map((info) => info.channel_id), ['chan_team', `chan_${other}`, kept]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(chatDir, 'index.json'), 'utf8')).channels.map((entry) => entry.channel_id),
    ['chan_team', `chan_${other}`, kept]);
  assert.equal(h.fx.logs.some((entry) => entry.event === 'team_project.sub_channels_remove_failed'), false);
});

test('project delete: a sub-channel removal that fails or is missing is logged by id and reason and never stops the delete; the start pass finishes it', async (t) => {
  const { h, chat, make } = await projectHost(t);
  const cases = [
    ['refused', () => Promise.resolve({ ok: false, error: { code: 'CMP-HOST-0005', reason: 'team_chat_store_failed' } })],
    ['throws', () => { throw new Error('boom'); }],
    ['missing', undefined],
  ];
  for (const [what, replacement] of cases) {
    h.state.chat = new Proxy(chat, { get: (target, key) => (key === 'removeProjectSubChannels' ? replacement
      : (typeof target[key] === 'function' ? target[key].bind(target) : target[key])) });
    const id = await h.sharedProject(`Apollo ${what}`);
    const sub = await make(id, `Plans ${what}`);
    await h.ok(h.send('alice', 'team.project.delete', { project_id: id }));
    assert.equal(h.store.getProject(id), null, what);
    assert.equal(chat.channelHeader(sub).ok, true, `${what}: the sub-channel is still there`);
    const line = h.fx.logs.filter((entry) => entry.event === 'team_project.sub_channels_remove_failed').at(-1);
    assert.equal(line.fields.project_id, id, what);
    assert.equal(JSON.stringify(line.fields).includes(`Plans ${what}`), false, `${what}: no name in the log`);
    // The next start's pass removes it: its project has no row.
    assert.deepEqual(await chat.removeDeadProjectChannels({ isLive: (projectId) => projectId !== id }),
      { ok: true, removed: 1, leftovers: 0 }, what);
    assert.equal(chat.channelHeader(sub).ok, false, `${what}: removed by the pass`);
  }
  assert.deepEqual(chat.listChannels().channels.map((info) => info.channel_id), ['chan_team']);
});
