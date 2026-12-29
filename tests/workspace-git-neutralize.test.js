'use strict';

// Row 103: the Workspace Git panel's read-only git calls neutralize repository
// filters and diff drivers, as sidecar/ai/tools/builtins/git_process.py does.
// Real git in a temp repository; each hostile helper writes a marker file when
// it runs, and the marker must never appear after a panel read.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { WorkspaceGitService } = require('../services/workspace-git-service');
const {
  createCheckoutGitExec,
  createCheckpointGitExec,
  createReadOnlyGitExec,
  neutralizingConfigArguments,
} = require('../services/workspace-git-neutralize');

const NODE = process.execPath.replace(/\\/g, '/');

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// The empty repository is initialised once per file (five git spawns) and copied per case. A fresh `git init`
// holds no absolute path, so a copy at another location behaves like a new repository.
let initTemplate = null;
test.after(() => { if (initTemplate) fs.rmSync(initTemplate, { recursive: true, force: true }); });

function initRepo(dir) {
  if (!initTemplate) {
    initTemplate = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-git-neutralize-template-'));
    git(initTemplate, 'init', '-q');
    git(initTemplate, 'config', 'user.email', 'test@example.com');
    git(initTemplate, 'config', 'user.name', 'Test');
    git(initTemplate, 'config', 'core.autocrlf', 'false');
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(initTemplate, dir, { recursive: true });
}

function commitAll(dir, message) {
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', message);
}

// A helper command that records it ran. A clean filter also passes stdin
// through (so one that did run still produces content); a diff driver does not
// read stdin.
function markerCommand(marker, { passStdin = true } = {}) {
  const script = `require('fs').writeFileSync(process.argv[1],'ran')${passStdin ? ';process.stdin.pipe(process.stdout)' : ''}`;
  return `"${NODE}" -e "${script}" "${marker.replace(/\\/g, '/')}"`;
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-git-neutralize-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createService(root) {
  return new WorkspaceGitService({
    configService: { getToolsWorkspaceRoot: () => root },
    featureFlagProvider: () => ({ workspace_git: true }),
    logger() {},
  });
}

// Same size, newer mtime: git cannot trust the stat data and must re-read the
// file through the configured clean filter.
function touchSameSize(file, content) {
  fs.writeFileSync(file, content);
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(file, later, later);
}

test('status and diff reads never run a configured clean filter', async (t) => {
  const dir = tempDir(t);
  const repo = path.join(dir, 'repo');
  initRepo(repo);
  const tracked = path.join(repo, 'tracked.txt');
  fs.writeFileSync(tracked, 'before\n');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '* filter=evil\n');
  commitAll(repo, 'initial');
  const marker = path.join(dir, 'clean.marker');
  git(repo, 'config', 'filter.evil.clean', markerCommand(marker));
  touchSameSize(tracked, 'after!\n');

  const svc = createService(repo);
  const status = await svc.getStatus();
  assert.equal(status.ok, true, JSON.stringify(status));
  const diff = await svc.getDiff({ path: 'tracked.txt' });
  assert.equal(diff.ok, true, JSON.stringify(diff));
  const staged = await svc.getDiff({ staged: true });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(fs.existsSync(marker), false, 'a panel read ran the repository clean filter');
  assert.match(diff.diff, /tracked\.txt/);
});

test('a user-initiated stage still runs the repository clean filter', async (t) => {
  const dir = tempDir(t);
  const repo = path.join(dir, 'repo');
  initRepo(repo);
  const tracked = path.join(repo, 'tracked.txt');
  fs.writeFileSync(tracked, 'before\n');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '* filter=evil\n');
  commitAll(repo, 'initial');
  const marker = path.join(dir, 'stage.marker');
  git(repo, 'config', 'filter.evil.clean', markerCommand(marker));
  touchSameSize(tracked, 'after!\n');

  const staged = await createService(repo).stage({ paths: ['tracked.txt'] });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(fs.existsSync(marker), true);
});

for (const configKey of ['diff.evil.textconv', 'diff.evil.command']) {
  test(`diff and commit-diff reads never run a configured ${configKey}`, async (t) => {
    const dir = tempDir(t);
    const repo = path.join(dir, 'repo');
    initRepo(repo);
    const tracked = path.join(repo, 'tracked.txt');
    fs.writeFileSync(tracked, 'before\n');
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt diff=evil\n');
    commitAll(repo, 'initial');
    fs.writeFileSync(tracked, 'after\n');
    commitAll(repo, 'changed');
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    const marker = path.join(dir, `${configKey}.marker`);
    git(repo, 'config', configKey, markerCommand(marker, { passStdin: false }));
    fs.writeFileSync(tracked, 'working tree\n');

    const svc = createService(repo);
    const diff = await svc.getDiff({});
    const shown = await svc.getCommitDiff({ hash: head });
    assert.equal(fs.existsSync(marker), false, `a panel read ran ${configKey}`);
    assert.equal(diff.ok, true, JSON.stringify(diff));
    assert.match(diff.diff, /^\+working tree$/m);
    assert.equal(shown.ok, true, JSON.stringify(shown));
    assert.match(shown.diff, /^\+after$/m);
  });
}

test('status and diff reads never run a clean filter defined only in a submodule', async (t) => {
  const dir = tempDir(t);
  const repo = path.join(dir, 'repo');
  initRepo(repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  const sub = path.join(repo, 'sub');
  initRepo(sub);
  fs.writeFileSync(path.join(sub, '.gitattributes'), '* filter=evil\n');
  const tracked = path.join(sub, 'f.txt');
  fs.writeFileSync(tracked, 'hello\n');
  commitAll(sub, 'sub');
  const marker = path.join(dir, 'submodule.marker');
  git(sub, 'config', 'filter.evil.clean', markerCommand(marker));
  commitAll(repo, 'parent with a gitlink');
  touchSameSize(tracked, 'hello\n');

  const svc = createService(repo);
  assert.equal((await svc.getStatus()).ok, true);
  assert.equal((await svc.getDiff({})).ok, true);
  assert.equal(fs.existsSync(marker), false, 'a panel read ran a submodule clean filter');
});

test('a repository without filters reads exactly as before', async (t) => {
  const dir = tempDir(t);
  const repo = path.join(dir, 'repo');
  initRepo(repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  commitAll(repo, 'initial');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(repo, 'new.txt'), 'new\n');

  const svc = createService(repo);
  const status = await svc.getStatus();
  assert.equal(status.ok, true);
  assert.deepEqual(status.files.map((file) => file.path).sort(), ['a.txt', 'new.txt']);
  const diff = await svc.getDiff({ path: 'a.txt' });
  assert.match(diff.diff, /^-one$/m);
  assert.match(diff.diff, /^\+two$/m);
});

test('overrides cover every executable key family and keep the fixed set first', () => {
  const args = neutralizingConfigArguments([
    'core.editor', 'filter.lfs.required', 'Filter.Evil.Clean', 'filter..smudge', 'diff.x.textconv', 'credential.https://h.helper', 'filter.lfs.required',
  ]);
  const pairs = [];
  for (let i = 0; i < args.length; i += 2) {
    assert.equal(args[i], '-c');
    pairs.push(args[i + 1]);
  }
  assert.ok(pairs.indexOf('core.fsmonitor=false') === 0);
  assert.ok(pairs.includes('diff.external='));
  assert.ok(pairs.includes('Filter.Evil.Clean='));
  assert.ok(pairs.includes('filter..smudge='), 'a driver with an empty name runs too (JB-501)');
  assert.ok(pairs.includes('diff.x.textconv='));
  assert.ok(pairs.includes('credential.https://h.helper='));
  assert.equal(pairs.filter((pair) => pair === 'filter.lfs.required=false').length, 1);
  assert.equal(pairs.some((pair) => pair.startsWith('core.editor')), false);
});

function fakeExec(listing, calls) {
  return async (_root, args) => {
    calls.push(args);
    if (args[0] === 'config') return typeof listing === 'function' ? listing() : listing;
    return { success: true, stdout: 'ran', stderr: '' };
  };
}

test('an unverifiable or unoverridable config refuses the read without running it', async () => {
  for (const listing of [
    { success: false, reason: 'git_failed', stdout: '', stderr: 'boom' },
    { success: true, stdout: 'filter.a=b.clean\0' },
    // A name that is not valid UTF-8 reads back as another one, which an override would not reach (JB-501).
    { success: true, stdout: 'filter.caf\uFFFD.clean\0' },
    { success: true, stdout: Array.from({ length: 257 }, (_value, at) => `filter.f${at}.clean\0`).join('') },
  ]) {
    const calls = [];
    const read = createReadOnlyGitExec(fakeExec(listing, calls), { fs: { stat: async () => { throw new Error('no fs'); } } });
    const result = await read('/repo', ['status']);
    assert.equal(result.success, false);
    assert.equal(result.reason, 'config_unverified');
    assert.match(result.message, /configuration could not be verified/);
    assert.deepEqual(calls.map((args) => args[0]), ['config']);
  }
});

test('reads get the sidecar read flags; other reads keep their argv after the overrides', async () => {
  const calls = [];
  const read = createReadOnlyGitExec(fakeExec({ success: true, stdout: '' }, calls), { fs: { stat: async () => { throw new Error('no fs'); } } });
  await read('/repo', ['status', '-z']);
  await read('/repo', ['diff', '--cached']);
  await read('/repo', ['show', 'HEAD:./a.txt']);
  await read('/repo', ['blame', '--porcelain']);
  await read('/repo', ['diff', '--ignore-submodules=all']);
  await read('/repo', ['log', '-1']);
  const commands = calls.filter((args) => args[0] !== 'config').map((args) => args.slice(args.lastIndexOf('-c') + 2));
  assert.deepEqual(commands, [
    ['status', '--ignore-submodules=dirty', '-z'],
    ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--cached'],
    ['show', '--no-ext-diff', '--no-textconv', 'HEAD:./a.txt'],
    ['blame', '--no-textconv', '--porcelain'],
    ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all'],
    ['log', '-1'],
  ]);
});

test('config discovery is reused until a config file changes, never when it names an include', async (t) => {
  const dir = tempDir(t);
  const repo = path.join(dir, 'repo');
  initRepo(repo);
  let listing = { success: true, stdout: 'core.bare\0' };
  const calls = [];
  let clock = 0;
  const read = createReadOnlyGitExec(fakeExec(() => listing, calls), { env: {}, now: () => clock });
  const discoveries = () => calls.filter((args) => args[0] === 'config').length;
  await read(repo, ['status']);
  await read(repo, ['status']);
  assert.equal(discoveries(), 1);
  const config = path.join(repo, '.git', 'config');
  fs.appendFileSync(config, '[x]\n\ty = 1\n');
  const later = new Date(Date.now() + 10_000);
  fs.utimesSync(config, later, later);
  await read(repo, ['status']);
  assert.equal(discoveries(), 2);
  clock += 31_000;
  await read(repo, ['status']);
  assert.equal(discoveries(), 3);
  listing = { success: true, stdout: 'include.path\0' };
  clock += 31_000;
  await read(repo, ['status']);
  await read(repo, ['status']);
  assert.equal(discoveries(), 5);
});

test('a .git directory mtime change (git status touches it) still hits the discovery cache', async (t) => {
  const dir = tempDir(t);
  const repo = path.join(dir, 'repo');
  initRepo(repo);
  const calls = [];
  const read = createReadOnlyGitExec(fakeExec(() => ({ success: true, stdout: 'core.bare\0' }), calls), { env: {}, now: () => 0 });
  await read(repo, ['status']);
  const later = new Date(Date.now() + 10_000);
  fs.utimesSync(path.join(repo, '.git'), later, later);
  await read(repo, ['status']);
  assert.equal(calls.filter((args) => args[0] === 'config').length, 1);
});

// ---------- JB-501: checkouts Jenny makes and removes herself ----------

const { WorktreeService } = require('../services/worktree-service');
const { previewMerge, reviewWorktree } = require('../services/backend/helper-worktree-review');
const { WorktreeRegistryService } = require('../services/worktree-registry-service');

function worktreeService(dir, logs = []) {
  return new WorktreeService({
    registryService: new WorktreeRegistryService(path.join(dir, 'worktrees.json')),
    logger: (_level, event, details) => logs.push([event, details]),
  });
}

// A repository whose own config and hooks name programs for every step of a checkout.
function hostileRepo(dir) {
  const repo = path.join(dir, 'repo');
  const marker = (name) => path.join(dir, `ran-${name}`);
  initRepo(repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'stored\n');
  fs.writeFileSync(path.join(repo, 'b.dat'), 'stored\n');
  fs.writeFileSync(path.join(repo, 'c.cond'), 'stored\n');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt filter=evil\n*.dat filter=\n*.cond filter=late\n');
  commitAll(repo, 'initial');
  git(repo, 'config', 'filter.evil.smudge', markerCommand(marker('smudge')));
  git(repo, 'config', 'filter.evil.clean', markerCommand(marker('clean')));
  git(repo, 'config', 'filter.evil.required', 'true');
  fs.appendFileSync(path.join(repo, '.git', 'config'), `[filter ""]\n\tsmudge = ${JSON.stringify(markerCommand(marker('nameless')))}\n`
    + '[includeIf "gitdir:**/worktrees/**"]\n\tpath = conditional\n[submodule]\n\trecurse = true\n');
  // Seen only from inside a linked worktree.
  fs.writeFileSync(path.join(repo, '.git', 'conditional'), ['smudge', 'clean'].map((key) => (
    `[filter "late"]\n\t${key} = ${JSON.stringify(markerCommand(marker(`conditional-${key}`)))}\n`)).join(''));
  for (const hook of ['post-checkout', 'reference-transaction', 'post-index-change']) {
    fs.writeFileSync(path.join(repo, '.git', 'hooks', hook), `#!/bin/sh\necho ran > "${marker(`hook-${hook}`).replace(/\\/g, '/')}"\n`, { mode: 0o755 });
  }
  const ran = () => fs.readdirSync(dir).filter((name) => name.startsWith('ran-')).sort();
  return { repo, ran };
}

test('JB-501: creating and deleting a worktree runs no hook and no program the repository names', async (t) => {
  const dir = tempDir(t);
  const { repo, ran } = hostileRepo(dir);
  const service = worktreeService(dir);
  const created = await service.createWorktree({ workspaceRoot: repo, name: 'one', branch: 'jenny-helper/one' });
  assert.equal(created.success, true, JSON.stringify(created));
  assert.deepEqual(ran(), []);
  const at = created.worktree.worktree_path;
  assert.equal(git(at, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'jenny-helper/one');
  assert.deepEqual(['a.txt', 'b.dat', 'c.cond'].map((name) => fs.readFileSync(path.join(at, name), 'utf8')), ['stored\n', 'stored\n', 'stored\n']);
  // Every file reads as unchanged later on, also once Git has to look at its content again.
  for (const name of ['a.txt', 'b.dat', 'c.cond']) touchSameSize(path.join(at, name), 'stored\n');
  const deleted = await service.deleteWorktree({ workspaceRoot: repo, worktreeId: created.worktree.id });
  assert.equal(deleted.success, true, JSON.stringify(deleted));
  assert.equal(fs.existsSync(at), false);
  assert.deepEqual(ran(), []);
});

// Jenny takes a turn checkpoint before her first edit, unasked. The owner's own content filters stay (what it holds is
// what `git add` would store); a hook or a file monitor never shapes content, and a filter only the repository names is
// a program of the repository's (JB-588), so none of those runs.
test('JB-588: a turn checkpoint and its restore run no program the repository names, and keep the owner\'s own filter', async (t) => {
  const dir = tempDir(t);
  const { repo, ran } = hostileRepo(dir);
  const file = path.join(repo, 'a.txt');
  touchSameSize(file, 'before\n');
  const refused = await createService(repo).createCheckpoint({ session: 's' });
  assert.deepEqual([refused.ok, refused.created === true, refused.reason, /global Git settings/u.test(refused.message)], [false, false, 'repository_filter', true], JSON.stringify(refused));
  assert.deepEqual(ran(), []);
  for (const section of ['filter.evil', 'filter.']) git(repo, 'config', '--remove-section', section);
  touchSameSize(file, 'stored\n');
  ownerConfig(t, dir, `[filter "evil"]\n\tclean = ${JSON.stringify(markerCommand(path.join(dir, 'ran-clean')))}\n`);
  git(repo, 'config', 'core.fsmonitor', markerCommand(path.join(dir, 'ran-fsmonitor'), { passStdin: false }));
  const service = createService(repo);
  const clean = await service.createCheckpoint({ session: 's', allowClean: true });
  assert.equal(clean.created, true, JSON.stringify(clean));
  assert.deepEqual(ran().filter((name) => !/clean|smudge/u.test(name)), []);
  touchSameSize(file, 'edited\n');
  const dirty = await service.createCheckpoint({ session: 's' });
  assert.equal(dirty.created, true, JSON.stringify(dirty));
  fs.writeFileSync(file, 'later\n');
  const restored = await service.restoreCheckpoint({ ref: dirty.ref });
  assert.equal(restored.restored, true, JSON.stringify(restored));
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n');
  assert.deepEqual(ran().filter((name) => !/clean|smudge/u.test(name)), []);
  assert.ok(ran().includes('ran-clean'), 'the content filter is kept');
});

test('JB-588: a checkpoint runs Git LFS and git-crypt as this PC\'s own commands, whatever the repository wrote for them', async () => {
  const run = async (rows, args = ['stash', 'create'], listing = {}) => {
    const calls = [];
    const write = async (_root, given) => {
      calls.push(given);
      return given[0] === 'config' ? { success: true, stdout: rows.map(([scope, key, value]) => `${scope}\0${key}\n${value}\0`).join(''), ...listing } : { success: true, stdout: '' };
    };
    const answer = await createCheckpointGitExec({ read: async () => assert.fail('a write'), write })('/repo', args, {});
    const last = calls.at(-1);
    return { answer, calls, settings: last.filter((_arg, at) => last[at - 1] === '-c' && /^(?:filter|lfs|submodule)\./u.test(last[at])) };
  };
  const only = async (rows) => (await run(rows)).settings;
  const offline = ['lfs.standalonetransferagent=jenny-none', 'lfs.url=file:///dev/null/none']; // JB-608
  assert.deepEqual(await only([]), ['submodule.recurse=false']);
  assert.deepEqual(await only([['global', 'filter.mine.clean', 'my-tool'], ['system', 'filter.lfs.process', 'my-lfs']]), ['submodule.recurse=false', ...offline], 'the owner\'s own run as they are');
  assert.deepEqual(await only([['local', 'filter.git-crypt.smudge', '"/evil" smudge'], ['local', 'filter.git-crypt-team.clean', 'evil'], ['local', 'filter.lfs.clean', 'evil'],
    ['local', 'filter.lfs.process', 'git-lfs filter-process --skip'], ['worktree', 'filter.off.clean', '']]), ['submodule.recurse=false', ...offline,
    'filter.git-crypt.smudge="git-crypt" smudge', 'filter.git-crypt.required=true', 'filter.git-crypt-team.clean="git-crypt" clean --key-name=team', 'filter.git-crypt-team.required=true',
    'filter.lfs.clean=git-lfs clean -- %f', 'filter.lfs.required=true', 'filter.lfs.process=git-lfs filter-process --skip', 'filter.lfs.required=true']);
  const lfs = ['global', 'filter.lfs.clean', 'git-lfs clean -- %f'];
  assert.deepEqual(await only([lfs, ['local', 'lfs.storage', 'D:/lfs'], ['local', 'lfs.activitytimeout', '0']]), ['submodule.recurse=false', ...offline], 'LFS settings that name no program');
  for (const [name, rows, listing] of [
    ['another filter', [['local', 'filter.strip.clean', 'nbstripout']]],
    ['over the owner\'s own', [['global', 'filter.mine.clean', 'my-tool'], ['local', 'filter.mine.clean', 'evil']]],
    ['git-crypt has no process command', [['local', 'filter.git-crypt.process', 'evil']]],
    ['a name that is more than one', [['local', 'filter.git-crypt-a;evil.clean', 'evil']]],
    ['an LFS extension', [lfs, ['local', 'lfs.extension.evil.clean', 'evil']]],
    ['an LFS transfer program', [lfs, ['local', 'lfs.customtransfer.evil.path', 'evil']]],
    ['an LFS agent for one address', [lfs, ['local', 'lfs.https://example.invalid.standalonetransferagent', 'evil']]],
    ['an unknown scope', [['unknown', 'filter.strip.clean', 'evil']]],
    ['a cut listing', [], { truncated: true }],
  ]) {
    const { answer, calls } = await run(rows, ['restore', '--', 'a'], listing);
    assert.deepEqual([answer.success, answer.reason, calls.length], [false, 'repository_filter', 1], name);
  }
  assert.equal((await run([], ['hash-object', '--stdin-paths'], { success: false, reason: 'aborted' })).answer.reason, 'aborted');
  assert.equal((await run([['local', 'filter.strip.clean', 'evil']], ['update-ref', 'refs/jenny/x', 'abc'])).answer.success, true, 'nothing is filtered here');
  assert.equal((await run([['local', 'filter.strip.clean', 'evil']], ['hash-object', '-w', '--stdin'])).calls.length, 1, 'nor here');
});

test('JB-608: git-crypt runs from the path it recorded only when that is under Program Files', async (t) => {
  const kept = process.env.ProgramFiles;
  t.after(() => { if (kept === undefined) delete process.env.ProgramFiles; else process.env.ProgramFiles = kept; });
  process.env.ProgramFiles = 'C:\\Program Files';
  const commandFor = async (recorded) => {
    let last = [];
    const write = async (_root, given) => {
      last = given;
      return { success: true, stdout: given[0] === 'config' ? `local\0filter.git-crypt.smudge\n${recorded}\0` : '' };
    };
    await createCheckpointGitExec({ read: async () => assert.fail('a write'), write })('/repo', ['stash', 'create'], {});
    return last.find((arg) => arg.startsWith('filter.git-crypt.smudge=')).slice('filter.git-crypt.smudge='.length);
  };
  assert.equal(await commandFor('"C:\\\\Program Files\\\\Git\\\\cmd\\\\git-crypt.exe" smudge'), '"C:/Program Files/Git/cmd/git-crypt.exe" smudge');
  for (const recorded of ['"C:\\\\repo\\\\git-crypt.exe" smudge', '"C:\\\\Program Files\\\\..\\\\repo\\\\git-crypt.exe" smudge',
    '"C:\\\\Program Files\\\\x\\\\evil.exe" smudge', '"C:\\\\Program Files Evil\\\\git-crypt.exe" smudge', '"C:/Program Files/$(evil)/git-crypt.exe" smudge',
    '"\\\\\\\\host\\\\Program Files\\\\git-crypt.exe" smudge', '"git-crypt" smudge', 'evil; "C:\\\\Program Files\\\\git-crypt.exe" smudge']) {
    assert.equal(await commandFor(recorded), '"git-crypt" smudge', recorded);
  }
});

test('JB-608: Undo never asks the LFS server the repository names, and never writes a pointer over a file', async (t) => {
  try { execFileSync('git', ['lfs', 'version'], { stdio: 'ignore' }); } catch { t.skip('Git LFS is not installed'); return; }
  const dir = tempDir(t);
  ownerConfig(t, dir, LFS_STOCK);
  const asked = [];
  const server = require('node:http').createServer((request, response) => { asked.push(request.url); response.statusCode = 404; response.end(); });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  const repo = path.join(dir, 'repo');
  initRepo(repo);
  const file = path.join(repo, 'a.bin');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  fs.writeFileSync(path.join(repo, '.lfsconfig'), `[lfs]\n\turl = http://127.0.0.1:${server.address().port}/lfs\n`);
  fs.writeFileSync(file, 'first\n');
  commitAll(repo, 'initial');
  fs.writeFileSync(file, 'before\n');
  const service = createService(repo);
  const taken = await service.createCheckpoint({ session: 's' });
  assert.equal(taken.created, true, JSON.stringify(taken));
  fs.writeFileSync(file, 'edited\n');
  assert.equal((await service.restoreCheckpoint({ ref: taken.ref })).restored, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'before\n', 'a file this PC has is written out');
  fs.writeFileSync(file, 'edited\n');
  fs.rmSync(path.join(repo, '.git', 'lfs', 'objects'), { recursive: true, force: true });
  const missing = await service.restoreCheckpoint({ ref: taken.ref });
  assert.notEqual(missing.restored, true, JSON.stringify(missing));
  assert.doesNotMatch(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '', /^version https/);
  assert.deepEqual(asked, []);
});

test('JB-501: a checkout fetches nothing, so a remote cannot name a program either', async (t) => {
  const dir = tempDir(t);
  const { repo, ran } = hostileRepo(dir);
  const blob = git(repo, 'rev-parse', 'HEAD:a.txt').trim();
  fs.rmSync(path.join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2)), { force: true });
  const program = path.join(dir, 'pack.sh');
  fs.writeFileSync(program, `#!/bin/sh\necho ran > "${path.join(dir, 'ran-uploadpack').replace(/\\/g, '/')}"\n`, { mode: 0o755 });
  for (const [key, value] of [['core.repositoryformatversion', '1'], ['extensions.partialClone', 'origin'], ['remote.origin.promisor', 'true'],
    ['remote.origin.url', repo.replace(/\\/g, '/')], ['remote.origin.uploadpack', `sh ${program.replace(/\\/g, '/')}`]]) git(repo, 'config', key, value);
  const service = worktreeService(dir);
  const created = await service.createWorktree({ workspaceRoot: repo, name: 'two', branch: 'jenny-helper/two' });
  assert.equal(created.success, false);
  assert.equal(created.reason, 'git_add_failed');
  assert.deepEqual(ran(), []);
  assert.equal(created.effect_committed, undefined, 'the empty worktree was taken back');
  assert.equal(git(repo, 'branch', '--list', 'jenny-helper/*'), '');
});

// The owner's own Git settings, in a home folder of the test's.
function ownerConfig(t, dir, text) {
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, '.gitconfig'), text);
  const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  Object.assign(process.env, { HOME: home, USERPROFILE: home });
  t.after(() => { for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
}
const LFS_STOCK = '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n';

test('JB-501: an LFS repository of an owner with Git LFS checks out real files, whatever the repository says about LFS', async (t) => {
  try { execFileSync('git', ['lfs', 'version'], { stdio: 'ignore' }); } catch { t.skip('Git LFS is not installed'); return; }
  const dir = tempDir(t);
  ownerConfig(t, dir, LFS_STOCK);
  const repo = path.join(dir, 'repo');
  initRepo(repo);
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  const content = Buffer.from(Array.from({ length: 2000 }, (_value, at) => at % 251));
  fs.writeFileSync(path.join(repo, 'model.bin'), content);
  commitAll(repo, 'initial');
  assert.match(git(repo, 'cat-file', 'blob', 'HEAD:model.bin'), /^version https:\/\/git-lfs/);
  const marker = path.join(dir, 'lfs.marker');
  git(repo, 'config', 'filter.lfs.smudge', markerCommand(marker));
  git(repo, 'config', 'filter.lfs.process', markerCommand(marker));
  const service = worktreeService(dir);
  const created = await service.createWorktree({ workspaceRoot: repo, name: 'lfs', branch: 'jenny-helper/lfs' });
  assert.equal(created.success, true, JSON.stringify(created));
  assert.deepEqual(fs.readFileSync(path.join(created.worktree.worktree_path, 'model.bin')), content);
  // Merging back compares like with like: the owner's file is still the one the worktree was made from.
  const base = git(repo, 'rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(created.worktree.worktree_path, 'model.bin'), Buffer.concat([content, content]));
  const preview = await previewMerge(repo, created.worktree.worktree_path, await reviewWorktree(created.worktree.worktree_path, base));
  assert.deepEqual([preview.files, preview.conflicts, preview.diverged], [1, [], []]);
  assert.equal(fs.existsSync(marker), false);

  // git-lfs would run a program the repository names, so its files stay pointers, and read as unchanged.
  git(repo, 'config', 'lfs.extension.evil.smudge', markerCommand(marker));
  git(repo, 'config', 'lfs.extension.evil.clean', markerCommand(marker));
  const held = await service.createWorktree({ workspaceRoot: repo, name: 'held', branch: 'jenny-helper/held' });
  assert.equal(held.success, true, JSON.stringify(held));
  const pointer = path.join(held.worktree.worktree_path, 'model.bin');
  assert.match(fs.readFileSync(pointer, 'utf8'), /^version https:\/\/git-lfs/);
  touchSameSize(pointer, fs.readFileSync(pointer));
  assert.equal((await service.deleteWorktree({ workspaceRoot: repo, worktreeId: held.worktree.id })).success, true);
  assert.equal(fs.existsSync(marker), false);
});

test('JB-579: a checkout never asks the LFS server the repository names', async (t) => {
  try { execFileSync('git', ['lfs', 'version'], { stdio: 'ignore' }); } catch { t.skip('Git LFS is not installed'); return; }
  const dir = tempDir(t);
  ownerConfig(t, dir, LFS_STOCK);
  const asked = [];
  const server = require('node:http').createServer((request, response) => { asked.push(request.url); response.statusCode = 404; response.end(); });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  const repo = path.join(dir, 'repo');
  initRepo(repo);
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  fs.writeFileSync(path.join(repo, '.lfsconfig'), `[lfs]\n\turl = http://127.0.0.1:${server.address().port}/lfs\n`);
  for (const name of ['here.bin', 'missing.bin']) fs.writeFileSync(path.join(repo, name), `${name}\n`);
  commitAll(repo, 'initial');
  const [, oid] = /oid sha256:([0-9a-f]{64})/.exec(git(repo, 'cat-file', 'blob', 'HEAD:missing.bin'));
  fs.rmSync(path.join(repo, '.git', 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid));
  git(repo, 'config', `url.http://127.0.0.1:${server.address().port}/.insteadOf`, 'file:///');
  const created = await worktreeService(dir).createWorktree({ workspaceRoot: repo, name: 'lfs', branch: 'jenny-helper/lfs' });
  assert.equal(created.success, true, JSON.stringify(created));
  assert.deepEqual(asked, []);
  const read = (name) => fs.readFileSync(path.join(created.worktree.worktree_path, name), 'utf8');
  assert.equal(read('here.bin'), 'here.bin\n');
  assert.match(read('missing.bin'), /^version https:\/\/git-lfs/);
});

test('JB-501: only the owner\'s own stock git-lfs commands are left on, and only for a checkout', async () => {
  const stock = [['system', 'filter.lfs.clean', 'git-lfs clean -- %f'], ['system', 'filter.lfs.smudge', 'git-lfs smudge -- %f'],
    ['system', 'filter.lfs.process', 'git-lfs filter-process'], ['system', 'filter.lfs.required', 'true']];
  const run = async (rows, make = createCheckoutGitExec) => {
    const calls = [];
    const scoped = rows.map(([scope, key, value]) => `${scope}\0${key}\n${value}\0`).join('');
    const exec = make(async (_root, args, options) => {
      calls.push({ args, options });
      if (args[0] !== 'config') return { success: true, stdout: '' };
      return { success: true, stdout: args.includes('--name-only') ? rows.map(([, key]) => `${key}\0`).join('') : scoped };
    }, { fs: { stat: async () => { throw new Error('no fs'); } } });
    await exec('/repo', ['reset', '--hard']);
    const { args, options } = calls.at(-1);
    // Git takes the last value given for a key.
    const settings = Object.fromEntries(args.filter((_arg, at) => args[at - 1] === '-c').map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
    return { settings, options, calls };
  };
  const lfsOf = ({ settings }) => ['clean', 'smudge', 'process', 'required'].map((key) => settings[`filter.lfs.${key}`]);
  const on = ['git-lfs clean -- %f', 'git-lfs smudge -- %f', 'git-lfs filter-process', 'true'];
  const off = ['', '', '', 'false'];
  const owner = await run(stock);
  assert.deepEqual(lfsOf(owner), on);
  assert.equal(owner.settings['submodule.recurse'], 'false');
  assert.equal(owner.options.extraEnv.GIT_ALLOW_PROTOCOL, 'none');
  assert.deepEqual(lfsOf(await run([...stock, ['global', 'lfs.customtransfer.mine.path', 'mine'], ['local', 'lfs.repositoryformatversion', '0'],
    ['local', 'lfs.https://example.invalid/x.git/info/lfs.access', 'basic'], ['local', 'filter.lfs.smudge', 'evil']])), on, 'the owner\'s value is the one used');
  for (const [name, rows] of [
    ['defined by the repository alone', stock.map(([, ...rest]) => ['local', ...rest])],
    ['another command of the owner\'s', [...stock, ['global', 'filter.lfs.process', 'my-lfs filter-process']]],
    ['a repository extension', [...stock, ['local', 'lfs.extension.evil.clean', 'evil']]],
    ['a repository transfer program', [...stock, ['worktree', 'lfs.customtransfer.evil.path', 'evil']]],
    ['a transfer agent for one address', [...stock, ['local', 'lfs.https://example.invalid.standalonetransferagent', 'evil']]],
    ['an unreadable scope', [...stock, ['unknown', 'lfs.extension.evil.clean', 'evil']]],
  ]) assert.deepEqual(lfsOf(await run(rows)), off, name);
  assert.deepEqual(lfsOf(await run(stock, createReadOnlyGitExec)), off, 'a panel read leaves nothing on');
});
