// new-test-file: a new surface (the saved background-job receipt row); both existing projector and row-renderer
// test files are already over the 600-line cap.
const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizeChatMessages } = require('../renderer/chat/chat-message-utils');
const { createTurnRowRenderUtils } = require('../renderer/chat/renderer-turn-row-render-utils');
const { projectTurnTree } = require('../shared/renderer-turn-tree-projector');
const reducer = require('../renderer/chat/renderer-turn-reducer');
const { createHarness } = require('./helpers/renderer-stream-handler-buffering-harness');

const JOB = '3c7602e7737b';

function receiptMessage(jobs, overrides = {}) {
  return {
    id: `job_notice_stream_a_${JOB}`, role: 'system', kind: 'system_notice', system_notice_kind: 'background_job_notice',
    turn_id: 'stream_a', content: '', status: 'complete', background_job_notice: { jobs }, ...overrides,
  };
}

function project(messages) {
  return projectTurnTree({ messages: normalizeChatMessages(messages) });
}

function renderer() {
  const escapeHtml = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return createTurnRowRenderUtils({ MESSAGE_STATUS: {}, escapeHtml, renderMarkdown: escapeHtml });
}

function noticeRow(jobs) {
  return { row_id: 'row:job', turn_id: 'stream_a', kind: 'system_notice', primary_message_id: 'job_notice',
    payload: { subkind: 'background_job_notice', background_job_notice: { jobs } } };
}

test('a saved receipt joins its turn as one background_job_notice notice, bounded to eight jobs of 120 characters', () => {
  const many = Array.from({ length: 10 }, (_unused, index) => ({
    job_id: `00000000000${index.toString(16)}`, state: 'failed', exit_code: 1, command: 'c'.repeat(300),
  }));
  const result = project([
    { id: 'user_stream_a', role: 'user', content: 'run the tests' },
    { id: 'assistant_stream_a', role: 'assistant', content: 'On it', streamId: 'stream_a' },
    receiptMessage(many),
    { id: 'assistant_stream_a_2', role: 'assistant', content: 'Done', streamId: 'stream_a' },
  ]);
  assert.equal(result.turns.length, 1);
  const notices = result.turns[0].events.filter((event) => event.kind === 'system_notice');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].payload.subkind, 'background_job_notice');
  assert.equal(notices[0].primary_message_id, `job_notice_stream_a_${JOB}`);
  assert.equal(notices[0].payload.background_job_notice.jobs.length, 8);
  assert.equal(notices[0].payload.background_job_notice.jobs[0].command.length, 120);
  assert.equal(result.turns[0].primary_assistant_message_id, 'assistant_stream_a', 'the receipt is not the answer');
});

test('a system row that is not a background-job receipt keeps projecting as an unknown role', () => {
  const result = project([
    { id: 'user_stream_a', role: 'user', content: 'hi' },
    { id: 'other_notice', role: 'system', kind: 'system_notice', system_notice_kind: 'something_else', turn_id: 'stream_a', content: '' },
  ]);
  const notice = result.turns[0].events.find((event) => event.kind === 'system_notice');
  assert.equal(notice.payload.subkind, 'unknown_role');
});

test('the receipt renders as one quiet line per notice, plural-safe, with no command text', () => {
  const { buildSystemNoticeRowMarkup } = renderer();
  const one = buildSystemNoticeRowMarkup(noticeRow([{ job_id: JOB, state: 'failed', exit_code: 1, command: 'npm test <b>' }]), [], {});
  assert.match(one, /Background job 3c7602e7737b finished \(exit 1\)/u);
  assert.doesNotMatch(one, /npm test|<b>/u);
  assert.match(buildSystemNoticeRowMarkup(noticeRow([{ job_id: JOB, state: 'completed', exit_code: null }]), [], {}),
    /Background job 3c7602e7737b finished</u);
  assert.match(buildSystemNoticeRowMarkup(noticeRow([{ job_id: JOB, state: 'stopped', exit_code: null }]), [], {}),
    /Background job 3c7602e7737b stopped/u);
  const several = buildSystemNoticeRowMarkup(noticeRow([
    { job_id: JOB, state: 'failed', exit_code: 1 }, { job_id: 'aaaaaaaaaaaa', state: 'completed', exit_code: 0 },
  ]), [], {});
  assert.match(several, /2 background jobs finished/u);
  assert.equal(buildSystemNoticeRowMarkup(noticeRow([]), [], {}), '', 'a receipt with no jobs draws nothing');
});

const SESSION = 'session-1';
const STREAM = 'stream_a';

function receiptPayload(overrides = {}) {
  return {
    type: 'background_job_notice', streamId: STREAM, sessionId: SESSION, turnId: STREAM,
    message: receiptMessage([{ job_id: JOB, state: 'failed', exit_code: 1, command: 'npm test' }]), ...overrides,
  };
}

test('the live background_job_notice stream payload builds the same system_notice event the projector saves', () => {
  const event = reducer.buildTurnEventFromStreamPayload(receiptPayload(), { turn_id: STREAM, ordinal: 3, message_index: 3 });
  assert.equal(event.kind, 'system_notice');
  assert.equal(event.event_id, `${STREAM}:background_job_notice:job_notice_stream_a_${JOB}`);
  assert.equal(event.primary_message_id, `job_notice_stream_a_${JOB}`);
  assert.deepEqual(event.source_message_ids, [`job_notice_stream_a_${JOB}`]);
  assert.equal(event.payload.subkind, 'background_job_notice');
  assert.equal(event.payload.background_job_notice.jobs[0].job_id, JOB);
  const jobs = Array.from({ length: 10 }, (_unused, index) => ({ job_id: `job${index}`, state: 'completed', exit_code: 0 }));
  const many = reducer.buildTurnEventFromStreamPayload(
    receiptPayload({ message: receiptMessage(jobs) }), { turn_id: STREAM, ordinal: 4, message_index: 4 }
  );
  assert.equal(many.payload.background_job_notice.jobs.length, 8, 'bounded to eight jobs');
  assert.notEqual(many.payload.background_job_notice.jobs, jobs, 'a copy, not the stream payload array');
  for (const message of [null, receiptMessage(null), { ...receiptMessage([]), id: '' }]) {
    assert.equal(reducer.buildTurnEventFromStreamPayload(receiptPayload({ message }), { turn_id: STREAM }), null);
  }
});

test('the live receipt lands once in the open timeline after the step before it, and a duplicate adds nothing', async (t) => {
  const harness = createHarness();
  t.after(() => harness.restore());
  harness.state.ui.chatTimelineRowModelBySession = new Map([[SESSION, true]]);
  await harness.emit({ type: 'started', sessionId: SESSION, streamId: STREAM });
  await harness.emit({ type: 'tool_use', sessionId: SESSION, streamId: STREAM, callId: 'call-1', toolName: 'Read', status: 'running', summary: 'Read a.js' });
  await harness.emit({ type: 'tool_result', sessionId: SESSION, streamId: STREAM, callId: 'call-1', toolName: 'Read', content: 'ok', summary: 'Read a.js' });
  await harness.emit(receiptPayload());
  await harness.emit(receiptPayload());
  const messages = harness.state.messagesBySession.get(SESSION);
  const saved = messages.filter((entry) => entry.system_notice_kind === 'background_job_notice');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, `job_notice_stream_a_${JOB}`);
  assert.equal(saved[0].role, 'system');
  assert.equal(saved[0].background_job_notice.jobs[0].job_id, JOB);
  assert.ok(messages.indexOf(saved[0]) > messages.findLastIndex((entry) => entry.kind === 'tool_result'));
  const rows = harness.state.ui.chatTimelineLiveStateBySession.get(SESSION).turns_by_id[STREAM].rows;
  const receiptRows = rows.filter((row) => row.kind === 'system_notice');
  assert.equal(receiptRows.length, 1);
  assert.ok(rows.indexOf(receiptRows[0]) > rows.findIndex((row) => row.kind === 'tool_call'));
  await harness.emit(receiptPayload({ message: { ...receiptMessage(null), id: 'job_notice_bad' } }));
  assert.equal(harness.state.messagesBySession.get(SESSION).length, messages.length, 'a malformed receipt changes nothing');
});
