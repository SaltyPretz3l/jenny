'use strict';

// new-test-file: row 223 Phase 7 (C3) adds `team.search` (server/team/unified-search.js), one bounded search over
// channel messages, Project Chat rows, decisions and briefs, and file names. A new surface: the module is driven with
// the shared ten-persona cast (the real authorizer and directory) over small in-memory sources, and once through the
// team collab host for the wiring.

const assert = require('node:assert/strict');
const test = require('node:test');

const { validParams } = require('../../server/api-contract');
const registry = require('../../server/team/operation-registry');
const { FILES_IN_ALL, KINDS, createUnifiedSearch } = require('../../server/team/unified-search');
const { projectAnswer } = require('../../services/team/project-answers');
const { PERSONAS, createCollabCast } = require('./helpers/team-collab-cast');

const at = (minute) => `2026-12-01T10:${String(minute).padStart(2, '0')}:00.000Z`;
const DM = (cast) => cast.resources.channel('dm_writer_writer2').id;

// Channel messages newest first, as the chat store's segments serve them (two per segment).
function chatStore(channels, calls = []) {
  return {
    listChannels: () => ({ ok: true, channels: Object.keys(channels).map((id) => ({ channel_id: id, broken: false })) }),
    ensureLoaded: async (id) => { calls.push(['load', id]); },
    segmentBefore: (id, beforeSeq) => {
      calls.push(['read', id]);
      const rows = [...channels[id]].sort((a, b) => b.seq - a.seq).filter((row) => beforeSeq === 0 || row.seq < beforeSeq);
      const page = rows.slice(0, 2);
      return { ok: true, messages: page, next: rows.length > 2 ? page[1].seq : null };
    },
  };
}
const message = (seq, text, minute) => ({ id: `msg_${seq}`, seq, root_id: null, text, created_at: at(minute),
  author: { kind: 'member', member_id: 'member_a' } });

function world(cast, overrides = {}) {
  const calls = [];
  const channels = {
    chan_team: [message(1, 'the falcon plan for everyone', 1)],
    chan_project_alpha: [message(1, 'alpha talks about the falcon', 2)],
    chan_project_beta: [message(1, 'beta hides a falcon', 3)],
    [DM(cast)]: [message(1, 'a private falcon', 4)],
  };
  const sessions = {
    sess_alpha_1: { project_id: 'project_alpha', title: 'Launch notes', rows: [
      { id: 'u1', role: 'user', content: 'where is the falcon doc?', timestamp: at(5), author: { kind: 'member', member_id: 'member_a' } },
      { id: 't1', role: 'assistant', kind: 'tool_use', content: 'falcon tool output', timestamp: at(6) },
      { id: 'a1', role: 'assistant', content: 'The Falcon doc is in notes.', timestamp: at(7) },
      { id: 'm1', role: 'user', kind: 'team_message', content: 'falcon, deleted', deleted: at(8), timestamp: at(8), author: { kind: 'member', member_id: 'member_b' } },
      { id: 'm2', role: 'user', kind: 'team_message', content: 'I saw the falcon too', timestamp: at(9), author: { kind: 'member', member_id: 'member_b' } },
    ] },
    sess_beta_1: { project_id: 'project_beta', title: 'Beta chat', rows: [
      { id: 'u9', role: 'user', content: 'beta falcon question', timestamp: at(10), author: { kind: 'member', member_id: 'member_out' } }] },
  };
  const brains = {
    project_alpha: { brief: { text: 'We ship the falcon in March.', updated_at: at(11) }, decisions: [
      { id: 'dec_1', title: 'Falcon uses SQLite', body: 'because', created_by: 'member_a', created_at: at(12), updated_at: at(12), archived: false },
      { id: 'dec_2', title: 'Old', body: 'falcon retired', created_by: 'member_a', created_at: at(13), updated_at: at(13), archived: true },
      { id: 'dec_3', title: 'Hosting', body: 'the falcon runs on the Pi', created_by: 'member_b', created_at: at(14), updated_at: null, archived: false }] },
    project_beta: { brief: { text: 'beta falcon brief', updated_at: at(15) }, decisions: [] },
  };
  const names = { project_alpha: ['docs/falcon.md', 'src/Falcon.js', 'falcon/readme.md', 'src/other.js'], project_beta: ['falcon-beta.txt'] };
  const search = createUnifiedSearch({
    authorize: overrides.authorize ?? cast.authorize, directory: cast.fixture.directory, logger: overrides.logger ?? null,
    chat: () => chatStore(overrides.channels ?? channels, calls),
    sessions: () => ({ listSessions: () => Object.entries(sessions).map(([id, s]) => ({ id, project_id: s.project_id, title: s.title })),
      peekSessionMessages: (id) => { calls.push(['rows', id]); return sessions[id].rows; } }),
    projects: () => [{ project_id: 'project_alpha' }, { project_id: 'project_beta' }, { project_id: 'project_gone' }],
    brainOf: (projectId) => { calls.push(['brain', projectId]); return brains[projectId] ? { ok: true, brain: brains[projectId] } : { ok: false }; },
    fileNames: async (projectId) => { calls.push(['files', projectId]); return (names[projectId] ?? []).map((path) => ({ path })); },
    ...overrides.options,
  });
  const ask = (persona, params = {}) => search.search({ params: { query: 'falcon', limit: 50, ...params },
    actor: { member_id: cast.actors[persona].member_id, device_id: cast.actors[persona].device_id } });
  return { ask, calls, search };
}
const keyOf = (hit) => [hit.kind, hit.channel_id ?? hit.session_id ?? hit.project_id, hit.message_id ?? hit.decision_id ?? hit.path ?? ''].join(' ');

test('the operation is bound to search.unified, takes no session, and its params are closed', () => {
  assert.equal(registry.actionForOperation('team.search', {}), 'search.unified');
  assert.equal(validParams('team.search', { query: 'a', limit: 20 }), true);
  assert.equal(validParams('team.search', { query: 'a', limit: 50, kinds: ['chats', 'files'], project_id: 'project_alpha', before: 'abc_-' }), true);
  for (const bad of [{ query: '', limit: 5 }, { query: 'a' }, { query: 'a', limit: 51 }, { query: 'a', limit: 5, kinds: [] },
    { query: 'a', limit: 5, kinds: ['chats', 'chats'] }, { query: 'a', limit: 5, kinds: ['people'] }, { query: 'a', limit: 5, before: 'a b' },
    { query: 'x'.repeat(201), limit: 5 }, { query: 'a', limit: 5, member_id: 'member_a' }]) {
    assert.equal(validParams('team.search', bad), false, JSON.stringify(bad));
  }
  assert.deepEqual([...KINDS], ['messages', 'chats', 'decisions', 'files']);
});

test('a writer finds every kind, newest first, files last; tool rows, deleted messages and archived decisions are left out', async () => {
  const cast = createCollabCast();
  const w = world(cast);
  const found = await w.ask('writer');
  assert.deepEqual([found.ok, found.more, found.partial, found.next_before], [true, false, false, null]);
  // The member client's closed answer takes the rows as the host sends them (the rows whose ids this cast writes in
  // the host's real shape: a Project Chat row, the brief and a file).
  const real = found.results.filter((row) => ['chat', 'brief', 'file'].includes(row.kind));
  const taken = projectAnswer('team.search', { ...structuredClone(found), results: structuredClone(real) });
  assert.equal(taken.ok, true, JSON.stringify(taken));
  assert.deepEqual(taken.results, real);
  assert.deepEqual(real.map((row) => row.kind).sort().filter((kind, at, all) => all.indexOf(kind) === at), ['brief', 'chat', 'file']);
  assert.deepEqual(found.results.map(keyOf), [
    'decision project_alpha dec_3', 'decision project_alpha dec_1', 'brief project_alpha ',
    'chat sess_alpha_1 m2', 'chat sess_alpha_1 a1', 'chat sess_alpha_1 u1',
    `message ${DM(cast)} msg_1`, 'message chan_project_alpha msg_1', 'message chan_team msg_1',
    'file project_alpha docs/falcon.md', 'file project_alpha src/Falcon.js']);
  const dated = found.results.filter((hit) => hit.kind !== 'file');
  assert.deepEqual(dated.map((hit) => hit.at), [...dated.map((hit) => hit.at)].sort().reverse());
  const byKey = Object.fromEntries(found.results.map((hit) => [keyOf(hit), hit]));
  assert.deepEqual(byKey['chat sess_alpha_1 a1'], { kind: 'chat', at: at(7), project_id: 'project_alpha', session_id: 'sess_alpha_1',
    message_id: 'a1', author: { kind: 'jenny' }, title: 'Launch notes', excerpt: 'The Falcon doc is in notes.' });
  assert.deepEqual(byKey['chat sess_alpha_1 m2'].author, { kind: 'member', member_id: 'member_b' });
  assert.deepEqual(byKey['decision project_alpha dec_3'], { kind: 'decision', at: at(14), project_id: 'project_alpha', decision_id: 'dec_3',
    author_member_id: 'member_b', title: 'Hosting', excerpt: 'the falcon runs on the Pi' });
  assert.deepEqual(Object.keys(byKey['message chan_team msg_1']).sort(), ['at', 'author', 'channel_id', 'excerpt', 'kind', 'message_id', 'root_id', 'seq']);
  assert.equal(found.results.some((hit) => Object.hasOwn(hit, 'key')), false);
  // A name is matched, not a folder, unless the query names a path.
  assert.deepEqual((await w.ask('writer', { query: 'falcon/', kinds: ['files'] })).results.map((hit) => hit.path), ['falcon/readme.md']);
  assert.deepEqual((await w.ask('writer', { query: '   ' })).error.reason, 'invalid_command_parameters');
});

test('each persona sees only what its own read rows allow, and nothing else is read', async () => {
  const cast = createCollabCast();
  const alpha = ['decision project_alpha dec_3', 'decision project_alpha dec_1', 'brief project_alpha ', 'chat sess_alpha_1 m2',
    'chat sess_alpha_1 a1', 'chat sess_alpha_1 u1'];
  const alphaTail = ['message chan_project_alpha msg_1', 'message chan_team msg_1', 'file project_alpha docs/falcon.md', 'file project_alpha src/Falcon.js'];
  const withDm = [...alpha, `message ${DM(cast)} msg_1`, ...alphaTail];
  const expected = {
    owner: [...alpha, ...alphaTail], admin: [...alpha, ...alphaTail], writer: withDm, writer2: withDm,
    reader: [...alpha, ...alphaTail], read_only: [...alpha, ...alphaTail], pending: [], revoked: [], invite: [],
    outsider: ['brief project_beta ', 'chat sess_beta_1 u9', 'message chan_project_beta msg_1', 'message chan_team msg_1', 'file project_beta falcon-beta.txt'],
  };
  for (const persona of PERSONAS) {
    const w = world(cast);
    const found = await w.ask(persona);
    assert.deepEqual(found.results.map(keyOf), expected[persona], persona);
    const read = w.calls.map(([what, id]) => `${what} ${id}`);
    if (persona === 'outsider') {
      assert.equal(read.some((entry) => /alpha|chan_dm/u.test(entry)), false, 'another project and a DM are never read');
    }
    if (['pending', 'revoked', 'invite'].includes(persona)) assert.deepEqual(read, [], `${persona} reads nothing`);
    assert.equal(read.some((entry) => entry.includes('project_gone')), false, 'a project being deleted is not searched');
  }
});

test('kinds and a project narrow the search; a project the caller cannot see finds nothing', async () => {
  const cast = createCollabCast();
  const w = world(cast);
  assert.deepEqual((await w.ask('writer', { kinds: ['chats'] })).results.map((hit) => hit.kind), ['chat', 'chat', 'chat']);
  assert.deepEqual((await w.ask('writer', { kinds: ['decisions'] })).results.map((hit) => hit.kind), ['decision', 'decision', 'brief']);
  assert.deepEqual((await w.ask('writer', { kinds: ['messages'], project_id: 'project_alpha' })).results.map(keyOf), ['message chan_project_alpha msg_1']);
  assert.deepEqual((await w.ask('writer', { kinds: ['files'] })).results.map((hit) => hit.path), ['docs/falcon.md', 'src/Falcon.js']);
  // With the other kinds a few file names follow the dated rows; alone, up to the limit.
  const many = world(cast, { options: { fileNames: async () => Array.from({ length: 9 }, (_, n) => ({ path: `falcon-${n}.md` })) } });
  assert.equal((await many.ask('writer', { project_id: 'project_alpha' })).results.filter((hit) => hit.kind === 'file').length, FILES_IN_ALL);
  assert.equal((await many.ask('writer', { kinds: ['files'], project_id: 'project_alpha' })).results.length, 9);
  assert.equal((await many.ask('writer', { kinds: ['files'], project_id: 'project_alpha', limit: 4 })).results.length, 4);
  w.calls.length = 0;
  assert.deepEqual((await w.ask('writer', { project_id: 'project_beta' })).results, []);
  assert.deepEqual(w.calls, [], 'nothing of the other project was read');
  assert.deepEqual((await w.ask('outsider', { project_id: 'project_alpha' })).results, []);
});

test('access that ends while the search runs ends the results too', async () => {
  const cast = createCollabCast();
  let cut = false;
  const authorize = (actor, action, resource) => (cut && resource.id === 'sess_alpha_1'
    ? { ok: false, error: { reason: 'team_not_found' } } : cast.authorize(actor, action, resource));
  const w = world(cast, { authorize });
  const original = w.calls.push.bind(w.calls);
  w.calls.push = (entry) => { if (entry[0] === 'rows') cut = true; return original(entry); }; // the rows were read, then access ended
  const found = await w.ask('writer', { kinds: ['chats'] });
  assert.deepEqual(found.results, [], 'no hit of the conversation was added');
});

// JB-470: the file names are walked with yields in between.
test('a project the member left while its file names are walked gives none of them', async () => {
  const cast = createCollabCast();
  let cut = false;
  const authorize = (actor, action, resource) => {
    if (action !== 'project.files.read') return cast.authorize(actor, action, resource);
    return cut && resource.id === 'project_alpha' ? { ok: false, error: { reason: 'team_not_found' } } : { ok: true };
  };
  const names = ['falcon-early.md', ...Array.from({ length: 700 }, (_, n) => `other-${n}.md`), 'falcon-late.md'];
  const w = world(cast, { authorize, options: { yieldTo: async () => { cut = true; }, fileNames: async () => names.map((path) => ({ path })) } });
  assert.deepEqual((await w.ask('writer', { kinds: ['files'] })).results, []);
  cut = false;
  const whole = world(cast, { options: { fileNames: async () => names.map((path) => ({ path })) } });
  assert.deepEqual((await whole.ask('writer', { kinds: ['files'] })).results.map((hit) => hit.path), ['falcon-early.md', 'falcon-late.md']);
});

test('only the newest `limit` are kept; `next_before` pages older ones with no repeat; a cursor is bound to its search', async () => {
  const cast = createCollabCast();
  const channels = { chan_team: Array.from({ length: 7 }, (_, n) => message(n + 1, `falcon ${n + 1}`, 20 + n)) };
  const w = world(cast, { channels });
  const params = { kinds: ['messages'], limit: 3 };
  const first = await w.ask('writer', params);
  assert.deepEqual(first.results.map((hit) => hit.seq), [7, 6, 5]);
  assert.equal(first.more, true);
  const second = await w.ask('writer', { ...params, before: first.next_before });
  assert.deepEqual(second.results.map((hit) => hit.seq), [4, 3, 2]);
  const third = await w.ask('writer', { ...params, before: second.next_before });
  assert.deepEqual([third.results.map((hit) => hit.seq), third.more, third.next_before], [[1], false, null]);
  for (const other of [{ ...params, query: 'falco' }, { ...params, kinds: ['chats'] }, { ...params, project_id: 'project_alpha' }]) {
    assert.equal((await w.ask('writer', { ...other, before: first.next_before })).error.reason, 'team_chat_cursor_invalid', JSON.stringify(other));
  }
  for (const bad of ['abc', Buffer.from('{"v":1}').toString('base64url'), Buffer.from('[1]').toString('base64url')]) {
    assert.equal((await w.ask('writer', { ...params, before: bad })).error.reason, 'team_chat_cursor_invalid');
  }
});

test('many hits from several sources keep one newest-first order, ties included, whatever the page size', async () => {
  const cast = createCollabCast();
  // Three sources, each oldest first by seq, whose minutes interleave and tie: a hit lands mid-list as well as at either end.
  const source = (offset) => Array.from({ length: 12 }, (_, n) => message(n + 1, `falcon ${offset} ${n + 1}`, 10 + Math.floor((n + offset) / 2)));
  const channels = { chan_team: source(0), chan_project_alpha: source(1), [DM(cast)]: source(2) };
  const everything = await world(cast, { channels }).ask('writer', { kinds: ['messages'], limit: 50 });
  assert.equal(everything.results.length, 36);
  const ats = everything.results.map((hit) => hit.at);
  assert.deepEqual(ats, [...ats].sort().reverse(), 'newest first');
  assert.equal(new Set(ats).size < ats.length, true, 'the sources tie');
  const ids = (hits) => hits.map((hit) => `${hit.channel_id} ${hit.message_id}`);
  for (const limit of [1, 5, 7, 36, 50]) {
    const w = world(cast, { channels });
    const paged = [];
    let before;
    for (let guard = 0; guard < 40; guard += 1) {
      const page = await w.ask('writer', { kinds: ['messages'], limit, ...(before ? { before } : {}) });
      assert.equal(page.ok, true);
      assert.equal(page.results.length <= limit, true);
      paged.push(...page.results);
      before = page.next_before;
      if (!before) break;
    }
    assert.deepEqual(ids(paged), ids(everything.results), `limit ${limit}`);
  }
});

test('the row count and the time budget stop the scan with what was found and partial: true', async () => {
  const cast = createCollabCast();
  const channels = { chan_team: Array.from({ length: 9 }, (_, n) => message(n + 1, `falcon ${n + 1}`, 20 + n)) };
  const counted = world(cast, { channels, options: { scanMax: 4 } });
  const some = await counted.ask('writer', { kinds: ['messages'] });
  assert.equal(some.partial, true);
  assert.ok(some.results.length >= 1 && some.results.length < 9, `${some.results.length} of 9`);
  let now = 0;
  const timed = world(cast, { channels, options: { clock: () => { now += 100; return now; }, budgetMs: 150 } });
  const late = await timed.ask('writer', { kinds: ['messages'] });
  assert.equal(late.partial, true);
  assert.ok(late.results.length < 9);
  const whole = await world(cast, { channels }).ask('writer', { kinds: ['messages'] });
  assert.deepEqual([whole.partial, whole.results.length], [false, 9]);
});

test('one search runs at a time and at most eight wait; a ninth is refused', async () => {
  const cast = createCollabCast();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const w = world(cast, { options: { fileNames: async () => { await gate; return []; } } });
  const running = Array.from({ length: 9 }, () => w.ask('writer', { kinds: ['files'] }));
  await new Promise((resolve) => setImmediate(resolve));
  const tenth = await w.ask('writer', { kinds: ['files'] });
  assert.equal(tenth.error.reason, 'team_chat_rate_limit');
  release();
  assert.equal((await Promise.all(running)).every((answer) => answer.ok === true), true);
});

test('the query, an excerpt, a title and a path are in no log line', async () => {
  const cast = createCollabCast();
  const lines = [];
  const logger = { log: (...args) => lines.push(args), info: (...args) => lines.push(args), warn: (...args) => lines.push(args) };
  const w = world(cast, { logger: (...args) => lines.push(args) });
  const other = world(cast, { logger });
  assert.equal((await w.ask('writer')).ok, true);
  assert.equal((await other.ask('writer')).ok, true);
  const text = JSON.stringify(lines).toLowerCase();
  for (const word of ['falcon', 'launch notes', 'hosting', 'docs/']) assert.equal(text.includes(word), false, word);
});

// Final review: a title cut at 240 units through a surrogate pair must stay well formed (a client refuses the whole answer otherwise),
// and a scan of every chat reads through the store's cache-neutral look where it has one.
test('a long title is cut to well-formed text; chats are read through peekSession when the store offers it', async () => {
  const cast = createCollabCast();
  const peeked = [];
  const title = 'x'.repeat(239) + '\u{1F600}';
  const search = createUnifiedSearch({ authorize: cast.authorize, directory: cast.fixture.directory, chat: () => chatStore({}),
    sessions: () => ({ listSessions: () => [{ id: 'sess_alpha_1', project_id: 'project_alpha', title }],
      peekSession: (id) => { peeked.push(id); return { messages: [{ id: 'u1', role: 'user', content: 'falcon here', timestamp: at(5), author: { kind: 'member', member_id: 'member_a' } }] }; },
      peekSessionMessages: () => { throw new Error('the caching read is not used'); } }),
    projects: () => [{ project_id: 'project_alpha' }], brainOf: () => ({ ok: false }), fileNames: async () => [] });
  const found = await search.search({ params: { query: 'falcon', limit: 50, kinds: ['chats'] },
    actor: { member_id: cast.actors.writer.member_id, device_id: cast.actors.writer.device_id } });
  assert.deepEqual(peeked, ['sess_alpha_1']);
  assert.equal(found.results.length, 1);
  const shown = JSON.stringify(found.results[0]);
  assert.equal(shown.isWellFormed(), true);
  assert.equal(shown.includes('x'.repeat(239)), true);
});
