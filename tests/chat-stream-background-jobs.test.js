'use strict';

// W2-2: tool.result → background-job registration hook.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createLiveWorkspaceRoot,
  noteBackgroundJobFromToolResult,
} = require('../services/backend/chat-stream-background-jobs');

function makeService() {
  const events = [];
  return {
    events,
    startedEvents() {
      return events.filter((event) => event.name === 'background-job-started');
    },
    emit(name, payload) {
      events.push({ name, payload });
    },
  };
}

const CTX = { resolvedSessionId: 'session-9' };

test('a tool result carrying metadata.background_job_id emits background-job-started', () => {
  const service = makeService();
  const claimed = noteBackgroundJobFromToolResult(service, CTX, {
    tool_call_id: 'call-1',
    tool_name: 'run_command',
    tool_input: { command: 'npm run build', run_in_background: true },
    metadata: { background_job_id: 'abc123def456', background_job_pid: 777 },
  });
  assert.equal(claimed, true);
  assert.deepEqual(service.startedEvents(), [{
    name: 'background-job-started',
    payload: {
      jobId: 'abc123def456',
      sessionId: 'session-9',
      command: 'npm run build',
      toolCallId: 'call-1',
      toolName: 'run_command',
      pid: 777,
      workspaceRoot: '',
    },
  }]);
});

test('MON-05: the turn execution root rides the registration event', () => {
  const service = makeService();
  noteBackgroundJobFromToolResult(service, CTX, backgroundResult(), 'project-root');
  assert.equal(service.startedEvents()[0].payload.workspaceRoot, 'project-root');
});

test('a missing or malformed background_job_pid forwards as null, never a guess', () => {
  const service = makeService();
  for (const badPid of [undefined, 0, -5, 3.5, '777', null]) {
    service.events.length = 0;
    const claimed = noteBackgroundJobFromToolResult(service, CTX, backgroundResult({
      metadata: { background_job_id: 'abc123def456', background_job_pid: badPid },
    }));
    assert.equal(claimed, true);
    assert.equal(service.startedEvents()[0].payload.pid, null, `pid ${String(badPid)} must forward as null`);
  }
});

function backgroundResult(overrides = {}) {
  return {
    tool_call_id: 'call-x',
    tool_name: 'run_command',
    tool_input: { command: 'x', run_in_background: true },
    metadata: { background_job_id: 'abc123def456' },
    ...overrides,
  };
}

test('results without a valid job id are ignored', () => {
  const service = makeService();
  assert.equal(noteBackgroundJobFromToolResult(service, CTX, backgroundResult({ metadata: undefined })), false);
  assert.equal(noteBackgroundJobFromToolResult(service, CTX, backgroundResult({ metadata: {} })), false);
  assert.equal(
    noteBackgroundJobFromToolResult(service, CTX, backgroundResult({ metadata: { background_job_id: '../../etc' } })),
    false,
    'path-shaped ids refused'
  );
  assert.equal(
    noteBackgroundJobFromToolResult(service, CTX, backgroundResult({ metadata: { background_job_id: 'ABC123DEF456' } })),
    false,
    'uppercase hex refused'
  );
  assert.equal(
    noteBackgroundJobFromToolResult(service, CTX, backgroundResult({ metadata: ['not-an-object'] })),
    false
  );
  assert.equal(service.startedEvents().length, 0);
});

test('only canonical background run_command results register', () => {
  const service = makeService();
  assert.equal(
    noteBackgroundJobFromToolResult(service, CTX, backgroundResult({ tool_name: 'some_mcp_tool' })),
    false,
    'non-run_command tools echoing a job id are refused'
  );
  assert.equal(
    noteBackgroundJobFromToolResult(service, CTX, backgroundResult({
      tool_input: { command: 'x' },
    })),
    false,
    'run_command without run_in_background is refused'
  );
  assert.equal(
    noteBackgroundJobFromToolResult(service, CTX, backgroundResult({
      tool_input: 'not-an-object',
    })),
    false,
    'a malformed tool_input cannot prove run_in_background'
  );
  assert.equal(service.startedEvents().length, 0);
});

test('a status read that reports the job settled emits background-job-read', () => {
  for (const [toolName, output, expected] of [
    ['check_background_job', '{"truncated":true,"exit_code":0,"state":"completed","stdout":"..."', true],
    ['stop_background_job', '{\n  "job_id": "abc123def456",\n  "state": "failed"\n}', true],
    ['check_background_job', '{\n  "job_id": "abc123def456",\n  "state": "running"\n}', false],
    ['read_file', '{"state":"completed"}', false],
  ]) {
    const service = makeService();
    noteBackgroundJobFromToolResult(service, CTX, {
      tool_name: toolName, tool_input: { job_id: 'abc123def456' }, output,
    });
    assert.deepEqual(service.events, expected ? [{ name: 'background-job-read', payload: { jobId: 'abc123def456' } }] : [], toolName);
  }
  const service = makeService();
  noteBackgroundJobFromToolResult(service, CTX, {
    tool_name: 'check_background_job', tool_input: { job_id: '../../etc' }, output: '{"state":"completed"}',
  });
  assert.equal(service.events.length, 0, 'a non-canonical job id is ignored');
});

// Row 237: a mid-turn worktree_select rebinds the session authority; a root captured at turn start would
// register the job (and poll its status.json) under the primary checkout.
test('a job started after a mid-turn worktree switch registers under the new root', () => {
  let current = { root_path: 'primary-root' };
  const binding = {};
  const service = makeService();
  service.sessionExecutionAuthority = { requireCurrent: (candidate) => {
    if (candidate !== binding) throw new Error('stale binding');
    if (!current) throw new Error('closed');
    return current;
  } };
  const toolContext = { get workspaceRoot() { return readRoot(); } };
  const readRoot = createLiveWorkspaceRoot(service, binding);
  noteBackgroundJobFromToolResult(service, CTX, backgroundResult(), toolContext?.workspaceRoot);
  current = { root_path: 'worktree-root' };
  noteBackgroundJobFromToolResult(service, CTX, backgroundResult({
    metadata: { background_job_id: 'fedcba987654' },
  }), toolContext?.workspaceRoot);
  assert.deepEqual(service.startedEvents().map((event) => event.payload.workspaceRoot), ['primary-root', 'worktree-root']);
  current = null; // the authority closed: the last readable root stays
  assert.equal(toolContext.workspaceRoot, 'worktree-root');
});

test('a root reader verifies once, then reads the binding root without re-verifying each streamed event', () => {
  let root = 'primary-root';
  let verifications = 0;
  const binding = {};
  const service = { sessionExecutionAuthority: {
    requireCurrent: () => { verifications += 1; return { root_path: root }; },
    currentRootPath: (candidate) => (candidate === binding ? root : ''),
  } };
  const readRoot = createLiveWorkspaceRoot(service, binding);
  for (let index = 0; index < 50; index += 1) readRoot();
  root = 'worktree-root';
  assert.equal(readRoot(), 'worktree-root');
  root = '';
  assert.equal(readRoot(), 'worktree-root', 'a closed binding keeps the last root');
  assert.equal(verifications, 1);
});

test('a root reader refuses to start on an authority that is not current', () => {
  const service = { sessionExecutionAuthority: { requireCurrent: () => { throw new Error('stale'); } } };
  assert.throws(() => createLiveWorkspaceRoot(service, {}), /stale/u);
  const rootless = { sessionExecutionAuthority: { requireCurrent: () => ({ root_path: null }) } };
  assert.equal(createLiveWorkspaceRoot(rootless, {})(), '');
});
