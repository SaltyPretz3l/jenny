'use strict';

// new-test-file: Git from a phone with Full control (row 277, G19), over the real Git service, a real repository and a
// second one it is pushed to.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { createRemoteGitAdapter } = require('../../services/remote/remote-git-adapter');
const { cleanupTrackedResources, createTrackedTempDir } = require('../helpers/resource-cleanup');
const { buildCommittedRepo, createGitTemplates, runGit } = require('../helpers/git-template-repo');
const { OTHER, PHONE, codeWorld } = require('./helpers/remote-code-world');

const SECRET = 'TOP-SECRET-VALUE';
const templates = createGitTemplates();
test.after(() => templates.dispose());
test.afterEach(async () => cleanupTrackedResources());

async function rig() {
  const root = await templates.copy('base', (dir) => buildCommittedRepo(dir, { 'a.txt': 'one\n', 'b.txt': 'two\n', '.env': `KEY=${SECRET}\n`, 'c.txt': 'three\n' }), 'jenny-remote-git-');
  const world = codeWorld(root, { trash: async (target) => fs.rmSync(target) });
  const adapter = createRemoteGitAdapter(world);
  const call = (name, params = {}, target = { project_id: 'p1' }) => adapter.handlers[`git.${name}`](PHONE, { ...target, ...params }, {});
  async function settled() {
    for (let tries = 0; tries < 600; tries += 1) {
      const { job } = await call('status');
      if (job?.state !== 'running') return job;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('the job never ended');
  }
  return {
    ...world, root, call, settled, dispose: adapter.dispose,
    told: (name, params, target) => world.wordOf(() => call(name, params, target)),
    put: (name, text) => fs.writeFileSync(path.join(root, name), text),
    disk: (name) => fs.readFileSync(path.join(root, name), 'utf8'),
  };
}

test('status, change, stage, unstage and discard, with a private file only named', async () => {
  const w = await rig();
  w.put('a.txt', 'uno\n');
  w.put('new.txt', 'fresh\n');
  w.put('.env', `KEY=${SECRET}2\n`);
  const status = await w.call('status', {}, { session_id: 's1' });
  assert.equal(status.branch, 'main');
  assert.deepEqual(status.files.map((row) => [row.path, row.staged, row.private === true]).sort(), [['.env', false, true], ['a.txt', false, false], ['new.txt', false, false]]);
  assert.deepEqual([status.upstream.state, status.remotes, status.job], ['none', [], null]);

  const change = await w.call('diff', { path: 'a.txt' });
  assert.match(change.diff.unified, /-one\n\+uno/);
  assert.deepEqual([change.diff.added, change.diff.removed], [1, 1]);
  assert.match((await w.call('diff', { path: 'new.txt' })).diff.unified, /\+fresh/);
  const hidden = await w.call('diff', { path: '.env' });
  assert.equal(hidden.diff.sensitive, true);
  assert.equal(JSON.stringify(hidden).includes(SECRET), false);
  for (const name of ['stage', 'unstage', 'discard']) assert.equal(await w.told(name, { paths: ['a.txt', '.env'] }), 'desktop_only/private_file', name);
  for (const name of ['../a.txt', 'b.txt', '--all', 'nothing.txt']) assert.equal(await w.told('stage', { paths: [name] }), 'not_found/no_file', name);

  const staged = await w.call('stage', { paths: ['a.txt', 'new.txt'] });
  assert.deepEqual(staged.files.filter((row) => row.staged).map((row) => row.path).sort(), ['a.txt', 'new.txt']);
  const back = await w.call('unstage', { paths: ['a.txt', 'new.txt'] });
  assert.equal(back.files.some((row) => row.staged), false);
  await w.call('discard', { paths: ['a.txt', 'new.txt'] });
  assert.equal(w.disk('a.txt'), 'one\n');
  assert.deepEqual(w.state.trashed.map((target) => path.basename(target)), ['new.txt'], 'a new file goes to the recycle bin');
  assert.match(w.disk('.env'), /VALUE2/);
});

test('a renamed file is unstaged whole, and neither name of a private one is shown', async () => {
  const w = await rig();
  await runGit(w.root, ['mv', 'a.txt', 'moved.txt']);
  await runGit(w.root, ['mv', '.env', 'plain.txt']);
  const rows = (await w.call('status')).files;
  assert.deepEqual(rows.map((row) => [row.from, row.path, row.private === true]).sort(), [['.env', 'plain.txt', true], ['a.txt', 'moved.txt', false]]);
  assert.equal((await w.call('diff', { path: 'plain.txt' })).diff.sensitive, true);
  const after = await w.call('unstage', { paths: ['moved.txt'] });
  assert.deepEqual(after.files.filter((row) => row.staged).map((row) => row.path), ['plain.txt'], 'both halves of the rename left the index');
});

test('a commit, its files and one file of it; a private file of a commit is never shown', async () => {
  const w = await rig();
  w.put('a.txt', 'uno\n');
  w.put('.env', 'KEY=other\n');
  await runGit(w.root, ['add', '-A']);
  assert.equal(await w.told('commit', { message: '  ' }), 'invalid_request/no_message');
  assert.equal((await w.call('commit', { message: 'A change\n\nWith words' })).job.state, 'running');
  assert.deepEqual(await w.settled(), { action: 'commit', state: 'done', reason: '' });
  const { commits } = await w.call('log');
  assert.deepEqual(commits.map((row) => row.subject), ['A change', 'initial']);
  const [{ hash }] = commits;
  assert.deepEqual((await w.call('commit_view', { hash })).files.sort((l, r) => (l.path < r.path ? -1 : 1)), [{ path: '.env', state: 'modified', private: true }, { path: 'a.txt', state: 'modified' }]);
  const one = await w.call('commit_view', { hash, path: 'a.txt' });
  assert.match(one.diff.unified, /-one\n\+uno/);
  assert.equal(JSON.stringify(one).includes('KEY='), false);
  assert.equal((await w.call('commit_view', { hash, path: '.env' })).diff.unified, '');
  assert.equal(await w.told('commit_view', { hash, path: 'b.txt' }), 'not_found/no_file');
  await w.call('commit', { message: 'again' });
  assert.equal((await w.settled()).reason, 'nothing_to_commit');
});

test('branches: only a listed one is switched to, and unsaved work is not run over', async () => {
  const w = await rig();
  await w.call('switch', { branch: 'topic', create: true });
  w.put('a.txt', 'topic\n');
  await runGit(w.root, ['commit', '-am', 'topic']);
  assert.deepEqual((await w.call('branches')), { branches: ['main', 'topic'], current: 'topic', detached: false, truncated: false });
  assert.equal(await w.told('switch', { branch: 'a.txt' }), 'invalid_request/no_branch');
  assert.equal(await w.told('switch', { branch: 'main', create: true }), 'invalid_request/branch_exists');
  assert.equal(await w.told('switch', { branch: 'bad..name', create: true }), 'invalid_request/bad_name');
  w.put('a.txt', 'not committed\n');
  assert.equal(await w.told('switch', { branch: 'main' }), 'invalid_request/would_overwrite');
  assert.equal(w.disk('a.txt'), 'not committed\n');
  await w.call('discard', { paths: ['a.txt'] });
  assert.equal((await w.call('switch', { branch: 'main' })).branch, 'main');
  assert.equal(w.disk('a.txt'), 'one\n');
});

test('publishing, pushing and pulling name the place and the branch, and another address is asked about', async () => {
  const w = await rig();
  const bare = createTrackedTempDir('jenny-remote-bare-');
  const elsewhere = createTrackedTempDir('jenny-remote-bare-');
  for (const dir of [bare, elsewhere]) await runGit(dir, ['init', '--bare']);
  await w.call('push', { branch: 'main' });
  assert.equal((await w.settled()).reason, 'no_remote');
  await runGit(w.root, ['remote', 'add', 'origin', bare]);
  await w.call('push', { branch: 'other', remote: 'origin' });
  assert.equal((await w.settled()).reason, 'branch_changed');
  await w.call('push', { branch: 'main', remote: 'origin' });
  assert.equal(await w.told('push', { branch: 'main' }), 'session_busy/git_busy', 'one long step at a time');
  assert.equal(await w.told('stage', { paths: ['a.txt'] }), 'session_busy/git_busy');
  assert.equal((await w.settled()).state, 'done');
  assert.equal((await w.call('status')).upstream.state, 'tracked');

  const clone = createTrackedTempDir('jenny-remote-clone-');
  await runGit(clone, ['clone', '--branch', 'main', bare, '.']);
  for (const [key, value] of [['user.email', 'x@example.invalid'], ['user.name', 'X']]) await runGit(clone, ['config', key, value]);
  fs.writeFileSync(path.join(clone, 'c.txt'), 'from elsewhere\n');
  await runGit(clone, ['commit', '-am', 'theirs']);
  await runGit(clone, ['push', 'origin', 'HEAD:main']);
  w.put('c.txt', 'mine\n');
  await w.call('pull', { branch: 'main' });
  assert.deepEqual(await w.settled(), { action: 'pull', state: 'failed', reason: 'would_overwrite', files: ['c.txt'] });
  await w.call('discard', { paths: ['c.txt'] });
  await w.call('pull', { branch: 'main' });
  assert.deepEqual(await w.settled(), { action: 'pull', state: 'done', reason: '', pulled: 1 });
  assert.equal(w.disk('c.txt').trim(), 'from elsewhere');

  await runGit(w.root, ['config', 'remote.origin.pushurl', elsewhere]);
  await w.call('push', { branch: 'main' });
  const refused = await w.settled();
  assert.equal(refused.reason, 'other_address');
  assert.equal(refused.address, elsewhere);
  await w.call('push', { branch: 'main', confirmed_address: refused.address });
  assert.equal((await w.settled()).state, 'done');
});

test('a folder without Git says so in one word', async () => {
  const w = codeWorld(createTrackedTempDir('jenny-remote-nogit-'));
  const adapter = createRemoteGitAdapter(w);
  assert.deepEqual(await adapter.handlers['git.status'](PHONE, { project_id: 'p1' }, {}), { available: false, reason: 'not_a_repository', job: null });
});

// Git takes a name together with everything under it, so a file that became a folder is where a private file could slip by.
async function swapped() {
  const w = await rig();
  fs.rmSync(path.join(w.root, 'c.txt'));
  fs.mkdirSync(path.join(w.root, 'c.txt'));
  w.put('c.txt/.env', `KEY=${SECRET}\n`);
  w.put('c.txt/work.txt', 'hours\n');
  return w;
}

test('a file that became a folder never brings a private file in it along', async () => {
  const w = await swapped();
  for (const name of ['stage', 'unstage', 'discard']) assert.equal(await w.told(name, { paths: ['c.txt'] }), 'desktop_only/private_file', name);
  await runGit(w.root, ['add', '-A']);
  const staged = await w.call('diff', { path: 'c.txt' });
  assert.match(staged.diff.unified, /-three/);
  assert.equal(JSON.stringify(staged).includes(SECRET), false);
  await runGit(w.root, ['-c', 'user.name=T', '-c', 'user.email=t@example.test', 'commit', '-qm', 'swap']);
  const { commits } = await w.call('log');
  const seen = await w.call('commit_view', { hash: commits[0].hash, path: 'c.txt' });
  assert.match(seen.diff.unified, /-three/);
  assert.equal(JSON.stringify(seen).includes(SECRET), false);
});

test('nor when only the letter case of the folder differs, as Windows takes both for one', async () => {
  const w = await rig();
  fs.rmSync(path.join(w.root, 'c.txt'));
  fs.mkdirSync(path.join(w.root, 'C.TXT'));
  w.put('C.TXT/.env', `KEY=${SECRET}\n`);
  for (const name of ['stage', 'discard']) assert.equal(await w.told(name, { paths: ['c.txt'] }), 'desktop_only/private_file', name);
  assert.equal((await runGit(w.root, ['diff', '--cached', '--name-only'])).stdout.trim(), '');
});

test('a discard never clears away what stands where the file was, not even something Git ignores', async () => {
  const w = await rig();
  w.put('.git/info/exclude', 'c.txt/\nsub\n');
  fs.rmSync(path.join(w.root, 'c.txt'));
  fs.mkdirSync(path.join(w.root, 'c.txt'));
  w.put('c.txt/work.txt', 'hours\n');
  assert.deepEqual((await w.call('discard', { paths: ['c.txt'] })).failed, ['c.txt']);
  assert.equal(w.disk('c.txt/work.txt'), 'hours\n');
  // The other way round: a file where the folder was.
  fs.mkdirSync(path.join(w.root, 'sub'));
  w.put('sub/kept.txt', 'x\n');
  await runGit(w.root, ['add', '-f', 'sub/kept.txt']);
  await runGit(w.root, ['-c', 'user.name=T', '-c', 'user.email=t@example.test', 'commit', '-qm', 'sub', '--', 'sub/kept.txt']);
  fs.rmSync(path.join(w.root, 'sub'), { recursive: true });
  w.put('sub', 'my work\n');
  assert.deepEqual((await w.call('discard', { paths: ['sub/kept.txt'] })).failed, ['sub/kept.txt']);
  assert.equal(w.disk('sub'), 'my work\n');
  assert.deepEqual(w.state.trashed, []);
});

test('switching never writes over an ignored file that the other branch has', async () => {
  const w = await rig();
  const as = ['-c', 'user.name=T', '-c', 'user.email=t@example.test'];
  await runGit(w.root, ['checkout', '-qb', 'topic']);
  w.put('local.cfg', 'theirs\n');
  await runGit(w.root, ['add', 'local.cfg']);
  await runGit(w.root, [...as, 'commit', '-qm', 'cfg']);
  await runGit(w.root, ['checkout', '-q', 'main']);
  w.put('.git/info/exclude', 'local.cfg\n');
  w.put('local.cfg', 'mine\n');
  assert.equal(await w.told('switch', { branch: 'topic' }), 'invalid_request/would_overwrite');
  assert.equal(w.disk('local.cfg'), 'mine\n');
});

const OTHER_ID = OTHER.device_id;

// A Git whose long steps end only when the test says so, or when they are stopped.
function heldRig() {
  const world = codeWorld(createTrackedTempDir('jenny-remote-git-held-'));
  const seen = { signals: [], pulls: 0, finishFetch: null };
  const git = {
    commit: ({ signal }) => new Promise((resolve) => { seen.signals.push(signal); signal.addEventListener('abort', () => resolve({ ok: false, reason: 'aborted' })); }),
    fetch: () => new Promise((resolve) => { seen.finishFetch = () => resolve({ ok: true }); }),
    pull: async () => { seen.pulls += 1; return { ok: true, pulled: 0 }; },
  };
  world.backendService.resolveProjectWorkspaceServices = () => ({ workspaceGitService: git });
  const listeners = new Set();
  const timers = new Map();
  let next = 0;
  const adapter = createRemoteGitAdapter({
    ...world,
    onRightsLost: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    setTimer: (run) => { next += 1; timers.set(next, run); return next; },
    clearTimer: (id) => timers.delete(id),
  });
  const call = (name, params = {}) => adapter.handlers[`git.${name}`](PHONE, { session_id: 's1', ...params }, {});
  const turn = () => new Promise(setImmediate);
  return {
    ...world, seen, call, turn, listeners, timers, dispose: adapter.dispose,
    lose: (reason, deviceId = null) => { for (const listener of listeners) listener({ reason, deviceId }); },
    tick: () => { for (const [id, run] of [...timers]) { timers.delete(id); run(); } },
  };
}

test('JB-514: a Git step a phone started stops when that phone loses its right, or its chat is locked down', async () => {
  const stops = {
    revoked: (w) => w.lose('revoked', PHONE.device_id),
    'files off': (w) => w.lose('files_disabled'),
    'locked down': (w) => { w.state.chats.get('s1').lockdown = true; w.tick(); },
  };
  for (const [name, stop] of Object.entries(stops)) {
    const w = heldRig();
    await w.call('commit', { message: 'Words' });
    await w.turn();
    w.lose('revoked', OTHER_ID);
    w.tick();
    assert.equal(w.seen.signals[0].aborted, false, `${name}: another phone's loss, and a chat that is fine, stop nothing`);
    stop(w);
    assert.equal(w.seen.signals[0].aborted, true, name);
    await w.turn();
    assert.equal(w.timers.size, 0, `${name}: nothing is left to watch`);
    w.dispose();
    assert.equal(w.listeners.size, 0);
  }
});

test('JB-514: a pull is not carried on once the chat is locked down after the fetch', async () => {
  const w = heldRig();
  await w.call('pull', { branch: 'main' });
  await w.turn();
  w.state.chats.get('s1').lockdown = true;
  w.seen.finishFetch();
  await w.turn();
  assert.equal(w.seen.pulls, 0);
});

test('JB-547: when the status is cut short, nothing is staged, unstaged or discarded', async () => {
  const w = codeWorld(createTrackedTempDir('jenny-remote-git-cut-'));
  const changed = [];
  const git = {
    getStatus: async () => ({ ok: true, truncated: true, files: [{ path: 'folder', worktree: 'M' }] }),
    stage: async () => { changed.push('stage'); return { ok: true }; },
    unstage: async () => { changed.push('unstage'); return { ok: true }; },
    discardFiles: async () => { changed.push('discard'); return { ok: true, failed: [] }; },
  };
  w.backendService.resolveProjectWorkspaceServices = () => ({ workspaceGitService: git });
  const adapter = createRemoteGitAdapter(w);
  for (const name of ['stage', 'unstage', 'discard']) {
    assert.equal(await w.wordOf(() => adapter.handlers[`git.${name}`](PHONE, { project_id: 'p1', paths: ['folder'] }, {})), 'desktop_only/private_file', name);
  }
  assert.deepEqual(changed, []);
});
