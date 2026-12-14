'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { createDefaultRegistry } = require('../services/tools');
const { TOOL_ERROR_CODES } = require('../services/backend/error-codes');

function makeExecutionAuthority({
  activeRootChanged = true,
  commitError = null,
  rollbackResult = true,
  onCommit = null,
} = {}) {
  const calls = [];
  const rollbacks = [];
  const binding = Object.freeze({});
  const authorityService = {
    prepareWorktreeTransition(receivedBinding, options) {
      assert.equal(receivedBinding, binding);
      calls.push(options);
      return () => {
        if (commitError) throw commitError;
        if (typeof onCommit === 'function') onCommit(options);
        return {
          activeRootChanged,
          authority: { project_id: 'proj_1', root_path: options.nextWorktreePath || 'C:/dev/jenny' },
          executionContext: {
            schema_version: 1,
            authority_revision: `rev_${calls.length}`,
            project_id: 'proj_1',
            root_path: options.nextWorktreePath || 'C:/dev/jenny',
            root_id: `root_${calls.length}`,
            root_revision: 1,
          },
          rollback() {
            rollbacks.push(options);
            return rollbackResult;
          },
        };
      };
    },
  };
  return { binding, authorityService, calls, rollbacks };
}

function makeContext(overrides = {}) {
  return {
    callId: 'call_worktree',
    sessionId: 'session_worktree',
    streamId: 'stream_worktree',
    workingDirectory: 'C:/dev/jenny',
    logger() {},
    ...overrides,
  };
}

describe('worktree tool registry', () => {
  test('worktree tools are default-off and enabled only with toolsWorktreeEnabled', () => {
    const defaultRegistry = createDefaultRegistry();
    assert.equal(defaultRegistry.getTool('worktree_list'), undefined);
    assert.equal(defaultRegistry.getTool('worktree_create'), undefined);

    const enabledRegistry = createDefaultRegistry({ toolsWorktreeEnabled: true });
    assert.equal(enabledRegistry.getTool('worktree_list').readOnly, true);
    assert.equal(enabledRegistry.getTool('worktree_create').readOnly, false);
    assert.equal(enabledRegistry.getTool('worktree_select').readOnly, false);
    assert.equal(enabledRegistry.getTool('worktree_delete').readOnly, false);
  });
});

describe('worktree_list', () => {
  test('lists worktrees through WorktreeService without leaking absolute paths in output', async () => {
    const registry = createDefaultRegistry({ toolsWorktreeEnabled: true });
    const tool = registry.getTool('worktree_list');
    let listedInput = null;

    const result = await tool.execute(
      {},
      makeContext({
        worktreeService: {
          async listWorktrees(input) {
            listedInput = input;
            return {
              success: true,
              repository_root: 'C:/dev/jenny',
              worktrees: [
                {
                  path: 'C:/dev/jenny',
                  branch: 'main',
                  kind: 'main',
                  current: true,
                  select_id: 'main',
                  folder_name: 'jenny',
                  status: 'available',
                  source: 'git',
                },
                {
                  path: 'D:/scratch/jenny-wt/row236-int',
                  branch: 'wt/row236-int',
                  kind: 'linked',
                  current: false,
                  select_id: 'git_a1b2c3d4',
                  folder_name: 'row236-int',
                  status: 'available',
                  source: 'git',
                },
              ],
            };
          },
        },
      })
    );

    assert.deepEqual(listedInput, {
      workspaceRoot: 'C:/dev/jenny',
      currentRoot: 'C:/dev/jenny',
    });
    assert.equal(result.isError, false);
    assert.equal(result.metadata.result_kind, 'worktree_list');
    assert.equal(result.metadata.worktrees.length, 2);
    assert.match(result.content, /main \[current, main\].*id main, folder jenny/u);
    assert.match(result.content, /wt\/row236-int \[linked\].*id git_a1b2c3d4, folder row236-int/u);
    assert.equal(result.content.includes('D:/scratch/jenny-wt'), false);
    assert.equal(result.content.includes('C:/dev/jenny'), false);
  });

  test('passes an active abort signal through to WorktreeService', async () => {
    const registry = createDefaultRegistry({ toolsWorktreeEnabled: true });
    const tool = registry.getTool('worktree_list');
    const controller = new AbortController();
    let listedInput = null;

    await tool.execute(
      {},
      makeContext({
        abortSignal: controller.signal,
        worktreeService: {
          async listWorktrees(input) {
            listedInput = input;
            return { success: true, repository_root: 'C:/dev/jenny', worktrees: [] };
          },
        },
      })
    );

    assert.equal(listedInput.signal, controller.signal);
  });
});

describe('worktree_create', () => {
  test('creates a worktree through the Electron-owned WorktreeService without selecting it', async () => {
    const registry = createDefaultRegistry({ toolsWorktreeEnabled: true });
    const tool = registry.getTool('worktree_create');
    let createdInput = null;

    const result = await tool.execute(
      {
        name: 'Feature Alpha',
        base_ref: 'HEAD',
        parent_path: 'C:/should/not/be/accepted',
      },
      makeContext({
        worktreeService: {
          async createWorktree(input) {
            createdInput = input;
            return {
              success: true,
              active_root_changed: false,
              worktree: {
                id: 'wt_feature_alpha',
                repository_root: 'C:/dev/jenny',
                worktree_path: 'C:/dev/jenny-worktrees/feature-alpha',
                branch: 'jenny/feature-alpha',
                base_ref: 'HEAD',
                status: 'available',
              },
            };
          },
        },
      })
    );

    assert.deepEqual(createdInput, {
      workspaceRoot: 'C:/dev/jenny',
      name: 'Feature Alpha',
      branch: '',
      baseRef: 'HEAD',
      parentPath: '',
      owner: { session_id: 'session_worktree', task_id: 'call_worktree' },
    });
    assert.equal(result.isError, false);
    assert.equal(result.metadata.result_kind, 'worktree_create');
    assert.equal(result.metadata.active_root_changed, false);
    assert.equal(result.metadata.worktree.branch, 'jenny/feature-alpha');
  });
});

describe('worktree_select', () => {
  test('switches per-chat worktree authority by branch without mutating global IDE config', async () => {
    const registry = createDefaultRegistry({ toolsWorktreeEnabled: true });
    const tool = registry.getTool('worktree_select');
    const auth = makeExecutionAuthority();
    let globalConfigWrites = 0;
    const notifiedSessions = [];

    const result = await tool.execute(
      { branch: 'wt/row236-int' },
      makeContext({
        executionAuthority: auth.binding,
        backendService: {
          sessionExecutionAuthority: auth.authorityService,
          chatWorkspace: { notifyWorktreeChanged: (id) => notifiedSessions.push(id) },
        },
        configService: {
          setToolsWorkspaceRoot() { globalConfigWrites += 1; },
        },
        worktreeService: {
          async resolveSelectableWorktree(input) {
            assert.deepEqual(input, {
              workspaceRoot: 'C:/dev/jenny',
              branch: 'wt/row236-int',
            });
            return {
              success: true,
              result_kind: 'worktree_select',
              worktree_path: 'D:/scratch/jenny-wt/row236-int',
              is_primary: false,
              worktree: {
                id: 'git_a1b2c3d4',
                branch: 'wt/row236-int',
                folder_name: 'row236-int',
              },
            };
          },
        },
      })
    );

    assert.equal(result.isError, false);
    assert.equal(result.metadata.result_kind, 'worktree_select');
    assert.equal(result.metadata.active_root_changed, true);
    assert.equal(result.metadata.is_primary, false);
    assert.equal(result.worktreeRootTransition.call_id, 'call_worktree');
    assert.equal(result.worktreeRootTransition.execution_context.root_path, 'D:/scratch/jenny-wt/row236-int');
    assert.equal(globalConfigWrites, 0);
    assert.deepEqual(notifiedSessions, ['session_worktree']);
    assert.equal(auth.calls.length, 1);
    assert.equal(auth.calls[0].nextWorktreePath, 'D:/scratch/jenny-wt/row236-int');
  });

  test('selecting primary checkout clears session worktree binding back to null', async () => {
    const registry = createDefaultRegistry({ toolsWorktreeEnabled: true });
    const tool = registry.getTool('worktree_select');
    const auth = makeExecutionAuthority({ activeRootChanged: false });

    const result = await tool.execute(
      { worktree_id: 'main' },
      makeContext({
        executionAuthority: auth.binding,
        backendService: { sessionExecutionAuthority: auth.authorityService },
        worktreeService: {
          async resolveSelectableWorktree() {
            return {
              success: true,
              worktree_path: 'C:/dev/jenny',
              is_primary: true,
              worktree: { id: 'main', branch: 'main' },
            };
          },
        },
      })
    );

    assert.equal(result.isError, false);
    assert.equal(result.metadata.active_root_changed, false);
    assert.equal(result.metadata.is_primary, true);
    assert.equal(auth.calls[0].nextWorktreePath, null);
  });

  test('reports transition failure without mutating config', async () => {
    const registry = createDefaultRegistry({ toolsWorktreeEnabled: true });
    const tool = registry.getTool('worktree_select');
    const auth = makeExecutionAuthority({
      commitError: new Error('Worktree selection requires approval or auto-run authorization.'),
    });

    const result = await tool.execute(
      { worktree_id: 'wt_feature_alpha' },
      makeContext({
        executionAuthority: auth.binding,
        backendService: { sessionExecutionAuthority: auth.authorityService },
        worktreeService: {
          async resolveSelectableWorktree() {
            return {
              success: true,
              result_kind: 'worktree_select',
              worktree_path: 'C:/dev/jenny-worktrees/feature-alpha',
              is_primary: false,
              worktree: { id: 'wt_feature_alpha', branch: 'codex/feature-alpha' },
            };
          },
        },
      })
    );

    assert.equal(result.isError, true);
    assert.equal(result.metadata.result_kind, 'worktree_select');
    assert.equal(result.metadata.status, 'failed');
    assert.equal(result.metadata.reason, 'chat_worktree_transition_failed');
    assert.equal(result.metadata.active_root_unchanged, true);
  });

  test('fails closed when per-chat execution authority is unavailable', async () => {
    const registry = createDefaultRegistry({ toolsWorktreeEnabled: true });
    const tool = registry.getTool('worktree_select');
    let resolved = 0;
    const result = await tool.execute(
      { worktree_id: 'wt_feature_alpha' },
      makeContext({
        worktreeService: {
          async resolveSelectableWorktree() { resolved += 1; return { success: true }; },
        },
      })
    );

    assert.equal(result.isError, true);
    assert.equal(result.errorCode, TOOL_ERROR_CODES.DISABLED);
    assert.equal(result.metadata.reason, 'unavailable');
    assert.equal(resolved, 0);
  });
});

describe('worktree_delete', () => {
  test('returns dirty-summary metadata when the service refuses deletion', async () => {
    const registry = createDefaultRegistry({ toolsWorktreeEnabled: true });
    const tool = registry.getTool('worktree_delete');
    const auth = makeExecutionAuthority();
    let deletedInput = null;

    const result = await tool.execute(
      { worktree_id: 'wt_dirty' },
      makeContext({
        executionAuthority: auth.binding,
        backendService: { sessionExecutionAuthority: auth.authorityService },
        worktreeService: {
          async deleteWorktree(input) {
            deletedInput = input;
            return {
              success: false,
              result_kind: 'worktree_delete',
              message: 'Worktree has local changes.',
              error_code: TOOL_ERROR_CODES.DISABLED,
              reason: 'dirty_worktree',
              dirty_summary: { modified_count: 1, staged_count: 0, untracked_count: 2 },
            };
          },
        },
      })
    );

    const { beforeRemove, ...serviceInput } = deletedInput;
    assert.deepEqual(serviceInput, { workspaceRoot: 'C:/dev/jenny', worktreeId: 'wt_dirty' });
    assert.equal(typeof beforeRemove, 'function');
    assert.equal(result.isError, true);
    assert.equal(result.metadata.reason, 'dirty_worktree');
    assert.deepEqual(result.metadata.dirty_summary, { modified_count: 1, staged_count: 0, untracked_count: 2 });
  });

  test('a dirty refusal of the active worktree never transitions the chat root', async () => {
    const registry = createDefaultRegistry({ toolsWorktreeEnabled: true });
    const tool = registry.getTool('worktree_delete');
    const auth = makeExecutionAuthority();

    const result = await tool.execute(
      { worktree_id: 'wt_selected' },
      makeContext({
        workingDirectory: 'C:/dev/jenny-worktrees/feature-alpha',
        executionAuthority: auth.binding,
        backendService: { sessionExecutionAuthority: auth.authorityService },
        worktreeService: {
          async deleteWorktree() {
            return {
              success: false,
              result_kind: 'worktree_delete',
              message: 'Worktree has local changes; refusing to delete.',
              error_code: TOOL_ERROR_CODES.DISABLED,
              reason: 'dirty_worktree',
            };
          },
        },
      })
    );

    assert.equal(result.isError, true);
    assert.equal(result.metadata.reason, 'dirty_worktree');
    assert.equal(result.metadata.active_root_unchanged, true);
    assert.deepEqual(auth.calls, []);
  });

  test('rejects invalid worktree arguments without calling the service', async () => {
    const registry = createDefaultRegistry({ toolsWorktreeEnabled: true });
    const auth = makeExecutionAuthority();
    let called = 0;
    const context = makeContext({
      executionAuthority: auth.binding,
      backendService: { sessionExecutionAuthority: auth.authorityService },
      worktreeService: {
        async deleteWorktree() { called += 1; return { success: true }; },
        async resolveSelectableWorktree() { called += 1; return { success: true }; },
        async createWorktree() { called += 1; return { success: true }; },
      },
    });
    for (const [name, input] of [
      ['worktree_delete', { worktree_id: { id: 'wt' } }],
      ['worktree_select', { worktree_id: ['wt'] }],
      ['worktree_select', {}],
      ['worktree_delete', { worktreeId: 'wt_camel' }],
      ['worktree_select', { worktree_id: 'x'.repeat(129) }],
      ['worktree_select', { branch: 42 }],
      ['worktree_create', { name: { toString: () => 'object' } }],
      ['worktree_create', { name: 'ok', branch: 7 }],
    ]) {
      const tool = registry.getTool(name);
      const result = await tool.execute(input, context);
      assert.equal(result.isError, true, `${name} ${JSON.stringify(input)}`);
      assert.equal(result.metadata.reason, 'invalid_arguments');
      assert.doesNotMatch(tool.summarize(input), /object Object/);
    }
    assert.equal(called, 0);
  });

  test('a blocked per-chat reset vetoes the delete before any mutation', async () => {
    const registry = createDefaultRegistry({ toolsWorktreeEnabled: true });
    const tool = registry.getTool('worktree_delete');
    const auth = makeExecutionAuthority({
      commitError: new Error('Worktree reset during delete requires exact operation approval.'),
    });
    let gate = null;
    const result = await tool.execute(
      { worktree_id: 'wt_selected' },
      makeContext({
        workingDirectory: 'C:/dev/jenny-worktrees/feature-alpha',
        executionAuthority: auth.binding,
        backendService: { sessionExecutionAuthority: auth.authorityService },
        worktreeService: {
          async deleteWorktree({ beforeRemove }) {
            gate = await beforeRemove({ worktree_path: 'C:/dev/jenny-worktrees/feature-alpha' });
            return { success: false, reason: gate.reason, message: gate.message };
          },
        },
      })
    );
    assert.equal(gate.proceed, false);
    assert.equal(result.summary, 'Worktree delete blocked');
    assert.equal(result.metadata.reason, 'chat_worktree_transition_failed');
    assert.equal(result.metadata.active_root_unchanged, true);
  });

  test('resets per-chat authority back to primary root before deleting active worktree', async () => {
    const registry = createDefaultRegistry({ toolsWorktreeEnabled: true });
    const tool = registry.getTool('worktree_delete');
    const order = [];
    const auth = makeExecutionAuthority({
      onCommit: (options) => order.push(['reset-chat-root', options.nextWorktreePath]),
    });

    const result = await tool.execute(
      { worktree_id: 'wt_selected' },
      makeContext({
        workingDirectory: 'C:/dev/jenny-worktrees/feature-alpha',
        executionAuthority: auth.binding,
        backendService: { sessionExecutionAuthority: auth.authorityService },
        worktreeService: {
          async deleteWorktree(input) {
            order.push('checks');
            const gate = await input.beforeRemove({
              worktree_path: 'C:/dev/jenny-worktrees/feature-alpha',
            });
            assert.deepEqual(gate, { proceed: true });
            order.push('remove');
            return {
              success: true,
              result_kind: 'worktree_delete',
              status: 'deleted',
              registry_persisted: true,
              worktree: {
                id: 'wt_selected',
                worktree_path: 'C:/dev/jenny-worktrees/feature-alpha',
                branch: 'codex/feature-alpha',
              },
            };
          },
        },
      })
    );

    assert.equal(result.isError, false);
    assert.equal(result.metadata.active_root_cleared, true);
    assert.equal(result.worktreeRootTransition.call_id, 'call_worktree');
    assert.deepEqual(order, ['checks', ['reset-chat-root', null], 'remove']);
  });

  test('failed active-root deletion rolls back the per-chat worktree reset', async () => {
    const registry = createDefaultRegistry({ toolsWorktreeEnabled: true });
    const tool = registry.getTool('worktree_delete');
    const auth = makeExecutionAuthority({ rollbackResult: true });

    const result = await tool.execute(
      { worktree_id: 'wt_selected' },
      makeContext({
        workingDirectory: 'C:/dev/jenny-worktrees/feature-alpha',
        executionAuthority: auth.binding,
        backendService: { sessionExecutionAuthority: auth.authorityService },
        worktreeService: {
          async deleteWorktree({ beforeRemove }) {
            await beforeRemove({ worktree_path: 'C:/dev/jenny-worktrees/feature-alpha' });
            return { success: false, reason: 'delete_failed', message: 'Delete failed.' };
          },
        },
      })
    );

    assert.equal(result.isError, true);
    assert.equal(result.metadata.active_root_unchanged, true);
    assert.equal(auth.rollbacks.length, 1);
  });
});
