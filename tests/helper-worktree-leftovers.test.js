'use strict';
// new-test-file: split from helper-worktree-service.test.js, which came close to its time limit (every test makes a real
// Git worktree): copies and ignored files left behind, and the start-up pass that settles them.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { waitFor } = require('./helpers/session-runtime-chat-adapter-harness');
const { buildCommittedRepo, runGit } = require('./helpers/git-template-repo');
const { createTrackedTempDir } = require('./helpers/resource-cleanup');
const { createHelperWorktrees } = require('../services/backend/helper-worktree-service');
const { deleteSessionWithQuiescence } = require('../services/backend/backend-session-delete-lifecycle');
const { recordFile } = require('../services/backend/helper-typed-edits');
const { reasonOf, toolCall } = require('./helpers/specialist-chat');
const { templates, repo, branches, summaryOf, target, writer, finish } = require('./helpers/helper-worktree-chat');

test('a copy left behind can be deleted once nobody decides about it or works in it', async (t) => {
  const run = await writer(t);
  const { h, at, root } = run;
  const { worktree_id: worktreeId, branch } = run.summary.helper_meta.write;
  const copies = h.service.helperWorktrees;
  const left = async () => [...await copies.leftCopies(root, [worktreeId, 'wt_unknown'])];
  const seen = async () => (await copies.leftCopies(root, [worktreeId])).get(worktreeId);
  const refusal = async (digest) => (await copies.deleteLeftCopy(root, { worktreeId, digest })).reason;
  assert.deepEqual(await left(), [], 'its helper still runs');
  fs.writeFileSync(path.join(at, 'app.txt'), 'left\n');
  await finish(h, run, (state) => state.files === 1);
  assert.deepEqual(await left(), [], 'its edits wait for the owner');
  assert.equal(await refusal(''), 'copy_in_use');
  assert.equal((await h.control.keepHelperEdits(target(h, run.answer))).ok, true);
  const first = await seen();
  assert.deepEqual([first.files, first.ignored, /^[0-9a-f]{64}$/u.test(first.digest)], [1, 0, true]);
  assert.equal((await seen()).digest, first.digest, 'reading it twice changes nothing');
  const chat = h.service.sessionStore.createSession({ title: 'Works there' });
  h.service.sessionStore.setSessionWorktreePath(chat.id, at, { durable: true });
  assert.equal(await refusal(first.digest), 'copy_in_use');
  h.service.sessionStore.setSessionWorktreePath(chat.id, null, { durable: true });
  // A project whose own folder it is keeps it.
  const { projectService } = h.service;
  h.service.projectService = { list: () => [{ root_path: null }, { root_path: at }] };
  assert.deepEqual([await left(), await refusal(first.digest)], [[], 'copy_in_use']);
  h.service.projectService = projectService;
  // The same file edited again is still one file, and is not what the owner was shown.
  fs.writeFileSync(path.join(at, 'app.txt'), 'edited since the menu was read\n');
  assert.equal(await refusal(first.digest), 'copy_changed');
  assert.equal(fs.readFileSync(path.join(at, 'app.txt'), 'utf8'), 'edited since the menu was read\n', 'a refusal touches nothing');
  // A program can put the size and the modification time back; the change is still seen (JB-598).
  const edited = await seen();
  const before = fs.statSync(path.join(at, 'app.txt'));
  fs.writeFileSync(path.join(at, 'app.txt'), 'EDITED since the menu was read\n');
  fs.utimesSync(path.join(at, 'app.txt'), before.atime, before.mtime);
  assert.equal(await refusal(edited.digest), 'copy_changed');
  // Another branch checked out while the copy was read: refused, and that branch keeps its commit (JB-598).
  const late = await seen();
  const { lstat } = fs.promises;
  let switched = null;
  fs.promises.lstat = async (...args) => {
    const stat = await lstat(...args);
    switched ??= runGit(at, ['checkout', '-q', '-b', 'late-branch']);
    await switched;
    return stat;
  };
  try { assert.equal(await refusal(late.digest), 'copy_changed'); } finally { fs.promises.lstat = lstat; }
  assert.ok(switched);
  assert.equal(fs.readFileSync(path.join(at, 'app.txt'), 'utf8'), 'EDITED since the menu was read\n');
  // Another branch checked out in it is not the copy's to take back.
  await runGit(at, ['checkout', '-q', '-b', 'feature-x']);
  assert.deepEqual([await left(), await refusal(first.digest)], [[], 'copy_changed']);
  await runGit(at, ['checkout', '-q', branch]);
  // What Git ignores is counted apart, so the owner can be told it goes too.
  fs.writeFileSync(path.join(at, '.gitignore'), 'out.log\n');
  fs.writeFileSync(path.join(at, 'out.log'), 'built\n');
  const last = await seen();
  assert.deepEqual([last.files, last.ignored], [2, 1]);
  const elsewhere = await repo();
  assert.equal((await copies.deleteLeftCopy(elsewhere, { worktreeId, digest: last.digest })).reason, 'copy_in_use', 'another repository');
  // The folder stays when a program holds it, and the answer says its changes may be gone.
  const remove = h.service.worktreeService.deleteWorktree;
  h.service.worktreeService.deleteWorktree = async () => ({ success: false, reason: 'locked' });
  assert.equal(await refusal(last.digest), 'copy_half_deleted');
  h.service.worktreeService.deleteWorktree = remove;
  const emptied = await seen();
  assert.deepEqual([emptied.files, emptied.ignored], [0, 0]);
  assert.deepEqual(await copies.deleteLeftCopy(root, { worktreeId, digest: emptied.digest }), { ok: true });
  assert.equal(fs.existsSync(at), false);
  assert.equal((await branches(root)).includes(branch), false);
  assert.equal(fs.readFileSync(path.join(root, 'app.txt'), 'utf8'), 'one\ntwo\nthree\n', 'the project itself is untouched');
  assert.match((await runGit(root, ['branch', '--list', 'feature-x'])).stdout, /feature-x/, 'the other branch stays');
  assert.equal(await refusal(emptied.digest), 'copy_in_use', 'gone already');
});

test('a copy whose chat was deleted with "Keep worktrees on disk" is listed and can go', async (t) => {
  const run = await writer(t);
  const { h, at, root } = run;
  fs.writeFileSync(path.join(at, 'app.txt'), 'kept at the delete\n');
  await finish(h, run, (state) => state.files === 1);
  await deleteSessionWithQuiescence(h.service, h.sessionId, { helperWorktrees: 'keep' });
  const worktreeId = run.summary.helper_meta.write.worktree_id;
  const { files, digest } = (await h.service.helperWorktrees.leftCopies(root, [worktreeId])).get(worktreeId);
  assert.equal(files, 1);
  assert.deepEqual(await h.service.helperWorktrees.deleteLeftCopy(root, { worktreeId, digest }), { ok: true });
  assert.equal(fs.existsSync(at), false);
});

test('the start-up pass settles a helper an exit cut short and removes a worktree nothing names', async (t) => {
  const run = await writer(t);
  const { h, at, root } = run;
  fs.writeFileSync(path.join(at, 'app.txt'), 'cut short\n');
  const settle = h.service.helperWorktrees.settle;
  h.service.helperWorktrees.settle = async () => {}; // the exit came before the settle
  run.entry.complete();
  await waitFor(() => h.runtime.store.get(run.work.work_id).status === 'completed', () => 'completed');
  h.service.helperWorktrees.settle = settle;
  const orphan = await h.service.worktreeService.createWorktree({ workspaceRoot: root, name: 'orphan-1', branch: 'jenny-helper/orphan-1',
    baseRef: run.summary.helper_meta.write.base_commit, owner: { session_id: `sess_child_${'a'.repeat(64)}` } });
  assert.equal(orphan.success, true, JSON.stringify(orphan));
  const restarted = createHelperWorktrees(h.service);
  await restarted.reconcile();
  assert.equal(summaryOf(h, run.answer.helperSessionId).helper_write_state.files, 1);
  assert.equal(fs.readFileSync(path.join(at, 'app.txt'), 'utf8'), 'cut short\n');
  assert.equal(fs.existsSync(orphan.worktree.worktree_path), false);
  // A worktree the owner removed by hand reads as missing.
  await runGit(root, ['worktree', 'remove', '--force', at]);
  await restarted.reconcile();
  assert.equal(summaryOf(h, run.answer.helperSessionId).helper_write_state.outcome, 'missing');
});

test('start-up finishes a removal the owner decided on, and hands a taken-over worktree to its follow-up', async (t) => {
  const run = await writer(t);
  const { h, root, at } = run;
  fs.writeFileSync(path.join(at, 'app.txt'), 'edited\n');
  await finish(h, run, (state) => state.files === 1);
  const { deleteWorktree } = h.service.worktreeService;
  h.service.worktreeService.deleteWorktree = async () => ({ success: false, reason: 'busy' });
  assert.deepEqual(await h.control.discardHelperEdits({ ...target(h, run.answer), confirmed: true }), { ok: true, removed: false });
  h.service.worktreeService.deleteWorktree = deleteWorktree;
  fs.writeFileSync(path.join(at, 'app.txt'), 'still dirty\n');
  await createHelperWorktrees(h.service).reconcile();
  assert.equal(fs.existsSync(at), false, 'the discarded copy is gone, dirty or not');
  assert.equal(await branches(root), '');
});

test('JB-346: a drive that is away keeps the edits waiting; a copy that is gone can be let go', async (t) => {
  const run = await writer(t);
  const { h, at } = run;
  fs.writeFileSync(path.join(at, 'app.txt'), 'edited\n');
  await finish(h, run, (state) => state.files === 1);
  const away = `${path.dirname(at)}-away`;
  fs.renameSync(path.dirname(at), away);
  await h.service.helperWorktrees.settle(run.answer.helperSessionId);
  assert.equal(summaryOf(h, run.answer.helperSessionId).helper_write_state.outcome || '', '', 'the folder around it is away too');
  fs.renameSync(away, path.dirname(at));
  fs.rmSync(at, { recursive: true, force: true });
  const gone = target(h, run.answer);
  assert.equal((await h.control.mergeHelperEdits(gone)).reason, 'worktree_missing');
  assert.equal((await h.control.discardHelperEdits(gone)).ok, false, 'not without a yes');
  assert.deepEqual(await h.control.discardHelperEdits({ ...gone, confirmed: true }), { ok: true, removed: false });
  assert.deepEqual(h.service.helperWorktrees.waitingFor(h.sessionId), []);
});

// Row 286 B1: what a test run leaves behind is ignored by Git; only a file the helper itself wrote there is an edit.
const ignoring = async () => fs.realpathSync.native(await templates.copy('ignoring',
  (dir) => buildCommittedRepo(dir, { 'app.txt': 'one\n', '.gitignore': 'dist/\nnode_modules/\n*.log\n' }), 'jenny-helper-ig-'));
const put = (at, name, text = 'x') => { fs.mkdirSync(path.dirname(path.join(at, name)), { recursive: true }); fs.writeFileSync(path.join(at, name), text); };
const deep = `node_modules/${Array.from({ length: 12 }, (_, index) => `a-rather-long-package-${index}`).join('/')}/index.js`;

test('ignored files a command left do not hold a worktree: it goes as unchanged and its slot is free', async (t) => {
  const run = await writer(t, { root: await ignoring() });
  assert.equal(reasonOf(toolCall(run.entry, 'write_file', { path: 'app.txt', content: 'one\n' })), 'granted');
  put(run.at, 'dist/app.js');
  put(run.at, 'test.log');
  put(run.at, deep);
  await finish(run.h, run, (state) => state.outcome === 'unchanged');
  await waitFor(() => !fs.existsSync(run.at), () => JSON.stringify(run.h.logs.slice(-5)));
  await waitFor(() => run.h.service.worktreeService._registryService.listAll().every((row) => row.status !== 'available'), () => 'row');
  assert.equal(fs.readFileSync(path.join(run.root, 'app.txt'), 'utf8'), 'one\n');
});

test('an ignored file the helper wrote itself waits for the owner, by any of its names, and so does an unknown record', async (t) => {
  const absolute = (at) => path.join(at, 'dist', 'app.js');
  for (const [name, act] of Object.entries({
    write: ({ entry }) => toolCall(entry, 'write_file', { path: 'dist/app.js', content: 'x' }),
    edit: ({ entry, at }) => toolCall(entry, 'edit_file', { path: absolute(at), old_text: 'a', new_text: 'b' }),
    move: ({ entry }) => toolCall(entry, 'move_file', { source: 'app.js', destination: './dist/app.js' }),
    moves: ({ entry }) => toolCall(entry, 'move_file', { moves: [{ source: 'app.js', destination: 'dist' }] }),
    unknown: ({ at }) => { fs.rmSync(recordFile(at)); },
    // JB-624: a command of the helper empties the record, or writes to it.
    emptied: ({ entry, at }) => { toolCall(entry, 'write_file', { path: 'dist/app.js', content: 'x' }); fs.writeFileSync(recordFile(at), ''); },
    added: ({ at }) => { fs.appendFileSync(recordFile(at), '"other.txt"\n'); },
  })) {
    const run = await writer(t, { root: await ignoring() });
    act(run);
    put(run.at, 'dist/app.js');
    await finish(run.h, run, (state) => state.files === 0);
    assert.equal(summaryOf(run.h, run.answer.helperSessionId).helper_write_state.outcome, null, name);
    assert.equal(fs.existsSync(absolute(run.at)), true, name);
  }
});

test('ignored leftovers beside a real edit are still named in the review', async (t) => {
  const run = await writer(t, { root: await ignoring() });
  put(run.at, 'app.txt', 'two\n');
  put(run.at, 'dist/app.js');
  await finish(run.h, run, (state) => state.files === 1);
  const review = await run.h.control.reviewHelperEdits(target(run.h, run.answer));
  assert.deepEqual([review.files.length, review.ignored, review.merge.unseen.left], [1, 1, false]);
});

test('a merge that would delete an ignored file the helper wrote itself needs its own yes', async (t) => {
  const run = await writer(t, { root: await ignoring() });
  put(run.at, 'app.txt', 'two\n');
  toolCall(run.entry, 'write_file', { path: 'dist/app.js', content: 'x' });
  put(run.at, 'dist/app.js');
  await finish(run.h, run, (state) => state.files === 1);
  const { merge } = await run.h.control.reviewHelperEdits(target(run.h, run.answer));
  assert.deepEqual([merge.ready, merge.unseen.left], [true, true]);
  const request = { ...target(run.h, run.answer), reviewed: merge.digest };
  assert.equal((await run.h.control.mergeHelperEdits(request)).reason, 'unseen_files');
  assert.equal(fs.existsSync(path.join(run.at, 'dist/app.js')), true);
  assert.equal((await run.h.control.mergeHelperEdits({ ...request, confirmedUnseen: true })).ok, true);
});

test('the record of a worktree that is still there is never forgotten, however many there are', () => {
  const { noteTypedEdit, startTypedEdits, wroteIgnored } = require('../services/backend/helper-typed-edits');
  const base = createTrackedTempDir('jenny-typed-edits-');
  const worktrees = Array.from({ length: 258 }, (_value, index) => {
    const at = path.join(base, `w${index}`);
    const gitDir = path.join(base, 'repo', '.git', 'worktrees', `w${index}`);
    put(at, '.git', `gitdir: ${gitDir}\n`);
    put(gitDir, 'commondir', '../..\n');
    put(gitDir, 'gitdir', `${path.join(at, '.git')}\n`);
    startTypedEdits(at);
    return at;
  });
  assert.equal(noteTypedEdit(worktrees[0], 'write_file', { path: 'dist/app.js' }), true);
  for (const at of worktrees.slice(1)) noteTypedEdit(at, 'write_file', { path: 'a' });
  fs.writeFileSync(recordFile(worktrees[0]), '');
  assert.equal(wroteIgnored(worktrees[0], ['dist/']), true, 'emptied since, so not known');
});
