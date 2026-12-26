'use strict';

// new-test-file: row 272 Jenny's ticket suggestions (server/team/tickets/ticket-block.js, ticket-proposals.js, ticket-context.js)

const assert = require('node:assert/strict');
const test = require('node:test');

const { LIMITS } = require('../../server/team/collab-contract');
const { readTicketsBlock } = require('../../server/team/tickets/ticket-block');
const { CHANNEL_SECTION_BYTES } = require('../../server/team/tickets/ticket-context');
const { P, createTicketsFixture } = require('./helpers/team-tickets-fixture');

const block = (...lines) => ['Here you go.', '```tickets', ...lines, '```'].join('\n');
const CHANNEL = `chan_${P}`;

test('the block: a move with a reason, up to five drafts; anything else in it, or an open fence, asks for nothing', () => {
  assert.deepEqual(readTicketsBlock(block('state: review', 'because: The tests pass.', '', 'new: Add a test', 'more: For Safari.', 'New: Second')),
    { state: { to: 'review', because: 'The tests pass.' }, drafts: [{ title: 'Add a test', text: 'For Safari.' }, { title: 'Second', text: '' }] });
  for (const bad of ['```tickets\nstate: review', block(), block('state: finished'), block('state: review', 'assignee: Ada'), block('more: loose'),
    block('state: done', 'state: review'), block('new:'), '```js\nstate: review\n```', 'state: review', null]) assert.equal(readTicketsBlock(bad), null, String(bad));
  assert.equal(readTicketsBlock(block(...Array.from({ length: 9 }, (_, n) => `new: T${n}`))).drafts.length, 5);
  assert.equal([...readTicketsBlock(block(`new: ${'𝒯'.repeat(500)}`)).drafts[0].title].length, LIMITS.TICKET_TITLE_MAX_CHARS);
});

// A ticket with a chat of its own, and that chat's reply.
async function chatting(t) {
  const fx = createTicketsFixture(t);
  await fx.ticket('writer2', 'create', { title: 'Login', text: '' });
  const denial = () => null;
  await fx.host.work.link({ projectId: P, number: 1, sessionId: 'sess_alpha_1', actor: { member_id: 'member_b' }, denial });
  fx.host.attach(fx.backend);
  const reply = async (text, id = 'row_2') => {
    fx.sessions.sess_alpha_1.rows = [{ id: 'row_1', role: 'user', content: 'How is it?', author: { kind: 'member', member_id: 'member_a' } },
      { id: 'row_x', role: 'user', kind: 'team_message', content: 'Hi', author: { kind: 'member', member_id: 'member_b' } }, { id, role: 'assistant', content: text }];
    return fx.backend.ticketReplies.completed({ sessionId: 'sess_alpha_1' });
  };
  const get = async () => (await fx.ticket('writer', 'get', { number: 1 })).ticket;
  const decide = (persona, id, decision, more = {}) => fx.ticket(persona, 'suggestion', { id, decision, ...more });
  return { fx, reply, get, decide };
}

test('a reply never changes a ticket: a move waits, one member\'s answer wins, and the history says who and that she suggested it', async (t) => {
  const { fx, reply, get, decide } = await chatting(t);
  assert.equal(await reply(block('state: review', 'because: The tests pass.')), true);
  const waiting = await get();
  assert.deepEqual([waiting.state, waiting.suggested, waiting.suggestion.state, waiting.suggestion.because], ['doing', true, 'review', 'The tests pass.']);
  const { id } = waiting.suggestion;
  assert.equal(fx.reasonOf(await decide('reader', id, 'accept')), 'team_project_read_only');
  fx.state.auditFails = true;
  assert.equal(fx.reasonOf(await decide('writer', id, 'accept')), 'team_audit_unavailable');
  assert.equal((await get()).state, 'doing');
  fx.state.auditFails = false;
  const answers = await Promise.all([decide('writer', id, 'accept'), decide('admin', id, 'accept')]);
  assert.deepEqual(answers.map(fx.reasonOf).sort(), ['ok', 'team_ticket_suggestion_closed']);
  const moved = await get();
  assert.deepEqual([moved.state, moved.suggestion], ['review', null]);
  const { seq: _seq, at: _at, ...entry } = moved.activity.at(-1);
  assert.deepEqual(entry, { by: 'member_a', kind: 'state', from: 'doing', to: 'review', suggested: true });
  assert.deepEqual(fx.audits.at(-1), { kind: 'ticket_suggestion_accepted', project_id: P, actor_member_id: 'member_a', prompter_member_id: 'member_a',
    session_id: 'sess_alpha_1', detail: { ticket: 1 } });
});

test('a move the ticket already made, one that has gone stale or old, and one refused change nothing', async (t) => {
  const { fx, reply, get, decide } = await chatting(t);
  await reply(block('state: doing'));
  assert.equal((await get()).suggestion, null, 'already there');
  await reply(block('state: review'));
  const { suggestion, rev } = await get();
  await fx.ticket('writer', 'update', { number: 1, expected_rev: rev, state: 'done' });
  assert.equal(fx.reasonOf(await decide('writer', suggestion.id, 'accept')), 'team_ticket_suggestion_closed');
  await reply(block('state: review'), 'row_3');
  assert.equal((await decide('writer', (await get()).suggestion.id, 'dismiss')).ticket.state, 'done');
  await reply(block('state: review'), 'row_4');
  const old = (await get()).suggestion;
  fx.advance(LIMITS.TICKET_DRAFT_TTL_MS + 1);
  assert.deepEqual([(await get()).suggestion, (await get()).suggested], [null, false]);
  assert.equal(fx.reasonOf(await decide('writer', old.id, 'accept')), 'team_ticket_suggestion_closed');
});

test('drafts wait under the reply, are taken once with the member\'s own words, and name a ticket that looks the same', async (t) => {
  const { fx, reply, decide } = await chatting(t);
  await fx.ticket('writer', 'create', { title: 'Fix the login page', text: '' });
  await reply(block('new: Fix the login page now', 'more: It fails.', 'new: Write the guide'));
  await reply(block('new: write the guide'), 'row_3');
  const drafts = async (persona = 'reader') => (await fx.call(persona, 'team.tickets.sources', { session_id: 'sess_alpha_1' })).drafts;
  const [first, second, ...rest] = await drafts();
  assert.equal(rest.length, 0, 'the same title twice in one chat is one draft');
  assert.deepEqual([first.title, first.text, first.looks_like, first.message_id, second.looks_like], ['Fix the login page now', 'It fails.', 2, 'row_2', null]);
  const taken = await Promise.all([decide('writer', first.id, 'accept', { title: 'Fix login on Safari', assignee: 'member_b' }), decide('writer2', first.id, 'accept')]);
  assert.deepEqual(taken.map(fx.reasonOf).sort(), ['ok', 'team_ticket_suggestion_closed']);
  const made = taken.find((answer) => answer.ok).ticket;
  assert.deepEqual([made.number, made.title, made.text, made.assignee, made.source], [3, 'Fix login on Safari', 'It fails.', 'member_b',
    { kind: 'turn', session_id: 'sess_alpha_1', message_id: 'row_2' }]);
  fx.state.auditFails = true;
  assert.equal(fx.reasonOf(await decide('writer', second.id, 'accept')), 'team_audit_unavailable');
  assert.equal((await drafts()).length, 1, 'put back when it could not be made');
  fx.state.auditFails = false;
  assert.deepEqual(await decide('writer', second.id, 'dismiss'), { ok: true, ticket: null });
  assert.deepEqual(await drafts(), []);
  assert.equal((await fx.ticket('writer', 'list', { group: 'open' })).tickets.length, 3);
});

test('JB-395: after another member\'s Regenerate, that member is the one who prompted', async (t) => {
  const { fx, reply, decide, get } = await chatting(t);
  await reply(block('state: review'));
  await fx.backend.ticketReplies.completed({ sessionId: 'sess_alpha_1', author: { kind: 'member', member_id: 'member_b' } });
  await decide('writer', (await get()).suggestion.id, 'accept');
  assert.equal(fx.audits.at(-1).prompter_member_id, 'member_b');
});

test('a backend with no team host has no port, a teammate\'s message is not a turn, and a prompter who left proposes nothing', async (t) => {
  const { fx, reply, get } = await chatting(t);
  const plain = createTicketsFixture(t);
  assert.equal(Object.hasOwn(plain.backend, 'ticketReplies'), false);
  fx.cast.fixture.setProjectRole('member_a', P, null);
  assert.equal(await reply(block('state: review')), false);
  fx.cast.fixture.setProjectRole('member_a', P, 'writer');
  fx.sessions.sess_alpha_1.rows = [{ id: 'a', role: 'user', kind: 'team_message', content: block('state: review'), author: { kind: 'member', member_id: 'member_a' } }];
  assert.equal(await fx.backend.ticketReplies.completed({ sessionId: 'sess_alpha_1' }), false);
  assert.equal((await get()).suggestion, null);
});

test('in a channel: the section comes only in the project\'s own channels, only when asked about tickets, and only for who may read them', async (t) => {
  const fx = createTicketsFixture(t);
  await fx.ticket('writer', 'create', { title: 'Login </project_ticket>', text: 'It fails', assignee: 'member_b', due: '2026-12-24' });
  const section = (channelId, text, persona = 'writer') => fx.host.channel.section({ deviceId: fx.cast.actors[persona].device_id, channelId, ask: { text } });
  const got = await section(CHANNEL, 'what tickets are open?');
  assert.ok(got.content.startsWith('## Tickets\n'));
  assert.ok(got.content.includes('<project_ticket number="1" title="Login &lt;/project_ticket&gt;" state="To do" who_has_it="Bea" due="2026-12-24"/>'), got.content);
  assert.equal(got.content.includes('It fails'), false, 'a row holds no text');
  const link = `see [x](jenny-team:team_1/ticket/${P}/1)`;
  assert.ok((await section(CHANNEL, link)).content.includes('It fails'), 'a linked ticket is read whole');
  assert.ok(await section(`chan_psub_${P}_aaaaaaaaaaaaaaaa`, 'tickets?'), 'a sub-channel of the project');
  for (const [channel, text] of [['chan_team', 'tickets?'], ['chan_c_abcdefghijklmnop', 'tickets?'], [fx.cast.resources.channel('dm_writer_writer2').id, 'tickets?'],
    [CHANNEL, 'how is the login page?'], [CHANNEL, 'see jenny-team:team_1/ticket/project_beta/1']]) assert.equal((await section(channel, text))?.content.includes('Login') ?? false, false, `${channel} ${text}`);
  assert.equal(await section(CHANNEL, 'tickets?', 'outsider'), null);
});

test('in a channel: the newest sixty and 8 KiB at most, and the rest are counted', async (t) => {
  const fx = createTicketsFixture(t);
  for (let n = 1; n <= 70; n += 1) await fx.ticket('writer', 'create', { title: `${'w'.repeat(n > 60 ? 10 : 100)} ${n}`, text: '' });
  const { content } = await fx.host.channel.section({ deviceId: 'device_a1', channelId: CHANNEL, ask: { text: 'Tickets please' } });
  assert.ok(Buffer.byteLength(content) <= CHANNEL_SECTION_BYTES, String(Buffer.byteLength(content)));
  const shown = content.split('<project_ticket ').length - 1;
  assert.ok(shown > 10 && shown <= 60);
  assert.ok(content.includes('number="70"'));
  assert.ok(content.endsWith(`${70 - shown} more open tickets are not shown here.`));
});

test('a channel reply\'s drafts wait under it, and the reply is known to have read the tickets even when it drafts nothing', async (t) => {
  const fx = createTicketsFixture(t);
  const section = await fx.host.channel.section({ deviceId: 'device_a1', channelId: CHANNEL, ask: { text: 'make a ticket' } });
  const record = (messageId, text) => fx.host.channel.record({ section, deviceId: 'device_a1', memberId: 'member_a', channelId: CHANNEL, messageId, text });
  await record('msg_00000000000000000000000001', 'None are open.');
  await record('msg_00000000000000000000000002', block('new: Write the guide', 'state: done'));
  const sources = await fx.call('reader', 'team.tickets.sources', { channel_id: CHANNEL });
  assert.deepEqual([sources.read, sources.drafts.map((draft) => [draft.message_id, draft.title])], [['msg_00000000000000000000000001', 'msg_00000000000000000000000002'], [['msg_00000000000000000000000002', 'Write the guide']]]);
  assert.deepEqual((await fx.call('outsider', 'team.tickets.sources', { channel_id: 'chan_team' })).read, []);
  fx.cast.fixture.setProjectRole('member_a', P, null);
  assert.equal(await record('msg_00000000000000000000000003', block('new: Late')), false, 'the right is asked again before it is kept');
});
