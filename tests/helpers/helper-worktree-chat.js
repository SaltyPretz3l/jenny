'use strict';
// A chat with one writing helper in a worktree of its own, for the helper-worktree tests.

const { after } = require('node:test');
const fs = require('node:fs');
const { waitFor } = require('./session-runtime-chat-adapter-harness');
const { idleChat, launchRunning, reply } = require('./subagent-idle-chat');
const { buildCommittedRepo, createGitTemplates, runGit } = require('./git-template-repo');
const { cleanupTrackedResources } = require('./resource-cleanup');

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

module.exports = { templates, repo, writeArgs, branches, summaryOf, target, mergeRead, writer, finish };
