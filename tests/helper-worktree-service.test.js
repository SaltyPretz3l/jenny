'use strict';
// new-test-file: row 257 Wave 4, a new surface (writing helpers, their worktrees and what the owner decides about them).
// The review and merge of one worktree are in helper-worktree-review.test.js.

const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { waitFor } = require('./helpers/session-runtime-chat-adapter-harness');
const { idleChat, launchArgs, launchRunning, reply } = require('./helpers/subagent-idle-chat');
const { fixture } = require('./helpers/session-runtime-children-fixture');
const { buildCommittedRepo, createGitTemplates, initStandardRepo, runGit } = require('./helpers/git-template-repo');
const { cleanupTrackedResources, createTrackedTempDir } = require('./helpers/resource-cleanup');
const { createHelperWorktrees } = require('../services/backend/helper-worktree-service');
const { deleteSessionWithQuiescence } = require('../services/backend/backend-session-delete-lifecycle');
const { createHelperSessionRetention } = require('../services/backend/helper-session-retention');

const templates = createGitTemplates();
after(async () => { await templates.dispose(); await cleanupTrackedResources(); });
const repo = async () => fs.realpathSync.native(await templates.copy('base',
  (dir) => buildCommittedRepo(dir, { 'app.txt': 'one\ntwo\nthree\n', 'lib/util.txt': 'util\n' }), 'jenny-helper-wt-'));
const writeArgs = (patch = {}) => ({ mode: 'write', title: 'Fix the app', ...patch });
const branches = async (root) => (await runGit(root, ['branch', '--list', 'jenny-helper/*'])).stdout.trim();
const summaryOf = (h, id) => h.service.sessionStore.peekSessionSummary(id);
const target = (h, answer) => ({ sessionId: h.sessionId, helperSessionId: answer.helperSessionId });

// Merge as the window sends it: with the digest of the review that was read.
async function mergeRead(h, request) {
  const review = await h.control.reviewHelperEdits(request);
  return h.control.mergeHelperEdits({ ...request, reviewed: review.merge?.digest });
}

async function writer(t, options = {}) {
  const root = options.root || await repo();
  const h = await idleChat(t, { project: { root, ...options.project } });
  const run = await launchRunning(h, writeArgs(options.args));
  const summary = summaryOf(h, run.answer.helperSessionId);
  return { h, root, ...run, at: summary.worktree_path, summary };
}
// Ends the helper's turn and waits for its worktree to be settled.
async function finish(h, { work, entry }, settled) {
  reply(h, work, 'Done.');
  entry.complete();
  await waitFor(() => h.runtime.store.get(work.work_id).status === 'completed', () => JSON.stringify(h.logs.slice(-5)));
  await waitFor(() => settled(summaryOf(h, work.session_id).helper_write_state || {}), () => JSON.stringify(h.logs.slice(-8)));
}

test('a writing helper of a Git project gets a worktree of its own, bound before its work exists', async (t) => {
  const root = await repo();
  fs.writeFileSync(path.join(root, 'app.txt'), 'uncommitted\n');
  const { h, answer, work, at, summary } = await writer(t, { root });
  const { write } = summary.helper_meta;
  assert.equal(write.kind, 'worktree');
  assert.match(write.branch, /^jenny-helper\/fix-the-app-[0-9a-f]{8}$/u);
  assert.equal(write.parent_dirty, true);
  assert.equal(write.base_commit, (await runGit(root, ['rev-parse', 'HEAD'])).stdout.trim());
  assert.equal(fs.readFileSync(path.join(at, 'app.txt'), 'utf8'), 'one\ntwo\nthree\n', 'the parent\'s uncommitted edit is not copied');
  assert.equal(work.authority.root_path, at);
  assert.equal(work.authority.root_id, h.service.projectAuthority.captureSession(answer.helperSessionId).root_id);
  assert.notEqual(work.authority.root_id, h.service.projectAuthority.captureSession(h.sessionId).root_id);
  assert.deepEqual([work.input.request.runtimeChildReadOnly, work.input.request.runtimeChildWrite, work.input.request.approvalMode],
    [false, 'worktree', 'auto_run']);
  const [row] = h.control.listHelpers({ sessionId: h.sessionId }).helpers;
  assert.deepEqual(row.write, { kind: 'worktree', branch: write.branch, parentDirty: true, confirmed: false, files: null, outcome: '', needsAttention: false });
  const logged = JSON.stringify(h.logs);
  assert.ok(!logged.includes(at) && !logged.includes(at.replace(/\\/gu, '\\\\')), 'no path in a log');
});

test('it never runs above its parent chat: Ask stays prompt, Plan refuses, the switches refuse', async (t) => {
  const { work } = await writer(t, { project: { runMode: 'ask' } });
  assert.equal(work.input.request.approvalMode, 'prompt');
  const h = await idleChat(t, { project: { root: await repo(), runMode: 'plan' } });
  assert.deepEqual(await h.control.launchHelper(launchArgs(h, writeArgs())), { ok: false, reason: 'write_mode' });
  h.service.sessionStore.setSessionPreferences?.(h.sessionId, { run_mode: 'auto' });
  h.service.configService.getChatUiState = () => ({ helpersWrite: false });
  assert.equal((await h.control.launchHelper(launchArgs(h, writeArgs({ launchId: 'launch_0002' })))).ok, false);
  assert.equal(h.service.helperWorktrees.offered(), false);
  h.service.configService.getChatUiState = () => ({ helpersWrite: true });
  h.service.featureFlags.subagent_write_helpers = false;
  assert.equal(h.service.helperWorktrees.offered(), false);
  assert.equal(h.service.worktreeService._registryService.listAll().length, 0, 'a refused launch leaves no worktree');
});

test('a helper that changed nothing leaves no worktree and no branch', async (t) => {
  const run = await writer(t);
  await finish(run.h, run, (state) => state.outcome === 'unchanged');
  await waitFor(() => !fs.existsSync(run.at), () => JSON.stringify(run.h.logs.slice(-5)));
  await waitFor(() => run.h.service.worktreeService._registryService.listAll().every((row) => row.status !== 'available'), () => 'row');
  // The branch goes last, after the folder and its row.
  for (let left = 200; left && await branches(run.root); left -= 1) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(await branches(run.root), '');
  assert.deepEqual(await run.h.control.reviewHelperEdits(target(run.h, run.answer)), { ok: false, reason: 'already_settled', outcome: 'unchanged' });
});

test('its edits wait for the owner, who reviews and merges them; the parent\'s own edits stay', async (t) => {
  const run = await writer(t);
  const { h, root, at } = run;
  fs.writeFileSync(path.join(at, 'app.txt'), 'one\ntwo\nTHREE\n');
  fs.writeFileSync(path.join(at, 'new.txt'), 'new\n');
  fs.writeFileSync(path.join(root, 'lib/util.txt'), 'edited by the owner\n');
  const live = await h.control.reviewHelperEdits(target(h, run.answer));
  assert.deepEqual([live.ok, live.live, live.files.length, live.merge], [true, true, 2, null], 'a live helper can be read, not merged');
  assert.deepEqual(await h.control.mergeHelperEdits(target(h, run.answer)), { ok: false, reason: 'still_running' });
  await finish(h, run, (state) => state.files === 2);
  const [row] = h.control.listHelpers({ sessionId: h.sessionId }).helpers;
  assert.deepEqual([row.write.needsAttention, row.write.files], [true, 2]);
  const review = await h.control.reviewHelperEdits(target(h, run.answer));
  assert.deepEqual([review.live, review.merge.ready, review.merge.conflicts], [false, true, []]);
  assert.equal((await h.control.mergeHelperEdits(target(h, run.answer))).reason, 'review_outdated', 'JB-338: not without the review');
  const told = [];
  h.service.chatWorkspace = { notifyWorktreeChanged: (id) => told.push(id) };
  const merged = await h.control.mergeHelperEdits({ ...target(h, run.answer), reviewed: review.merge.digest });
  assert.deepEqual(told, [h.sessionId], "the chat's Changes list is read again");
  assert.deepEqual([merged.ok, merged.files, merged.removed], [true, 2, true], JSON.stringify(merged));
  assert.equal(fs.readFileSync(path.join(root, 'app.txt'), 'utf8'), 'one\ntwo\nTHREE\n');
  assert.equal(fs.readFileSync(path.join(root, 'lib/util.txt'), 'utf8'), 'edited by the owner\n');
  // What the merge wrote is kept on the record and given to the helper's row, never to the session summary.
  const written = ['app.txt', 'new.txt'];
  assert.deepEqual([...h.service.sessionStore.peekSession(run.answer.helperSessionId).helper_write_state.paths].sort(), written);
  assert.equal(summaryOf(h, run.answer.helperSessionId).helper_write_state.paths, undefined);
  const [done] = h.control.listHelpers({ sessionId: h.sessionId }).helpers;
  assert.deepEqual([done.write.outcome, [...(done.write.paths || [])].sort(), done.write.pathsCut], ['merged', written, false]);
  assert.equal(merged.paths, undefined, 'the merge reply stays as it was');
  assert.equal(fs.existsSync(at), false);
  assert.equal(await branches(root), '');
  assert.ok(h.events.some((event) => event.kind === 'helper_worktree' && event.helperSessionId === run.answer.helperSessionId));
  assert.equal((await h.control.mergeHelperEdits(target(h, run.answer))).reason, 'already_settled');
});

test('a conflict refuses the whole merge and writes nothing; Keep and Discard still answer', async (t) => {
  const run = await writer(t);
  const { h, root, at } = run;
  fs.writeFileSync(path.join(at, 'app.txt'), 'one\nHELPER\nthree\n');
  fs.writeFileSync(path.join(at, 'other.txt'), 'other\n');
  fs.writeFileSync(path.join(root, 'app.txt'), 'one\nOWNER\nthree\n');
  await finish(h, run, (state) => state.files === 2);
  const refused = await mergeRead(h, target(h, run.answer));
  assert.deepEqual([refused.ok, refused.reason, refused.conflicts], [false, 'conflict', ['app.txt']], JSON.stringify(refused));
  assert.equal(fs.readFileSync(path.join(root, 'app.txt'), 'utf8'), 'one\nOWNER\nthree\n');
  assert.equal(fs.existsSync(path.join(root, 'other.txt')), false);
  assert.equal((await h.control.discardHelperEdits(target(h, run.answer))).reason, 'confirmation_required');
  assert.equal(fs.existsSync(at), true);
  assert.deepEqual(await h.control.discardHelperEdits({ ...target(h, run.answer), confirmed: true }), { ok: true, removed: true });
  assert.equal(fs.existsSync(at), false);
  assert.equal(await branches(root), '');
});

test('Keep hands the worktree to the owner; another chat, a wrong id and extra keys are refused', async (t) => {
  const run = await writer(t);
  const { h, at } = run;
  fs.writeFileSync(path.join(at, 'app.txt'), 'kept\n');
  await finish(h, run, (state) => state.files === 1);
  const other = h.service.sessionStore.createSession({ title: 'Other' });
  assert.equal((await h.control.keepHelperEdits({ ...target(h, run.answer), sessionId: other.id })).reason, 'not_found');
  assert.equal((await h.control.keepHelperEdits({ ...target(h, run.answer), path: at })).reason, 'invalid');
  assert.equal((await h.control.keepHelperEdits(target(h, run.answer))).ok, true);
  assert.equal(fs.readFileSync(path.join(at, 'app.txt'), 'utf8'), 'kept\n');
  assert.deepEqual(h.service.helperWorktrees.waitingFor(h.sessionId), []);
});

test('deleting the chat asks while edits wait; Discard drops them, Keep leaves them on disk', async (t) => {
  for (const choice of ['keep', 'discard']) {
    const run = await writer(t);
    const { h, at, root } = run;
    fs.writeFileSync(path.join(at, 'app.txt'), 'waiting\n');
    await finish(h, run, (state) => state.files === 1);
    const asked = await deleteSessionWithQuiescence(h.service, h.sessionId, { helperWorktrees: 'ask' });
    assert.deepEqual([asked.deleted, asked.reason, asked.helper_worktrees.length, asked.helper_worktrees[0].files], [false, 'helper_worktrees', 1, 1]);
    assert.ok(summaryOf(h, h.sessionId), 'nothing was deleted');
    const done = await deleteSessionWithQuiescence(h.service, h.sessionId, { helperWorktrees: choice });
    assert.equal(done.deleted, true, JSON.stringify(done));
    assert.equal(summaryOf(h, run.answer.helperSessionId), null);
    assert.equal(fs.existsSync(at), choice === 'keep');
    assert.equal((await branches(root)) !== '', choice === 'keep');
  }
});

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

test('launches made together cannot pass the cap of three', async (t) => {
  const h = await idleChat(t, { project: { root: await repo() } });
  const authority = h.service.projectAuthority.captureSession(h.sessionId);
  const issue = (at) => h.service.helperWorktrees.issue({ context: { trusted: { readOnly: false, mode: 'assist' }, authority }, sessionId: `sess_child_${String(at).repeat(64)}`,
    parentSessionId: h.sessionId, title: 'Together' }).then((issued) => { t.after(() => h.service.helperWorktrees.release(issued)); return 'ok'; }, (error) => error.code);
  const answers = await Promise.all([1, 2, 3, 4].map(issue));
  assert.deepEqual([answers.filter((answer) => answer === 'ok').length <= 3, answers.includes('runtime_child_write_capacity')], [true, true], JSON.stringify(answers));
});

test('retention keeps a helper whose edits wait', async (t) => {
  const run = await writer(t);
  fs.writeFileSync(path.join(run.at, 'app.txt'), 'waiting\n');
  await finish(run.h, run, (state) => state.files === 1);
  const prune = createHelperSessionRetention(run.h.service, { now: () => Date.now() + 400 * 86400000 });
  await prune();
  assert.ok(summaryOf(run.h, run.answer.helperSessionId));
  assert.equal(summaryOf(run.h, run.answer.helperSessionId).helper_pruned_at || null, null);
});

test('a folder that is not a Git checkout is shared, and only after the owner confirms it', async (t) => {
  const plain = fs.realpathSync.native(createTrackedTempDir('jenny-helper-plain-'));
  const empty = fs.realpathSync.native(createTrackedTempDir('jenny-helper-nocommit-'));
  await initStandardRepo(empty);
  for (const root of [plain, empty]) {
    const h = await idleChat(t, { project: { root } });
    assert.deepEqual(await h.control.launchHelper(launchArgs(h, writeArgs())), { ok: false, reason: 'confirm_shared', folder: root });
    assert.deepEqual(await h.control.launchHelper(launchArgs(h, writeArgs({ confirmedShared: true, sharedFolder: path.join(root, 'other') }))),
      { ok: false, reason: 'confirm_shared', folder: root }, 'a yes for another folder is no yes for this one');
    const { answer, work } = await launchRunning(h, writeArgs({ confirmedShared: true, sharedFolder: root }));
    const summary = summaryOf(h, answer.helperSessionId);
    assert.deepEqual([summary.helper_meta.write, summary.worktree_path || null], [{ kind: 'shared' }, null]);
    assert.ok(summary.helper_write_state.confirmed_at);
    assert.equal(work.authority.root_path, root);
    assert.equal(work.input.request.approvalMode, 'prompt', 'a shared folder never runs unasked by run mode');
  }
});

test('a model\'s own spawn names `write` only while the switch is on, and at most three write at once', async (t) => {
  const root = await repo();
  const h = await fixture(t, { turn: true, project: { root } });
  const spawn = (call, extra = {}) => h.batch({ action: 'spawn', operation_id: `delegate:req-1:${call}:task:1:spawn`, call_id: call,
    ordinal: 1, count: 1, task: 'Edit the app', ...extra });
  const first = await spawn('call_1', { write: true });
  assert.equal(first.status, 'ok', JSON.stringify(first));
  assert.deepEqual(Object.keys(first.helper_batch.write).sort(), ['branch', 'kind', 'parent_dirty']);
  assert.equal(first.helper_batch.write.kind, 'worktree');
  for (const call of ['call_2', 'call_3']) assert.equal((await spawn(call, { write: true })).status, 'ok');
  const fourth = await spawn('call_4', { write: true });
  assert.equal(fourth.status, 'rejected', JSON.stringify(fourth));
  assert.equal((await spawn('call_5', { write: 'yes' })).status, 'rejected');
  assert.equal(h.service.worktreeService._registryService.listAll().length, 3);
});

test('a follow-up on a writing helper goes on in its worktree; once that is settled only Start fresh is offered', async (t) => {
  const run = await writer(t);
  const { h, at } = run;
  Object.assign(h.service.featureFlags, { subagent_resume: true });
  fs.writeFileSync(path.join(at, 'app.txt'), 'first attempt\n');
  await finish(h, run, (state) => state.files === 1);
  const resume = (patch) => h.control.resumeHelper({ ...target(h, run.answer), resumeId: 'resume_0001', text: 'Go on.', mode: 'auto', ...patch });
  assert.equal((await h.control.previewResume(target(h, run.answer))).state, 'available');
  // While the follow-up is being published nobody can merge or drop the edits under it; a failed one gives them back.
  const source = summaryOf(h, run.answer.helperSessionId);
  const claimed = await h.service.helperWorktrees.issue({ context: { trusted: { readOnly: false, mode: 'assist' }, authority: h.service.projectAuthority.captureSession(h.sessionId) },
    sessionId: 'x', parentSessionId: h.sessionId, title: '', takeOver: h.service.helperWorktrees.takeOverOf(source) });
  assert.deepEqual(await h.control.discardHelperEdits({ ...target(h, run.answer), confirmed: true }), { ok: false, reason: 'already_settled', outcome: 'taken_over' });
  await h.service.helperWorktrees.release(claimed);
  assert.equal((await h.control.reviewHelperEdits(target(h, run.answer))).ok, true);
  const next = await resume();
  assert.deepEqual([next.ok, next.mode], [true, 'exact'], JSON.stringify([next, h.logs.slice(-3)]));
  const summary = summaryOf(h, next.helperSessionId);
  assert.equal(summary.worktree_path, at);
  assert.equal(h.runtime.store.get(next.workId).authority.root_path, at);
  assert.equal(fs.readFileSync(path.join(at, 'app.txt'), 'utf8'), 'first attempt\n');
  assert.deepEqual(await h.control.discardHelperEdits({ ...target(h, run.answer), confirmed: true }).then((answer) => answer.ok), false,
    'the first attempt no longer decides about it');
  await waitFor(() => h.starts.some((entry) => entry.request.sessionId === next.helperSessionId), () => JSON.stringify(h.logs.slice(-4)));
  await finish(h, { work: h.runtime.store.get(next.workId), entry: h.starts.find((entry) => entry.request.sessionId === next.helperSessionId) },
    (state) => state.files === 1);
  const second = { sessionId: h.sessionId, helperSessionId: next.helperSessionId };
  assert.equal((await h.control.discardHelperEdits({ ...second, confirmed: true })).ok, true);
  const gone = await h.control.previewResume(second);
  assert.deepEqual([gone.state, gone.reason], ['fresh_only', 'worktree_gone'], JSON.stringify(gone));
  const fresh = await h.control.resumeHelper({ ...second, resumeId: 'resume_0002', text: 'Try again.', mode: 'fresh' });
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  assert.notEqual(summaryOf(h, fresh.helperSessionId).worktree_path, at);
});

test('Open as full chat takes a waiting worktree along, and leaves a merged one behind', async (t) => {
  for (const settled of [false, true]) {
    const run = await writer(t);
    const { h, at } = run;
    fs.writeFileSync(path.join(at, 'app.txt'), 'edited\n');
    await finish(h, run, (state) => state.files === 1);
    if (settled) assert.equal((await mergeRead(h, target(h, run.answer))).ok, true);
    const opened = await h.control.openAsChat(target(h, run.answer));
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const chat = summaryOf(h, run.answer.helperSessionId);
    assert.deepEqual([chat.session_type === 'helper', chat.worktree_path || null], [false, settled ? null : at]);
    assert.equal(fs.existsSync(at), !settled);
  }
});

test('the runtime refuses a typed edit of the project folder until the owner allowed it', () => {
  const { RuntimeOperations } = require('../services/session-runtime/operations');
  let allowed = false;
  const make = (helperWrite) => ({ helperWrite, sharedEditAllowed: () => allowed, tools: { handle: () => 'admitted' } });
  const admit = (gateway, tool) => RuntimeOperations.prototype.handle.call(gateway,
    { kind: 'tool', phase: 'admit', operation_id: 'op_1', tool_name: tool });
  const shared = make({ kind: 'shared' });
  for (const tool of ['write_file', 'edit_file']) assert.match(JSON.stringify(admit(shared, tool)), /helper_folder_not_confirmed/u);
  assert.equal(admit(shared, 'read_file'), 'admitted');
  assert.equal(admit(make({ kind: 'worktree' }), 'edit_file'), 'admitted');
  assert.equal(admit(make(null), 'edit_file'), 'admitted');
  allowed = true;
  assert.equal(admit(shared, 'edit_file'), 'admitted');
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

// Repository programs that record that they ran, for every step of a checkout and for every ref that moves.
async function hostile(root) {
  const dir = createTrackedTempDir('jenny-helper-markers-');
  const forward = (value) => value.split(path.sep).join('/');
  const command = (name) => `"${forward(process.execPath)}" -e "require('fs').appendFileSync(process.argv[1],'ran');process.stdin.pipe(process.stdout)" "${forward(path.join(dir, name))}"`;
  fs.writeFileSync(path.join(root, '.git', 'info', 'attributes'), '*.txt filter=evil\n');
  for (const key of ['clean', 'smudge']) await runGit(root, ['config', `filter.evil.${key}`, command(key)]);
  for (const hook of ['post-checkout', 'reference-transaction']) {
    fs.writeFileSync(path.join(root, '.git', 'hooks', hook), `#!/bin/sh\necho ran > "${forward(path.join(dir, hook))}"\n`, { mode: 0o755 });
  }
  return () => fs.readdirSync(dir).sort();
}

test('JB-501: starting a helper, Discard and the start-up pass run nothing the repository names', async (t) => {
  const root = await repo();
  const ran = await hostile(root);
  const run = await writer(t, { root });
  const { h, at } = run;
  assert.deepEqual(ran(), [], 'starting');
  fs.writeFileSync(path.join(at, 'app.txt'), 'edited\n');
  await finish(h, run, (state) => state.files === 1);
  const { deleteWorktree } = h.service.worktreeService;
  h.service.worktreeService.deleteWorktree = async () => ({ success: false, reason: 'busy' });
  assert.deepEqual(await h.control.discardHelperEdits({ ...target(h, run.answer), confirmed: true }), { ok: true, removed: false });
  assert.equal(fs.readFileSync(path.join(at, 'app.txt'), 'utf8'), 'one\ntwo\nthree\n');
  assert.deepEqual(ran(), [], 'Discard');
  h.service.worktreeService.deleteWorktree = deleteWorktree;
  fs.writeFileSync(path.join(at, 'app.txt'), 'still dirty\n');
  await createHelperWorktrees(h.service).reconcile();
  assert.equal(fs.existsSync(at), false);
  assert.equal(await branches(root), '');
  assert.deepEqual(ran(), [], 'the start-up pass');
});
