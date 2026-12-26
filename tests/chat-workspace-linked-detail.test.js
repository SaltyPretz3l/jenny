'use strict';

/* Row 206, C33: the read-only detail of one linked chat for its page in
 * Background tasks. The session store and the runtime store are fakes. Covers
 * the closed request, the link check (a stranger, a missing chat, a grandchild
 * and the session itself all get one answer), the bounds on the prompt and the
 * steps, the work a Stop acts on, and the not-started fact. */

const test = require('node:test');
const assert = require('node:assert/strict');

const { CHATWS_ERROR_CODES } = require('../services/backend/error-codes');
const { ChatWorkspaceService } = require('../services/chat-workspace-service');
const {
  MAX_PROMPT_CHARS,
  MAX_STEPS,
  MAX_STEP_TEXT_CHARS,
  getLinkedChatDetail,
  validateLinkedChatDetailRequest,
} = require('../services/chat-workspace-linked-detail');
const {
  SESSION,
  authorityOf,
  fakeChanges,
  fakeStore,
  fakeViewStore,
  makeClock,
} = require('./helpers/chat-workspace-fixtures');

const CHILD = 'sess_child_a';
const GRANDCHILD = 'sess_grandchild';
const STRANGER = 'sess_stranger';

const request = (linked = CHILD, extra = {}) => ({ schema_version: 1, session_id: SESSION, linked_session_id: linked, ...extra });
const child = (id, parent, extra = {}) => ({
  id, title: `Title of ${id}`, spawned_from: parent ? { parent_session_id: parent, proposal_id: 'proposal_x' } : undefined, ...extra,
});
const user = (content, extra = {}) => ({ role: 'user', content, ...extra });
const step = (toolName, summary, status = 'completed') => ({
  role: 'assistant', kind: 'tool_use', content: summary, tool_call: { tool_name: toolName, summary, status, input: { secret: 'never returned' } },
});
const work = (workId, status, revision, sessionId = CHILD) => ({ work_id: workId, session_id: sessionId, status, revision });

function build({ sessions = [child(CHILD, SESSION)], messages = {}, works = [], runtime = true, throwOn = null } = {}) {
  const base = fakeStore();
  const known = new Map(sessions.map((entry) => [entry.id, entry]));
  const reads = [];
  const store = {
    ...base,
    getSessionSummary(id) {
      if (throwOn === 'summary' && id !== SESSION) throw new Error('boom');
      return known.get(id) ? { ...known.get(id) } : base.getSessionSummary(id);
    },
    peekSessionMessages(id) {
      reads.push(id);
      return messages[id] || [];
    },
  };
  const logs = [];
  const service = new ChatWorkspaceService({
    viewStore: fakeViewStore(),
    getStore: () => store,
    captureAuthority: () => authorityOf(),
    resolveGitService: () => ({}),
    getRuntimeStore: () => (runtime ? {
      listSummaries(query) {
        if (throwOn === 'works') throw new Error('boom');
        return { items: works.filter((item) => item.session_id === query.sessionId), next_cursor: null };
      },
    } : null),
    changeSummary: fakeChanges(),
    emit: () => {},
    log: (level, event, details) => logs.push([level, event, details]),
    now: makeClock().now,
    notifierOptions: { intervalMs: 0 },
  });
  return { service, reads, logs };
}

test('the request is closed: exact keys, version 1 and two well-formed ids', () => {
  assert.equal(validateLinkedChatDetailRequest(request()).ok, true);
  for (const bad of [
    null, [], {}, request(CHILD, { extra: 1 }), { ...request(), schema_version: 2 },
    { ...request(), session_id: '' }, { ...request(), linked_session_id: '../x' }, { ...request(), linked_session_id: 7 },
    { schema_version: 1, session_id: SESSION },
  ]) {
    assert.deepEqual(validateLinkedChatDetailRequest(bad), { ok: false, reason: 'invalid_request' });
  }
  const { service } = build();
  assert.equal(getLinkedChatDetail(service, { ...request(), root: 'C:/' }).reason, 'invalid_request');
});

test('a linked chat answers with its title, model, effort, first prompt and steps', () => {
  const { service } = build({
    sessions: [child(CHILD, SESSION, { last_model_used: 'local/qwen', preferred_model: 'other', reasoning_effort: 'medium' })],
    messages: { [CHILD]: [user('Find the flaky test.\nThen fix it.'), step('read_file', 'Read a.js'), user('later'), step('run_command', 'npm test', 'running')] },
    works: [work('work_new', 'running', 4), work('work_old', 'completed', 9)],
  });
  const detail = getLinkedChatDetail(service, request());
  assert.equal(detail.ok, true);
  assert.equal(detail.session_id, SESSION);
  assert.equal(detail.linked_session_id, CHILD);
  assert.equal(detail.title, `Title of ${CHILD}`);
  assert.equal(detail.model, 'local/qwen');
  assert.equal(detail.reasoning_effort, 'medium');
  assert.equal(detail.started, true);
  assert.deepEqual(detail.prompt, { text: 'Find the flaky test.\nThen fix it.', truncated: false });
  assert.deepEqual(detail.steps, [
    { tool_name: 'read_file', summary: 'Read a.js', status: 'completed' },
    { tool_name: 'run_command', summary: 'npm test', status: 'running' },
  ]);
  assert.equal(detail.step_count, 2);
  assert.deepEqual(detail.work, { work_id: 'work_new', status: 'running', revision: 4 });
  assert.equal(typeof detail.sampled_at, 'string');
  assert.equal(JSON.stringify(detail).includes('never returned'), false, 'a tool input is never part of the answer');
});

test('a chat that is not a direct child of the session is refused the same way, and nothing of it is read', () => {
  const { service, reads } = build({
    sessions: [child(CHILD, SESSION), child(GRANDCHILD, CHILD), child(STRANGER, 'sess_someone_else'), child('sess_root', null)],
    messages: { [STRANGER]: [user('private')], [GRANDCHILD]: [user('private')] },
  });
  for (const id of [STRANGER, GRANDCHILD, 'sess_root', 'sess_missing', SESSION]) {
    const refused = service.getLinkedChatDetail(request(id));
    assert.equal(refused.ok, false, id);
    assert.equal(refused.reason, 'not_linked', id);
    assert.deepEqual([refused.error_code, refused.retryable], [CHATWS_ERROR_CODES.NOT_FOUND, false], id);
    assert.equal(JSON.stringify(refused).includes('private'), false);
  }
  assert.deepEqual(reads, [], 'no messages were read for a refused chat');
});

test('an unknown asking session is not found before the link is looked at', () => {
  const { service, reads } = build();
  const refused = getLinkedChatDetail(service, { schema_version: 1, session_id: 'sess_unknown', linked_session_id: CHILD });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'not_found');
  assert.deepEqual(reads, []);
});

test('the prompt is cut at its cap on a whole character and loses control characters; a first tool message is not a prompt', () => {
  const long = `${'\u{1F600}'.repeat(MAX_PROMPT_CHARS)}tail`;
  const { service } = build({ messages: { [CHILD]: [step('read_file', 'x'), user('   '), user(`${long}`)] } });
  const cut = getLinkedChatDetail(service, request()).prompt;
  assert.equal(cut.truncated, true);
  assert.equal(Array.from(cut.text).length, MAX_PROMPT_CHARS);
  assert.equal(cut.text.endsWith('\u{1F600}'), true);
  const huge = build({ messages: { [CHILD]: [user('\u{1F600}'.repeat(MAX_PROMPT_CHARS * 3))] } });
  const hugeCut = getLinkedChatDetail(huge.service, request()).prompt;
  assert.deepEqual([Array.from(hugeCut.text).length, hugeCut.truncated, hugeCut.text.endsWith('\u{1F600}')], [MAX_PROMPT_CHARS, true, true], 'a huge prompt is cut before it is cleaned, still on a whole character');
  const dirty = build({ messages: { [CHILD]: [user(`a${String.fromCharCode(0x202E)}b${String.fromCharCode(7)}c\r\nd\te`)] } });
  assert.equal(getLinkedChatDetail(dirty.service, request()).prompt.text, 'abc\nd\te');
  const none = build({ messages: { [CHILD]: [step('read_file', 'x'), user('', { kind: 'message' })] } });
  assert.equal(getLinkedChatDetail(none.service, request()).prompt, null);
});

test('only the newest steps come back, oldest first, each on one bounded line, with the full count', () => {
  const many = [];
  for (let i = 0; i < MAX_STEPS + 5; i += 1) many.push(step('edit_file', `step ${i}`));
  many.push(step('run_command', `${'x'.repeat(MAX_STEP_TEXT_CHARS + 40)}\nsecond line`, 'weird status!'));
  many.push({ role: 'assistant', kind: 'tool_use', content: 'no tool name', tool_call: {} });
  const { service } = build({ messages: { [CHILD]: many } });
  const detail = getLinkedChatDetail(service, request());
  assert.equal(detail.steps.length, MAX_STEPS);
  assert.equal(detail.step_count, MAX_STEPS + 6);
  assert.equal(detail.steps[0].summary, 'step 6');
  const last = detail.steps[MAX_STEPS - 1];
  assert.equal(last.tool_name, 'run_command');
  assert.equal(last.summary.length, MAX_STEP_TEXT_CHARS);
  assert.equal(last.summary.includes('\n'), false);
  assert.equal(last.status, null, 'a status that is not a plain token is dropped');
});

test('an approved call saved as waiting and then as it ran is one step, with the final status', () => {
  const call = (status) => { const row = step('edit_file', 'src/a.js', status); row.tool_call.call_id = 'call_1'; return row; };
  const { service } = build({ messages: { [CHILD]: [call('awaiting_approval'), call('completed')] } });
  const detail = getLinkedChatDetail(service, request());
  assert.equal(detail.step_count, 1);
  assert.deepEqual(detail.steps.map((entry) => entry.status), ['completed']);
});

test('the work is the newest one that has not ended; none, an unreadable store and foreign rows give null', () => {
  const waiting = build({ works: [work('work_done', 'completed', 3), work('work_wait', 'paused', 2), work('work_older', 'pending', 1)] });
  assert.deepEqual(getLinkedChatDetail(waiting.service, request()).work, { work_id: 'work_wait', status: 'paused', revision: 2 });
  const attention = build({ works: [work('work_att', 'needs_attention', 5)] });
  assert.equal(getLinkedChatDetail(attention.service, request()).work.status, 'needs_attention');
  const behind = build({ works: [work('work_run', 'running', 6), work('work_queued', 'pending', 2)] });
  assert.equal(getLinkedChatDetail(behind.service, request()).work.work_id, 'work_queued', 'a running turn hides no queued work from Stop');
  const ended = build({ works: [work('work_done', 'cancelled', 3)] });
  assert.equal(getLinkedChatDetail(ended.service, request()).work, null);
  const noRuntime = build({ runtime: false, messages: { [CHILD]: [user('hello')] } });
  const detail = getLinkedChatDetail(noRuntime.service, request());
  assert.equal(detail.ok, true);
  assert.equal(detail.work, null);
  assert.equal(detail.started, true);
  const malformed = build({ works: [work('work_bad', 'running', 0), work('work_odd', 'sleeping', 2), { work_id: 7, session_id: CHILD, status: 'running', revision: 1 }] });
  assert.equal(getLinkedChatDetail(malformed.service, request()).work, null);
});

test('a chat with no message and no work has not started; a failed read is unavailable and logs no text', () => {
  const fresh = build();
  const detail = getLinkedChatDetail(fresh.service, request());
  assert.equal(detail.started, false);
  assert.equal(detail.prompt, null);
  assert.deepEqual(detail.steps, []);
  assert.equal(detail.model, null);
  const queued = build({ works: [work('work_first', 'pending', 1)] });
  assert.equal(getLinkedChatDetail(queued.service, request()).started, true);
  for (const throwOn of ['summary', 'works']) {
    const broken = build({ throwOn, messages: { [CHILD]: [user('private text')] } });
    const failed = getLinkedChatDetail(broken.service, request());
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, 'unavailable');
    assert.equal(failed.retryable, true);
    assert.deepEqual(broken.logs, [['WARN', 'chat_workspace.linked_detail_failed', {}]]);
  }
});
