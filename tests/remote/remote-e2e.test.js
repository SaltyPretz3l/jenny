'use strict';

// Desktop Remote Control end to end (row 229 R5.1): the real service, runtime,
// router, adapters, forwarder and HTTP server over real sockets on 127.0.0.1,
// in front of a real BackendService (tests/helpers/remote-e2e-backend.js).
// new-test-file: the whole subsystem over real loopback sockets, not a unit
// test of one module.

const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const test = require('node:test');

const { createRemoteRuntime } = require('../../services/remote/remote-runtime');
const { COOKIE_HTTPS } = require('../../services/remote/remote-http-server');
const { createE2eBackend } = require('../helpers/remote-e2e-backend');

// The world (real service over loopback sockets) and the phone's calls live in the helper, shared with
// remote-e2e-team.test.js.
const {
  HOST,
  ORIGIN,
  API,
  JSON_POST,
  waitUntil,
  portOpen,
  canBind,
  call,
  openEvents,
  setup,
  pairPhone,
  command,
  refused,
} = require('./helpers/remote-e2e-world');

async function startTurn(ctx, phone, sessionId, text = 'Check the notes') {
  const sent = await command(ctx, phone, 'chat.send', { session_id: sessionId, text });
  assert.equal(sent.status, 200, JSON.stringify(sent.json));
  return sent.json.data;
}

// A live card for the chat's running turn, read back the way a phone reads it.
async function askApproval(ctx, phone, sessionId) {
  const answer = ctx.fixture.requestApproval(sessionId);
  await waitUntil(() => ctx.fixture.backend.pendingToolApprovals.size > 0, 'the approval card');
  const snapshot = await command(ctx, phone, 'sessions.snapshot', { session_id: sessionId });
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.json));
  return { answer, card: snapshot.json.data.pending.approvals[0], snapshot: snapshot.json.data };
}

const CUSTOM_HOST = 'jenny.example.net';
const CUSTOM = `https://${CUSTOM_HOST}`;
const ON_CUSTOM = { ...JSON_POST, Host: CUSTOM_HOST, Origin: CUSTOM };

// The phone's second address: the owner's own HTTPS proxy, joined to the same device.
async function pairOnCustom(ctx, phone) {
  const opened = await ctx.service.handle('openPairing', { origin: CUSTOM, for_device_id: phone.deviceId });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const token = new URL(opened.pairing.url).hash.slice('#pair='.length);
  const answer = await call(ctx.port, { method: 'POST', path: `${API}/pair`, headers: ON_CUSTOM, body: { token, device_label: 'Phone' } });
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
  return { cookie: String(answer.headers['set-cookie'][0]).split(';')[0], csrf: answer.json.csrf_token };
}

// An open GET /events on the custom address; `ended` turns true when the server cuts it.
function openCustomStream(t, port, cookie) {
  return new Promise((resolve, reject) => {
    const state = { ended: false };
    const request = http.request({
      host: '127.0.0.1', port, path: `${API}/events`, agent: false, headers: { Host: CUSTOM_HOST, Cookie: cookie },
    }, (response) => {
      assert.equal(response.statusCode, 200);
      response.resume();
      response.on('close', () => { state.ended = true; });
      response.on('error', () => { state.ended = true; });
      resolve(state);
    });
    request.on('error', (err) => { if (state.ended) return; state.ended = true; reject(err); });
    request.end();
    t.after(() => request.destroy());
  });
}

async function twoAddresses(t) {
  const ctx = await setup(t);
  assert.equal((await ctx.service.handle('updateSettings', { custom_https_origin: CUSTOM })).ok, true);
  const phone = await pairPhone(ctx);
  const custom = await pairOnCustom(ctx, phone);
  const serveStream = await openEvents(t, ctx.port, phone);
  const customStream = await openCustomStream(t, ctx.port, custom.cookie);
  return { ctx, phone, custom, serveStream, customStream };
}

// A cut of the wrong address would already have landed by now: cuts are synchronous on the server.
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

function resolveParams(sessionId, card, decision) {
  return {
    session_id: sessionId, stream_id: card.stream_id, approval_id: card.approval_id, call_id: card.call_id,
    decision_revision: card.decision_revision, input_digest: card.input_digest, decision,
  };
}

test('pairing: a one-time link makes a session, the device is listed and no secret is in the state', async (t) => {
  const ctx = await setup(t);
  const phone = await pairPhone(ctx);
  assert.match(phone.setCookie, /^__Host-jenny-remote=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Strict; Secure$/);
  assert.match(phone.deviceId, /^rdev_/);

  const session = await call(ctx.port, { path: `${API}/session`, headers: { Cookie: phone.cookie } });
  assert.equal(session.status, 200);
  assert.equal(session.json.device.device_id, phone.deviceId);
  assert.equal(session.json.csrf_token, phone.csrf);
  assert.equal(session.json.boot_epoch, ctx.bootEpoch);

  const state = (await ctx.service.handle('getState', {})).state;
  assert.equal(state.devices.length, 1);
  assert.equal(state.devices[0].label, 'Phone');
  assert.equal(state.devices[0].connected, false);
  assert.equal(state.pairing.open, false);
  const text = JSON.stringify(state);
  for (const secret of [phone.token, phone.code, phone.cookieValue, phone.csrf]) {
    assert.ok(!text.includes(secret), 'a pairing or session secret reached the state');
  }
  // The link is single use.
  const replay = await call(ctx.port, {
    method: 'POST', path: `${API}/pair`, headers: JSON_POST, body: { token: phone.token, device_label: 'Second' },
  });
  assert.notEqual(replay.status, 200);
});

test('reading: bootstrap, list and snapshot; a locked-down chat answers like an unknown id', async (t) => {
  const ctx = await setup(t);
  const phone = await pairPhone(ctx);
  const visible = await ctx.fixture.createSession('Visible chat');
  const locked = await ctx.fixture.createSession('Locked chat', { lockdown: true });
  ctx.fixture.seedMessages(visible, [['user', 'What is two plus two?'], ['assistant', 'Four.']]);

  const boot = await command(ctx, phone, 'remote.bootstrap');
  assert.equal(boot.status, 200, JSON.stringify(boot.json));
  assert.equal(boot.json.data.boot_epoch, ctx.bootEpoch);
  assert.ok(Number.isSafeInteger(boot.json.data.cursor));
  assert.ok(boot.json.data.projects.some((project) => project.project_id === 'project_general'));
  const modelIds = boot.json.data.models.map((model) => model.id);
  assert.ok(modelIds.includes('mock-v1'));
  assert.ok(!modelIds.some((id) => id.startsWith('team/')), 'a team model reached the phone');
  assert.deepEqual(boot.json.data.inbox_counts, { approvals: 0, questions: 0, parked: 0 });

  const list = await command(ctx, phone, 'sessions.list');
  assert.equal(list.status, 200, JSON.stringify(list.json));
  const ids = list.json.data.sessions.map((row) => row.session_id);
  assert.ok(ids.includes(visible));
  assert.ok(!ids.includes(locked), 'a locked-down chat was listed');

  const snapshot = await command(ctx, phone, 'sessions.snapshot', { session_id: visible });
  assert.equal(snapshot.status, 200, JSON.stringify(snapshot.json));
  assert.deepEqual(snapshot.json.data.messages.map((row) => row.text), ['What is two plus two?', 'Four.']);
  assert.equal(snapshot.json.data.session.session_id, visible);
  assert.equal(snapshot.json.data.has_more, false);
  assert.equal(snapshot.json.data.active_turn, null);

  // A new chat in the General project: the retry with the same request id gives the same chat.
  const createBody = { project_id: 'project_general', title: 'From the phone' };
  const created = await command(ctx, phone, 'sessions.create', createBody, 'req_create_0001');
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.equal(created.json.data.session.title, 'From the phone');
  assert.equal(created.json.data.session.run_mode, 'ask');
  const retried = await command(ctx, phone, 'sessions.create', createBody, 'req_create_0001');
  assert.equal(retried.json.data.session.session_id, created.json.data.session.session_id);
  refused(await command(ctx, phone, 'sessions.create', { project_id: 'project_nope' }), 404, 'not_found');

  const lockedAnswer = await command(ctx, phone, 'sessions.snapshot', { session_id: locked });
  const unknownAnswer = await command(ctx, phone, 'sessions.snapshot', { session_id: 'sess_unknown_0001' });
  refused(lockedAnswer, 404, 'not_found');
  assert.deepEqual(lockedAnswer.json, unknownAnswer.json);
  // A send to the locked chat is refused the same way and starts nothing.
  const lockedSend = await command(ctx, phone, 'chat.send', { session_id: locked, text: 'hello' });
  refused(lockedSend, 404, 'not_found');
  assert.equal(ctx.fixture.calls.start.length, 0);
});

test('send and stream: turn, coalesced delta and the pending card reach the phone', async (t) => {
  const ctx = await setup(t);
  const phone = await pairPhone(ctx);
  const sessionId = await ctx.fixture.createSession('Streaming chat');
  const events = await openEvents(t, ctx.port, phone);
  assert.equal(events.status, 200);

  const started = await startTurn(ctx, phone, sessionId);
  assert.match(started.stream_id, /^stream_e2e_/);
  assert.equal(started.session_id, sessionId);
  const sentPayload = ctx.fixture.calls.start[0];
  assert.equal(sentPayload.prompt, 'Check the notes');
  assert.equal(sentPayload.approvalMode, 'prompt');
  const turnStarted = await events.type('turn_started');
  assert.equal(turnStarted.session_id, sessionId);
  assert.equal(turnStarted.stream_id, started.stream_id);

  ctx.fixture.emit(sessionId, { type: 'delta', channel: 'response', content: 'Hel' });
  ctx.fixture.emit(sessionId, { type: 'delta', channel: 'response', content: 'lo' });
  const { answer, card, snapshot } = await askApproval(ctx, phone, sessionId);
  const changed = await events.type('pending_changed');
  assert.equal(changed.stream_id, started.stream_id);
  const tool = await events.type('tool_changed');
  assert.equal(tool.status, 'pending_approval');

  const deltas = events.frames.filter((frame) => frame.event_type === 'delta');
  assert.equal(deltas.length, 1, 'two deltas inside one window made more than one frame');
  assert.equal(deltas[0].text, 'Hello');
  const order = events.frames.map((frame) => frame.event_type)
    .filter((type) => ['turn_started', 'delta', 'tool_changed', 'pending_changed'].includes(type));
  assert.deepEqual(order.slice(0, 3), ['turn_started', 'delta', 'tool_changed']);

  assert.equal(snapshot.session.is_running, true);
  assert.equal(snapshot.session.waiting_count, 1);
  assert.equal(snapshot.active_turn.stream_id, started.stream_id);
  assert.equal(snapshot.pending.approvals.length, 1);
  assert.match(card.input_digest, /^[a-f0-9]{64}$/);
  assert.match(card.decision_revision, /^dec_[A-Za-z0-9_-]{16,64}$/);
  assert.equal(card.tool_name, 'write_file');
  assert.equal(card.can_allow, true);
  const inbox = await command(ctx, phone, 'inbox.list');
  assert.equal(inbox.json.data.items.length, 1);
  ctx.fixture.backend.denyToolCall(card.approval_id);
  assert.notEqual(await answer, true);
});

test('deciding: one approve reaches the backend once; stale, Always allow and Auto are refused', async (t) => {
  const ctx = await setup(t);
  const phone = await pairPhone(ctx);
  const sessionId = await ctx.fixture.createSession('Approval chat');
  await startTurn(ctx, phone, sessionId);
  const { answer, card } = await askApproval(ctx, phone, sessionId);
  const backendCalls = ctx.fixture.calls;

  // Standing grants and Auto are above the phone's ceiling and reach no backend method.
  refused(await command(ctx, phone, 'approval.resolve', resolveParams(sessionId, card, 'always_allow')), 403, 'desktop_only');
  const before = backendCalls.preferences.length;
  refused(await command(ctx, phone, 'sessions.preferences', { session_id: sessionId, run_mode: 'auto' }), 403, 'desktop_only');
  refused(await command(ctx, phone, 'sessions.preferences', { session_id: sessionId, run_mode: 'full_auto' }), 403, 'desktop_only');
  assert.equal(backendCalls.approve.length + backendCalls.deny.length, 0);
  assert.equal(backendCalls.preferences.length, before);

  // A wrong digest is stale and settles nothing.
  const wrong = { ...resolveParams(sessionId, card, 'approve_once'), input_digest: 'f'.repeat(64) };
  refused(await command(ctx, phone, 'approval.resolve', wrong), 409, 'stale_approval');
  assert.equal(backendCalls.approve.length, 0);

  const first = await command(ctx, phone, 'approval.resolve', resolveParams(sessionId, card, 'approve_once'));
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.deepEqual(first.json.data, { resolved: true, decision: 'approve_once' });
  assert.equal(await answer, true);
  assert.equal(backendCalls.approve.length, 1);
  refused(await command(ctx, phone, 'approval.resolve', resolveParams(sessionId, card, 'approve_once')), 409, 'stale_approval');
  assert.equal(backendCalls.approve.length, 1, 'a second answer reached the backend');

  // Going down to Plan is allowed.
  const plan = await command(ctx, phone, 'sessions.preferences', { session_id: sessionId, run_mode: 'plan' });
  assert.equal(plan.status, 200, JSON.stringify(plan.json));
  assert.equal(plan.json.data.preferences.run_mode, 'plan');
  assert.equal(plan.json.data.preferences.plan_mode, true);
});

test('steer and stop: steer reaches the sidecar link, a second send is busy, stop cancels', async (t) => {
  const ctx = await setup(t);
  const phone = await pairPhone(ctx);
  const sessionId = await ctx.fixture.createSession('Steered chat');
  const events = await openEvents(t, ctx.port, phone);
  const started = await startTurn(ctx, phone, sessionId);

  const steer = await command(ctx, phone, 'chat.steer', { session_id: sessionId, text: 'also check the tests' });
  assert.equal(steer.status, 200, JSON.stringify(steer.json));
  assert.equal(steer.json.data.accepted, true);
  assert.match(steer.json.data.item_id, /^outbox_remote_[0-9a-f]{24}$/);
  assert.equal(ctx.fixture.calls.steerSent.length, 1);
  assert.equal(ctx.fixture.calls.steerSent[0].requestId, started.stream_id);
  assert.equal(ctx.fixture.calls.steerSent[0].items[0].item_id, steer.json.data.item_id);

  refused(await command(ctx, phone, 'chat.send', { session_id: sessionId, text: 'a second prompt' }), 409, 'session_busy');
  assert.equal(ctx.fixture.calls.start.length, 1);

  const stop = await command(ctx, phone, 'chat.stop', { session_id: sessionId, stream_id: started.stream_id });
  assert.equal(stop.status, 200, JSON.stringify(stop.json));
  assert.deepEqual(stop.json.data, { stopped: true });
  assert.deepEqual(ctx.fixture.calls.cancel.map((args) => args.slice(0, 2)), [[started.stream_id, 'user_cancel']]);
  const finished = await events.type('turn_finished');
  assert.equal(finished.stream_id, started.stream_id);

  // Nothing is running now: stop and steer are stale, and a new send is admitted.
  refused(await command(ctx, phone, 'chat.stop', { session_id: sessionId }), 409, 'stale_approval');
  refused(await command(ctx, phone, 'chat.steer', { session_id: sessionId, text: 'too late' }), 409, 'stale_approval');
  const again = await command(ctx, phone, 'chat.send', { session_id: sessionId, text: 'start over' });
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.equal(ctx.fixture.calls.start.length, 2);
});

test('idempotency: the same chat.send twice starts one turn; a changed body under the same id is refused', async (t) => {
  const ctx = await setup(t);
  const phone = await pairPhone(ctx);
  const sessionId = await ctx.fixture.createSession('Retried chat');
  const body = { session_id: sessionId, text: 'one prompt' };
  const first = await command(ctx, phone, 'chat.send', body, 'req_same_0001');
  const second = await command(ctx, phone, 'chat.send', body, 'req_same_0001');
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.deepEqual(second.json, first.json);
  assert.equal(ctx.fixture.calls.start.length, 1);
  const changed = await command(ctx, phone, 'chat.send', { ...body, text: 'another prompt' }, 'req_same_0001');
  refused(changed, 400, 'invalid_request');
  assert.equal(changed.json.detail, 'request_id_reused');
  assert.equal(ctx.fixture.calls.start.length, 1);
});

test('resume: Last-Event-ID replays only later events; an unknown epoch must resync', async (t) => {
  const ctx = await setup(t);
  const phone = await pairPhone(ctx);
  const sessionId = await ctx.fixture.createSession('Resumed chat');
  const first = await openEvents(t, ctx.port, phone);
  const started = await startTurn(ctx, phone, sessionId);
  ctx.fixture.emit(sessionId, { type: 'delta', channel: 'response', content: 'Hello' });
  ctx.fixture.emit(sessionId, { type: 'message_updated' });
  await first.type('message_changed');
  const last = first.frames.at(-1);
  assert.match(last.id, /^[A-Za-z0-9_-]+:\d+$/);
  first.close();
  await first.ended();

  // Published while no phone is connected.
  ctx.fixture.emit(sessionId, { type: 'delta', channel: 'response', content: ' again' });
  ctx.fixture.emit(sessionId, { type: 'message_updated' });

  const resumed = await openEvents(t, ctx.port, phone, { lastEventId: last.id });
  await resumed.frame((frame) => frame.event_type === 'message_changed', 'the replayed message_changed');
  assert.ok(resumed.frames.every((frame) => frame.cursor > last.cursor), 'an event at or before the cursor was replayed');
  assert.ok(resumed.frames.every((frame) => frame.boot_epoch === ctx.bootEpoch));
  // Token deltas ride the lossy lane: never replayed (the phone re-reads its snapshot instead).
  assert.ok(!resumed.frames.some((frame) => frame.event_type === 'delta'), 'a delta was replayed');
  assert.equal(resumed.frames.find((frame) => frame.event_type === 'message_changed').stream_id, started.stream_id);
  assert.ok(!resumed.frames.some((frame) => frame.event_type === 'turn_started'));

  const stale = await openEvents(t, ctx.port, phone, { lastEventId: 'madeupepoch:1' });
  const resync = await stale.type('resync_required');
  assert.equal(stale.frames[0].event_type, 'resync_required');
  assert.equal(resync.boot_epoch, ctx.bootEpoch);
});

test('lockdown on Desktop: every phone stream gets one session_gone at once, then nothing of that chat, even on resume', async (t) => {
  const ctx = await setup(t);
  const phones = [await pairPhone(ctx, 'Phone A'), await pairPhone(ctx, 'Phone B')];
  const locked = await ctx.fixture.createSession('Soon locked');
  const kept = await ctx.fixture.createSession('Kept');
  const streams = [await openEvents(t, ctx.port, phones[0]), await openEvents(t, ctx.port, phones[1])];
  ctx.fixture.emit(locked, { type: 'message_updated', streamId: 'stream_locked' });
  for (const stream of streams) await stream.frame((frame) => frame.session_id === locked, 'the chat event before the lock');

  // Desktop's own path (the sessions IPC calls this method); no clock passes before the next event.
  await ctx.fixture.backend.setSessionPreferences(locked, { lockdown: true });
  for (const stream of streams) await stream.type('session_gone');
  ctx.fixture.emit(locked, { type: 'message_updated', streamId: 'stream_locked' });
  ctx.fixture.emit(kept, { type: 'message_updated', streamId: 'stream_kept' });
  const ofLocked = (frames) => frames.filter((frame) => frame.session_id === locked).map((frame) => frame.event_type);
  for (const stream of streams) {
    await stream.frame((frame) => frame.session_id === kept, 'the other chat event after the lock');
    assert.deepEqual(ofLocked(stream.frames), ['message_changed', 'session_gone']);
  }
  const resumed = await openEvents(t, ctx.port, phones[0], { lastEventId: `${ctx.bootEpoch}:0` });
  await resumed.frame((frame) => frame.session_id === kept, 'the replayed event of the other chat');
  assert.deepEqual(ofLocked(resumed.frames), ['session_gone'], 'the locked chat\'s earlier event was replayed');
});

test('revoking a device ends its event stream and its next command answers 401', async (t) => {
  const ctx = await setup(t);
  const phone = await pairPhone(ctx);
  const events = await openEvents(t, ctx.port, phone);
  await waitUntil(() => ctx.service.snapshot().devices[0]?.connected === true, 'the device to show as connected');

  const revoked = await ctx.service.handle('revokeDevice', { device_id: phone.deviceId });
  assert.equal(revoked.ok, true, JSON.stringify(revoked));
  await events.ended();
  refused(await command(ctx, phone, 'remote.bootstrap'), 401, 'unauthorized');
  const session = await call(ctx.port, { path: `${API}/session`, headers: { Cookie: phone.cookie } });
  assert.equal(session.status, 401);
  assert.equal((await ctx.service.handle('getState', {})).state.devices.length, 0);
});

test('JB-014: signing out on one address leaves the phone streaming on its other address', async (t) => {
  const { ctx, phone, custom, serveStream, customStream } = await twoAddresses(t);
  const out = await call(ctx.port, {
    method: 'POST', path: `${API}/command`, headers: { ...ON_CUSTOM, Cookie: custom.cookie, 'x-jenny-csrf': custom.csrf },
    body: { v: 1, request_id: 'req_90001_sign_out', operation: 'device.sign_out', params: {} },
  });
  assert.equal(out.status, 200, JSON.stringify(out.json));
  await waitUntil(() => customStream.ended, 'the custom address stream to end');
  await settle();
  assert.equal(serveStream.state.ended, false, 'the Serve stream stays open');
  assert.equal((await command(ctx, phone, 'remote.bootstrap')).status, 200);
  assert.equal(ctx.service.snapshot().devices[0].connected, true);
});

test('JB-010: re-pairing an address or dropping it from the table ends only that address\'s streams', async (t) => {
  const { ctx, phone, serveStream, customStream } = await twoAddresses(t);
  // Paired again on the custom address: the old cookie's stream ends there.
  const again = await pairOnCustom(ctx, phone);
  await waitUntil(() => customStream.ended, 'the replaced session stream to end');
  const second = await openCustomStream(t, ctx.port, again.cookie);
  await settle();
  assert.equal(serveStream.state.ended, false, 'the Serve stream stays open');
  // The custom address leaves the origin table: its open stream ends at once, not at its next request.
  assert.equal((await ctx.service.handle('updateSettings', { custom_https_origin: '' })).ok, true);
  await waitUntil(() => second.ended, 'the dropped address stream to end');
  await settle();
  assert.equal(serveStream.state.ended, false, 'the Serve stream stays open');
  assert.equal((await command(ctx, phone, 'remote.bootstrap')).status, 200);
});

test('Force local refuses at once, stops listening on reconcile and serves again with a new boot epoch', async (t) => {
  const ctx = await setup(t);
  const phone = await pairPhone(ctx);
  const events = await openEvents(t, ctx.port, phone);

  ctx.world.mode = 'force_local';
  // Before any reconcile ran the service already denies admission.
  assert.equal(ctx.service.isAdmitted(), false);
  const now = await call(ctx.port, { path: `${API}/session`, headers: { Cookie: phone.cookie } }).catch(() => ({ refusedConnection: true }));
  assert.ok(now.refusedConnection === true || now.status === 503, `got ${now.status}`);

  await ctx.service.reconcile('config');
  assert.equal(ctx.service.getPhase(), 'held');
  assert.equal((await ctx.service.handle('getState', {})).state.force_local, true);
  assert.equal(await portOpen(ctx.port), false);
  await events.ended();

  ctx.world.mode = 'disabled';
  await ctx.service.reconcile('config');
  assert.equal(ctx.service.getPhase(), 'running');
  assert.equal(await portOpen(ctx.port), true);
  const again = await call(ctx.port, { path: `${API}/session`, headers: { Cookie: phone.cookie } });
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.equal(again.json.device.device_id, phone.deviceId);
  assert.notEqual(again.json.boot_epoch, ctx.bootEpoch);
});

test('quit: denyAdmission leaves no open socket at once and dispose frees the port', async (t) => {
  const ctx = await setup(t, { trackSockets: true });
  const phone = await pairPhone(ctx);
  const events = await openEvents(t, ctx.port, phone);
  await waitUntil(() => ctx.world.sockets.some((socket) => !socket.destroyed), 'the event socket');
  const known = ctx.world.sockets.length;
  const idle = net.connect({ host: '127.0.0.1', port: ctx.port });
  idle.on('error', () => {});
  t.after(() => idle.destroy());
  await waitUntil(() => ctx.world.sockets.length === known + 1, 'the idle socket to be accepted');
  assert.ok(ctx.world.sockets.filter((socket) => !socket.destroyed).length >= 2);

  ctx.service.denyAdmission();
  assert.equal(ctx.service.isAdmitted(), false);
  assert.ok(ctx.world.sockets.every((socket) => socket.destroyed), 'a socket was still open after denyAdmission');
  await events.ended();

  await ctx.service.dispose();
  assert.equal(await portOpen(ctx.port), false);
  assert.equal(await canBind(ctx.port), true);
  assert.equal((await ctx.service.handle('getState', {})).ok, false);
});

test('off: nothing listens, nothing probes Tailscale, and switching off closes the port', async (t) => {
  const ctx = await setup(t, { enable: false });
  const configured = await ctx.service.handle('updateSettings', { port: ctx.port });
  assert.equal(configured.ok, true, JSON.stringify(configured));
  assert.equal(configured.state.phase, 'off');
  await ctx.service.reconcile('backend_started');
  assert.equal(await portOpen(ctx.port), false);
  assert.equal(ctx.world.detects, 0);
  assert.equal((await ctx.service.handle('openPairing', { origin: ORIGIN })).ok, false);

  const on = await ctx.service.handle('updateSettings', { enabled: true });
  assert.equal(on.state.phase, 'running');
  assert.equal(await portOpen(ctx.port), true);
  const off = await ctx.service.handle('updateSettings', { enabled: false });
  assert.equal(off.state.phase, 'off');
  assert.equal(await portOpen(ctx.port), false);
});

// H3: the session answer says whether Desktop holds THIS phone's push subscription, so the phone's Alerts switch
// shows what Desktop will do and not only what the browser remembers.
test('the session answer reports whether Desktop holds this phone\'s push subscription', async (t) => {
  const ctx = await setup(t);
  const { createECDH, randomBytes } = require('node:crypto');
  const phone = await pairPhone(ctx);
  const asked = async () => (await call(ctx.port, { path: `${API}/session`, headers: { Cookie: phone.cookie } })).json.capabilities.push_subscribed;
  assert.equal(await asked(), false, 'nothing subscribed yet');
  assert.equal((await ctx.service.handle('updateSettings', { push_enabled: true })).ok, true);
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const keys = { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
  const subscribed = await command(ctx, phone, 'push.subscribe', { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys });
  assert.equal(subscribed.status, 200, JSON.stringify(subscribed.json));
  assert.equal(await asked(), true, 'subscribed');
  assert.equal((await command(ctx, phone, 'push.unsubscribe')).status, 200);
  assert.equal(await asked(), false, 'unsubscribed');
});

test('a phone searches chat names, and hears whether project files are open without a restart', async (t) => {
  const ctx = await setup(t);
  const phone = await pairPhone(ctx);
  const chat = await ctx.fixture.createSession('Quarterly notes');
  const found = await command(ctx, phone, 'chats.search', { query: '  quarterly ' });
  assert.equal(found.status, 200, JSON.stringify(found.json));
  assert.deepEqual(found.json.data.names.map((row) => row.title), ['Quarterly notes']);
  assert.deepEqual([found.json.data.hits, found.json.data.messages_searched], [[], false], 'this sidecar has no search');
  assert.equal(found.json.data.names[0].session_id, (await command(ctx, phone, 'sessions.list')).json.data.sessions[0].session_id);
  assert.ok(chat);
  refused(await command(ctx, phone, 'chats.search', { query: ' a ' }), 400, 'invalid_request');
  // Bookmarks are wired into the same table, and a chat's snapshot carries its marked ids.
  assert.deepEqual((await command(ctx, phone, 'chats.bookmarks')).json.data, { enabled: true, bookmarks: [], more: false });
  const [{ session_id }] = found.json.data.names;
  assert.deepEqual((await command(ctx, phone, 'sessions.snapshot', { session_id })).json.data.bookmarked, []);

  const before = (await command(ctx, phone, 'remote.bootstrap')).json.data;
  assert.equal(before.capabilities.files, true);
  assert.equal(before.appearance, null, 'no appearance reader is wired here');
  assert.equal((await ctx.service.handle('updateSettings', { files_enabled: false })).state.settings.files_enabled, false);
  const after = (await command(ctx, phone, 'remote.bootstrap')).json.data;
  assert.equal(after.capabilities.files, false);
  assert.equal(after.boot_epoch, before.boot_epoch, 'no restart');
});

test('a theme save reaches an open phone as appearance_changed, only when the palette or follow-system changed', async (t) => {
  const fixture = await createE2eBackend(t);
  const listeners = new Set();
  const stored = { paletteId: 'slate', followSystemTheme: false, textSize: 'default' };
  const runtime = createRemoteRuntime({
    backendService: fixture.backend,
    deviceStore: {
      listDevices: () => [], onChange: () => () => {}, authenticate: () => ({ deviceId: 'rdev_0123456789abcdef', label: 'Phone', epoch: 'e1' }),
    },
    pairing: {},
    push: { notify: async () => {}, handlers: {} },
    getOrigins: () => [{ origin: ORIGIN, host: HOST, transport: 'loopback_https', listener: 'loopback', kind: 'tailscale' }],
    getStaticAssets: () => new Map(),
    getAppearance: () => ({ ...stored }),
    onAppearanceChanged: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
  });
  t.after(() => runtime.close());
  assert.equal(listeners.size, 0, 'nothing is followed before it listens');
  const { port } = await runtime.listen({ port: 0 });
  assert.equal(listeners.size, 1);
  const events = await openEvents(t, port, { cookie: `${COOKIE_HTTPS}=${'t'.repeat(43)}` });
  assert.equal(events.status, 200);
  const save = (next) => { for (const listener of [...listeners]) listener({ ...stored, ...next }); };
  save({ textSize: 'large' });
  save({ paletteId: 'Not A Palette' });
  save({ paletteId: 'ember' });
  save({ paletteId: 'ember', textSize: 'small' });
  save({ paletteId: 'ember', followSystemTheme: true });
  await waitUntil(() => events.frames.filter((frame) => frame.event_type === 'appearance_changed').length >= 2, 'two theme events');
  const seen = events.frames.filter((frame) => frame.event_type === 'appearance_changed');
  assert.deepEqual(seen.map((frame) => [frame.palette_id, frame.follow_system, frame.session_id || null]),
    [['ember', false, null], ['ember', true, null]]);
  runtime.sever();
  assert.equal(listeners.size, 0, 'dropped when the runtime stops');
});
