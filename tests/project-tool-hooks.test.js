'use strict';

// new-test-file: project hooks around a tool call (row 244 S4) are a new module between the sidecar exchange and the hook runner.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createProjectHookEvents } = require('../services/backend/project-hook-events');
const { handleToolHook } = require('../services/backend/project-tool-hooks');

const RUN = { id: 'guard', code: null, reason: '', note: '', durationMs: 1 };
const outcome = (kind, fields = {}) => ({
  decision: kind === 'failed' ? 'allow' : kind, reason: fields.reason || '', note: fields.note || '',
  runs: [{ ...RUN, kind, ...fields }],
});

function fixture({ session = {}, plan = {}, result = outcome('allow'), runHooks, enabled = true, events = {} } = {}) {
  const runs = [];
  const summary = { id: 's1', project_id: 'p1', session_type: 'chat', run_mode: 'auto', ...session };
  const host = {
    isEnabled: () => enabled,
    hooks: {
      events: async () => ({ pre_tool: true, post_tool: false, ...events }),
      plan: async () => ({ run: [{ id: 'guard' }], lapsed: [], ...plan }),
    },
    runHooks: async (request) => { runs.push(request); return runHooks ? runHooks(request) : result; },
  };
  const service = {
    featureFlags: { session_offline_lockdown: true },
    sessionStore: { getSessionSummary: (id) => (id === 's1' ? summary : null) },
    projectAuthority: {
      captureProject: () => ({ root_path: '/main' }),
      captureSession: () => ({ root_path: '/tree' }),
    },
  };
  service.projectHookEvents = createProjectHookEvents({ host, service, logger: () => {} });
  const clock = [];
  const ask = (phase, fields = {}) => handleToolHook(service, {
    schema_version: 1, kind: 'tool_hook', request_id: 'r1', session_id: 's1', operation_id: 'call_1', phase,
    tool_name: 'run_command', arguments: { command: 'git push' }, helper: false,
    ...(phase === 'post' ? { result: { success: true, output: 'ok', truncated: false } } : {}), ...fields,
  }, {
    sessionId: 's1', requestId: 'r1', signal: undefined,
    suspend: () => { clock.push('stop'); return () => clock.push('go'); },
  });
  return { service, runs, ask, clock, hooks: service.projectHookEvents, tools: service.projectHookEvents.tools };
}

const decisionOf = async (promise) => (await promise).tool_hook.decision;

test('a hook runs once per call, and its clocks are parked while it does', async () => {
  const { ask, runs, clock } = fixture();
  assert.equal(await decisionOf(ask('pre')), 'allow');
  assert.equal(await decisionOf(ask('start')), 'allow');
  assert.equal(runs.length, 1);
  assert.deepEqual(clock, ['stop', 'go', 'stop', 'go']);
  assert.deepEqual([runs[0].root, runs[0].cwd, runs[0].event], ['/main', '/tree', 'pre_tool']);
  assert.deepEqual(runs[0].input, {
    event: 'pre_tool', session_id: 's1', project_root: '/main', cwd: '/tree', mode: 'auto', helper: false,
    tool_name: 'run_command', tool_input: { command: 'git push' },
  });
  await ask('pre', { arguments: { command: 'git status' } });
  await ask('pre', { operation_id: 'call_2' });
  assert.equal(runs.length, 3, 'another input or another call is judged again');
});

test('a call first seen at dispatch runs its hook there', async () => {
  const { ask, runs } = fixture({ result: outcome('ask', { reason: 'Push?' }) });
  assert.equal(await decisionOf(ask('start')), 'ask');
  assert.equal(await decisionOf(ask('start', { operation_id: 'call_2', approved: true })), 'allow');
  assert.equal(runs.length, 2);
});

test('deny names the hook and holds at dispatch; ask is answered by its card', async () => {
  const denied = fixture({ result: outcome('deny', { reason: 'No pushes on Friday.' }) });
  const { tool_hook: answer } = await denied.ask('pre');
  assert.deepEqual([answer.decision, answer.reason], ['deny', 'The user\'s hook “guard” refused this call: No pushes on Friday.']);
  assert.equal(await decisionOf(denied.ask('start')), 'deny');
  assert.equal(denied.tools.claimCard('s1', 'call_1'), false);

  const asked = fixture({ result: outcome('ask', { reason: 'Push?' }) });
  assert.match((await asked.ask('pre')).tool_hook.reason, /“guard” wants you to check this: Push\?$/);
  assert.equal(await decisionOf(asked.ask('start')), 'ask', 'no card was raised for it, so it may not run');
  assert.equal(asked.tools.claimCard('s1', 'call_1'), true);
  assert.equal(await decisionOf(asked.ask('start')), 'allow');
});

test('JB-349: a card answers one input; a later call with the same id asks again', async () => {
  const f = fixture({ result: outcome('ask', { reason: 'Push?' }) });
  await f.ask('pre');
  f.tools.claimCard('s1', 'call_1');
  assert.equal(await decisionOf(f.ask('start')), 'allow');
  assert.equal(await decisionOf(f.ask('start', { arguments: { command: 'rm -rf .' } })), 'ask');
});

test('JB-337: with the command sandbox on, no hook runs after a tool; a guard before it still does', async () => {
  const f = fixture({ events: { post_tool: true } });
  f.service.commandSandbox = { enabled: true };
  assert.equal(await decisionOf(f.ask('post')), 'allow');
  assert.equal(f.runs.length, 0);
  await f.ask('pre');
  assert.equal(f.runs.length, 1);
});

test('a guard that changed, a lockdown chat and an unlisted file ask instead of letting the call through', async () => {
  const lapsed = fixture({ plan: { run: [], lapsed: [{ id: 'guard', reason: 'changed' }] } });
  assert.match((await lapsed.ask('pre')).tool_hook.reason, /has changed since you trusted it\. Review it in Settings/);
  assert.equal(lapsed.runs.length, 0);
  assert.deepEqual(lapsed.hooks.takeFailures('s1'), [], 'its card already says so');

  const lockdown = fixture({ session: { lockdown: true } });
  assert.match((await lockdown.ask('pre')).tool_hook.reason, /do not run in a lockdown chat/);
  assert.equal((await lockdown.ask('post')).tool_hook.ran, false);
  assert.equal(lockdown.runs.length, 0);

  const planted = fixture({ result: { ...outcome('failed', { code: 'unlisted_file' }), decision: 'ask' } });
  assert.match((await planted.ask('pre')).tool_hook.reason, /not in its files list/);
  assert.deepEqual(planted.hooks.takeFailures('s1'), []);
  await planted.ask('post');
  assert.equal(planted.hooks.takeFailures('s1')[0].code, 'unlisted_file', 'no card names a post_tool hook that did not run');
});

test('a refusal wins over a changed guard', async () => {
  const { ask } = fixture({ plan: { lapsed: [{ id: 'other' }] }, result: outcome('deny') });
  assert.equal(await decisionOf(ask('pre')), 'deny');
});

test('a failed hook lets the call through and is counted for the reply; a hook list that cannot be read asks', async () => {
  const { ask, hooks } = fixture({ result: outcome('failed', { code: 'timeout' }) });
  assert.equal(await decisionOf(ask('pre')), 'allow');
  await ask('pre', { operation_id: 'call_2' });
  assert.deepEqual(hooks.takeFailures('s1'), [{ hook_id: 'guard', event: 'pre_tool', code: 'timeout', count: 2 }]);
  assert.deepEqual(hooks.takeFailures('s1'), []);

  const broken = fixture({ runHooks: () => { throw new Error('C:\\secret'); } });
  const { tool_hook: answer } = await broken.ask('pre');
  assert.equal(answer.decision, 'ask');
  assert.equal(answer.reason.includes('secret'), false);
});

test('post_tool gets the result, returns its note, and reports a changed hook as a failure', async () => {
  const { ask, runs, hooks } = fixture({ plan: { lapsed: [{ id: 'old' }] }, result: outcome('allow', { note: 'Formatted.' }) });
  const { tool_hook: answer } = await ask('post');
  assert.deepEqual(answer, { decision: 'allow', reason: '', note: 'Formatted.', ran: true });
  assert.deepEqual(runs[0].input.tool_result, { success: true, output: 'ok', truncated: false });
  assert.deepEqual(hooks.takeFailures('s1'), [{ hook_id: 'old', event: 'post_tool', code: 'needs_review', count: 1 }]);
});

test('answers last until the turn ends, across a pause', async () => {
  const { ask, runs, hooks } = fixture({ result: outcome('ask') });
  await ask('pre');
  hooks.tools.claimCard('s1', 'call_1');
  await hooks.turnEnd({ sessionId: 's1', status: 'paused' });
  assert.equal(await decisionOf(ask('start')), 'allow');
  const before = runs.length;
  await hooks.turnEnd({ sessionId: 's1', status: 'completed' });
  assert.equal(hooks.tools.claimCard('s1', 'call_1'), false);
  await ask('pre');
  assert.equal(runs.filter((run) => run.event === 'pre_tool').length, before + 1);
});

test('a stopped hook judged nothing: the call is judged again', async () => {
  const { service, ask, runs } = fixture({ result: outcome('failed', { code: 'cancelled' }) });
  const stopped = new AbortController();
  stopped.abort();
  await handleToolHook(service, { schema_version: 1, request_id: 'r1', session_id: 's1', operation_id: 'call_1', phase: 'pre',
    tool_name: 'run_command', arguments: { command: 'git push' } }, { sessionId: 's1', requestId: 'r1', signal: stopped.signal });
  await ask('start');
  assert.equal(runs.length, 2);
});

test('the request names only the events with a hook, and nothing when there is none', async () => {
  assert.deepEqual(await fixture().tools.sendFields('s1'), { tool_hooks: ['pre'] });
  assert.deepEqual(await fixture({ events: { post_tool: true } }).tools.sendFields('s1'), { tool_hooks: ['pre', 'post'] });
  assert.deepEqual(await fixture({ events: { pre_tool: false } }).tools.sendFields('s1'), {});
  assert.deepEqual(await fixture({ enabled: false }).tools.sendFields('s1'), {});
  assert.deepEqual(await fixture({ session: { project_id: '' } }).tools.sendFields('missing'), {});
});

test('a helper\'s call is covered and says so', async () => {
  const { ask, runs } = fixture();
  await ask('pre', { helper: true });
  assert.equal(runs[0].input.helper, true);
});

test('a malformed exchange, and a build without hooks, are refused', async () => {
  const { ask, runs } = fixture();
  for (const fields of [{ session_id: 's2' }, { request_id: 'r2' }, { phase: 'later' }, { arguments: [] },
    { operation_id: '' }, { tool_name: 7 }, { result: {} }, { schema_version: 2 }]) {
    assert.equal((await ask('pre', fields)).status, 'rejected', JSON.stringify(fields));
  }
  assert.equal(runs.length, 0);
  assert.equal(handleToolHook({}, { operation_id: 'call_1' }, {}).status, 'rejected');
});
