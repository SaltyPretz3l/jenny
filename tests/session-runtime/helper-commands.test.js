'use strict';
// new-test-file: row 286 slice B, a new surface (commands for a helper in its own worktree: who gets them, what of a
// command is refused, and which environment it runs with).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { waitFor } = require('../helpers/session-runtime-chat-adapter-harness');
const { idleChat, launchRunning, reply, startOf } = require('../helpers/subagent-idle-chat');
const { buildCommittedRepo, createGitTemplates } = require('../helpers/git-template-repo');
const { cleanupTrackedResources } = require('../helpers/resource-cleanup');
const { projectRoot, reasonOf, specialistText, specialists, toolCall } = require('../helpers/specialist-chat');
const { getTrustedExecutionBinding } = require('../../services/backend/session-execution-authority');
const { applyRuntimeChildSendFields } = require('../../services/session-runtime/child-capabilities');
const { commandOverlayFor } = require('../../services/session-runtime/helper-commands');

const templates = createGitTemplates();
after(async () => { await templates.dispose(); await cleanupTrackedResources(); });
const repo = async () => fs.realpathSync.native(await templates.copy('base',
  (dir) => buildCommittedRepo(dir, { 'app.txt': 'one\n', 'lib/util.txt': 'util\n' }), 'jenny-helper-cmd-'));

async function chat(t, { change = () => {}, runMode = 'auto', files = null } = {}) {
  const root = await repo();
  const h = await idleChat(t, { project: { root, runMode } });
  if (files) specialists(h, root, files);
  h.root = root;
  h.chatUi = {};
  h.state = {};
  Object.assign(h.service.featureFlags, { subagent_commands: true, subagent_resume: true });
  h.service.configService = { ...h.service.configService, getState: () => h.state, getChatUiState: () => h.chatUi };
  change(h);
  return h;
}
const writer = (h, patch = {}) => launchRunning(h, { mode: 'write', title: 'Fix the app', ...patch });
function sent({ request }) {
  const params = { execution_context: {} };
  applyRuntimeChildSendFields(params, request.runtimeExecutionAuthority, request.runtimeOperationGateway, null, false);
  return params.runtime_helper_write;
}
const run = (entry, args = {}, tool = 'run_command') => toolCall(entry, tool, { command: 'npm test', ...args });
// What the model reads: the check every tool call passes before anything starts.
function said({ request }, args = {}) {
  const { runtimeOperationGateway: gateway, runtimeExecutionAuthority: binding, sessionId } = request;
  const answer = gateway.tools.executionAuthority.checkRuntimeOperation(binding, { api_version: '2026-10-15', schema_version: 1,
    phase: 'check', operation_id: 'said', request_id: gateway.inference.requestId, session_id: sessionId,
    authority_revision: getTrustedExecutionBinding(binding).authorityRevision, tool_name: 'run_command', arguments: { command: 'npm test', ...args } });
  return answer.error?.message || '';
}

test('a helper in its own worktree runs commands there, plain or as a built-in specialist', async (t) => {
  for (const [patch, files] of [[{}, null], [{ specialist: 'builtin.general' }, {}]]) {
    const h = await chat(t, { files });
    const { entry } = await writer(h, patch);
    assert.equal(sent(entry).commands, true, JSON.stringify(patch));
    assert.equal(reasonOf(run(entry)), 'granted', JSON.stringify(patch));
    assert.equal(reasonOf(run(entry, { cwd: 'lib' })), 'granted');
  }
});

test('only a foreground command inside the worktree starts; every other way to start a program is refused', async (t) => {
  const h = await chat(t);
  const { entry } = await writer(h);
  assert.match(said(entry, { run_in_background: true }), /background/u);
  for (const cwd of ['..', '\\\\host.invalid\\share', h.root, os.tmpdir(), 'missing', 7]) assert.match(said(entry, { cwd }), /inside your worktree/u, String(cwd));
  for (const tool of ['run_temp_script', 'monitor', 'python_execute', 'stop_background_job']) {
    assert.notEqual(reasonOf(run(entry, {}, tool)), 'granted', tool);
  }
});

test('any switch turned off refuses the next command of a running helper, and its file edits go on', async (t) => {
  for (const [name, off] of Object.entries({
    flag: (h) => { h.service.featureFlags.subagent_commands = false; },
    setting: (h) => { h.chatUi = { helpersCommands: false }; },
    edits: (h) => { h.chatUi = { helpersWrite: false }; },
    lockdown: (h) => {
      h.service.featureFlags.session_offline_lockdown = true;
      h.service.sessionStore.setSessionPreferences(h.sessionId, { lockdown: true });
    },
    hosted: (h) => { h.service.hostMode = 'server'; },
    sandbox: (h) => { h.service.commandSandbox = { enabled: true }; },
    container: (h) => { h.service.workspaceToolchain = { commandOverlay: (root) => (root === h.root ? { container: { program: 'x' } } : null) }; },
  })) {
    const h = await chat(t);
    const { entry } = await writer(h);
    assert.equal(reasonOf(run(entry)), 'granted', name);
    off(h);
    assert.equal(reasonOf(run(entry)), 'helper_refused', name);
    if (name === 'sandbox') assert.match(said(entry), /Docker sandbox/u);
    if (name === 'container') assert.match(said(entry), /dev container/u);
    if (name !== 'lockdown') assert.equal(reasonOf(toolCall(entry, 'write_file', { path: 'app.txt', content: 'x' })), 'granted', name);
  }
});

test('a chat taken out of Auto stops its running helper before another command', async (t) => {
  const h = await chat(t);
  const { entry } = await writer(h);
  assert.equal(reasonOf(run(entry)), 'granted');
  h.service.sessionStore.setSessionPreferences(h.sessionId, { run_mode: 'ask' });
  assert.equal(reasonOf(run(entry)), 'project_authority_stale');
});

test('a worktree made while commands were off never gets them, and neither does a follow-up in it', async (t) => {
  const h = await chat(t, { change: (host) => { host.chatUi = { helpersCommands: false }; } });
  const first = await writer(h);
  const at = h.service.sessionStore.getSessionWorktreePath(first.work.session_id);
  h.chatUi = {};
  assert.equal('commands' in sent(first.entry), false);
  assert.equal(reasonOf(run(first.entry)), 'helper_refused');
  fs.writeFileSync(path.join(at, 'app.txt'), 'edited\n');
  reply(h, first.work, 'Done.');
  first.entry.complete();
  await waitFor(() => h.service.sessionStore.peekSessionSummary(first.work.session_id).helper_write_state?.files === 1, () => JSON.stringify(h.logs.slice(-5)));
  const next = await h.control.resumeHelper({ sessionId: h.sessionId, helperSessionId: first.work.session_id,
    resumeId: 'resume_0001', text: 'Now test it', mode: 'auto' });
  assert.equal(next.mode, 'exact', JSON.stringify(next));
  await waitFor(() => startOf(h, next.helperSessionId), () => JSON.stringify(h.logs.slice(-5)));
  assert.equal(reasonOf(run(startOf(h, next.helperSessionId))), 'helper_refused');
});

test('a helper that reads, one in the project folder itself and an owner\'s specialist get no commands', async (t) => {
  const reads = await launchRunning(await chat(t));
  assert.notEqual(reasonOf(run(reads.entry)), 'granted');
  const root = projectRoot(t);
  const plain = await idleChat(t, { project: { root, runMode: 'auto', worktrees: false } });
  plain.service.featureFlags.subagent_commands = true;
  const shared = await launchRunning(plain, { mode: 'write', confirmedShared: true, sharedFolder: root });
  assert.equal('commands' in sent(shared.entry), false);
  assert.equal(reasonOf(run(shared.entry)), 'helper_refused');
  const own = await writer(await chat(t, { files: { fixer: specialistText('mode: write') } }), { specialist: 'project.fixer' });
  assert.equal('commands' in sent(own.entry), false);
  assert.notEqual(reasonOf(run(own.entry)), 'granted');
});

test('in Ask a command needs the owner\'s answer, and a rule of the project against it holds in the worktree', async (t) => {
  const h = await chat(t, { runMode: 'ask' });
  const { entry } = await writer(h);
  assert.equal(reasonOf(run(entry)), 'policy_rejected');
  const auto = await chat(t);
  const { entry: runs, work } = await writer(auto);
  const { project_id: projectId } = auto.service.projectAuthority.captureSession(work.session_id);
  assert.equal(projectId, auto.service.projectAuthority.captureSession(auto.sessionId).project_id, 'rules are the project\'s, not the folder\'s');
  const store = auto.service.sessionExecutionAuthority._permissionStore;
  const getSnapshot = store.getSnapshot.bind(store);
  store.getSnapshot = (authority) => {
    const snapshot = getSnapshot(authority);
    return authority?.project_id !== projectId ? snapshot : { ...snapshot,
      rules: [{ id: 'never', decision: 'deny', match: { tool_id: 'run_command' } }, ...(snapshot.rules || [])] };
  };
  assert.equal(reasonOf(run(runs)), 'policy_rejected');
});

test('its commands get the project\'s environment, less what names the project folder', async (t) => {
  const h = await chat(t);
  const { work } = await writer(h);
  const at = h.service.sessionStore.getSessionWorktreePath(work.session_id);
  const forward = h.root.replace(/\\/gu, '/');
  const env = { APP_ENV: 'dev', VENV: path.join(h.root, '.venv'), URL: `file:///${forward}/x`, LIST: `a;${forward}/bin`,
    BASH: forward.replace(/^([A-Za-z]):/u, '/$1'), REL: './bin' };
  h.service.workspaceToolchain = { commandOverlay: (root) => (root === h.root ? { env, unset: ['GONE'] } : null) };
  assert.deepEqual(commandOverlayFor(h.service, at, work.session_id), { env: { APP_ENV: 'dev', REL: './bin' }, unset: ['GONE'] });
  assert.deepEqual(commandOverlayFor(h.service, h.root, h.sessionId).env, env, 'a chat keeps all of it');
  h.service.workspaceToolchain = { commandOverlay: () => ({ container: { program: 'x' } }) };
  assert.deepEqual(commandOverlayFor(h.service, at, work.session_id), { container: {} }, 'never this PC instead of the container');
});
