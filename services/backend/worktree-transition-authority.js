'use strict';

// Row 237: transactional per-chat worktree root transition for
// SessionExecutionAuthority. Persists `worktree_path` on the session, rebuilds
// captured authority + scoped workspace services + ExecutionContext v1, and
// rolls back session state on any failure.

const { evaluatePolicy } = require('../tools/tool-policy-evaluator');
const { normalizeComparablePath } = require('../worktree-path-policy');
const { verifyLinkedWorktreeSync } = require('../worktree-git-link');

const ALLOWED_TRANSITION_TOOLS = new Set(['worktree_select', 'worktree_delete']);

function verifyTransitionAuthorized(owner, state, { operationId, toolName, args, operationSignature }) {
  if (!ALLOWED_TRANSITION_TOOLS.has(toolName)) {
    throw new Error('Worktree transition requires worktree_select or worktree_delete.');
  }
  if (state.readOnly || state.mode === 'plan' || state.proposeMode) {
    throw new Error('Worktree transition requires writable session authority.');
  }
  const descriptor = owner._executionDescriptor(toolName);
  if (!descriptor) {
    throw new Error('Worktree transition descriptor is unavailable.');
  }
  const snapshot = owner.policySnapshot(state.authority, state.commitOnly);
  const policy = evaluatePolicy({ descriptor, args, mode: state.mode, snapshot });
  if (policy.decision === 'deny') {
    throw new Error('Worktree transition is denied by tool policy.');
  }
  const signature = operationSignature(toolName, args);
  const approved = Boolean(operationId) && state.approved.get(operationId) === signature;
  if (toolName === 'worktree_delete') {
    if (!approved) {
      throw new Error('Worktree reset during delete requires exact operation approval.');
    }
    return;
  }
  if (policy.decision !== 'auto' && !(policy.decision === 'ask' && (approved || state.autoRun))) {
    throw new Error('Worktree selection requires approval or auto-run authorization.');
  }
}

function resolveNextStoredWorktreePath(projectAuthority, state, nextWorktreePath) {
  const primary = projectAuthority.captureProject(state.authority.project_id);
  if (nextWorktreePath === null || nextWorktreePath === '') {
    return { primary, storedPath: null, targetRootPath: primary.root_path };
  }
  if (typeof nextWorktreePath !== 'string' || !nextWorktreePath.trim()) {
    throw new Error('Worktree transition target path is invalid.');
  }
  if (!primary.root_path) {
    throw new Error('Project has no workspace folder for worktree binding.');
  }
  const verified = verifyLinkedWorktreeSync(primary.root_path, nextWorktreePath, {
    fsImpl: projectAuthority._fs,
  });
  if (!verified.ok) {
    throw new Error('Target worktree is not a valid linked checkout of this project.');
  }
  return {
    primary,
    storedPath: verified.isPrimary ? null : verified.worktreeRoot,
    targetRootPath: verified.worktreeRoot,
  };
}

function prepareSessionWorktreeTransition(owner, state, options = {}, helpers) {
  const {
    operationId = '',
    toolName = 'worktree_select',
    arguments: args = {},
    nextWorktreePath = null,
  } = options;
  const {
    requireCurrent,
    assertRunStateCurrent,
    operationSignature,
    normalizeCapturedAuthority,
    cloneJson,
    deepFreeze,
    normalizeSkillsConfig,
    boundedToken,
    limits,
  } = helpers;

  const projectAuthority = owner._projectAuthority;
  const sessionStore = projectAuthority?._sessionStore;

  const assertDeleteResetCurrent = () => {
    if (!state || state.closed || state.signal?.aborted) {
      throw new Error('Execution authority is cancelled or unavailable.');
    }
    const summary = typeof sessionStore?.peekSessionSummary === 'function'
      ? sessionStore.peekSessionSummary(state.sessionId)
      : sessionStore?.getSessionSummary?.(state.sessionId);
    if (!summary || summary.project_id !== state.authority.project_id) {
      throw new Error('Session project authority changed during the request.');
    }
    const primary = projectAuthority.captureProject(state.authority.project_id);
    if (primary.root_revision !== state.authority.root_revision) {
      throw new Error('Session project authority changed during the request.');
    }
    if (typeof assertRunStateCurrent === 'function') {
      assertRunStateCurrent();
    }
  };

  const assertPrepared = () => {
    try {
      requireCurrent();
    } catch (error) {
      if (toolName === 'worktree_delete' && nextWorktreePath === null
        && error?.reason === 'session_worktree_missing') {
        assertDeleteResetCurrent();
      } else {
        throw error;
      }
    }
    if (!state || state.closed) throw new Error('Execution authority is unavailable.');
    if (toolName === 'worktree_delete' && nextWorktreePath !== null) {
      throw new Error('Worktree delete may only reset the chat back to its primary project root.');
    }
    verifyTransitionAuthorized(owner, state, {
      operationId,
      toolName,
      args: args && typeof args === 'object' && !Array.isArray(args) ? args : {},
      operationSignature,
    });
  };

  assertPrepared();
  // Row 257 Wave 4: a helper works where the app put it.
  if (sessionStore?.getSessionSummary?.(state.sessionId)?.session_type === 'helper') throw new Error('A helper cannot change its worktree.');
  if (!sessionStore || typeof sessionStore.setSessionWorktreePath !== 'function') {
    throw new Error('Session store does not support per-chat worktree persistence.');
  }
  const resolved = resolveNextStoredWorktreePath(projectAuthority, state, nextWorktreePath);

  return function commitWorktreeTransition() {
    assertPrepared();
    const previousStoredPath = typeof sessionStore.getSessionWorktreePath === 'function'
      ? sessionStore.getSessionWorktreePath(state.sessionId)
      : null;
    const previousRootPath = state.authority.root_path || '';
    const targetRootPath = resolved.targetRootPath || '';
    const activeRootChanged = previousRootPath && targetRootPath
      ? normalizeComparablePath(previousRootPath) !== normalizeComparablePath(targetRootPath)
      : previousRootPath !== targetRootPath;

    const updated = sessionStore.setSessionWorktreePath(state.sessionId, resolved.storedPath, { durable: true });
    if (!updated) {
      throw new Error('Could not persist the chat worktree selection.');
    }
    try {
      const nextAuthority = normalizeCapturedAuthority(
        projectAuthority.captureSession(state.sessionId)
      );
      const nextServices = owner._resolveProjectWorkspaceServices(nextAuthority, {
        sessionId: state.sessionId,
      });
      if (!nextServices || typeof nextServices !== 'object' || Array.isArray(nextServices)) {
        throw new Error('Scoped project workspace services are unavailable.');
      }
      const nextAuthorityRevision = boundedToken(owner._createUUID(), limits.maxCorrelationChars);
      if (!nextAuthorityRevision) {
        throw new Error('Execution authority revision is invalid.');
      }
      const nextPolicySnapshot = deepFreeze(cloneJson(
        owner.policySnapshot(nextAuthority, state.commitOnly),
        'Tool policy snapshot',
        limits.maxPolicySnapshotBytes
      ));
      const normalizedSkills = normalizeSkillsConfig(
        owner._skillsService?.getSidecarConfig?.({ authority: nextAuthority })
      );
      if (!nextAuthority.root_path) {
        normalizedSkills.skills_project_root = null;
        normalizedSkills.skills_project_enabled = false;
      }
      const nextSkillsConfig = deepFreeze(cloneJson(
        normalizedSkills,
        'Skills configuration',
        256 * 1024
      ));
      const nextExecutionContext = deepFreeze({
        schema_version: limits.schemaVersion,
        authority_revision: nextAuthorityRevision,
        ...nextAuthority,
        tool_policy_snapshot: nextPolicySnapshot,
        knowledge_roots: state.executionContext.knowledge_roots,
        skills_config: nextSkillsConfig,
      });
      if (Buffer.byteLength(JSON.stringify(nextExecutionContext), 'utf8') > limits.maxExecutionContextBytes) {
        throw new Error('Execution context exceeds its encoded size limit.');
      }

      const previousState = {
        authority: state.authority,
        services: state.services,
        authorityRevision: state.authorityRevision,
        executionContext: state.executionContext,
      };
      const consumedApproval = operationId && state.approved.has(operationId)
        ? state.approved.get(operationId)
        : undefined;
      state.authority = nextAuthority;
      state.services = Object.freeze({ ...nextServices });
      state.authorityRevision = nextAuthorityRevision;
      state.executionContext = nextExecutionContext;
      state.readOnlyCommandGrants.clear();
      if (consumedApproval !== undefined) {
        state.approved.delete(operationId);
      }
      let rolledBack = false;
      const rollback = () => {
        if (rolledBack) return true;
        rolledBack = true;
        try {
          const restored = sessionStore.setSessionWorktreePath(
            state.sessionId,
            previousStoredPath,
            { durable: true }
          );
          if (!restored) return false;
          state.authority = previousState.authority;
          state.services = previousState.services;
          state.authorityRevision = previousState.authorityRevision;
          state.executionContext = previousState.executionContext;
          if (consumedApproval !== undefined) {
            state.approved.set(operationId, consumedApproval);
          }
          return true;
        } catch (_error) {
          return false;
        }
      };
      return {
        authority: nextAuthority,
        executionContext: nextExecutionContext,
        activeRootChanged,
        previousWorktreePath: previousStoredPath,
        rollback,
      };
    } catch (error) {
      try {
        sessionStore.setSessionWorktreePath(state.sessionId, previousStoredPath, { durable: true });
      } catch (_rollbackError) {
        // Best-effort rollback before surfacing the original transition failure.
      }
      throw error;
    }
  };
}

module.exports = { prepareSessionWorktreeTransition };
