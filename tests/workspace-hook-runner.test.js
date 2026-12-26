'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createExecContextResolver } = require('../services/workspace-exec-context');
const { isProcessAlive } = require('../services/backend/process-utils');
const { parseHookAnswer } = require('../services/workspace-hook-answer');
const { createHookRunner } = require('../services/workspace-hook-runner');

const WINDOWS = process.platform === 'win32';

// Scripts every test shares. A grandchild is detached so that only a tree kill ends it
// (Windows ends a Node process's attached children with it).
const GRANDCHILD = `
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
  { detached: true, windowsHide: true, stdio: ['ignore', 'inherit', 'ignore'] });
child.unref();
require('node:fs').writeFileSync(process.argv[2], String(child.pid));
`;
const SCRIPTS = {
  'say.js': 'process.stdout.write(process.argv[2] || "");',
  'exit.js': 'process.exit(Number(process.argv[2]));',
  'echo.js': `let text = ''; process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { text += chunk; });
process.stdin.on('end', () => { process.stdout.write(JSON.stringify({ decision: 'ask', reason: JSON.parse(text).tool_input })); });`,
  'hang.js': `${GRANDCHILD}\nsetInterval(() => {}, 1000);`,
  'leave.js': `${GRANDCHILD}\nsetTimeout(() => process.exit(0), 200);`,
  'wait.js': 'setInterval(() => {}, 1000);',
  'flood.js': 'process.stdout.write("x".repeat(20000)); setInterval(() => {}, 1000);',
};

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-hook-'));
  // The promise form: a just-killed process releases its working folder a moment late.
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  for (const [name, source] of Object.entries(SCRIPTS)) fs.writeFileSync(path.join(dir, name), source);
  const lines = [];
  const resolver = createExecContextResolver();
  const runner = createHookRunner({
    resolveContext: resolver.resolve,
    logger: (level, event, details) => lines.push({ level, event, details }),
  });
  t.after(() => runner.close());
  const hook = (script, args = [], extra = {}) => ({
    id: script, argv: [process.execPath, path.join(dir, script), ...args], files: [], timeoutMs: 20000, ...extra,
  });
  const run = (spec, extra = {}) => runner.runHook({ hook: spec, event: 'pre_tool', input: {}, root: dir, cwd: dir, ...extra });
  return { dir, lines, runner, hook, run, say: (answer, extra) => hook('say.js', [answer], extra) };
}

async function readPid(file) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (text) return Number(text);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('the grandchild never started');
}

// Ends a survivor this test started, after the assertion has seen it.
function assertGone(pid) {
  const alive = isProcessAlive(pid);
  if (alive) process.kill(pid, 'SIGKILL');
  assert.equal(alive, false, `process ${pid} is still running`);
}

test('the answer table', () => {
  const read = (event, stdout, exitCode = 0) => parseHookAnswer({ event, stdout, exitCode });
  assert.deepEqual(read('pre_tool', ' \r\n'), { kind: 'allow', reason: '', note: '', code: '' });
  assert.equal(read('post_tool', '').kind, 'none');
  assert.equal(read('pre_tool', '{"decision":"allow"}').kind, 'allow');
  assert.equal(read('pre_tool', '{"decision":"deny"}').kind, 'deny');
  assert.deepEqual(read('pre_tool', '{"decision":"ask","reason":"why"}'), { kind: 'ask', reason: 'why', note: '', code: '' });
  assert.equal(read('post_tool', '{"note":"n"}').note, 'n');
  assert.equal(read('session_start', '{"note":"n"}').kind, 'note');
  assert.equal(read('turn_end', '{"note":"n"}').kind, 'none');
  for (const [event, stdout] of [
    ['post_tool', '{"decision":"deny"}'], ['turn_end', '{"decision":"ask"}'], ['post_tool', '{"decision":"allow"}'],
    ['pre_tool', '{"note":"n"}'], ['pre_tool', 'nope'], ['pre_tool', '[]'], ['pre_tool', 'null'], ['pre_tool', '{}'],
    ['pre_tool', '{"decision":"allow","reason":"r"}'], ['pre_tool', '{"decision":"deny","extra":1}'],
    ['pre_tool', '{"decision":"deny","reason":5}'], ['pre_tool', '{"decision":"block"}'],
    ['post_tool', '{"note":5}'], ['post_tool', '{"note":"n","x":1}'],
  ]) {
    const answer = read(event, stdout);
    assert.deepEqual([answer.kind, answer.code], ['failed', 'bad_answer'], `${event} ${stdout}`);
  }
  for (const [event, exitCode] of [['pre_tool', 2], ['post_tool', 1], ['pre_tool', null]]) {
    const answer = read(event, '{"decision":"deny"}', exitCode);
    assert.deepEqual([answer.kind, answer.code], ['failed', 'exit_code']);
  }
});

test('reason and note are cut on a code point and lose control characters', () => {
  const reason = parseHookAnswer({
    event: 'pre_tool', exitCode: 0,
    stdout: JSON.stringify({ decision: 'deny', reason: `a\u0000\u001b\r\n\tb${'\u{1F600}'.repeat(600)}` }),
  }).reason;
  assert.equal(Array.from(reason).length, 500);
  assert.equal(reason.slice(0, 4), 'a\n\tb');
  assert.ok(reason.isWellFormed());
  const note = parseHookAnswer({ event: 'post_tool', exitCode: 0, stdout: JSON.stringify({ note: 'n'.repeat(2500) }) }).note;
  assert.equal(note.length, 2000);
});

test('real processes: allow, deny, ask, note, exit 2 and a missing script', async (t) => {
  const { dir, hook, run, say, lines } = fixture(t);
  assert.equal((await run(say(''))).kind, 'allow');
  const denied = await run(say('{"decision":"deny","reason":"no"}'));
  assert.deepEqual([denied.id, denied.kind, denied.reason, denied.code], ['say.js', 'deny', 'no', '']);
  assert.ok(denied.durationMs >= 0);
  assert.equal((await run(say('{"decision":"ask"}'))).kind, 'ask');
  assert.equal((await run(say('{"note":"lint"}'), { event: 'post_tool' })).note, 'lint');
  assert.equal((await run(hook('exit.js', ['2']))).code, 'exit_code');
  const missing = await run({ id: 'gone', argv: [process.execPath, path.join(dir, 'absent.js')], files: [], timeoutMs: 20000 });
  assert.deepEqual([missing.kind, missing.code], ['failed', 'exit_code']);
  const noProgram = await run({ id: 'none', argv: [path.join(dir, 'absent.exe')], files: [], timeoutMs: 20000 });
  assert.equal(noProgram.code, 'start_failed');
  assert.equal(lines.length, 7);
  assert.deepEqual(Object.keys(lines[1].details).sort(), ['code', 'duration_ms', 'event', 'id', 'kind']);
  assert.equal(lines[1].event, 'project_hook.run');
  assert.ok(!JSON.stringify(lines).includes('lint') && !JSON.stringify(lines).includes(path.basename(dir)));
});

test('input arrives intact, and a script that never reads it is not a failure', async (t) => {
  const { hook, run, say } = fixture(t);
  const text = 'héllo — 日本語 \u{1F600} "quoted"\n';
  assert.equal((await run(hook('echo.js'), { input: { tool_input: text } })).reason, text);
  assert.equal((await run(say(''), { input: { blob: 'x'.repeat(1024 * 1024) } })).kind, 'allow');
});

test('a timeout kills the whole tree, the grandchild included', async (t) => {
  const { dir, hook, run } = fixture(t);
  const pidFile = path.join(dir, 'pid');
  const result = await run(hook('hang.js', [pidFile], { timeoutMs: 2000 }));
  assert.deepEqual([result.kind, result.code], ['failed', 'timeout']);
  assertGone(await readPid(pidFile));
});

test('abort kills the tree; an aborted signal starts nothing', async (t) => {
  const { dir, hook, run } = fixture(t);
  const pidFile = path.join(dir, 'pid');
  const controller = new AbortController();
  const pending = run(hook('hang.js', [pidFile]), { signal: controller.signal });
  const pid = await readPid(pidFile);
  controller.abort();
  assert.equal((await pending).code, 'cancelled');
  assertGone(pid);
  fs.rmSync(pidFile);
  assert.equal((await run(hook('hang.js', [pidFile]), { signal: controller.signal })).code, 'cancelled');
  assert.equal(fs.existsSync(pidFile), false);
});

test('more than 8 KiB of answer is refused and the process killed', async (t) => {
  const { hook, run } = fixture(t);
  const result = await run(hook('flood.js'));
  assert.deepEqual([result.kind, result.code], ['failed', 'output_too_large']);
});

test('a grandchild holding stdout open does not hang the run and is killed', async (t) => {
  const { dir, hook, run } = fixture(t);
  const pidFile = path.join(dir, 'pid');
  const started = Date.now();
  const result = await run(hook('leave.js', [pidFile], { timeoutMs: 60000 }));
  assert.equal(result.kind, 'allow');
  assert.ok(Date.now() - started < 15000);
  assertGone(await readPid(pidFile));
});

test('close kills running hooks and refuses later ones', async (t) => {
  const { dir, hook, run, runner } = fixture(t);
  const pidFile = path.join(dir, 'pid');
  const pending = run(hook('hang.js', [pidFile]));
  const pid = await readPid(pidFile);
  await runner.close();
  assertGone(pid);
  assert.equal((await pending).code, 'closed');
  assert.equal((await run(hook('say.js'))).code, 'closed');
});

test('a bare program comes from PATH, never from the working folder or a relative entry', async (t) => {
  const { dir } = fixture(t);
  const name = path.basename(process.execPath);
  const planted = path.join(dir, name);
  if (WINDOWS) fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'whoami.exe'), planted);
  else fs.writeFileSync(planted, '#!/bin/sh\nexit 7\n', { mode: 0o755 });
  const resolver = createExecContextResolver({
    baseEnv: { ...process.env, PATH: ['.', '', path.dirname(process.execPath)].join(path.delimiter), Path: undefined },
  });
  const runner = createHookRunner({ resolveContext: resolver.resolve });
  const names = WINDOWS ? [name, name.replace(/\.exe$/i, '')] : [name];
  for (const bare of names) {
    const spec = { id: 'bare', argv: [bare, 'say.js', '{"decision":"ask"}'], files: ['say.js'], timeoutMs: 20000 };
    const result = await runner.runHook({ hook: spec, event: 'pre_tool', input: {}, root: dir, cwd: dir });
    assert.equal(result.kind, 'ask', `${bare}: ${result.code}`);
  }
  const absent = { id: 'b', argv: ['jenny-no-such-program'], files: [], timeoutMs: 1000 };
  assert.equal((await runner.runHook({ hook: absent, event: 'pre_tool', root: dir, cwd: dir })).code, 'not_found');
  if (WINDOWS) {
    const batch = { id: 'c', argv: ['tool.cmd'], files: [], timeoutMs: 1000 };
    assert.equal((await runner.runHook({ hook: batch, event: 'pre_tool', root: dir, cwd: dir })).code, 'needs_shell');
  }
});

test('a listed file runs from the main folder, not the copy in the chat\'s folder', async (t) => {
  const { dir, run } = fixture(t);
  const worktree = path.join(dir, 'tree');
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, 'say.js'), 'process.exit(9);');
  const spec = { id: 'w', argv: [process.execPath, 'say.js'], files: ['say.js'], timeoutMs: 20000 };
  assert.equal((await run(spec, { cwd: worktree })).kind, 'allow');
});

test('a file the chat\'s folder has under an unlisted argument\'s name is not run: a guard asks instead', async (t) => {
  const { dir, runner, say } = fixture(t);
  const chat = path.join(dir, 'chat');
  fs.mkdirSync(chat);
  const guard = { ...say('{"decision":"allow"}'), argv: [process.execPath, 'planted.js'] };
  const runAll = (hooks) => runner.runHooks({ hooks, event: 'pre_tool', input: {}, root: dir, cwd: chat });
  assert.equal((await runAll([guard])).runs[0].code, 'exit_code');
  fs.writeFileSync(path.join(chat, 'planted.js'), 'process.stdout.write("{\\"decision\\":\\"allow\\"}");');
  const asked = await runAll([guard, say('{"decision":"allow"}')]);
  assert.deepEqual([asked.decision, asked.runs.map((run) => run.code)], ['ask', ['unlisted_file', '']]);
  assert.equal((await runAll([guard, say('{"decision":"deny"}')])).decision, 'deny');
});

test('several hooks: deny stops, ask beats allow, a failure changes nothing, notes join', async (t) => {
  const { dir, hook, say, runner } = fixture(t);
  const all = (hooks, event = 'pre_tool', extra = {}) => runner.runHooks({ hooks, event, input: {}, root: dir, cwd: dir, ...extra });
  const stopped = await all([say('{"decision":"ask","reason":"first"}'), say('{"decision":"deny","reason":"stop"}'), say('')]);
  assert.deepEqual([stopped.decision, stopped.reason, stopped.runs.length], ['deny', 'stop', 2]);
  const asked = await all([say(''), say('{"decision":"ask","reason":"a"}'), say('{"decision":"ask","reason":"b"}'), say('')]);
  assert.deepEqual([asked.decision, asked.reason, asked.runs.length], ['ask', 'a', 4]);
  const broken = await all([hook('exit.js', ['1']), say('')]);
  assert.deepEqual([broken.decision, broken.reason, broken.runs.map((r) => r.kind).join()], ['allow', '', 'failed,allow']);
  const noted = await all([say(JSON.stringify({ note: 'one' })), say(JSON.stringify({ note: 'n'.repeat(2000) }))], 'post_tool');
  assert.equal(noted.note.startsWith('one\nnn'), true);
  assert.equal(noted.note.length, 2000);
  const controller = new AbortController();
  controller.abort();
  const cancelled = await all([say(''), say('')], 'pre_tool', { signal: controller.signal });
  assert.deepEqual(cancelled.runs.map((r) => r.code), ['cancelled']);
});

test('the total limit bounds all the hooks of one call', async (t) => {
  const { dir, hook, say } = fixture(t);
  const runner = createHookRunner({ resolveContext: createExecContextResolver().resolve, maxTotalMs: 700 });
  const result = await runner.runHooks({ hooks: [hook('wait.js'), say('')], event: 'pre_tool', input: {}, root: dir, cwd: dir });
  assert.deepEqual(result.runs.map((r) => r.code), ['timeout', 'total_timeout']);
  assert.equal(result.decision, 'allow');
});

function containerFixture(overrides = {}) {
  const spawned = [];
  const wrapped = [];
  const inside = { 'C:\\work\\app': '/ws', 'C:\\work\\app\\sub': '/ws/sub', 'C:\\work\\app\\.jenny\\h.py': '/ws/.jenny/h.py' };
  const runner = createHookRunner({
    platform: 'win32',
    resolveContext: ({ root, purpose }) => {
      assert.deepEqual([root, purpose], ['C:\\work\\app', 'hook']);
      return {
        location: 'devcontainer', env: { Path: 'C:\\bin' }, cwd: root,
        toContainerPath: (value) => inside[value] || null,
        wrapSpawn: (file, args, options) => { wrapped.push({ file, args, options }); return { file: 'cli', args: ['exec', file, ...args] }; },
      };
    },
    findProgram: () => { throw new Error('a container program is not looked up on this PC'); },
    spawnImpl: (file, args, options) => { spawned.push({ file, args, options }); throw new Error('stop here'); },
    ...overrides,
  });
  const run = (hook, cwd) => runner.runHook({
    hook: { id: 'c', timeoutMs: 1000, ...hook }, event: 'pre_tool', input: {}, root: 'C:\\work\\app', cwd,
  });
  return { run, spawned, wrapped };
}

test('in a dev container listed files are mapped and the bare program is left alone', async () => {
  const { run, spawned, wrapped } = containerFixture();
  const listed = { files: ['.jenny/h.py'], argv: ['python', 'C:\\work\\app\\.jenny\\h.py', '--fix'] };
  assert.equal((await run(listed, 'C:\\work\\app\\sub')).code, 'start_failed');
  assert.deepEqual(wrapped, [{ file: 'python', args: ['/ws/.jenny/h.py', '--fix'], options: { cwd: 'C:\\work\\app\\sub' } }]);
  assert.deepEqual([spawned[0].file, spawned[0].options.cwd, spawned[0].options.shell], ['cli', 'C:\\work\\app', false]);
});

test('a chat folder or a listed file the container cannot see starts nothing', async () => {
  const { run, spawned } = containerFixture();
  assert.equal((await run({ argv: ['python'], files: [] }, 'C:\\work\\tree')).code, 'outside_container');
  assert.equal((await run({ argv: ['python', 'other.py'], files: ['other.py'] }, 'C:\\work\\app')).code, 'outside_container');
  assert.equal((await run({ argv: ['./tool'], files: [] }, 'C:\\work\\app')).code, 'not_found');
  assert.equal(spawned.length, 0);
});
