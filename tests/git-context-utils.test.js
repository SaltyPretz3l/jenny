'use strict';

// Coverage for services/backend/git-context-utils.js
//
// Uses real temporary git repositories (created via execFileSync) to exercise
// getGitContextForChat end-to-end — including the falsy-input guard, the fast
// .git-presence check, the clean-repo short-circuit, the working-tree counts,
// the diff-summary/diff sections, and the MAX_DIFF_CHARS truncation path.
//
// No electron mock needed: the module has no Electron dependency.

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const {
  getGitContextForChat,
  summarizePorcelainStatus,
  porcelainLines,
} = require('../services/backend/git-context-utils');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// The PC's own Git settings do not leak in.
const emptyGitConfig = path.join(os.tmpdir(), `jenny-git-ctx-empty-config-${process.pid}`);
fs.writeFileSync(emptyGitConfig, '');
process.env.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_SYSTEM = emptyGitConfig;
after(() => fs.rmSync(emptyGitConfig, { force: true }));
function makeTempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `jenny-git-ctx-${label}-`));
}

function removeTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
}

function git(args, cwd) {
  execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

function gitInit(dir) {
  git(['init'], dir);
  git(['config', 'user.email', 'test@jenny.local'], dir);
  git(['config', 'user.name', 'Jenny Test'], dir);
}

function writeFile(dir, name, content) {
  fs.writeFileSync(path.join(dir, name), content);
}

// Records every fs.accessSync call made during `fn`, then restores the real
// implementation. The module calls `fs.accessSync(...)` as a property on the
// shared fs object, so this interception is visible to it. accessSync is
// synchronous and runs (or is skipped) before any await inside
// getGitContextForChat, so the recorded calls fully reflect whether the
// fast .git-presence check ran. The spy calls through, preserving real throw
// behavior for a missing .git.
async function withAccessSyncSpy(fn) {
  const calls = [];
  const real = fs.accessSync;
  fs.accessSync = (...args) => {
    calls.push(args.map(String));
    return real.apply(fs, args);
  };
  try {
    return await fn(calls);
  } finally {
    fs.accessSync = real;
  }
}

// ---------------------------------------------------------------------------
// Guard: falsy / non-string inputs
// ---------------------------------------------------------------------------

describe('getGitContextForChat — input guards', () => {
  test('returns null for null', async () => {
    const result = await getGitContextForChat(null);
    assert.equal(result, null);
  });

  test('returns null for undefined', async () => {
    const result = await getGitContextForChat(undefined);
    assert.equal(result, null);
  });

  test('returns null for empty string without consulting the filesystem', async () => {
    // The `!workspaceRoot` clause must short-circuit before fs.accessSync.
    // (Removing it would let '' fall through to fs.accessSync('.git') resolved
    // against process.cwd(), which in a real repo would NOT return null — so
    // the zero-accessSync-calls assertion pins that clause specifically.)
    await withAccessSyncSpy(async (calls) => {
      const result = await getGitContextForChat('');
      assert.equal(result, null);
      assert.equal(calls.length, 0, 'fs.accessSync must not run for an empty-string root');
    });
  });

  test('returns null for a truthy non-string input (typeof guard branch)', async () => {
    // 42 is truthy, so it exercises the `typeof workspaceRoot !== 'string'`
    // branch of the guard rather than the falsy branch above.
    const result = await getGitContextForChat(42);
    assert.equal(result, null);
  });
});

// ---------------------------------------------------------------------------
// Guard: non-git directory (existing directory, no .git)
// ---------------------------------------------------------------------------

describe('getGitContextForChat — non-git directory', () => {
  let tempDir;

  before(() => {
    tempDir = makeTempDir('nongit');
    // No git init — just a plain directory.
  });

  after(() => {
    removeTempDir(tempDir);
  });

  test('returns null via the fast .git-presence check (no git subprocess)', async () => {
    // The fast path is `fs.accessSync(path.join(root, '.git'))` inside a
    // try/catch. For a non-git dir it throws -> caught -> returns null BEFORE
    // any git subprocess runs. Asserting accessSync was called exactly once
    // with `<dir>/.git` pins the fast-path block: deleting it makes accessSync
    // run zero times (the function would instead spawn four git processes).
    await withAccessSyncSpy(async (calls) => {
      const result = await getGitContextForChat(tempDir);
      assert.equal(result, null);
      assert.equal(calls.length, 1, 'fast path must consult fs.accessSync exactly once');
      assert.deepEqual(calls[0], [path.join(tempDir, '.git')]);
    });
  });
});

// ---------------------------------------------------------------------------
// Clean repo: no changes => null
// ---------------------------------------------------------------------------

describe('getGitContextForChat — clean repo', () => {
  let tempDir;

  before(() => {
    tempDir = makeTempDir('clean');
    gitInit(tempDir);
    // Commit one file so HEAD exists and the repo is pristine.
    writeFile(tempDir, 'readme.txt', 'hello\n');
    git(['add', 'readme.txt'], tempDir);
    git(['commit', '-m', 'initial'], tempDir);
  });

  after(() => {
    removeTempDir(tempDir);
  });

  test('returns null when there are no changes', async () => {
    const result = await getGitContextForChat(tempDir);
    assert.equal(result, null);
  });
});

// ---------------------------------------------------------------------------
// Porcelain columns survive parsing (session review 2026-12-15)
// ---------------------------------------------------------------------------

describe('summarizePorcelainStatus keeps the leading status column', () => {
  test('unstaged-only output counts nothing as staged', () => {
    const lines = porcelainLines(' M a.css\n M b.css\n');
    assert.equal(summarizePorcelainStatus(lines), '2 unstaged');
  });

  test('mixed output splits index and worktree columns', () => {
    const lines = porcelainLines(' M a.css\r\nM  b.css\r\nMM c.css\r\n?? d.txt\r\n');
    assert.equal(summarizePorcelainStatus(lines), '2 staged, 2 unstaged, 1 untracked');
  });

  test('empty output summarizes to nothing', () => {
    assert.equal(summarizePorcelainStatus(porcelainLines('')), '');
  });
});

describe('getGitContextForChat — unstaged-only repo', () => {
  let tempDir;

  before(() => {
    tempDir = makeTempDir('unstaged');
    gitInit(tempDir);
    writeFile(tempDir, 'a.css', 'a {}\n');
    writeFile(tempDir, 'b.css', 'b {}\n');
    git(['add', '.'], tempDir);
    git(['commit', '-m', 'initial'], tempDir);
    writeFile(tempDir, 'a.css', 'a { color: red; }\n');
    writeFile(tempDir, 'b.css', 'b { color: red; }\n');
  });

  after(() => {
    removeTempDir(tempDir);
  });

  test('reports 2 unstaged and no staged file', async () => {
    const result = await getGitContextForChat(tempDir);
    assert.match(result, /Working tree: 2 unstaged$/m);
    assert.ok(!result.includes('staged,'), `unexpected staged count:\n${result}`);
  });
});

// ---------------------------------------------------------------------------
// Repo WITH changes: staged, unstaged, untracked
// ---------------------------------------------------------------------------

describe('getGitContextForChat — repo with changes', () => {
  let tempDir;
  let result;

  before(async () => {
    tempDir = makeTempDir('dirty');
    gitInit(tempDir);

    // Initial commit.
    writeFile(tempDir, 'file-a.txt', 'line1\nline2\n');
    writeFile(tempDir, 'file-b.txt', 'alpha\nbeta\n');
    git(['add', '.'], tempDir);
    git(['commit', '-m', 'initial'], tempDir);

    // 1 staged change: modify file-a and stage it.
    writeFile(tempDir, 'file-a.txt', 'line1\nline2\nline3\n');
    git(['add', 'file-a.txt'], tempDir);

    // 1 unstaged change: modify file-b but do NOT stage.
    writeFile(tempDir, 'file-b.txt', 'alpha\nbeta\ngamma\n');

    // 1 untracked file.
    writeFile(tempDir, 'new-file.txt', 'untracked content\n');

    result = await getGitContextForChat(tempDir);
  });

  after(() => {
    removeTempDir(tempDir);
  });

  test('returns a string (not null)', () => {
    assert.equal(typeof result, 'string');
    assert.notEqual(result, null);
  });

  test('contains [Git workspace context] header', () => {
    assert.ok(
      result.includes('[Git workspace context]'),
      `Expected "[Git workspace context]" in result:\n${result}`
    );
  });

  test('contains Branch: line', () => {
    assert.ok(
      /Branch:\s+\S+/.test(result),
      `Expected "Branch: <name>" in result:\n${result}`
    );
  });

  test('Working tree line shows 1 staged, 1 unstaged, 1 untracked', () => {
    // Must match the exact counts produced by the 3 changes we made above.
    assert.ok(
      result.includes('1 staged'),
      `Expected "1 staged" in result:\n${result}`
    );
    assert.ok(
      result.includes('1 unstaged'),
      `Expected "1 unstaged" in result:\n${result}`
    );
    assert.ok(
      result.includes('1 untracked'),
      `Expected "1 untracked" in result:\n${result}`
    );
    assert.ok(
      /Working tree:/.test(result),
      `Expected "Working tree:" in result:\n${result}`
    );
  });

  test('contains Diff summary: section', () => {
    assert.ok(
      result.includes('Diff summary:'),
      `Expected "Diff summary:" in result:\n${result}`
    );
  });

  test('contains Diff: section', () => {
    assert.ok(
      result.includes('Diff:'),
      `Expected "Diff:" in result:\n${result}`
    );
  });
});

// ---------------------------------------------------------------------------
// MAX_DIFF_CHARS truncation (4000 chars)
// ---------------------------------------------------------------------------

describe('getGitContextForChat — diff truncation', () => {
  let tempDir;
  let result;

  before(async () => {
    tempDir = makeTempDir('trunc');
    gitInit(tempDir);

    // Write a large file and commit it.
    const baseContent = Array.from({ length: 200 }, (_, i) => `base line ${i}\n`).join('');
    writeFile(tempDir, 'big.txt', baseContent);
    git(['add', 'big.txt'], tempDir);
    git(['commit', '-m', 'initial big'], tempDir);

    // Replace every line to force a large diff.
    const changedContent = Array.from({ length: 200 }, (_, i) => `changed line ${i} ${'x'.repeat(40)}\n`).join('');
    writeFile(tempDir, 'big.txt', changedContent);
    git(['add', 'big.txt'], tempDir);

    result = await getGitContextForChat(tempDir);
  });

  after(() => {
    removeTempDir(tempDir);
  });

  test('result is a non-null string', () => {
    assert.equal(typeof result, 'string');
    assert.notEqual(result, null);
  });

  test('truncation notice appears when diff exceeds MAX_DIFF_CHARS (4000)', () => {
    assert.ok(
      result.includes('(diff truncated at 4000 chars)'),
      `Expected truncation notice in result. Got:\n${result.slice(-300)}`
    );
  });

  test('truncated diff does not exceed MAX_DIFF_CHARS + noise budget', () => {
    // The Diff: section content should be capped near 4000 chars.
    const diffIdx = result.indexOf('\nDiff:\n');
    assert.ok(diffIdx !== -1, 'Expected Diff: section');
    const diffSection = result.slice(diffIdx);
    // The diff content itself is sliced to 4000; the header + truncation suffix
    // add a small constant overhead. A generous budget of 4300 guards the
    // truncation is actually applied.
    assert.ok(
      diffSection.length < 4300,
      `Diff section length ${diffSection.length} exceeds truncation budget`
    );
  });
});

// ---------------------------------------------------------------------------
// Only untracked files (no diff against HEAD)
// ---------------------------------------------------------------------------

describe('getGitContextForChat — untracked-only repo', () => {
  let tempDir;
  let result;

  before(async () => {
    tempDir = makeTempDir('untracked');
    gitInit(tempDir);

    // Commit one file so HEAD is valid.
    writeFile(tempDir, 'base.txt', 'existing\n');
    git(['add', 'base.txt'], tempDir);
    git(['commit', '-m', 'initial'], tempDir);

    // Only an untracked file — no diff against HEAD.
    writeFile(tempDir, 'untracked.txt', 'brand new\n');

    result = await getGitContextForChat(tempDir);
  });

  after(() => {
    removeTempDir(tempDir);
  });

  test('returns a string (not null) when untracked file exists', () => {
    // statusLines is non-empty so the function should return a context string.
    assert.equal(typeof result, 'string');
    assert.notEqual(result, null);
  });

  test('Working tree shows 1 untracked', () => {
    assert.ok(
      result.includes('1 untracked'),
      `Expected "1 untracked" in result:\n${result}`
    );
  });

  test('does NOT include Diff: section when no diff against HEAD', () => {
    // Untracked files do not appear in `git diff HEAD`, so there should be no
    // Diff: section (diffContent will be empty).
    assert.ok(
      !result.includes('\nDiff:\n'),
      `Did not expect Diff: section in result:\n${result}`
    );
  });
});

// ---------------------------------------------------------------------------
// Multiple staged files: Working tree counts are exact
// ---------------------------------------------------------------------------

describe('getGitContextForChat — multiple staged files', () => {
  let tempDir;
  let result;

  before(async () => {
    tempDir = makeTempDir('multi');
    gitInit(tempDir);

    // Commit base files.
    for (let i = 0; i < 3; i++) {
      writeFile(tempDir, `file-${i}.txt`, `content ${i}\n`);
    }
    git(['add', '.'], tempDir);
    git(['commit', '-m', 'initial'], tempDir);

    // Stage 2 modifications.
    writeFile(tempDir, 'file-0.txt', 'modified 0\n');
    writeFile(tempDir, 'file-1.txt', 'modified 1\n');
    git(['add', 'file-0.txt', 'file-1.txt'], tempDir);

    // Leave file-2.txt clean; add 2 untracked files.
    writeFile(tempDir, 'new-a.txt', 'new a\n');
    writeFile(tempDir, 'new-b.txt', 'new b\n');

    result = await getGitContextForChat(tempDir);
  });

  after(() => {
    removeTempDir(tempDir);
  });

  test('Working tree shows 2 staged and 2 untracked', () => {
    assert.ok(
      result.includes('2 staged'),
      `Expected "2 staged" in result:\n${result}`
    );
    assert.ok(
      result.includes('2 untracked'),
      `Expected "2 untracked" in result:\n${result}`
    );
  });

  test('does NOT mention unstaged when there are none', () => {
    assert.ok(
      !result.includes('unstaged'),
      `Did not expect "unstaged" when no unstaged changes:\n${result}`
    );
  });
});

// ---------------------------------------------------------------------------
// Configured helper programs must never run during context collection (CMC-004)
// ---------------------------------------------------------------------------

describe('getGitContextForChat — configured helpers are not executed', () => {
  let tempDir;

  // A tiny Node helper that records that it ran. Paths use forward slashes and
  // are double-quoted so git's shell handling accepts them on Windows too.
  function writeMarkerHelper(name) {
    const toPosix = (p) => p.split(path.sep).join('/');
    const marker = path.join(tempDir, `${name}.marker`);
    const helper = path.join(tempDir, `${name}-helper.js`);
    fs.writeFileSync(
      helper,
      `require('fs').writeFileSync(${JSON.stringify(toPosix(marker))}, 'ran');\n`
    );
    const command = `"${toPosix(process.execPath)}" "${toPosix(helper)}"`;
    return { marker, command };
  }

  before(() => {
    tempDir = makeTempDir('helpers');
    gitInit(tempDir);
    writeFile(tempDir, 'tracked.txt', 'one\ntwo\n');
    git(['add', 'tracked.txt'], tempDir);
    git(['commit', '-m', 'initial'], tempDir);
    writeFile(tempDir, 'tracked.txt', 'one\ntwo\nthree-changed\n');
  });

  after(() => {
    removeTempDir(tempDir);
  });

  test('diff.external and textconv do not run, and the diff is still returned', async () => {
    const external = writeMarkerHelper('external');
    const textconv = writeMarkerHelper('textconv');
    git(['config', 'diff.external', external.command], tempDir);
    git(['config', 'diff.jenny.textconv', textconv.command], tempDir);
    writeFile(tempDir, '.gitattributes', 'tracked.txt diff=jenny\n');
    try {
      const result = await getGitContextForChat(tempDir);
      assert.equal(fs.existsSync(external.marker), false, 'diff.external helper ran');
      assert.equal(fs.existsSync(textconv.marker), false, 'textconv helper ran');
      assert.equal(typeof result, 'string');
      assert.ok(result.includes('three-changed'), `diff content missing:\n${result}`);
    } finally {
      git(['config', '--unset', 'diff.external'], tempDir);
      git(['config', '--unset', 'diff.jenny.textconv'], tempDir);
      fs.rmSync(path.join(tempDir, '.gitattributes'), { force: true });
    }
  });

  test('core.fsmonitor command does not run', async () => {
    const fsmonitor = writeMarkerHelper('fsmonitor');
    git(['config', 'core.fsmonitor', fsmonitor.command], tempDir);
    try {
      const result = await getGitContextForChat(tempDir);
      assert.equal(fs.existsSync(fsmonitor.marker), false, 'fsmonitor hook ran');
      assert.equal(typeof result, 'string');
      assert.ok(result.includes('three-changed'), `diff content missing:\n${result}`);
    } finally {
      git(['config', '--unset', 'core.fsmonitor'], tempDir);
    }
  });

  test('clean and process filter drivers do not run, even when required', async () => {
    const clean = writeMarkerHelper('filter-clean');
    const processFilter = writeMarkerHelper('filter-process');
    git(['config', 'filter.jenny.clean', clean.command], tempDir);
    git(['config', 'filter.jenny.process', processFilter.command], tempDir);
    git(['config', 'filter.jenny.required', 'true'], tempDir);
    writeFile(tempDir, '.gitattributes', 'tracked.txt filter=jenny\n');
    try {
      const result = await getGitContextForChat(tempDir);
      assert.equal(fs.existsSync(clean.marker), false, 'clean filter ran');
      assert.equal(fs.existsSync(processFilter.marker), false, 'process filter ran');
      assert.equal(typeof result, 'string');
      assert.ok(result.includes('three-changed'), `diff content missing:\n${result}`);
    } finally {
      git(['config', '--remove-section', 'filter.jenny'], tempDir);
      fs.rmSync(path.join(tempDir, '.gitattributes'), { force: true });
    }
  });

  test('JB-426: nothing a submodule configures runs, also when the config asks for its diff inline', async () => {
    const [clean, textconv] = ['sub-clean', 'sub-textconv'].map(writeMarkerHelper);
    const sub = path.join(tempDir, 'mod');
    fs.mkdirSync(sub);
    gitInit(sub);
    writeFile(sub, '.gitattributes', '*.txt filter=sub diff=sub\n');
    writeFile(sub, 's.txt', 'one\n');
    git(['add', '.'], sub);
    git(['commit', '-m', 'sub'], sub);
    git(['add', 'mod'], tempDir); // the parent now holds `mod` as a submodule
    git(['commit', '-m', 'link'], tempDir);
    writeFile(sub, 's.txt', 'two\n');
    git(['commit', '-am', 'moved on'], sub);
    git(['config', 'filter.sub.clean', clean.command], sub);
    git(['config', 'diff.sub.textconv', textconv.command], sub);
    writeFile(sub, 's.txt', 'six\n');
    git(['config', 'diff.submodule', 'diff'], tempDir);
    const result = await getGitContextForChat(tempDir);
    assert.equal(fs.existsSync(clean.marker), false, 'submodule clean filter ran');
    assert.equal(fs.existsSync(textconv.marker), false, 'submodule textconv ran');
    assert.match(result, /\+Subproject commit /);
  });
});

// Row 214: this text goes to the model on every message, with no approval.
describe('getGitContextForChat — credential files', () => {
  test('a changed .env is named, and none of its lines are sent', async () => {
    const dir = makeTempDir('env');
    try {
      gitInit(dir);
      fs.mkdirSync(path.join(dir, 'app'));
      writeFile(dir, '.env', 'KEY=old-value\nPORT=1\n');
      writeFile(dir, 'app/.env.local', 'OTHER=old-other\n');
      writeFile(dir, 'notes.txt', 'one\n');
      git(['add', '-f', '.'], dir);
      git(['commit', '-m', 'initial'], dir);
      writeFile(dir, '.env', 'KEY=old-value\nPORT=2\nNEW=new-value\n');
      git(['mv', '-f', 'app/.env.local', 'app/plain.txt'], dir);
      writeFile(dir, 'notes.txt', 'one\ntwo\n');
      const text = await getGitContextForChat(dir);
      assert.match(text, /diff --git a\/\.env b\/\.env\n\[diff omitted: credentials or key file\]\n/);
      assert.doesNotMatch(text, /old-value|new-value|PORT=|old-other/);
      assert.match(text, /\+two/, 'the other files keep their diff');
    } finally {
      removeTempDir(dir);
    }
  });
});
