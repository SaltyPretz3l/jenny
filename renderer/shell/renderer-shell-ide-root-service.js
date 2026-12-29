/* renderer/shell/renderer-shell-ide-root-service.js
 *
 * Lazy Workspace IDE composition plus the renderer's single workspace-root
 * mutation facade. Callers receive choose/clear transactions; only getState
 * delegates to the legacy read bridge for compatibility. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererShellIdeRootService = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  function noop() {}

  function resolveModule(globalName, requirePath) {
    if (globalRef[globalName]) {
      return globalRef[globalName];
    }
    if (typeof require === 'function') {
      try {
        return require(requirePath);
      } catch (_error) {
        /* unavailable */
      }
    }
    return {};
  }

  // Coordinator codes for the .jenny-state-directory guard (workspace-root-
  // coordinator.js _prepareTarget / prepareChoose): a plain "Workspace switch
  // blocked" toast would be misleading here since this is a permanent
  // rejection, not a transient block, so it gets its own explanatory copy.
  const STATE_DIR_ROOT_TOAST = jt('ide.workspaceRoot.internalStateDirectory', "This folder is Jenny's own internal state directory (.jenny) and can't be used as the tools workspace root. Choose the folder's parent directory instead.");
  const STATE_DIR_SEGMENT_TOAST = jt('ide.workspaceRoot.insideInternalStateDirectory', "The selected folder is inside Jenny's own internal state directory (.jenny) and can't be used as the tools workspace root. Choose a folder outside .jenny.");
  const STATE_DIR_REJECTION_TOASTS = {
    workspace_root_is_state_dir: STATE_DIR_ROOT_TOAST,
    workspace_root_inside_state_dir: STATE_DIR_SEGMENT_TOAST,
    // Projects v2 switch-by-project refusals (workspace-project-switch.js).
    project_not_found: jt('ide.root.projectMissing', 'That project no longer exists.'),
    project_root_unavailable: jt('ide.root.projectFolderUnavailable', 'That project has no folder to open.'),
  };
  const PROJECT_SWITCHER_SCRIPTS = Object.freeze([
    ['renderer/features/renderer-project-menu.js', 'rendererProjectMenu'],
    ['renderer/features/renderer-project-create.js', 'rendererProjectCreate'],
    ['renderer/features/renderer-project-switcher.js', 'rendererProjectSwitcher'],
  ]);

  function unavailableOutcome(mode) {
    return {
      committed: false,
      changed: false,
      canceled: false,
      blocked: true,
      rolledBack: false,
      mode,
      stage: 'renderer',
      code: 'transition_controller_unavailable',
    };
  }

  function wireContext(value) {
    if (!value || typeof value !== 'object') return null;
    const generation = Number(value.generation);
    if (!Number.isSafeInteger(generation) || generation < 0) return null;
    const rootPath = String(value.rootPath ?? value.root_path ?? '');
    const rawRootId = value.rootId ?? value.root_id ?? null;
    return {
      root_path: rootPath,
      root_id: rawRootId == null ? null : String(rawRootId),
      generation,
      phase: String(value.phase || 'ready'),
    };
  }

  function wireCancelResult(value) {
    if (!value || typeof value !== 'object') return null;
    return {
      canceled: value.canceled === true,
      changed: value.changed === true,
      code: String(value.code || '').slice(0, 80),
    };
  }

  function wireOutcome(value) {
    const outcome = value && typeof value === 'object' ? value : {};
    const context = wireContext(outcome.context);
    const cancelResult = wireCancelResult(outcome.cancelResult || outcome.cancel_result);
    return {
      committed: outcome.committed === true,
      changed: outcome.changed === true,
      canceled: outcome.canceled === true,
      blocked: outcome.blocked === true,
      rolled_back: outcome.rolledBack === true || outcome.rolled_back === true,
      degraded: outcome.degraded === true,
      code: String(outcome.code || '').slice(0, 80),
      ...(context ? { context } : {}),
      ...(Array.isArray(outcome.blockers)
        ? { blockers: outcome.blockers.slice(0, 16).map((entry) => ({
          id: String(entry?.id || '').slice(0, 64),
          reason: String(entry?.reason || '').slice(0, 64),
        })) }
        : {}),
      ...(outcome.rollbackIncomplete === true || outcome.rollback_incomplete === true
        ? { rollback_incomplete: true }
        : {}),
      ...(cancelResult ? { cancel_result: cancelResult } : {}),
    };
  }

  function createIdeRootService(deps) {
    const options = deps || {};
    const state = options.state || {};
    const windowRef = options.windowRef || globalRef.window || globalRef;
    const surfaceDom = options.surfaceDom || {};
    const constants = options.constants || {};
    const callbacks = options.callbacks || {};
    const registerCleanup = typeof options.registerCleanup === 'function'
      ? options.registerCleanup
      : noop;
    const getIdeControllerUtils = options.getIdeControllerUtils
      || (() => options.ideControllerUtils || windowRef.rendererIdeController || {});
    const ideScripts = windowRef.rendererIdeScriptManifest
      || resolveModule('rendererIdeScriptManifest', './renderer-ide-script-manifest');
    // An injected controller factory supplies its own complete graph; production
    // passes getIdeControllerUtils and loads the manifest group on first use.
    let ideLoaded = typeof options.ideControllerUtils?.createIdeController === 'function';
    let ideLoad = null;
    const transitionUtils = options.transitionUtils
      || resolveModule('rendererWorkspaceRootTransition', './renderer-workspace-root-transition');

    let ideController = null;
    let transitionController = null;
    let externalRequestUnsubscribe = null;
    let projectSwitcher = null;
    let projectSwitcherLoad = null;
    // Disposal fence for the lazy switcher: a load that finishes after the
    // window's cleanup ran must not create (or keep) the singleton.
    let facadeDisposed = false;
    registerCleanup(() => {
      facadeDisposed = true;
      projectSwitcher?.dispose();
      projectSwitcher = null;
      projectSwitcherLoad = null;
    });

    function appendLog(...args) {
      try { callbacks.appendClientLog?.(...args); } catch (_error) { /* best-effort */ }
    }

    function getBridge() {
      return windowRef?.jennyShell?.workspaceRoot || null;
    }

    function getOpenPaths() {
      return (state.ui?.ide?.openTabs || []).map((tab) => tab?.path).filter(Boolean);
    }

    function notifyFailure(outcome) {
      const showShellErrorToast = callbacks.showShellErrorToast;
      if (typeof showShellErrorToast !== 'function') {
        return;
      }
      const stateDirToast = STATE_DIR_REJECTION_TOASTS[String(outcome?.code || '')];
      if (stateDirToast) {
        try {
          showShellErrorToast(stateDirToast, {
            title: jt('ide.root.workspaceTitle', 'Workspace'),
            dedupeKey: 'workspace-root:state-dir-rejected',
          });
        } catch (_error) {
          /* feedback is best-effort */
        }
        return;
      }
      // The project switcher shows its own "Locate folder" toast for this one.
      if (String(outcome?.code || '') === 'workspace_folder_missing') return;
      const blocked = outcome?.blocked === true;
      try {
        showShellErrorToast(
          blocked
            ? jt('ide.root.switchBlocked', 'Workspace switch blocked. Finish the active workspace operation and try again.')
            : jt('ide.root.switchFailed', 'Workspace switch failed. The previous workspace remains active.'),
          {
            title: jt('ide.root.workspaceTitle', 'Workspace'),
            dedupeKey: blocked ? 'workspace-root:transition-blocked' : 'workspace-root:transition-failed',
          }
        );
      } catch (_error) {
        /* feedback is best-effort */
      }
    }

    function notifyDegraded(outcome) {
      try {
        appendLog('WARN', 'workspace.root_transition_degraded', {
          mode: outcome?.mode || '', code: outcome?.code || outcome?.uiError?.code || 'ui_refresh_failed',
        });
        callbacks.showShellErrorToast?.(
          jt('ide.root.refreshIncomplete', 'Workspace changed, but some editor views may be stale. Review open files before continuing.'),
          { title: jt('ide.root.refreshIncompleteTitle', 'Workspace Refresh Incomplete'), dedupeKey: 'workspace-root:transition-degraded' }
        );
      } catch (_error) {
        /* diagnostics and feedback are best-effort */
      }
    }

    function ensureIdeLoaded() {
      if (facadeDisposed) return Promise.resolve(false);
      if (ideLoaded) return Promise.resolve(true);
      if (ideLoad) return ideLoad;
      const scripts = Array.isArray(ideScripts) ? ideScripts : [];
      // Start the whole batch synchronously: async=false preserves document order.
      // A missing predecessor invalidates later evaluation-time captures too.
      const loads = scripts.map(([src, name], index) => {
        const isReady = () => scripts.slice(0, index + 1).every(([, globalName]) => Boolean(windowRef[globalName]));
        try {
          return Promise.resolve(windowRef.scriptLoaderUtils?.ensureScript?.({ src, isReady }))
            .then((loaded) => loaded === true, () => false);
        } catch (_error) {
          return Promise.resolve(false);
        }
      });
      ideLoad = Promise.all(loads).then((results) => {
        if (facadeDisposed) return false;
        const failed = scripts.findIndex(([, name], index) => !results[index] || !windowRef[name]);
        if (failed >= 0 || !scripts.length) {
          appendLog('WARN', 'workspace.ide_load_failed', { src: scripts[failed]?.[0] || '' });
          // Only entries that resolved false lost their ensureScript cache; a cached
          // success must keep its global or a retry can never re-inject it.
          scripts.forEach(([, name], index) => { if (!results[index]) delete windowRef[name]; });
          return false;
        }
        ideLoaded = true;
        return true;
      }).finally(() => { ideLoad = null; });
      return ideLoad;
    }

    function ensureIdeController() {
      if (facadeDisposed) return null;
      if (!ideLoaded) return ensureIdeLoaded().then((loaded) => loaded ? ensureIdeController() : null);
      const ideControllerUtils = getIdeControllerUtils();
      const ideSendUtils = options.ideSendUtils
        || windowRef.rendererIdeSendUtils
        || resolveModule('rendererIdeSendUtils', '../features/renderer-ide-send-utils');
      if (ideController) {
        return ideController;
      }
      const ideSendController = ideSendUtils.createIdeSendToJenny?.({
        state,
        getChatInput: () => callbacks.chatInput || null,
        callbacks: {
          handleCreateSession: (...args) => callbacks.handleCreateSession?.(...args),
          setActiveView: (...args) => callbacks.setActiveView?.(...args),
          openDockedChat: () => ideController?.openChatDock?.() === true,
          syncComposerInputHeight: (...args) => callbacks.syncComposerInputHeight?.(...args),
          renderComposerState: (...args) => callbacks.renderComposerState?.(...args),
          renderAll: (...args) => callbacks.renderAll?.(...args),
          showShellErrorToast: (...args) => callbacks.showShellErrorToast?.(...args),
          appendClientLog: (...args) => callbacks.appendClientLog?.(...args),
        },
      }) || null;
      ideController = ideControllerUtils.createIdeController?.({
        state,
        workspaceRootService,
        constants: { TOAST_SOURCE: constants.TOAST_SOURCE || {} },
        getDom() {
          return {
            ideView: surfaceDom.ide?.ideView || null,
            ...(surfaceDom.ide?.getIdeDom?.() || {}),
          };
        },
        registerCleanup,
        callbacks: {
          escapeHtml: callbacks.escapeHtml,
          appendClientLog: (...args) => callbacks.appendClientLog?.(...args),
          noteScrollProgrammaticWrite: (...args) => callbacks.noteScrollProgrammaticWrite?.(...args),
          showToastMessage: (...args) => callbacks.showToastMessage?.(...args),
          showShellErrorToast: (...args) => callbacks.showShellErrorToast?.(...args),
          dismissToast: (...args) => callbacks.dismissToast?.(...args),
          toErrorMessage: callbacks.toErrorMessage,
          setActiveView: (...args) => callbacks.setActiveView?.(...args),
          openSettingsSection: (...args) => callbacks.openSettingsSection?.(...args),
          getTurnViewModelsForActiveSession: (...args) => callbacks.getTurnViewModelsForActiveSession?.(...args),
          getSessionMessages: (...args) => callbacks.getSessionMessages?.(...args) || [],
          getChangesUndoController: () => callbacks.getChangesUndoController?.() || null,
          onSendToJenny: (payload) => ideSendController?.handleSendToJenny?.(payload),
          activateWorkspaceSession: (...args) => callbacks.activateWorkspaceSession?.(...args),
          mergePreparedAttachments: (...args) => callbacks.mergePreparedAttachments?.(...args),
          getProjectSwitcher, peekProjectSwitcher,
        },
      }) || null;
      return ideController;
    }

    function ensureTransitionController() {
      if (transitionController) {
        return transitionController;
      }
      const createController = transitionUtils.createWorkspaceRootTransitionController;
      if (typeof createController !== 'function') {
        return null;
      }
      const controller = ensureIdeController();
      const closeOrchestrator = controller?.getCloseOrchestrator?.() || null;
      if (!closeOrchestrator) {
        return null;
      }
      transitionController = createController({
        getBridge,
        closeOrchestrator,
        getOpenPaths,
        appendClientLog: (...args) => appendLog(...args),
        onFailure: notifyFailure,
        confirmProcessTermination: async () => {
          const confirmDialog = controller?.getConfirmDialog?.();
          if (typeof confirmDialog?.confirm !== 'function') return false;
          return confirmDialog.confirm({
            title: jt('ide.root.stopProcessesTitle', 'Stop active workspace processes?'),
            message: jt('ide.root.stopProcessesMessage', 'Active terminals and test runs belong to the current workspace and must stop before switching workspaces.'),
            confirmLabel: jt('ide.root.stopAndSwitch', 'Stop and Switch'),
            cancelLabel: jt('common.cancel', 'Cancel'),
            variant: 'danger',
          });
        },
        beforePrepare: (payload) => controller?.prepareWorkspaceRootTransition?.(payload),
        onSettled: (payload) => controller?.handleWorkspaceRootSettled?.(payload),
        async onCommitted(payload) {
          let refreshError = null;
          try {
            await controller?.handleWorkspaceRootCommitted?.(payload);
          } catch (error) {
            refreshError = error;
            appendLog('WARN', 'workspace.root_ide_rehydrate_failed', {
              code: String(error?.code || 'rehydrate_failed').slice(0, 80),
            });
          }
          try {
            await callbacks.refreshWorkspaceRootDependents?.(payload);
          } catch (error) {
            refreshError = refreshError || error;
            appendLog('WARN', 'workspace.root_dependent_refresh_failed', {
              code: String(error?.code || 'refresh_failed').slice(0, 80),
            });
          }
          if (refreshError) {
            const error = new Error('Workspace root renderer synchronization failed.');
            error.code = String(refreshError?.code || 'refresh_failed').slice(0, 80);
            throw error;
          }
        },
      }) || null;
      return transitionController;
    }

    async function run(mode, request) {
      let controller;
      try {
        controller = await ensureIdeLoaded() ? ensureTransitionController() : null;
      } catch (error) {
        const outcome = {
          ...unavailableOutcome(mode),
          code: 'transition_controller_init_failed',
          error: { code: String(error?.code || 'controller_init_failed').slice(0, 80) },
        };
        appendLog('ERROR', 'workspace.root_transition_init_failed', {
          mode, code: outcome.error.code,
        });
        notifyFailure(outcome);
        return outcome;
      }
      if (typeof controller?.[mode] !== 'function') {
        const outcome = unavailableOutcome(mode);
        appendLog('WARN', 'workspace.root_transition_unavailable', { mode });
        notifyFailure(outcome);
        return outcome;
      }
      const syncHere = request?.viaSwitcher !== true;
      // A folder pick can provision a new project; which ids existed before is
      // read now, before the dialog, not after the commit (F33).
      const baseline = syncHere && mode === 'choose' ? await captureProjectBaseline() : undefined;
      const outcome = await controller[mode](request || {});
      if (outcome?.committed === true && outcome?.degraded === true) {
        notifyDegraded(outcome);
      }
      if (outcome?.committed === true && syncHere) {
        await syncProjectsAfterCommit(outcome, mode, baseline);
      }
      return outcome;
    }

    async function captureProjectBaseline() {
      try {
        const switcher = await getProjectSwitcher();
        return switcher && !facadeDisposed ? await switcher.captureBaseline() : null;
      } catch (_error) {
        return null;
      }
    }

    // Every committed transition, whichever surface started it (welcome page,
    // Settings, the composer nudge, an external request), runs the switcher's
    // post-commit sync: list refresh, Chats filter, chat follow, announce.
    // Switcher-initiated runs (request.viaSwitcher) sync themselves.
    async function syncProjectsAfterCommit(outcome, mode, baseline) {
      try {
        const switcher = await getProjectSwitcher();
        if (!switcher || facadeDisposed) return;
        await switcher.afterTransition(outcome, { announceNew: mode === 'choose', forceList: mode !== 'project', baseline });
      } catch (error) {
        appendLog('WARN', 'workspace.project_sync_failed', { mode, code: String(error?.code || error?.message || 'sync_failed').slice(0, 80) });
      }
    }

    // The shared project menu + switcher glue load on first use (no startup
    // <script> slot) and live once per window; every surface reaches them here.
    function peekProjectSwitcher() { return projectSwitcher; }

    async function getProjectSwitcher() {
      if (projectSwitcher) return projectSwitcher;
      if (projectSwitcherLoad) return projectSwitcherLoad;
      projectSwitcherLoad = (async () => {
        for (const [src, name] of PROJECT_SWITCHER_SCRIPTS) {
          const loaded = windowRef[name]
            || await windowRef.scriptLoaderUtils?.ensureScript?.({ src, isReady: () => Boolean(windowRef[name]) });
          if (facadeDisposed) { projectSwitcherLoad = null; return null; }
          if (!loaded || !windowRef[name]) {
            appendLog('WARN', 'workspace.project_switcher_load_failed', { src });
            projectSwitcherLoad = null;
            return null;
          }
        }
        projectSwitcher = windowRef.rendererProjectSwitcher.createProjectSwitcher({
          state, windowRef, workspaceRootService,
          openSettingsSection: (...args) => callbacks.openSettingsSection?.(...args),
          showToast: (message, options) => callbacks.showToastMessage?.(message, { title: jt('ide.root.workspaceTitle', 'Workspace'), tone: 'info', dedupeKey: 'projects:created', ...(options || {}) }),
          showError: (message) => callbacks.showShellErrorToast?.(message, { title: jt('ide.root.workspaceTitle', 'Workspace'), dedupeKey: 'projects:move-failed' }),
          appendClientLog: (...args) => appendLog(...args),
          refreshSessions: (...args) => callbacks.refreshSessions?.(...args),
          // Chat follow goes through workspace-tab authority (tab state,
          // navigation guards, rollback), never the raw conversation loader.
          openSession: (...args) => callbacks.activateWorkspaceSession?.(...args),
          newChat: (...args) => callbacks.handleCreateSession?.(...args),
        });
        if (facadeDisposed) {
          projectSwitcher.dispose();
          projectSwitcher = null;
          projectSwitcherLoad = null;
          return null;
        }
        projectSwitcher.bind();
        return projectSwitcher;
      })();
      return projectSwitcherLoad;
    }

    const workspaceRootService = {
      choose: (request) => run('choose', request),
      clear: (request) => run('clear', request),
      switchToProject: (projectId, request) => run('project', { ...(request || {}), projectId: String(projectId || '') }),
      getProjectSwitcher,
      peekProjectSwitcher,
      async getState() {
        const bridge = getBridge();
        return typeof bridge?.getState === 'function' ? bridge.getState.call(bridge) : null;
      },
      async captureContext() {
        const bridge = getBridge();
        return typeof bridge?.captureContext === 'function'
          ? bridge.captureContext.call(bridge)
          : null;
      },
    };

    async function handleExternalTransitionRequest(payload) {
      const requestId = String(payload?.request_id || '').slice(0, 128);
      const transitionId = String(payload?.transition_id || '').slice(0, 128);
      const bridge = getBridge();
      if (!requestId || !transitionId || typeof bridge?.respondExternalTransition !== 'function') {
        appendLog('WARN', 'workspace.root_external_request_invalid', {
          has_request_id: Boolean(requestId), has_transition_id: Boolean(transitionId),
        });
        return;
      }
      let outcome;
      try {
        const controller = await ensureIdeLoaded() ? ensureTransitionController() : null;
        if (typeof controller?.external !== 'function') {
          outcome = unavailableOutcome('external');
        } else {
          outcome = await controller.external(payload);
        }
      } catch (error) {
        outcome = {
          ...unavailableOutcome('external'),
          code: String(error?.code || 'external_transition_failed').slice(0, 80),
        };
      }
      try {
        const response = await bridge.respondExternalTransition({
          request_id: requestId,
          transition_id: transitionId,
          outcome: wireOutcome(outcome),
        });
        if (response?.accepted !== true) {
          appendLog('WARN', 'workspace.root_external_response_refused', {
            code: String(response?.code || 'response_refused').slice(0, 80),
          });
        }
      } catch (error) {
        appendLog('WARN', 'workspace.root_external_response_failed', {
          code: String(error?.code || 'response_failed').slice(0, 80),
        });
      }
    }

    function bindExternalTransitionRequests() {
      const bridge = getBridge();
      if (externalRequestUnsubscribe || typeof bridge?.onExternalTransitionRequested !== 'function') {
        return;
      }
      const unsubscribe = bridge.onExternalTransitionRequested(handleExternalTransitionRequest);
      externalRequestUnsubscribe = typeof unsubscribe === 'function' ? unsubscribe : noop;
      registerCleanup(() => {
        try { externalRequestUnsubscribe?.(); } catch (_error) { /* already detached */ }
        externalRequestUnsubscribe = null;
      });
    }

    // Workspace presentation inbox (workspace_present). Main pushes each request
    // ONCE and its policy owner (renderer-workspace-presentation-controller)
    // ships in the lazy IDE bundle, so this always-loaded relay is the window's
    // only subscriber: it forwards to the attached controller, and until one
    // attaches holds the newest request (an older held one reports `superseded`)
    // while the IDE loads and builds in the background, never switching the
    // view. Nothing attached afterwards reports `rejected`: none is lost.
    let presentationHandler = null;
    let heldPresentation = null;
    function reportPresentation(payload, decision) {
      const requestId = String(payload?.request_id || '');
      const reportOutcome = windowRef?.jennyShell?.workspacePresentation?.reportOutcome;
      if (!/^[A-Za-z0-9._:-]{1,160}$/.test(requestId) || typeof reportOutcome !== 'function') return;
      try { Promise.resolve(reportOutcome({ request_id: requestId, decision })).catch(noop); } catch (_error) { /* bridge gone */ }
    }
    function receivePresentation(payload) {
      if (presentationHandler) { presentationHandler(payload); return; }
      if (heldPresentation) reportPresentation(heldPresentation, 'superseded');
      heldPresentation = payload;
      Promise.resolve().then(() => ensureIdeController()).catch(noop).then(() => {
        if (heldPresentation !== payload) return; // delivered, superseded or disposed
        heldPresentation = null;
        appendLog('WARN', 'workspace_presentation.undeliverable', { view: String(payload?.view || '').slice(0, 32) });
        reportPresentation(payload, 'rejected');
      });
    }
    // Same shape as the bridge's onRequest; the controller prefers this handle.
    const presentationInbox = Object.freeze({
      onRequest(handler) {
        if (typeof handler !== 'function') return noop;
        presentationHandler = handler;
        const held = heldPresentation;
        heldPresentation = null;
        if (held) handler(held);
        return () => { if (presentationHandler === handler) presentationHandler = null; };
      },
    });
    function bindPresentationInbox() {
      const bridge = windowRef?.jennyShell?.workspacePresentation;
      if (typeof bridge?.onRequest !== 'function') return;
      const unsubscribe = bridge.onRequest(receivePresentation);
      windowRef.jennyWorkspacePresentationInbox = presentationInbox;
      registerCleanup(() => {
        try { if (typeof unsubscribe === 'function') unsubscribe(); } catch (_error) { /* already detached */ }
        if (windowRef.jennyWorkspacePresentationInbox === presentationInbox) delete windowRef.jennyWorkspacePresentationInbox;
        presentationHandler = null;
        if (heldPresentation) reportPresentation(heldPresentation, 'dropped');
        heldPresentation = null;
      });
    }

    // Row 178: the chat's Terminal panel reaches the IDE terminal pool here; nothing loads until ensure().
    let terminalPool = null;
    const poolSeam = Object.freeze({ peek: () => terminalPool, ensure: async () => { try { if (!windowRef.jennyShell?.workspacePty || !(await ensureIdeLoaded())) return null; terminalPool = (await (await ensureIdeController())?.getTerminalPool?.()) || null; return terminalPool; } catch (_error) { return null; } } });
    windowRef.rendererIdeTerminalPool = poolSeam;
    registerCleanup(() => { terminalPool = null; if (windowRef.rendererIdeTerminalPool === poolSeam) delete windowRef.rendererIdeTerminalPool; });
    bindExternalTransitionRequests();
    bindPresentationInbox();
    if (state.ui?.activeView === 'ide') ensureIdeLoaded();

    return { ensureIdeController, ensureIdeLoaded, workspaceRootService };
  }
  return { createIdeRootService, wireOutcome };
});
