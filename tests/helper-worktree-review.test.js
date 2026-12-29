'use strict';
// new-test-file: row 257 Wave 4, a new surface (what a helper changed in its worktree, and applying it to the project).

const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildCommittedRepo, createGitTemplates, runGit } = require('./helpers/git-template-repo');
const { cleanupTrackedResources, createTrackedTempDir } = require('./helpers/resource-cleanup');
const { ReviewError, git, inspectWorktree, listChanges, mergeWorktree, previewMerge, reviewWorktree } = require('../services/backend/helper-worktree-review');

// The PC's own Git settings do not leak in.
const emptyGitConfig = path.join(createTrackedTempDir('jenny-review-config-'), 'empty');
fs.writeFileSync(emptyGitConfig, '');
process.env.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_SYSTEM = emptyGitConfig;
const templates = createGitTemplates();
after(async () => { await templates.dispose(); await cleanupTrackedResources(); });
const LINES = Array.from({ length: 20 }, (_value, index) => `line ${index + 1}`);
const TEXT = `${LINES.join('\n')}\n`;
const edited = (index, text) => `${LINES.map((line, at) => (at === index ? text : line)).join('\n')}\n`;

// A project and a detached worktree of its HEAD, the way a helper starts.
async function setup() {
  const root = fs.realpathSync.native(await templates.copy('base', (dir) => buildCommittedRepo(dir,
    { 'a.txt': TEXT, 'gone.txt': 'gone\n', 'dir/b.txt': 'b\n', '.gitignore': 'ignored/\n' }), 'jenny-review-'));
  const at = path.join(fs.realpathSync.native(createTrackedTempDir('jenny-review-wt-')), 'wt');
  const base = (await runGit(root, ['rev-parse', 'HEAD'])).stdout.trim();
  await runGit(root, ['worktree', 'add', '-b', 'jenny-helper/x', at, base]);
  const put = (dir) => (name, text) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
  return { root, at, base, helper: put(at), project: put(root), read: (name) => fs.readFileSync(path.join(root, name), 'utf8'),
    has: (name) => fs.existsSync(path.join(root, name)) };
}
// Merges what was just reviewed, the way the window does.
async function mergeReviewed(s, options = {}) {
  const { digest } = await previewMerge(s.root, s.at, await reviewWorktree(s.at, s.base));
  return mergeWorktree(s.root, s.at, s.base, { digest, ...options });
}
const refusedAs = (reason) => (error) => error instanceof ReviewError && error.reason === reason;

test('nothing changed reads as unchanged; edits, commits and ignored files do not', async () => {
  const s = await setup();
  assert.deepEqual(await inspectWorktree(s.at, s.base), { changed: false, files: 0, commits: 0, ignored: 0 });
  s.helper('.jenny/state.json', '{}');
  assert.equal((await inspectWorktree(s.at, s.base)).changed, false, 'the app\'s own state is not an edit');
  s.helper('ignored/build.log', 'x');
  assert.deepEqual(await inspectWorktree(s.at, s.base), { changed: true, files: 0, commits: 0, ignored: 1 });
  s.helper('a.txt', edited(0, 'first'));
  await runGit(s.at, ['commit', '-am', 'by the helper']);
  const found = await inspectWorktree(s.at, s.base);
  assert.deepEqual([found.files, found.commits], [1, 1], 'a committed edit still counts against the base');
  await assert.rejects(inspectWorktree(s.at, 'HEAD'), refusedAs('base_unknown'));
});

test('the review lists each change with its hunks and hides credential files', async () => {
  const s = await setup();
  s.helper('a.txt', edited(4, 'FIVE'));
  s.helper('added.txt', 'one\ntwo\n');
  s.helper('.env', 'TOKEN=secret-value\n');
  s.helper('bin.dat', Buffer.from([0, 1, 2]));
  fs.unlinkSync(path.join(s.at, 'gone.txt'));
  const review = await reviewWorktree(s.at, s.base);
  const by = Object.fromEntries(review.files.map((file) => [file.path, file]));
  assert.deepEqual([review.total, review.truncated], [5, false]);
  assert.deepEqual([by['a.txt'].status, by['a.txt'].additions, by['a.txt'].deletions], ['modified', 1, 1]);
  assert.ok(by['a.txt'].hunks[0].lines.includes('+FIVE') && by['a.txt'].hunks[0].lines.includes('-line 5'));
  assert.deepEqual([by['added.txt'].status, by['added.txt'].hunks[0].lines], ['created', ['+one', '+two']]);
  assert.deepEqual([by['gone.txt'].status, by['gone.txt'].deletions], ['deleted', 1]);
  assert.equal(by['bin.dat'].binary, true);
  assert.deepEqual([by['.env'].hidden, by['.env'].hunks], [true, []]);
  assert.ok(!JSON.stringify(review).includes('secret-value'));
  // Words of a file that look like git's own heading, after a line end that git does not know, move no diff.
  for (const end of ['\r', '\u2028']) {
    s.helper('a.txt', `${TEXT}x${end}diff --git a/z b/z\n`);
    s.helper('dir/b.txt', 'EVIL\n');
    const shown = Object.fromEntries((await reviewWorktree(s.at, s.base)).files.map((file) => [file.path, file]));
    assert.deepEqual(shown['dir/b.txt'].hunks[0].lines, ['-b', '+EVIL']);
    assert.equal(shown['a.txt'].additions, 1);
  }
});

test('a merge writes the working tree only: created, changed, deleted, and a clean combination of both sides', async () => {
  const s = await setup();
  s.helper('a.txt', edited(18, 'NINETEEN'));
  s.helper('deep/er/new.txt', 'new\n');
  fs.unlinkSync(path.join(s.at, 'gone.txt'));
  s.project('a.txt', edited(1, 'TWO'));
  s.project('mine.txt', 'untracked by the owner\n');
  const { digest, ...preview } = await previewMerge(s.root, s.at, await reviewWorktree(s.at, s.base));
  assert.deepEqual(preview, { files: 3, diverged: ['a.txt'], conflicts: [], unseen: { hidden: [], partial: [], unlisted: 0, left: false } });
  assert.equal(s.read('a.txt'), edited(1, 'TWO'), 'a preview writes nothing');
  const head = (await runGit(s.root, ['rev-parse', 'HEAD'])).stdout;
  const { paths, ...counts } = await mergeWorktree(s.root, s.at, s.base, { digest });
  assert.deepEqual(counts, { files: 3, written: 3, diverged: ['a.txt'] });
  assert.deepEqual([...paths].sort(), ['a.txt', 'deep/er/new.txt', 'gone.txt'], 'what was written, the delete included');
  assert.equal(s.read('a.txt'), `${LINES.map((line, at) => (at === 1 ? 'TWO' : at === 18 ? 'NINETEEN' : line)).join('\n')}\n`);
  assert.equal(s.read('deep/er/new.txt'), 'new\n');
  assert.deepEqual([s.has('gone.txt'), s.read('mine.txt')], [false, 'untracked by the owner\n']);
  assert.equal((await runGit(s.root, ['rev-parse', 'HEAD'])).stdout, head);
  assert.equal((await runGit(s.root, ['diff', '--cached', '--name-only'])).stdout, '', 'the index is not touched');
  assert.deepEqual((await mergeWorktree(s.root, s.at, s.base, { digest })).written, 0, 'a repeat finds everything applied');
});

test('one conflict refuses the whole merge: both changed a line, both created a file, deleted against edited', async () => {
  const s = await setup();
  s.helper('a.txt', edited(4, 'HELPER'));
  s.helper('both.txt', 'helper\n');
  s.helper('fine.txt', 'fine\n');
  fs.unlinkSync(path.join(s.at, 'gone.txt'));
  s.project('a.txt', edited(4, 'OWNER'));
  s.project('both.txt', 'owner\n');
  s.project('gone.txt', 'kept by the owner\n');
  await assert.rejects(mergeReviewed(s), (error) => refusedAs('conflict')(error)
    && assert.deepEqual([...error.extra.conflicts].sort(), ['a.txt', 'both.txt', 'gone.txt']) === undefined);
  assert.deepEqual([s.read('a.txt'), s.read('both.txt'), s.read('gone.txt'), s.has('fine.txt')],
    [edited(4, 'OWNER'), 'owner\n', 'kept by the owner\n', false]);
});

test('a link or junction on either side is refused, and nothing outside the project is written', async (t) => {
  const s = await setup();
  const outside = createTrackedTempDir('jenny-review-outside-');
  fs.writeFileSync(path.join(outside, 'b.txt'), 'outside\n');
  s.helper('dir/b.txt', 'changed\n');
  fs.rmSync(path.join(s.root, 'dir'), { recursive: true });
  fs.symlinkSync(outside, path.join(s.root, 'dir'), 'junction');
  await assert.rejects(mergeReviewed(s), refusedAs('unsafe_path'));
  assert.equal(fs.readFileSync(path.join(outside, 'b.txt'), 'utf8'), 'outside\n');
  const other = await setup();
  fs.rmSync(path.join(other.at, 'dir'), { recursive: true });
  fs.symlinkSync(outside, path.join(other.at, 'dir'), 'junction');
  // Git reads the junction as a folder or a link by platform; neither may bring outside bytes into the project.
  await assert.rejects(mergeReviewed(other), ReviewError);
  assert.equal(other.read('dir/b.txt'), 'b\n');
  if (process.platform === 'win32') t.diagnostic('file symlinks need a privilege on Windows; junctions covered');
  else {
    const link = await setup();
    fs.symlinkSync('/etc/passwd', path.join(link.at, 'link'));
    await assert.rejects(mergeReviewed(link), refusedAs('unsafe_path'));
  }
});

test('a failure part way puts the project back as it was', async () => {
  const s = await setup();
  s.helper('a.txt', edited(4, 'HELPER'));
  s.helper('dir/b.txt', 'helper b\n');
  s.helper('new.txt', 'new\n');
  const fsp = require('node:fs/promises');
  const { rename } = fsp;
  let calls = 0;
  fsp.rename = async (...args) => { calls += 1; if (calls === 3) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); return rename(...args); };
  try { await assert.rejects(mergeReviewed(s), refusedAs('write_failed')); } finally { fsp.rename = rename; }
  assert.deepEqual([s.read('a.txt'), s.read('dir/b.txt'), s.has('new.txt')], [TEXT, 'b\n', false]);
  assert.deepEqual(fs.readdirSync(s.root).filter((name) => name.startsWith('.jenny-merge-')), []);
  assert.equal((await listChanges(s.at, s.base)).length, 3, 'the helper\'s edits are still there');
});

test('JB-338: a merge applies only what was reviewed, and files the review could not show need their own yes', async () => {
  const s = await setup();
  s.helper('a.txt', edited(4, 'FIVE'));
  const { digest } = await previewMerge(s.root, s.at, await reviewWorktree(s.at, s.base));
  s.helper('a.txt', edited(4, 'SOMETHING ELSE'));
  await assert.rejects(mergeWorktree(s.root, s.at, s.base, { digest }), refusedAs('review_outdated'));
  await assert.rejects(mergeWorktree(s.root, s.at, s.base), refusedAs('review_outdated'));
  s.helper('.env', 'TOKEN=x\n');
  s.helper('long.js', `${' '.repeat(5000)}hidden();\n`);
  s.helper('bin.dat', Buffer.from([0, 1, 2]));
  const { unseen } = await previewMerge(s.root, s.at, await reviewWorktree(s.at, s.base));
  assert.deepEqual({ ...unseen, partial: [...unseen.partial].sort() }, { hidden: ['.env'], partial: ['bin.dat', 'long.js'], unlisted: 0, left: false });
  await assert.rejects(mergeReviewed(s), refusedAs('unseen_files'));
  assert.deepEqual([s.read('a.txt'), s.has('.env')], [TEXT, false]);
  assert.equal((await mergeReviewed(s, { acceptUnseen: true })).written, 4);
  assert.equal(s.read('.env'), 'TOKEN=x\n');
});

test('JB-345: a tracked file under .jenny is counted, and a merge leaves it behind', async () => {
  const s = await setup();
  s.project('.jenny/rules.md', 'one\n');
  await runGit(s.root, ['add', '-f', '.jenny/rules.md']);
  await runGit(s.root, ['commit', '-m', 'rules']);
  s.base = (await runGit(s.root, ['rev-parse', 'HEAD'])).stdout.trim();
  await runGit(s.at, ['reset', '--hard', s.base]);
  s.helper('.jenny/rules.md', 'two\n');
  assert.deepEqual(await inspectWorktree(s.at, s.base), { changed: true, files: 0, commits: 0, ignored: 0 });
  const review = await reviewWorktree(s.at, s.base);
  assert.deepEqual([review.jennyFiles, review.total], [1, 0]);
  s.helper('a.txt', edited(4, 'FIVE'));
  await assert.rejects(mergeReviewed(s), refusedAs('unseen_files'), 'it goes with the copy, so that needs a yes');
  assert.equal((await mergeReviewed(s, { acceptUnseen: true })).written, 1);
});

test('JB-347: a changed run permission is applied where the file system has it, and never counted where it does not', async () => {
  const s = await setup();
  await runGit(s.at, ['config', 'core.fileMode', 'true']);
  if (process.platform === 'win32') {
    // Git on Windows takes the permission from its index: the change is told by the commit.
    await runGit(s.at, ['config', 'core.fileMode', 'false']);
    await runGit(s.at, ['update-index', '--chmod=+x', 'a.txt']);
  } else fs.chmodSync(path.join(s.at, 'a.txt'), 0o755);
  const changes = await listChanges(s.at, s.base);
  assert.deepEqual(changes.map(({ path: name, baseMode, mode }) => [name, baseMode, mode]), [['a.txt', '100644', '100755']]);
  const preview = await previewMerge(s.root, s.at, await reviewWorktree(s.at, s.base));
  if (process.platform === 'win32') { assert.equal(preview.files, 0); return; }
  assert.equal((await mergeReviewed(s)).written, 1);
  assert.equal(fs.statSync(path.join(s.root, 'a.txt')).mode & 0o111, 0o111);
});

// Repository programs that record that they ran. A clean filter also passes its input through.
function hostile() {
  const dir = createTrackedTempDir('jenny-review-markers-');
  const forward = (value) => value.split(path.sep).join('/');
  return { ran: () => fs.readdirSync(dir).sort(),
    command: (name, passInput = false) => `"${forward(process.execPath)}" -e "require('fs').appendFileSync(process.argv[1],'ran')${passInput ? ';process.stdin.pipe(process.stdout)' : ''}" "${forward(path.join(dir, name))}"` };
}
// Same content, newer time: git has to read the file again, through the clean filter.
function touch(file) {
  fs.writeFileSync(file, fs.readFileSync(file));
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(file, later, later);
}

test('JB-426: looking at a worktree runs no program the repository configures', async () => {
  const s = await setup();
  const { command, ran } = hostile();
  s.project('.git/info/attributes', '*.txt filter=evil\n');
  await runGit(s.root, ['config', 'filter.evil.clean', command('clean', true)]);
  await runGit(s.root, ['config', 'core.fsmonitor', command('fsmonitor')]);
  s.helper('a.txt', edited(0, 'first'));
  touch(path.join(s.at, 'gone.txt'));
  touch(path.join(s.root, 'gone.txt'));

  assert.equal((await inspectWorktree(s.at, s.base)).files, 1);
  assert.deepEqual((await reviewWorktree(s.at, s.base)).files.map((file) => file.path), ['a.txt']);
  assert.equal(await git(s.root, ['status', '--porcelain']), '');
  assert.deepEqual(ran(), []);
});

test('JB-426: a checked-out submodule is judged by its own files, and nothing it configures runs', async () => {
  const s = await setup();
  const { command, ran } = hostile();
  const inside = path.join(s.root, 'mod');
  fs.mkdirSync(inside);
  await runGit(inside, ['init']);
  s.project('mod/.gitattributes', '*.txt filter=sub diff=sub\n');
  s.project('mod/s.txt', 'one\n');
  const identity = ['-c', 'user.name=Jenny', '-c', 'user.email=jenny@example.invalid', '-c', 'commit.gpgsign=false'];
  await runGit(inside, ['add', '.']);
  await runGit(inside, [...identity, 'commit', '-m', 'sub']);
  await runGit(s.root, ['add', 'mod']);
  await runGit(s.root, ['commit', '-m', 'link']);
  s.base = (await runGit(s.root, ['rev-parse', 'HEAD'])).stdout.trim();
  await runGit(s.at, ['reset', '--hard', s.base]);
  const checkout = path.join(s.at, 'mod');
  await runGit(s.at, ['clone', '--quiet', inside, checkout]);
  await runGit(checkout, ['config', 'filter.sub.clean', command('submodule-clean', true)]);
  await runGit(checkout, ['config', 'diff.sub.textconv', command('submodule-textconv')]);
  await runGit(s.root, ['config', 'diff.submodule', 'diff']);
  touch(path.join(checkout, 's.txt'));
  assert.equal((await inspectWorktree(s.at, s.base)).changed, false, 'a checkout with nothing new is no edit');

  s.helper('mod/notes.md', 'untracked inside the submodule\n');
  assert.deepEqual(await inspectWorktree(s.at, s.base), { changed: true, files: 1, commits: 0, ignored: 0 });
  assert.deepEqual((await listChanges(s.at, s.base)).map(({ path: name, mode }) => [name, mode]), [['mod', '160000']]);
  assert.deepEqual((await reviewWorktree(s.at, s.base)).files.map((file) => file.path), ['mod']);
  await assert.rejects(mergeReviewed(s), refusedAs('unsupported_file'));

  fs.unlinkSync(path.join(checkout, 'notes.md'));
  s.helper('mod/s.txt', 'two\n');
  assert.deepEqual(ran(), []);
  // The commit is the test's own write: it may run the filter, so that is put back afterwards.
  await runGit(checkout, ['config', '--unset', 'filter.sub.clean']);
  await runGit(checkout, [...identity, 'commit', '--quiet', '-am', 'moved on']);
  await runGit(checkout, ['config', 'filter.sub.clean', command('submodule-clean', true)]);
  touch(path.join(checkout, 's.txt'));
  assert.deepEqual((await reviewWorktree(s.at, s.base)).files.map((file) => file.path), ['mod']);
  assert.deepEqual(ran(), []);
});

test('JB-501: a review and a merge run no filter the repository names, and still combine both sides', async () => {
  const s = await setup();
  const { command, ran } = hostile();
  s.project('.git/info/attributes', '*.txt filter=evil\n');
  for (const key of ['clean', 'smudge']) await runGit(s.root, ['config', `filter.evil.${key}`, command(key, true)]);
  s.helper('a.txt', edited(18, 'NINETEEN'));
  s.project('a.txt', edited(1, 'TWO'));
  const { conflicts, diverged } = await previewMerge(s.root, s.at, await reviewWorktree(s.at, s.base));
  assert.deepEqual([conflicts, diverged], [[], ['a.txt']]);
  assert.deepEqual(ran(), []);
  assert.equal((await mergeReviewed(s)).written, 1);
  assert.equal(s.read('a.txt'), `${LINES.map((line, at) => (at === 1 ? 'TWO' : at === 18 ? 'NINETEEN' : line)).join('\n')}\n`);
  assert.deepEqual(ran(), []);
});
