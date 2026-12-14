'use strict';

const { TOOL_ERROR_CODES } = require('../../backend/error-codes');
const { normalizeString } = require('../../shared/normalize');
const {
  invalidArguments,
  manifestSchema,
  readStringArgument,
  serviceFailure,
  serviceUnavailable,
  summaryArgument,
} = require('./tool-result');

const RESULT_KIND = 'worktree_select';
const LABEL = 'Worktree select';
const MAX_WORKTREE_ID_CHARS = 128;
const MAX_BRANCH_CHARS = 200;

function unavailable(content) {
  return serviceUnavailable(RESULT_KIND, { label: LABEL, content, metadata: { status: 'failed' } });
}

function resolvePrimaryProjectRoot(context) {
  const projectId = context.projectAuthority?.project_id;
  if (!projectId || typeof context.backendService?.projectAuthority?.captureProject !== 'function') {
    return '';
  }
  try {
    return normalizeString(context.backendService.projectAuthority.captureProject(projectId)?.root_path);
  } catch (_error) {
    return '';
  }
}

module.exports = {
  name: 'worktree_select',
  ...manifestSchema('worktree_select'),
  category: 'builtin',
  readOnly: false,
  workspaceRequired: true,

  summarize(input) {
    const target = summaryArgument(input, 'worktree_id', MAX_WORKTREE_ID_CHARS)
      || summaryArgument(input, 'branch', MAX_BRANCH_CHARS);
    return `Select worktree ${target}`.trim();
  },

  async execute(input, context) {
    if (
      !context.worktreeService
      || typeof context.worktreeService.resolveSelectableWorktree !== 'function'
    ) {
      return unavailable('Worktree service is unavailable.');
    }
    const authorityService = context.backendService?.sessionExecutionAuthority || null;
    if (
      !context.executionAuthority
      || !authorityService
      || typeof authorityService.prepareWorktreeTransition !== 'function'
    ) {
      return unavailable('Per-chat worktree switching is unavailable.');
    }

    const idArgument = readStringArgument(input, 'worktree_id', {
      required: false,
      maxLength: MAX_WORKTREE_ID_CHARS,
    });
    if (idArgument.error) {
      return invalidArguments(RESULT_KIND, {
        label: LABEL,
        content: idArgument.error,
        metadata: { status: 'failed', active_root_unchanged: true },
      });
    }
    const branchArgument = readStringArgument(input, 'branch', {
      required: false,
      maxLength: MAX_BRANCH_CHARS,
    });
    if (branchArgument.error) {
      return invalidArguments(RESULT_KIND, {
        label: LABEL,
        content: branchArgument.error,
        metadata: { status: 'failed', active_root_unchanged: true },
      });
    }
    const worktreeId = idArgument.value;
    const branch = branchArgument.value;
    if (!worktreeId && !branch) {
      return invalidArguments(RESULT_KIND, {
        label: LABEL,
        content: 'worktree_id or branch is required.',
        metadata: { status: 'failed', active_root_unchanged: true },
      });
    }

    const projectRoot = resolvePrimaryProjectRoot(context);
    const request = {
      workspaceRoot: context.workingDirectory,
      ...(projectRoot ? { projectRoot } : {}),
      ...(worktreeId ? { worktreeId } : {}),
      ...(branch ? { branch } : {}),
    };
    if (context.abortSignal) {
      request.signal = context.abortSignal;
    }
    const selected = await context.worktreeService.resolveSelectableWorktree(request);
    if (!selected.success) {
      return serviceFailure(RESULT_KIND, selected, {
        label: LABEL,
        metadata: { status: 'failed', active_root_unchanged: true },
      });
    }

    const nextRoot = normalizeString(selected.worktree_path);
    const nextWorktreePath = selected.is_primary === true ? null : nextRoot;
    let committed;
    try {
      const commitTransition = authorityService.prepareWorktreeTransition(context.executionAuthority, {
        operationId: context.callId,
        toolName: 'worktree_select',
        arguments: input,
        nextWorktreePath,
      });
      committed = commitTransition();
    } catch (error) {
      return {
        content: error?.message || 'Worktree select failed before the chat workspace root changed.',
        summary: 'Worktree select failed',
        isError: true,
        errorCode: TOOL_ERROR_CODES.EXECUTION_FAILED,
        metadata: {
          result_kind: RESULT_KIND,
          status: 'failed',
          reason: 'chat_worktree_transition_failed',
          active_root_unchanged: true,
        },
      };
    }

    context.backendService?.chatWorkspace?.notifyWorktreeChanged?.(context.sessionId);

    const displayName = selected.worktree?.branch
      || selected.worktree?.folder_name
      || selected.worktree?.id
      || worktreeId
      || branch;
    const scopeNote = selected.is_primary === true
      ? 'This chat is now bound to the project\'s primary checkout.'
      : 'This chat\'s file, git, and command tools now target this worktree.';
    return {
      content: `Selected worktree "${displayName}". ${scopeNote}`,
      summary: 'Selected worktree',
      isError: false,
      worktreeRootTransition: {
        call_id: context.callId,
        execution_context: committed.executionContext,
      },
      metadata: {
        result_kind: RESULT_KIND,
        status: 'selected',
        active_root_changed: committed.activeRootChanged === true,
        is_primary: selected.is_primary === true,
        worktree: selected.worktree,
      },
    };
  },
};
