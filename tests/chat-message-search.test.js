'use strict';

// Row 278: words in past messages, for the Chats sidebar. Every hit is checked against the chat as it is now.
// new-test-file: a new module (chat-message-search.js); the phone's use of it is in remote/remote-search-adapter.test.js.
const assert = require('node:assert/strict');
const test = require('node:test');

const { searchMessagesForList } = require('../services/backend/chat-message-search');

const HELPER_META = { schema_version: 1, helper_id: 'h1', parent_session_id: 'a', root_run_id: 'r1', depth: 1 };
const chat = (id, extra = {}) => ({ id, title: 'Title ' + id, project_id: 'project_a', session_type: 'chat', message_count: 2, ...extra });
const hit = (id, extra = {}) => ({ session_id: id, message_id: id + '_m', title: 'STALE', role: 'user', created_at: '2026-12-01T10:00:00Z', snippet: 'the  deposit\nline', score: 1, ...extra });

function world({ chats = [chat('a')], hits = [], flags = { memory_v2_enabled: true }, answer, ...rest } = {}) {
  const requests = [];
  const rows = new Map(chats.map((row) => [row.id, row]));
  return { requests, service: {
    featureFlags: flags, sessionStore: { getSessionSummary: (id) => rows.get(id) || null },
    sidecarClient: { connected: true, request: async (method, params) => { requests.push({ method, params }); return answer || { ok: true, hits }; } }, ...rest,
  } };
}

test('a locked, opted-out, helper, emptied or deleted chat gives no hit even when the index has one; an archived one does', async () => {
  const chats = [chat('a'), chat('archived', { archived_at: '2026-12-01T00:00:00Z' }), chat('locked', { lockdown: true }),
    chat('optout', { context_preferences: { memory_opt_out: true } }), chat('helper', { session_type: 'helper', helper_meta: HELPER_META }), chat('emptied', { message_count: 0 })];
  const w = world({ chats, hits: [...chats.map((row) => hit(row.id)), hit('deleted'), null, hit('a', { message_id: '' })] });
  const answer = await searchMessagesForList(w.service, { query: ' the   deposit ' });
  assert.deepEqual([answer.status, answer.capped, answer.hits.map((row) => row.session_id)], ['ok', false, ['a', 'archived']]);
  assert.deepEqual(answer.hits[0], { session_id: 'a', message_id: 'a_m', role: 'user', created_at: '2026-12-01T10:00:00Z', snippet: 'the deposit line' });
  assert.deepEqual([w.requests[0].params.query, w.requests[0].params.all_projects, w.requests[0].params.limit], ['the deposit', true, 50]);
});

test('a project narrows the index search itself; a full answer is capped', async () => {
  const w = world({ hits: Array.from({ length: 50 }, (_, i) => hit('a', { message_id: 'm' + i })) });
  const answer = await searchMessagesForList(w.service, { query: 'deposit', projectId: 'project_a' });
  assert.deepEqual([w.requests[0].params.project_id, w.requests[0].params.all_projects, answer.capped, answer.hits.length], ['project_a', false, true, 50]);
});

test('each status: off without the index, not_ready without an answer, invalid for a bad payload that is never sent', async () => {
  const ask = async (options, payload = { query: 'deposit' }) => { const w = world(options); return [(await searchMessagesForList(w.service, payload)).status, w.requests.length]; };
  assert.deepEqual(await ask({ flags: { memory_v2_enabled: false } }), ['off', 0]);
  assert.deepEqual(await ask({ hostMode: 'server' }), ['off', 0]);
  assert.deepEqual(await ask({ sidecarClient: null }), ['not_ready', 0]);
  assert.deepEqual(await ask({ answer: { ok: false, reason: 'index_unavailable' } }), ['not_ready', 1]);
  assert.deepEqual(await ask({ hits: [hit('a')], sessionStore: { getSessionSummary: () => { throw new Error('unreadable'); } } }), ['not_ready', 1]);
  for (const payload of [null, {}, { query: 'x' }, { query: 7 }, { query: 'x'.repeat(201) }, { query: 'deposit', projectId: 7 }]) {
    assert.deepEqual(await ask({}, payload), ['invalid', 0], JSON.stringify(payload));
  }
});
