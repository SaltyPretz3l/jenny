'use strict';

// Row 222: the safe runner gives each run one temp folder, points its test
// processes at it, removes it after a green run, keeps it after a failed one,
// and sweeps the folders of runners that are gone.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const tempRoot = require('../scripts/run-node-tests-safe-temp-root');
const safeRunner = require('../scripts/run-node-tests-safe');

const RUNNER_PATH = path.join(__dirname, '..', 'scripts', 'run-node-tests-safe.js');
const { TEMP_ROOT_ENV_VAR } = tempRoot;

function base(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-temp-root-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function open(baseDir, extra = {}) {
  const lines = [];
  const env = {};
  const root = tempRoot.openRunTempRoot({ env, baseDir, pid: 4242, now: () => 1_000, isPidAlive: () => true, log: (line) => lines.push(line), ...extra });
  return { root, env, lines };
}

test('a run makes its folder, names it for the children, and removes it after a green run', (t) => {
  const baseDir = base(t);
  const { root, env, lines } = open(baseDir);
  assert.equal(root.owned, true);
  assert.equal(root.dir, path.join(baseDir, 'jenny-test-run-4242-1000'));
  assert.equal(fs.statSync(root.dir).isDirectory(), true);
  assert.equal(env[TEMP_ROOT_ENV_VAR], root.dir);
  const child = tempRoot.withRunTempRoot({ PATH: 'x', [TEMP_ROOT_ENV_VAR]: root.dir, TEMP: 'old' });
  assert.deepEqual([child.TEMP, child.TMP, child.TMPDIR, child.PATH], [root.dir, root.dir, root.dir, 'x']);
  fs.mkdirSync(path.join(root.dir, 'jenny-leaked-abc', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(root.dir, 'jenny-leaked-abc', 'deep', 'f.txt'), 'x');
  root.close({ keep: false });
  assert.equal(fs.existsSync(root.dir), false);
  assert.equal(TEMP_ROOT_ENV_VAR in env, false, 'the name leaves the environment with the folder');
  assert.deepEqual(lines, []);
});

test('the run folder sits under the temp folder\'s real path, so no test sees an 8.3 alias', (t) => {
  const real = base(t);
  const seen = [];
  const { root } = open('C:\\Users\\RUNNER~1\\Temp', { realpath: (dir) => { seen.push(dir); return real; } });
  assert.deepEqual(seen, ['C:\\Users\\RUNNER~1\\Temp']);
  assert.equal(root.dir, path.join(real, 'jenny-test-run-4242-1000'));
  root.close({ keep: false });
  const fallback = open(real, { realpath: () => { throw new Error('ENOENT'); } }).root;
  assert.equal(fallback.dir, path.join(real, 'jenny-test-run-4242-1000'), 'an unreadable real path keeps the folder as given');
  fallback.close({ keep: false });
});

test('with no run folder named, the child environment is left alone', () => {
  const env = { TEMP: 'a', TMP: 'b' };
  assert.deepEqual(tempRoot.withRunTempRoot(env), { TEMP: 'a', TMP: 'b' });
});

test('a failed run keeps its folder and says where it is', (t) => {
  const baseDir = base(t);
  const { root, lines } = open(baseDir);
  fs.writeFileSync(path.join(root.dir, 'fixture.json'), '{}');
  root.close({ keep: true });
  assert.equal(fs.existsSync(path.join(root.dir, 'fixture.json')), true);
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes(root.dir), lines[0]);
});

test('the next run sweeps a dead runner\'s folder and an aged one, and leaves a live runner\'s and other names', (t) => {
  const baseDir = base(t);
  const dead = path.join(baseDir, 'jenny-test-run-111-5');
  const live = path.join(baseDir, 'jenny-test-run-222-5');
  const aged = path.join(baseDir, 'jenny-test-run-333-5');
  const other = path.join(baseDir, 'jenny-truncate-abc');
  const file = path.join(baseDir, 'jenny-test-run-444-5');
  for (const dir of [dead, live, aged, other]) fs.mkdirSync(path.join(dir, 'inner'), { recursive: true });
  fs.writeFileSync(file, 'a file with a run folder name');
  const old = new Date(Date.now() - tempRoot.STALE_ROOT_MS - 60_000);
  fs.utimesSync(aged, old, old);
  const { root } = open(baseDir, { now: () => Date.now(), isPidAlive: (pid) => pid === 222 || pid === 333 || pid === 4242 });
  assert.equal(fs.existsSync(dead), false, 'a dead runner');
  assert.equal(fs.existsSync(aged), false, 'older than any run can be: a reused pid');
  assert.equal(fs.existsSync(live), true, 'a live runner in another worktree');
  assert.equal(fs.existsSync(other), true);
  assert.equal(fs.existsSync(file), true, 'only folders are swept');
  root.close({ keep: false });
});

test('a runner started inside a run uses its parent\'s folder and removes nothing', (t) => {
  const baseDir = base(t);
  const parent = open(baseDir).root;
  const lines = [];
  const nested = tempRoot.openRunTempRoot({ env: { [TEMP_ROOT_ENV_VAR]: parent.dir }, baseDir, pid: 9, now: () => 2, isPidAlive: () => false, log: (line) => lines.push(line) });
  assert.equal(nested.owned, false);
  assert.equal(nested.dir, parent.dir);
  nested.close({ keep: false });
  assert.equal(fs.existsSync(parent.dir), true, 'the nested close leaves the parent folder; its sweep did not run either');
  assert.deepEqual(fs.readdirSync(baseDir), [path.basename(parent.dir)]);
  parent.close({ keep: false });
});

test('a folder that cannot be made or removed never fails the run', (t) => {
  const baseDir = base(t);
  const lines = [];
  const log = (line) => lines.push(line);
  const missing = tempRoot.openRunTempRoot({ env: {}, baseDir: path.join(baseDir, 'no', 'such', 'base'), pid: 1, now: () => 1, isPidAlive: () => true, log,
    mkdir: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } });
  assert.equal(missing.dir, null);
  assert.deepEqual(tempRoot.withRunTempRoot({ TEMP: 'a' }), { TEMP: 'a' });
  missing.close({ keep: false });
  const { root } = open(baseDir, { log, remove: () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } });
  root.close({ keep: false });
  assert.equal(lines.length, 2);
  assert.ok(/EACCES/.test(lines[0]) && /EBUSY/.test(lines[1]), lines.join('\n'));
});

test('--keep-temp is parsed, and the runner\'s child environment carries the run folder', (t) => {
  assert.equal(safeRunner.parseArgs(['tests/repo-hygiene.test.js']).keepTemp, false);
  assert.equal(safeRunner.parseArgs(['--keep-temp', 'tests/repo-hygiene.test.js']).keepTemp, true);
  const before = process.env[TEMP_ROOT_ENV_VAR];
  t.after(() => { if (before === undefined) delete process.env[TEMP_ROOT_ENV_VAR]; else process.env[TEMP_ROOT_ENV_VAR] = before; });
  process.env[TEMP_ROOT_ENV_VAR] = 'X:\\run-folder';
  const env = safeRunner.buildChildEnv();
  assert.deepEqual([env.TEMP, env.TMP, env.TMPDIR], ['X:\\run-folder', 'X:\\run-folder', 'X:\\run-folder']);
});

// The real runner over two tiny test files that each leave a temp folder behind.
function runRunner(t, fileName, extraArgs = []) {
  const work = base(t);
  const tempBase = path.join(work, 'temp');
  fs.mkdirSync(tempBase);
  const leak = "const fs = require('fs'); const os = require('os'); const path = require('path');\n"
    + "fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-leak-'));\n";
  fs.writeFileSync(path.join(work, 'pass.test.js'), `${leak}require('node:test')('passes', () => {});\n`);
  fs.writeFileSync(path.join(work, 'fail.test.js'), `${leak}require('node:test')('fails', () => { throw new Error('no'); });\n`);
  const env = { ...process.env, TEMP: tempBase, TMP: tempBase, TMPDIR: tempBase };
  delete env[TEMP_ROOT_ENV_VAR];
  const result = spawnSync(process.execPath, [RUNNER_PATH, '--no-lock', ...extraArgs, fileName], {
    cwd: work, encoding: 'utf8', timeout: 60_000, env, windowsHide: true,
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}`, tempBase };
}

test('end to end: a green run leaves nothing in the temp folder', (t) => {
  const { status, output, tempBase } = runRunner(t, 'pass.test.js');
  assert.equal(status, 0, output);
  assert.deepEqual(fs.readdirSync(tempBase), [], output);
});

test('end to end: a failed run keeps its folder with what the test left, and prints it', (t) => {
  const { status, output, tempBase } = runRunner(t, 'fail.test.js');
  assert.notEqual(status, 0, output);
  const kept = fs.readdirSync(tempBase);
  assert.equal(kept.length, 1, output);
  assert.match(kept[0], /^jenny-test-run-\d+-\d+$/);
  assert.equal(fs.readdirSync(path.join(tempBase, kept[0])).filter((name) => name.startsWith('jenny-leak-')).length, 1);
  assert.ok(output.includes(path.join(tempBase, kept[0])), output);
});

test('end to end: --keep-temp keeps a green run\'s folder', (t) => {
  const { status, output, tempBase } = runRunner(t, 'pass.test.js', ['--keep-temp']);
  assert.equal(status, 0, output);
  assert.equal(fs.readdirSync(tempBase).length, 1, output);
});
