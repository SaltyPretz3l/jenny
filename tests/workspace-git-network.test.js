'use strict';
// services/workspace-git-network.js (row 269): fetch, pull, push and publish against real
// throwaway repositories (a bare remote, the workspace clone and a second clone).

const { after, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const { WorkspaceGitService, assertWriteVerb } = require('../services/workspace-git-service');
const { displayAddress } = require('../services/workspace-git-network');
const { runWorkspaceGit } = require('../services/workspace-git-executor');
const { cleanupTrackedResources } = require('./helpers/resource-cleanup');
const { createGitTemplates, initStandardRepo } = require('./helpers/git-template-repo');
const { plainGitReads } = require('./helpers/workspace-git-plain-exec');

const execFileAsync = promisify(execFile);
const git = async (cwd, ...args) => (await execFileAsync('git', args, { cwd, windowsHide: true, encoding: 'utf8' })).stdout.trim();
const templates = createGitTemplates();
after(() => templates.dispose());
test.afterEach(async () => { await cleanupTrackedResources(); });

// <dir>/remote.git, <dir>/work (the workspace) and <dir>/other; remotes are relative paths, so a copy works.
async function buildTrio(dir) {
  const work = path.join(dir, 'work');
  await git(dir, 'init', '--bare', '--initial-branch=main', 'remote.git');
  await fs.mkdir(work);
  await initStandardRepo(work);
  await fs.writeFile(path.join(work, 'a.txt'), '1\n2\n3\n4\n5\n6\n7\n8\n');
  await fs.writeFile(path.join(work, 'b.txt'), 'b\n');
  await git(work, 'add', '--', 'a.txt', 'b.txt');
  await git(work, 'commit', '-m', 'first');
  await git(work, 'remote', 'add', 'origin', '../remote.git');
  await git(work, 'push', '-u', 'origin', 'main');
  await fs.cp(work, path.join(dir, 'other'), { recursive: true });
}

function createService(root, exec = null) {
  return new WorkspaceGitService({
    configService: { getToolsWorkspaceRoot: () => root },
    featureFlagProvider: () => ({ workspace_git: true }),
    ...(exec ? { exec } : {}),
    logger() {},
  });
}

async function trio() {
  const dir = await templates.copy('trio', buildTrio, 'jenny-git-network-');
  const work = path.join(dir, 'work');
  const other = path.join(dir, 'other');
  const calls = [];
  const svc = createService(work, async (cwd, args, options) => { calls.push({ args, options }); return runWorkspaceGit(cwd, args, options); });
  const commitIn = async (cwd, file, text, message = 'more') => {
    await fs.writeFile(path.join(cwd, file), text);
    await git(cwd, 'add', '--', file);
    await git(cwd, 'commit', '-m', message);
    return git(cwd, 'rev-parse', 'HEAD');
  };
  const network = () => calls.filter(({ args }) => args.includes('push') || args.includes('fetch') || args.includes('merge'));
  return { dir, work, other, remote: path.join(dir, 'remote.git'), svc, commitIn, network };
}
const remoteHead = (remote, branch = 'main') => git(remote, 'rev-parse', `refs/heads/${branch}`);

describe('remote state', () => {
  test('tracked, other name, local upstream, gone and none are told apart', async () => {
    const { work, svc, commitIn } = await trio();
    await commitIn(work, 'a.txt', 'x\n');
    const tracked = await svc.getRemoteState();
    assert.deepEqual([tracked.upstream.state, tracked.upstream.remote, tracked.upstream.branch, tracked.ahead, tracked.behind], ['tracked', 'origin', 'main', 1, 0]);
    assert.deepEqual(tracked.remotes, [{ name: 'origin', address: '' }]);
    await git(work, 'checkout', '-b', 'feat', 'origin/main');
    assert.equal((await svc.getRemoteState()).upstream.state, 'other_name');
    await git(work, 'checkout', '-b', 'local', '--track', 'main');
    assert.equal((await svc.getRemoteState()).upstream.state, 'none');
    await git(work, 'checkout', '-b', 'fresh', '--no-track');
    assert.deepEqual([(await svc.getRemoteState()).upstream.state, (await svc.getRemoteState()).branch], ['none', 'fresh']);
    await git(work, 'push', '-u', 'origin', 'fresh');
    await git(work, 'update-ref', '-d', 'refs/remotes/origin/fresh');
    assert.equal((await svc.getRemoteState()).upstream.state, 'gone');
    await git(work, 'checkout', '--detach');
    assert.equal((await svc.getRemoteState()).branch, '');
  });

  test('a different push remote is its own state', async () => {
    const { work, svc } = await trio();
    await git(work, 'remote', 'add', 'fork', '../remote.git');
    await git(work, 'config', 'remote.pushDefault', 'fork');
    assert.equal((await svc.getRemoteState()).upstream.state, 'other_remote');
    assert.equal((await svc.push()).reason, 'not_published');
  });

  test('checkedAt comes from the last successful contact, never a failed fetch', async () => {
    const { work, svc } = await trio();
    assert.equal((await svc.getRemoteState()).checkedAt, null);
    await git(work, 'fetch', 'origin');
    assert.ok((await svc.getRemoteState()).checkedAt > 0);
    await git(work, 'remote', 'add', 'bad', '../nowhere.git');
    await assert.rejects(() => git(work, 'fetch', 'bad'));
    assert.equal((await svc.getRemoteState()).checkedAt, null);
    await svc.fetch();
    assert.ok(Date.now() - (await svc.getRemoteState()).checkedAt < 60_000);
  });

  test('addresses are recognizable and carry no user name or token', async () => {
    const { work, svc } = await trio();
    await git(work, 'remote', 'set-url', 'origin', 'https://me:secret-token@github.com/owner/repo.git');
    assert.equal((await svc.getRemoteState({ withAddresses: true })).remotes[0].address, 'github.com/owner/repo');
    assert.equal(displayAddress('git@github.com:owner/repo.git'), 'github.com:owner/repo');
    assert.equal(displayAddress('ssh://git@host:22/r'), 'host:22/r');
    assert.equal(displayAddress('https://me:p@ss@host/r.git'), 'host/r');
    assert.equal(displayAddress('https://host/r?access_token=abc'), 'host/r?access_token=***');
  });
});

describe('fetch', () => {
  test('updates the counts, keeps local tags and runs prompt-free outside the write queue', async () => {
    const { work, other, svc, commitIn, network } = await trio();
    await commitIn(other, 'b.txt', 'new\n');
    await git(other, 'push', 'origin', 'main');
    await git(work, 'tag', 'mine');
    await git(work, 'config', 'fetch.pruneTags', 'true');
    // A write that never ends holds the queue: fetch must not wait for it.
    let release;
    const held = svc._operations.runSerialized(work, () => new Promise((resolve) => { release = resolve; }));
    assert.deepEqual(await svc.fetch({ branch: 'main' }), { ok: true, available: true, isRepo: true, op: 'fetch', remote: 'origin' });
    release();
    await held;
    assert.equal((await svc.getRemoteState()).behind, 1);
    assert.equal(await git(work, 'tag'), 'mine');
    const [{ args, options }] = network();
    assert.deepEqual(args, ['-c', 'core.askPass=', '-c', 'protocol.ext.allow=never', 'fetch', '--progress', '--prune', '--no-prune-tags', '--no-recurse-submodules', 'origin']);
    assert.equal(options.timeoutMs, 600_000);
    assert.deepEqual([options.extraEnv.GIT_TERMINAL_PROMPT, options.extraEnv.SSH_ASKPASS, options.extraEnv.SSH_ASKPASS_REQUIRE], ['0', null, 'never']);
  });

  test('no remote, a mirror refspec and a changed branch are refused before git runs', async () => {
    const { work, svc, network } = await trio();
    assert.equal((await svc.fetch({ branch: 'feat' })).reason, 'branch_changed');
    await git(work, 'config', '--add', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*');
    assert.equal((await svc.fetch()).reason, 'unsafe_refspec');
    await git(work, 'remote', 'remove', 'origin');
    const none = await svc.fetch();
    assert.deepEqual([none.reason, none.error_code], ['no_remote', 'CMP-GIT-0403']);
    assert.equal(network().length, 0);
  });
});

describe('push and publish', () => {
  test('push sends the branch to its own upstream and reports progress', async () => {
    const { work, remote, svc, commitIn, network } = await trio();
    const head = await commitIn(work, 'a.txt', 'x\n');
    await git(work, 'config', 'push.followTags', 'true');
    await git(work, 'tag', '-a', 'private', '-m', 'p');
    let output = '';
    const result = await svc.push({ branch: 'main', onOutput: (text) => { output += text; } });
    assert.deepEqual([result.ok, result.remote, result.branch], [true, 'origin', 'main']);
    assert.equal(await remoteHead(remote), head);
    assert.equal(await git(remote, 'tag'), '');
    assert.match(output, /Writing objects: 100%/);
    assert.deepEqual(network()[0].args.slice(4), ['push', '--progress', '--porcelain', '--no-follow-tags', '--no-recurse-submodules', 'origin', 'refs/heads/main:refs/heads/main']);
  });

  test('JB-339: a push that goes elsewhere names the address and waits for a yes to that address', async () => {
    const { dir, work, remote, svc, commitIn, network } = await trio();
    const before = await remoteHead(remote);
    const head = await commitIn(work, 'a.txt', 'x\n');
    await git(dir, 'init', '--bare', '--initial-branch=main', 'elsewhere.git');
    await git(work, 'remote', 'set-url', '--push', 'origin', '../elsewhere.git');
    const asked = await svc.push();
    assert.deepEqual([asked.ok, asked.reason, asked.address], [false, 'other_address', '../elsewhere.git']);
    assert.equal((await svc.push({ confirmedAddress: '../remote' })).reason, 'other_address');
    assert.equal(network().length, 0, 'nothing was sent');
    assert.equal((await svc.push({ confirmedAddress: asked.address })).ok, true);
    assert.deepEqual([await remoteHead(path.join(dir, 'elsewhere.git')), await remoteHead(remote)], [head, before]);
  });

  test('JB-399: a first publish asks about another address too', async () => {
    const { dir, work, svc, network } = await trio();
    await git(dir, 'init', '--bare', '--initial-branch=main', 'elsewhere.git');
    await git(work, 'remote', 'set-url', '--push', 'origin', '../elsewhere.git');
    await git(work, 'switch', '-c', 'feat', '--no-track');
    const asked = await svc.publish({ remote: 'origin' });
    assert.deepEqual([asked.reason, asked.address, asked.branch, network().length], ['other_address', '../elsewhere.git', 'feat', 0]);
    assert.equal((await svc.publish({ remote: 'origin', confirmedAddress: asked.address })).ok, true);
  });

  test('JB-364: a push whose address git cannot name is not sent', async () => {
    const { work, commitIn } = await trio();
    await commitIn(work, 'a.txt', 'x\n');
    let pushed = false;
    const svc = createService(work, async (cwd, args, options) => {
      if (args.includes('get-url') && args.includes('--push')) return { success: false, reason: 'timeout', stdout: '', stderr: '', message: 'timeout' };
      if (args.includes('push')) pushed = true;
      return runWorkspaceGit(cwd, args, options);
    });
    const result = await svc.push();
    assert.deepEqual([result.ok, result.reason, pushed], [false, 'git_failed', false]);
  });

  test('JB-339: only HTTPS and SSH of one host are one place', async () => {
    const { work, svc, commitIn } = await trio();
    await commitIn(work, 'a.txt', 'x\n');
    await git(work, 'remote', 'set-url', 'origin', 'https://127.0.0.1:9/o/r.git');
    for (const other of ['http://127.0.0.1:9/o/r.git', 'file://127.0.0.1/o/r', '127.0.0.1/o/r', 'https://127.0.0.1:9/o/other', 'ssh://127.0.0.1:9/o/x']) {
      await git(work, 'remote', 'set-url', '--push', 'origin', other);
      assert.equal((await svc.push()).address, other);
    }
    await git(work, 'remote', 'set-url', 'origin', 'git@127.0.0.1:o/r.git');
    await git(work, 'config', 'core.sshCommand', 'false');
    for (const same of ['ssh://git@127.0.0.1/o/r', 'https://127.0.0.1/o/r']) {
      await git(work, 'remote', 'set-url', '--push', 'origin', same);
      assert.notEqual((await svc.push()).reason, 'other_address', same);
    }
  });

  test('one repository over HTTPS and SSH is one address; a program address never runs', async () => {
    const { work, svc, commitIn } = await trio();
    await commitIn(work, 'a.txt', 'x\n');
    await git(work, 'remote', 'set-url', 'origin', 'https://127.0.0.1:9/o/r.git');
    await git(work, 'remote', 'set-url', '--push', 'origin', 'https://me@127.0.0.1:9/o/r');
    assert.notEqual((await svc.push()).reason, 'other_address');
    await git(work, 'config', 'protocol.ext.allow', 'always');
    await git(work, 'remote', 'set-url', 'origin', 'ext::sh -c "touch ran"');
    await git(work, 'config', '--unset', 'remote.origin.pushurl');
    assert.equal((await svc.fetch()).ok, false);
    await assert.rejects(fs.stat(path.join(work, 'ran')));
  });

  test('a repository that asks for a forced push still cannot overwrite the remote', async () => {
    const { work, other, remote, svc, commitIn } = await trio();
    const theirs = await commitIn(other, 'b.txt', 'theirs\n');
    await git(other, 'push', 'origin', 'main');
    await commitIn(work, 'a.txt', 'mine\n');
    await git(work, 'config', 'remote.origin.push', '+refs/heads/*:refs/heads/*');
    const result = await svc.push();
    assert.deepEqual([result.ok, result.reason, result.error_code], [false, 'not_fast_forward', 'CMP-GIT-0402']);
    assert.equal(await remoteHead(remote), theirs);
    // The follow-up fetch already corrected the counts.
    const state = await svc.getRemoteState();
    assert.deepEqual([state.ahead, state.behind], [1, 1]);
  });

  test('a branch cut from origin/main is never pushed to main; Publish gives it its own', async () => {
    const { work, remote, svc, commitIn } = await trio();
    const before = await remoteHead(remote);
    await git(work, 'checkout', '-b', 'feat', 'origin/main');
    const head = await commitIn(work, 'a.txt', 'x\n');
    assert.equal((await svc.push()).reason, 'not_published');
    assert.equal((await svc.publish({ remote: 'nope' })).reason, 'no_remote');
    assert.equal((await svc.publish({ remote: '--mirror' })).reason, 'no_remote');
    assert.equal((await svc.publish({ remote: 'origin', branch: 'feat' })).ok, true);
    assert.deepEqual([await remoteHead(remote), await remoteHead(remote, 'feat')], [before, head]);
    assert.equal((await svc.getRemoteState()).upstream.state, 'tracked');
    assert.equal((await svc.publish({ remote: 'origin' })).reason, 'already_published');
  });

  test('a pre-push hook and a server rule are named as what they are', async () => {
    const { work, remote, svc, commitIn } = await trio();
    await commitIn(work, 'a.txt', 'x\n');
    const hook = path.join(work, '.git', 'hooks', 'pre-push');
    await fs.mkdir(path.dirname(hook), { recursive: true });
    await fs.writeFile(hook, '#!/bin/sh\necho "[1/2] lint: connection refused"\nexit 1\n', { mode: 0o755 });
    assert.equal((await svc.push()).reason, 'hook_failed');
    await fs.rm(hook);
    await fs.mkdir(path.join(remote, 'hooks'), { recursive: true });
    await fs.writeFile(path.join(remote, 'hooks', 'pre-receive'), '#!/bin/sh\necho no >&2\nexit 1\n', { mode: 0o755 });
    const refused = await svc.push();
    assert.equal(refused.reason, 'remote_refused');
    assert.match(refused.detail, /pre-receive hook declined/);
  });

  test('cancel stops a push; a second step meanwhile is told to wait', async () => {
    const { work, remote, svc, commitIn } = await trio();
    const before = await remoteHead(remote);
    await commitIn(work, 'a.txt', 'x\n');
    const hook = path.join(work, '.git', 'hooks', 'pre-push');
    await fs.mkdir(path.dirname(hook), { recursive: true });
    await fs.writeFile(hook, '#!/bin/sh\necho waiting >&2\nsleep 20\n', { mode: 0o755 });
    const controller = new AbortController();
    let busy = null;
    const result = await svc.push({
      signal: controller.signal,
      onOutput: () => { busy = busy || svc.fetch(); controller.abort(); },
    });
    assert.equal(result.reason, 'aborted');
    assert.equal((await busy).reason, 'busy');
    assert.equal(await remoteHead(remote), before);
  });

  test('git\'s own words map to the panel\'s reasons, without credentials', async () => {
    const cases = [
      ["fatal: could not read Username for 'https://github.com': terminal prompts disabled", 'auth_required'],
      ['git@github.com: Permission denied (publickey).', 'auth_required'],
      ["fatal: unable to access 'https://me:tok@github.com/a.git/': Could not resolve host: github.com", 'offline'],
      ["fatal: unable to access 'https://github.com/a.git/': The requested URL returned error: 403", 'remote_refused'],
      ['fatal: something new', 'git_failed'],
    ];
    const { work } = await trio();
    await git(work, 'remote', 'set-url', 'origin', 'https://me:tok@github.com/a.git');
    for (const [stderr, reason] of cases) {
      const svc = createService(work, plainGitReads(async (cwd, args, options) => (args.includes('fetch')
        ? { success: false, reason: 'git_failed', stdout: '', stderr, message: stderr, detail: stderr }
        : runWorkspaceGit(cwd, args, options))));
      const result = await svc.fetch();
      assert.deepEqual([result.reason, result.host], [reason, 'github.com'], stderr);
      assert.doesNotMatch(JSON.stringify(result), /me:tok/);
    }
  });
});

describe('pull', () => {
  async function behind(fixture, file = 'b.txt', text = 'theirs\n') {
    const head = await fixture.commitIn(fixture.other, file, text);
    await git(fixture.other, 'push', 'origin', 'main');
    assert.equal((await fixture.svc.fetch()).ok, true);
    return head;
  }

  test('moves forward only, announcing when files start to change', async () => {
    const fixture = await trio();
    const head = await behind(fixture);
    const phases = [];
    const result = await fixture.svc.pull({ branch: 'main', onPhase: (phase) => phases.push(phase) });
    assert.deepEqual([result.ok, result.pulled], [true, 1]);
    assert.equal(await git(fixture.work, 'rev-parse', 'HEAD'), head);
    assert.deepEqual(phases, ['applying']);
    assert.equal((await fixture.svc.pull()).pulled, 0);
  });

  test('refuses when both sides moved, and changes nothing', async () => {
    const fixture = await trio();
    await behind(fixture);
    const mine = await fixture.commitIn(fixture.work, 'a.txt', 'mine\n');
    const result = await fixture.svc.pull();
    assert.deepEqual([result.reason, result.remote, result.branch], ['not_fast_forward', 'origin', 'main']);
    assert.equal(await git(fixture.work, 'rev-parse', 'HEAD'), mine);
  });

  test('uncommitted edits are never auto-stashed: the file is named and kept', async () => {
    const fixture = await trio();
    await behind(fixture, 'a.txt', '1\n2\n3\n4\n5\n6\n7\nEIGHT\n');
    await git(fixture.work, 'config', 'merge.autoStash', 'true');
    await fs.writeFile(path.join(fixture.work, 'a.txt'), 'ONE\n2\n3\n4\n5\n6\n7\n8\n');
    const result = await fixture.svc.pull();
    assert.deepEqual([result.reason, result.files], ['would_overwrite', ['a.txt']]);
    assert.match(await fs.readFile(path.join(fixture.work, 'a.txt'), 'utf8'), /^ONE/);
    assert.equal(await git(fixture.work, 'stash', 'list'), '');
  });

  test('an ignored file is never replaced by one the remote started to track', async () => {
    const fixture = await trio();
    await behind(fixture, '.env', 'THEIRS=1\n');
    await fs.appendFile(path.join(fixture.work, '.git', 'info', 'exclude'), '.env\n');
    await fs.writeFile(path.join(fixture.work, '.env'), 'SECRET=mine\n');
    const result = await fixture.svc.pull();
    assert.deepEqual([result.reason, result.untracked, result.files], ['would_overwrite', true, ['.env']]);
    assert.equal(await fs.readFile(path.join(fixture.work, '.env'), 'utf8'), 'SECRET=mine\n');
  });

  test('an unsaved tab stops it only when the pull touches that file', async () => {
    const fixture = await trio();
    await behind(fixture);
    const refused = await fixture.svc.pull({ unsavedPaths: ['b.txt', 'a.txt'] });
    assert.deepEqual([refused.reason, refused.files, refused.fileCount], ['unsaved_edits', ['b.txt'], 1]);
    assert.equal((await fixture.svc.pull({ unsavedPaths: ['a.txt'] })).pulled, 1);
  });

  test('a cancel before files change leaves them alone, and a changed branch is refused', async () => {
    const fixture = await trio();
    await behind(fixture);
    const before = await git(fixture.work, 'rev-parse', 'HEAD');
    const controller = new AbortController();
    controller.abort();
    assert.equal((await fixture.svc.pull({ signal: controller.signal })).reason, 'aborted');
    assert.equal((await fixture.svc.pull({ branch: 'other' })).reason, 'branch_changed');
    assert.equal(await git(fixture.work, 'rev-parse', 'HEAD'), before);
  });

  test('the write guard accepts this one merge shape and no other', () => {
    const good = ['merge', '--ff-only', '--no-squash', '--no-autostash', '--no-overwrite-ignore', 'refs/remotes/origin/main'];
    assert.doesNotThrow(() => assertWriteVerb('merge', good));
    for (const args of [['merge'], ['merge', 'x'], [...good, '--no-ff'], [...good.slice(0, 5), 'main'], good.filter((arg) => arg !== '--no-overwrite-ignore'), good.filter((arg) => arg !== '--ff-only')]) {
      assert.throws(() => assertWriteVerb('merge', args), /unexpected git verb/);
    }
  });
});
