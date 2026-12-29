'use strict';

const { WorkspaceGitService } = require('../workspace-git-service');
const { createProjectAutomationService } = require('./project-automation-service');

function createScopedRootContext(owner, authority) {
  const context = Object.freeze({ rootPath: authority.root_path || '', rootId: authority.root_id,
    generation: authority.root_revision, phase: 'ready' });
  return Object.freeze({
    captureContext() { owner.requireCurrent(authority); return context; },
    isCurrent(candidate) {
      try { owner.requireCurrent(authority); return candidate === context; } catch { return false; }
    },
    acquireOperation() {
      owner.requireCurrent(authority);
      let released = false;
      return Object.freeze({
        acquired: true, context, signal: null,
        isCurrent() {
          if (released) return false;
          try { owner.requireCurrent(authority); return true; } catch { return false; }
        },
        release() { if (released) return false; released = true; return true; },
      });
    },
  });
}

function createScopedConfig(configService, owner, authority) {
  const followUps = {};
  for (const method of ['upsertFollowUp', 'updateFollowUp', 'activateFollowUp', 'resolveFollowUp']) {
    if (typeof configService?.[method] !== 'function') continue;
    followUps[method] = (...args) => { owner.requireCurrent(authority); return configService[method](...args); };
  }
  return Object.freeze({
    ...followUps,
    getToolsWorkspaceRoot() { owner.requireCurrent(authority); return authority.root_path || ''; },
    getState() {
      owner.requireCurrent(authority);
      return { ...configService?.getState?.(), toolsWorkspaceRoot: authority.root_path };
    },
  });
}

// These objects own no watcher, subprocess or durable data. Weak captures live
// only as long as admitted callers; shared execution owners keep their locks.
function createProjectWorkspaceServiceResolver(service, { gitFactory = options => new WorkspaceGitService(options) } = {}) {
  const captures = new WeakMap();
  return (authority, { sessionId = '' } = {}) => {
    const owner = service.projectAuthority;
    owner.requireCurrent(authority);
    const cached = captures.get(authority);
    if (cached?.sessionId === sessionId) return cached.bundle;
    const captured = Object.freeze({ ...authority });
    const configService = createScopedConfig(service.configService, owner, captured);
    const rootContext = createScopedRootContext(owner, captured);
    const workspaceGitService = gitFactory({
      configService,
      rootContextProvider: () => rootContext,
      featureFlagProvider: () => ({ ...service.featureFlags,
        workspace_git: service.hostMode !== 'server' && service.commandSandbox?.enabled !== true
          && service.configService?.getState?.()?.commandSandbox?.enabled !== true
          && service.featureFlags?.workspace_git === true }),
      logger: (level, event, details) => service._emitServiceLog?.(level, event, details),
      // Set by the desktop shell after this resolver is built; without it a new file is never discarded.
      trashItemImpl: typeof service.discardFile === 'function' ? (target) => service.discardFile(target) : null,
    });
    const artifactService = sessionId && service.artifactService?.forSessionAuthority
      ? service.artifactService.forSessionAuthority(captured, sessionId) : null;
    const workspaceTestRunnerService = service.hostMode !== 'server'
      && service.workspaceTestRunnerService?.forProjectAuthority
      ? service.workspaceTestRunnerService.forProjectAuthority(captured, owner, {
        sessionId,
        isAllowed: () => service.hostMode !== 'server' && service.commandSandbox?.enabled !== true
          && service.configService?.getState?.()?.commandSandbox?.enabled !== true,
      }) : null;
    const automationService = service.hostMode !== 'server' && service.automationService && captured.root_path
      ? createProjectAutomationService(service.automationService, { authority: captured, owner, rootContext, configService })
      : null;
    // Row 224 B6: target discovery for exactly this project root. The toolchain holder is read
    // at call time because the IPC layer attaches it after this resolver is built.
    const workspaceTargetsService = service.hostMode !== 'server' && captured.root_path
      ? Object.freeze({
        async discover() {
          owner.requireCurrent(authority);
          const toolchain = service.workspaceToolchain;
          if (typeof toolchain?.discoverTargets !== 'function') return { ok: false, code: 'helper_unavailable' };
          return toolchain.discoverTargets(captured.root_path);
        },
      }) : null;
    // Row 224 C8a: the language servers' errors for a file of exactly this project root.
    const workspaceLspService = service.hostMode !== 'server' && captured.root_path
      ? Object.freeze({
        async fileErrors(relative, options) {
          owner.requireCurrent(authority);
          const agent = service.workspaceToolchain?.lspAgent;
          if (typeof agent?.fileErrors !== 'function') return { status: 'unavailable', reason: 'helper_unavailable' };
          return agent.fileErrors(captured.root_path, relative, options);
        },
        // Row 224 C8c: the agent's `lsp` tool; the root is the captured one, never an argument.
        async query(args) {
          owner.requireCurrent(authority);
          const agent = service.workspaceToolchain?.lspAgent;
          if (typeof agent?.query !== 'function') return { status: 'unavailable', reason: 'helper_unavailable' };
          return agent.query(captured.root_path, args);
        },
      }) : null;
    // Row 282: the paused debugger of exactly this project root, for the agent's `debug_read`.
    const workspaceDebugService = service.hostMode !== 'server' && captured.root_path
      ? Object.freeze({
        async read(args) {
          owner.requireCurrent(authority);
          return service.workspaceToolchain?.debugReader?.read(captured.root_path, args) || null;
        },
      }) : null;
    // Row 237: desktop local worktree operations scoped to this live project authority.
    const worktreeAllowed = () => service.hostMode !== 'server'
      && service.commandSandbox?.enabled !== true
      && service.configService?.getState?.()?.commandSandbox?.enabled !== true;
    const rawWorktreeService = service.worktreeService || null;
    const pinnedWorktreeRequest = (request) => ({
      ...(request && typeof request === 'object' ? request : {}),
      workspaceRoot: captured.root_path,
    });
    const unavailableWorktree = () => ({ success: false, reason: 'worktree_unavailable' });
    const worktreeService = rawWorktreeService && captured.root_path && worktreeAllowed()
      ? Object.freeze({
        listWorktrees(request = {}) {
          owner.requireCurrent(authority);
          if (!worktreeAllowed()) return Promise.resolve(unavailableWorktree());
          return rawWorktreeService.listWorktrees(pinnedWorktreeRequest(request));
        },
        createWorktree(request = {}) {
          owner.requireCurrent(authority);
          if (!worktreeAllowed()) return Promise.resolve(unavailableWorktree());
          return rawWorktreeService.createWorktree(pinnedWorktreeRequest(request));
        },
        resolveSelectableWorktree(request = {}) {
          owner.requireCurrent(authority);
          if (!worktreeAllowed()) return Promise.resolve(unavailableWorktree());
          return rawWorktreeService.resolveSelectableWorktree(pinnedWorktreeRequest(request));
        },
        deleteWorktree(request = {}) {
          owner.requireCurrent(authority);
          if (!worktreeAllowed()) return Promise.resolve(unavailableWorktree());
          return rawWorktreeService.deleteWorktree(pinnedWorktreeRequest(request));
        },
        describeStatus(request = {}) {
          owner.requireCurrent(authority);
          if (!worktreeAllowed()) return null;
          return typeof rawWorktreeService.describeStatus === 'function'
            ? rawWorktreeService.describeStatus(pinnedWorktreeRequest(request))
            : null;
        },
      }) : null;
    const bundle = Object.freeze({ configService, workspaceGitService, artifactService, workspaceTestRunnerService, automationService,
      workspaceTargetsService, workspaceLspService, workspaceDebugService, worktreeService, homeAssistantService: service.homeAssistantService || null });
    captures.set(authority, { sessionId, bundle });
    return bundle;
  };
}

module.exports = { createProjectWorkspaceServiceResolver, createScopedRootContext };
