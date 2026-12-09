'use strict';
// new-test-file: a new surface (row 224 slice 0.2, services/backend/command-overlay.js).

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  MAX_OVERLAY_BYTES, MAX_OVERLAY_VARS, MAX_VALUE_BYTES, buildCommandOverlay, grantedOperation,
} = require('../services/backend/command-overlay');
const { SessionExecutionAuthority } = require('../services/backend/session-execution-authority');

const ROOT = 'G:\\project';

test('only command tools with a project root get an overlay', () => {
  const resolve = () => ({ env: { APP_ENV: 'dev' } });
  assert.deepEqual(buildCommandOverlay('run_command', ROOT, resolve), { version: 1, env: { APP_ENV: 'dev' } });
  assert.deepEqual(buildCommandOverlay('run_temp_script', ROOT, resolve), { version: 1, env: { APP_ENV: 'dev' } });
  assert.equal(buildCommandOverlay('read_file', ROOT, resolve), null);
  assert.equal(buildCommandOverlay('run_command', null, resolve), null);
  assert.equal(buildCommandOverlay('run_command', '', resolve), null);
  assert.equal(buildCommandOverlay('run_command', ROOT, null), null);
});

test('an empty, broken or oddly shaped answer carries nothing', () => {
  assert.equal(buildCommandOverlay('run_command', ROOT, () => ({})), null);
  assert.equal(buildCommandOverlay('run_command', ROOT, () => ({ env: {}, unset: [] })), null);
  assert.equal(buildCommandOverlay('run_command', ROOT, () => ({ env: ['A=1'], unset: 'A' })), null);
  assert.equal(buildCommandOverlay('run_command', ROOT, () => null), null);
  assert.equal(buildCommandOverlay('run_command', ROOT, () => ['A=1']), null);
  assert.equal(buildCommandOverlay('run_command', ROOT, () => { throw new Error('store gone'); }), null);
});

test('bad names and values are left out, never truncated', () => {
  const overlay = buildCommandOverlay('run_command', ROOT, () => ({ env: {
    GOOD: 'yes',
    'BAD NAME': 'x',
    '1LEADING': 'x',
    NUL: 'a\0b',
    NUMBER: 7,
    HUGE: 'x'.repeat(MAX_VALUE_BYTES + 1),
    EDGE: 'x'.repeat(MAX_VALUE_BYTES),
  } }));
  assert.deepEqual(Object.keys(overlay.env), ['GOOD', 'EDGE']);
  assert.equal(overlay.env.EDGE.length, MAX_VALUE_BYTES);
});

test('the count and the total size are capped', () => {
  const many = {};
  for (let index = 0; index < MAX_OVERLAY_VARS + 20; index += 1) many[`V${index}`] = '1';
  assert.equal(Object.keys(buildCommandOverlay('run_command', ROOT, () => ({ env: many })).env).length, MAX_OVERLAY_VARS);

  const heavy = {};
  for (let index = 0; index < 20; index += 1) heavy[`H${index}`] = 'y'.repeat(MAX_VALUE_BYTES);
  const env = buildCommandOverlay('run_command', ROOT, () => ({ env: heavy })).env;
  const bytes = Object.entries(env).reduce((sum, [name, value]) => sum + name.length + value.length, 0);
  assert.ok(bytes <= MAX_OVERLAY_BYTES);
  assert.ok(Object.keys(env).length < 20);
});

test('the granted answer has the overlay key only when there is one', () => {
  const base = { schemaVersion: 1, operationId: 'call_1', rootPath: ROOT };
  assert.deepEqual(grantedOperation({ ...base, toolName: 'read_file', resolveOverlay: () => ({ env: { A: '1' } }) }),
    { schema_version: 1, status: 'granted', operation_id: 'call_1' });
  assert.deepEqual(grantedOperation({ ...base, toolName: 'run_command', resolveOverlay: () => ({ env: { A: '1' } }) }),
    { schema_version: 1, status: 'granted', operation_id: 'call_1', command_overlay: { version: 1, env: { A: '1' } } });
});

// The authority's own answer: the overlay rides the per-call grant and is absent from
// the execution context captured for the request (which the sidecar stores).
const REVISION = '8f04ce56-3fd5-4f3f-907c-3a0a6ea83580';

function createAuthority(resolveCommandOverlay) {
  const authority = Object.freeze({
    project_id: 'project_1', root_path: ROOT, root_id: 'root_1', root_revision: 1, device_id: null, inode: null,
  });
  return new SessionExecutionAuthority({
    projectAuthority: {
      _sessionStore: { getSessionSummary: () => ({ id: 'session_1', run_mode: 'auto', plan_mode: false }) },
      captureSession: () => authority,
      requireCurrent: (captured) => captured,
    },
    permissionStore: { getSnapshot: () => ({ version: 1, legacy_policies: { run_command: 'auto' }, rules: [] }) },
    knowledgeService: { getSidecarConfig: () => ({ knowledge_roots: [] }) },
    resolveProjectWorkspaceServices: () => ({}),
    randomUUID: () => REVISION,
    resolveCommandOverlay,
  });
}

function operation(toolName, args) {
  return {
    api_version: '2026-10-15', schema_version: 1, request_id: 'request_1', session_id: 'session_1',
    authority_revision: REVISION, operation_id: `call_${toolName}`, phase: 'check', tool_name: toolName, arguments: args,
  };
}

test('a granted command carries the project environment; other tools and the stored context do not', () => {
  const asked = [];
  const authority = createAuthority((rootPath) => { asked.push(rootPath); return { env: { APP_ENV: 'dev' } }; });
  const binding = authority.captureSession('session_1', { requestId: 'request_1', mode: 'assist', approvalMode: 'auto' });

  const command = authority.checkRuntimeOperation(binding, operation('run_command', { command: 'npm test' }));
  assert.equal(command.status, 'granted');
  assert.deepEqual(command.command_overlay, { version: 1, env: { APP_ENV: 'dev' } });
  assert.deepEqual(asked, [ROOT]);

  const read = authority.checkRuntimeOperation(binding, operation('read_file', { path: 'README.md' }));
  assert.equal(read.status, 'granted');
  assert.equal('command_overlay' in read, false);

  assert.equal(JSON.stringify(binding).includes('APP_ENV'), false);
});

test('with no provider the answer is the plain grant', () => {
  const authority = createAuthority(null);
  const binding = authority.captureSession('session_1', { requestId: 'request_1', mode: 'assist', approvalMode: 'auto' });
  assert.deepEqual(authority.checkRuntimeOperation(binding, operation('run_command', { command: 'npm test' })),
    { schema_version: 1, status: 'granted', operation_id: 'call_run_command' });
});

test('names a setup script removed ride the grant, alone or beside variables', () => {
  assert.deepEqual(
    buildCommandOverlay('run_command', ROOT, () => ({ env: { A: '1' }, unset: ['CONDA_PREFIX', 'A', 'BAD-NAME', 7, 'CONDA_PREFIX'] })),
    { version: 1, env: { A: '1' }, unset: ['CONDA_PREFIX'] },
  );
  assert.deepEqual(buildCommandOverlay('run_command', ROOT, () => ({ env: {}, unset: ['CONDA_PREFIX'] })),
    { version: 1, env: {}, unset: ['CONDA_PREFIX'] });
  const many = Array.from({ length: MAX_OVERLAY_VARS + 10 }, (_, index) => `GONE_${index}`);
  assert.equal(buildCommandOverlay('run_command', ROOT, () => ({ env: {}, unset: many })).unset.length, MAX_OVERLAY_VARS);
});

// Row 224 Track D: an agent command in the project's open dev container.
test('a container answer is carried for run_command only, rebuilt, with no environment beside it', () => {
  const container = { program: 'C:\\node\\node.exe', args: ['cli.js', 'exec', '--workspace-folder', ROOT], root: ROOT, folder: '/workspaces/app', extra: 1 };
  const resolve = () => ({ env: { APP_ENV: 'dev' }, container });
  assert.deepEqual(buildCommandOverlay('run_command', ROOT, resolve), {
    version: 1, env: {}, container: { program: container.program, args: container.args, root: ROOT, folder: '/workspaces/app' },
  });
  assert.equal(buildCommandOverlay('run_temp_script', ROOT, resolve), null, 'a temp script is a file on this PC');
  for (const bad of [{ ...container, folder: 'workspaces' }, { ...container, args: [] }, { ...container, args: [7] }, { ...container, program: '' }, { ...container, root: 'a\nb' }, 'x']) {
    assert.deepEqual(buildCommandOverlay('run_command', ROOT, () => ({ env: { APP_ENV: 'dev' }, container: bad })),
      { version: 1, env: {}, container: {} }, 'refused by the sidecar, never run on this PC');
  }
});
