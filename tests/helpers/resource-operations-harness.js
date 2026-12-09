'use strict';

// A real execution authority, broker and path resolver for ToolResourceOperations
// tests, with the admit and settle wire shapes.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  SessionExecutionAuthority,
  getTrustedExecutionBinding,
} = require('../../services/backend/session-execution-authority');
const { PhysicalPathResolver } = require('../../services/session-runtime/physical-paths');
const { ResourceBroker } = require('../../services/session-runtime/resource-broker');
const { ToolResourceOperations } = require('../../services/session-runtime/resource-operations');

function createHarness(t, { limits, sandboxCommands = false, onSettled = null } = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-resource-operations-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  let revision = 1;
  let decision = 'auto';
  let legacyShell = true;
  let uuid = 0;
  let lease = 0;
  let policyChecks = 0;
  const currentAuthority = () => Object.freeze({ project_id: 'project_alpha', root_path: workspace,
    root_id: 'root-alpha', root_revision: revision, device_id: '7', inode: '11' });
  const authorityService = new SessionExecutionAuthority({
    projectAuthority: {
      captureSession: () => currentAuthority(),
      requireCurrent: authority => {
        if (authority.root_revision !== revision) throw new Error('Project authority is stale.');
        return authority;
      },
    },
    permissionStore: { getSnapshot: () => {
      policyChecks += 1;
      return { version: 3, legacy_policies: {
        read_file: decision, write_file: decision, verify: decision,
        ...(legacyShell ? { run_command: decision } : {}), run_temp_script: decision, workspace_manifest_read: decision,
        git_diff: decision, worktree_create: decision, monitor: decision,
        check_background_job: decision, stop_background_job: decision,
        check_monitor: decision, jenny_status: decision,
      }, rules: [] };
    } },
    knowledgeService: { getSidecarConfig: () => ({ tools_knowledge_enabled: false,
      knowledge_roots: [] }) },
    resolveProjectWorkspaceServices: () => ({}),
    isReadOnlyCommandsEnabled: () => true,
    randomUUID: () => `authority-${++uuid}`,
  });
  const broker = new ResourceBroker({ limits, createId: () => `resource-${++lease}` });
  const pathResolver = new PhysicalPathResolver();
  function createGateway(requestId = `request-${uuid + 1}`, options = {}) {
    const binding = authorityService.captureSession('session-alpha', { requestId });
    const gateway = new ToolResourceOperations({ broker, pathResolver, executionAuthority: authorityService,
      binding, sandboxCommands, onSettled, ...options });
    return { binding, gateway, trusted: getTrustedExecutionBinding(binding) };
  }
  return { authorityService, broker, createGateway, pathResolver, workspace,
    policyChecks: () => policyChecks,
    revoke() { revision += 1; },
    setDecision(value) { decision = value; },
    useBuiltinShellDefault() { legacyShell = false; } };
}

function admit(trusted, overrides = {}) {
  return {
    api_version: '2026-10-15', schema_version: 1, kind: 'tool', phase: 'admit',
    request_id: trusted.requestId, session_id: trusted.sessionId,
    authority_revision: trusted.authorityRevision, operation_id: 'operation-1',
    tool_name: 'read_file', arguments: { path: 'README.md' }, ...overrides,
  };
}

function settle(trusted, overrides = {}) {
  return {
    api_version: '2026-10-15', schema_version: 1, kind: 'tool', phase: 'settle',
    request_id: trusted.requestId, session_id: trusted.sessionId,
    authority_revision: trusted.authorityRevision, operation_id: 'operation-1',
    status: 'succeeded', cleanup: 'confirmed', ...overrides,
  };
}

module.exports = { admit, createHarness, settle };
