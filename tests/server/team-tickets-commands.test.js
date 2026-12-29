'use strict';

// new-test-file: row 272 project ticket operations (server/team/tickets/ticket-commands.js, ticket-index.js)

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');

const { LIMITS } = require('../../server/team/collab-contract');
const { newTicket } = require('../../server/team/tickets/ticket-schema');
const { P, createTicketsFixture } = require('./helpers/team-tickets-fixture');

const NEWS = 'team_ticket_news';
const CHANGED = 'team_project_tickets_changed';

test('a writer makes a ticket and the answer, the event and the list agree; a big ticket still answers', async (t) => {
  const fx = createTicketsFixture(t);
  const made = await fx.ticket('writer', 'create', { title: '  Fix the login page ', text: 'é'.repeat(8000), label: 'bug', due: '2026-12-24' });
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.equal(made.source_kept, false);
  const { ticket } = made;
  assert.deepEqual([ticket.number, ticket.rev, ticket.title, ticket.state, ticket.assignee, ticket.label, ticket.due, ticket.following, ticket.news],
    [1, 1, 'Fix the login page', 'todo', null, 'bug', '2026-12-24', true, null]);
  assert.equal(ticket.text.length, 8000, 'more than a receipt may hold');
  assert.deepEqual(fx.takeEvents(), [{ type: CHANGED, payload: { project_id: P, number: 1, rev: 1, change: 'created' },
    to: ['member_a', 'member_admin', 'member_b', 'member_owner', 'member_reader', 'member_ro'], bucket: `project:${P}` }]);
  const listed = await fx.ticket('read_only', 'list', { group: 'open' });
  assert.deepEqual([listed.tickets.map((row) => row.number), listed.next, listed.counts, listed.labels],
    [[1], null, { todo: 1, doing: 0, review: 0, done: 0, wont: 0 }, ['bug']]);
  assert.equal(Object.hasOwn(listed.tickets[0], 'text'), false);
});

test('an exact retry makes one ticket and adds one comment', async (t) => {
  const fx = createTicketsFixture(t);
  const create = () => fx.call('writer', 'team.project.tickets.create', { project_id: P, title: 'Once', text: '' }, { requestId: 'req_same' });
  const [first, second] = [await create(), await create()];
  assert.deepEqual([first.ticket.number, second.ticket.number], [1, 1]);
  const comment = () => fx.call('writer', 'team.project.tickets.comment', { project_id: P, number: 1, text: 'Hi' }, { requestId: 'req_same_2' });
  await comment();
  assert.equal((await comment()).ticket.comments, 1);
});

// JB-465: the receipt holds a number for 24 hours, and the ticket is read again for each retry.
test('a retry reads the ticket as it is now: nothing of a deleted one, and nothing for a member who lost the project meanwhile', async (t) => {
  const fx = createTicketsFixture(t);
  const create = () => fx.call('writer', 'team.project.tickets.create', { project_id: P, title: 'Secret', text: 'Secret text' }, { requestId: 'req_same' });
  assert.equal((await create()).ticket.number, 1);
  await fx.ticket('admin', 'delete', { number: 1, expected_rev: 1 });
  const gone = await create();
  assert.deepEqual([fx.reasonOf(gone), JSON.stringify(gone).includes('Secret')], ['team_ticket_not_found', false]);
  await fx.ticket('admin', 'restore', { number: 1 });
  assert.equal((await create()).ticket.number, 1, 'back once it is restored');
  const pending = create();
  fx.cast.fixture.setProjectRole('member_a', P, null);
  assert.equal(fx.reasonOf(await pending), 'team_not_found');
});

test('Work on this: the ticket in its answer is read by the same rules', async (t) => {
  const fx = createTicketsFixture(t);
  await fx.ticket('writer', 'create', { title: 'One', text: '' });
  const answer = { ok: true, session_id: 'sess_alpha_1', linked: true, number: 1 };
  const who = { projectId: P, memberId: 'member_a' };
  assert.equal((await fx.host.commands.work.complete(answer, who)).ticket.number, 1);
  assert.equal(fx.reasonOf(await fx.host.commands.work.complete(answer, { ...who, memberId: 'member_out' })), 'team_ticket_not_found');
  await fx.ticket('admin', 'delete', { number: 1, expected_rev: 1 });
  assert.equal(fx.reasonOf(await fx.host.commands.work.complete(answer, who)), 'team_ticket_not_found');
});

test('who may do what: readers comment, the team read-only member follows, admins delete, outsiders find nothing', async (t) => {
  const fx = createTicketsFixture(t);
  await fx.ticket('writer', 'create', { title: 'One', text: '' });
  const verdicts = async (name, params) => Object.fromEntries(await Promise.all(['admin', 'writer2', 'reader', 'read_only', 'outsider']
    .map(async (persona) => [persona, fx.reasonOf(await fx.ticket(persona, name, params))])));
  assert.deepEqual(await verdicts('comment', { number: 1, text: 'Hi' }),
    { admin: 'ok', writer2: 'ok', reader: 'ok', read_only: 'role_forbidden', outsider: 'team_not_found' });
  assert.deepEqual(await verdicts('follow', { number: 1, on: true }), { admin: 'ok', writer2: 'ok', reader: 'ok', read_only: 'ok', outsider: 'team_not_found' });
  assert.deepEqual(await verdicts('create', { title: 'x', text: '' }),
    { admin: 'ok', writer2: 'ok', reader: 'team_project_read_only', read_only: 'role_forbidden', outsider: 'team_not_found' });
  assert.equal(fx.reasonOf(await fx.ticket('writer', 'delete', { number: 1, expected_rev: 1 })), 'role_forbidden');
  assert.deepEqual((await fx.call('outsider', 'team.tickets.mine')).tickets, []);
});

test('two people editing at once: the second is told and nothing of theirs is written', async (t) => {
  const fx = createTicketsFixture(t);
  await fx.ticket('writer', 'create', { title: 'One', text: '' });
  assert.equal((await fx.ticket('writer', 'update', { number: 1, expected_rev: 1, title: 'Mine' })).ticket.rev, 2);
  const before = fs.readFileSync(fx.ticketFile(1), 'utf8');
  fx.takeEvents();
  assert.equal(fx.reasonOf(await fx.ticket('writer2', 'update', { number: 1, expected_rev: 1, title: 'Theirs' })), 'team_ticket_conflict');
  assert.equal(fs.readFileSync(fx.ticketFile(1), 'utf8'), before);
  assert.deepEqual(fx.takeEvents(), []);
  const [a, b] = await Promise.all([fx.ticket('writer', 'update', { number: 1, expected_rev: 2, state: 'doing' }),
    fx.ticket('writer2', 'update', { number: 1, expected_rev: 2, state: 'done' })]);
  assert.deepEqual([a, b].map(fx.reasonOf).sort(), ['ok', 'team_ticket_conflict']);
});

test('a role lost while the project loads refuses the write', async (t) => {
  const fx = createTicketsFixture(t);
  const pending = fx.ticket('writer', 'create', { title: 'Late', text: '' });
  fx.cast.fixture.setProjectRole('member_a', P, 'reader');
  assert.equal(fx.reasonOf(await pending), 'team_project_read_only');
  assert.equal(fs.existsSync(fx.folder()), false);
});

test('news: being given a ticket, a comment and a move reach the followers alone, never the one who acted, until they open it', async (t) => {
  const fx = createTicketsFixture(t);
  await fx.ticket('writer', 'create', { title: 'One', text: '', assignee: 'member_b' });
  const newsTo = () => fx.takeEvents().filter((event) => event.type === NEWS).map((event) => [event.to, event.payload.change, event.payload.actor_member_id]);
  assert.deepEqual(newsTo(), [[['member_b'], 'assigned', 'member_a']]);
  const mine = async (persona) => (await fx.call(persona, 'team.tickets.mine')).tickets.map((row) => [row.number, row.news]);
  assert.deepEqual(await mine('writer2'), [[1, { change: 'assigned', by: 'member_a' }]]);
  assert.deepEqual(await mine('writer'), [], 'one\'s own action is never news');
  assert.deepEqual(await fx.ticket('writer2', 'seen', { number: 1 }), { ok: true });
  assert.deepEqual(await mine('writer2'), [[1, null]], 'still theirs, no longer news');
  await fx.ticket('writer2', 'comment', { number: 1, text: 'On it' });
  assert.deepEqual(newsTo(), [[['member_a'], 'commented', 'member_b']]);
  assert.deepEqual(await mine('writer'), [[1, { change: 'commented', by: 'member_b' }]]);
  await fx.ticket('writer', 'follow', { number: 1, on: false });
  await fx.ticket('writer2', 'update', { number: 1, expected_rev: 2, state: 'review' });
  assert.deepEqual(newsTo(), [], 'someone who stopped following hears nothing');
  assert.deepEqual(await mine('writer'), []);
  assert.equal((await fx.ticket('writer', 'get', { number: 1 })).ticket.rev, 3, 'seen and follow raise no rev');
});

test('only someone who can write in the project can have a ticket; one who left shows as left and counts as nobody', async (t) => {
  const fx = createTicketsFixture(t);
  assert.equal(fx.reasonOf(await fx.ticket('writer', 'create', { title: 'x', text: '', assignee: 'member_reader' })), 'team_ticket_assignee_invalid');
  await fx.ticket('writer', 'create', { title: 'One', text: '', assignee: 'member_b' });
  fx.cast.fixture.setProjectRole('member_b', P, null);
  const listed = await fx.ticket('writer', 'list', { group: 'open', who: 'none' });
  assert.deepEqual(listed.tickets.map((row) => [row.assignee, row.holder_left]), [['member_b', true]]);
  assert.deepEqual((await fx.ticket('writer', 'list', { group: 'open', who: 'member_a' })).tickets, []);
});

test('comments: only the author edits or deletes one; a deleted one keeps its place; 200 is the most', async (t) => {
  const fx = createTicketsFixture(t);
  await fx.ticket('writer', 'create', { title: 'One', text: '' });
  const { ticket } = await fx.ticket('reader', 'comment', { number: 1, text: 'First' });
  const { seq } = ticket.activity.at(-1);
  assert.equal(fx.reasonOf(await fx.ticket('admin', 'comment_edit', { number: 1, seq, text: 'No' })), 'team_ticket_not_author');
  assert.equal(fx.reasonOf(await fx.ticket('admin', 'comment_delete', { number: 1, seq })), 'team_ticket_not_author');
  const edited = await fx.ticket('reader', 'comment_edit', { number: 1, seq, text: 'First, better' });
  assert.deepEqual([edited.ticket.activity.at(-1).text, edited.ticket.activity.at(-1).edited_at !== null], ['First, better', true]);
  const gone = await fx.ticket('reader', 'comment_delete', { number: 1, seq });
  assert.deepEqual([gone.ticket.comments, gone.ticket.activity.at(-1).gone, gone.ticket.activity.at(-1).text], [0, true, '']);
  assert.equal(fs.readFileSync(fx.ticketFile(1), 'utf8').includes('First'), false, 'its words are gone from disk');
  assert.equal(fx.reasonOf(await fx.ticket('reader', 'comment_edit', { number: 1, seq, text: 'Back' })), 'team_ticket_not_found');
  for (let n = 1; n < LIMITS.TICKET_COMMENTS_MAX; n += 1) await fx.ticket('writer', 'comment', { number: 1, text: `n${n}` });
  assert.equal(fx.reasonOf(await fx.ticket('writer', 'comment', { number: 1, text: 'one more' })), 'team_ticket_comment_limit');
  const page = await fx.ticket('writer', 'get', { number: 1 });
  assert.deepEqual([page.ticket.activity.length, page.ticket.more], [LIMITS.TICKET_ACTIVITY_PAGE, true]);
  const older = await fx.ticket('writer', 'activity', { number: 1, before: page.ticket.activity[0].seq });
  assert.equal(older.activity.at(-1).seq, page.ticket.activity[0].seq - 1);
});

test('delete needs an admin and the audit first; the ticket comes back within seven days and is gone after', async (t) => {
  const fx = createTicketsFixture(t);
  await fx.ticket('writer', 'create', { title: 'One', text: '' });
  fx.state.auditFails = true;
  assert.equal(fx.reasonOf(await fx.ticket('admin', 'delete', { number: 1, expected_rev: 1 })), 'team_audit_unavailable');
  assert.equal((await fx.ticket('admin', 'get', { number: 1 })).ok, true, 'nothing changed');
  fx.state.auditFails = false;
  assert.deepEqual(await fx.ticket('admin', 'delete', { number: 1, expected_rev: 1 }), { ok: true });
  assert.equal(fx.reasonOf(await fx.ticket('writer', 'get', { number: 1 })), 'team_ticket_not_found');
  assert.equal((await fx.ticket('admin', 'trash')).tickets[0].deleted_at !== null, true);
  assert.equal((await fx.ticket('admin', 'restore', { number: 1 })).ticket.number, 1);
  assert.deepEqual(fx.audits.map((entry) => [entry.kind, entry.actor_member_id, entry.detail]),
    [['ticket_deleted', 'member_admin', { ticket: 1 }], ['ticket_restored', 'member_admin', { ticket: 1 }]]);
  await fx.ticket('admin', 'delete', { number: 1, expected_rev: 3 });
  fx.advance(LIMITS.TICKET_TRASH_MS + 1);
  fx.host.dispose();
  const later = createTicketsFixture(t, { profile: fx.dir, now: fx.state.now });
  assert.deepEqual((await later.ticket('admin', 'trash')).tickets, []);
});

// Writes `count` ticket files straight to disk, then opens a host over them.
function filled(t, count, build) {
  const seed = createTicketsFixture(t);
  fs.mkdirSync(`${seed.folder()}/t`, { recursive: true });
  for (let number = 1; number <= count; number += 1) {
    const at = new Date(Date.parse('2026-12-01T00:00:00.000Z') + number * 1000).toISOString();
    const ticket = newTicket({ projectId: P, number, title: `Ticket ${number}`, text: '' }, { by: 'member_a', at });
    fs.writeFileSync(seed.ticketFile(number), JSON.stringify(Object.assign(ticket, build(number, at))));
  }
  return createTicketsFixture(t, { profile: seed.dir });
}

test('the list: due date first, then newest number; pages stay under 512 KiB and miss or repeat nothing', async (t) => {
  const wide = '𝒯'.repeat(LIMITS.TICKET_TITLE_MAX_CHARS);
  const fx = filled(t, 1200, (number, at) => (number % 3 === 0 ? { title: wide, state: 'done', closed_at: at }
    : { title: number % 5 === 0 ? wide : `Ticket ${number}`, due: number % 10 === 0 ? `2027-01-${String((number % 28) + 1).padStart(2, '0')}` : null }));
  const walk = async (group) => {
    const rows = [];
    let cursor;
    do {
      const page = await fx.ticket('writer', 'list', { group, ...(cursor ? { cursor } : {}) });
      assert.equal(page.ok, true, JSON.stringify(page).slice(0, 200));
      assert.ok(Buffer.byteLength(JSON.stringify(page.tickets)) <= LIMITS.TICKET_PAGE_BYTES + 2);
      assert.ok(page.tickets.length <= LIMITS.TICKET_PAGE_ROWS);
      rows.push(...page.tickets);
      cursor = page.next ?? undefined;
    } while (cursor);
    return rows;
  };
  const open = await walk('open');
  assert.equal(new Set(open.map((row) => row.number)).size, 800);
  const key = (row) => [row.due ?? '~', 1e6 - row.number];
  assert.deepEqual(open.map((row) => row.number), [...open].sort((a, b) => (key(a)[0] < key(b)[0] ? -1 : key(a)[0] > key(b)[0] ? 1 : key(a)[1] - key(b)[1])).map((row) => row.number));
  const done = await walk('done');
  assert.deepEqual([done.length, done[0].number, done.at(-1).number], [400, 1200, 3], 'newest closed first');
  assert.deepEqual((await fx.ticket('writer', 'list', { group: 'open', find: '#1001' })).tickets.map((row) => row.number), [1001]);
  assert.deepEqual((await fx.ticket('writer', 'list', { group: 'open', find: 'TICKET 1001' })).tickets.map((row) => row.number), [1001]);
  assert.equal(fx.reasonOf(await fx.ticket('writer', 'list', { group: 'open', cursor: 'abcd' })), 'invalid_command_parameters');
});

test('limits: 2,000 open tickets is full for a new one and for a reopened one', async (t) => {
  const fx = filled(t, LIMITS.TICKETS_OPEN_MAX + 1, (number, at) => (number === 1 ? { state: 'done', closed_at: at } : {}));
  assert.equal(fx.reasonOf(await fx.ticket('writer', 'create', { title: 'x', text: '' })), 'team_ticket_limit');
  assert.equal(fx.reasonOf(await fx.ticket('writer', 'update', { number: 1, expected_rev: 1, state: 'todo' })), 'team_ticket_limit');
  assert.equal((await fx.ticket('writer', 'update', { number: 2, expected_rev: 1, state: 'done' })).ok, true);
  assert.equal((await fx.ticket('writer', 'update', { number: 1, expected_rev: 1, state: 'todo' })).ok, true);
});

test('changes have a counter of their own, and no event or log line holds words', async (t) => {
  const fx = createTicketsFixture(t, { ticketLimit: { limit: 2, windowMs: 60_000, maxKeys: 8 } });
  await fx.ticket('writer', 'create', { title: 'Secret title', text: 'Secret text', label: 'secretlabel' });
  await fx.ticket('writer', 'comment', { number: 1, text: 'Secret comment' });
  assert.equal(fx.reasonOf(await fx.ticket('writer', 'comment', { number: 1, text: 'third' })), 'team_rate_limit');
  assert.equal((await fx.ticket('writer', 'get', { number: 1 })).ok, true, 'reads are not counted there');
  assert.equal(/secret/iu.test(JSON.stringify([fx.events, fx.lines])), false);
});

test('JB-730: seen and follow count on the ticket limiter, not the list limiter', async (t) => {
  const fx = createTicketsFixture(t, {
    ticketLimit: { limit: 2, windowMs: 60_000, maxKeys: 8 },
    listLimit: { limit: 10, windowMs: 60_000, maxKeys: 8 },
  });
  assert.equal((await fx.ticket('writer', 'create', { title: 'One', text: '' })).ok, true);
  assert.equal((await fx.ticket('read_only', 'follow', { number: 1, on: true })).ok, true);
  assert.equal((await fx.ticket('read_only', 'seen', { number: 1 })).ok, true);
  assert.equal(fx.reasonOf(await fx.ticket('read_only', 'follow', { number: 1, on: false })), 'team_rate_limit');
  assert.equal((await fx.ticket('read_only', 'get', { number: 1 })).ok, true, 'reads still use the list limiter');
});

test('JB-730: a capped creator never blocks teammates on their ticket, and admins can always soft-delete at cap', async (t) => {
  const fx = createTicketsFixture(t, { storageLimits: { projectBytes: 6000, teamBytes: 6000, memberBytes: 1500 } });
  assert.equal((await fx.ticket('writer', 'create', { title: 'Filled', text: 'a'.repeat(900) })).ok, true);
  assert.equal(fx.reasonOf(await fx.ticket('writer', 'create', { title: 'Over', text: 'b'.repeat(900) })), 'team_ticket_limit');
  // Another member can still comment on the capped creator's ticket and follow it.
  assert.equal((await fx.ticket('reader', 'comment', { number: 1, text: 'Teammate note' })).ok, true);
  // Soft-deleting succeeds even when the ticket's creator is over their member share or the project is full.
  assert.equal((await fx.ticket('admin', 'delete', { number: 1, expected_rev: 2 })).ok, true);
});

test('switched off: every operation says so, nothing is read, and the project list carries the flag', async (t) => {
  const on = createTicketsFixture(t);
  assert.equal(on.commands.projectListExtras({ deviceId: 'device_a1' }).tickets, true);
  const fx = createTicketsFixture(t, { env: { JENNY_ENABLE_TEAM_TICKETS: '0' } });
  assert.equal(fx.commands.projectListExtras({ deviceId: 'device_a1' }).tickets, false);
  assert.equal(fx.reasonOf(await fx.ticket('writer', 'list', { group: 'open' })), 'team_tickets_off');
  assert.equal(fx.reasonOf(await fx.ticket('writer', 'create', { title: 'x', text: '' })), 'team_tickets_off');
  assert.equal(fs.existsSync(fx.folder()), false);
});
