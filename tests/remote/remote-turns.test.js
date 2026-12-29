'use strict';

// Remote Control turns (row 229): send with the stored chat settings, steer, stop, pause and resume.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRemoteTurnAdapter } = require('../../services/remote/remote-turn-adapter');
const { createSessionAccess } = require('../../services/remote/remote-session-access');
const { createDeviceActor } = require('../../services/remote/remote-policy');
const { RemoteError, remoteError } = require('../../services/remote/remote-errors');
const { replayOfLatest } = require('../../services/remote/remote-replay');
const { getLatestReplyAssistantMessageId, resolveRegenerateRequest } = require('../../renderer/chat/chat-bubble-action-utils');

const PHONE = createDeviceActor({ deviceId: 'rdev_AAAAAAAAAAAAAAAA', transport: 'loopback_https', sessionEpoch: 'e1' });

function fakeBackend() {
  const sessions = new Map();
  const activeTurns = new Map();
  const calls = { start: [], startOptions: [], logs: [], cancel: [], pause: [], resume: [], snapshot: [], work: [], edit: [] };
  const state = {
    startError: null,
    cancelResult: true,
    liveTurn: null,
    work: [],
    pauseResult: { ok: true, work_id: 'w1', status: 'requested' },
    resumeResult: { ok: true, work_id: 'w1' },
  };
  const backend = {
    featureFlags: {},
    activeStreams: new Map(),
    sessionStore: {
      getSessionSummary: (id) => (sessions.has(id) ? { ...sessions.get(id) } : null),
      listSessions: () => [...sessions.values()],
      getActiveTurn: (id) => activeTurns.get(id) || null,
      peekSessionMessages: () => state.rows || [],
    },
    _emitServiceLog(level, event, details) {
      calls.logs.push({ level, event, details });
    },
    async startChatStream(payload, options) {
      calls.start.push(payload);
      calls.startOptions.push(options);
      if (state.startError) throw state.startError;
      return { streamId: 'stream_1', sessionId: payload.sessionId,
        identity: { sessionId: payload.sessionId, streamId: 'stream_1', turnId: 'turn_1', userMessageId: 'u1' } };
    },
    async editAndRegenerate(payload) {
      calls.edit.push(payload);
      return { streamId: 'stream_2', sessionId: payload.sessionId };
    },
    cancelChatStream(streamId, reason) {
      calls.cancel.push([streamId, reason]);
      return state.cancelResult;
    },
    async getActiveTurnState(sessionId) {
      return state.liveTurn && state.liveTurn.session_id === sessionId ? { ...state.liveTurn } : null;
    },
    // What each run was saved with: the browser and the computer off, unless a test says otherwise.
    sessionRuntime: { store: { get: () => ({ input: state.saved || { kind: 'immediate_chat', request: { toolPreferences: { disabled_tools: ['browser', 'computer'] } } } }) } },
    runtimeApplicationService: {
      getSnapshot(payload) {
        calls.snapshot.push(payload);
        // Newest 100 only, as the real page is: an older run is not in it.
        return { ok: true, work: state.work.filter((row) => row.session_id === payload.session_id).slice(0, payload.limit), next_cursor: null };
      },
      getWork(payload) {
        calls.work.push(payload);
        const work = state.work.find((row) => row.work_id === payload.work_id);
        return work ? { ok: true, work: { ...work } } : { ok: false, error: { code: 'NOT_FOUND', reason: 'runtime_work_not_found' } };
      },
      pause(payload) { calls.pause.push(payload); return state.pauseResult; },
      resume(payload) { calls.resume.push(payload); return state.resumeResult; },
    },
  };
  return { backend, sessions, activeTurns, calls, state };
}

function fakeAssets() {
  const calls = [];
  return {
    calls,
    released: [],
    release(attachments) { this.released.push(attachments); },
    result: { attachments: [], appendedText: '' },
    async take(actor, ids, sessionId, options) {
      calls.push({ actor, ids, sessionId, options });
      if (this.error) throw this.error;
      return this.result;
    },
  };
}

function setup() {
  const fx = fakeBackend();
  fx.sessions.set('s1', { id: 's1', title: 'One', run_mode: 'ask', plan_mode: false, preferred_model: 'qwen4-35b', reasoning_effort: 'medium',
    context_preferences: { history_scope: 'all' }, tool_category_overrides: { web: false } });
  fx.sessions.set('locked', { id: 'locked', title: 'L', run_mode: 'ask', lockdown: true });
  const steerCalls = [];
  const steer = { result: { ok: true } };
  const assets = fakeAssets();
  const sessionAccess = createSessionAccess({ backendService: fx.backend });
  const adapter = createRemoteTurnAdapter({
    backendService: fx.backend, sessionAccess, assets,
    randomBytes: (n) => Buffer.alloc(n, 0xab),
    offerSteer: (service, request) => { steerCalls.push({ service, request }); return steer.result; },
  });
  return { ...fx, assets, steer, steerCalls, h: adapter.handlers };
}

async function refusal(promise) {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof RemoteError, `expected a RemoteError, got ${err && err.stack}`);
    return err;
  }
  assert.fail('expected a refusal');
}

test('chat.send builds a fresh payload from the stored chat (ask)', async () => {
  const fx = setup();
  const result = await fx.h['chat.send'](PHONE, { session_id: 's1', text: 'hello' });
  assert.deepEqual(result, { stream_id: 'stream_1', turn_id: 'turn_1', session_id: 's1' });
  assert.deepEqual(fx.calls.start[0], {
    sessionId: 's1', prompt: 'hello', preferredModel: 'qwen4-35b', reasoningEffort: 'medium', planMode: false, approvalMode: 'prompt',
    toolPreferences: { families: { web: false, computer_use: false, browser_use: false }, connections: {} },
  });
});

test('chat.send in a stored auto chat is sent as-is: no clamp and no change of mode (R15)', async () => {
  const fx = setup();
  fx.sessions.set('s1', { ...fx.sessions.get('s1'), run_mode: 'auto' });
  await fx.h['chat.send'](PHONE, { session_id: 's1', text: 'go' });
  assert.deepEqual(Object.keys(fx.calls.start[0]).sort(), ['approvalMode', 'planMode', 'preferredModel', 'prompt', 'reasoningEffort', 'sessionId', 'toolPreferences']);
  assert.equal(fx.calls.start[0].planMode, false);
  // The stored mode decides; nothing in the phone's params can.
  assert.equal(fx.calls.start[0].approvalMode, 'auto_run');
  assert.equal(fx.sessions.get('s1').run_mode, 'auto');
});

test('chat.send in a stored plan chat carries planMode from the store', async () => {
  const fx = setup();
  fx.sessions.set('s1', { ...fx.sessions.get('s1'), run_mode: 'plan', plan_mode: true, preferred_model: '', reasoning_effort: null });
  await fx.h['chat.send'](PHONE, { session_id: 's1', text: 'plan it' });
  assert.deepEqual(fx.calls.start[0], {
    sessionId: 's1', prompt: 'plan it', preferredModel: '', reasoningEffort: '', planMode: true, approvalMode: 'prompt',
    toolPreferences: { families: { web: false, computer_use: false, browser_use: false }, connections: {} },
  });
  fx.sessions.set('s1', { ...fx.sessions.get('s1'), run_mode: 'propose', plan_mode: false });
  await fx.h['chat.send'](PHONE, { session_id: 's1', text: 'propose' });
  assert.equal(fx.calls.start[1].planMode, false);
  assert.equal(fx.calls.start[1].approvalMode, 'prompt');
});

test('chat.send attaches what the assets prepared and appends file text; nothing else rides along', async () => {
  const fx = setup();
  const image = { id: 'image_1', kind: 'image', displayName: 'a.png', mimeType: 'image/png', sizeBytes: 3, assetPath: 'C:/x/a.png' };
  fx.assets.result = { attachments: [image], appendedText: '\n\nAttached file: n.txt\n```\nnote\n```' };
  await fx.h['chat.send'](PHONE, { session_id: 's1', text: 'see', attachment_ids: ['rasset_' + 'a'.repeat(32)] });
  assert.deepEqual(fx.assets.calls[0].ids, ['rasset_' + 'a'.repeat(32)]);
  assert.equal(fx.assets.calls[0].sessionId, 's1');
  const payload = fx.calls.start[0];
  assert.deepEqual(Object.keys(payload).sort(), ['approvalMode', 'attachments', 'planMode', 'preferredModel', 'prompt', 'reasoningEffort', 'sessionId', 'toolPreferences']);
  assert.equal(payload.prompt, 'see\n\nAttached file: n.txt\n```\nnote\n```');
  assert.deepEqual(payload.attachments, [image]);
  for (const key of ['debugOptions', 'contextPreferences', 'activeFileContext',
    'mentionContents', 'skillInvocation', 'boardId', 'editedMessageId', 'failureRetry', 'interactiveResponse']) {
    assert.ok(!(key in payload), key);
  }
});

test('chat.send refuses an empty prompt, a busy chat and other admission refusals', async () => {
  const fx = setup();
  const empty = await refusal(fx.h['chat.send'](PHONE, { session_id: 's1', text: '   ' }));
  assert.equal(empty.detail, 'empty_prompt');
  fx.activeTurns.set('s1', { stream_id: 'stream_live', last_event_at: new Date().toISOString() });
  fx.backend.activeStreams.set('stream_live', new AbortController());
  const busy = await refusal(fx.h['chat.send'](PHONE, { session_id: 's1', text: 'hi' }));
  assert.equal(busy.reason, 'session_busy');
  assert.equal(fx.calls.start.length, 0);
  assert.equal(fx.assets.calls.length, 0);
  fx.activeTurns.clear();
  fx.state.startError = Object.assign(new Error('a turn is already running'), { code: 'session_busy' });
  assert.equal((await refusal(fx.h['chat.send'](PHONE, { session_id: 's1', text: 'hi' }))).reason, 'session_busy');
  fx.state.startError = Object.assign(new Error('GPU busy C:\\secret'), { code: 'gpu_busy_plugin' });
  const gpu = await refusal(fx.h['chat.send'](PHONE, { session_id: 's1', text: 'hi' }));
  assert.equal(gpu.reason, 'not_reachable');
  assert.equal(gpu.detail, 'backend');
});

test('chat.send passes an asset refusal through', async () => {
  const fx = setup();
  fx.assets.error = remoteError('not_found');
  const err = await refusal(fx.h['chat.send'](PHONE, { session_id: 's1', text: 'x', attachment_ids: ['rasset_' + 'b'.repeat(32)] }));
  assert.equal(err.reason, 'not_found');
  assert.equal(fx.calls.start.length, 0);
});

test('R5.2: images saved for a send are released when the turn does not start, not when it does', async () => {
  const fx = setup();
  const image = { id: 'image_1', kind: 'image', displayName: 'a.png', mimeType: 'image/png', sizeBytes: 3, assetPath: 'C:/x/a.png' };
  fx.assets.result = { attachments: [image], appendedText: '' };
  const send = () => fx.h['chat.send'](PHONE, { session_id: 's1', text: 'see', attachment_ids: ['rasset_' + 'a'.repeat(32)] });
  await send();
  assert.deepEqual(fx.assets.released, []);
  fx.state.startError = Object.assign(new Error('a turn is already running'), { code: 'session_busy' });
  assert.equal((await refusal(send())).reason, 'session_busy');
  fx.state.startError = new Error('GPU busy C:\\secret');
  assert.equal((await refusal(send())).reason, 'not_reachable');
  assert.deepEqual(fx.assets.released, [[image], [image]]);
});

test('R5.2: images saved for a steer are released when the steer is refused', async () => {
  const fx = setup();
  const image = { id: 'image_1', kind: 'image', displayName: 'a.png', mimeType: 'image/png', sizeBytes: 3, assetPath: 'C:/x/a.png' };
  fx.assets.result = { attachments: [image], appendedText: '' };
  const steer = () => fx.h['chat.steer'](PHONE, { session_id: 's1', text: 'x', attachment_ids: ['rasset_' + 'c'.repeat(32)] });
  assert.equal((await steer()).accepted, true);
  assert.deepEqual(fx.assets.released, []);
  fx.steer.result = { ok: false, reason: 'no_live_stream' };
  assert.equal((await refusal(steer())).detail, 'no_live_turn');
  assert.deepEqual(fx.assets.released, [[image]]);
  fx.steer.result = { ok: false, reason: 'transport_unavailable' };
  await refusal(steer());
  assert.equal(fx.assets.released.length, 2);
  // A steer with no images has nothing to release.
  await refusal(fx.h['chat.steer'](PHONE, { session_id: 's1', text: 'x' }));
  assert.equal(fx.assets.released.length, 2);
});

test('chat.steer uses an outbox_remote_ id, images only, and maps every refusal', async () => {
  const fx = setup();
  const result = await fx.h['chat.steer'](PHONE, { session_id: 's1', text: 'also check tests' });
  assert.equal(result.accepted, true);
  assert.match(result.item_id, /^outbox_remote_[0-9a-f]{24}$/);
  const { request, service } = fx.steerCalls[0];
  assert.equal(service, fx.backend);
  assert.deepEqual(request, { sessionId: 's1', itemId: result.item_id, prompt: 'also check tests', attachments: [] });
  await fx.h['chat.steer'](PHONE, { session_id: 's1', text: '', attachment_ids: ['rasset_' + 'c'.repeat(32)] });
  assert.deepEqual(fx.assets.calls[0].options, { imagesOnly: true });
  const cases = [
    ['no_live_stream', 'stale_approval', 'no_live_turn'],
    ['over_budget', 'payload_too_large', 'steer_over_budget'],
    ['disabled', 'invalid_request', 'steer_unavailable'],
    ['unsupported', 'invalid_request', 'steer_unavailable'],
    ['invalid', 'invalid_request', null],
    ['transport_unavailable', 'not_reachable', 'backend'],
  ];
  for (const [backendReason, reason, detail] of cases) {
    fx.steer.result = { ok: false, reason: backendReason };
    const err = await refusal(fx.h['chat.steer'](PHONE, { session_id: 's1', text: 'x' }));
    assert.equal(err.reason, reason, backendReason);
    assert.equal(err.detail, detail, backendReason);
  }
  const empty = await refusal(fx.h['chat.steer'](PHONE, { session_id: 's1', text: '' }));
  assert.equal(empty.detail, 'empty_prompt');
});

test('chat.stop looks the stream up from the chat and refuses a mismatched stream_id', async () => {
  const fx = setup();
  const none = await refusal(fx.h['chat.stop'](PHONE, { session_id: 's1' }));
  assert.equal(none.detail, 'no_live_turn');
  fx.state.liveTurn = { session_id: 's1', stream_id: 'stream_live' };
  const mismatch = await refusal(fx.h['chat.stop'](PHONE, { session_id: 's1', stream_id: 'stream_other' }));
  assert.equal(mismatch.reason, 'stale_approval');
  assert.equal(fx.calls.cancel.length, 0);
  assert.deepEqual(await fx.h['chat.stop'](PHONE, { session_id: 's1', stream_id: 'stream_live' }), { stopped: true });
  assert.deepEqual(fx.calls.cancel[0], ['stream_live', 'user_cancel']);
  fx.state.cancelResult = false;
  const gone = await refusal(fx.h['chat.stop'](PHONE, { session_id: 's1' }));
  assert.equal(gone.detail, 'no_live_turn');
});

test('chat.pause and chat.resume: work of another chat is not_found, stale revision, refusals', async () => {
  const fx = setup();
  fx.sessions.set('s2', { id: 's2', title: 'Two', run_mode: 'ask' });
  fx.state.work = [{ work_id: 'w1', session_id: 's1', revision: 3, status: 'running' },
    { work_id: 'w2', session_id: 's2', revision: 1, status: 'running' }];
  const other = await refusal(fx.h['chat.pause'](PHONE, { session_id: 's1', work_id: 'w2', expected_revision: 1 }));
  assert.equal(other.reason, 'not_found');
  assert.equal(fx.calls.pause.length, 0);
  assert.deepEqual(await fx.h['chat.pause'](PHONE, { session_id: 's1', work_id: 'w1', expected_revision: 3 }), { status: 'requested' });
  assert.deepEqual(fx.calls.pause[0], { work_id: 'w1', expected_revision: 3 });
  assert.deepEqual(fx.calls.work.map((call) => call.work_id), ['w2', 'w1']);
  assert.equal(fx.calls.snapshot.length, 0, 'a direct lookup, not a page of the newest runs');
  assert.deepEqual(await fx.h['chat.resume'](PHONE, { session_id: 's1', work_id: 'w1', expected_revision: 4 }), { status: 'resumed' });
  assert.deepEqual(fx.calls.resume[0], { work_id: 'w1', expected_revision: 4 });
  const mapping = [
    [{ ok: false, error: { code: 'X', reason: 'revision_conflict' } }, 'stale_approval', 'revision'],
    [{ ok: false, error: { code: 'X', reason: 'runtime_pause_request_invalid' } }, 'invalid_request', null],
    [{ ok: false, error: { code: 'X', reason: 'runtime_pause_refused' } }, 'stale_approval', 'not_pausable'],
    [{ ok: false, error: { code: 'X', reason: 'runtime_unavailable' } }, 'not_reachable', 'backend'],
  ];
  for (const [answer, reason, detail] of mapping) {
    fx.state.pauseResult = answer;
    const err = await refusal(fx.h['chat.pause'](PHONE, { session_id: 's1', work_id: 'w1', expected_revision: 3 }));
    assert.equal(err.reason, reason, answer.error.reason);
    assert.equal(err.detail, detail, answer.error.reason);
  }
  fx.state.resumeResult = { ok: false, error: { code: 'X', reason: 'work_not_paused' } };
  const notPaused = await refusal(fx.h['chat.resume'](PHONE, { session_id: 's1', work_id: 'w1', expected_revision: 4 }));
  assert.equal(notPaused.detail, 'not_pausable');
  delete fx.backend.runtimeApplicationService;
  const noRuntime = await refusal(fx.h['chat.pause'](PHONE, { session_id: 's1', work_id: 'w1', expected_revision: 3 }));
  assert.equal(noRuntime.reason, 'not_reachable');
});

test('R5.2: pause and resume find a run older than the newest 100, and still refuse another chat\'s run', async () => {
  const fx = setup();
  fx.sessions.set('s2', { id: 's2', title: 'Two', run_mode: 'ask' });
  const finished = Array.from({ length: 120 }, (_, i) => ({ work_id: `w_done_${i}`, session_id: 's1', revision: 1, status: 'completed' }));
  fx.state.work = [...finished, { work_id: 'w_old', session_id: 's1', revision: 5, status: 'paused' },
    { work_id: 'w_other', session_id: 's2', revision: 2, status: 'paused' }];
  assert.deepEqual(await fx.h['chat.resume'](PHONE, { session_id: 's1', work_id: 'w_old', expected_revision: 5 }), { status: 'resumed' });
  assert.deepEqual(fx.calls.resume[0], { work_id: 'w_old', expected_revision: 5 });
  assert.equal((await refusal(fx.h['chat.pause'](PHONE, { session_id: 's1', work_id: 'w_other', expected_revision: 2 }))).reason, 'not_found');
  assert.equal((await refusal(fx.h['chat.pause'](PHONE, { session_id: 's1', work_id: 'w_missing', expected_revision: 1 }))).reason, 'not_found');
  assert.equal(fx.calls.pause.length, 0);
  const service = fx.backend.runtimeApplicationService;
  service.getWork = () => ({ ok: false, error: { code: 'X', reason: 'runtime_unavailable' } });
  assert.equal((await refusal(fx.h['chat.pause'](PHONE, { session_id: 's1', work_id: 'w_old', expected_revision: 5 }))).reason, 'not_reachable');
  service.getWork = () => { throw new Error('store C:\\secret'); };
  assert.equal((await refusal(fx.h['chat.pause'](PHONE, { session_id: 's1', work_id: 'w_old', expected_revision: 5 }))).reason, 'not_reachable');
  service.getWork = () => ({ ok: true, work: { work_id: 'w_old', session_id: 's1' } });
  delete service.pause;
  assert.equal((await refusal(fx.h['chat.pause'](PHONE, { session_id: 's1', work_id: 'w_old', expected_revision: 5 }))).reason, 'not_reachable');
});

test('R5.2: a send carries the chat\'s stored per-tool switches as the desktop composer does', async () => {
  const { requestToolPreferences } = require('../../services/backend/backend-service-utils');
  const { surfaceFamilyForTool } = require('../../services/tools/tool-surface-families');
  const fx = setup();
  fx.sessions.set('s1', { ...fx.sessions.get('s1'), tool_category_overrides: { web: false, browser_use: true, bogus: 'yes' },
    tool_connection_overrides: { 'mcp:notes': false } });
  await fx.h['chat.send'](PHONE, { session_id: 's1', text: 'search it' });
  const payload = fx.calls.start[0];
  // Computer Use and the browser are desktop-only: a phone turn never offers them, even where the chat switched them on.
  assert.deepEqual(payload.toolPreferences, { families: { web: false, browser_use: false, computer_use: false }, connections: { 'mcp:notes': false } });
  // What the backend does with it: the chat's Web switch is honoured. With no preference named, it is not.
  const session = fx.sessions.get('s1');
  const viaPayload = requestToolPreferences(payload.toolPreferences, { session });
  const omitted = requestToolPreferences(undefined, { session });
  assert.ok(viaPayload.disabled_tools.some((name) => surfaceFamilyForTool(name) === 'web'));
  assert.ok(!omitted.disabled_tools.some((name) => surfaceFamilyForTool(name) === 'web'));
  assert.ok(viaPayload.disabled_tools.some((name) => surfaceFamilyForTool(name) === 'computer_use'), 'Computer Use stays off on a phone turn');
  assert.ok(viaPayload.disabled_tools.some((name) => surfaceFamilyForTool(name) === 'browser_use'), 'and so does the browser');
  // A chat that never set a switch sends empty maps; a value that is not a switch is dropped.
  fx.sessions.set('s1', { id: 's1', title: 'One', run_mode: 'ask' });
  await fx.h['chat.send'](PHONE, { session_id: 's1', text: 'again' });
  assert.deepEqual(fx.calls.start[1].toolPreferences, { families: { computer_use: false, browser_use: false }, connections: {} });
});

test('a run saved with the computer on is not resumed by a phone, also once the chat has it off (row 277)', async () => {
  const fx = setup();
  fx.state.work = [{ work_id: 'w1', session_id: 's1', revision: 3, status: 'paused' }];
  const resume = () => fx.h['chat.resume'](PHONE, { session_id: 's1', work_id: 'w1', expected_revision: 3 });
  for (const request of [{ toolPreferences: { disabled_tools: ['browser'] } }, {}]) {
    fx.state.saved = { kind: 'immediate_chat', request };
    assert.equal((await refusal(resume())).detail, 'computer_use');
  }
  assert.equal(fx.calls.resume.length, 0);
  fx.state.saved = { kind: 'command_proposal' };
  assert.deepEqual(await resume(), { status: 'resumed' });
});

test('R5.2 review: in a chat with Computer Use or the browser on, a phone cannot steer or resume; it can stop, pause and send', async () => {
  for (const family of ['computer_use', 'browser_use']) {
    const fx = setup();
    fx.sessions.set('s1', { ...fx.sessions.get('s1'), tool_category_overrides: { [family]: true } });
    fx.state.work = [{ work_id: 'w1', session_id: 's1', revision: 3, status: 'paused' }];
    const steer = await refusal(fx.h['chat.steer'](PHONE, { session_id: 's1', text: 'now click the button' }));
    assert.equal(`${steer.reason}/${steer.detail}`, 'desktop_only/computer_use', family);
    const resume = await refusal(fx.h['chat.resume'](PHONE, { session_id: 's1', work_id: 'w1', expected_revision: 3 }));
    assert.equal(`${resume.reason}/${resume.detail}`, 'desktop_only/computer_use', family);
    assert.equal(fx.steerCalls.length, 0);
    assert.equal(fx.calls.resume.length, 0);
    await fx.h['chat.pause'](PHONE, { session_id: 's1', work_id: 'w1', expected_revision: 3 });
    assert.equal(fx.calls.pause.length, 1);
    await fx.h['chat.send'](PHONE, { session_id: 's1', text: 'summarise instead' });
    assert.equal(fx.calls.start[0].toolPreferences.families[family], false);
    assert.deepEqual(fx.calls.startOptions[0], { remoteControl: true, remoteDevice: true });
    assert.deepEqual(fx.calls.logs.at(-1), {
      level: 'INFO',
      event: 'remote.chat.started',
      details: {
        sessionId: 's1',
        streamId: 'stream_1',
        turnId: 'turn_1',
        deviceId: PHONE.device_id,
        desktopOnlyFamiliesSuppressed: [family],
      },
    });
  }
});

test('a locked-down or unknown chat answers not_found for all five and touches nothing', async () => {
  const fx = setup();
  fx.state.liveTurn = { session_id: 'locked', stream_id: 'stream_l' };
  fx.state.work = [{ work_id: 'wl', session_id: 'locked', revision: 1 }];
  for (const sessionId of ['locked', 'nope']) {
    const ops = [
      ['chat.send', { session_id: sessionId, text: 'x' }],
      ['chat.steer', { session_id: sessionId, text: 'x' }],
      ['chat.stop', { session_id: sessionId }],
      ['chat.pause', { session_id: sessionId, work_id: 'wl', expected_revision: 1 }],
      ['chat.resume', { session_id: sessionId, work_id: 'wl', expected_revision: 1 }],
    ];
    for (const [op, params] of ops) {
      const err = await refusal(fx.h[op](PHONE, params));
      assert.equal(err.reason, 'not_found', `${op} ${sessionId}`);
    }
  }
  assert.equal(fx.calls.start.length + fx.calls.cancel.length + fx.calls.pause.length + fx.calls.resume.length
    + fx.calls.snapshot.length + fx.calls.work.length + fx.steerCalls.length + fx.assets.calls.length, 0);
});

test('row 257: a helper session answers not_found for all five like an unknown id and touches nothing', async () => {
  const fx = setup();
  fx.sessions.set('helper1', { id: 'helper1', title: 'H', run_mode: 'ask', session_type: 'helper',
    helper_meta: { schema_version: 1, helper_id: 'h1', parent_session_id: 's1', root_run_id: 'r1', depth: 1 } });
  fx.state.liveTurn = { session_id: 'helper1', stream_id: 'stream_h' };
  fx.state.work = [{ work_id: 'wh', session_id: 'helper1', revision: 1 }];
  const ops = (sessionId) => [
    ['chat.send', { session_id: sessionId, text: 'x' }],
    ['chat.steer', { session_id: sessionId, text: 'x' }],
    ['chat.stop', { session_id: sessionId }],
    ['chat.pause', { session_id: sessionId, work_id: 'wh', expected_revision: 1 }],
    ['chat.resume', { session_id: sessionId, work_id: 'wh', expected_revision: 1 }],
  ];
  for (const [op, params] of ops('helper1')) {
    const helperErr = await refusal(fx.h[op](PHONE, params));
    const unknownErr = await refusal(fx.h[op](PHONE, ops('nope').find(([name]) => name === op)[1]));
    assert.equal(helperErr.reason, 'not_found', op);
    assert.equal(`${helperErr.reason}/${helperErr.detail}`, `${unknownErr.reason}/${unknownErr.detail}`, `${op} reads like an unknown id`);
  }
  assert.equal(fx.calls.start.length + fx.calls.cancel.length + fx.calls.pause.length + fx.calls.resume.length
    + fx.calls.snapshot.length + fx.calls.work.length + fx.steerCalls.length + fx.assets.calls.length, 0);
  const ok = await fx.h['chat.send'](PHONE, { session_id: 's1', text: 'hello' });
  assert.ok(ok, 'the ordinary chat still accepts a send');
  assert.equal(fx.calls.start.length, 1);
});

// ---- edit and new reply (row 277, G7) ----

const FULL = { isFull: () => true, isChecked: () => true, demand: () => {} };
const IMAGE = { id: 'i1', kind: 'image', displayName: 'a.png', mimeType: 'image/png', sizeBytes: 9, width: 3, height: 2, assetPath: 'C:/a.png', sourceKind: 'capture' };
const you = (id, content, extra = {}) => ({ id, role: 'user', content, ...extra });
const jenny = (id, status = 'complete', extra = {}) => ({ id, role: 'assistant', content: 'reply', status, ...extra });
const plan = (state) => ({ id: `plan_${state}`, role: 'assistant', kind: 'plan_document', plan_document: { state } });

test('what is sent again is what Desktop would send, for every shape of chat', () => {
  const build = you('b', 'Build the accepted plan.');
  const chats = {
    plain: [you('u1', 'one'), jenny('a1')],
    twoTurns: [you('u1', 'one'), jenny('a1'), you('u2', 'two', { attachments: [IMAGE] }), jenny('a2')],
    steered: [you('u1', 'one'), you('s1', 'faster', { kind: 'steer' }), jenny('a1')],
    failed: [you('u1', 'one'), jenny('a1'), you('u2', 'two'), jenny('a2', 'error')],
    stopped: [you('u1', 'one'), jenny('a1', 'cancelled')],
    textFile: [you('u1', 'one', { attachments: [{ id: 't', kind: 'text' }] }), jenny('a1')],
    onlyPicture: [you('u1', '', { attachments: [IMAGE] }), jenny('a1')],
    nothing: [you('u1', ''), jenny('a1')],
    application: [you('u1', 'one', { application_turn: 'wake' }), jenny('a1')],
    noSource: [jenny('a1')],
    toolLast: [you('u1', 'one'), jenny('a1'), jenny('x', 'complete', { kind: 'tool_use' })],
    planFailed: [you('u1', 'plan it'), plan('approved_auto'), jenny('a1', 'error')],
    planAskFailed: [you('u1', 'plan it'), plan('approved'), jenny('a1', 'error')],
    buildRetried: [you('u1', 'plan it'), plan('approved_auto'), jenny('a1', 'error'), build, jenny('a2', 'error')],
    empty: [],
  };
  for (const [name, rows] of Object.entries(chats)) {
    const last = [...rows].reverse().find((row) => row.role === 'assistant');
    const failed = last && !['complete', undefined].includes(last.status);
    const target = failed ? last.id : getLatestReplyAssistantMessageId(rows);
    const desktop = resolveRegenerateRequest(target, rows, { allowErrorTarget: true });
    const mine = replayOfLatest(rows);
    assert.equal(Boolean(mine), desktop.allowed, name);
    if (!mine) continue;
    assert.deepEqual([mine.prompt, mine.messageId, mine.runMode, mine.images], [
      desktop.prompt, desktop.sourceMessageId, desktop.runModeOverride || '', desktop.replayImageAttachments,
    ], name);
    assert.equal(mine.failed, Boolean(failed), name);
  }
});

test('an earlier message the backend would not take is refused in a word, like a new one', async () => {
  const fx = setup();
  fx.state.rows = [you('u1', 'one', { attachments: [{ ...IMAGE, sizeBytes: 'nine' }] }), jenny('a1')];
  for (const [operation, params] of [['chat.edit', { message_id: 'u1', text: 'better' }], ['chat.regenerate', {}]]) {
    const error = await refusal(fx.h[operation](PHONE, { session_id: 's1', ...params }, { authority: FULL }));
    assert.deepEqual([error.reason, error.detail], ['not_reachable', 'backend'], operation);
  }
  assert.equal(fx.calls.edit.length, 0);
});

test('edit replaces a message of the person and sends it with its pictures; nothing else can be edited', async () => {
  const fx = setup();
  fx.state.rows = [you('u1', 'one', { attachments: [IMAGE] }), jenny('a1'), you('s1', 'x', { kind: 'steer' })];
  const reply = await fx.h['chat.edit'](PHONE, { session_id: 's1', message_id: 'u1', text: 'better' }, { authority: FULL });
  assert.equal(reply.stream_id, 'stream_2');
  assert.equal(fx.calls.edit.length, 1);
  assert.deepEqual([fx.calls.edit[0].prompt, fx.calls.edit[0].editedMessageId, fx.calls.edit[0].attachments.length], ['better', 'u1', 1]);
  for (const id of ['a1', 's1', 'nope']) {
    const error = await refusal(fx.h['chat.edit'](PHONE, { session_id: 's1', message_id: id, text: 'x' }, { authority: FULL }));
    assert.deepEqual([error.reason, error.detail], ['invalid_request', 'cannot_edit'], id);
  }
  assert.equal((await refusal(fx.h['chat.edit'](PHONE, { session_id: 'locked', message_id: 'u1', text: 'x' }, { authority: FULL }))).reason, 'not_found');
});

test('a new reply asks the same again; building an accepted plan in Auto needs the check that Auto needs', async () => {
  const fx = setup();
  fx.state.rows = [you('u1', 'one'), jenny('a1')];
  await fx.h['chat.regenerate'](PHONE, { session_id: 's1' }, { authority: FULL });
  assert.deepEqual([fx.calls.edit[0].prompt, fx.calls.edit[0].editedMessageId, fx.calls.edit[0].failureRetry], ['one', 'u1', false]);
  fx.state.rows = [you('u1', 'plan it'), plan('approved_auto'), jenny('a1', 'error')];
  const asked = [];
  await fx.h['chat.regenerate'](PHONE, { session_id: 's1' }, { authority: { ...FULL, demand: (what) => asked.push(what) } });
  assert.equal(asked.length, 1);
  assert.deepEqual([fx.calls.start[0].approvalMode, fx.calls.start[0].planMode], ['auto_run', false]);
  fx.state.rows = [];
  assert.equal((await refusal(fx.h['chat.regenerate'](PHONE, { session_id: 's1' }, { authority: FULL }))).detail, 'cannot_regenerate');
});

test('JB-731: a running or parked turn started with browser/computer stays desktop-only after the chat switch is turned off', async () => {
  const { createRemoteDecisionAdapter } = require('../../services/remote/remote-decision-adapter');
  const { buildExactApprovalPresentation } = require('../../services/backend/chat-stream-exact-approval');
  const fx = setup();
  // Chat switches are OFF now, but the running work was started with browser enabled.
  fx.sessions.set('s1', { ...fx.sessions.get('s1'), tool_category_overrides: { browser_use: false, computer_use: false } });
  fx.state.saved = { kind: 'immediate_chat', request: { toolPreferences: { disabled_tools: ['computer'] } } };
  fx.state.work = [{ work_id: 'w_live', session_id: 's1', status: 'running', revision: 1 }];
  const steerErr = await refusal(fx.h['chat.steer'](PHONE, { session_id: 's1', text: 'keep going' }));
  assert.equal(`${steerErr.reason}/${steerErr.detail}`, 'desktop_only/computer_use');
  // Also enforced on live approvals and parked approvals for a turn saved with PC tools.
  const exact = buildExactApprovalPresentation('run_command', { command: 'ls' });
  fx.backend.pendingToolApprovals = new Map([['ap1', {
    approvalId: 'ap1', streamId: 'st1', sessionId: 's1', callId: 'c1', toolName: 'run_command',
    toolInput: { command: 'ls' }, summary: 'Run ls', exactApproval: exact, exactApprovalSha256: exact.sha256,
  }]]);
  fx.backend.pendingUserQuestions = new Map();
  fx.backend.approveToolCall = () => true;
  fx.backend.denyToolCall = () => true;
  fx.backend.listParkedApprovals = () => ({ ok: true, parked: [{
    parked_id: 'pk1', kind: 'tool_approval', status: 'parked', session_id: 's1', work_id: 'w_live', call_id: 'pc1',
    tool_name: 'run_command', preview: 'Run ls', parked_at: 1, expires_at: 9e12,
    exact_approval: { schema_version: 1, fields: [{ name: 'command', text: 'ls' }], bytes: 2, sha256: 'b'.repeat(64) },
  }] });
  fx.backend.answerParkedApproval = async () => ({ ok: true, status: 'denied' });
  const decisions = createRemoteDecisionAdapter({ backendService: fx.backend, sessionAccess: createSessionAccess({ backendService: fx.backend }) });
  const pending = decisions.listPending('s1');
  assert.equal(pending.approvals[0].can_allow, false);
  assert.equal(pending.parked[0].can_allow, false);
  const liveErr = await refusal(decisions.handlers['approval.resolve'](PHONE, {
    session_id: 's1', stream_id: 'st1', approval_id: 'ap1', call_id: 'c1', decision_revision: pending.approvals[0].decision_revision,
    input_digest: pending.approvals[0].input_digest, decision: 'approve_once',
  }));
  assert.equal(`${liveErr.reason}/${liveErr.detail}`, 'desktop_only/computer_use');
  const parkedErr = await refusal(decisions.handlers['parked.resolve'](PHONE, {
    parked_id: 'pk1', call_id: 'pc1', input_digest: 'b'.repeat(64), decision: 'approve_once',
  }));
  assert.equal(`${parkedErr.reason}/${parkedErr.detail}`, 'desktop_only/computer_use');
  // Deny still works from a standard phone.
  assert.equal((await decisions.handlers['parked.resolve'](PHONE, {
    parked_id: 'pk1', call_id: 'pc1', input_digest: 'b'.repeat(64), decision: 'deny',
  })).resolved, true);
});
