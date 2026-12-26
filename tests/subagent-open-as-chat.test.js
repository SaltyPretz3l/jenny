'use strict';

// new-test-file: row 257 checkpoint 2F, a new surface (the owner turns a settled helper into an ordinary chat): its own
// module, its store method and its effects on the list, delete, retention, mail and Remote Control readers, plus the
// renderer module behind the detail's button. subagent-helper-directory.test.js holds only the list's receipt rows.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ElectronSessionStore } = require('../services/backend/electron-session-store');
const { createSubagentControlService } = require('../services/backend/subagent-control-service');
const { JENNY_SHELL_BRIDGE_DESCRIPTORS } = require('../services/ipc-contract');
const { CONTROL_METHODS } = require('../services/main/subagent-control-ipc');
const { listSessions } = require('../services/backend/backend-sessions');
const { listHelperSessions } = require('../services/backend/helper-session-list');
const { createHelperSessionRetention } = require('../services/backend/helper-session-retention');
const { createSessionAccess } = require('../services/remote/remote-session-access');
const openChat = require('../renderer/chat/renderer-subagent-open-chat');

const HEX = (n) => String(n).repeat(64).slice(0, 64);
const wid = (n) => `childwork_${HEX(n)}`;

// A real session store, the real control service, and a runtime and project authority the test sets.
function setup(t, { flags = { subagent_unified_runtime: true }, hostMode = 'desktop', parentLockdown = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-open-as-chat-'));
  const store = new ElectronSessionStore(path.join(dir, 'sessions.json'), { logger() {} });
  const records = new Map(); // work id -> runtime record
  const busy = new Set(); // session ids the runtime still holds work for
  const roots = new Map([['project_a', 'root_a']]); // project -> its current root id; missing = deleted
  const changed = [];
  const events = [];
  const logs = [];
  const backendService = {
    hostMode, featureFlags: flags, activeStreams: new Map(), sessionStore: store,
    sessionRuntime: {
      store: {
        get: (id) => records.get(id) || null,
        listSummaries: ({ sessionId }) => ({ items: [...records.values()].filter((r) => r.session_id === sessionId)
          .map(({ work_id, session_id, status }) => ({ work_id, session_id, status })), next_cursor: null }),
        listRunSummaries: () => ({ items: [], truncated: false }),
      },
      children: { isDetached: () => false },
      hasSessionWork: (id) => busy.has(id),
    },
    projectAuthority: {
      captureProject: (id) => {
        if (!roots.has(id)) throw Object.assign(new Error('Project was not found.'), { code: 'CMP-PROJ-0001' });
        return { project_id: id, root_id: roots.get(id), root_path: 'G:/a', root_revision: 1, device_id: null, inode: null };
      },
    },
    emitSessionsChanged: (event) => changed.push(event),
  };
  const service = createSubagentControlService({ backendService, emit: (event) => events.push(event), log: (...args) => logs.push(args) });
  t.after(() => { service.dispose(); store.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const chat = (title, lockdown = false) => store.createSession({ title, projectId: 'project_a', preferences: { lockdown } }).id;
  const parent = chat('Parent', parentLockdown);
  let n = 0;
  const addHelper = (parentId = parent, { status = 'completed', lockdown = false, root = 'root_a', cancel = false } = {}) => {
    n += 1;
    const id = `sess_child_${HEX(n)}`;
    store.createSessionWithId(id, { title: `Helper ${n}`, projectId: 'project_a', sessionType: 'helper', preferences: { lockdown },
      helperMeta: { schema_version: 1, helper_id: wid(n), parent_session_id: parentId, root_run_id: `rootrun_${HEX(9)}`, depth: 1 } });
    store.appendMessage(id, { id: `u_${n}`, role: 'user', kind: 'message', content: 'Read the project.' });
    store.appendMessage(id, { id: `a_${n}`, role: 'assistant', kind: 'message', content: 'It has three modules.',
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } });
    records.set(wid(n), { work_id: wid(n), session_id: id, status, authority: { project_id: 'project_a', root_id: root },
      ...(cancel ? { control_request: { kind: 'cancel', reason: 'owner_stopped' } } : {}) });
    return id;
  };
  const open = (helperSessionId, sessionId = parent) => service.openAsChat({ sessionId, helperSessionId });
  return { store, service, backendService, records, busy, roots, changed, events, logs, chat, parent, addHelper, open };
}

test('the IPC is one closed desktop method on the chat bridge', () => {
  assert.equal(CONTROL_METHODS['subagentControl.openAsChat'], 'openAsChat');
  assert.equal(JENNY_SHELL_BRIDGE_DESCRIPTORS['subagentControl.openAsChat'].channel, 'subagent-control:open-as-chat');
});

test('a settled helper becomes an ordinary chat: same session, transcript, title and usage; the breadcrumb names its origin', (t) => {
  const h = setup(t);
  const helper = h.addHelper();
  const before = h.store.getSession(helper);
  const parentBefore = h.store.getSession(h.parent);
  assert.deepEqual(h.open(helper), { ok: true, chatSessionId: helper });
  const after = h.store.getSession(helper);
  assert.equal(after.session_type, 'chat');
  assert.equal(Object.hasOwn(after, 'helper_meta'), false);
  assert.deepEqual(Object.keys(after.promoted_from), ['helper_id', 'origin_session_id', 'promoted_at']);
  assert.deepEqual([after.promoted_from.helper_id, after.promoted_from.origin_session_id], [wid(1), h.parent]);
  assert.ok(Number.isFinite(Date.parse(after.promoted_from.promoted_at)));
  assert.deepEqual([after.title, after.messages, after.project_id, after.lockdown], [before.title, before.messages, 'project_a', false]);
  assert.deepEqual(h.store.getSessionSummary(helper).promoted_from, after.promoted_from, 'the summary carries the breadcrumb');
  assert.deepEqual(h.store.getSession(h.parent).messages, parentBefore.messages, 'the parent keeps what it recorded');
  assert.deepEqual(h.changed, [{ session_ids: [helper, h.parent] }], 'the Chats list is told');
  assert.deepEqual(h.events.at(-1), { kind: 'helper_opened_as_chat', sessionId: h.parent, helperSessionId: helper });
  const logged = h.logs.find(([, event]) => event === 'subagent.helper_opened_as_chat');
  assert.deepEqual(logged[2], { sessionId: h.parent, helperSessionId: helper }, 'ids only: no title, no text');
  assert.equal(h.open(helper).reason, 'not_found', 'a promoted chat is no longer a helper');
});

test('lockdown is inherited from a locked parent and kept when only the helper was locked; never cleared', (t) => {
  const locked = setup(t, { parentLockdown: true });
  const fromParent = locked.addHelper();
  assert.equal(locked.open(fromParent).ok, true);
  assert.equal(locked.store.getSession(fromParent).lockdown, true);
  const plain = setup(t);
  const own = plain.addHelper(plain.parent, { lockdown: true });
  assert.equal(plain.open(own).ok, true);
  assert.equal(plain.store.getSession(own).lockdown, true);
});

test('refusals: invalid shapes, disabled hosts and flags, and one identical not_found for every helper that is not this chat\'s', (t) => {
  const h = setup(t);
  const helper = h.addHelper();
  for (const raw of [null, 'x', [], {}, { sessionId: h.parent }, { sessionId: h.parent, helperSessionId: helper, extra: 1 },
    { sessionId: '', helperSessionId: helper }, { sessionId: h.parent, helperSessionId: ' x' }, { sessionId: h.parent, helperSessionId: 'a\u0000b' }]) {
    assert.deepEqual(h.service.openAsChat(raw), { ok: false, reason: 'invalid' }, JSON.stringify(raw));
  }
  const other = h.chat('Other');
  const foreign = h.addHelper(other);
  const answers = [h.open('sess_unknown'), h.open(other), h.open(foreign), h.open(helper, other), h.open(h.parent)];
  for (const answer of answers) assert.deepEqual(answer, { ok: false, reason: 'not_found' });
  for (const options of [{ flags: {} }, { flags: { subagent_unified_runtime: false } }, { hostMode: 'server' }]) {
    const off = setup(t, options);
    assert.deepEqual(off.open(off.addHelper()), { ok: false, reason: 'disabled' }, JSON.stringify(options));
  }
  h.service.dispose();
  assert.deepEqual(h.open(helper), { ok: false, reason: 'disabled' });
  assert.equal(h.store.getSession(helper).session_type, 'helper', 'nothing refused changed anything');
});

test('still_running while any work of the helper is unfinished or still held, paused and stopping included', (t) => {
  const h = setup(t);
  for (const status of ['pending', 'running', 'paused', 'needs_attention']) {
    const helper = h.addHelper(h.parent, { status });
    assert.deepEqual(h.open(helper), { ok: false, reason: 'still_running' }, status);
  }
  assert.equal(h.open(h.addHelper(h.parent, { status: 'running', cancel: true })).reason, 'still_running', 'stopping');
  const held = h.addHelper();
  h.busy.add(held);
  assert.equal(h.open(held).reason, 'still_running', 'settled work the runtime still holds (a live producer)');
  h.busy.delete(held);
  const turn = h.addHelper();
  const at = new Date().toISOString();
  h.store.setActiveTurn(turn, { request_id: 'req_1', stream_id: 'stream_1', user_message_id: 'u_x', status: 'streaming', started_at: at, last_event_at: at });
  assert.ok(h.store.peekActiveTurn(turn));
  assert.equal(h.open(turn).reason, 'still_running', 'a turn the store still marks active');
  for (const status of ['completed', 'failed', 'cancelled']) assert.equal(h.open(h.addHelper(h.parent, { status })).ok, true, status);
});

test('project_unavailable when the helper\'s project was deleted or its root moved since the helper ran', (t) => {
  const h = setup(t);
  const moved = h.addHelper(h.parent, { root: 'root_old' });
  assert.deepEqual(h.open(moved), { ok: false, reason: 'project_unavailable' });
  const helper = h.addHelper();
  h.roots.delete('project_a');
  assert.deepEqual(h.open(helper), { ok: false, reason: 'project_unavailable' });
  for (const id of [moved, helper]) assert.equal(h.store.getSession(id).session_type, 'helper');
});

test('a failed store write answers unavailable and leaves the helper exactly as it was', (t) => {
  const h = setup(t);
  const helper = h.addHelper();
  const before = JSON.stringify(h.store.getSession(helper));
  const realWrite = h.store.store.write.bind(h.store.store);
  h.store.store.write = () => { throw new Error('disk full'); };
  assert.deepEqual(h.open(helper), { ok: false, reason: 'unavailable' });
  h.store.store.write = realWrite;
  assert.equal(JSON.stringify(h.store.getSession(helper)), before);
  const realFlush = h.store.flushSession.bind(h.store);
  h.store.flushSession = () => false;
  assert.deepEqual(h.open(helper), { ok: false, reason: 'unavailable' }, 'a write that cannot be made durable is put back');
  h.store.flushSession = realFlush;
  assert.equal(h.store.getSession(helper).session_type, 'helper');
  assert.equal(Object.hasOwn(h.store.getSession(helper), 'promoted_from'), false);
  assert.deepEqual(h.changed, [], 'nobody is told about a change that did not happen');
  assert.equal(h.open(helper).ok, true, 'and the next try succeeds');
});

test('the store method refuses anything but a helper with a valid breadcrumb', (t) => {
  const h = setup(t);
  const helper = h.addHelper();
  const crumb = { helper_id: wid(1), origin_session_id: h.parent, promoted_at: '2026-12-21T10:00:00.000Z' };
  assert.equal(h.store.promoteHelperToChat(h.parent, { promotedFrom: crumb }), null, 'a chat');
  assert.equal(h.store.promoteHelperToChat('sess_missing', { promotedFrom: crumb }), null);
  for (const bad of [null, {}, { ...crumb, helper_id: 'bad id' }, { ...crumb, promoted_at: 'soon' }]) {
    assert.equal(h.store.promoteHelperToChat(helper, { promotedFrom: bad }), null, JSON.stringify(bad));
  }
  assert.equal(h.store.getSession(helper).session_type, 'helper');
  assert.equal(h.store.updateSession(helper, { session_type: 'chat', promoted_from: crumb }).session_type, 'helper', 'a patch moves nothing');
  const summary = h.store.promoteHelperToChat(helper, { promotedFrom: crumb, lockdown: false });
  assert.deepEqual([summary.session_type, summary.promoted_from], ['chat', crumb]);
});

test('effects: the chat joins the ordinary list and leaves the helper list; retention never prunes it', async (t) => {
  const h = setup(t);
  const promoted = h.addHelper();
  const kept = h.addHelper();
  h.open(promoted);
  const listed = (await listSessions(h.backendService)).data.map((row) => row.id);
  assert.ok(listed.includes(promoted));
  assert.equal(listed.includes(kept), false);
  assert.deepEqual((await listHelperSessions(h.backendService, h.parent)).map((row) => row.id), [kept]);
  const deleted = [];
  const prune = createHelperSessionRetention(h.backendService, { limits: { perParent: 0, total: 0 },
    deleteSession: async (_service, id) => { deleted.push(id); return { deleted: true }; } });
  await prune();
  assert.deepEqual(deleted, [], 'a helper past the transcript caps is pruned, not deleted (Wave 3)');
  assert.ok(h.store.getSessionSummary(kept).helper_pruned_at, 'only the unpromoted helper is a candidate');
  assert.equal(h.store.getSessionSummary(promoted).helper_pruned_at, undefined);
  assert.equal(h.store.getSession(promoted).messages.length, 2, 'the opened chat keeps its whole history');
});

test('effects: Remote Control sees an ordinary chat, still excluded while it is locked down', (t) => {
  const h = setup(t);
  const access = createSessionAccess({ backendService: { sessionStore: h.store, featureFlags: {} }, lockdownGate: () => false });
  const helper = h.addHelper();
  assert.equal(access.isVisible(helper), false, 'a helper answers like an unknown id');
  h.open(helper);
  assert.equal(access.isVisible(helper), true);
  const locked = setup(t, { parentLockdown: true });
  const lockedAccess = createSessionAccess({ backendService: { sessionStore: locked.store, featureFlags: {} }, lockdownGate: () => false });
  const fromLocked = locked.addHelper();
  locked.open(fromLocked);
  assert.equal(lockedAccess.isVisible(fromLocked), false);
});

test('effects: the parent can no longer write to it as its own helper', async (t) => {
  const { createFixture } = require('./helpers/chat-messaging-service-fixture');
  const { createOpenAsChat } = require('../services/backend/subagent-open-as-chat');
  const f = createFixture(t);
  const parent = f.sessionId('Parent chat', { projectId: 'project_a' });
  const helper = f.store.createSessionWithId(`sess_child_${HEX(1)}`, { title: 'Helper', projectId: 'project_a', sessionType: 'helper',
    helperMeta: { schema_version: 1, helper_id: wid(1), parent_session_id: parent, root_run_id: `rootrun_${HEX(2)}`, depth: 1 } }).id;
  f.backend.featureFlags.subagent_unified_runtime = true;
  f.backend.projectAuthority = { captureProject: (id) => ({ project_id: id, root_id: null }) };
  f.backend.sessionRuntime.store = { get: () => null, listSummaries: () => ({ items: [], next_cursor: null }) };
  const inc = (id) => f.store.getSession(id).session_incarnation;
  const prepare = (call) => f.service.agentPrepare({ sourceSessionId: parent, sourceIncarnation: inc(parent), turnId: 'turn_1',
    toolCallId: call, destinationSessionId: helper, body: 'Also check the README.' });
  f.backend.sessionRuntime.hasSessionWork = (id) => id === helper;
  assert.equal((await prepare('call_0')).own_helper, true, 'while it was a live helper the rule matched');
  f.backend.sessionRuntime.hasSessionWork = () => false;
  assert.deepEqual(createOpenAsChat({ backendService: f.backend })({ sessionId: parent, helperSessionId: helper }), { ok: true, chatSessionId: helper });
  f.backend.sessionRuntime.hasSessionWork = (id) => id === helper; // even if it ran again, the rule is the helper type
  const prepared = await prepare('call_1');
  assert.deepEqual([prepared.ok, prepared.own_helper], [true, false], 'an ordinary recipient now');
  const sent = await f.service.agentSend({ sourceSessionId: parent, operationId: prepared.operation_id, authorization: { kind: 'own_helper' } });
  assert.equal(sent.reason, 'authorization_required');
  const targets = (await f.service.listAgentTargets({ sourceSessionId: parent, sourceIncarnation: inc(parent) })).targets;
  assert.equal(targets.some((target) => target.session_id === helper && target.own_helper === true), false);
});

test('effects: deleting the parent leaves the promoted chat, and the runtime lineage never touches it', async (t) => {
  const { waitFor } = require('./helpers/session-runtime-chat-adapter-harness');
  const { fixture } = require('./helpers/session-runtime-children-fixture');
  const { deleteSessionWithQuiescence } = require('../services/backend/backend-session-delete-lifecycle');
  const { createOpenAsChat } = require('../services/backend/subagent-open-as-chat');
  const h = await fixture(t, { turn: true });
  const parentStart = h.starts[0].request.runtimeOperationGateway.inference;
  const base = { schema_version: 1, api_version: '2026-10-15', kind: 'inference', request_id: parentStart.requestId,
    session_id: h.sessionId, authority_revision: parentStart.authorityRevision };
  parentStart.handle({ ...base, operation_id: 'parent_inference', phase: 'admit', engine_type: 'mock' });
  parentStart.handle({ ...base, operation_id: 'parent_inference', phase: 'settle', status: 'succeeded', cleanup: 'confirmed',
    consumption: 'unknown', charge_consumption: true });
  const spawned = await h.batch({ action: 'spawn', call_id: 'delegate_1', ordinal: 1, count: 1, task: 'Read the project' });
  assert.equal(spawned.status, 'ok', JSON.stringify(spawned));
  const receipt = spawned.helper_batch;
  await waitFor(() => h.starts.find((entry) => entry.request.sessionId === receipt.session_id), () => JSON.stringify(h.logs));
  h.starts.find((entry) => entry.request.sessionId === receipt.session_id).complete();
  await waitFor(() => h.runtime.store.get(receipt.child_work_id).status === 'completed', 'helper settles');
  h.starts[0].complete();
  await waitFor(() => h.runtime.store.get(h.started.work_id).status === 'completed', 'parent settles');
  h.service.featureFlags.subagent_unified_runtime = true;
  h.service.projectAuthority.captureProject = (id) => ({ project_id: id, root_id: null });
  const opened = createOpenAsChat({ backendService: h.service })({ sessionId: h.sessionId, helperSessionId: receipt.session_id });
  assert.deepEqual(opened, { ok: true, chatSessionId: receipt.session_id });
  assert.equal((await deleteSessionWithQuiescence(h.service, h.sessionId)).deleted, true);
  const survivor = h.service.sessionStore.getSession(receipt.session_id);
  assert.ok(survivor, 'the promoted chat survives its parent');
  assert.equal(survivor.session_type, 'chat');
  assert.equal(survivor.promoted_from.origin_session_id, h.sessionId, 'the breadcrumb still names the deleted parent');
  assert.equal(h.runtime.store.get(receipt.child_work_id).status, 'completed', 'its finished work is left as it was');
  const next = await h.runtime.submit({ sessionId: receipt.session_id, prompt: 'Carry on' }, { idempotencyKey: 'promoted_turn_1' });
  assert.equal(next.ok, true, JSON.stringify(next));
  await waitFor(() => h.starts.filter((entry) => entry.request.sessionId === receipt.session_id).length === 2, 'it takes an ordinary turn of its own');
});

// ---- The renderer module behind the detail's button ----------------------------------------------------------

function rendererRig({ answer = { ok: true, chatSessionId: 'hs-1' }, confirm = true, child = {} } = {}) {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<div id="root"><button data-subagent-open-chat="k" title="t">Open as full chat</button></div>');
  const doc = dom.window.document;
  const calls = { open: [], list: [], confirm: [], announce: [], close: 0, nav: [] };
  dom.window.jennyShell = { subagentControl: {
    openAsChat: async (request) => { calls.open.push(request); return answer; },
    listHelpers: async (request) => { calls.list.push(request); return { ok: true, helpers: [{ helperSessionId: 'hs-2', workId: 'w-2' }] }; },
  } };
  const state = { harness: { agentActions: {
    loadSessions: async () => calls.nav.push('load'), setActiveView: (view) => calls.nav.push(view),
    openSession: async (id) => calls.nav.push(`open:${id}`),
  } } };
  const ctx = {
    windowRef: dom.window, documentRef: doc, state, sessionId: 'session-1', rootEl: doc.getElementById('root'),
    child: { key: 'k', terminal: true, helperSessionId: 'hs-1', ...child },
    announce: (text) => calls.announce.push(text), close: () => { calls.close += 1; },
    confirm: async (spec) => { calls.confirm.push(spec); return confirm; },
  };
  const button = () => doc.querySelector('[data-subagent-open-chat]');
  const click = async (target = button()) => {
    const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'target', { value: target });
    const handled = openChat.handleClick(event, ctx);
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
    return { handled, prevented: event.defaultPrevented };
  };
  return { dom, doc, calls, ctx, button, click };
}

test('renderer: confirm opens the chat the way the sidebar does and closes the detail', async () => {
  const r = rendererRig();
  assert.deepEqual(await r.click(), { handled: true, prevented: true });
  assert.deepEqual(r.calls.confirm, [{ title: 'Open as a full chat?', confirmLabel: 'Open as chat', cancelLabel: 'Cancel', variant: 'primary',
    message: 'This helper becomes an ordinary chat in your Chats list, with this project\'s usual permissions. It stays when you delete this chat.' }]);
  assert.deepEqual(r.calls.open, [{ sessionId: 'session-1', helperSessionId: 'hs-1' }]);
  assert.equal(r.calls.close, 1);
  assert.deepEqual(r.calls.nav, ['load', 'chat', 'open:hs-1']);
  assert.deepEqual(r.calls.announce, []);
  const plain = r.doc.createElement('span');
  assert.equal((await r.click(plain)).handled, false, 'any other click is not the button\'s');
});

test('renderer: cancel sends nothing and focus returns to the button', async () => {
  const r = rendererRig({ confirm: false });
  r.doc.body.focus();
  await r.click();
  assert.deepEqual([r.calls.open, r.calls.close, r.calls.nav], [[], 0, []]);
  assert.equal(r.doc.activeElement, r.button());
});

test('renderer: a disabled button says its reason and asks nothing; a delegation child is resolved to its session', async () => {
  const r = rendererRig();
  r.button().setAttribute('aria-disabled', 'true');
  r.button().setAttribute('title', 'Available when this helper finishes.');
  await r.click();
  assert.deepEqual([r.calls.confirm.length, r.calls.announce], [0, ['Available when this helper finishes.']]);
  const byWork = rendererRig({ child: { helperSessionId: '', helperId: 'w-2' } });
  await byWork.click();
  assert.deepEqual(byWork.calls.list, [{ sessionId: 'session-1' }]);
  assert.deepEqual(byWork.calls.open, [{ sessionId: 'session-1', helperSessionId: 'hs-2' }]);
});

test('renderer: each refusal is one line in the live region, worded per reason', async () => {
  const copy = {
    still_running: 'Available when this helper finishes.',
    project_unavailable: 'This helper\'s project is no longer available.',
    not_found: 'This helper is no longer available.',
    unavailable: 'This helper could not be opened as a chat.',
    disabled: 'This helper could not be opened as a chat.',
  };
  for (const [reason, words] of Object.entries(copy)) {
    const r = rendererRig({ answer: { ok: false, reason } });
    await r.click();
    assert.deepEqual([r.calls.announce, r.calls.close, r.calls.nav], [[words], 0, []], reason);
  }
  const unknown = rendererRig({ child: { helperSessionId: '', helperId: 'w-gone' } });
  await unknown.click();
  assert.deepEqual([unknown.calls.open, unknown.calls.announce], [[], ['This helper is no longer available.']]);
});

test('JB-313: a helper whose follow-up is being published stays a helper until that attempt exists', (t) => {
  const h = setup(t);
  const helper = h.addHelper();
  h.backendService.sessionRuntime.children.continuations = new Set([wid(1)]);
  assert.deepEqual(h.open(helper), { ok: false, reason: 'still_running' });
  assert.equal(h.store.getSession(helper).session_type, 'helper');
  h.backendService.sessionRuntime.children.continuations.clear();
  assert.equal(h.open(helper).ok, true);
});
