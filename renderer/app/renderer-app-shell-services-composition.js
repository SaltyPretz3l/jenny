/* renderer/app/renderer-app-shell-services-composition.js -- the shell service registry (IDE, personality, skills, offline, memory, companion, setup) */
/**
 * Extracted from renderer-app-lifecycle-composition.js. It builds the
 * shell service registry (renderer/shell/renderer-shell-service-registry.js) with its module
 * factories, setup scene factories and callbacks, and returns it; the root destructures the
 * service entry points and runs initializeEagerServices.
 *
 * The root passes `{ __proto__: ctx, ...its locals }`: shorthand values for root
 * locals already initialized, accessors for the ones bound later (so a call
 * before they exist throws exactly as the inline code did).
 *
 * Row 236 W1.2: the Setup scenes and the Home dashboard load on first use
 * (renderer/shell/renderer-feature-script-manifest.js). Their factories are read
 * through live getters, the setup controller is gated so every opener waits for
 * the scenes, and Home keeps its daybook hidden until the dashboard has rendered.
 */
(function (root) {
  function createShellServicesComposition(ctx) {
  const win = ctx.window;
  const featureScripts = (win.rendererFeatureScriptManifest || {}).createFeatureScriptLoader?.({
    windowRef: win,
    appendClientLog: (...a) => ctx.appendClientLog(...a),
  }) || null;
  const isLoaded = (group) => !featureScripts || featureScripts.isGroupLoaded(group);
  // Resolves true or false, never rejects: the loader has already logged a failure.
  const ensureScripts = (group) => (featureScripts ? featureScripts.ensureGroup(group) : Promise.resolve(true))
    .then(() => true, () => false);

  const setupSceneFactories = {};
  Object.entries({
    firstRunSheet: 'rendererSetupSceneFirstRunSheet', help: 'rendererSetupSceneHelp', factoryReset: 'rendererSetupSceneFactoryReset',
  }).forEach(([key, global]) => Object.defineProperty(setupSceneFactories, key, { enumerable: true, get: () => (win[global] || {}).createScene }));

  // Whether the controller opens a flow at boot: its own rule (renderer-setup-controller.js isFirstRunFlowDue), on the
  // status read the way the setup service reads it (renderer-setup-service.js normalizeSetupPayload); both are boot
  // scripts. A known state with a missing owner counts as due. An unknown state (a pushed backend status carries no
  // setup_state and replaces state.backend before the first check) is not decided here: init decides once the
  // controller's own fetch has loaded it, and a status without setup state is not a due flow.
  function setupFlowDue(setup) {
    if (!setup || setup.loaded !== true) return false;
    const rule = win.rendererSetupController?.isFirstRunFlowDue;
    return typeof rule === 'function' ? rule(setup) : true;
  }
  function setupFromStatus(status) {
    const normalize = win.rendererSetupService?.normalizeSetupPayload;
    const raw = status?.setup_state;
    if (!raw || typeof raw !== 'object' || typeof normalize !== 'function') return null;
    return { ...normalize(status), loaded: true };
  }

  // Every opener waits for the scenes; after a failed load it still runs, so the controller's own missing-scene
  // path logs. Boot loads the scenes only when a flow is due, read from the status the bootstrap already fetched.
  function gateSetupController(controller) {
    if (!controller) return controller;
    const afterLoad = (method) => (...args) => (isLoaded('setup')
      ? controller[method]?.(...args)
      : ensureScripts('setup').then(() => controller[method]?.(...args)));
    const gated = {
      ...controller,
      openScene: afterLoad('openScene'), openTile: afterLoad('openTile'),
      resumeSetup: afterLoad('resumeSetup'), openHelp: afterLoad('openHelp'), openFactoryReset: afterLoad('openFactoryReset'),
      showFromSettings: afterLoad('showFromSettings'),
      async init(...args) {
        if (!isLoaded('setup') && setupFlowDue(setupFromStatus(ctx.state.backend))) await ensureScripts('setup');
        const result = await controller.init(...args);
        // The boot status said no flow was due, or carried no setup state, but the fetched state says one is: load, then let init open it.
        if (!isLoaded('setup') && ctx.state.setup?.loaded === true && setupFlowDue(ctx.state.setup) && await ensureScripts('setup')) {
          return controller.init(...args);
        }
        return result;
      },
      applyBackendStatus(payload) {
        if (isLoaded('setup') || ctx.state.setup?.loaded === true || !setupFlowDue(setupFromStatus(payload))) return controller.applyBackendStatus(payload);
        ensureScripts('setup').then(() => controller.applyBackendStatus(payload));
        return ctx.state.setup;
      },
      bind(...args) {
        const result = controller.bind?.(...args);
        if (win.jennySetupResume === controller.resumeSetup) win.jennySetupResume = gated.resumeSetup;
        return result;
      },
      dispose(...args) {
        if (win.jennySetupResume === gated.resumeSetup) win.jennySetupResume = null;
        return controller.dispose?.(...args);
      },
    };
    return gated;
  }
  // A flow the controller finds due on its own (a later status or a refresh after Setup state loaded) waits for the
  // scenes rather than logging them missing; runs at once when they are already present.
  const whenScenesReady = (callback) => (isLoaded('setup') ? callback() : ensureScripts('setup').then(() => callback()));
  const setupControllerUtils = {
    get createSetupController() {
      const create = win.rendererSetupController?.createSetupController;
      return typeof create === 'function'
        ? (deps) => gateSetupController(create({ ...deps, whenScenesReady, modules: { ...deps?.modules, scenes: setupSceneFactories } }))
        : undefined;
    },
  };
  // A dashboard is built only from the whole group, so a partial load is retried on the next Home render.
  const dashboardUtils = {
    get createDashboardManager() { return isLoaded('dashboard') ? win.rendererDashboardUtils?.createDashboardManager : undefined; },
  };

  const registry = (ctx.window.rendererShellServiceRegistryUtils || {}).createShellServiceRegistry?.({
    state: ctx.state,
    windowRef: ctx.window,
    documentRef: ctx.document,
    surfaceDom: ctx.surfaceDom,
    lazyDom: ctx.lazyDom,
    constants: {
      TOAST_SOURCE: ctx.TOAST_SOURCE,
      ACTIVITY_SCOPE: ctx.ACTIVITY_SCOPE,
    },
    modules: {
      personalityEditorUtils: ctx.personalityEditorUtils,
      proactiveUtils: ctx.window.rendererProactiveUtils || {},
      skillsUtils: ctx.window.rendererSkillsUtils || {},
      offlineUtils: ctx.window.rendererOfflineUtils || {},
      memoryManagerUtils: ctx.memoryManagerUtils,
      getIdeControllerUtils: () => ctx.window.rendererIdeController || {},
      companionUtils: ctx.window.rendererCompanionUtils || {},
      dashboardUtils,
      setupServiceUtils: ctx.window.rendererSetupService || {},
      setupControllerUtils,
      setupSceneFactories,
      stepModalUtils: ctx.window.inventoryStepModal || {},
    },
    registerCleanup: ctx.registerRendererCleanup,
    callbacks: {
      escapeHtml: ctx.escapeHtml,
      appendClientLog: (...a) => ctx.appendClientLog(...a),
      noteScrollProgrammaticWrite: (reason) => ctx.chatScrollCoordinator?.noteProgrammaticWrite?.(reason),
      showToastMessage: (...a) => ctx.showToastMessage(...a),
      showShellErrorToast: (...a) => ctx.showShellErrorToast(...a),
      toErrorMessage: (...a) => ctx.toErrorMessage(...a),
      renderAll: (...a) => ctx.renderAll(...a),
      renderSettings: (...a) => ctx.renderSettings(...a),
      renderComposerState: (...a) => ctx.renderComposerState(...a),
      syncComposerInputHeight: (...a) => ctx.syncComposerInputHeight(...a),
      mergePreparedAttachments: (...a) => ctx.mergePreparedAttachments(...a),
      loadSessions: (...a) => ctx.loadSessions(...a),
      openSession: (...a) => ctx.openSession(...a),
      scrollMessageIntoView: (...a) => ctx.scrollMessageIntoView(...a),
      getCurrentMessageById: (...a) => ctx.getCurrentMessageById(...a),
      setActiveView: (...a) => ctx.setActiveView(...a),
      openSettingsSection: (...a) => ctx.openSettingsSection(...a),
      getSettingsShellController: () => ctx.settingsShellController,
      activateWorkspaceSession: (...a) => ctx.activateWorkspaceSession(...a),
      handleCreateSessionWithWorkspace: (...a) => ctx.handleCreateSessionWithWorkspace(...a),
      setSessionOrigin: (...a) => ctx.setSessionOrigin(...a),
      setPendingOrigin: (...a) => ctx.setPendingOrigin(...a),
      clearPendingOrigin: (...a) => ctx.clearPendingOrigin(...a),
      dismissToast: (...a) => ctx.dismissToast(...a),
      beginActivity: ctx.beginActivity,
      resolveActivity: ctx.resolveActivity,
      failActivity: ctx.failActivity,
      getActivitySnapshot: ctx.getActivitySnapshot,
      getMostRecentActivity: ctx.getMostRecentActivity,
      isActivityBusy: ctx.isActivityBusy,
      applyActivityAttributes: ctx.applyActivityAttributes,
      buildPersonalityStatusTextModel: ctx.buildPersonalityStatusTextModel,
      resolvePreferredPersonalityTab: ctx.resolvePreferredPersonalityTab,
      // Declared later in this scope (function declarations hoist); the IDE
      // changes panel reads the same turn view-models as the code-review rail.
      getTurnViewModelsForActiveSession: (...a) => ctx.getTurnViewModelsForActiveSession(...a),
      getSessionMessages: (sessionId) => ctx.getSessionMessages(sessionId),
      getChangesUndoController: () => ctx.shellArtifactBridge?.getChangesUndoController?.() || null,
      chatInput: ctx.chatInput,
      composerOfflineLabel: ctx.composerOfflineLabel,
      homeView: ctx.homeView,
    },
  }) || {};
  // The registry's own entry points, which the wrappers below call and then replace on the registry.
  const { renderDashboardSafe, refreshCompanionStateSafe, handleRunSetupAgain } = registry;

  // Home: the first render loads the dashboard group with the daybook hidden, renders, then shows it.
  let dashboardLoad = null;
  function renderDashboardWhenLoaded() {
    if (isLoaded('dashboard')) return renderDashboardSafe();
    if (!dashboardLoad) {
      const daybook = ctx.document?.getElementById?.('homeDaybook') || null;
      if (daybook) daybook.style.visibility = 'hidden';
      dashboardLoad = ensureScripts('dashboard').then(() => {
        dashboardLoad = null;
        renderDashboardSafe();
        if (daybook && daybook.style.visibility === 'hidden') daybook.style.visibility = '';
      });
    }
    return null;
  }
  // Home's hydration reveals the view (and lifts the boot curtain) after the companion refresh: it also waits for
  // a dashboard load already under way, so that reveal never shows an unrendered daybook.
  function refreshCompanionAfterDashboard(...args) {
    const pending = dashboardLoad;
    const refreshed = refreshCompanionStateSafe(...args);
    return pending ? Promise.all([refreshed, pending]).then(([value]) => value) : refreshed;
  }
  if (typeof renderDashboardSafe === 'function') registry.renderDashboardSafe = renderDashboardWhenLoaded;
  if (typeof refreshCompanionStateSafe === 'function') registry.refreshCompanionStateSafe = refreshCompanionAfterDashboard;
  // Run setup again applies its snapshot and resumes in one run (the auto-finish stand-down relies on it).
  if (typeof handleRunSetupAgain === 'function') {
    registry.handleRunSetupAgain = (...args) => ensureScripts('setup').then(() => handleRunSetupAgain(...args));
  }
  return registry;
  }

  root.rendererAppShellServicesComposition = {
    createShellServicesComposition,
  };
})(window);
