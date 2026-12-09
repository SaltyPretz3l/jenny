'use strict';

// Row 223 Phase 3: the stream parser and request loop, and the read-only tools, of an @Jenny channel reply
// (server/team/channel-jenny-model.js, server/team/channel-jenny-tools.js). The bounded channel context has its own
// file (team-channel-jenny-context.test.js). No timers, network or model: a fake scheduler streams the chunks a
// test picks, and a fake project files port answers the reader view's list and read shapes.

const assert = require('node:assert/strict');
const test = require('node:test');

const { LIMITS } = require('../../server/team/collab-contract');
const { MAX_ARGUMENT_CHARS, MAX_STREAM_BYTES, MAX_TOOL_CALLS, createStreamParser, runModelRequest } = require('../../server/team/channel-jenny-model');
const { FILE_TOOLS, createChannelTools, globExpression } = require('../../server/team/channel-jenny-tools');

const FAILED = 'team_jenny_failed';
const SSE = (delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
const TEXT = (content) => SSE({ content });
const CALL = (index, parts = {}) => SSE({ tool_calls: [{ index, ...(parts.id ? { id: parts.id } : {}),
  function: { ...(parts.name ? { name: parts.name } : {}), ...(parts.args !== undefined ? { arguments: parts.args } : {}) } }] });

function parse(chunks, onText = null) {
  const parser = createStreamParser({ onText });
  for (const chunk of chunks) parser.push(Buffer.from(chunk));
  return { parser, out: parser.finish() };
}

// ---------------------------------------------------------------- parser

test('parser: text deltas join in order and onText sees the text so far', () => {
  const seen = [];
  const { out } = parse([TEXT('Hel'), TEXT('lo '), TEXT('there'), 'data: [DONE]\n\n'], (value) => seen.push(value));
  assert.deepEqual([out.text, out.error, out.toolCalls], ['Hello there', null, []]);
  assert.deepEqual(seen, ['Hel', 'Hello ', 'Hello there']);
});

test('parser: [DONE] ends the stream and later frames in the same or a later chunk are ignored', () => {
  const parser = createStreamParser();
  parser.push(Buffer.from(`${TEXT('A')}data: [DONE]\n\n${TEXT('B')}`));
  parser.push(Buffer.from(TEXT('C')));
  assert.equal(parser.finish().text, 'A');
});

test('parser: a frame split at any byte boundary, multi-byte characters included, parses the same', () => {
  const stream = Buffer.from(`${TEXT('café €')}${TEXT(' ok')}data: [DONE]\n\n`);
  for (let cut = 0; cut <= stream.length; cut += 1) {
    const parser = createStreamParser();
    parser.push(stream.subarray(0, cut));
    parser.push(stream.subarray(cut));
    const out = parser.finish();
    assert.deepEqual([out.text, out.error], ['café € ok', null], `cut at ${cut}`);
  }
});

test('parser: CRLF lines, comment lines, non-data lines and a final frame without a newline', () => {
  const { out } = parse([': keepalive\r\nevent: x\r\ndata: {"choices":[{"delta":{"content":"A"}}]}\r\n\r\n',
    'data: {"choices":[{"delta":{"content":"B"}}]}']);
  assert.deepEqual([out.text, out.error], ['AB', null]);
});

test('parser: a malformed JSON frame is skipped like a comment and the stream goes on', () => {
  const { parser, out } = parse([TEXT('A'), 'data: {not json\n\n', 'data: \n\n', TEXT('B')]);
  assert.deepEqual([out.text, out.error, parser.error()], ['AB', null, null]);
});

test('parser: an error frame fails with team_jenny_failed and later frames change nothing', () => {
  const parser = createStreamParser();
  parser.push(Buffer.from(`${TEXT('A')}data: {"error":{"message":"boom"}}\n\n${TEXT('B')}`));
  assert.equal(parser.error(), FAILED);
  parser.push(Buffer.from(TEXT('C')));
  const out = parser.finish();
  assert.deepEqual([out.error, out.text], [FAILED, 'A']);
});

test('parser: reasoning deltas and frames without a delta add nothing', () => {
  const { out } = parse([SSE({ reasoning_content: 'thinking' }), 'data: {"choices":[]}\n\n', 'data: {"choices":[{}]}\n\n', 'data: 7\n\n', TEXT('Hi')]);
  assert.deepEqual([out.text, out.error], ['Hi', null]);
});

test('parser: tool-call deltas assemble by index, name once and arguments joined, ordered by index', () => {
  const { out } = parse([CALL(1, { id: 'call_b', name: 'read_file', args: '{"path"' }), CALL(0, { name: 'list_dir', args: '{' }),
    CALL(1, { args: ':"a.js"}' }), CALL(0, { args: '}' }), 'data: [DONE]\n\n']);
  assert.equal(out.error, null);
  assert.deepEqual(out.toolCalls, [{ id: 'call_0', name: 'list_dir', arguments: '{}' },
    { id: 'call_b', name: 'read_file', arguments: '{"path":"a.js"}' }]);
});

test('parser: eight tool calls pass and the ninth (index 8) fails the request, as does a negative index', () => {
  const eight = parse(Array.from({ length: MAX_TOOL_CALLS }, (_, i) => CALL(i, { name: 'jenny_help', args: '{}' })));
  assert.deepEqual([eight.out.error, eight.out.toolCalls.length], [null, 8]);
  assert.equal(parse([CALL(MAX_TOOL_CALLS, { name: 'jenny_help', args: '{}' })]).out.error, FAILED);
  assert.equal(parse([CALL(-1, { name: 'jenny_help', args: '{}' })]).out.error, FAILED);
});

test('parser: tool-call arguments up to 16 KiB pass across fragments, one more character fails', () => {
  const half = 'a'.repeat(MAX_ARGUMENT_CHARS / 2);
  const ok = parse([CALL(0, { name: 'x', args: half }), CALL(0, { args: half })]);
  assert.deepEqual([ok.out.error, ok.out.toolCalls[0].arguments.length], [null, MAX_ARGUMENT_CHARS]);
  assert.equal(parse([CALL(0, { name: 'x', args: half }), CALL(0, { args: `${half}b` })]).out.error, FAILED);
});

test('parser: the stream byte cap fails the request one byte past 4 MiB, never before', () => {
  const parser = createStreamParser();
  parser.push(Buffer.alloc(MAX_STREAM_BYTES, 32));
  assert.equal(parser.error(), null);
  parser.push(Buffer.from('x'));
  assert.equal(parser.error(), FAILED);
  assert.equal(parser.finish().error, FAILED);
});

test('parser: reply text up to 2 x 16000 characters passes and one more fails', () => {
  const max = LIMITS.JENNY_REPLY_MAX_CHARS * 2;
  const ok = parse([TEXT('a'.repeat(max))]);
  assert.deepEqual([ok.out.error, ok.out.text.length], [null, max]);
  const over = parse([TEXT('a'.repeat(max)), TEXT('b')]);
  assert.deepEqual([over.out.error, over.out.text.length], [FAILED, max]);
});

test('parser: a leading think block is stripped from the answer; one later in the text stays', () => {
  const { out } = parse([TEXT('<think>plan the '), TEXT('reply</think>\n\n'), TEXT('Answer'), 'data: [DONE]\n\n']);
  assert.equal(out.text, 'Answer');
  assert.equal(parse([TEXT('Hi <think>x</think> there')]).out.text, 'Hi <think>x</think> there');
});

test('parser: the live text never shows a think block, while it streams or when it never closes', () => {
  const seen = [];
  parse([TEXT('<thi'), TEXT('nk>secret plan'), TEXT('</think>'), TEXT('Answer')], (value) => seen.push(value));
  assert.deepEqual(seen, ['', '', '', 'Answer']);
  const open = [];
  assert.equal(parse([TEXT('<think>only thinking')], (value) => open.push(value)).out.text, '');
  assert.ok(open.every((value) => !value.includes('thinking')));
  // The close tag split across deltas, whitespace after it, and a leading space before the open tag.
  const split = [];
  parse([TEXT(' <think>a'), TEXT('b</thi'), TEXT('nk>\n  '), TEXT('Re'), TEXT('ply')], (value) => split.push(value));
  assert.deepEqual(split, ['', '', '', 'Re', 'Reply']);
});

test('tools: a model path with leading slashes and ./ segments reaches the port clean', async () => {
  const asked = [];
  const tools = createChannelTools({ projectId: 'project_alpha', fileTools: true, files: {
    list: async () => ({ ok: true, entries: [], next_cursor: null }),
    read: async (params) => { asked.push(params.path); return { ok: true, path: params.path, size: 1, text: 'x', truncated: false, binary: false }; },
  } });
  for (const raw of ['/./src/a.js/', './/src/a.js', '\\src\\a.js']) await tools.execute('read_file', JSON.stringify({ path: raw }));
  assert.deepEqual(asked, ['src/a.js', 'src/a.js', 'src/a.js']);
  assert.equal(tools.usedFiles(), true, 'a file tool ran: the reply line names project files');
});

// ---------------------------------------------------------------- request loop

const LEASE = Object.freeze({ lease_id: 'lease_1', model: 'qwen-test', model_info: { vision: false, thinking: false } });

function fakeScheduler({ created = null, watchable = true } = {}) {
  const calls = { create: [], watch: [], cancel: [], unwatch: 0 };
  let listener = null;
  return {
    calls,
    emit: (event) => listener(event),
    data: (text) => listener({ type: 'data', bytes: Buffer.from(text) }),
    done: () => listener({ type: 'state', state: 'done' }),
    body: () => JSON.parse(String(calls.create[0].options.requestBytes)),
    createJob(leaseId, options) {
      calls.create.push({ leaseId, options });
      return created || { ok: true, job: { job_id: 'job_1' } };
    },
    watchJob(jobId, fn) { calls.watch.push(jobId); listener = fn; return watchable ? () => { calls.unwatch += 1; } : null; },
    cancelJob(jobId) { calls.cancel.push(jobId); },
  };
}

const MESSAGES = [{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }];
const TOOLS = [{ type: 'function', function: { name: 'jenny_help', parameters: { type: 'object' } } }];

test('request: a text answer resolves ok with the text, streams on the lease and never cancels', async () => {
  const scheduler = fakeScheduler();
  const seen = [];
  const pending = runModelRequest({ scheduler, lease: LEASE, messages: MESSAGES, onText: (value) => seen.push(value) });
  scheduler.data(TEXT('Hello'));
  scheduler.data(`${TEXT(' world')}data: [DONE]\n\n`);
  scheduler.done();
  assert.deepEqual(await pending, { ok: true, text: 'Hello world', toolCalls: [] });
  assert.deepEqual(seen, ['Hello', 'Hello world']);
  assert.deepEqual([scheduler.calls.create[0].leaseId, scheduler.calls.create[0].options.stream], ['lease_1', true]);
  assert.deepEqual([scheduler.calls.cancel, scheduler.calls.unwatch], [[], 1]);
  const body = scheduler.body();
  assert.deepEqual([body.model, body.stream, body.max_tokens, body.messages], ['qwen-test', true, 4096, MESSAGES]);
});

test('request: a tool-call answer resolves with the assembled calls', async () => {
  const scheduler = fakeScheduler();
  const pending = runModelRequest({ scheduler, lease: LEASE, messages: MESSAGES, tools: TOOLS });
  scheduler.data(CALL(0, { id: 'c1', name: 'jenny_help', args: '{"action":' }));
  scheduler.data(CALL(0, { args: '"search","query":"roles"}' }));
  scheduler.done();
  assert.deepEqual(await pending, { ok: true, text: '',
    toolCalls: [{ id: 'c1', name: 'jenny_help', arguments: '{"action":"search","query":"roles"}' }] });
});

test('request: tools offered set tool_choice auto in the body, and no tools sends neither key', () => {
  const withTools = fakeScheduler();
  runModelRequest({ scheduler: withTools, lease: LEASE, messages: MESSAGES, tools: TOOLS });
  assert.deepEqual([withTools.body().tools, withTools.body().tool_choice], [TOOLS, 'auto']);
  const without = fakeScheduler();
  runModelRequest({ scheduler: without, lease: LEASE, messages: MESSAGES, tools: [] });
  assert.equal(Object.hasOwn(without.body(), 'tools') || Object.hasOwn(without.body(), 'tool_choice'), false);
});

test('request: an abort through the signal cancels the job and answers cancelled', async () => {
  const scheduler = fakeScheduler();
  const controller = new AbortController();
  const pending = runModelRequest({ scheduler, lease: LEASE, messages: MESSAGES, signal: controller.signal });
  scheduler.data(TEXT('partial'));
  controller.abort();
  assert.deepEqual(await pending, { ok: false, reason: 'cancelled' });
  assert.deepEqual([scheduler.calls.cancel, scheduler.calls.unwatch], [['job_1'], 1]);
  scheduler.done(); // a late event after the settle changes nothing
  assert.equal(scheduler.calls.cancel.length, 1);
});

test('request: an already aborted signal answers cancelled without creating a job', async () => {
  const scheduler = fakeScheduler();
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await runModelRequest({ scheduler, lease: LEASE, messages: MESSAGES, signal: controller.signal }), { ok: false, reason: 'cancelled' });
  assert.equal(scheduler.calls.create.length, 0);
});

test('request: a parser failure cancels the job at once and answers team_jenny_failed', async () => {
  const scheduler = fakeScheduler();
  const pending = runModelRequest({ scheduler, lease: LEASE, messages: MESSAGES });
  scheduler.data(`${TEXT('x')}data: {"error":{"message":"boom"}}\n\n`);
  assert.deepEqual(await pending, { ok: false, reason: FAILED });
  assert.deepEqual([scheduler.calls.cancel, scheduler.calls.unwatch], [['job_1'], 1]);
});

test('request: a failure frame without a trailing newline is caught when the job ends', async () => {
  const scheduler = fakeScheduler();
  const pending = runModelRequest({ scheduler, lease: LEASE, messages: MESSAGES });
  scheduler.data('data: {"error":{"message":"boom"}}');
  scheduler.done();
  assert.deepEqual(await pending, { ok: false, reason: FAILED });
});

test('request: a job that does not finish answers its own reason, or team_jenny_failed without one', async () => {
  const first = fakeScheduler();
  const timedOut = runModelRequest({ scheduler: first, lease: LEASE, messages: MESSAGES });
  first.emit({ type: 'state', state: 'failed', reason: 'team_pool_timeout' });
  assert.deepEqual(await timedOut, { ok: false, reason: 'team_pool_timeout' });
  const second = fakeScheduler();
  const bare = runModelRequest({ scheduler: second, lease: LEASE, messages: MESSAGES });
  second.emit({ type: 'state', state: 'cancelled' });
  assert.deepEqual(await bare, { ok: false, reason: FAILED });
});

test('request: a refused job, an unwatchable job and a body the engine allowlist refuses all answer ok:false', async () => {
  const refused = fakeScheduler({ created: { ok: false, error: { reason: 'team_pool_busy' } } });
  assert.deepEqual(await runModelRequest({ scheduler: refused, lease: LEASE, messages: MESSAGES }), { ok: false, reason: 'team_pool_busy' });
  const unwatched = fakeScheduler({ watchable: false });
  assert.deepEqual(await runModelRequest({ scheduler: unwatched, lease: LEASE, messages: MESSAGES }), { ok: false, reason: 'team_pool_unavailable' });
  assert.deepEqual(unwatched.calls.cancel, ['job_1']);
  const badKey = fakeScheduler();
  assert.deepEqual(await runModelRequest({ scheduler: badKey, lease: LEASE, messages: [{ Role: 'user', content: 'x' }] }), { ok: false, reason: FAILED });
  assert.equal(badKey.calls.create.length, 0);
});

// ---------------------------------------------------------------- tools

const SECRET = 'SECRET-FILE-WORDS';
const PROJECT = 'project_alpha';

// A fake reader view over `tree` ({ path: text | { binary } | { image } | { too_large } | { truncated, text } }):
// list answers every entry under `dir` (as the real listing's recursive page does), `pageSize` rows a page.
function fakeFiles(tree, { pageSize = 1000, always = false } = {}) {
  const calls = { list: [], read: [] };
  const rows = (dir) => {
    const found = new Map();
    for (const [path, value] of Object.entries(tree)) {
      if (dir && !path.startsWith(`${dir}/`)) continue;
      const parts = path.split('/');
      for (let at = 1; at < parts.length; at += 1) found.set(parts.slice(0, at).join('/'), { kind: 'dir', size: 0 });
      found.set(path, { kind: 'file', size: typeof value === 'string' ? value.length : 10 });
    }
    return [...found.entries()].filter(([path]) => !dir || path.startsWith(`${dir}/`)).sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([path, row]) => ({ path, ...row }));
  };
  return {
    calls,
    async list(params) {
      calls.list.push(params);
      const all = rows(params.dir || '');
      const entries = all.slice(params.cursor, params.cursor + pageSize);
      const next = params.cursor + pageSize;
      return { ok: true, entries, next_cursor: always || next < all.length ? next : null, total: all.length, capped: false };
    },
    async read(params) {
      calls.read.push(params);
      const value = tree[params.path];
      if (value === undefined) return { ok: false, error: { reason: 'team_project_files_not_found' } };
      if (typeof value === 'string') return { ok: true, path: params.path, size: value.length, text: value, truncated: false, binary: false };
      if (value.binary) return { ok: true, path: params.path, size: 5, text: '', truncated: false, binary: true };
      if (value.image) return { ok: true, image: true, path: params.path };
      if (value.too_large) return { ok: true, too_large: true };
      return { ok: true, path: params.path, size: 99, text: value.text, truncated: value.truncated === true, binary: false };
    },
  };
}

const toolsFor = (tree, options = {}, extra = {}) => {
  const files = fakeFiles(tree, options);
  return { files, tools: createChannelTools({ files, projectId: PROJECT, fileTools: true, ...extra }) };
};

test('offered: jenny_help always, the four file tools only for fileTools true with a port and a project id', () => {
  const files = fakeFiles({});
  assert.deepEqual(createChannelTools({}).offered, ['jenny_help']);
  assert.deepEqual(createChannelTools({ files, projectId: PROJECT, fileTools: false }).offered, ['jenny_help']);
  assert.deepEqual(createChannelTools({ files: null, projectId: PROJECT, fileTools: true }).offered, ['jenny_help']);
  assert.deepEqual(createChannelTools({ files, projectId: null, fileTools: true }).offered, ['jenny_help']);
  const full = createChannelTools({ files, projectId: PROJECT, fileTools: true });
  assert.deepEqual(full.offered, ['jenny_help', 'read_file', 'list_dir', 'glob_files', 'grep_search']);
  assert.equal(full.usedFiles(), false, 'no file tool has run yet');
  assert.deepEqual(full.offered.slice(1), FILE_TOOLS);
  assert.deepEqual(full.definitions.map((tool) => [tool.type, tool.function.name]), full.offered.map((name) => ['function', name]));
});

test('budget: one reply lists each folder once, and reads at most 400 files in all', async () => {
  const tree = {};
  for (let at = 0; at < 150; at += 1) tree[`f${String(at).padStart(3, '0')}.txt`] = 'needle';
  const { files, tools } = toolsFor(tree);
  await tools.execute('list_dir', '{}');
  await tools.execute('glob_files', '{"pattern":"*.txt"}');
  const listed = files.calls.list.length;
  await tools.execute('grep_search', '{"query":"absent"}'); // 150 reads
  await tools.execute('grep_search', '{"query":"absent"}'); // 150 more
  assert.equal(files.calls.list.length, listed, 'the top folder was listed once for the whole reply');
  await tools.execute('grep_search', '{"query":"absent"}'); // stops at the budget
  assert.equal(files.calls.read.length, 400);
  assert.match(await tools.execute('read_file', '{"path":"f000.txt"}'), /^Not available: this reply has read as many files/u);
  assert.equal(files.calls.read.length, 400);
});

test('refusals: write-like and unknown names answer Not available and never reach the port', async () => {
  const { files, tools } = toolsFor({ 'a.js': 'x' });
  const names = ['write_file', 'edit_file', 'run_command', 'bash', 'apply_patch', '', 'constructor', '__proto__', 'READ_FILE'];
  for (const name of names) {
    const answer = await tools.execute(name, '{"path":"a.js","content":"x","command":"ls"}');
    assert.match(answer, /^Not available:/u, JSON.stringify(name));
  }
  assert.deepEqual([files.calls.list.length, files.calls.read.length], [0, 0]);
  const off = toolsFor({ 'a.js': 'x' }, {}, { fileTools: false });
  assert.match(await off.tools.execute('read_file', '{"path":"a.js"}'), /^Not available:/u);
  assert.equal(off.files.calls.read.length, 0);
});

test('arguments: bad JSON, an array, null and a string answer as text; empty arguments are an empty object', async () => {
  const { files, tools } = toolsFor({ 'a.js': 'x' });
  assert.match(await tools.execute('read_file', '{not json'), /were not valid JSON/u);
  for (const bad of ['[]', 'null', '"text"', '7']) assert.match(await tools.execute('read_file', bad), /must be an object/u, bad);
  assert.equal(await tools.execute('read_file', ''), 'read_file needs a file path.');
  assert.equal(await tools.execute('read_file', '{"path":7}'), 'read_file needs a file path.');
  assert.equal(files.calls.read.length, 0);
});

const NUMBERED = Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join('\n');

test('read_file: numbered lines, a start_line and max_lines window, and the more-lines tail', async () => {
  const { files, tools } = toolsFor({ 'src/a.js': NUMBERED });
  assert.equal(await tools.execute('read_file', '{"path":"src/a.js"}'), `src/a.js (${NUMBERED.length} bytes)\n${NUMBERED.split('\n').map((l, i) => `${i + 1}: ${l}`).join('\n')}`);
  assert.equal(await tools.execute('read_file', '{"path":"src/a.js","start_line":3,"max_lines":2}'),
    `src/a.js (${NUMBERED.length} bytes)\n3: line3\n4: line4\n[more: 10 lines read]`);
  assert.match(await tools.execute('read_file', '{"path":"src/a.js","start_line":9,"max_lines":5}'), /9: line9\n10: line10$/u);
  assert.match(await tools.execute('read_file', '{"path":"src/a.js","start_line":0,"max_lines":-4}'), /\n1: line1\n/u);
  assert.deepEqual(files.calls.read[0], { project_id: PROJECT, path: 'src/a.js' });
});

test('read_file: a longer file says so, and a model-written path is cleaned before the port sees it', async () => {
  const { files, tools } = toolsFor({ 'src/a.js': { text: 'one\ntwo', truncated: true } });
  assert.match(await tools.execute('read_file', '{"path":".\\\\src\\\\a.js"}'), /\n\[more: 2 lines read of a longer file\]$/u);
  await tools.execute('read_file', '{"path":"/src/a.js/"}');
  assert.deepEqual(files.calls.read.map((call) => call.path), ['src/a.js', 'src/a.js']);
});

test('read_file: a picture, a too-large file and a binary file answer in words, never their bytes', async () => {
  const { tools } = toolsFor({ 'p.png': { image: true }, 'big.bin': { too_large: true }, 'x.bin': { binary: true } });
  assert.equal(await tools.execute('read_file', '{"path":"p.png"}'), 'p.png is a picture; channel replies cannot look at pictures.');
  assert.equal(await tools.execute('read_file', '{"path":"big.bin"}'), 'big.bin is a picture; channel replies cannot look at pictures.');
  assert.equal(await tools.execute('read_file', '{"path":"x.bin"}'), 'x.bin is a binary file.');
});

test('port failures answer Could not ...: <reason>, and a throwing port answers Not available', async () => {
  const { tools } = toolsFor({});
  assert.equal(await tools.execute('read_file', '{"path":"gone.js"}'), 'Could not read gone.js: team_project_files_not_found');
  const failing = createChannelTools({ projectId: PROJECT, fileTools: true, files: {
    list: async () => ({ ok: false, error: { reason: 'team_project_files_denied' } }),
    read: async () => { throw new Error(`boom ${SECRET}`); } } });
  assert.equal(await failing.execute('list_dir', '{"path":"src"}'), 'Could not list src: team_project_files_denied');
  assert.equal(await failing.execute('list_dir', '{}'), 'Could not list the project folder: team_project_files_denied');
  assert.equal(await failing.execute('glob_files', '{"pattern":"*.js"}'), 'Could not list the project: team_project_files_denied');
  assert.equal(await failing.execute('grep_search', '{"query":"x"}'), 'Could not list the project: team_project_files_denied');
  const thrown = await failing.execute('read_file', '{"path":"a.js"}');
  assert.equal(thrown, 'Not available: read_file failed');
  assert.equal(thrown.includes(SECRET), false);
});

const TREE = { 'a.txt': 'aa', 'README.md': 'r', 'top.js': 't', 'src/b.js': 'bb', 'src/notes.md': 'n', 'src/deep/c.js': 'cc', 'docs/guide/readme.md': 'g' };

test('list_dir: shows only direct children, folders with a slash, files with a size, and passes dir to the port', async () => {
  const { files, tools } = toolsFor(TREE);
  assert.equal(await tools.execute('list_dir', '{}'), ['README.md (1 bytes)', 'a.txt (2 bytes)', 'docs/', 'src/', 'top.js (1 bytes)'].join('\n'));
  assert.equal(await tools.execute('list_dir', '{"path":"./src/"}'), ['src/b.js (2 bytes)', 'src/deep/', 'src/notes.md (1 bytes)'].join('\n'));
  assert.equal(await tools.execute('list_dir', '{"path":"src/deep"}'), 'src/deep/c.js (2 bytes)');
  assert.equal(await tools.execute('list_dir', '{"path":"nothing"}'), 'nothing is empty.');
  assert.equal(Object.hasOwn(files.calls.list[0], 'dir'), false);
  assert.deepEqual([files.calls.list[1].dir, files.calls.list[1].project_id], ['src', PROJECT]);
});

test('list_dir: walks the pages by cursor, and stops at ten pages however long the port goes on', async () => {
  const paged = toolsFor(TREE, { pageSize: 2 });
  await paged.tools.execute('list_dir', '{}');
  assert.deepEqual(paged.files.calls.list.map((call) => call.cursor), [0, 2, 4, 6, 8, 10]);
  const endless = toolsFor(TREE, { pageSize: 1, always: true });
  await endless.tools.execute('list_dir', '{}');
  assert.equal(endless.files.calls.list.length, 10);
});

test('glob_files: ** crosses folders, a bare pattern matches the base name, a slash pattern matches the whole path', async () => {
  const { tools } = toolsFor(TREE);
  assert.equal(await tools.execute('glob_files', '{"pattern":"**/*.js"}'), 'src/b.js\nsrc/deep/c.js\ntop.js');
  assert.equal(await tools.execute('glob_files', '{"pattern":"*.md"}'), 'README.md\ndocs/guide/readme.md\nsrc/notes.md');
  assert.equal(await tools.execute('glob_files', '{"pattern":"src/*.js"}'), 'src/b.js');
  assert.equal(await tools.execute('glob_files', '{"pattern":"src/**/*.js"}'), 'src/b.js\nsrc/deep/c.js');
  assert.equal(await tools.execute('glob_files', '{"pattern":"src"}'), 'No file matches src.');
  assert.equal(await tools.execute('glob_files', '{"pattern":"  "}'), 'glob_files needs a pattern.');
});

test('glob_files: more than 200 matches list 200 and count the rest; globExpression escapes regex characters', async () => {
  const many = Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`f/${String(i).padStart(3, '0')}.js`, 'x']));
  const answer = await toolsFor(many).tools.execute('glob_files', '{"pattern":"**/*.js"}');
  assert.deepEqual([answer.split('\n').length, answer.endsWith('\n[5 more]')], [201, true]);
  assert.equal(globExpression('a.txt').test('aXtxt'), false);
  assert.equal(globExpression('a?c.txt').test('abc.txt'), true);
  assert.equal(globExpression('(x)[1]+.js').test('(x)[1]+.js'), true);
  assert.equal(globExpression('*.js').test('src/b.js'), false);
});

test('glob: `**/` is no folder or any folders, `***` is `**`, and a backtracking-shaped pattern stays linear', () => {
  assert.deepEqual(['a.js', 'x/a.js', 'x/y/a.js', 'xa.js'].map((path) => globExpression('**/a.js').test(path)), [true, true, true, false]);
  assert.deepEqual(['src/a.js', 'src/x/y/a.js', 'srca.js'].map((path) => globExpression('src/**/a.js').test(path)), [true, true, false]);
  assert.equal(globExpression('a***z').test('a/b/z'), true);
  assert.equal(globExpression('a*z').test('a/z'), false);
  const started = Date.now();
  assert.equal(globExpression(`${'*a'.repeat(30)}*b`).test('a'.repeat(4000)), false);
  assert.equal(globExpression(`${'**/'.repeat(40)}x`).test(`${'d/'.repeat(1500)}y`), false);
  assert.ok(Date.now() - started < 2000, 'no catastrophic backtracking');
});

test('a listing that stops at its page cap says so after list_dir, glob_files and grep_search answers', async () => {
  const cut = '\n[listing cut: the project has more files than one reply can list]';
  const endless = toolsFor(TREE, { pageSize: 1, always: true });
  assert.ok((await endless.tools.execute('list_dir', '{}')).endsWith(cut));
  assert.ok((await endless.tools.execute('glob_files', '{"pattern":"*.none"}')).endsWith(cut));
  assert.ok((await endless.tools.execute('grep_search', '{"query":"zzz-nothing"}')).endsWith(cut));
  assert.ok(!(await toolsFor(TREE).tools.execute('list_dir', '{}')).includes('listing cut'));
});

test('grep_search: plain text, case-insensitive, regex metacharacters match literally and never throw', async () => {
  const { files, tools } = toolsFor({ 'a.js': 'axxb\nthe a.*b form\nfoo(bar)\nHELLO world', 'bin.dat': { binary: true } });
  assert.equal(await tools.execute('grep_search', '{"query":"a.*b"}'), 'a.js:2: the a.*b form');
  assert.equal(await tools.execute('grep_search', '{"query":"("}'), 'a.js:3: foo(bar)');
  assert.equal(await tools.execute('grep_search', '{"query":"[unclosed"}'), 'No match for "[unclosed".');
  assert.equal(await tools.execute('grep_search', '{"query":" hello "}'), 'a.js:4: HELLO world');
  assert.equal(await tools.execute('grep_search', '{"query":""}'), 'grep_search needs words to search for.');
  assert.deepEqual(files.calls.list.at(-1).project_id, PROJECT);
});

test('grep_search: path limits the search to one folder, and a long line is clipped to 200 characters', async () => {
  const { tools } = toolsFor({ 'a/x.js': 'needle one', 'b/y.js': `needle ${'z'.repeat(300)}` });
  assert.equal(await tools.execute('grep_search', '{"query":"needle","path":"a"}'), 'a/x.js:1: needle one');
  const clipped = await tools.execute('grep_search', '{"query":"needle","path":"b"}');
  assert.equal(clipped, `b/y.js:1: needle ${'z'.repeat(193)}`);
});

test('grep_search: at most 50 matches, 200 files read and 4 MiB of text searched', async () => {
  const lots = toolsFor({ 'a.js': Array.from({ length: 100 }, (_, i) => `hit ${i}`).join('\n'), 'b.js': 'hit b' });
  const answer = await lots.tools.execute('grep_search', '{"query":"hit"}');
  assert.deepEqual([answer.split('\n').length, lots.files.calls.read.length], [50, 1]);
  const wide = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`f${String(i).padStart(3, '0')}.txt`, i === 240 ? 'needle' : 'plain']));
  const byFiles = toolsFor(wide);
  assert.equal(await byFiles.tools.execute('grep_search', '{"query":"needle"}'), 'No match for "needle" in the files searched.');
  assert.equal(byFiles.files.calls.read.length, 200);
  const big = 'q'.repeat(1.5 * 1024 * 1024);
  const bySize = toolsFor({ 'f1.txt': big, 'f2.txt': big, 'f3.txt': big, 'f4.txt': 'needle' });
  assert.equal(await bySize.tools.execute('grep_search', '{"query":"needle"}'), 'No match for "needle" in the files searched.');
  assert.equal(bySize.files.calls.read.length, 3);
});

test('results are cut to the byte bound on a character boundary, never inside a multi-byte character', async () => {
  const max = LIMITS.JENNY_TOOL_RESULT_MAX_BYTES;
  for (const pad of ['', 'a', 'aa']) {
    const { tools } = toolsFor({ 'e.txt': `${pad}${'€'.repeat(20000)}` });
    const answer = await tools.execute('read_file', '{"path":"e.txt"}');
    assert.equal(Buffer.byteLength(answer, 'utf8') <= max, true, `pad ${pad.length}: ${Buffer.byteLength(answer, 'utf8')} bytes`);
    assert.match(answer, /€\n\[cut: the result was longer than 16384 bytes\]$/u);
    assert.equal(answer.includes('�'), false);
  }
  const small = await toolsFor({ 'e.txt': 'short' }).tools.execute('read_file', '{"path":"e.txt"}');
  assert.equal(small.includes('[cut:'), false);
});

const GUIDE_PAGES = [{ page: 'teams', title: 'Teams' }];
function fakeGuide() {
  const calls = [];
  return { calls, search: (query) => { calls.push(['search', query]); return GUIDE_PAGES; }, read: (page) => { calls.push(['read', page]); return { page, text: 'body' }; } };
}

test('jenny_help: search and read go to the guide trimmed and bounded, and answer its JSON', async () => {
  const guide = fakeGuide();
  const tools = createChannelTools({ guide });
  assert.equal(await tools.execute('jenny_help', '{"action":"search","query":"  roles  "}'), JSON.stringify(GUIDE_PAGES));
  assert.equal(await tools.execute('jenny_help', `{"action":"read","page":" teams ${'x'.repeat(100)}"}`), JSON.stringify({ page: `teams ${'x'.repeat(58)}`, text: 'body' }));
  await tools.execute('jenny_help', `{"action":"search","query":"${'q'.repeat(300)}"}`);
  assert.deepEqual(guide.calls.map(([kind, value]) => [kind, value.length]), [['search', 5], ['read', 64], ['search', 200]]);
  const noGuide = 'jenny_help needs action "search" with a query, or action "read" with a page.';
  for (const args of ['{}', '{"action":"search"}', '{"action":"search","query":"  "}', '{"action":"read"}', '{"action":"delete","query":"x"}']) {
    assert.equal(await tools.execute('jenny_help', args), noGuide, args);
  }
  assert.equal(guide.calls.length, 3);
});

test('jenny_help: with no guide it says so, and a throwing guide answers Not available without its message', async () => {
  assert.equal(await createChannelTools({ guide: null }).execute('jenny_help', '{"action":"search","query":"x"}'),
    'Not available: the guide is not bundled with this host');
  const broken = createChannelTools({ guide: { search() { throw new Error(`boom ${SECRET}`); }, read() { return {}; } } });
  assert.equal(await broken.execute('jenny_help', '{"action":"search","query":"x"}'), 'Not available: jenny_help failed');
});

test('the parts write nothing to the console, whatever the file text or a failure carried', async (t) => {
  const spies = ['log', 'info', 'warn', 'error', 'debug'].map((name) => t.mock.method(console, name, () => {}));
  const { tools } = toolsFor({ 'a.js': `${SECRET}\nline` });
  await tools.execute('read_file', '{"path":"a.js"}');
  await tools.execute('grep_search', `{"query":"${SECRET}"}`);
  await tools.execute('write_file', '{}');
  parse([TEXT(SECRET), 'data: {"error":{"message":"x"}}\n\n']);
  assert.equal(spies.reduce((sum, spy) => sum + spy.mock.callCount(), 0), 0);
});
