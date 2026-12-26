'use strict';

// Non-vacuous end-to-end pins for the ask_user settled receipt: the metadata
// travels through the REAL persistence/projection normalizers instead of being
// hand-stamped onto payloads (the vacuous-green shape that hid the original
// "receipt never renders in production" defect), plus name-parity pins for the
// browser-global fallback the Node test runner can never exercise via require.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const { normalizePersistedToolResultMetadata } = require('../services/backend/tool-result-diff-metadata');
const messageUtils = require('../shared/renderer-turn-tree-projector-message-utils');
const { projectTurnRows } = require('../renderer/chat/renderer-stream-rehydrate');
const { createTurnRowRenderUtils } = require('../renderer/chat/renderer-turn-row-render-utils');

const REAL_TOOL_METADATA = Object.freeze({
  result_kind: 'user_questions_answered',
  answers: [
    { id: 'single', value: 'Alpha' },
    { id: 'multi', value: ['One', 'Two'], other: 'custom note' },
  ],
});

function makeRenderUtils() {
  return createTurnRowRenderUtils({
    renderToolCallBlock() { return '<div class="settled-tool-row"></div>'; },
    renderMarkdown(value) { return String(value || ''); },
    getFeatureFlags() { return {}; },
    MESSAGE_STATUS: { STREAMING: 'streaming' },
  });
}

test('persisted tool_result metadata keeps ask_user result_kind and bounded answers', () => {
  const persisted = normalizePersistedToolResultMetadata(REAL_TOOL_METADATA);
  assert.ok(persisted, 'whitelist must not drop ask_user result metadata');
  assert.equal(persisted.result_kind, 'user_questions_answered');
  assert.deepEqual(persisted.answers, REAL_TOOL_METADATA.answers);

  const declined = normalizePersistedToolResultMetadata({ result_kind: 'user_questions_declined' });
  assert.equal(declined.result_kind, 'user_questions_declined');

  const hostile = normalizePersistedToolResultMetadata({
    result_kind: 'user_questions_answered',
    answers: [{ id: 'x'.repeat(500), value: 'y'.repeat(2000) }, 'garbage', null],
  });
  assert.equal(hostile.answers.length, 1);
  assert.equal(hostile.answers[0].id.length, 120);
  assert.equal(hostile.answers[0].value.length, 500);
});

test('message-derived projection metadata keeps ask_user result_kind and answers', () => {
  const cloned = messageUtils.cloneSubagentReportMetadata(REAL_TOOL_METADATA);
  assert.ok(cloned, 'message-derived clone must not drop ask_user result metadata');
  assert.equal(cloned.result_kind, 'user_questions_answered');
  assert.deepEqual(cloned.answers, REAL_TOOL_METADATA.answers);
  assert.notEqual(cloned.answers, REAL_TOOL_METADATA.answers);
  assert.equal(messageUtils.cloneSubagentReportMetadata({ result_kind: 'something_else' }), null);
});

test('a composer note beside the picks survives the persisted normalizer and the message-derived clone', () => {
  const withNote = { ...REAL_TOOL_METADATA, note: `  Also check Windows.${'x'.repeat(2100)}  ` };
  const persisted = normalizePersistedToolResultMetadata(withNote);
  assert.equal(persisted.note.length, 2000);
  assert.ok(persisted.note.startsWith('Also check Windows.'));
  assert.deepEqual(persisted.answers, REAL_TOOL_METADATA.answers);
  const cloned = messageUtils.cloneSubagentReportMetadata(withNote);
  assert.equal(cloned.note, persisted.note);
  assert.deepEqual(cloned.answers, REAL_TOOL_METADATA.answers);

  for (const blank of ['   ', '', 7, null]) {
    assert.equal('note' in normalizePersistedToolResultMetadata({ ...REAL_TOOL_METADATA, note: blank }), false);
    assert.equal('note' in messageUtils.cloneSubagentReportMetadata({ ...REAL_TOOL_METADATA, note: blank }), false);
  }
  // A declined result has no note to keep.
  const declined = { result_kind: 'user_questions_declined', note: 'stray' };
  assert.equal('note' in normalizePersistedToolResultMetadata(declined), false);
  assert.equal('note' in messageUtils.cloneSubagentReportMetadata(declined), false);
});

test('hydration-shaped events render the settled receipt end-to-end through the real whitelist', () => {
  const metadata = normalizePersistedToolResultMetadata(REAL_TOOL_METADATA);
  const rows = projectTurnRows([
    {
      event_id: 't:tool_use:0', turn_id: 't', kind: 'tool_use',
      primary_message_id: 'tool_use_c1', source_message_ids: ['tool_use_c1'],
      sort_key: [0, 0, 40], tool_call_id: 'c1', status: 'running',
      payload: { tool_name: 'ask_user', input: { questions: [] }, summary: 'Ask user' },
    },
    {
      event_id: 't:user_questions_requested:0', turn_id: 't', kind: 'user_questions_requested',
      primary_message_id: 'tool_use_c1', source_message_ids: ['tool_use_c1'],
      sort_key: [0, 1, 45], tool_call_id: 'c1', status: 'pending_user_input',
      payload: {
        tool_name: 'ask_user', question_ref: 'ref-1',
        questions: [
          { id: 'single', prompt: 'Pick one', options: ['Alpha'], multi_select: false, allow_other: false },
          { id: 'multi', prompt: 'Pick many', options: ['One', 'Two'], multi_select: true, allow_other: true },
        ],
      },
    },
    {
      event_id: 't:tool_result:0', turn_id: 't', kind: 'tool_result',
      primary_message_id: 'tool_use_c1', tool_result_message_id: 'tool_result_c1',
      source_message_ids: ['tool_use_c1', 'tool_result_c1'],
      sort_key: [1, 0, 50], tool_call_id: 'c1', status: 'completed',
      payload: { tool_name: 'ask_user', output_text: 'Q: ...', is_error: false, metadata },
    },
  ]);
  const row = rows.find((candidate) => candidate.kind === 'tool_call');
  assert.equal(row.payload.user_questions_result_kind, 'user_questions_answered');

  const message = {
    id: 'tool_use_c1', role: 'assistant', kind: 'tool_use', status: 'complete',
    tool_call: { call_id: 'c1', tool_name: 'ask_user', status: 'completed' },
  };
  const html = makeRenderUtils().buildToolCallRowMarkup(row, [message], { messageById: new Map([[message.id, message]]) });
  assert.match(html, /user-questions-receipt/);
  assert.match(html, /Alpha/);
  assert.match(html, /One, Two, Other: custom note/);
  assert.doesNotMatch(html, /user-questions-block|tool-call-row/);
});

test('settled receipt renders when questions survive only on the persisted tool_call', () => {
  const message = {
    id: 'tool_use_c1', role: 'assistant', kind: 'tool_use', status: 'complete',
    tool_call: {
      call_id: 'c1', tool_name: 'ask_user', status: 'completed',
      user_questions: [{ id: 'single', prompt: 'Pick one', options: ['Alpha'], multi_select: false, allow_other: false }],
    },
  };
  const row = {
    row_id: 'r1', turn_id: 't', kind: 'tool_call', primary_message_id: message.id, tool_call_id: 'c1',
    payload: {
      tool_call_id: 'c1', tool_name: 'ask_user', state: 'completed',
      user_questions_result_kind: 'user_questions_answered',
      user_questions_answers: [{ id: 'single', value: 'Alpha' }],
    },
  };
  const html = makeRenderUtils().buildToolCallRowMarkup(row, [message], { messageById: new Map([[message.id, message]]) });
  assert.match(html, /user-questions-receipt/);
  assert.match(html, /Pick one/);
});

// Gate sitting 2026-11-14 (G2): the live user_questions_requested event is never saved, and the
// saved tool_call carries no user_questions, so after the turn settled (and on every reload) the
// receipt fell back to a generic "Ask User · Success" row. The saved tool_use input still holds the
// questions the model asked; the receipt reads them from there.
test('settled receipt renders from the saved tool_use input when no questions event was kept', () => {
  const asked = [
    { id: 'roast', prompt: 'Which roast should the menu lead with?', options: ['Light', 'Medium', 'Dark'], allow_other: true },
    { id: 'tone', prompt: 'What tone should the about page take?', options: ['Warm', 'Plain'], allow_other: true },
  ];
  const rows = projectTurnRows([
    {
      event_id: 't:tool_use:0', turn_id: 't', kind: 'tool_use',
      primary_message_id: 'tool_use_c1', source_message_ids: ['tool_use_c1'],
      sort_key: [0, 0, 40], tool_call_id: 'c1', status: 'running',
      payload: { tool_name: 'ask_user', input: { questions: asked }, summary: 'Ask user' },
    },
    {
      event_id: 't:tool_result:0', turn_id: 't', kind: 'tool_result',
      primary_message_id: 'tool_use_c1', tool_result_message_id: 'tool_result_c1',
      source_message_ids: ['tool_use_c1', 'tool_result_c1'],
      sort_key: [1, 0, 50], tool_call_id: 'c1', status: 'completed',
      payload: {
        tool_name: 'ask_user', output_text: 'Q: ...', is_error: false,
        metadata: normalizePersistedToolResultMetadata({ result_kind: 'user_questions_answered', answers: [{ id: 'roast', value: 'Medium' }] }),
      },
    },
  ]);
  const row = rows.find((candidate) => candidate.kind === 'tool_call');
  const message = {
    id: 'tool_use_c1', role: 'assistant', kind: 'tool_use', status: 'complete',
    tool_call: { call_id: 'c1', tool_name: 'ask_user', status: 'running', input_json: JSON.stringify({ questions: asked }) },
  };
  const html = makeRenderUtils().buildToolCallRowMarkup(row, [message], { messageById: new Map([[message.id, message]]) });
  assert.match(html, /user-questions-receipt/);
  assert.match(html, /Which roast should the menu lead with\?/);
  assert.match(html, /Medium/);

  const skipped = { ...row, payload: { ...row.payload, user_questions_result_kind: 'user_questions_declined', user_questions_answers: undefined } };
  const bare = { ...message, tool_call: { call_id: 'c1', tool_name: 'ask_user', status: 'running', input_json: JSON.stringify({ questions: asked }) } };
  const skippedPayload = { ...skipped.payload, input: {} };
  const html2 = makeRenderUtils().buildToolCallRowMarkup({ ...skipped, payload: skippedPayload }, [bare], { messageById: new Map([[bare.id, bare]]) });
  assert.match(html2, /You skipped Jenny/, 'input_json on the saved tool_call is the last fallback');
});

test('late persisted ask_user call owns its earlier execution before the answer', () => {
  // Actual canonical-primary order when a provider emits execution without a
  // call announcement: finalization backfills tool_use from the saved message.
  const events = [
    ['tool_executing', 'tool_use_c1', { tool_name: 'ask_user' }],
    ['tool_result', 'tool_result_c1', {
      tool_name: 'ask_user', output_text: 'Q: Pick one\nA: Alpha',
      metadata: normalizePersistedToolResultMetadata(REAL_TOOL_METADATA),
    }],
    ['assistant_text_segment', 'assistant_final', { text: 'Alpha', assistant_phase: 'final_answer' }],
    ['tool_use', 'tool_use_c1', { tool_name: 'ask_user', input: { questions: [] } }],
  ].map(([kind, messageId, payload], index) => ({
    event_id: `t:${kind}`, event_seq: index, turn_id: 't', kind,
    primary_message_id: messageId, source_message_ids: [messageId],
    sort_key: [index, 0, 0],
    tool_call_id: kind === 'assistant_text_segment' ? '' : 'c1', payload,
  }));
  const rows = projectTurnRows(events);
  assert.deepEqual(rows.map(row => row.kind), ['tool_call', 'tool_result', 'assistant_text']);
  const call = rows[0];
  assert.equal(call.tool_call_id, 'c1');
  assert.equal(call.payload.state, 'completed');
  assert.equal(call.payload.user_questions_result_kind, 'user_questions_answered');
  assert.ok(call.source_events.includes('t:tool_executing'));
  assert.ok(call.source_events.includes('t:tool_use'));
  assert.deepEqual([...new Set(rows.flatMap(row => row.source_events))].sort(), events.map(event => event.event_id).sort());
  assert.deepEqual(events.map(event => event.kind), [
    'tool_executing', 'tool_result', 'assistant_text_segment', 'tool_use',
  ], 'projection must not rewrite the canonical record');
});

test('a persisted stale demotion outranks the projector pending state on full re-render', () => {
  // Client-side liveness demotion never produces a tool_result event, so the
  // projector keeps deriving state='pending_user_input' from the unsettled
  // events. The persisted stale mark must still win, or a scroll recycle /
  // resize re-render resurrects the interactive dead card.
  const message = {
    id: 'tool_use_c1', role: 'assistant', kind: 'tool_use', status: 'complete',
    user_questions_result_kind: 'user_questions_stale',
    user_questions_stale: true,
    tool_call: {
      call_id: 'c1', tool_name: 'ask_user', status: 'completed',
      question_ref: 'ref-1',
      user_questions: [{ id: 'single', prompt: 'Pick one', options: ['Alpha'], multi_select: false, allow_other: false }],
      user_questions_result_kind: 'user_questions_stale',
      user_questions_stale: true,
    },
  };
  const row = {
    row_id: 'r1', turn_id: 't', kind: 'tool_call', primary_message_id: message.id, tool_call_id: 'c1',
    payload: {
      tool_call_id: 'c1', tool_name: 'ask_user', state: 'pending_user_input', question_ref: 'ref-1',
      user_questions: [{ id: 'single', prompt: 'Pick one', options: ['Alpha'], multi_select: false, allow_other: false }],
    },
  };
  const html = makeRenderUtils().buildToolCallRowMarkup(row, [message], { messageById: new Map([[message.id, message]]) });
  assert.match(html, /user-questions-receipt/);
  assert.match(html, /These questions are no longer active/);
  assert.doesNotMatch(html, /user-questions-submit-btn|user-questions-block"/);
});

async function assertExpiredQuestionPersists(t, omitAccessors = false) {
  const dom = new JSDOM('<!doctype html><body><div id="chatView"><div id="chatTimeline"><div class="user-questions-block" data-question-ref="ref-1" data-tool-call-id="c1"></div></div></div></body>');
  const { window } = dom;
  const reads = [], writes = [], checks = [];
  const messages = [{ id: 'tool_use_c1', kind: 'tool_use', tool_call: {
    call_id: 'c1', tool_name: 'ask_user', status: 'pending_user_input', question_ref: 'ref-1',
  } }];
  window.jennyShell = { chat: { hasPendingUserQuestions: async (ref) => { checks.push(ref); return false; } } };
  const transcriptFactory = require('../renderer/chat/renderer-chat-event-transcript-bindings');
  const context = {
    window, document: window.document, AbortController: window.AbortController,
    rendererChatEventTranscriptBindings: { createTranscriptEventBindings(deps) {
      const forwarded = { ...deps };
      if (omitAccessors) { delete forwarded.getSessionMessages; delete forwarded.setSessionMessages; }
      return transcriptFactory.createTranscriptEventBindings(forwarded);
    } },
    rendererChatEventSettingsBindings: { createSettingsEventBindings: () => ({}) },
    rendererChatEventInteractiveBindings: { bindInteractiveComposerEvents() {} },
    rendererAsyncFence: require('../renderer/shared/async-fence'),
    rendererEnterKeydownUtils: require('../renderer/chat/renderer-enter-keydown-utils'),
    rendererChatCtrlWheelGate: require('../renderer/chat/renderer-chat-ctrl-wheel-gate'),
  };
  context.rendererChatWayfinderUtils = require('../renderer/chat/renderer-chat-wayfinder-utils');
  // renderer-chat-event-utils.js resolves its split siblings from the same browser-shaped context.
  for (const sibling of ['renderer-chat-tool-row-toggles.js', 'renderer-chat-shell-subscriptions.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'chat', sibling), 'utf8'), context);
  }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer/chat/renderer-chat-event-utils.js'), 'utf8'), context);
  const callbacks = new Proxy({
    getSessionMessages: (id) => { reads.push(id); return messages; },
    setSessionMessages: (...args) => writes.push(args),
  }, { get: (target, key) => key in target ? target[key] : () => {} });
  const bindings = context.rendererChatEventUtils.createChatEventBindings({
    state: { currentSessionId: 'session-a', ui: { activeView: 'chat' } },
    sessionContext: { paneId: 1, getSessionId: () => 'session-a' },
    constants: { TOAST_SOURCE: {}, ACTIVITY_SCOPE: {} }, callbacks, controllers: {},
    dom: { chatView: window.document.getElementById('chatView'), chatTimeline: window.document.getElementById('chatTimeline') },
  });
  t.after(() => { bindings.dispose(); window.close(); });
  bindings.bind();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(checks, ['ref-1']);
  assert.deepEqual(reads, ['session-a'], 'expired questions must read the bound session messages');
  assert.equal(writes.length, 1, 'expired questions must persist their stale marker');
  const [sessionId, settled, cacheKey] = writes[0];
  assert.equal(sessionId, 'session-a');
  assert.equal(cacheKey, 'session_session-a');
  assert.equal(settled[0].id, 'tool_use_c1');
  assert.equal(settled[0].user_questions_stale, true);
  assert.equal(settled[0].user_questions_result_kind, 'user_questions_stale');
  assert.equal(settled[0].tool_call.status, 'completed');
  assert.equal(settled[0].tool_call.user_questions_stale, true);
  assert.equal(messages[0].tool_call.status, 'pending_user_input');
}

test('production wiring persists an expired question through the session-message accessors', async (t) => {
  await assertExpiredQuestionPersists(t);
  await assert.rejects(() => assertExpiredQuestionPersists(t, true), {
    code: 'ERR_ASSERTION', message: /expired questions must read the bound session messages/,
  });
});

test('stream tool handlers register the browser global name the bindings fall back to', (t) => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'chat', 'renderer-stream-handler-tools.js'), 'utf8');
  const sandbox = {};
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox);
  assert.equal(typeof sandbox.rendererStreamHandlerTools, 'object');
  assert.equal(typeof sandbox.rendererStreamHandlerTools.markUserQuestionsStale, 'function');

  // Browser shape: the tools module's global is what the transcript bindings hand to the
  // user-questions actions. Record that hand-off; a retired-name decoy must not be picked up.
  const actionsModule = require('../renderer/chat/renderer-user-questions-actions');
  const transcriptBindings = require('../renderer/chat/renderer-chat-event-transcript-bindings');
  const { window } = new JSDOM('<!doctype html><body><div id="chatTimeline"></div></body>');
  const realCreate = actionsModule.createUserQuestionsActions;
  const hadTools = Object.prototype.hasOwnProperty.call(globalThis, 'rendererStreamHandlerTools');
  const previousTools = globalThis.rendererStreamHandlerTools;
  const received = [];
  actionsModule.createUserQuestionsActions = (deps) => { received.push(deps.streamToolHandlers); return realCreate(deps); };
  globalThis.rendererStreamHandlerTools = sandbox.rendererStreamHandlerTools;
  globalThis.rendererStreamToolHandlers = { decoy: true };
  t.after(() => {
    actionsModule.createUserQuestionsActions = realCreate;
    if (hadTools) globalThis.rendererStreamHandlerTools = previousTools; else delete globalThis.rendererStreamHandlerTools;
    delete globalThis.rendererStreamToolHandlers;
    window.close();
  });
  const bindings = transcriptBindings.createTranscriptEventBindings({
    chatTimeline: window.document.getElementById('chatTimeline'),
    state: { currentSessionId: 'session-a', ui: {} },
    appendClientLog() {},
  });
  t.after(() => bindings.dispose?.());

  assert.equal(received.length, 1);
  assert.equal(received[0], sandbox.rendererStreamHandlerTools, 'bindings read the global the tools module registers');
});

// Live gates 2026-12-22: a model that sends no question ids had its answers stored under main's q1, q2, and every one read "Skipped".
test('a question the model sent without an id keeps the id main stored its answer under', async () => {
  const askUser = require('../services/tools/builtin/ask-user-tool');
  const { normalizeQuestions } = require('../renderer/chat/renderer-user-questions-block');
  const asked = [undefined, 'pick', 'pick', undefined]
    .map((id, index) => ({ ...(id ? { id } : {}), prompt: `Question ${index}?`, options: ['Yes', 'No'] }));
  const pendingUserQuestions = new Map();
  const abort = new AbortController();
  const waiting = askUser.execute({ questions: asked }, { sessionId: 's1', streamId: 'st1', callId: 'c1', abortSignal: abort.signal,
    backendService: { pendingUserQuestions, emit() {} } });
  const [pending] = pendingUserQuestions.values();
  abort.abort();
  await waiting;
  const ids = (questions) => questions.map((question) => question.id);
  assert.deepEqual(ids(normalizeQuestions(asked)), ids(pending.questions));
  assert.deepEqual(ids(normalizeQuestions(asked)), ['q1', 'pick', 'pick_2', 'q4']);
});
