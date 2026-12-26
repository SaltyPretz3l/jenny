'use strict';
// new-test-file: subagent-helper-transcript.js is a new module (a helper's saved rows as transcript entries), with its
// own surface and a timing case.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');

const { buildTranscript, oncePerCall, summarizeTurn } = require('../services/backend/subagent-helper-transcript');
const { createHelperDirectory } = require('../services/backend/subagent-helper-directory');

const TURN = 'turn_1';
const thought = (text, extra = {}) => ({ source: 'provider', entries: [{ id: 'r', text, ...extra }] });
const note = (content, extra = {}) => ({ role: 'assistant', turn_id: TURN, content, ...extra });
const call = (id, tool, input = { path: 'a.js' }, extra = {}) => ({ role: 'assistant', turn_id: TURN, kind: 'tool_use', content: tool,
  tool_call: { call_id: id, tool_name: tool, input, input_json: JSON.stringify(input), summary: tool, status: 'completed', duration_ms: 12 }, ...extra });
const result = (id, output, extra = {}) => ({ role: 'tool', turn_id: TURN, kind: 'tool_result',
  tool_result: { call_id: id, output_text: output, is_error: false, duration_ms: 34, metadata: {}, ...extra } });
const only = (rows, options) => buildTranscript(rows, options).entries;

test('entries come in row order: each thought, then the row\'s note or call, with the result merged by call id', () => {
  const rows = [{ role: 'user', turn_id: TURN, content: 'The task' },
    note('A note.', { reasoning: { entries: [{ text: 'first thought', ms: 900 }, { text: '   ' }, { text: 'second thought' }] } }),
    call('c1', 'read_file', { path: 'a.js' }, { reasoning: thought('before reading') }),
    result('c1', 'file body')];
  assert.deepEqual(only(rows), [
    { kind: 'thought', text: 'first thought', ms: 900 }, { kind: 'thought', text: 'second thought' }, { kind: 'text', text: 'A note.' },
    { kind: 'thought', text: 'before reading' },
    { kind: 'tool', call_id: 'c1', tool: 'read_file', display: 'Read File', status: 'completed', input: '{"path":"a.js"}', output: 'file body', ms: 34 },
  ]);
  assert.equal(buildTranscript(rows).dropped, 0);
});

test('a call without a result is running while the helper is live, else interrupted', () => {
  const rows = [call('c1', 'grep_search')];
  assert.equal(only(rows, { live: true })[0].status, 'running');
  assert.equal(only(rows)[0].status, 'interrupted');
});

test('fields are cut at their caps and say how long the output was', () => {
  const [long, said, entry] = only([
    note('n'.repeat(5000), { reasoning: thought('t '.repeat(20000)) }),
    call('c1', 'run_command', { command: 'x'.repeat(3000) }), result('c1', 'o'.repeat(20000)),
  ]);
  assert.deepEqual([long.truncated, long.text.length <= 4000, said.text.length, said.truncated], [true, true, 4000, true]);
  assert.deepEqual([entry.input.length, entry.input_truncated, entry.output.length, entry.output_chars], [1000, true, 2000, 20000]);
});

test('an input is taken from input_json, and a row\'s whole input is not stringified when it is there', () => {
  const row = call('c1', 'write_file', { path: 'a' });
  row.tool_call.input = { toJSON() { throw new Error('stringified'); } };
  assert.equal(only([row])[0].input, '{"path":"a"}');
  delete row.tool_call.input_json;
  row.tool_call.input = { path: 'b' };
  assert.equal(only([row])[0].input, '{"path":"b"}');
});

test('a secret is redacted; a failed call also loses its paths, an admitted one keeps them', () => {
  const secret = 'sk-' + 'abcdefgh'.repeat(5);
  const [ok, refused] = only([
    call('c1', 'read_file'), result('c1', `key ${secret} at D:\\Work\\x\\a.js`),
    call('c2', 'read_file', { path: 'G:\\outside\\b.js' }), result('c2', 'Refused: G:\\outside\\b.js', { is_error: true, error_code: 'CMP-TOOL-0001' }),
  ]);
  assert.ok(!ok.output.includes(secret));
  assert.ok(ok.output.includes('D:\\Work\\x\\a.js'));
  assert.deepEqual([refused.status, refused.error_code], ['failed', 'CMP-TOOL-0001']);
  assert.ok(!refused.output.includes('outside') && !refused.input.includes('outside'));
});

test('hints: a read, a search with and without matches, a listing and an edit', () => {
  const hintOf = (tool, metadata, extra = {}) => only([call('c', tool), result('c', 'out', { metadata, ...extra })])[0].hint;
  assert.deepEqual(hintOf('read_file', { returned_line_start: 3, returned_line_end: 40, total_lines: 90 }), { kind: 'lines', start: 3, end: 40 });
  assert.deepEqual(hintOf('grep_search', { match_count: 10, total_match_count: 36, file_count: 14 }), { kind: 'matches', count: 36 });
  assert.deepEqual(hintOf('grep_search', { match_count: 0 }), { kind: 'matches', count: 0 });
  assert.deepEqual(hintOf('glob_files', { match_count: 4 }), { kind: 'files', count: 4 });
  assert.deepEqual(hintOf('list_dir', { returned_count: 20, total_entries: 241 }), { kind: 'files', count: 241 });
  assert.deepEqual(hintOf('edit_file', { diff: { additions: 6, deletions: 2 } }), { kind: 'changes', added: 6, removed: 2 });
  assert.deepEqual(hintOf('write_file', { diffs: [{ additions: 1, deletions: 0 }, { additions: 2, deletions: 3 }] }), { kind: 'changes', added: 3, removed: 3 });
  assert.equal(hintOf('run_command', {}), undefined);
  assert.equal(hintOf('read_file', { returned_line_start: 1, returned_line_end: 2 }, { is_error: true }), undefined);
});

const sixty = (outputChars) => Array.from({ length: 60 }, (_v, i) => [
  call(`c${i}`, 'read_file', { path: `f${i}.js`, pad: 'p'.repeat(900) }),
  result(`c${i}`, `${i} `.padEnd(outputChars, 'o'), { metadata: { returned_line_start: 1, returned_line_end: i + 1 } }),
]).flat();

test('60 steps all keep input, output and hint', () => {
  const { entries, dropped } = buildTranscript(sixty(2000));
  assert.deepEqual([entries.length, dropped], [60, 0]);
  assert.ok(entries.every((entry) => entry.input && entry.output && entry.hint));
});

test('past the total the oldest entries go whole and are counted; the newest survive', () => {
  const rows = [...sixty(2000), ...sixty(2000), ...sixty(2000), note('the newest note')];
  rows.forEach((row, i) => { if (row.tool_call) row.tool_call.call_id = `u${i}`; else if (row.tool_result) row.tool_result.call_id = `u${i - 1}`; });
  const { entries, dropped } = buildTranscript(rows);
  assert.ok(dropped > 0);
  assert.equal(entries.length + dropped, 181);
  assert.equal(entries.at(-1).text, 'the newest note');
  assert.equal(entries.at(-2).output.startsWith('59 '), true);
  const bytes = entries.reduce((sum, e) => sum + Buffer.byteLength(`${e.text || ''}${e.input || ''}${e.output || ''}`), 0);
  assert.ok(bytes <= 256 * 1024 && bytes > 256 * 1024 - 4000, `${bytes}`);
});

test('an approved call saved as waiting and again as it ran is one call; its first row keeps only its thoughts', () => {
  const edit = (status, extra) => ({ role: 'assistant', content: '', tool_call: { call_id: 'c1', tool_name: 'edit_file', input: { path: 'a.js' }, status }, ...extra });
  const rows = oncePerCall([
    edit('pending_approval', { reasoning: { entries: [{ text: 'Think first.' }] } }),
    edit('completed'),
    { role: 'tool', tool_result: { call_id: 'c1', output_text: 'updated' } },
  ]);
  assert.deepEqual(summarizeTurn(rows).toolCounts, { edit_file: 1 });
  assert.deepEqual(buildTranscript(rows).entries.map((entry) => [entry.kind, entry.status || entry.text]), [['thought', 'Think first.'], ['tool', 'completed']]);
});

test('tool counts cover the turn, at most 40 names, and the last note is the last non-blank assistant text', () => {
  const rows = [...Array.from({ length: 45 }, (_v, i) => call(`c${i}`, `tool_${i}`)), call('x', 'tool_0'), note('earlier'),
    note('  the last note  '), note('   '), note('', { status: 'runtime_error' })];
  const summary = summarizeTurn(rows);
  assert.equal(Object.keys(summary.toolCounts).length, 40);
  assert.equal(summary.toolCounts.tool_0, 2);
  assert.equal(summary.lastNote, 'the last note');
  assert.deepEqual(summarizeTurn([]), { toolCounts: {}, lastNote: '', lastCall: null });
  assert.equal(summary.lastCall, null, 'a finished helper is doing nothing now');
  const { lastCall } = summarizeTurn([{ role: 'assistant', tool_call: { call_id: 'now', tool_name: 'read_file', input_json: '{"path":"a.js"}' } }], { live: true });
  assert.deepEqual([lastCall.tool, lastCall.status, lastCall.input], ['read_file', 'running', '{"path":"a.js"}']);
});

test('timing: a helper of about 512 KiB of messages builds its detail with the transcript', (t) => {
  const messages = [{ role: 'user', turn_id: TURN, content: 'task' }, ...sixty(8000), note('done')];
  assert.ok(JSON.stringify(messages).length > 512 * 1024);
  const summary = { id: 'h', session_type: 'helper', title: 'H', helper_meta: { schema_version: 1, helper_id: 'w', parent_session_id: 'chat', root_run_id: 'r', depth: 1 } };
  const directory = createHelperDirectory({
    backendService: { sessionStore: { peekSessionSummary: () => summary, peekSession: () => ({ messages }) } },
    receipts: {},
  });
  const times = [];
  for (let i = 0; i < 20; i += 1) {
    const from = performance.now();
    const res = directory.detail({ sessionId: 'chat', helperSessionId: 'h', transcript: true });
    times.push(performance.now() - from);
    assert.equal(res.ok, true);
    assert.ok(res.helper.transcript.length > 0);
  }
  times.sort((a, b) => a - b);
  const median = (times[9] + times[10]) / 2;
  t.diagnostic(`median of 20: ${median.toFixed(1)} ms`);
  assert.ok(median < 500);
});
