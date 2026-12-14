'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const nodePath = require('node:path');
const os = require('node:os');

const {
  normalizePathForComparison,
  pathsEqual,
  resolveAndCompare,
  detectRepoScope,
  createRepoScopeMemo,
} = require('../services/workspace-git-root-guard');

// normalizePathForComparison reads process.platform at call time and works on
// strings only, so both platform branches run on every OS by stubbing it.
function withPlatform(platform, fn) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

describe('workspace-git-root-guard — normalizePathForComparison / pathsEqual', () => {
  test('strips a single trailing separator (both slash styles)', () => {
    assert.equal(normalizePathForComparison('C:/repo/'), normalizePathForComparison('C:/repo'));
    assert.equal(normalizePathForComparison('C:\\repo\\'), normalizePathForComparison('C:\\repo'));
  });

  test('treats backslash and forward-slash separators as equivalent', () => {
    assert.equal(normalizePathForComparison('C:\\repo\\sub'), normalizePathForComparison('C:/repo/sub'));
  });

  test('is case-insensitive on win32', () => {
    withPlatform('win32', () => {
      assert.equal(pathsEqual('C:\\Repo\\Sub', 'c:\\repo\\sub'), true);
      assert.equal(pathsEqual('C:\\Repo', 'C:\\repo\\'), true);
    });
  });

  test('is case-sensitive off win32', () => {
    withPlatform('linux', () => {
      assert.equal(pathsEqual('/Repo/Sub', '/repo/sub'), false);
    });
  });

  test('non-matching paths compare false', () => {
    assert.equal(pathsEqual('C:\\repo', 'C:\\repo\\sub'), false);
    assert.equal(pathsEqual('C:\\repo-a', 'C:\\repo-b'), false);
  });

  test('empty/nullish input never throws and never matches a real path', () => {
    assert.equal(normalizePathForComparison(null), '');
    assert.equal(normalizePathForComparison(undefined), '');
    assert.equal(pathsEqual(null, 'C:\\repo'), false);
  });
});

describe('workspace-git-root-guard — resolveAndCompare (injected fs)', () => {
  test('two different literal paths that realpath to the same target compare equal (8.3-vs-long / symlink alias)', async () => {
    const fakeFs = {
      realpath: async (p) => {
        if (p === 'C:\\REPO~1' || p === 'C:\\repo-long-name') return 'C:\\repo-long-name';
        return p;
      },
    };
    const result = await resolveAndCompare(fakeFs, 'C:\\REPO~1', 'C:\\repo-long-name');
    assert.equal(result, true);
  });

  test('a subdirectory does not compare equal to its parent toplevel', async () => {
    const fakeFs = { realpath: async (p) => p };
    const result = await resolveAndCompare(fakeFs, 'C:\\repo\\sub', 'C:\\repo');
    assert.equal(result, false);
  });

  test('realpath failure falls back to a literal comparison instead of throwing', async () => {
    const fakeFs = { realpath: async () => { throw new Error('ENOENT'); } };
    const same = await resolveAndCompare(fakeFs, 'C:\\repo', 'C:\\repo');
    assert.equal(same, true);
    const different = await resolveAndCompare(fakeFs, 'C:\\repo', 'C:\\repo\\sub');
    assert.equal(different, false);
  });
});

// Answers the combined probe the way git does (two lines) and the legacy split
// probes one line each, so the spawn-count case below is red on the old shape.
function scopeExec(calls, toplevel) {
  return async (_root, args) => {
    calls.push(args);
    const lines = [];
    if (args.includes('--is-inside-work-tree')) lines.push('true');
    if (args.includes('--show-toplevel')) lines.push(toplevel);
    return { success: true, stdout: `${lines.join('\n')}\n` };
  };
}

test('wide-008: detectRepoScope reports repository and toplevel from one probe', async () => {
  const calls = [];
  const result = await detectRepoScope(scopeExec(calls, 'C:/repo'), 'C:/repo/subdir', {
    fs: { realpath: async (value) => value },
  });
  assert.equal(result.isRepo, true);
  assert.equal(result.isToplevel, false);
  assert.equal(result.toplevel, 'C:/repo');
});

test('row 82 G1: detectRepoScope costs exactly one git spawn', async () => {
  const calls = [];
  const result = await detectRepoScope(scopeExec(calls, 'C:/repo'), 'C:/repo', {
    fs: { realpath: async (value) => value },
  });
  assert.deepEqual(result, { isRepo: true, isToplevel: true, toplevel: 'C:/repo' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['rev-parse', '--is-inside-work-tree', '--show-toplevel']);
});

test('row 82 G1: detectRepoScope keeps every failure classification', async () => {
  const fs = { realpath: async (value) => value };
  // Outside any repository: a clean miss.
  const outside = await detectRepoScope(async () => ({ success: false, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git', message: 'fatal: not a git repository' }), 'C:/x', { fs });
  assert.deepEqual(outside, { isRepo: false });
  // Inside `.git` or a bare repository git prints "false" and then fails on
  // --show-toplevel: still a clean miss, as the split probe reported it.
  const gitDir = await detectRepoScope(async () => ({ success: false, stdout: 'false\n', stderr: 'fatal: this operation must be run in a work tree', message: 'fatal: this operation must be run in a work tree' }), 'C:/x/.git', { fs });
  assert.deepEqual(gitDir, { isRepo: false });
  const bareOk = await detectRepoScope(async () => ({ success: true, stdout: 'false\n' }), 'C:/x.git', { fs });
  assert.deepEqual(bareOk, { isRepo: false });
  // A spawn failure (abort, timeout, git missing) surfaces as { failure }.
  const failure = { success: false, stdout: '', stderr: '', message: 'Git command aborted.', reason: 'aborted' };
  assert.deepEqual(await detectRepoScope(async () => failure, 'C:/repo', { fs }), { failure });
  // A root switch observed after the probe reports stale.
  const stale = await detectRepoScope(scopeExec([], 'C:/repo'), 'C:/repo', { fs, isCurrent: () => false });
  assert.deepEqual(stale, { stale: true });
});

// Row 236 W3.1: the bounded repo-scope memo (real temp roots, injected clock).
describe('workspace-git-root-guard — createRepoScopeMemo', () => {
  const made = [];
  test.afterEach(async () => {
    while (made.length) await fsp.rm(made.pop(), { recursive: true, force: true });
  });

  async function makeRoot({ gitAs = 'dir' } = {}) {
    const root = await fsp.mkdtemp(nodePath.join(os.tmpdir(), 'jenny-scope-memo-'));
    made.push(root);
    if (gitAs === 'dir') await fsp.mkdir(nodePath.join(root, '.git'));
    if (gitAs === 'file') await fsp.writeFile(nodePath.join(root, '.git'), 'gitdir: ../elsewhere\n');
    return root;
  }

  function harness(options = {}) {
    const clock = { t: 1000 };
    const calls = [];
    const memo = createRepoScopeMemo({ now: () => clock.t, ...options });
    const probe = async (root) => {
      calls.push(root);
      return { success: true, stdout: `true\n${root}\n` };
    };
    return { memo, clock, calls, run: (root) => memo.detect(memo.wrapExec(probe), root, {}) };
  }

  test('a positive answer is served without a second probe, for a .git directory and a .git file', async () => {
    for (const gitAs of ['dir', 'file']) {
      const root = await makeRoot({ gitAs });
      const { run, calls } = harness();
      const first = await run(root);
      const second = await run(root);
      assert.equal(first.isToplevel, true);
      assert.deepEqual(second, first);
      assert.equal(calls.length, 1, gitAs);
    }
  });

  test('a positive answer expires after the TTL', async () => {
    const root = await makeRoot();
    const { run, calls, clock } = harness();
    await run(root);
    clock.t += 4000;
    await run(root);
    assert.equal(calls.length, 1);
    clock.t += 1500;
    await run(root);
    assert.equal(calls.length, 2);
  });

  test('a changed .git identity or a vanished .git is a miss', async () => {
    const root = await makeRoot();
    const { run, calls } = harness();
    await run(root);
    const future = new Date(Date.now() + 60000);
    await fsp.utimes(nodePath.join(root, '.git'), future, future);
    await run(root);
    assert.equal(calls.length, 2);
    await fsp.rm(nodePath.join(root, '.git'), { recursive: true });
    const gone = await run(root);
    assert.equal(calls.length, 3);
    assert.equal(gone.isRepo, true);
    // With no .git entry at all a positive answer cannot be remembered.
    await run(root);
    assert.equal(calls.length, 4);
  });

  test('a write, a failed command and a root switch each drop the memo', async () => {
    const [a, b] = [await makeRoot(), await makeRoot()];
    const h = harness();
    await h.run(a);
    await h.memo.wrapExec(async () => ({ success: true }), { write: true })();
    await h.run(a);
    assert.equal(h.calls.length, 2);
    await h.memo.wrapExec(async () => ({ success: false }))();
    await h.run(a);
    assert.equal(h.calls.length, 3);
    await h.memo.wrapExec(async () => { throw new Error('spawn failed'); })().catch(() => {});
    await h.run(a);
    assert.equal(h.calls.length, 4);
    await h.run(b);
    await h.run(a);
    assert.equal(h.calls.length, 6);
  });

  test('a write that lands while the probe runs leaves the answer unremembered', async () => {
    const root = await makeRoot();
    const { memo, calls } = harness();
    const slowProbe = async () => {
      calls.push(root);
      await memo.wrapExec(async () => ({ success: true }), { write: true })();
      return { success: true, stdout: `true\n${root}\n` };
    };
    await memo.detect(slowProbe, root, {});
    await memo.detect(slowProbe, root, {});
    assert.equal(calls.length, 2);
  });

  test('a miss is remembered while .git stays absent and is dropped when one appears', async () => {
    const root = await makeRoot({ gitAs: 'none' });
    const { memo, calls } = harness();
    const probe = async (cwd) => {
      calls.push(cwd);
      return { success: false, stdout: '', message: 'fatal: not a git repository' };
    };
    assert.deepEqual(await memo.recallMiss(root), null);
    assert.deepEqual(await memo.detect(probe, root, {}), { isRepo: false });
    assert.deepEqual(await memo.recallMiss(root), { isRepo: false });
    await fsp.mkdir(nodePath.join(root, '.git'));
    assert.equal(await memo.recallMiss(root), null);
    await memo.detect(probe, root, {});
    assert.equal(calls.length, 2);
  });

  test('failed and stale probes are never remembered', async () => {
    const root = await makeRoot();
    const { memo, calls } = harness();
    const failing = async () => { calls.push(root); return { success: false, reason: 'timed_out', stdout: '', message: 'git timed out' }; };
    await memo.detect(failing, root, {});
    await memo.detect(failing, root, {});
    const ok = async () => { calls.push(root); return { success: true, stdout: `true\n${root}\n` }; };
    assert.deepEqual(await memo.detect(ok, root, { isCurrent: () => false }), { stale: true });
    await memo.detect(ok, root, {});
    assert.equal(calls.length, 4);
  });
});
