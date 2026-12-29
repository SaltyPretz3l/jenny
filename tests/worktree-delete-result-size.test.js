'use strict';

// Row 129 C10 / Row 237: deleting the worktree a chat is bound to returns the
// chat to the project's primary folder (and explains what happened if reset fails).
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { createDefaultRegistry } = require('../services/tools');

const ACTIVE = 'C:/dev/jenny-worktrees/feature-alpha';

function run({ worktreePath, callBeforeRemove = true, commitFails = false, status = 'deleted', jobs = [] }) {
  const tool = createDefaultRegistry({ toolsWorktreeEnabled: true }).getTool('worktree_delete');
  const binding = Object.freeze({});
  return tool.execute({ worktree_id: 'wt_selected' }, {
    callId: 'call',
    sessionId: 'session',
    streamId: 'stream',
    workingDirectory: ACTIVE,
    executionAuthority: binding,
    backendService: {
      backgroundJobTracker: { getRunningJobRoots: () => jobs },
      sessionExecutionAuthority: {
        prepareWorktreeTransition() {
          return () => {
            if (commitFails) throw new Error('commit_failed');
            return {
              activeRootChanged: true,
              executionContext: {
                schema_version: 1,
                authority_revision: 'rev_primary',
                project_id: 'proj_1',
                root_path: 'C:/dev/jenny',
                root_id: 'root_primary',
                root_revision: 1,
              },
              rollback: () => true,
            };
          };
        },
      },
    },
    logger() {},
    worktreeService: {
      async deleteWorktree({ beforeRemove }) {
        if (callBeforeRemove) {
          const gate = await beforeRemove({ worktree_path: worktreePath });
          if (gate.proceed === false) return { success: false, reason: gate.reason, message: gate.message };
        }
        return {
          success: true,
          status,
          registry_persisted: true,
          worktree: { id: 'wt_selected', worktree_path: worktreePath, branch: 'codex/feature-alpha' },
        };
      },
    },
  });
}

describe('worktree_delete result names the effect on the chat', () => {
  test('a worktree a background command still runs in is not deleted, and the command is named', async () => {
    const inside = [{ jobId: 'job_1', workspaceRoot: ACTIVE }, { jobId: 'job_2', workspaceRoot: `${ACTIVE}/app` }];
    const refused = await run({ worktreePath: ACTIVE, jobs: [...inside, { jobId: 'job_3', workspaceRoot: `${ACTIVE}-two` }] });
    assert.equal(refused.isError, true);
    assert.equal(refused.metadata.reason, 'background_jobs_running');
    assert.match(refused.content, /still running in it \(job_1, job_2\)/u);

    const elsewhere = await run({ worktreePath: ACTIVE, jobs: [{ jobId: 'job_3', workspaceRoot: `${ACTIVE}-two` }] });
    assert.equal(elsewhere.isError, false);
  });

  test('deleting the worktree the chat works in says its tools returned to the primary folder', async () => {
    const result = await run({ worktreePath: ACTIVE });
    assert.equal(result.isError, false);
    assert.equal(result.metadata.active_root_cleared, true);
    assert.match(result.content, /^Deleted worktree "codex\/feature-alpha"\./u);
    assert.match(result.content, /returned to the project's primary folder/u);
    assert.match(result.content, /worktree_select/u);
    assert.ok(result.worktreeRootTransition);
  });

  test('a registry entry already missing on disk gets the same return-to-primary sentence', async () => {
    const result = await run({ worktreePath: ACTIVE, callBeforeRemove: false, status: 'pruned_missing' });
    assert.match(result.content, /^Pruned missing worktree registry entry/u);
    assert.match(result.content, /returned to the project's primary folder/u);
  });

  test('deleting some other worktree says nothing about the chat\'s folder', async () => {
    const result = await run({ worktreePath: 'C:/dev/jenny-worktrees/other' });
    assert.equal(result.content, 'Deleted worktree "codex/feature-alpha".');
    assert.equal(result.metadata.active_root_cleared, false);
    assert.equal(result.worktreeRootTransition, undefined);
  });

  test('a reset failure explains the chat could not be reset to the primary checkout', async () => {
    const result = await run({ worktreePath: ACTIVE, callBeforeRemove: false, commitFails: true });
    assert.equal(result.metadata.active_root_clear_failed, true);
    assert.match(result.content, /could not be reset to the primary checkout/u);
    assert.match(result.content, /worktree_select/u);
  });
});
