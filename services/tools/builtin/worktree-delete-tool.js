'use strict';

const fs = require('node:fs');
const { TOOL_ERROR_CODES } = require('../../backend/error-codes');
const { isInsidePath, normalizeComparablePath } = require('../../worktree-path-policy');
const { normalizeString } = require('../../shared/normalize');
const {
  invalidArguments,
  manifestSchema,
  readStringArgument,
  serviceUnavailable,
  summaryArgument,
} = require('./tool-result');

const RESULT_KIND = 'worktree_delete';
const LABEL = 'Worktree delete';
const MAX_WORKTREE_ID_CHARS = 128;
const BLOCKED_MESSAGE = 'Active worktree deletion was blocked before filesystem mutation.';

function comparable(value) {
  const text = normalizeString(value);
  if (!text) return '';
  try {
    const resolved = typeof fs.realpathSync?.native === 'function'
      ? fs.realpathSync.native(text)
      : fs.realpathSync(text);
    return normalizeComparablePath(resolved);
  } catch (_error) {
    return normalizeComparablePath(text);
  }
}

// Background commands still running in the worktree, in any chat: removing it would pull their folder away.
function runningJobsIn(context, worktreePath) {
  const root = comparable(worktreePath);
  const running = context.backendService?.backgroundJobTracker?.getRunningJobRoots?.() || [];
  return running.filter((job) => isInsidePath(comparable(job.workspaceRoot), root)).map((job) => job.jobId);
}

function blockedResult(message) {
  return {
    content: message || BLOCKED_MESSAGE,
    summary: 'Worktree delete blocked',
    isError: true,
    errorCode: TOOL_ERROR_CODES.EXECUTION_FAILED,
    metadata: {
      result_kind: RESULT_KIND,
      reason: 'chat_worktree_transition_failed',
      active_root_unchanged: true,
    },
  };
}

module.exports = {
  name: 'worktree_delete',
  ...manifestSchema('worktree_delete'),
  category: 'builtin',
  readOnly: false,
  workspaceRequired: true,

  summarize(input) {
    return `Delete worktree ${summaryArgument(input, 'worktree_id', MAX_WORKTREE_ID_CHARS)}`.trim();
  },

  async execute(input, context) {
    const unavailable = () => serviceUnavailable(RESULT_KIND, {
      label: LABEL,
      content: 'Worktree service is unavailable.',
    });
    if (!context.worktreeService || typeof context.worktreeService.deleteWorktree !== 'function') {
      return unavailable();
    }
    const authorityService = context.backendService?.sessionExecutionAuthority || null;
    if (
      !context.executionAuthority
      || !authorityService
      || typeof authorityService.prepareWorktreeTransition !== 'function'
    ) {
      return unavailable();
    }
    const idArgument = readStringArgument(input, 'worktree_id', {
      required: true,
      maxLength: MAX_WORKTREE_ID_CHARS,
    });
    if (idArgument.error) {
      return invalidArguments(RESULT_KIND, { label: LABEL, content: idArgument.error });
    }
    const activeRootComparable = comparable(context.workingDirectory);

    const resetChatToPrimary = () => {
      const commit = authorityService.prepareWorktreeTransition(context.executionAuthority, {
        operationId: context.callId,
        toolName: 'worktree_delete',
        arguments: input,
        nextWorktreePath: null,
      });
      return commit();
    };

    // The service calls this only after ownership, path-policy and dirty
    // checks pass, so a refusal never moves this chat's active root.
    let beforeRemoveRan = false;
    let committedReset = null;
    let blockedError = null;
    const beforeRemove = async ({ worktree_path: worktreePath }) => {
      beforeRemoveRan = true;
      const jobs = runningJobsIn(context, worktreePath);
      if (jobs.length) {
        return {
          proceed: false,
          reason: 'background_jobs_running',
          message: `The worktree was not deleted: background commands are still running in it (${jobs.join(', ')}). `
            + 'Wait for them to finish or stop them, then delete it.',
        };
      }
      if (!activeRootComparable || comparable(worktreePath) !== activeRootComparable) {
        return { proceed: true };
      }
      try {
        committedReset = resetChatToPrimary();
        return { proceed: true };
      } catch (error) {
        blockedError = error;
        return {
          proceed: false,
          reason: 'chat_worktree_transition_failed',
          message: BLOCKED_MESSAGE,
        };
      }
    };

    const request = {
      workspaceRoot: context.workingDirectory,
      worktreeId: idArgument.value,
      beforeRemove,
    };
    if (context.abortSignal) {
      request.signal = context.abortSignal;
    }

    const result = await context.worktreeService.deleteWorktree(request);
    if (!result.success) {
      if (blockedError) {
        return blockedResult(BLOCKED_MESSAGE);
      }
      const restored = committedReset ? committedReset.rollback() : true;
      return {
        content: result.message || 'Worktree delete failed.',
        summary: 'Worktree delete failed',
        isError: true,
        errorCode: result.error_code || TOOL_ERROR_CODES.EXECUTION_FAILED,
        metadata: {
          result_kind: RESULT_KIND,
          reason: result.reason || 'execution_failed',
          dirty_summary: result.dirty_summary || undefined,
          rollback: result.rollback || undefined,
          active_root_unchanged: !committedReset || restored === true,
          active_root_rollback_failed: committedReset && restored !== true ? true : undefined,
        },
      };
    }

    const worktree = result.worktree || {};
    const status = result.status || 'deleted';
    const deletedActiveRoot = Boolean(
      activeRootComparable && comparable(worktree.worktree_path) === activeRootComparable
    );
    let activeRootCleared = Boolean(committedReset?.activeRootChanged);
    let activeRootClearFailed = false;
    if (deletedActiveRoot && !beforeRemoveRan) {
      try {
        committedReset = resetChatToPrimary();
        activeRootCleared = Boolean(committedReset?.activeRootChanged);
      } catch (error) {
        activeRootClearFailed = true;
        context.logger?.('WARN', 'worktree.delete_active_root_clear_failed', {
          message: error?.message || String(error),
        });
      }
    }

    if (committedReset) {
      context.backendService?.chatWorkspace?.notifyWorktreeChanged?.(context.sessionId);
    }

    let activeRootNote = '';
    if (activeRootClearFailed) {
      activeRootNote = " This chat's tools were working in that worktree and could not be reset to the primary checkout. Call worktree_select to pick another worktree, or move this chat to reset it.";
    } else if (activeRootCleared) {
      activeRootNote = " This chat's tools were working in that worktree, so they returned to the project's primary folder. Call worktree_select if you want to switch to another worktree.";
    }
    const pruned = status === 'pruned_missing';
    return {
      content: pruned
        ? `Pruned missing worktree registry entry "${worktree.id || ''}".${activeRootNote}`
        : `Deleted worktree "${worktree.branch || worktree.id || ''}".${activeRootNote}`,
      summary: pruned ? 'Pruned missing worktree' : 'Deleted worktree',
      isError: false,
      ...(committedReset?.executionContext ? {
        worktreeRootTransition: {
          call_id: context.callId,
          execution_context: committedReset.executionContext,
        },
      } : {}),
      metadata: {
        result_kind: RESULT_KIND,
        status,
        reason: result.reason || '',
        registry_persisted: result.registry_persisted === true,
        active_root_cleared: activeRootCleared,
        active_root_clear_failed: activeRootClearFailed || undefined,
        rollback: result.rollback || undefined,
        worktree,
      },
    };
  },
};
