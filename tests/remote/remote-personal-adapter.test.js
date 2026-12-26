'use strict';

// Covers the personal read side: bootstrap, session list, create, snapshot and preferences against a fake backend.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');

const { createRemotePersonalAdapter } = require('../../services/remote/remote-personal-adapter');
const { createSessionAccess } = require('../../services/remote/remote-session-access');
const { createDeviceActor } = require('../../services/remote/remote-policy');
const { RemoteError } = require('../../services/remote/remote-errors');

const ACTOR = createDeviceActor({ deviceId: 'rdev_0123456789abcdef', label: 'Phone', transport: 'loopback_https', sessionEpoch: 'epoch1' });
const SECRETS = { root_path: 'C:\\secret', assetPath: 'C:\\a.png', toolInput: { x: 1 }, exactApproval: { s: 1 }, api_key: 'sk-secret' };

function summary(id, extra = {}) {
  return {
    ...SECRETS, id, project_id: 'project_general', title: `Chat ${id}`, updated_at: `2026-12-09T10:00:0${id.length % 10}.000Z`,
    run_mode: 'ask', plan_mode: false, preferred_model: '', session_role: null, lockdown: false, ...extra,
  };
}

function createFakes({ sessions, messages = {}, models, projects } = {}) {
  const rows = new Map((sessions || [summary('s1'), summary('s2'), summary('s3')]).map((row) => [row.id, row]));
  const order = [];
  const calls = { createSession: [], setSessionPreferences: [], listModels: 0, getSessionMessages: 0 };
  const backend = {
    featureFlags: {},
    sessionStore: {
      getSessionSummary: (id) => (rows.has(id) ? { ...rows.get(id) } : null),
      listSessions: () => [...rows.values()],
      peekActiveTurn: (id) => (backend.running?.[id] ? { stream_id: `st_${id}`, status: 'streaming', request_id: 'rq' } : null),
    },
    running: {},
    projectApplicationService: {
      listProjects: (...args) => {
        assert.equal(args.length, 0, 'listProjects takes no payload');
        return {
          ok: true,
          projects: projects || [
            { id: 'project_general', name: 'General', root_path: null, root_id: 'r0', authority_key: 'k' },
            { id: 'project_a', name: 'Alpha', root_path: 'C:\\work\\alpha', root_id: 'r1', authority_key: 'k1' },
          ],
          storage: { read_only: false },
        };
      },
    },
    async listModels() {
      calls.listModels += 1;
      return {
        data: models || [
          { id: 'qwen4', label: 'Qwen 4', available: true, engine_type: 'llama-server', digest: 'd', size: 5 },
          { id: 'down', label: 'Down', available: false },
          { id: 'team/shared', label: 'Team', available: true },
          { id: 'silent', label: 'Silent' },
        ],
      };
    },
    async createSession(arg) {
      calls.createSession.push(arg);
      const id = 'new_1';
      rows.set(id, summary(id, { project_id: arg.projectId, title: arg.title || 'New chat' }));
      return { object: 'session', data: { ...rows.get(id) } };
    },
    async getSessionMessages(id) {
      order.push(`messages:${id}`);
      calls.getSessionMessages += 1;
      return { object: 'list', data: messages[id] || [], active_turn: null };
    },
    async getActiveTurnState(id) {
      return backend.running[id] ? { stream_id: `st_${id}`, turn_id: 'tu', state: 'streaming', started_at: 'now', pending_approval: { x: 1 } } : null;
    },
    async setSessionPreferences(id, prefs) {
      calls.setSessionPreferences.push([id, prefs]);
      if (!rows.has(id)) return null;
      const row = rows.get(id);
      if (prefs.preferred_model !== undefined) row.preferred_model = prefs.preferred_model;
      if (prefs.run_mode !== undefined) {
        row.run_mode = prefs.run_mode;
        row.plan_mode = prefs.run_mode === 'plan';
      }
      return { ...row };
    },
  };
  const sessionAccess = createSessionAccess({ backendService: backend, lockdownGate: () => false });
  return { backend, rows, calls, order, sessionAccess };
}

function build(fakes, extra = {}) {
  return createRemotePersonalAdapter({
    backendService: fakes.backend,
    sessionAccess: fakes.sessionAccess,
    getBootEpoch: () => 'boot_1',
    getEventCursor: () => {
      fakes.order.push('cursor');
      return 42;
    },
    ...extra,
  });
}

async function refusal(promise) {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof RemoteError, `expected a RemoteError, got ${err && err.stack}`);
    return `${err.reason}/${err.detail}`;
  }
  return 'accepted';
}

function msgs(count, prefix = 'm') {
  return Array.from({ length: count }, (_, i) => ({ id: `${prefix}${i}`, role: i % 2 ? 'assistant' : 'user', content: `text ${i}`, timestamp: 't' }));
}

test('the adapter needs its backend and session access and exposes frozen handlers', () => {
  assert.throws(() => createRemotePersonalAdapter({}), TypeError);
  const adapter = build(createFakes());
  assert.equal(Object.isFrozen(adapter), true);
  assert.deepEqual(Object.keys(adapter.handlers).sort(), ['chats.archived', 'remote.bootstrap', 'sessions.create', 'sessions.list', 'sessions.preferences', 'sessions.snapshot']);
});

test('bootstrap carries projects without folders, models, active runs and counts', async () => {
  const fakes = createFakes({ sessions: [summary('s1'), summary('s2'), summary('lock', { lockdown: true })] });
  fakes.backend.running = { s1: true, lock: true };
  const adapter = build(fakes, {
    countPending: () => ({ approvals: 2, questions: 1, parked: 0, extra: 9 }),
    getTeamsSummary: () => [{ team_id: 't1', name: 'Team' }],
  });
  const data = await adapter.handlers['remote.bootstrap'](ACTOR, {});
  assert.deepEqual(Object.keys(data).sort(), ['active_runs', 'appearance', 'boot_epoch', 'capabilities', 'cursor', 'device', 'inbox_counts', 'models', 'projects', 'teams_summary']);
  assert.equal(data.boot_epoch, 'boot_1');
  assert.equal(data.cursor, 42);
  assert.deepEqual(data.device, { device_id: ACTOR.device_id, label: 'Phone' });
  assert.deepEqual(data.projects, [{ project_id: 'project_general', name: 'General' }, { project_id: 'project_a', name: 'Alpha' }]);
  assert.deepEqual(data.models.map((m) => [m.id, m.available]), [['qwen4', true], ['down', false], ['silent', true]]);
  assert.deepEqual(Object.keys(data.models[0]).sort(), ['available', 'engine_type', 'id', 'label', 'provider']);
  assert.deepEqual(data.active_runs, [{ session_id: 's1', stream_id: 'st_s1', state: 'streaming' }]);
  assert.deepEqual(data.inbox_counts, { approvals: 2, questions: 1, parked: 0 });
  assert.deepEqual(data.teams_summary, [{ team_id: 't1', name: 'Team' }]);
  assert.equal(data.capabilities.transport, 'loopback_https');
  assert.equal(JSON.stringify(data).includes('secret'), false);
});

test('bootstrap defaults: zero counts and no teams', async () => {
  const data = await build(createFakes()).handlers['remote.bootstrap'](ACTOR, {});
  assert.deepEqual(data.inbox_counts, { approvals: 0, questions: 0, parked: 0 });
  assert.deepEqual(data.teams_summary, []);
  assert.deepEqual(data.active_runs, []);
});

test('bootstrap reads the event cursor before it reads anything else', async () => {
  const fakes = createFakes();
  await build(fakes).handlers['remote.bootstrap'](ACTOR, {});
  assert.equal(fakes.order[0], 'cursor');
});

test('a locked-down chat is absent from the list and the snapshot answers not_found like an unknown id', async () => {
  const fakes = createFakes({ sessions: [summary('s1'), summary('lock', { lockdown: true }), summary('gone', { archived_at: 'x' })], messages: { lock: msgs(2), s1: msgs(2) } });
  const adapter = build(fakes);
  const list = await adapter.handlers['sessions.list'](ACTOR, {});
  assert.deepEqual(list.sessions.map((s) => s.session_id), ['s1']);
  const locked = await refusal(adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 'lock' }));
  const unknown = await refusal(adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 'never_existed' }));
  const archived = await refusal(adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 'gone' }));
  assert.equal(locked, 'not_found/null');
  assert.equal(unknown, locked);
  assert.equal(archived, locked);
  assert.equal(fakes.calls.getSessionMessages, 0, 'a refused chat is never read');
  assert.equal(await refusal(adapter.handlers['sessions.preferences'](ACTOR, { session_id: 'lock', run_mode: 'plan' })), 'not_found/null');
  assert.equal(fakes.calls.setSessionPreferences.length, 0);
});

test('row 257: a helper session is absent from the list and answers not_found exactly like an unknown id', async () => {
  const helper = summary('helper1', { session_type: 'helper', helper_meta: { schema_version: 1, helper_id: 'h1', parent_session_id: 's1', root_run_id: 'r1', depth: 1 } });
  const fakes = createFakes({ sessions: [summary('s1'), helper], messages: { helper1: msgs(2), s1: msgs(2) } });
  const adapter = build(fakes);
  const list = await adapter.handlers['sessions.list'](ACTOR, {});
  assert.deepEqual(list.sessions.map((s) => s.session_id), ['s1']);
  const refused = await refusal(adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 'helper1' }));
  const unknown = await refusal(adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 'never_existed' }));
  assert.equal(refused, 'not_found/null');
  assert.equal(refused, unknown, 'a helper id is indistinguishable from an unknown id');
  assert.equal(fakes.calls.getSessionMessages, 0, 'a helper is never read');
  assert.equal(await refusal(adapter.handlers['sessions.preferences'](ACTOR, { session_id: 'helper1', run_mode: 'plan' })), 'not_found/null');
  assert.equal(fakes.calls.setSessionPreferences.length, 0);
  assert.equal(fakes.sessionAccess.isVisible('helper1'), false);
  assert.equal(fakes.sessionAccess.isVisible('s1'), true, 'the ordinary chat stays visible');
  assert.equal((await adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 's1' })).session.session_id, 's1');
});

test('list rows have exactly the row keys; the primary chat is first and filters apply', async () => {
  const fakes = createFakes({
    sessions: [
      summary('a1', { project_id: 'project_a' }), summary('p0', { session_role: 'primary' }), summary('g1'), summary('a2', { project_id: 'project_a' }),
    ],
  });
  fakes.backend.running = { g1: true };
  const adapter = build(fakes, { countPending: (id) => ({ approvals: id === 'g1' ? 2 : 0, questions: id === 'g1' ? 1 : 0, parked: 0 }) });
  const all = await adapter.handlers['sessions.list'](ACTOR, {});
  assert.deepEqual(all.sessions.map((s) => s.session_id), ['p0', 'a1', 'g1', 'a2']);
  assert.deepEqual(Object.keys(all.sessions[0]).sort(), [
    'desktop_only_tools', 'is_primary_jenny', 'is_running', 'last_message_preview', 'model', 'pinned', 'plan_mode', 'project_id', 'run_mode', 'session_id', 'title', 'updated_at', 'waiting_count',
  ]);
  const g1 = all.sessions.find((s) => s.session_id === 'g1');
  assert.equal(g1.is_running, true);
  assert.equal(g1.waiting_count, 3);
  assert.equal(all.next_cursor, null);
  const filtered = await adapter.handlers['sessions.list'](ACTOR, { project_id: 'project_a' });
  assert.deepEqual(filtered.sessions.map((s) => s.session_id), ['a1', 'a2']);
  assert.equal(JSON.stringify(all).includes('secret'), false);
});

test('list pagination follows the last session id; an unknown cursor is bad_cursor, never page one again (R5.2 review)', async () => {
  const ids = ['s1', 's2', 's3', 's4', 's5'];
  const adapter = build(createFakes({ sessions: ids.map((id) => summary(id)) }));
  const first = await adapter.handlers['sessions.list'](ACTOR, { limit: 2 });
  assert.deepEqual(first.sessions.map((s) => s.session_id), ['s1', 's2']);
  assert.equal(first.next_cursor, 's2');
  const second = await adapter.handlers['sessions.list'](ACTOR, { limit: 2, cursor: first.next_cursor });
  assert.deepEqual(second.sessions.map((s) => s.session_id), ['s3', 's4']);
  const third = await adapter.handlers['sessions.list'](ACTOR, { limit: 2, cursor: second.next_cursor });
  assert.deepEqual(third.sessions.map((s) => s.session_id), ['s5']);
  assert.equal(third.next_cursor, null);
  assert.equal(await refusal(adapter.handlers['sessions.list'](ACTOR, { limit: 2, cursor: 'nope' })), 'invalid_request/bad_cursor');
  const dflt = await adapter.handlers['sessions.list'](ACTOR, {});
  assert.equal(dflt.sessions.length, 5);
});

test('R5.2 review: bootstrap and a list page read every active turn once, not once per chat', async () => {
  const fakes = createFakes({ sessions: ['s1', 's2', 's3', 's4'].map((id) => summary(id)) });
  let bulk = 0;
  fakes.backend.sessionStore.listSessionRecords = () => {
    bulk += 1;
    return ['s1', 's2', 's3', 's4'].map((id) => ({ id, active_turn: id === 's3' ? { stream_id: 'st_s3', status: 'streaming', request_id: 'rq' } : null }));
  };
  fakes.backend.sessionStore.peekActiveTurn = () => assert.fail('no per-chat peek when the bulk read exists');
  const adapter = build(fakes);
  const data = await adapter.handlers['remote.bootstrap'](ACTOR, {});
  assert.deepEqual(data.active_runs, [{ session_id: 's3', stream_id: 'st_s3', state: 'streaming' }]);
  const list = await adapter.handlers['sessions.list'](ACTOR, {});
  assert.deepEqual(list.sessions.filter((row) => row.is_running).map((row) => row.session_id), ['s3']);
  assert.equal(bulk, 2);
});

test('R5.2: the list counts what waits per chat and never builds the cards', async () => {
  const fakes = createFakes({ sessions: [summary('g1'), summary('g2'), summary('g3')] });
  const counted = [];
  const adapter = build(fakes, {
    listPending: () => { throw new Error('the list must not build approval, question or parked rows'); },
    countPending: (id) => {
      counted.push(id);
      return { approvals: id === 'g1' ? 2 : 0, questions: id === 'g1' ? 1 : 0, parked: id === 'g2' ? 4 : 0, extra: 9 };
    },
  });
  const list = await adapter.handlers['sessions.list'](ACTOR, { limit: 2 });
  assert.deepEqual(counted, ['g1', 'g2'], 'only the page is counted, one chat at a time');
  assert.deepEqual(list.sessions.map((s) => s.waiting_count), [3, 4]);
  const broken = build(fakes, { countPending: () => { throw new Error('boom C:\\secret'); } });
  assert.equal(await refusal(broken.handlers['sessions.list'](ACTOR, {})), 'not_reachable/backend');
  const none = await build(fakes).handlers['sessions.list'](ACTOR, {});
  assert.deepEqual(none.sessions.map((s) => s.waiting_count), [0, 0, 0]);
});

test('list default limit is 30', async () => {
  const sessions = Array.from({ length: 40 }, (_, i) => summary(`n${i}`));
  const page = await build(createFakes({ sessions })).handlers['sessions.list'](ACTOR, {});
  assert.equal(page.sessions.length, 30);
  assert.equal(page.next_cursor, 'n29');
});

test('create refuses an unknown project and never passes a path, preferences or a run mode', async () => {
  const fakes = createFakes();
  const adapter = build(fakes);
  assert.equal(await refusal(adapter.handlers['sessions.create'](ACTOR, { project_id: 'project_nope' })), 'not_found/null');
  assert.equal(fakes.calls.createSession.length, 0);
  const made = await adapter.handlers['sessions.create'](ACTOR, { project_id: 'project_a', title: 'Hello\u0007 there' });
  assert.deepEqual(fakes.calls.createSession, [{ title: 'Hello there', projectId: 'project_a' }]);
  assert.deepEqual(Object.keys(made), ['session']);
  assert.equal(made.session.session_id, 'new_1');
  assert.equal(made.session.project_id, 'project_a');
  assert.equal(JSON.stringify(made).includes('secret'), false);
  await adapter.handlers['sessions.create'](ACTOR, { project_id: 'project_general' });
  assert.deepEqual(Object.keys(fakes.calls.createSession[1]).sort(), ['projectId']);
  assert.equal(fakes.calls.createSession[1].projectId, 'project_general');
});

test('JB-363: a chat made from a phone asks before acting when Desktop starts new chats in Auto', async () => {
  for (const [mode, preferences] of [['auto', { run_mode: 'ask' }], ['plan', undefined], ['ask', undefined]]) {
    const fakes = createFakes();
    fakes.backend.configService = { getState: () => ({ defaultRunMode: mode }) };
    await build(fakes).handlers['sessions.create'](ACTOR, { project_id: 'project_general' });
    assert.deepEqual(fakes.calls.createSession[0].preferences, preferences, mode);
  }
});

test('create maps a backend failure to not_reachable', async () => {
  const fakes = createFakes();
  fakes.backend.createSession = async () => { throw new Error('disk path C:\\secret failed'); };
  assert.equal(await refusal(build(fakes).handlers['sessions.create'](ACTOR, { project_id: 'project_general' })), 'not_reachable/backend');
  fakes.backend.createSession = async () => ({ object: 'session', data: null });
  assert.equal(await refusal(build(fakes).handlers['sessions.create'](ACTOR, { project_id: 'project_general' })), 'not_reachable/backend');
});

test('snapshot reads the cursor before the messages and returns the last page', async () => {
  const fakes = createFakes({ messages: { s1: msgs(5) } });
  fakes.backend.running = { s1: true };
  const adapter = build(fakes, { listPending: () => ({ approvals: [{ id: 'a' }], questions: [], parked: [{ id: 'p' }] }) });
  const snap = await adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 's1', limit: 3 });
  assert.ok(fakes.order.indexOf('cursor') < fakes.order.indexOf('messages:s1'));
  assert.deepEqual(Object.keys(snap).sort(), ['active_turn', 'boot_epoch', 'cursor', 'has_more', 'messages', 'pending', 'preferences', 'proposals', 'queue', 'session', 'session_changes', 'work']);
  assert.deepEqual(snap.queue, []);
  assert.equal(snap.work, null, 'no runtime service, no run to pause');
  assert.equal(snap.cursor, 42);
  assert.equal(snap.boot_epoch, 'boot_1');
  assert.deepEqual(snap.messages.map((m) => m.message_id), ['m2', 'm3', 'm4']);
  assert.equal(snap.has_more, true);
  assert.deepEqual(snap.active_turn, { stream_id: 'st_s1', turn_id: 'tu', state: 'streaming', started_at: 'now' });
  assert.deepEqual(snap.pending, { approvals: [{ id: 'a' }], questions: [], parked: [{ id: 'p' }] });
  assert.deepEqual(snap.preferences, { model: '', run_mode: 'ask', plan_mode: false });
  assert.equal(snap.session.is_running, true);
  assert.equal(snap.session.waiting_count, 2);
  assert.equal(JSON.stringify(snap).includes('secret'), false);
});

test('snapshot names the run Pause and Resume act on: the newest live run of this chat, by its revision', async () => {
  const fakes = createFakes({ messages: { s1: msgs(2) } });
  const seen = [];
  const row = (work_id, status, submission_sequence, extra = {}) => ({
    work_id, session_id: 's1', status, revision: submission_sequence + 3, submission_sequence, resumable: null, purpose: 'secret purpose', ...extra,
  });
  let rows = [row('w_old', 'completed', 1), row('w_live', 'paused', 4, { resumable: true }), row('w_mid', 'running', 2), { ...row('w_other', 'running', 9), session_id: 's2' }];
  fakes.backend.runtimeApplicationService = {
    getSnapshot(payload) { seen.push(payload); return { ok: true, work: rows, next_cursor: null }; },
  };
  const adapter = build(fakes);
  const snap = await adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 's1' });
  assert.deepEqual(seen, [{ session_id: 's1', limit: 100 }]);
  assert.deepEqual(snap.work, { work_id: 'w_live', revision: 7, state: 'paused', resumable: true });
  rows = [row('w_done', 'completed', 5)];
  assert.equal((await adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 's1' })).work, null);
  fakes.backend.runtimeApplicationService.getSnapshot = () => { throw new Error('down'); };
  assert.equal((await adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 's1' })).work, null, 'a failed read hides the controls');
});

test('snapshot pages backwards from before_message_id and defaults to 30 rows', async () => {
  const fakes = createFakes({ messages: { s1: msgs(100) } });
  const adapter = build(fakes);
  const latest = await adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 's1' });
  assert.equal(latest.messages.length, 30);
  assert.equal(latest.messages[0].message_id, 'm70');
  const older = await adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 's1', limit: 10, before_message_id: 'm70' });
  assert.deepEqual(older.messages.map((m) => m.message_id), Array.from({ length: 10 }, (_, i) => `m${60 + i}`));
  assert.equal(older.has_more, true);
  const first = await adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 's1', limit: 50, before_message_id: 'm10' });
  assert.equal(first.messages.length, 10);
  assert.equal(first.has_more, false);
  assert.equal(await refusal(adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 's1', before_message_id: 'unknown' })), 'invalid_request/bad_cursor');
});

function bigMsgs(count, bytes) {
  return Array.from({ length: count }, (_, i) => ({
    id: `b${i}`, role: i % 2 ? 'assistant' : 'user', content: `${String(i).padStart(3, '0')}${'x'.repeat(bytes)}`, timestamp: 't',
  }));
}

// Walks a chat back to its first row, one page at a time, and returns the ids oldest first.
async function walkBack(adapter, sessionId, limit) {
  const pages = [];
  let before;
  for (let guardCount = 0; guardCount < 200; guardCount += 1) {
    const page = await adapter.handlers['sessions.snapshot'](ACTOR, { session_id: sessionId, limit, ...(before ? { before_message_id: before } : {}) });
    pages.push(page);
    before = page.messages[0]?.message_id;
    if (!page.has_more) break;
  }
  return { pages, ids: pages.flatMap((page) => page.messages.map((m) => m.message_id).reverse()).reverse() };
}

test('R5.2: a snapshot page stops at its byte budget, says there is more, and paging leaves no gap or repeat', async () => {
  const fakes = createFakes({ messages: { s1: bigMsgs(40, 60 * 1024) } });
  const adapter = build(fakes);
  const latest = await adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 's1', limit: 30 });
  assert.equal(latest.messages.length, 8, 'about 60 KiB a row under a 512 KiB budget');
  assert.equal(latest.has_more, true);
  assert.equal(latest.messages.at(-1).message_id, 'b39');
  assert.ok(Buffer.byteLength(JSON.stringify(latest.messages)) <= 512 * 1024);
  const { pages, ids } = await walkBack(adapter, 's1', 30);
  assert.ok(pages.length > 1);
  assert.deepEqual(ids, Array.from({ length: 40 }, (_, i) => `b${i}`));
  assert.equal(pages.at(-1).has_more, false);
  // A page under the budget still ends at its row limit, not at the budget.
  const small = await adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 's1', limit: 3 });
  assert.equal(small.messages.length, 3);
  assert.equal(small.has_more, true);
});

test('R5.2: a row larger than the whole budget is still returned, one to a page', async () => {
  const fakes = createFakes({ messages: { s1: bigMsgs(4, 5 * 1024) } });
  const adapter = build(fakes, { pageByteBudget: 1024 });
  const first = await adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 's1', limit: 30 });
  assert.deepEqual(first.messages.map((m) => m.message_id), ['b3']);
  assert.equal(first.has_more, true);
  const { pages, ids } = await walkBack(adapter, 's1', 30);
  assert.equal(pages.length, 4);
  assert.deepEqual(ids, ['b0', 'b1', 'b2', 'b3']);
  assert.equal(pages.at(-1).has_more, false);
});

test('R5.2: the run Pause acts on is found past the newest 100 runs of the chat, and the scan is bounded', async () => {
  const fakes = createFakes({ messages: { s1: msgs(2) } });
  const seen = [];
  const row = (work_id, status, submission_sequence, extra = {}) => ({
    work_id, session_id: 's1', status, revision: submission_sequence + 3, submission_sequence, resumable: null, ...extra,
  });
  const finished = Array.from({ length: 100 }, (_, i) => row(`w_done_${i}`, 'completed', 200 + i));
  const old = row('w_old', 'paused', 1, { resumable: true });
  fakes.backend.runtimeApplicationService = {
    getSnapshot(payload) {
      seen.push(payload);
      return payload.cursor ? { ok: true, work: [old], next_cursor: null } : { ok: true, work: finished, next_cursor: 'c2' };
    },
  };
  const adapter = build(fakes);
  const snap = await adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 's1' });
  assert.deepEqual(seen, [{ session_id: 's1', limit: 100 }, { session_id: 's1', limit: 100, cursor: 'c2' }]);
  assert.deepEqual(snap.work, { work_id: 'w_old', revision: 4, state: 'paused', resumable: true });
  // A live run on the first page ends the scan there.
  seen.length = 0;
  fakes.backend.runtimeApplicationService.getSnapshot = (payload) => { seen.push(payload); return { ok: true, work: [row('w_now', 'running', 300), ...finished], next_cursor: 'c2' }; };
  assert.equal((await adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 's1' })).work.work_id, 'w_now');
  assert.equal(seen.length, 1);
  // A cursor that never ends cannot make the read endless; a failed page hides the controls.
  seen.length = 0;
  fakes.backend.runtimeApplicationService.getSnapshot = (payload) => { seen.push(payload); return { ok: true, work: finished, next_cursor: `c${seen.length}` }; };
  assert.equal((await adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 's1' })).work, null);
  assert.equal(seen.length, 5);
  fakes.backend.runtimeApplicationService.getSnapshot = (payload) => (payload.cursor ? { ok: false, error: { code: 'X', reason: 'runtime_snapshot_cursor_stale' } } : { ok: true, work: finished, next_cursor: 'c2' });
  assert.equal((await adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 's1' })).work, null);
});

test('snapshot drops rows a phone should not get and has no active turn when idle', async () => {
  const rows = [
    { id: 'm1', role: 'user', content: 'hi', timestamp: 't' },
    { id: 'tr1', role: 'tool', kind: 'tool_result', content: 'secret output', tool_result: { output_text: 'secret output' } },
    { id: 'm2', role: 'assistant', content: 'yo', timestamp: 't' },
  ];
  const snap = await build(createFakes({ messages: { s1: rows } })).handlers['sessions.snapshot'](ACTOR, { session_id: 's1' });
  assert.deepEqual(snap.messages.map((m) => m.message_id), ['m1', 'm2']);
  assert.equal(snap.active_turn, null);
  assert.equal(snap.has_more, false);
});

test('v1.1: snapshot pairs suggest_next_step tool_result metadata and projects session_changes and proposals', async () => {
  const rows = [
    { id: 'm1', role: 'user', content: 'Review demos', timestamp: 't' },
    { id: 't1', role: 'assistant', kind: 'tool_use', timestamp: 't', tool_call: { call_id: 'c_edit', tool_name: 'edit_file', status: 'completed', summary: 'Edited a.css', input: { file_path: 'a.css', old_string: 'old', new_string: 'new' } } },
    { id: 't2', role: 'assistant', kind: 'tool_use', timestamp: 't', tool_call: { call_id: 'c_ns', tool_name: 'suggest_next_step', status: 'completed', summary: 'Suggested next step' } },
    { id: 'tr2', role: 'tool', kind: 'tool_result', timestamp: 't', tool_result: { call_id: 'c_ns', metadata: { result_kind: 'next_step', schema_version: 1, recap: 'Updated a.css.', question: 'Run tests?', actions: [{ label: 'Run tests', message: 'Please run the tests.' }] } } },
  ];
  const fakes = createFakes({ sessions: [summary('s1', { last_message_preview: 'Updated a.css.' })], messages: { s1: rows } });
  fakes.backend.projectAuthority = { captureSession: () => ({ root_path: os.tmpdir() }) };
  const adapter = build(fakes);
  const list = await adapter.handlers['sessions.list'](ACTOR, {});
  assert.equal(list.sessions[0].last_message_preview, 'Updated a.css.');
  const snap = await adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 's1' });
  const nsRow = snap.messages.find((m) => m.message_id === 't2');
  assert.ok(nsRow && nsRow.next_step);
  assert.equal(nsRow.next_step.state, 'live');
  assert.equal(nsRow.next_step.actions[0].label, 'Run tests');
  assert.equal(snap.session_changes.length, 1);
  assert.equal(snap.session_changes[0].path_label, 'a.css');
  assert.deepEqual(snap.proposals, []);
});

test('snapshot maps a backend failure to not_reachable', async () => {
  const fakes = createFakes();
  fakes.backend.getSessionMessages = async () => { throw new Error('boom C:\\secret'); };
  assert.equal(await refusal(build(fakes).handlers['sessions.snapshot'](ACTOR, { session_id: 's1' })), 'not_reachable/backend');
  const busy = createFakes();
  busy.backend.getSessionMessages = async () => { throw Object.assign(new Error('x'), { code: 'session_busy' }); };
  assert.equal(await refusal(build(busy).handlers['sessions.snapshot'](ACTOR, { session_id: 's1' })), 'session_busy/null');
});

test('preferences refuse auto, full_auto and an unknown or unavailable model, and write nothing', async () => {
  const fakes = createFakes();
  const adapter = build(fakes);
  assert.equal(await refusal(adapter.handlers['sessions.preferences'](ACTOR, { session_id: 's1', run_mode: 'auto' })), 'desktop_only/run_mode');
  assert.equal(await refusal(adapter.handlers['sessions.preferences'](ACTOR, { session_id: 's1', run_mode: 'full_auto' })), 'desktop_only/run_mode');
  assert.equal(await refusal(adapter.handlers['sessions.preferences'](ACTOR, { session_id: 's1', run_mode: 'bogus' })), 'invalid_request/bad_params');
  assert.equal(await refusal(adapter.handlers['sessions.preferences'](ACTOR, { session_id: 's1', preferred_model: 'ghost' })), 'invalid_request/unknown_model');
  assert.equal(await refusal(adapter.handlers['sessions.preferences'](ACTOR, { session_id: 's1', preferred_model: 'down' })), 'invalid_request/unknown_model');
  assert.equal(await refusal(adapter.handlers['sessions.preferences'](ACTOR, { session_id: 's1', preferred_model: 'team/shared' })), 'invalid_request/unknown_model');
  assert.equal(await refusal(adapter.handlers['sessions.preferences'](ACTOR, { session_id: 's1', preferred_model: 'qwen4', run_mode: 'auto' })), 'desktop_only/run_mode');
  assert.equal(await refusal(adapter.handlers['sessions.preferences'](ACTOR, { session_id: 's1' })), 'invalid_request/bad_params');
  assert.deepEqual(fakes.calls.setSessionPreferences, []);
});

test('JB-265: a model row that does not say whether it is available can be chosen', async () => {
  const fakes = createFakes();
  const adapter = build(fakes);
  await adapter.handlers['sessions.preferences'](ACTOR, { session_id: 's1', preferred_model: 'silent' });
  assert.equal(fakes.calls.setSessionPreferences.length, 1);
});

test('preferences write only the allowed keys and the run mode words follow what Desktop stores', async () => {
  const fakes = createFakes();
  const adapter = build(fakes);
  const model = await adapter.handlers['sessions.preferences'](ACTOR, { session_id: 's1', preferred_model: 'qwen4', lockdown: true, root_path: 'C:\\x' });
  assert.deepEqual(fakes.calls.setSessionPreferences.at(-1), ['s1', { preferred_model: 'qwen4' }]);
  assert.deepEqual(model, { preferences: { model: 'qwen4', run_mode: 'ask', plan_mode: false } });
  const plan = await adapter.handlers['sessions.preferences'](ACTOR, { session_id: 's1', run_mode: 'plan' });
  assert.deepEqual(fakes.calls.setSessionPreferences.at(-1), ['s1', { run_mode: 'plan' }]);
  assert.deepEqual(plan.preferences, { model: 'qwen4', run_mode: 'plan', plan_mode: true });
  const plus = await adapter.handlers['sessions.preferences'](ACTOR, { session_id: 's1', run_mode: 'plan_plus' });
  assert.deepEqual(fakes.calls.setSessionPreferences.at(-1), ['s1', { run_mode: 'propose' }]);
  assert.equal(plus.preferences.run_mode, 'plan_plus');
  const ask = await adapter.handlers['sessions.preferences'](ACTOR, { session_id: 's1', run_mode: 'ask', preferred_model: '' });
  assert.deepEqual(fakes.calls.setSessionPreferences.at(-1), ['s1', { preferred_model: '', run_mode: 'ask' }]);
  assert.deepEqual(ask.preferences, { model: '', run_mode: 'ask', plan_mode: false });
});

test('a downgrade from auto is allowed and the result reports the stored mode', async () => {
  const fakes = createFakes({ sessions: [summary('s1', { run_mode: 'auto' })] });
  const result = await build(fakes).handlers['sessions.preferences'](ACTOR, { session_id: 's1', run_mode: 'ask' });
  assert.equal(result.preferences.run_mode, 'ask');
});

test('preferences map a vanished chat to not_found and a backend failure to not_reachable', async () => {
  const fakes = createFakes();
  fakes.backend.setSessionPreferences = async () => null;
  assert.equal(await refusal(build(fakes).handlers['sessions.preferences'](ACTOR, { session_id: 's1', run_mode: 'ask' })), 'not_found/null');
  fakes.backend.setSessionPreferences = async () => { throw new Error('store C:\\secret'); };
  assert.equal(await refusal(build(fakes).handlers['sessions.preferences'](ACTOR, { session_id: 's1', run_mode: 'ask' })), 'not_reachable/backend');
  fakes.backend.listModels = async () => { throw new Error('down'); };
  assert.equal(await refusal(build(fakes).handlers['sessions.preferences'](ACTOR, { session_id: 's1', preferred_model: 'qwen4' })), 'not_reachable/backend');
});

test('a RemoteError thrown below the adapter is rethrown unchanged', async () => {
  const fakes = createFakes();
  const { remoteError } = require('../../services/remote/remote-errors');
  fakes.backend.getSessionMessages = async () => { throw remoteError('rate_limited'); };
  assert.equal(await refusal(build(fakes).handlers['sessions.snapshot'](ACTOR, { session_id: 's1' })), 'rate_limited/null');
});

test('sessions.snapshot projects only live, non-expired pending proposals and omits accepted or expired history', async () => {
  const R = require('../../services/backend/chat-proposal-records');
  const { NOW, DAY, DECISION, ATTEMPT, identity, gitBinding, makeGit } = require('../helpers/chat-proposal-records-fixture');
  const accepted = R.acceptGitDecision(makeGit(1, { summary: 'Already done' }), { decisionId: DECISION, choice: 'commit', now: NOW, attemptId: ATTEMPT });
  const dismissed = R.dismissProposal(makeGit(2, { summary: 'Dismissed one' }), { decisionId: DECISION, now: NOW });
  const expiredInput = R.normalizeGitProposalInput({ summary: 'Expired pending', question: 'Q?', paths: ['a.js'] }).value;
  const expired = R.createProposalRecord({
    kind: 'git', ...identity(3), now: NOW.getTime() - 10 * DAY, input: expiredInput, binding: gitBinding(expiredInput.paths),
  }).record;
  const live = makeGit(4, { summary: 'Live pending' });
  const fakes = createFakes();
  fakes.backend.sessionStore.peekSession = () => ({
    id: 's1',
    chat_proposals: { schema_version: 1, records: [accepted, dismissed, expired, live], launch_grants: [] },
  });
  const adapter = build(fakes, { now: () => NOW.getTime() + DAY });
  const snap = await adapter.handlers['sessions.snapshot'](ACTOR, { session_id: 's1' });
  assert.equal(snap.proposals.length, 1);
  assert.equal(snap.proposals[0].title, 'Live pending');
  assert.equal(snap.proposals[0].decision_state, 'pending');
});

test('bootstrap says whether project files are open, asked on each call', async () => {
  let open = true;
  const adapter = build(createFakes(), { isFilesEnabled: () => open });
  const files = async () => (await adapter.handlers['remote.bootstrap'](ACTOR, {})).capabilities.files;
  assert.equal(await files(), true);
  open = false;
  assert.equal(await files(), false);
  assert.equal((await build(createFakes()).handlers['remote.bootstrap'](ACTOR, {})).capabilities.files, true, 'on unless wired off');
});

test('bootstrap tells the phone the desktop palette and follow-system, or null when the palette id is not one', async () => {
  const appearance = async (stored) => (await build(createFakes(), { getAppearance: () => stored })
    .handlers['remote.bootstrap'](ACTOR, {})).appearance;
  assert.deepEqual(await appearance({ paletteId: 'solar-dusk', followSystemTheme: true, textSize: 'large', customPalette: { x: 1 } }),
    { palette_id: 'solar-dusk', follow_system: true });
  assert.deepEqual(await appearance({ paletteId: 'slate' }), { palette_id: 'slate', follow_system: false });
  assert.deepEqual(await appearance({ paletteId: 'a'.repeat(32), followSystemTheme: 'yes' }), { palette_id: 'a'.repeat(32), follow_system: false });
  for (const bad of [null, undefined, {}, { paletteId: '' }, { paletteId: 'Slate' }, { paletteId: '-slate' }, { paletteId: 'slate 2' },
    { paletteId: 'slate_2' }, { paletteId: 'a'.repeat(33) }, { paletteId: 7 }, { followSystemTheme: true }]) {
    assert.equal(await appearance(bad), null, JSON.stringify(bad));
  }
});
