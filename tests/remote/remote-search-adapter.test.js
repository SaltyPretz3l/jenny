'use strict';

// Chat search for a paired phone: names from Desktop's list and words from the sidecar's index, with every hit
// checked against the chat as it is now. Real session access and real list rows over fake chats.
// new-test-file: a new module (remote-search-adapter.js).
const assert = require('node:assert/strict');
const test = require('node:test');

const { createRemoteSearchAdapter, SEARCH_TIMEOUT_MS } = require('../../services/remote/remote-search-adapter');
const { createRemotePersonalAdapter } = require('../../services/remote/remote-personal-adapter');
const { createSessionAccess } = require('../../services/remote/remote-session-access');
const { createDeviceActor } = require('../../services/remote/remote-policy');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');
const { API_VERSION } = require('../../services/backend/sidecar-client');

const ACTOR = createDeviceActor({ deviceId: 'rdev_0123456789abcdef', label: 'Phone', transport: 'loopback_https', sessionEpoch: 'epoch1' });

function chat(id, title, extra = {}) {
  return {
    id, title, project_id: 'project_general', session_type: 'chat', session_role: null, lockdown: false, message_count: 4,
    updated_at: '2026-12-09T10:00:00.000Z', run_mode: 'ask', plan_mode: false, preferred_model: '', ...extra,
  };
}

const HELPER_META = { schema_version: 1, helper_id: 'h1', parent_session_id: 'a', root_run_id: 'r1', depth: 1 };
const HIDDEN = [
  chat('locked', 'Deposit locked', { lockdown: true }),
  chat('archived', 'Deposit archived', { archived_at: '2026-12-01T00:00:00.000Z' }),
  chat('helper', 'Deposit helper', { session_type: 'helper', helper_meta: HELPER_META }),
  chat('plugin', 'Deposit plugin', { session_type: 'plugin' }),
  chat('diagnostic', 'Deposit diagnostic', { diagnostic_mode: true }),
];

const hit = (sessionId, extra = {}) => ({
  session_id: sessionId, message_id: `${sessionId}_m1`, title: 'STALE TITLE', role: 'user', created_at: 't', snippet: 'the deposit', score: 1, ...extra,
});

function world({ chats = [chat('a', 'Deposit plan')], answer = { ok: true, mode: 'lexical', hits: [] }, client, setTimer, clearTimer } = {}) {
  const rows = new Map(chats.map((row) => [row.id, row]));
  const requests = [];
  const backendService = {
    featureFlags: {},
    sessionStore: {
      getSessionSummary: (id) => (rows.has(id) ? { ...rows.get(id) } : null),
      listSessions: () => [...rows.values()].map((row) => ({ ...row })),
      peekActiveTurn: (id) => (backendService.running.has(id) ? { stream_id: `st_${id}`, status: 'streaming' } : null),
    },
    running: new Set(),
    sidecarClient: client !== undefined ? client : {
      connected: true,
      request: async (...args) => {
        requests.push(args);
        return typeof answer === 'function' ? answer(...args) : answer;
      },
    },
  };
  const sessionAccess = createSessionAccess({ backendService, lockdownGate: () => false });
  const personal = createRemotePersonalAdapter({
    backendService, sessionAccess, getBootEpoch: () => 'boot', getEventCursor: () => 0,
    countPending: (id) => ({ approvals: id === 'a' ? 2 : 0, questions: 0, parked: 0 }),
  });
  const adapter = createRemoteSearchAdapter({
    backendService, sessionAccess, projectRows: personal.projectRows,
    ...(setTimer ? { setTimer } : {}), ...(clearTimer ? { clearTimer } : {}),
  });
  const search = (query) => adapter.handlers['chats.search'](ACTOR, { query });
  return { backendService, rows, requests, adapter, personal, search };
}

const ids = (list) => list.map((row) => row.session_id);

test('it needs the backend, session access and the row reader', () => {
  assert.throws(() => createRemoteSearchAdapter({}), TypeError);
  assert.throws(() => createRemoteSearchAdapter({ backendService: {}, sessionAccess: {} }), TypeError);
  const { adapter } = world();
  assert.deepEqual(Object.keys(adapter.handlers), ['chats.search']);
  assert.ok(Object.isFrozen(adapter.handlers));
});

test('the sidecar is asked for every project, as typed, with no calling chat and a time limit', async () => {
  const w = world();
  const data = await w.search('  Depos \n  now ');
  assert.equal(data.messages_searched, true);
  assert.deepEqual(w.requests, [['conversations.search', {
    accept_version: API_VERSION, query: 'Depos now', project_id: 'project_general', all_projects: true, as_typed: true,
    limit: REMOTE_LIMITS.SEARCH_HITS_MAX,
  }, { timeoutMs: SEARCH_TIMEOUT_MS }]]);
  assert.equal(SEARCH_TIMEOUT_MS, 4000);
});

test('names: case ignored, newest activity first, shaped like sessions.list rows, never a hidden chat', async () => {
  const at = (hour) => ({ updated_at: `2026-12-09T${String(hour).padStart(2, '0')}:00:00.000Z` });
  const w = world({ chats: [
    chat('old', 'DEPOSIT terms', at(1)), chat('new', 'the deposit', at(9)), chat('a', 'Deposit plan', at(5)),
    chat('other', 'Lunch', at(10)), chat('optout', 'Deposit private', { ...at(2), context_preferences: { memory_opt_out: true } }),
    ...HIDDEN,
  ] });
  w.backendService.running.add('a');
  const data = await w.search('depOSit');
  // A chat kept out of memory is still found by its name.
  assert.deepEqual(ids(data.names), ['new', 'a', 'optout', 'old']);
  const listed = (await w.personal.handlers['sessions.list'](ACTOR, {})).sessions;
  for (const row of data.names) assert.deepEqual(row, listed.find((other) => other.session_id === row.session_id));
  const mine = data.names.find((row) => row.session_id === 'a');
  assert.equal(mine.is_running, true);
  assert.equal(mine.waiting_count, 2);
});

test('names stop at the bound, keeping the newest', async () => {
  const chats = Array.from({ length: REMOTE_LIMITS.SEARCH_NAMES_MAX + 5 }, (_, index) => chat(`c${index}`, `Deposit ${index}`, {
    updated_at: new Date(Date.UTC(2026, 11, 9, 0, index)).toISOString(),
  }));
  const data = await world({ chats }).search('deposit');
  assert.equal(data.names.length, REMOTE_LIMITS.SEARCH_NAMES_MAX);
  assert.equal(data.names[0].session_id, `c${REMOTE_LIMITS.SEARCH_NAMES_MAX + 4}`);
});

test('the Jenny chat matches on "Jenny" whatever its title reads', async () => {
  const w = world({ chats: [chat('home', '', { session_role: 'primary' }), chat('a', 'Deposit plan')] });
  assert.deepEqual(ids((await w.search('jenn')).names), ['home']);
  assert.deepEqual(ids((await w.search('deposit')).names), ['a']);
  // The model's own tool leaves the calling chat out; here no chat is calling, so the Jenny chat's messages are found.
  const found = await world({ chats: [chat('home', 'Jenny', { session_role: 'primary' })], answer: { ok: true, hits: [hit('home')] } }).search('deposit');
  assert.deepEqual(ids(found.hits), ['home']);
});

test('a stale hit for a locked, archived, helper, plugin, diagnostic, opted-out, emptied or unknown chat is never returned', async () => {
  const chats = [
    chat('a', 'Deposit plan'),
    chat('optout', 'Private', { context_preferences: { memory_opt_out: true } }),
    chat('emptied', 'Cleared', { message_count: 0 }),
    ...HIDDEN,
  ];
  const stale = [...chats.map((row) => hit(row.id)), hit('never_existed'), hit('../x'), { ...hit('a'), session_id: 7 }, null, 'x'];
  const data = await world({ chats, answer: { ok: true, hits: stale } }).search('deposit');
  assert.deepEqual(ids(data.hits), ['a']);
  assert.equal(data.messages_searched, true);
});

test('a chat locked down while the sidecar was searching is in neither list', async () => {
  const w = world({ answer: () => { w.rows.get('a').lockdown = true; return { ok: true, hits: [hit('a')] }; } });
  assert.deepEqual(await w.search('deposit'), { names: [], hits: [], messages_searched: true });
});

test('a hit carries the chat title as it is now, one plain line of snippet and nothing else from the index', async () => {
  const snippet = `first\nsecond\r\n\tthird\u0000 \u0085 \u2028 \u202eevil\u202c \u2066x\u2069 \u200f\u061c end ${'y'.repeat(600)}`;
  const data = await world({ answer: { ok: true, hits: [hit('a', { snippet })] } }).search('deposit');
  assert.deepEqual(Object.keys(data.hits[0]), ['session_id', 'title', 'message_id', 'snippet']);
  assert.equal(data.hits[0].title, 'Deposit plan');
  assert.equal(data.hits[0].message_id, 'a_m1');
  assert.ok(data.hits[0].snippet.startsWith('first second third evil x end yyy'), JSON.stringify(data.hits[0].snippet.slice(0, 60)));
  assert.equal(data.hits[0].snippet.length, 280);
  assert.doesNotMatch(data.hits[0].snippet, /[\p{Cc}\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u);
});

test('a hit without a usable message id is dropped, and no more than the bound are returned', async () => {
  const unusable = [hit('a', { message_id: '' }), hit('a', { message_id: undefined }), hit('a', { message_id: 'm'.repeat(129) })];
  assert.deepEqual((await world({ answer: { ok: true, hits: unusable } }).search('deposit')).hits, []);
  const many = Array.from({ length: 40 }, (_, index) => hit('a', { message_id: `m${index}` }));
  assert.equal((await world({ answer: { ok: true, hits: many } }).search('deposit')).hits.length, REMOTE_LIMITS.SEARCH_HITS_MAX);
});

test('no sidecar, a refusal, a malformed answer or a failing request still answers with the names', async () => {
  const request = async () => ({ ok: true, hits: [hit('a')] });
  const cases = [
    { client: null },
    { client: { connected: false, request } },
    { client: { connected: true } },
    { answer: { ok: false, reason: 'index_unavailable' } },
    { answer: null },
    { answer: { ok: true, hits: 'none' } },
    { answer: () => { throw new Error('sidecar down'); } },
    { client: { connected: true, request: () => { throw new Error('sync'); } } },
  ];
  for (const options of cases) {
    const data = await world(options).search('deposit');
    assert.deepEqual([ids(data.names), data.hits, data.messages_searched], [['a'], [], false]);
  }
});

test('a sidecar that does not answer in time gives names and messages_searched false', async () => {
  const timers = [];
  let cleared = 0;
  const w = world({
    client: { connected: true, request: () => new Promise(() => {}) },
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.at(-1); },
    clearTimer: () => { cleared += 1; },
  });
  let data = null;
  const pending = w.search('deposit').then((value) => { data = value; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(data, null, 'it waits for the time allowed');
  assert.deepEqual(timers.map((timer) => timer.ms), [4000]);
  timers[0].fn();
  await pending;
  assert.deepEqual([ids(data.names), data.hits, data.messages_searched], [['a'], [], false]);
  assert.equal(cleared, 1);
});

test('under two characters after trimming is refused and nothing is asked', async () => {
  const w = world();
  for (const query of ['a', '  a  ', ' \n\t ', '']) {
    await assert.rejects(w.search(query), { reason: 'invalid_request' }, JSON.stringify(query));
  }
  assert.equal(w.requests.length, 0);
});

test('the query, titles and snippets are never logged', async (t) => {
  const seen = [];
  const record = (...args) => { seen.push(args.map(String).join(' ')); };
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, level, record);
  for (const stream of [process.stderr]) t.mock.method(stream, 'write', (chunk) => { record(chunk); return true; });
  const found = world({ answer: { ok: true, hits: [hit('a', { snippet: 'SECRET-SNIPPET' })] } });
  const failing = world({ answer: () => { throw new Error('SECRET-QUERY'); } });
  for (const w of [found, failing]) {
    w.backendService._emitServiceLog = (...args) => record(JSON.stringify(args));
    await w.search('SECRET-QUERY');
  }
  t.mock.restoreAll();
  assert.doesNotMatch(seen.join('\n'), /SECRET|Deposit plan/);
});
