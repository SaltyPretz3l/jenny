// new-test-file: a new surface (the failed-hook line); the projector and row-renderer test files are over the
// 600-line cap.
const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizeChatMessages } = require('../renderer/chat/chat-message-utils');
const { createTurnRowRenderUtils } = require('../renderer/chat/renderer-turn-row-render-utils');
const { projectTurnTree } = require('../shared/renderer-turn-tree-projector');
const reducer = require('../renderer/chat/renderer-turn-reducer');
const { createHarness } = require('./helpers/renderer-stream-handler-buffering-harness');

const SESSION = 'session-1';
const STREAM = 'stream_a';
const ID = `hook_notice_${STREAM}`;

const failure = (extra = {}) => ({ hook_id: 'format', event: 'post_tool', code: 'exit_code', count: 1, ...extra });

function noticeMessage(failures, overrides = {}) {
  return {
    id: ID, role: 'system', kind: 'system_notice', system_notice_kind: 'project_hook_notice',
    turn_id: STREAM, content: '', status: 'complete', project_hook_notice: { failures }, ...overrides,
  };
}

function render(failures) {
  const escapeHtml = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const { buildSystemNoticeRowMarkup } = createTurnRowRenderUtils({ MESSAGE_STATUS: {}, escapeHtml, renderMarkdown: escapeHtml });
  return buildSystemNoticeRowMarkup({ row_id: 'row:hook', turn_id: STREAM, kind: 'system_notice', primary_message_id: ID,
    payload: { subkind: 'project_hook_notice', project_hook_notice: { failures } } }, [], {});
}

function payload(overrides = {}) {
  return { type: 'project_hook_notice', streamId: STREAM, sessionId: SESSION, turnId: STREAM,
    message: noticeMessage([failure()]), ...overrides };
}

test('the saved row renders one line', () => {
  const result = projectTurnTree({ messages: normalizeChatMessages([
    { id: 'user_stream_a', role: 'user', content: 'go' },
    { id: 'assistant_stream_a', role: 'assistant', content: 'Done', streamId: STREAM },
    noticeMessage([failure()]),
  ]) });
  assert.equal(result.turns.length, 1);
  const events = result.turns[0].events;
  const notices = events.filter((event) => event.kind === 'system_notice');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].payload.subkind, 'project_hook_notice');
  assert.equal(events.at(-1), notices[0], 'after the reply text');
  const markup = render(notices[0].payload.project_hook_notice.failures);
  assert.equal(markup,
    '<div class="chat-system-notice chat-job-receipt">Your hook “format” failed in this reply: it ended with an error.</div>');
});

test('each shape of failure reads as its own sentence, several joined in one line', () => {
  assert.match(render([failure({ count: 3, code: 'total_timeout' })]), />Your hook “format” failed 3 times in this reply: it took too long\.</);
  assert.match(render([failure({ code: 'needs_review', count: 2, event: 'turn_end' })]),
    />Your hook “format” did not run: it needs review in Settings › Permissions\.</);
  assert.match(render([failure({ event: 'turn_end' })]),
    />Your hook “format” failed when the last reply ended: it ended with an error\.</);
  const reasons = {
    timeout: 'it took too long', bad_answer: 'its answer was not one Jenny understands',
    output_too_large: 'its answer was not one Jenny understands', not_found: 'its program was not found',
    unlisted_file: 'it names a file that is not in its files list',
    spawn_failed: 'it could not start', constructor: 'it could not start',
  };
  for (const [code, reason] of Object.entries(reasons)) assert.ok(render([failure({ code })]).includes(`: ${reason}.`), code);
  const two = render([failure(), failure({ hook_id: 'notify', code: 'timeout' })]);
  assert.equal(two.match(/chat-system-notice/g).length, 1);
  assert.match(two, /with an error\. Your hook “notify” failed/);
  assert.equal(render([]), '');
  assert.equal(render([null, { count: 2 }]), '');
});

test('markup in a hook id is escaped', () => {
  const markup = render([failure({ hook_id: '<img src=x onerror=1>' })]);
  assert.doesNotMatch(markup, /<img/);
  assert.match(markup, /&lt;img/);
});

test('the live payload builds the event id the saved turn stamps', () => {
  const event = reducer.buildTurnEventFromStreamPayload(payload(), { turn_id: STREAM, ordinal: 3, message_index: 3 });
  assert.equal(event.kind, 'system_notice');
  assert.equal(event.event_id, `${STREAM}:project_hook_notice:${ID}`);
  assert.equal(event.primary_message_id, ID);
  assert.equal(event.payload.subkind, 'project_hook_notice');
  const many = Array.from({ length: 10 }, () => failure());
  const bounded = reducer.buildTurnEventFromStreamPayload(payload({ message: noticeMessage(many) }), { turn_id: STREAM });
  assert.equal(bounded.payload.project_hook_notice.failures.length, 8);
  for (const message of [null, noticeMessage(null), { ...noticeMessage([]), id: '' }]) {
    assert.equal(reducer.buildTurnEventFromStreamPayload(payload({ message }), { turn_id: STREAM }), null);
  }
});

async function openReply(t) {
  const harness = createHarness();
  t.after(() => harness.restore());
  harness.state.ui.chatTimelineRowModelBySession = new Map([[SESSION, true]]);
  await harness.emit({ type: 'started', sessionId: SESSION, streamId: STREAM });
  await harness.emit({ type: 'delta', sessionId: SESSION, streamId: STREAM, content: 'All done.', aggregate: 'All done.' });
  return harness;
}

test('the live line follows the reply text once, and the terminal keeps one reply and one line', async (t) => {
  const harness = await openReply(t);
  await harness.emit(payload());
  await harness.emit(payload());
  const rows = harness.state.ui.chatTimelineLiveStateBySession.get(SESSION).turns_by_id[STREAM].rows;
  assert.equal(rows.filter((row) => row.kind === 'system_notice').length, 1);
  assert.ok(rows.findIndex((row) => row.kind === 'system_notice') > rows.findIndex((row) => row.kind === 'assistant_text'));
  await harness.emit({ type: 'complete', sessionId: SESSION, streamId: STREAM, content: 'All done.' });
  const messages = harness.state.messagesBySession.get(SESSION);
  assert.deepEqual(messages.filter((entry) => entry.role === 'assistant').map((entry) => entry.content), ['All done.']);
  assert.equal(messages.filter((entry) => entry.id === ID).length, 1);
  assert.equal(messages.at(-1).id, ID, 'after the last text');
  const live = harness.state.ui.chatTimelineLiveStateBySession.get(SESSION);
  const settled = live.reconciled_rows_by_turn_id[STREAM].rows.map((row) => row.kind);
  assert.equal(settled.filter((kind) => kind === 'system_notice').length, 1, settled.join(','));
  assert.ok(settled.indexOf('system_notice') > settled.indexOf('assistant_text'), settled.join(','));
});
