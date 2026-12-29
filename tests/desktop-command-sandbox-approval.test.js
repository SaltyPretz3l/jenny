'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { executeSandboxCommand, sandboxReady, ALLOWED: SANDBOX_BRIDGE_TOOLS } = require('../services/execution/command-bridge');
const { executeElectronToolRequest } = require('../services/backend/electron-tool-bridge');
const { normalizeSandboxResultMetadata } = require('../services/backend/sandbox-result-metadata');
const { normalizeCommandSandbox } = require('../services/shell-config-command-sandbox');
function fixture(policy = 'ask') {
  const process = {};
  let submitted = 0;
  const authority = Object.freeze({ project_id: 'project_test', root_path: '/workspace', root_id: 'root',
    root_revision: 0, device_id: null, inode: null });
  const service = {
    projectAuthority: { captureSession: () => authority, requireCurrent: () => authority },
    sidecarManager: { process }, _desktopPolicyProcess: process,
    activeStreams: new Map([['stream', {}]]),
    configService: { getState: () => ({ commandSandbox: { enabled: true }, safetyMode: 'normal' }) },
    toolPermissionStore: { getSnapshot: () => ({ version: 1, legacy_policies: { run_command: policy }, rules: [] }) },
    commandSandbox: { enabled: true, state: 'ready', execute: async (_args, context, authorize) => {
      const result = await authorize({ command_digest: 'test' }, () => assert.equal(context.isLive(), true));
      if (!result.approved) throw Object.assign(new Error(), { reason: 'sandbox_approval_denied' });
      result.validate();
      submitted += 1;
      return { success: true, status: 'completed', stdout: 'sandboxed', exit_code: 0, cleanup_confirmed: true };
    } },
  };
  const options = { input: { command: 'echo example' }, sessionId: 'session', streamId: 'stream', callId: 'call',
    canonicalReadOnly: false, readOnly: false, planMode: false, authorize: async () => true,
    projectAuthority: authority };
  return { service, options, submitted: () => submitted };
}
test('denial, Plan and missing policy acknowledgement never submit', async () => {
  for (const mode of ['deny', 'plan', 'ack']) {
    const { service, options, submitted } = fixture(mode === 'deny' ? 'deny' : 'ask');
    if (mode === 'plan') options.canonicalReadOnly = true;
    if (mode === 'ack') service._desktopPolicyProcess = null;
    const result = await executeSandboxCommand(service, options);
    assert.equal(result.success, false); assert.equal(submitted(), 0);
  }
});
test('explicit approval and auto policy both pass through Electron authority', async () => {
  for (const policy of ['ask', 'auto']) {
    const setup = fixture(policy);
    let prompts = 0;
    setup.options.authorize = async () => { prompts += 1; return true; };
    const result = await executeSandboxCommand(setup.service, setup.options);
    assert.equal(result.success, true);
    assert.equal(setup.submitted(), 1);
    assert.equal(prompts, policy === 'ask' ? 1 : 0);
    assert.equal(result.metadata.execution.backend, 'docker');
  }
});

test('captured Auto grants cover default sandbox asks, with explicit policy and stale controls', async () => {
  const { SessionExecutionAuthority } = require('../services/backend/session-execution-authority');
  for (const scenario of ['auto', 'ask', 'paranoid', 'explicit_ask', 'rule_ask', 'deny', 'closed', 'forged']) {
    const setup = fixture();
    setup.service.toolPermissionStore.getSnapshot = () => ({ version: 1,
      rules: scenario === 'rule_ask' ? [{ id: 'ask-command', decision: 'ask', match: { tool_id: 'run_command' } }] : [],
      legacy_policies: scenario === 'explicit_ask' ? { run_command: 'ask' }
        : scenario === 'deny' ? { run_command: 'deny' } : {} });
    setup.service.configService.getState = () => ({ commandSandbox: { enabled: true },
      safetyMode: scenario === 'paranoid' ? 'paranoid' : 'normal' });
    const owner = new SessionExecutionAuthority({
      projectAuthority: setup.service.projectAuthority, permissionStore: setup.service.toolPermissionStore,
      knowledgeService: { getSidecarConfig: () => ({ knowledge_roots: [] }) },
      resolveProjectWorkspaceServices: () => ({}),
    });
    setup.options.executionAuthority = owner.captureSession('session', {
      requestId: 'stream', approvalMode: scenario === 'ask' ? 'prompt' : 'auto_run',
    });
    if (scenario === 'closed') owner.close(setup.options.executionAuthority);
    if (scenario === 'forged') setup.options.executionAuthority = { autoRun: true };
    let prompts = 0;
    setup.options.authorize = async () => { prompts++; return true; };
    const result = await executeSandboxCommand(setup.service, setup.options);
    const refused = ['deny', 'closed', 'forged'].includes(scenario);
    assert.equal(result.success, !refused, scenario);
    assert.equal(setup.submitted(), refused ? 0 : 1, scenario);
    assert.equal(prompts, ['auto', 'deny', 'closed', 'forged'].includes(scenario) ? 0 : 1, scenario);
  }
});
test('deny response and foreground-only schema reject without a host fallback', async () => {
  const setup = fixture();
  setup.options.authorize = async () => false;
  assert.equal((await executeSandboxCommand(setup.service, setup.options)).success, false);
  setup.options.input.run_in_background = true;
  assert.equal((await executeSandboxCommand(setup.service, setup.options)).success, false);
  assert.equal(setup.submitted(), 0);
});
test('Electron indirect executable paths are fenced before plugin and checkpoint invocation', async () => {
  const { service } = fixture();
  service.workspaceGitService = { createCheckpoint: () => { throw new Error('must not invoke'); } };
  for (const tool_name of ['__jenny_git_checkpoint','verify','worktree_create','python_execute','plugin:a:b:c']) {
    const result = await executeElectronToolRequest(service, { params: { tool_name } });
    assert.equal(result.success, false);
  }
});
test('config migration fails closed on malformed present sandbox settings', () => {
  assert.deepEqual(normalizeCommandSandbox(undefined), { enabled: false, mode: 'synced', intro: 'done' });
  for (const value of [null, {}, { enabled: 'false' }]) assert.equal(normalizeCommandSandbox(value).enabled, true);
  assert.equal(normalizeCommandSandbox({ enabled: false }).enabled, false);
  // Row 106: an unknown mode never selects synced for a profile that already ran the copy.
  assert.equal(normalizeCommandSandbox({ enabled: true }).mode, 'copy');
  assert.equal(normalizeCommandSandbox({ enabled: true, mode: 'live' }).mode, 'copy');
  assert.equal(normalizeCommandSandbox({ enabled: false, mode: 'copy' }).mode, 'copy');
});
test('persisted sandbox metadata has a bounded allowlist', () => {
  const result = normalizeSandboxResultMetadata({ execution: { backend: 'docker', status: 'completed',
    exit_code: 0, cleanup_confirmed: true, token: 'secret', stdout: 'not metadata' } });
  assert.equal(result.execution.cleanup_confirmed, true);
  assert.equal(result.execution.token, undefined);
  assert.equal(normalizeSandboxResultMetadata({ execution: { backend: 'host', status: 'completed' } }), null);
});
test('an auto decision cannot authorize a later ask policy', async () => {
 const setup = fixture('auto'); let reads = 0;
 setup.service.toolPermissionStore.getSnapshot = () => ({ version: 1, rules: [],
  legacy_policies: { run_command: ++reads >= 3 ? 'ask' : 'auto' } });
 const result = await executeSandboxCommand(setup.service, setup.options);
 assert.equal(result.success, false); assert.equal(setup.submitted(), 0);
});
test('workspace cancellation signal reaches the canonical approval waiter', async () => {
 const setup = fixture(); const controller = new AbortController();
 setup.service.commandSandbox.execute = async (_args, _context, authorize) => {
  const promise = authorize({}, () => {}, controller.signal); controller.abort();
  const authorization = await promise;
  assert.equal(authorization.approved, false);
  throw Object.assign(new Error(), { reason: 'sandbox_approval_denied' });
 };
 setup.options.authorize = (_approval, signal) => new Promise(resolve => {
  signal.addEventListener('abort', () => resolve(false), { once: true });
 });
 assert.equal((await executeSandboxCommand(setup.service, setup.options)).success, false);
});

test('explicit Always allow approval remains valid for the approved command', async () => {
 const setup = fixture('ask'); let policy = 'ask';
 setup.service.toolPermissionStore.getSnapshot = () => ({ version: 1, rules: [], legacy_policies: { run_command: policy } });
 setup.options.authorize = async () => { policy = 'auto'; return true; };
 assert.equal((await executeSandboxCommand(setup.service, setup.options)).success, true);
 assert.equal(setup.submitted(), 1);
});

test('sandbox policy reads remain bound to the captured project', async () => {
 const setup = fixture();
 const seen = [];
 setup.service.toolPermissionStore.getSnapshot = authority => {
  seen.push(authority);
  return { version: 1, rules: [], legacy_policies: { run_command: 'ask' } };
 };
 assert.equal((await executeSandboxCommand(setup.service, setup.options)).success, true);
 assert.ok(seen.length >= 3);
 for (const authority of seen) assert.deepEqual(authority, setup.options.projectAuthority);
});

test('reassigned sessions and unavailable permission storage fail closed', async () => {
 const setup = fixture();
 setup.options.authorize = async () => {
  setup.service.projectAuthority.captureSession = () => ({ ...setup.options.projectAuthority, project_id: 'project_other' });
  return true;
 };
 assert.equal((await executeSandboxCommand(setup.service, setup.options)).success, false);
 assert.equal(setup.submitted(), 0);
 const unavailable = fixture();
 unavailable.service.toolPermissionStore.getSnapshot = () => { throw new Error('unavailable'); };
 assert.equal((await executeSandboxCommand(unavailable.service, unavailable.options)).success, false);
 assert.equal(unavailable.submitted(), 0);
});


test('cancelled bridge result persists before terminal settlement and releases tracking', async () => {
 const { trackSandboxBridgeRequest, settleExecution } = require('../services/execution/execution-settlement');
 const events = []; let complete;
 const service = { commandSandbox: { enabled: true, drainStream: async () => events.push('drained') } };
 const pending = trackSandboxBridgeRequest(service, 'stream', () => new Promise(resolve => { complete = resolve; }),
  result => { assert.equal(result.metadata.execution.status, 'cancelled'); events.push('persisted'); });
 const terminal = settleExecution(service, 'stream').then(() => events.push('terminal'));
 await Promise.resolve();
 assert.deepEqual(events, []);
 complete({ metadata: { execution: { status: 'cancelled', cleanup_confirmed: true } } });
 await Promise.all([pending, terminal]);
 assert.deepEqual(events, ['persisted', 'drained', 'terminal']);
 assert.equal(service._desktopSandboxBridgeRequests.size, 0);
});

test('the sandbox bridge passes every Electron-owned shell-free tool through (seam 17 of a new manifest tool)', () => {
  assert.deepEqual([...SANDBOX_BRIDGE_TOOLS].sort(), ['app_view', 'ask_user', 'away_digest', 'browser', 'chat_configure', 'chat_organize', 'complete_session_handoff', 'conversation_open', 'conversations_recent', 'conversations_search', 'debug_read', 'exit_plan_mode', 'home', 'jenny_help', 'project_create', 'project_notes', 'projects_list', 'propose_command', 'propose_helper_merge', 'propose_session', 'run_command', 'run_view_look', 'schedule_change', 'schedule_list', 'session_export', 'session_prioritize', 'session_status', 'session_stop', 'session_transcript', 'sessions_list', 'settings_change', 'settings_get', 'suggest_next_step', 'task_board', 'terminal_read', 'view_picture']);
});
test('a command stopped while it ran is the user\'s stop, not a failure', async () => {
  const { service, options } = fixture('auto');
  service.commandSandbox.execute = async () => ({ success: false, status: 'cancelled', stdout: 'half', cleanup_confirmed: true });
  const result = await executeSandboxCommand(service, options);
  assert.equal(result.error_code, 'CMP-TOOL-0041');
  assert.match(result.output, /^Stopped before it finished\.\nhalf/);
});
test('a command cut off at its time limit says so and how long it had', async () => {
  const { service, options } = fixture('auto');
  service.commandSandbox.execute = async () => ({ success: false, status: 'timed_out', stdout: 'half', cleanup_confirmed: true });
  const result = await executeSandboxCommand(service, options);
  assert.equal(result.error_code, 'CMP-TOOL-0008');
  assert.match(result.output, /^Stopped after \d+ s, its time limit\.\nhalf/);
});
test('a refusal retrying cannot fix names its limits and is recorded for the card Run', async () => {
  const { service, options } = fixture('auto');
  service.commandSandbox.execute = async () => { throw Object.assign(new Error(), { reason: 'snapshot_limit' }); };
  const result = await executeSandboxCommand(service, options);
  assert.equal(result.success, false);
  assert.equal(result.metadata.execution.reason, 'snapshot_limit');
  assert.match(result.output, /too large to copy into the sandbox \(limits: 64 MiB, 2,048 files and folders, 32 levels deep\)/);
  assert.match(result.output, /turn the command sandbox off in Settings/);
  assert.deepEqual(service.lastSandboxFailure, { streamId: 'stream', reason: 'snapshot_limit' });
  service.commandSandbox.execute = async () => { throw Object.assign(new Error(), { reason: 'sandbox_policy_changed' }); };
  assert.equal((await executeSandboxCommand(service, options)).output, 'Docker sandbox: sandbox policy changed. No host command was run.');
});
test('sandboxReady accepts ready and busy only', () => {
  for (const [state, ready] of [['ready', true], ['busy', true], ['unavailable', false], ['preparing', false],
    ['recovery-required', false], ['disabled', false]]) {
    assert.equal(sandboxReady({ commandSandbox: { state } }), ready, state);
  }
  assert.equal(sandboxReady({}), false);
});

// 2026-11-03 Rust session: `rustc` was missing from the image; behind `| tail` it read as
// success, and a bare exit 127 came back classed as an internal error.
function completedRun(result) {
  const setup = fixture('auto');
  setup.service.commandSandbox.execute = async (_args, _context, authorize) => {
    (await authorize({ command_digest: 'test' }, () => {})).validate();
    return { status: 'completed', cleanup_confirmed: true, ...result };
  };
  return executeSandboxCommand(setup.service, setup.options);
}
test('a completed run reports its exit code and a non-zero exit as the command\'s own result', async () => {
  const failed = await completedRun({ success: false, stdout: 'error[E0599]: no method', exit_code: 1 });
  assert.equal(failed.success, false);
  assert.match(failed.output, /\[exit code 1\]$/u);
  assert.equal(failed.metadata.failure_class, 'precondition_unmet');
  assert.match(failed.metadata.remediation, /exited with code 1\. That is the command's own result/u);
  assert.doesNotMatch(failed.output, /sandbox image has only/u);

  const passed = await completedRun({ success: true, stdout: 'ok', exit_code: 0 });
  assert.equal(passed.output, 'ok\n[exit code 0]');
  assert.equal(passed.metadata.failure_class, undefined);

  const killed = await completedRun({ success: false, stdout: 'working', exit_code: 137 });
  assert.match(killed.output, /^The process was killed, most likely because it ran out of memory\..*\nworking\n\[exit code 137\]$/u);
  const flooded = await completedRun({ status: 'output_limit', success: false, stdout: 'yyy', exit_code: null });
  assert.match(flooded.output, /^Stopped: it printed more than the output limit allows/u);
});
test('a program missing from the sandbox image is named, even when a pipe hides the exit code', async () => {
  const masked = await completedRun({ success: true, stdout: '/bin/sh: 1: rustc: not found', exit_code: 0 });
  assert.match(masked.output, /sandbox image has only Node\.js \(node, npm, npx, yarn\) and Python 3; rustc is not installed there/u);
  assert.match(masked.output, /turn the command sandbox off in Settings/u);

  const bare = await completedRun({ success: false, stderr: '', exit_code: 127 });
  assert.match(bare.output, /sandbox image has only Node\.js .* and Python 3\. Give the user/u);
  assert.equal(bare.metadata.failure_class, 'precondition_unmet');
});

// Row 214 S4: what the sandbox left out is said in the command's output, also for a failed command.
const LEFT_OUT = { omitted_count: 7, omitted: ['.env', '.aws', 'a/b.pem', 'c/id_rsa', 'k.key', 'x.pfx', 'y.pem'].map((item) => ({ path: item, reason: 'sensitive' })) };
const LEFT_OUT_LINE = 'Left out of the sandbox: 7 credential or key files or folders (.env, .aws, a/b.pem, c/id_rsa, k.key, ...). '
  + "They stay on this computer; the variables Jenny passes from the project's .env are not affected. "
  + 'A command that reads one of these files from disk will not find it.';
test('a run that left credential files out says so after the command output, and a failed run does too', async () => {
  const passed = await completedRun({ success: true, stdout: 'ok', exit_code: 0, ...LEFT_OUT });
  assert.equal(passed.output, `ok\n${LEFT_OUT_LINE}\n[exit code 0]`);
  assert.equal(passed.metadata.execution.omitted_count, 7);
  const failed = await completedRun({ success: false, stdout: 'out', stderr: 'boom', exit_code: 2, ...LEFT_OUT });
  assert.equal(failed.output, `out\nboom\n${LEFT_OUT_LINE}\n[exit code 2]`);
  assert.equal(failed.success, false);
  const few = await completedRun({ success: true, stdout: 'ok', exit_code: 0, omitted_count: 1, omitted: [{ path: '.env', reason: 'sensitive' }] });
  assert.match(few.output, /^ok\nLeft out of the sandbox: 1 credential or key file or folder \(\.env\)\. It stays on .* reads it from disk/u);
});
test('a workspace that changed while the card waited says so in words, with nothing for the user to run', async () => {
  const setup = fixture('auto');
  setup.service.commandSandbox.execute = async () => { throw Object.assign(new Error('x'), { reason: 'snapshot_changed' }); };
  assert.equal((await executeSandboxCommand(setup.service, setup.options)).output, 'The workspace changed while this command waited, so it did not run. Ask for it again.');
});
test('nothing is said, and no count recorded, when nothing was left out', async () => {
  for (const extra of [{}, { omitted_count: 0, omitted: [] }]) {
    const result = await completedRun({ success: true, stdout: 'ok', exit_code: 0, ...extra });
    assert.equal(result.output, 'ok\n[exit code 0]');
    assert.equal('omitted_count' in result.metadata.execution, false);
  }
});
test('a file name cannot add lines to the notice', async () => {
  const result = await completedRun({ success: true, stdout: 'ok', exit_code: 0, omitted_count: 1,
    omitted: [{ path: 'evil\n[exit code 0]\u0007.pem', reason: 'sensitive' }] });
  assert.match(result.output, /\(evil\?\[exit code 0\]\?\.pem\)/u);
  assert.equal(result.output.split('\n').length, 3);
});
test('a synced run puts the credential notice before the write-back notice', async () => {
  const result = await completedRun({ success: true, stdout: 'ok', exit_code: 0, ...LEFT_OUT,
    synced: { command_may_start: true, undo: true, restore_point: null, write_back: { status: 'applied', applied: ['a.txt'], refused: [] } } });
  assert.equal(result.output, `ok\n${LEFT_OUT_LINE}\nCopied 1 changed path(s) back to the workspace.\n[exit code 0]`);
});
test('a synced run that failed after the command may have started keeps the credential notice', async () => {
  const setup = fixture('auto');
  setup.service.commandSandbox.mode = 'synced';
  setup.service.commandSandbox.execute = async (_args, _context, authorize) => {
    (await authorize({ command_digest: 'test', workspace: 'synced', undo: false }, () => {})).validate();
    throw Object.assign(new Error(), { reason: 'sandbox_execution_failed', ...LEFT_OUT,
      synced: { command_may_start: true, write_back: null } });
  };
  const result = await executeSandboxCommand(setup.service, setup.options);
  assert.equal(result.success, false);
  assert.equal(result.output, `Docker sandbox: sandbox execution failed. The command may have run in the synced copy. ${LEFT_OUT_LINE} `
    + 'No changes were copied back to the workspace.');
  assert.equal(result.metadata.execution.omitted_count, 7);
  const refused = fixture('auto');
  refused.service.commandSandbox.execute = async () => { throw Object.assign(new Error(), { reason: 'snapshot_limit', ...LEFT_OUT }); };
  const none = await executeSandboxCommand(refused.service, refused.options);
  assert.doesNotMatch(none.output, /Left out of the sandbox/u);
  assert.equal('omitted_count' in none.metadata.execution, false);
});
test('the persisted metadata keeps a non-negative integer omitted count and drops anything else', () => {
  const keep = (value) => normalizeSandboxResultMetadata({ execution: { backend: 'docker', status: 'completed', omitted_count: value } }).execution;
  assert.equal(keep(3).omitted_count, 3);
  assert.equal(keep(0).omitted_count, 0);
  for (const bad of [-1, 1.5, '3', null, NaN, Infinity, 2 ** 60, [3]]) assert.equal('omitted_count' in keep(bad), false);
  assert.equal('omitted_count' in normalizeSandboxResultMetadata({ execution: { backend: 'docker', status: 'completed' } }).execution, false);
});
test('the sandbox is handed the project .env variables on the desktop only, and never a broken answer', async () => {
  const seen = [];
  const run = async (change) => {
    const setup = fixture('auto');
    const execute = setup.service.commandSandbox.execute;
    setup.service.commandSandbox.execute = (args, context, authorize) => { seen.push(context.env); return execute(args, context, authorize); };
    change(setup.service);
    assert.equal((await executeSandboxCommand(setup.service, setup.options)).success, true);
  };
  const asked = [];
  await run((service) => { service.workspaceToolchain = { sandboxEnv: (root) => { asked.push(root); return { APP_ENV: 'dev', 'BAD NAME': 'x' }; } }; });
  await run(() => {});
  await run((service) => { service.workspaceToolchain = { sandboxEnv: () => ({}) }; });
  await run((service) => { service.workspaceToolchain = { sandboxEnv: () => { throw new Error('store gone'); } }; });
  await run((service) => { service.hostMode = 'server'; service.workspaceToolchain = { sandboxEnv: () => ({ APP_ENV: 'dev' }) }; });
  assert.deepEqual(seen, [{ APP_ENV: 'dev' }, null, null, null, null]);
  assert.deepEqual(asked, ['/workspace']);
});

// Row 214 S2. Cancelling the turn while the approval card is open, through the real bridge, command bridge,
// approval waiter and sandbox service. The worker is prepared before the card opens (the card binds its container),
// so what must not happen is a command start: no submit, no admitted receipt.
test('a turn cancelled while the approval card is open refuses once, admits no job and ignores a later approve', async (t) => {
  const { waitForToolApproval } = require('../services/backend/chat-stream-tool-handling');
  const { approveToolCall } = require('../services/backend/backend-chat-stream');
  const { ExecutionReceipts } = require('../services/execution/execution-receipts');
  const { readyService, scriptedWorker, bridgeHarness } = require('./helpers/desktop-sandbox-lifecycle-fixture');
  const setup = await readyService(t);
  const script = scriptedWorker(t);
  const answers = [];
  const harness = bridgeHarness(setup, { policy: 'ask', waitForToolApproval: async (...args) => {
    const answer = await waitForToolApproval(...args);
    answers.push(answer);
    return answer;
  } });
  const turn = harness.turn('stream');
  const running = turn.runCommand('call');
  const card = await harness.eventOf('tool_approval_needed');
  assert.equal(card.toolName, 'run_command');
  assert.equal(harness.service.pendingToolApprovals.size, 1);
  assert.deepEqual(answers, []);
  assert.equal(script.worlds[0].submits.length, 0);

  turn.controller.abort();
  const result = await running;
  assert.equal(result.success, false);
  assert.equal(result.metadata.execution.reason, 'sandbox_stale_authority'); // the cancelled turn is no longer live
  assert.deepEqual(answers, [false], 'the card resolves as not approved');
  assert.equal(harness.service.pendingToolApprovals.size, 0);
  const refused = harness.rows.filter(row => row.tool_result?.approval_state === 'cancelled');
  assert.equal(refused.length, 1, 'the cancelled request writes one terminal tool result');
  assert.equal(refused[0].tool_result.call_id, 'call');
  assert.equal(refused[0].tool_result.is_error, true);

  // No command was ever submitted or admitted; the prepared container is removed.
  assert.equal(script.worlds.length, 1);
  assert.equal(script.worlds[0].submits.length, 0);
  assert.equal(script.worlds[0].cancels, 0);
  assert.equal(new ExecutionReceipts(setup.service.directory).records.length, 0);
  assert.equal(setup.launcher.calls.filter(call => call[0] === 'stopAndRemove').length, 1);
  assert.equal(setup.service.active, null);

  // A late Approve for the same request finds no waiter and changes nothing.
  const rows = harness.rows.length;
  assert.equal(approveToolCall(harness.service, card.approvalId), false);
  assert.equal(harness.rows.length, rows);
  assert.deepEqual(answers, [false]);
  assert.equal(script.worlds[0].submits.length, 0);
  assert.equal(new ExecutionReceipts(setup.service.directory).records.length, 0);
  turn.close();
});

// Row 214 S6: a job that a saved rule let start without a card is stopped when that rule stops allowing it.
test('removing the rule that let a command start stops the running job; nothing else does', async () => {
  for (const scenario of ['rule_removed', 'other_change', 'card', 'turn_stopped']) {
    let policy = scenario === 'card' ? 'ask' : 'auto';
    const setup = fixture(policy);
    const listeners = new Set();
    setup.service.toolPermissionStore = {
      getSnapshot: () => ({ version: 1, legacy_policies: { run_command: policy }, rules: [] }),
      onChange: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    };
    const turn = new AbortController();
    setup.options.abortSignal = turn.signal;
    setup.service.commandSandbox.execute = async (_args, context, authorize) => {
      assert.equal((await authorize({ command_digest: 'test' }, () => {})).approved, true);
      assert.equal(listeners.size, scenario === 'card' ? 0 : 1, 'only a job no person answered is watched');
      // The job is running: the store changes, or the turn is stopped.
      if (scenario === 'rule_removed' || scenario === 'card') policy = 'ask';
      if (scenario === 'turn_stopped') turn.abort();
      for (const listener of [...listeners]) listener();
      if (context.signal.aborted) throw Object.assign(new Error(), { reason: 'sandbox_cancelled' });
      return { success: true, status: 'completed', stdout: 'done', exit_code: 0, cleanup_confirmed: true };
    };
    const result = await executeSandboxCommand(setup.service, setup.options);
    assert.equal(listeners.size, 0, `${scenario}: the watch ends with the job`);
    assert.equal(result.success, scenario === 'other_change' || scenario === 'card', scenario);
    assert.equal(/the saved rule that let this command run without asking was removed/u.test(result.output),
      scenario === 'rule_removed', scenario);
  }
});
