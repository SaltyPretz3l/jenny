'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const { waitForToolApproval } = require('../services/backend/chat-stream-tool-handling');
const { CanonicalTurnEventCollector } = require('../services/backend/canonical-turn-event-collector');
const { fullAutoApproves } = require('../services/backend/full-auto-gate');
const { SessionExecutionAuthority, getTrustedExecutionBinding } = require('../services/backend/session-execution-authority');
const { createTerminalToolsService } = require('../services/terminal-tools-service');
const { ProjectToolRuleStore } = require('../services/tools/project-tool-rules');
const { cleanupTrackedResources, createTrackedTempDir } = require('./helpers/resource-cleanup');

test.after(() => cleanupTrackedResources());

function harness({ armed = true, safetyMode = 'normal', config = undefined, ...extra } = {}) {
  const emitted = [];
  const updates = [];
  const service = {
    sessionStore: {
      appendMessage() {},
      updateMessage(_sessionId, _messageId, patch) { updates.push(patch); },
    },
    emit(_event, payload) { emitted.push(payload); },
    pendingToolApprovals: new Map(),
    currentModel: 'test-model',
    primaryFullAuto: { isArmed: (sessionId) => armed && sessionId === 'session-jenny' },
    configService: config === undefined ? { getChatUiState: () => ({ safetyMode }) } : config,
    ...extra,
  };
  return { service, emitted, updates };
}

// The real authority: the binding a turn carries is opaque, and only the trusted context answers.
function capture(approvalMode, summary = { id: 'session-jenny', run_mode: 'auto', plan_mode: false }, rules = []) {
  const project = { project_id: 'p', root_path: os.tmpdir(), root_id: 'r', root_revision: 1, device_id: 'd', inode: 'i' };
  const authority = new SessionExecutionAuthority({
    projectAuthority: { captureSession: () => project, requireCurrent: (current) => current, _sessionStore: { getSessionSummary: () => summary } },
    permissionStore: { getSnapshot: () => ({ version: 1, legacy_policies: {}, rules }) },
    knowledgeService: { getSidecarConfig: () => ({ knowledge_roots: [] }) },
    resolveProjectWorkspaceServices: () => ({}),
  });
  return { authority, binding: authority.captureSession('session-jenny', { requestId: 'req-1', mode: 'assist', approvalMode }) };
}

const AUTO_TURN = capture('auto_run').binding;
const PROMPT_TURN = capture('prompt').binding;

function ask(service, { toolName = 'python_execute', input = { code: 'print(1)' }, authority = AUTO_TURN, sessionId = 'session-jenny', collector = null } = {}) {
  return waitForToolApproval(service, 'stream-1', sessionId, 'req-1',
    { tool_name: toolName, tool_call_id: 'call-1', tool_input: input }, new AbortController(), collector, authority);
}

const cardShown = (emitted) => emitted.some((event) => event.type === 'tool_approval_needed');

// A card must be waiting and answerable; settling it keeps the test from leaking a timer.
async function assertAsksAPerson(run, service, emitted) {
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(cardShown(emitted), true, 'the card is shown');
  const pending = [...service.pendingToolApprovals.values()];
  assert.equal(pending.length, 1, 'a person is being waited for');
  pending[0].resolve(false, 'denied');
  await run;
}

test('an armed Jenny chat in an Auto turn runs the call with no card and no waiter left', async () => {
  const { service, emitted, updates } = harness();
  const result = await ask(service);
  assert.equal(result, true);
  assert.equal(cardShown(emitted), false);
  assert.equal(emitted.some((event) => event.status === 'pending_approval'), false, 'no pending flash in the live row');
  assert.equal(service.pendingToolApprovals.size, 0);
  assert.equal(updates.at(-1).tool_call.approval_state, 'approved');
  const settled = emitted.find((event) => event.type === 'tool_use' && event.status === 'approved');
  assert.equal(settled.approvalScope, 'full_auto', 'the live row can name Full auto');
});

test('the audit record keeps one request and names Full auto on the resolution', async () => {
  const { service } = harness();
  const collector = new CanonicalTurnEventCollector({ turnId: 'stream-1', sessionId: 'session-jenny' });
  await ask(service, { collector });
  const requested = collector.capturedEvents.filter((event) => event.kind === 'approval_requested');
  const resolved = collector.capturedEvents.filter((event) => event.kind === 'approval_resolved');
  assert.equal(requested.length, 1, 'continuation proofs need exactly one request per call');
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].payload.approval_state, 'approved');
  assert.equal(resolved[0].payload.approval_scope, 'full_auto');
});

for (const [name, options, askOptions] of [
  ['a prompt-mode turn in the armed chat, as a scheduled check or digest runs', {}, { authority: PROMPT_TURN }],
  ['a turn with no execution authority', {}, { authority: null }],
  ['an object that only claims to be an Auto turn', {}, { authority: { autoRun: true, capturedAutoRun: true } }],
  ['a chat that is not armed', { armed: false }, {}],
  ['another chat while Jenny is armed', {}, { sessionId: 'session-other' }],
  ['Paranoid safety mode', { safetyMode: 'paranoid' }, {}],
  ['an unknown safety mode', { safetyMode: 'surprise' }, {}],
  ['a call the owner\'s own hook asked about (row 244)', { projectHookEvents: { tools: { claimCard: (sessionId, callId) => sessionId === 'session-jenny' && callId === 'call-1' } } }, {}],
  ['a missing config service', { config: null }, {}],
]) {
  test(`${name} still asks a person`, async () => {
    const { service, emitted } = harness(options);
    await assertAsksAPerson(ask(service, askOptions), service, emitted);
  });
}

test('a command an "Ask before" rule covers asks a person, and the card offers no Always (row 252)', async () => {
  const rule = { id: 'ptr_1', decision: 'ask', fresh_approval: true, match: { command_start: 'git push' } };
  const { authority, binding } = capture('auto_run', undefined, [rule]);
  for (const [command, asks] of [['git push origin main', true], ['npm test && git push', true], ['npm test', false]]) {
    const { service, emitted } = harness({ sessionExecutionAuthority: authority });
    const run = ask(service, { toolName: 'run_command', input: { command }, authority: binding });
    if (!asks) { assert.equal(await run, true); continue; }
    await assertAsksAPerson(run, service, emitted);
    assert.equal(emitted.find((event) => event.type === 'tool_approval_needed').oneOffOnly, true);
  }
});

test('a prompt turn that follows an Ask to Auto flip keeps asking', () => {
  const { service } = harness();
  const summary = { id: 'session-jenny', run_mode: 'ask', plan_mode: false };
  const { authority, binding } = capture('prompt', summary);
  summary.run_mode = 'auto';
  authority.requireCurrent(binding);
  assert.equal(getTrustedExecutionBinding(binding).autoRun, true, 'the flip took effect for plain Auto');
  assert.equal(fullAutoApproves(service, { toolName: 'python_execute', sessionId: 'session-jenny', executionAuthority: binding }), false);
});

test('a plan is never self-approved', () => {
  const { service } = harness();
  const call = { sessionId: 'session-jenny', executionAuthority: AUTO_TURN };
  assert.equal(fullAutoApproves(service, { ...call, toolName: 'python_execute' }), true);
  assert.equal(fullAutoApproves(service, { ...call, toolName: 'exit_plan_mode' }), false);
});

test('a person answers every computer ask (row 196, D9)', () => {
  const { service } = harness();
  const call = { sessionId: 'session-jenny', executionAuthority: AUTO_TURN };
  assert.equal(fullAutoApproves(service, { ...call, toolName: 'computer' }), false);
});

test('a throwing armed-state read asks a person', async () => {
  const { service, emitted } = harness({ primaryFullAuto: { isArmed() { throw new Error('boom'); } } });
  await assertAsksAPerson(ask(service), service, emitted);
});

test('a deny rule refuses before Full auto is considered', async () => {
  const { service, emitted } = harness({ primaryActionRules: { denial: () => ({ effect: 'deny', rule_id: 'r1' }) } });
  const result = await ask(service, { toolName: 'settings_change', input: { changes: [] } });
  assert.equal(result.approved, false);
  assert.equal(result.decision, 'app_refused');
  assert.equal(cardShown(emitted), false);
});

test('a card-only tool still prepares its card before it is approved', async () => {
  const prepared = [];
  const { service, emitted } = harness({
    primarySettings: { prepareCard: async (request) => { prepared.push(request); return { ok: true, rows: [] }; } },
  });
  const result = await ask(service, { toolName: 'settings_change', input: { changes: [{ key: 'a', value: 1 }] } });
  assert.equal(prepared.length, 1, 'the port remembers this call, or it would refuse at execute');
  assert.equal(prepared[0].tool_call_id, 'call-1');
  assert.equal(result, true);
  assert.equal(cardShown(emitted), false);
});

test('an aborted turn does not run the call', async () => {
  const { service } = harness();
  const controller = new AbortController();
  controller.abort();
  const result = await waitForToolApproval(service, 'stream-1', 'session-jenny', 'req-1',
    { tool_name: 'python_execute', tool_call_id: 'call-1', tool_input: {} }, controller, null, AUTO_TURN);
  assert.equal(result, false);
});

test('a tool switched off after the turn started is refused with its reason, with no card and even in Full auto', async () => {
  const { authority, binding } = capture('auto_run');
  const { service, emitted } = harness({ sessionExecutionAuthority: authority });
  authority.disableToolsForSession('session-jenny', ['write_file']);
  const refused = await ask(service, { toolName: 'write_file', input: { path: 'off.txt', content: 'x' }, authority: binding });
  assert.deepEqual([refused.approved, refused.decision], [false, 'app_refused']);
  assert.match(refused.feedback, /switched this tool off/u);
  assert.equal(cardShown(emitted), false);
  assert.equal(service.pendingToolApprovals.size, 0);
  assert.equal((await ask(service, { authority: binding })).approved ?? true, true, 'another tool is untouched');
});

test('an owner rule that asks before a message is answered by the owner, Full auto or not (JB-447)', async () => {
  const input = { action: 'send', destination_session_id: 'dest', body: 'hello' };
  const params = { tool_name: 'session_message', tool_call_id: 'call-1', tool_input: input, one_off_only: true,
    messageFields: { session_message_approval: { schema_version: 1, operation_id: '11111111-1111-4111-8111-111111111111',
      destination: { session_id: 'dest', title: 'Recipient', project_label: null }, body: 'hello', envelope_sha256: 'a'.repeat(64), one_off_only: true } } };
  const send = (asks) => {
    const asked = [];
    const h = harness({ primaryActionRules: { asks: (query) => { asked.push(query); return asks; } } });
    h.service.sessionStore.getSessionSummary = () => ({ id: 'session-jenny', run_mode: 'auto' });
    return { ...h, asked, run: waitForToolApproval(h.service, 'stream-1', 'session-jenny', 'req-1', params, new AbortController(), null, AUTO_TURN) };
  };
  const free = send(false);
  assert.equal((await free.run).approved, true, 'without an ask rule Full auto answers');
  assert.equal(cardShown(free.emitted), false);
  const held = send(true);
  await assertAsksAPerson(held.run, held.service, held.emitted);
  assert.deepEqual(held.asked.at(-1), { action: 'message', sessionId: 'session-jenny', turnId: 'stream-1', target: { session_id: 'dest' }, runMode: 'auto' });
  // The rule is about messages only.
  const other = harness({ primaryActionRules: { asks: () => true } });
  assert.equal(await ask(other.service), true);
});

// JB-502: the Jenny chat belongs to no project, but its terminal may run in one.
function terminalWorld() {
  const root = createTrackedTempDir('jenny-terminal-rules-');
  const project = { id: 'project_open', root_path: path.join(root, 'open'), root_id: 'root_open' };
  require('node:fs').mkdirSync(path.join(project.root_path, 'inner'), { recursive: true });
  const rules = new ProjectToolRuleStore(path.join(root, 'rules.json'));
  const rule = (command, decision) => rules.save({ authority: { ...project, project_id: project.id }, target: { kind: 'command', command }, decision, expectedRevision: rules.revision });
  const general = { project_id: 'general', root_path: null, root_id: null, root_revision: 0, device_id: null, inode: null };
  const place = { workspace: project.root_path, start: root };
  const { service, emitted } = harness();
  service.sessionExecutionAuthority = new SessionExecutionAuthority({
    projectAuthority: { captureSession: () => general, requireCurrent: (current) => current,
      _sessionStore: { getSessionSummary: () => ({ id: 'session-jenny', run_mode: 'auto', plan_mode: false }) } },
    permissionStore: { getSnapshot: () => ({ version: 1, legacy_policies: {}, rules: [] }), projectToolRules: rules },
    knowledgeService: { getSidecarConfig: () => ({ knowledge_roots: [] }) },
    resolveProjectWorkspaceServices: () => ({}),
    resolveTerminalRule: (sessionId, args) => service.terminalTools.ruleFor(sessionId, args),
  });
  const sent = [];
  service.terminalTools = createTerminalToolsService({
    primarySessionId: () => 'session-jenny', workspaceRoot: () => place.workspace, startFolder: () => ({ ok: true, folder: place.start }),
    projectService: () => ({ list: () => [project], get: () => project }), sendBridgeEvent: (_channel, payload) => sent.push(payload),
    projectCommandRule: (...args) => service.sessionExecutionAuthority.projectCommandRule(...args),
    setTimer: () => 0, clearTimer: () => {},
  });
  const authority = service.sessionExecutionAuthority.captureSession('session-jenny', { requestId: 'req-1', mode: 'assist', approvalMode: 'auto_run' });
  return { service, emitted, sent, rule, rules, place, project,
    call: (command, where) => ask(service, { toolName: 'terminal_run', input: { command, purpose: 'x', ...(where ? { where } : {}) }, authority }),
    run: (command, where) => service.terminalTools.run({ caller_session_id: 'session-jenny', tool_call_id: 'call-1', command, where }) };
}

test('JB-502: an "Ask before" rule of the project the terminal runs in shows a card to the Jenny chat in Full auto', async () => {
  const world = terminalWorld();
  world.rule('git push', 'ask');
  assert.equal(await world.call('npm test', 'project'), true, 'a command no rule covers runs as before');
  assert.equal(await world.call('npm test'), true);
  assert.equal(cardShown(world.emitted), false);
  await assertAsksAPerson(world.call('npm test && git push origin main', 'project'), world.service, world.emitted);
  // JB-577: a shell that starts elsewhere can `cd` into the project, so its rule asks there too.
  world.emitted.length = 0;
  await assertAsksAPerson(world.call('git push'), world.service, world.emitted);
  // The start folder may be inside a project too.
  world.place.start = path.join(world.project.root_path, 'inner');
  world.emitted.length = 0;
  await assertAsksAPerson(world.call('git push'), world.service, world.emitted);
});

test('JB-502: a "Never allow" rule of that project ends the call before any card, and also between the card and the run', async () => {
  const world = terminalWorld();
  assert.equal(await world.call('git push', 'project'), true);
  world.rule('git push', 'deny');
  assert.deepEqual(await world.run('git push', 'project'), { ok: false, reason: 'project_never_allows' });
  const refused = await world.call('git push', 'project');
  assert.deepEqual([refused.approved, refused.decision], [false, 'app_refused']);
  assert.deepEqual([JSON.parse(refused.feedback).reason, typeof JSON.parse(refused.feedback).message], ['project_never_allows', 'string']);
  assert.equal(cardShown(world.emitted), false);
  assert.deepEqual(world.sent, []);
});
