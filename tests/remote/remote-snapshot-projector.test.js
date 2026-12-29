'use strict';

// Covers the snapshot projectors: session rows, projects, models, messages, the active turn and stream events (exact key sets, bounds).
const test = require('node:test');
const assert = require('node:assert/strict');

const projector = require('../../services/remote/remote-snapshot-projector');

const SECRETS = {
  root_path: 'C:\\Users\\owner\\secret', root_id: 'root_1', authority_key: 'auth', assetPath: 'C:\\assets\\a.png',
  toolInput: { command: 'rm -rf /' }, exactApproval: { sha256: 'abc' }, api_key: 'sk-secret-value', digest: 'd'.repeat(64),
  bookmarks: [{ message_id: 'm1', name: 'Kept privately', excerpt: 'words' }],
};

function keys(value) {
  return Object.keys(value).sort();
}

test('a session row has exactly the listed keys and none of the extra source fields', () => {
  const row = projector.projectSessionRow({
    ...SECRETS,
    id: 'sess_1', project_id: 'project_general', title: 'T'.repeat(300), updated_at: '2026-12-09T10:00:00.000Z',
    run_mode: 'propose', plan_mode: false, preferred_model: 'qwen4', session_role: 'primary', lockdown: false,
  }, { isRunning: true, waitingCount: 2 });
  assert.deepEqual(keys(row), [
    'desktop_only_tools', 'is_primary_jenny', 'is_running', 'last_message_preview', 'model', 'pinned', 'plan_mode', 'project_id', 'run_mode', 'session_id', 'title', 'updated_at', 'waiting_count',
  ]);
  assert.deepEqual(row.desktop_only_tools, []);
  assert.equal(row.title.length, 200);
  assert.equal(row.run_mode, 'plan_plus');
  assert.equal(row.is_primary_jenny, true);
  assert.equal(row.is_running, true);
  assert.equal(row.waiting_count, 2);
  assert.equal(row.model, 'qwen4');
});

test('run mode words follow the stored fields and a missing model is the empty string', () => {
  const base = { id: 's', project_id: 'project_general', title: 't', updated_at: 'x' };
  const word = (extra) => projector.projectSessionRow({ ...base, ...extra }, {}).run_mode;
  assert.equal(word({}), 'ask');
  assert.equal(word({ run_mode: 'plan' }), 'plan');
  assert.equal(word({ run_mode: 'ask', plan_mode: true }), 'plan');
  assert.equal(word({ run_mode: 'auto' }), 'auto');
  const row = projector.projectSessionRow(base, { isRunning: 'yes', waitingCount: -4 });
  assert.equal(row.model, '');
  assert.equal(row.is_running, false);
  assert.equal(row.waiting_count, 0);
  assert.equal(row.is_primary_jenny, false);
  assert.equal(projector.projectSessionRow({ title: 'no id' }, {}), null);
  assert.equal(projector.projectSessionRow(null, {}), null);
  assert.deepEqual(
    projector.projectSessionRow({ ...base, tool_category_overrides: { browser_use: true, web: true, files: false } }, {}).desktop_only_tools,
    ['browser_use'],
  );
  assert.deepEqual(
    projector.projectSessionRow({ ...base, tool_category_overrides: { browser_use: true, computer_use: true } }, {}).desktop_only_tools,
    ['computer_use', 'browser_use'],
  );
});

test('a project carries its id and name and never its folder', () => {
  const project = projector.projectProject({ ...SECRETS, id: 'project_a', name: 'Alpha', root_revision: 3 });
  assert.deepEqual(project, { project_id: 'project_a', name: 'Alpha' });
  assert.equal(projector.projectProject({ name: 'x' }), null);
});

test('a model carries five fields and drops sizes, digests and capabilities', () => {
  const model = projector.projectModel({
    ...SECRETS, id: 'qwen4', label: 'Qwen 4', available: true, engine_type: 'llama-server', provider: 'local',
    capabilities: { vision: true }, size: 123,
  });
  assert.deepEqual(model, { id: 'qwen4', label: 'Qwen 4', available: true, engine_type: 'llama-server', provider: 'local' });
  // JB-265: a row that does not say is usable (most local engines send bare ids).
  assert.deepEqual(projector.projectModel({ id: 'bare' }), { id: 'bare', label: 'bare', available: true, engine_type: '', provider: '' });
  // JB-242: an explicit false, or a present non-boolean, is not.
  assert.equal(projector.projectModel({ id: 'off', available: false }).available, false);
  for (const odd of ['true', 1, null, {}]) assert.equal(projector.projectModel({ id: 'odd', available: odd }).available, false, String(odd));
  assert.equal(projector.projectModel({ label: 'no id' }), null);
});

test('a user message has exactly the listed keys and no attachment paths', () => {
  const row = projector.projectMessage({
    ...SECRETS, id: 'm1', role: 'user', kind: '', content: 'hello', timestamp: '2026-12-09T10:00:00.000Z', model_used: 'x',
    attachments: [
      { id: 'a1', kind: 'image', displayName: 'photo.png', assetPath: 'C:\\assets\\photo.png', mimeType: 'image/png' },
      { id: 'a2', kind: 'text', displayName: 'notes.txt', path: 'C:\\notes.txt', text: 'file body' },
      { id: 'a3', kind: 'weird', displayName: 'odd' },
    ],
  });
  assert.deepEqual(keys(row), ['attachments', 'created_at', 'message_id', 'role', 'text']);
  assert.deepEqual(row.attachments, [{ kind: 'image', name: 'photo.png', attachment_id: 'a1' }, { kind: 'text', name: 'notes.txt' }]);
  assert.equal(row.text, 'hello');
  assert.equal(JSON.stringify(row).includes('assets'), false);
});

test('an assistant message carries thinking from its reasoning entries', () => {
  const row = projector.projectMessage({
    id: 'm2', role: 'assistant', content: 'answer', timestamp: 't',
    reasoning: { source: 'provider', entries: [{ id: 'r1', text: 'first' }, { id: 'r2', text: 'second' }] },
  });
  assert.deepEqual(keys(row), ['created_at', 'message_id', 'role', 'text', 'thinking']);
  assert.equal(row.thinking, 'first\nsecond');
});

test('text over 64 KiB is cut and marked, thinking over 16 KiB likewise', () => {
  const row = projector.projectMessage({
    id: 'm3', role: 'assistant', content: 'a'.repeat(70 * 1024), timestamp: 't',
    reasoning: { entries: [{ id: 'r', text: 'b'.repeat(20 * 1024) }] },
  });
  assert.equal(Buffer.byteLength(row.text, 'utf8'), 64 * 1024);
  assert.equal(Buffer.byteLength(row.thinking, 'utf8'), 16 * 1024);
  assert.equal(row.truncated, true);
  const wide = projector.projectMessage({ id: 'm4', role: 'user', content: '\u00e9'.repeat(40 * 1024), timestamp: 't' });
  assert.ok(Buffer.byteLength(wide.text, 'utf8') <= 64 * 1024);
  assert.equal(wide.text.includes('\ufffd'), false);
  assert.equal(wide.truncated, true);
});

test('a tool row carries name, status and summary, never the input or output', () => {
  const row = projector.projectMessage({
    id: 'tool_1', role: 'assistant', kind: 'tool_use', content: 'ran a command', timestamp: 't',
    tool_call: {
      call_id: 'c1', tool_name: 'run_command', status: 'completed', summary: 'x'.repeat(500),
      input: { command: 'cat secrets' }, input_json: '{"command":"cat secrets"}', model_input_json: '{}', external_payloads: { a: 1 },
    },
  });
  assert.deepEqual(keys(row), ['created_at', 'message_id', 'role', 'text', 'tool_calls']);
  assert.equal(row.text, '');
  assert.equal(row.tool_calls.length, 1);
  assert.deepEqual(keys(row.tool_calls[0]), ['call_id', 'status', 'summary', 'tool_name']);
  assert.equal(row.tool_calls[0].summary.length, 300);
  assert.equal(JSON.stringify(row).includes('secrets'), false);
});

test('a completed write_file or edit_file call carries a diff, a pending one does not', () => {
  const row = {
    id: 'tool_2', role: 'assistant', kind: 'tool_use', content: '', timestamp: 't',
    tool_call: {
      call_id: 'c2', tool_name: 'edit_file', status: 'completed', summary: 'edited',
      input: { file_path: 'a.js', old_string: 'a', new_string: 'b' },
    },
  };
  // JB-449: an edit the caller did not find inside the chat's folder keeps its place and nothing else.
  for (const options of [undefined, {}, { insidePaths: new Set(['b.js']) }]) {
    assert.deepEqual(projector.projectMessage(row, options).tool_calls[0], { call_id: 'c2', tool_name: 'edit_file', status: 'completed', summary: '' });
  }
  const edit = projector.projectMessage(row, { insidePaths: new Set(['a.js']) });
  assert.deepEqual(keys(edit.tool_calls[0]), ['call_id', 'diff', 'status', 'summary', 'tool_name']);
  assert.deepEqual(keys(edit.tool_calls[0].diff), ['added', 'path_label', 'removed', 'truncated', 'unified']);
  const pending = projector.projectMessage({
    id: 'tool_3', role: 'assistant', kind: 'tool_use', content: '', timestamp: 't',
    tool_call: { call_id: 'c3', tool_name: 'write_file', status: 'pending_approval', summary: 's', input: { path: 'a', content: 'b' } },
  });
  assert.equal('diff' in pending.tool_calls[0], false);
});

test('rows a phone should not get are dropped', () => {
  assert.equal(projector.projectMessage({ id: 'r', role: 'tool', kind: 'tool_result', content: 'out', tool_result: { output_text: 'secret' } }), null);
  assert.equal(projector.projectMessage({ id: 'r', role: 'context', content: 'ctx' }), null);
  assert.equal(projector.projectMessage({ id: 'r', role: 'robot', content: 'x' }), null);
  assert.equal(projector.projectMessage({ id: 'r', role: 'assistant', kind: 'team_message', content: 'x' }), null);
  assert.equal(projector.projectMessage({ role: 'user', content: 'no id' }), null);
  assert.equal(projector.projectMessage({ id: 'r', role: 'assistant', content: '' }), null);
  assert.equal(projector.projectMessage(null), null);
  assert.equal(projector.projectMessage('text'), null);
});

test('a system row and an app-started user row become system notes', () => {
  const system = projector.projectMessage({ id: 's1', role: 'system', content: 'Context compacted', timestamp: 't' });
  assert.equal(system.role, 'system_note');
  const wake = projector.projectMessage({ id: 'u1', role: 'user', application_turn: 'digest', content: 'long hidden prompt text', timestamp: 't' });
  assert.equal(wake.role, 'system_note');
  assert.equal(wake.text.includes('hidden'), false);
});

test('the active turn has four keys and takes the state or the status', () => {
  const turn = projector.projectActiveTurn({
    ...SECRETS, stream_id: 'st1', turn_id: 'tu1', state: 'pending_approval', status: 'streaming', started_at: 'now', pending_approval: { summary: 'x' },
  });
  assert.deepEqual(turn, { stream_id: 'st1', turn_id: 'tu1', state: 'pending_approval', started_at: 'now' });
  assert.equal(projector.projectActiveTurn({ request_id: 'rq', status: 'streaming' }).stream_id, 'rq');
  assert.equal(projector.projectActiveTurn(null), null);
  assert.equal(projector.projectActiveTurn({ status: 'streaming' }), null);
});

const BASE = { sessionId: 's1', streamId: 'st1', turnId: 'tu1' };

test('stream events project through an allowlist into small payloads', () => {
  const project = (event) => projector.projectStreamEvent({ ...BASE, ...SECRETS, ...event });
  assert.deepEqual(project({ type: 'started', model: 'm' }), { type: 'turn_started', sessionId: 's1', streamId: 'st1', payload: { stream_id: 'st1', turn_id: 'tu1' } });
  assert.deepEqual(project({ type: 'delta', channel: 'response', content: 'hi' }).payload, { channel: 'text', text: 'hi' });
  assert.equal(project({ type: 'delta', channel: 'response', content: 'hi' }).type, 'delta');
  assert.deepEqual(project({ type: 'delta', channel: 'reasoning', content: '', reasoning: { entriesDelta: [{ id: 'e', text: 'th' }, { id: 'e2', append: 'ink' }] } }).payload, { channel: 'thinking', text: 'think' });
  assert.equal(project({ type: 'delta', channel: 'control', content: 'x' }), null);
  assert.equal(project({ type: 'delta', channel: 'response', content: '' }), null);
  const tool = project({ type: 'tool_use', callId: 'c1', toolName: 'run_command', status: 'pending_approval', input: { command: 'x' }, summary: 'run x' });
  assert.deepEqual(tool, { type: 'tool_changed', sessionId: 's1', streamId: 'st1', payload: { stream_id: 'st1', call_id: 'c1', tool_name: 'run_command', status: 'pending_approval' } });
  const result = project({ type: 'tool_result', callId: 'c1', toolName: 'run_command', content: 'secret output', isError: false });
  assert.deepEqual(result.payload, { stream_id: 'st1', call_id: 'c1', tool_name: 'run_command', status: 'completed' });
  assert.equal(project({ type: 'tool_result', callId: 'c1', toolName: 'run_command', isError: true }).payload.status, 'error');
  for (const type of ['tool_approval_needed', 'tool_approval_withdrawn', 'user_questions_requested', 'user_questions_withdrawn', 'plan_proposal', 'question_batch']) {
    assert.deepEqual(project({ type, input: { a: 1 } }), { type: 'pending_changed', sessionId: 's1', streamId: 'st1', payload: { stream_id: 'st1' } }, type);
  }
  for (const type of ['user_steer', 'user_steer_released']) assert.equal(project({ type }).type, 'steer_changed');
  assert.equal(project({ type: 'message_updated' }).type, 'message_changed');
  assert.deepEqual(project({ type: 'complete', content: 'full answer' }).payload, { stream_id: 'st1', outcome: 'complete' });
  assert.deepEqual(project({ type: 'error', message: 'secret failure text', error_code: 'E1' }).payload, { stream_id: 'st1', outcome: 'error' });
});

test('stream events outside the allowlist or without ids are dropped', () => {
  for (const type of ['thinking_status', 'tool_output_chunk', 'tool_input_delta', 'context_usage', 'mystery', '', undefined]) {
    assert.equal(projector.projectStreamEvent({ ...BASE, type }), null, String(type));
  }
  assert.equal(projector.projectStreamEvent({ ...BASE, type: 'stream_reset', discard_scope: 'none' }), null);
  assert.equal(projector.projectStreamEvent({ type: 'complete', streamId: 'st1' }), null);
  assert.equal(projector.projectStreamEvent({ type: 'complete', sessionId: 's1' }), null);
  assert.equal(projector.projectStreamEvent(null), null);
  assert.equal(projector.projectStreamEvent('complete'), null);
});

test('v1.1: next-step metadata, read-only proposal previews, audio duration and session changes project safely', () => {
  const validMeta = {
    result_kind: 'next_step', schema_version: 1, recap: 'Checked 4 chats.', question: 'What next?',
    actions: [{ label: 'Inspect all', message: 'Inspect all 4 chats' }, { label: 'Todos', message: 'Show todos' }],
  };
  assert.deepEqual(projector.projectNextStep(validMeta, []), {
    recap: 'Checked 4 chats.', question: 'What next?',
    actions: [{ label: 'Inspect all', message: 'Inspect all 4 chats' }, { label: 'Todos', message: 'Show todos' }],
    state: 'live', picked: -1,
  });
  assert.equal(projector.projectNextStep(validMeta, [{ role: 'user', application_turn: 'wake', content: 'x' }]).state, 'live');
  const picked = projector.projectNextStep(validMeta, [{ role: 'user', content: 'Show todos' }]);
  assert.deepEqual({ state: picked.state, picked: picked.picked }, { state: 'picked', picked: 1 });
  assert.equal(projector.projectNextStep(validMeta, [{ role: 'user', content: 'Something else' }]).state, 'passed');
  assert.equal(projector.projectNextStep({ result_kind: 'next_step', schema_version: 1, recap: '' }, []), null);

  const audio = projector.projectMessage({
    id: 'ma', role: 'user', content: '', timestamp: 't',
    attachments: [{ id: 'au1', kind: 'audio', displayName: 'voice.wav', durationMs: 14200, assetPath: 'C:\\secret\\v.wav' }],
  });
  assert.deepEqual(audio.attachments, [{ kind: 'audio', name: 'voice.wav', duration_ms: 14200 }]);
  assert.equal(JSON.stringify(audio).includes('secret'), false);

  const git = projector.projectProposalPreview({
    proposal_id: 'proposal_1', kind: 'git', decision_state: 'pending',
    normalized_input: { summary: 'Commit tokens', paths: ['a.css', 'b.html'] },
    binding: { secret_hash: 'h' },
  });
  assert.deepEqual(git, {
    proposal_id: 'proposal_1', kind: 'git', decision_state: 'pending',
    title: 'Commit tokens', detail: 'a.css, b.html', paths_count: 2,
  });
  assert.equal(JSON.stringify(git).includes('secret_hash'), false);

  const insidePaths = new Set(['a.css', 'b.css']);
  const changes = projector.projectSessionChanges([
    { id: 't1', role: 'assistant', kind: 'tool_use', tool_call: { call_id: 'c1', tool_name: 'edit_file', status: 'completed', input: { file_path: 'a.css', old_string: 'x', new_string: 'y' } } },
    { id: 't2', role: 'assistant', kind: 'tool_use', tool_call: { call_id: 'c2', tool_name: 'edit_file', status: 'completed', input: { file_path: 'a.css', old_string: 'y', new_string: 'z\nw' } } },
    { id: 't3', role: 'assistant', kind: 'tool_use', tool_call: { call_id: 'c3', tool_name: 'edit_file', status: 'pending_approval', input: { file_path: 'b.css', old_string: 'a', new_string: 'b' } } },
  ], { insidePaths });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].path_label, 'a.css');
  assert.equal(changes[0].edits, 2);
  assert.ok(changes[0].diff && changes[0].diff.unified.includes('+z'));
});

// Row 214 Q7: a credential file's stored change reaches a phone as a marker and no lines.
test('a completed .env write or edit is projected without contents, in the row and in the session changes', () => {
  const secret = 'API_KEY=hunter2';
  const rows = [
    { id: 't1', role: 'assistant', kind: 'tool_use', content: '', timestamp: 't', tool_call: {
      call_id: 'c1', tool_name: 'write_file', status: 'completed', summary: 'wrote', input: { path: '.env', content: secret } } },
    { id: 't2', role: 'assistant', kind: 'tool_use', content: '', timestamp: 't', tool_call: {
      call_id: 'c2', tool_name: 'edit_file', status: 'completed', summary: 'edited', input: { file_path: 'config/.ENV', old_string: 'a', new_string: secret } } },
  ];
  const insidePaths = new Set(['.env', 'config/.ENV']);
  const messages = rows.map((row) => projector.projectMessage(row, { insidePaths }));
  for (const message of messages) {
    assert.equal(message.tool_calls[0].diff.sensitive, true);
    assert.equal(message.tool_calls[0].diff.unified, '');
    assert.equal(message.tool_calls[0].diff.truncated, true);
  }
  const changes = projector.projectSessionChanges(rows, { insidePaths });
  assert.equal(changes.length, 2);
  assert.ok(changes.every((change) => change.diff.sensitive === true && change.diff.unified === ''));
  assert.equal(JSON.stringify([messages, changes]).includes('hunter2'), false);
});

test('row 214 S7: phone history follows links to a credential folder when given rootPath', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { linkDirectory } = require('../helpers/platform-skips');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-s7-phone-hist-'));
  try {
    fs.mkdirSync(path.join(root, '.ssh'));
    linkDirectory(path.join(root, '.ssh'), path.join(root, 'shortcut'));
    const secret = 'host.example canary-phone-history-value';
    const row = {
      id: 't_link', role: 'assistant', kind: 'tool_use', content: '', timestamp: 't',
      tool_call: {
        call_id: 'c_link', tool_name: 'write_file', status: 'completed', summary: 'wrote',
        input: { path: 'shortcut/known_hosts', content: secret },
      },
    };
    const insidePaths = new Set(['shortcut/known_hosts']);
    const projected = projector.projectMessage(row, { rootPath: root, insidePaths });
    assert.equal(projected.tool_calls[0].diff.sensitive, true);
    assert.equal(projected.tool_calls[0].diff.unified, '');
    const changes = projector.projectSessionChanges([row], { rootPath: root, insidePaths });
    assert.equal(changes.length, 1);
    assert.equal(changes[0].diff.sensitive, true);
    assert.equal(changes[0].diff.unified, '');
    assert.equal(JSON.stringify([projected, changes]).includes('canary-phone-history-value'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a chat row previews words: no Markdown marks, and nothing for a bare tool call', () => {
  const preview = (last_message_preview) => projector.projectSessionRow({ id: 's1', last_message_preview }).last_message_preview;
  assert.equal(preview('## Plan\n\nEdit **budget.md** with `npm test`'), 'Plan Edit budget.md with npm test');
  assert.equal(preview('suggest_next_step'), '');
  assert.equal(preview('Renamed user_id in C# files, 2 * 3'), 'Renamed user_id in C# files, 2 * 3');
  assert.equal(preview('x'.repeat(400)).length, 140);
});
