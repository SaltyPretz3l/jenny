/**
 * renderer/features/renderer-setup-controller.js
 *
 * Owns the renderer-side Phase 7B setup lifecycle: hydrates `state.setup`
 * from the 7A bridge, renders the Companion Home tile group, and orchestrates
 * the registry-backed setup scenes.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSetupController = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  function noop() {}

  var sceneUtils = (typeof globalThis !== 'undefined' && globalThis.rendererSetupSceneUtils)
    || (typeof require === 'function' ? require('./setup-scenes/scene-utils') : null);
  var globalRef = typeof globalThis !== 'undefined' ? globalThis : null;
  var DISCLOSURE_VERSION = sceneUtils && sceneUtils.DISCLOSURE_VERSION || '1';

  // The first-run rule, shared with boot (renderer-app-shell-services-composition.js decides from it whether to load
  // the Setup scenes): a loaded state whose disclosure is unacknowledged, or whose first run is neither finished nor
  // complete, opens a flow.
  function acknowledgementDue(setup) {
    return Boolean(setup) && setup.loaded === true && String(setup.acknowledgedVersion || '') !== DISCLOSURE_VERSION;
  }

  function firstRunDone(setup) {
    return setup.firstRunCompleted === true || setup.setupComplete === true;
  }

  function isFirstRunFlowDue(setup) {
    return Boolean(setup) && setup.loaded === true && (acknowledgementDue(setup) || !firstRunDone(setup));
  }

  function isTerminalStatus(status) {
    return sceneUtils && typeof sceneUtils.isTerminalStatus === 'function'
      ? sceneUtils.isTerminalStatus(status)
      : status === 'done' || status === 'skipped';
  }

  function snakeStepKey(camelKey) {
    return sceneUtils && typeof sceneUtils.snakeStepKey === 'function'
      ? sceneUtils.snakeStepKey(camelKey)
      : String(camelKey || '');
  }

  var STEP_ORDER = sceneUtils && Array.isArray(sceneUtils.STEP_ORDER) ? sceneUtils.STEP_ORDER
    : ['workspaceRoot', 'localModel', 'endpoint', 'personality', 'skills', 'capabilities'];

  function errorMessage(error) { return error && error.message ? error.message : String(error); }

  function makeDefaultState() {
    var defaultSteps = {};
    STEP_ORDER.forEach(function seedStep(stepId) { defaultSteps[stepId] = 'pending'; });
    return {
      loaded: false,
      setupComplete: false,
      firstRunCompleted: false,
      seen: false,
      dismissed: false,
      completedAt: '',
      updatedAt: '',
      acknowledgedVersion: '', acknowledgedAt: '',
      steps: defaultSteps,
      assistantIdentity: { agentName: 'Jenny', profile: 'balanced', customText: '', updatedAt: '' },
      mcpToolsDiscovered: false,
      toolsWorkspaceRootConfigured: false,
      toolsWorkspaceRoot: '',
      workspaceRootStatus: { state: 'missing', message: jt('setup.controller.workspaceRootMissing', 'No workspace root is configured.') },
      readiness: {},
      pullInFlight: null,
    };
  }

  function allStepsTerminal(steps) {
    var keys = Object.keys(steps || {}).filter(function omitAcknowledgement(key) { return key !== 'acknowledgement'; });
    return keys.length > 0 && keys.every(function readStep(key) { return isTerminalStatus(steps && steps[key]); });
  }

  // UIUX-005: derives setup HEALTH from step truth (workspaceRoot + model
  // access) rather than trusting the persisted setupComplete boolean, which a
  // skip-through wizard run used to set unconditionally. Falls back to a safe
  // 'pending' verdict (never a false 'complete') if scene-utils failed to load.
  function computeHealth(setup) {
    if (sceneUtils && typeof sceneUtils.computeSetupHealth === 'function') {
      return sceneUtils.computeSetupHealth(setup);
    }
    return { state: 'pending', pendingSteps: [], skippedSteps: [] };
  }

  function hasCurrentMinimumReadiness(setup) {
    var readiness = setup && setup.readiness ? setup.readiness : {};
    return (readiness.localModel && readiness.localModel.ready === true)
      || (readiness.endpoint && readiness.endpoint.ready === true);
  }

  function mergeSetupPayload(target, payload) {
    var merged = Object.assign({}, target || {}, payload || {});
    merged.steps = Object.assign({}, target && target.steps, payload && payload.steps);
    merged.assistantIdentity = Object.assign(
      {},
      target && target.assistantIdentity,
      payload && payload.assistantIdentity
    );
    merged.workspaceRootStatus = Object.assign(
      {},
      target && target.workspaceRootStatus,
      payload && payload.workspaceRootStatus
    );
    merged.readiness = Object.assign({}, target && target.readiness, payload && payload.readiness);
    merged.loaded = true;
    merged.pullInFlight = target && target.pullInFlight ? target.pullInFlight : null;
    return merged;
  }

  function plainObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  }

  function setupStatusSignature(setupState) {
    var source = plainObject(setupState);
    var steps = plainObject(source.steps);
    var workspaceRootStatus = plainObject(source.workspace_root_status);
    var readiness = plainObject(source.readiness);
    var stepStatuses = {};
    var readinessStatuses = {};
    STEP_ORDER.forEach(function readStep(stepId) {
      var snakeKey = snakeStepKey(stepId);
      stepStatuses[snakeKey] = String(steps[snakeKey] || 'pending');
      readinessStatuses[snakeKey] = plainObject(readiness[snakeKey]);
    });
    return JSON.stringify({
      setupComplete: source.setup_complete === true,
      updatedAt: String(source.updated_at || ''),
      acknowledgedVersion: String(source.acknowledged_version || source.acknowledgedVersion || ''),
      toolsWorkspaceRoot: String(source.tools_workspace_root || ''),
      workspaceRootStatus: {
        state: String(workspaceRootStatus.state || ''),
        message: String(workspaceRootStatus.message || ''),
      },
      mcpToolsDiscovered: source.mcp_tools_discovered === true,
      steps: stepStatuses,
      readiness: readinessStatuses,
    });
  }

  function createSetupController(deps) {
    var d = deps || {};
    var state = d.state;
    var setupService = d.setupService;
    var dom = d.dom || {};
    var modules = d.modules || {};
    var callbacks = d.callbacks || {};
    var documentRef = d.documentRef || (typeof globalThis !== 'undefined' && globalThis.document) || null;

    var appendClientLog = typeof callbacks.appendClientLog === 'function' ? callbacks.appendClientLog : noop;
    var showToastMessage = typeof callbacks.showToastMessage === 'function' ? callbacks.showToastMessage : noop;
    var showShellErrorToast = typeof callbacks.showShellErrorToast === 'function' ? callbacks.showShellErrorToast : noop;
    var renderAfterSetupChange = typeof callbacks.renderAfterSetupChange === 'function' ? callbacks.renderAfterSetupChange : noop;
    var setActiveView = typeof callbacks.setActiveView === 'function' ? callbacks.setActiveView : noop;

    if (!state.setup) {
      state.setup = makeDefaultState();
    }

    var sceneFactories = modules.scenes || {};
    var stepModal = modules.stepModal || null;
    var persistPreferredModel = typeof d.persistPreferredModel === 'function' ? d.persistPreferredModel : null;
    // whenScenesReady(callback): runs callback once the scenes are present, or after a failed load (row 236 W1.2).
    var whenScenesReady = typeof d.whenScenesReady === 'function' ? d.whenScenesReady : null;

    var modalRoot = dom.homeSetupModalRoot || null;
    var activeScene = null;
    var activeSceneName = '';
    var sheetVariant = '';
    var modalLifecycle = null;
    var disposed = false;
    var lifecycleGeneration = 0;
    var completeInFlight = null;
    var sheetSceneMissingLogged = false;
    // Row 191: one first-run sheet replaces the accept screen, the hub and its step screens.
    var SHEET = 'firstRunSheet';
    // Old tile names still reach the sheet with the matching row open (Diagnostics opens 'ollamaEngine').
    var TILE_ROUTE = { ollamaEngine: 'ollama', localEngine: 'ollama', modelLibrary: 'ollama', localModel: 'ollama', endpoint: 'server' };
    var ROUTE_IDS = { ollama: true, builtin: true, server: true };

    function ensureModalRoot() {
      if (modalRoot) return modalRoot;
      if (!documentRef) return null;
      modalRoot = documentRef.getElementById('homeSetupModalRoot');
      if (!modalRoot) {
        modalRoot = documentRef.createElement('div');
        modalRoot.id = 'homeSetupModalRoot';
        documentRef.body && documentRef.body.appendChild(modalRoot);
      }
      return modalRoot;
    }

    // The boot curtain marks each body child inert with STARTUP_INERT and its
    // restore releases exactly those nodes. A modal root mounted behind the
    // curtain joins that bookkeeping, and its dialog opens (focus, Escape) only
    // once the curtain lets it go, so a keypress cannot answer an unseen dialog.
    var STARTUP_INERT = 'data-startup-fatal-inert';
    var pendingCurtainObserver = null;

    function hasStartupInert(rootEl) {
      return typeof rootEl.hasAttribute === 'function' && rootEl.hasAttribute(STARTUP_INERT);
    }

    function joinStartupInert(rootEl) {
      if (!documentRef || typeof documentRef.querySelector !== 'function' || typeof rootEl.setAttribute !== 'function') return;
      if (hasStartupInert(rootEl) || !documentRef.querySelector('[' + STARTUP_INERT + ']')) return;
      rootEl.setAttribute(STARTUP_INERT, rootEl.inert ? '1' : '0');
      rootEl.inert = true;
    }

    function cancelPendingOpen() {
      if (pendingCurtainObserver) pendingCurtainObserver.disconnect();
      pendingCurtainObserver = null;
    }

    function openWhenCurtainLifts(rootEl, open) {
      cancelPendingOpen();
      var Observer = documentRef && documentRef.defaultView && documentRef.defaultView.MutationObserver;
      if (!hasStartupInert(rootEl) || typeof Observer !== 'function') { open(); return; }
      pendingCurtainObserver = new Observer(function onStartupInertChange() {
        if (hasStartupInert(rootEl)) return;
        cancelPendingOpen();
        open();
      });
      pendingCurtainObserver.observe(rootEl, { attributes: true, attributeFilter: [STARTUP_INERT] });
    }

    function ensureModalLifecycle() {
      if (modalLifecycle) return modalLifecycle;
      var rootEl = ensureModalRoot();
      if (!rootEl || !stepModal || typeof stepModal.createLifecycle !== 'function') return null;
      modalLifecycle = stepModal.createLifecycle({
        documentRef: documentRef,
        mountRoot: rootEl,
        getOverlayManager: function getOverlayManager() {
          return d.overlayManager
            || (globalRef && globalRef.rendererOverlayManagerController)
            || null;
        },
        inertTargets: function getBackgroundTargets() {
          var appShell = documentRef && documentRef.getElementById('appShell');
          return appShell ? [appShell] : [];
        },
        appendClientLog: appendClientLog,
      });
      return modalLifecycle;
    }

    function applySnapshot(payload) {
      if (disposed || !payload) return state.setup;
      state.setup = mergeSetupPayload(state.setup, payload);
      maybeAutoFinishSetup(computeCanFinish(state.setup));
      try { renderAfterSetupChange(); } catch (error) {
        appendClientLog('WARN', 'setup.render_after_change_failed', { message: errorMessage(error) });
      }
      return state.setup;
    }

    function applyBackendStatus(statusPayload) {
      if (disposed) return state.setup;
      var source = statusPayload && typeof statusPayload === 'object' && !Array.isArray(statusPayload)
        ? statusPayload
        : {};
      var nextSetupState = source.setup_state && typeof source.setup_state === 'object'
        && !Array.isArray(source.setup_state)
        ? source.setup_state
        : null;
      // The sheet reads Jenny's engine state from shell state on each render.
      if (activeScene && typeof activeScene.refresh === 'function') {
        try { activeScene.refresh(); } catch (_error) { /* the scene logs its own failures */ }
      }
      if (!nextSetupState) {
        return state.setup;
      }
      var currentSignature = setupStatusSignature(state.setup.raw);
      var nextSignature = setupStatusSignature(nextSetupState);
      if (state.setup.loaded && nextSignature === currentSignature
        && (source.setup_complete === true) === state.setup.setupComplete) {
        return state.setup;
      }
      refresh().catch(function logRefreshFailure(error) {
        appendClientLog('WARN', 'setup.status_refresh_failed', {
          message: errorMessage(error),
        });
      });
      return state.setup;
    }

    function needsAcknowledgement() {
      return acknowledgementDue(state.setup);
    }

    function maybeStartFirstRunFlow(scenesSettled) {
      if (disposed) return;
      var setup = state.setup;
      if (!setup || setup.loaded !== true) return;
      // A due flow waits for scenes that load on first use instead of logging them missing.
      if (scenesSettled !== true && whenScenesReady && isFirstRunFlowDue(setup)) {
        whenScenesReady(function startOnceScenesSettle() { maybeStartFirstRunFlow(true); });
        return;
      }
      if (sheetOpen()) return;
      if (needsAcknowledgement()) {
        openFirstRunSheet(variantFor(setup));
        return;
      }
      if (firstRunDone(setup)) return;
      // Accepted but never finished (an older flow, or a crash between the two saves): the model choice only;
      // Close counts as "set up later" so it does not reopen on every launch.
      openFirstRunSheet('reopened', '', { closeAsLater: true });
    }

    function sheetOpen() {
      return activeSceneName === SHEET && activeScene !== null;
    }

    // D7 A: an owner who accepted an older text and finished first run sees only the changed text.
    function variantFor(setup) {
      if (!acknowledgementDue(setup)) return 'reopened';
      return String(setup.acknowledgedVersion || '') && firstRunDone(setup) ? 'changed' : 'first';
    }

    async function saveAcceptance() {
      var generation = lifecycleGeneration;
      try {
        var snapshot = await setupService.updateState({ acknowledgedVersion: DISCLOSURE_VERSION, acknowledgedAt: new Date().toISOString(), steps: { acknowledgement: 'done' } });
        if (disposed || generation !== lifecycleGeneration) return;
        applySnapshot(snapshot);
        if (String(state.setup.acknowledgedVersion || '') !== DISCLOSURE_VERSION) {
          throw new Error('Acknowledgement was not persisted.');
        }
      } catch (error) {
        if (!disposed && generation === lifecycleGeneration) appendClientLog('WARN', 'setup.acknowledgement_persist_failed',
          { message: errorMessage(error) });
        throw error;
      }
    }

    // The shell hands over the composer it already holds (dom.chatInput); setup does not look it up itself.
    function focusComposer() {
      var input = dom.chatInput || null;
      if (!input || typeof input.focus !== 'function') return;
      try { input.focus({ preventScroll: true }); } catch (_error) { /* ignore */ }
    }

    async function finishSheet(variant, options) {
      if (variant === 'changed') {
        closeModal();
        return state.setup;
      }
      await finishSetup();
      if (!disposed && options && options.started === true) {
        if (state.ui && state.ui.activeView !== 'chat') setActiveView('chat'); // "Start chatting" opens the chat from Settings too
        focusComposer();
      }
      return state.setup;
    }

    // The sheet's buttons for "Jenny's engine did not start": the same retry, copy and Diagnostics the app uses elsewhere.
    function engineActions() {
      var win = (documentRef && documentRef.defaultView) || globalRef || {};
      return {
        onEngineRetry: function onEngineRetry() {
          var backend = win.jennyShell && win.jennyShell.backend;
          return backend && typeof backend.retryStart === 'function' ? backend.retryStart() : null;
        },
        copyDetails: function copyDetails() {
          var status = state.backend || {};
          var text = ['runtime_phase', 'phase', 'error', 'message', 'detail']
            .filter(function has(key) { return status[key] && typeof status[key] !== 'object'; })
            .map(function line(key) { return key + ': ' + status[key]; }).join('\n');
          var clipboard = win.navigator && win.navigator.clipboard;
          if (!clipboard || typeof clipboard.writeText !== 'function') return null;
          return Promise.resolve(clipboard.writeText(text || 'phase: failed')).then(function copied() {
            showToastMessage(jt('setup.firstRun.detailsCopied', 'Details copied.'));
          });
        },
        openDiagnostics: function openDiagnostics() {
          closeModal();
          setActiveView('logs');
        },
      };
    }

    function openFirstRunSheet(variant, openRoute, flags) {
      if (disposed) return null;
      if (typeof sceneFactories[SHEET] !== 'function') {
        if (!sheetSceneMissingLogged) {
          appendClientLog('ERROR', 'setup.first_run_sheet_missing', {});
          sheetSceneMissingLogged = true;
        }
        return null;
      }
      var route = ROUTE_IDS[openRoute] === true ? openRoute : '';
      if (sheetOpen() && sheetVariant === variant && !route) return activeScene;
      // The first and changed variants stay up until the accept is saved; only the reopened one closes.
      var blocking = variant !== 'reopened';
      var closeIgnoredLogged = false;
      var win = (documentRef && documentRef.defaultView) || globalRef || {};
      var scene = openScene(SHEET, Object.assign(engineActions(), {
        variant: variant,
        openRoute: route,
        commandSandbox: win.jennyShell && win.jennyShell.commandSandbox,
        saveAcceptance: saveAcceptance,
        finish: function finish(options) { return finishSheet(variant, options); },
        // Focus starts on the open row, not on the first enabled footer button.
        initialFocusSelector: variant === 'changed' ? '' : '.first-run-routes [role="radio"][tabindex="0"]',
        closeModal: flags && flags.closeAsLater ? function closeAsLater() { return finishSetup(); } : null,
        onRequestClose: blocking ? function ignoreClose(reason) {
          // Once the accept is saved (a later step failed and shows Retry), Escape is "set up later".
          if (!needsAcknowledgement()) { void finishSheet(variant, { started: false }); return; }
          if (closeIgnoredLogged) return;
          appendClientLog('INFO', 'setup.first_run_close_ignored', { reason: reason }); closeIgnoredLogged = true;
        } : null,
      }));
      if (scene) sheetVariant = variant;
      return scene;
    }

    async function init() {
      if (disposed) return state.setup;
      var generation = lifecycleGeneration;
      try {
        var fetched = await setupService.getState();
        if (disposed || generation !== lifecycleGeneration) return state.setup;
        // An unknown profile is not a fresh install: stay unloaded so the
        // first-run flow waits for the next successful refresh.
        if (!fetched) {
          appendClientLog('WARN', 'setup.init_failed', { message: 'Setup state unavailable.' });
          return state.setup;
        }
        applySnapshot(fetched);
      } catch (error) {
        if (disposed || generation !== lifecycleGeneration) return state.setup;
        appendClientLog('WARN', 'setup.init_failed', { message: errorMessage(error) });
        return state.setup;
      }
      maybeStartFirstRunFlow();
      return state.setup;
    }

    async function refresh() {
      if (disposed) return state.setup;
      var generation = lifecycleGeneration;
      try {
        var fetched = await setupService.getState();
        if (disposed || generation !== lifecycleGeneration) return state.setup;
        if (fetched) {
          var firstLoad = state.setup.loaded !== true;
          applySnapshot(fetched);
          if (firstLoad && state.setup.loaded === true) maybeStartFirstRunFlow();
        }
      } catch (error) {
        if (disposed || generation !== lifecycleGeneration) return state.setup;
        appendClientLog('WARN', 'setup.refresh_failed', {
          message: errorMessage(error),
        });
      }
      return state.setup;
    }

    async function markStep(name, status) {
      if (disposed) return state.setup;
      var generation = lifecycleGeneration;
      var stepKey = snakeStepKey(name);
      var nextStatus = isTerminalStatus(status) || status === 'pending' || status === 'error' ? status : 'done';
      var patch = { steps: {} };
      patch.steps[stepKey] = nextStatus;
      try {
        var snapshot = await setupService.updateState(patch);
        if (disposed || generation !== lifecycleGeneration) return state.setup;
        if (snapshot) applySnapshot(snapshot);
      } catch (error) {
        if (disposed || generation !== lifecycleGeneration) return state.setup;
        showShellErrorToast(
          jt('setup.controller.updateFailedMessage', 'Could not save the setup step. Try again in a moment.'),
          { title: jt('setup.controller.updateFailedTitle', 'Setup Update Failed') }
        );
        appendClientLog('WARN', 'setup.mark_step_failed', {
          step: name,
          status: nextStatus,
          message: errorMessage(error),
        });
        throw error;
      }
      return state.setup;
    }

    async function completeSetup() {
      if (disposed) return state.setup;
      if (completeInFlight) return completeInFlight;
      completeInFlight = (async function runCompleteSetup() {
        var generation = lifecycleGeneration;
        var health = computeHealth(state.setup);
        if (health.state !== 'complete') {
          // The cached snapshot can predate a model that finished loading; a
          // fresh backend probe backfills its step before this refuses.
          await refresh();
          if (disposed || generation !== lifecycleGeneration) return state.setup;
          health = computeHealth(state.setup);
        }
        if (health.state !== 'complete') {
          showShellErrorToast(
            jt('setup.controller.notReadyMessage', 'Configure a model route before finishing setup.'),
            { title: jt('setup.controller.notReadyTitle', 'Setup Not Ready') }
          );
          appendClientLog('INFO', 'setup.complete_blocked', {
            pendingSteps: health.pendingSteps,
            skippedSteps: health.skippedSteps,
            currentReadiness: hasCurrentMinimumReadiness(state.setup),
          });
          return state.setup;
        }
        try {
          var snapshot = await setupService.complete();
          if (disposed || generation !== lifecycleGeneration) return state.setup;
          if (snapshot) applySnapshot(snapshot);
        } catch (error) {
          if (disposed || generation !== lifecycleGeneration) return state.setup;
          showShellErrorToast(
            jt('setup.controller.finishFailedMessage', 'Could not finish setup. Try again in a moment.'),
            { title: jt('setup.controller.finishFailedTitle', 'Setup Finish Failed') }
          );
          appendClientLog('WARN', 'setup.complete_failed', {
            message: errorMessage(error),
          });
          throw error;
        }
        return state.setup;
      })();
      try {
        return await completeInFlight;
      } finally {
        completeInFlight = null;
      }
    }

    // Escape affordance for the step modal (the shell renders no ✕ button):
    // The shared lifecycle arbitrates Escape and focus, while the scene owns
    // the semantic result: Reset onboarding's Cancel, or Close (Help, the reopened sheet).
    var ESCAPE_ACTION_ORDER = ['cancel', 'close'];

    function requestModalClose() {
      var rootEl = activeScene ? ensureModalRoot() : null;
      if (!rootEl) return;
      for (var i = 0; i < ESCAPE_ACTION_ORDER.length; i += 1) {
        var actionId = ESCAPE_ACTION_ORDER[i];
        var button = rootEl.querySelector('[data-step-modal-action="' + actionId + '"], [data-action="' + actionId + '"]');
        if (!button) continue;
        // A cancel request already in flight keeps ownership of the modal.
        // Falling through to Close would dispose its progress subscription
        // before the backend confirms whether the process actually stopped.
        if (button.disabled === true) return;
        if (typeof button.click === 'function') button.click();
        return;
      }
    }

    function disposeActiveScene() {
      cancelPendingOpen();
      if (modalLifecycle) modalLifecycle.close();
      if (activeScene && typeof activeScene.dispose === 'function') {
        try { activeScene.dispose(); } catch (_error) { /* ignore */ }
      }
      activeScene = null;
      activeSceneName = '';
      sheetVariant = '';
      var rootEl = ensureModalRoot();
      if (rootEl) rootEl.replaceChildren();
    }

    function closeModal() {
      disposeActiveScene();
    }

    function openScene(name, overrides) {
      if (name !== SHEET && needsAcknowledgement()) {
        return openFirstRunSheet(variantFor(state.setup));
      }
      var factory = sceneFactories && sceneFactories[name];
      if (typeof factory !== 'function') {
        appendClientLog('WARN', 'setup.unknown_scene', { name: name });
        return null;
      }
      var rootEl = ensureModalRoot();
      if (!rootEl) return null;
      disposeActiveScene();
      joinStartupInert(rootEl);
      var openMemory = typeof d.openMemory === 'function' ? d.openMemory : callbacks.openMemory;
      var sceneDeps = {
        state: state.setup,
        shellState: state,
        windowRef: documentRef && documentRef.defaultView || globalRef,
        setupService: setupService,
        applySnapshot: applySnapshot,
        markStep: markStep,
        closeModal: (overrides && overrides.closeModal) || closeModal,
        reopenFirstRun: reopenFirstRun,
        showToastMessage: showToastMessage,
        showShellErrorToast: showShellErrorToast,
        appendClientLog: appendClientLog,
        persistPreferredModel: persistPreferredModel,
        initialMemoryEnabled: state.features && state.features.memory
          ? state.features.memory.takeNotes !== false
          : true,
        saveMemoryPreference: typeof d.saveMemoryPreference === 'function'
          ? d.saveMemoryPreference
          : function defaultSaveMemoryPreference(enabled) {
            var win = documentRef && documentRef.defaultView || globalRef;
            var bridge = win && win.jennyShell && win.jennyShell.features;
            if (!bridge || typeof bridge.updateSettings !== 'function') return Promise.resolve(null);
            return bridge.updateSettings({ memory: { takeNotes: Boolean(enabled), useInChats: Boolean(enabled) } }).then(function (res) {
              if (res && res.memory && state.features) state.features.memory = res.memory;
              return res;
            });
          },
        // Settings opens behind the sheet's backdrop, so the sheet closes first; nothing is recorded as accepted.
        openMemory: typeof openMemory === 'function' ? function reviewMemory() { closeModal(); return openMemory(); } : null,
      };
      ['variant', 'openRoute', 'commandSandbox', 'saveAcceptance', 'finish', 'onEngineRetry', 'copyDetails', 'openDiagnostics', 'initialMemoryEnabled', 'saveMemoryPreference', 'openMemory'].forEach(function copySheetOverride(key) {
        if (overrides && overrides[key] !== undefined) sceneDeps[key] = overrides[key];
      });
      var scene = factory(sceneDeps);
      if (!scene) {
        return null;
      }
      activeScene = scene;
      activeSceneName = name;
      try {
        if (typeof scene.mount === 'function') {
          scene.mount(rootEl);
        }
      } catch (error) {
        appendClientLog('ERROR', 'setup.scene_mount_failed', {
          name: name,
          message: errorMessage(error),
        });
        disposeActiveScene();
        return null;
      }
      var lifecycle = ensureModalLifecycle();
      if (lifecycle) {
        openWhenCurtainLifts(rootEl, function openLifecycle() {
          lifecycle.open({
            id: 'setup-' + name,
            onRequestClose: (overrides && overrides.onRequestClose) || requestModalClose,
            initialFocusSelector: (overrides && overrides.initialFocusSelector) || undefined,
          });
        });
      }
      return scene;
    }

    function openTile(name) {
      if (Object.prototype.hasOwnProperty.call(TILE_ROUTE, name)) return resumeSetup(TILE_ROUTE[name]);
      return openScene(name);
    }

    // Explicit "Resume setup" / "Set up a model": the sheet over the current view. A due accept opens the
    // first (or changed) variant; otherwise only the model choice, with the asked-for row open.
    function resumeSetup(openRoute) {
      if (needsAcknowledgement()) {
        return openFirstRunSheet(variantFor(state.setup));
      }
      resumeStandDownTicket += 1;
      return openFirstRunSheet('reopened', typeof openRoute === 'string' ? openRoute : '');
    }

    // Reset onboarding reopens first run where the user is.
    function reopenFirstRun() {
      if (disposed) return null;
      disposeActiveScene();
      return openFirstRunSheet(variantFor(state.setup));
    }

    async function finishSetup(_options) {
      if (disposed) return state.setup;
      var generation = lifecycleGeneration;
      try {
        await setupService.updateState({ firstRunCompleted: true });
        if (disposed || generation !== lifecycleGeneration) return state.setup;
      } catch (error) {
        if (disposed || generation !== lifecycleGeneration) return state.setup;
        appendClientLog('WARN', 'setup.first_run_persist_failed', {
          message: errorMessage(error),
        });
        showShellErrorToast(
          jt('setup.controller.finishLaterSaveFailed', "Couldn't save your setup choice. Setup may open again the next time you start Jenny."),
          { title: jt('setup.controller.updateFailedTitle', 'Setup Update Failed') }
        );
      }
      // UIUX-005: setupComplete only becomes true when every REQUIRED step
      // (workspaceRoot + model access) is actually 'done' -- completeSetup()
      // used to fire unconditionally here, which is exactly how a skip-through
      // run used to end up lying about being finished.
      var health = computeHealth(state.setup);
      if (health.state === 'complete') {
        // setupComplete can be derived; completedAt distinguishes persisted backend completion.
        if (!(state.setup.setupComplete === true && state.setup.completedAt)) {
          try {
            await completeSetup();
            if (disposed || generation !== lifecycleGeneration) return state.setup;
            if (state.setup.setupComplete !== true) {
              showToastMessage(jt('setup.controller.incompleteModelMessage', "Setup isn't finished yet — Jenny still can't reach a model. Finish from Settings once the engine is up."));
            }
          } catch (_error) { /* already toasted */ }
        }
      } else {
        try {
          var snapshot = await setupService.updateState({ setupComplete: false });
          if (disposed || generation !== lifecycleGeneration) return state.setup;
          if (snapshot) applySnapshot(snapshot);
        } catch (error) {
          if (disposed || generation !== lifecycleGeneration) return state.setup;
          appendClientLog('WARN', 'setup.finish_incomplete_persist_failed', {
            message: errorMessage(error),
          });
        }
      }
      closeModal();
    }

    function openHelp() {
      return openScene('help');
    }

    function openFactoryReset() {
      return openScene('factoryReset');
    }

    function showFromSettings() {
      return resumeSetup();
    }

    function computeCanFinish(setup) {
      return computeHealth(setup).state === 'complete'
        && hasCurrentMinimumReadiness(setup);
    }

    // The exact condition the auto-finish below acts on: setup is loaded, not
    // already complete, no flow owns the modal root, every step has been
    // reviewed, and the Finish gate is genuinely open.
    function isAutoFinishEligible(canFinish) {
      var setup = state.setup;
      return !disposed
        && !!setup
        && setup.loaded === true
        && setup.setupComplete !== true
        && !sheetOpen()
        && canFinish === true
        && allStepsTerminal(setup.steps);
    }

    // Auto-finish once every step is reviewed and readiness is satisfied;
    // completeSetup revalidates health client-side and defers route readiness to the backend's complete().
    //
    // LATCHED, not debounced. The latch is set before the attempt and cleared
    // only by a snapshot that is no longer eligible, so the echo path
    // completeSetup -> applySnapshot cannot spin: if the persist comes back
    // still incomplete, the state is still eligible, the latch is still set,
    // and no second call is made.
    //
    // DEFERRED by a microtask so a caller that applies a snapshot and THEN
    // opens the flow within one synchronous run wins. Settings' "Run setup
    // again" persists setupComplete:false, applies the snapshot (which lands
    // here) and calls resumeSetup() before the microtask drains -- by then the
    // sheet is open, the re-check fails, and the auto-finish stands down instead of
    // undoing the reset the user just asked for. Resume also advances a ticket, so
    // the same deferred attempt stands down even if the sheet could not open.
    var autoFinishLatched = false;
    var resumeStandDownTicket = 0;

    function maybeAutoFinishSetup(canFinish) {
      if (!isAutoFinishEligible(canFinish)) {
        autoFinishLatched = false;
        return;
      }
      if (autoFinishLatched) return;
      autoFinishLatched = true;
      var ticket = resumeStandDownTicket;
      Promise.resolve()
        .then(function runAutoFinish() {
          if (ticket !== resumeStandDownTicket) {
            autoFinishLatched = false;
            return null;
          }
          if (!isAutoFinishEligible(computeCanFinish(state.setup))) {
            // No attempt was made, so a later eligible render may still try.
            autoFinishLatched = false;
            return null;
          }
          appendClientLog('INFO', 'setup.auto_finish', {
            steps: Object.keys(state.setup.steps || {}).length,
          });
          return completeSetup();
        })
        .catch(function ignoreAutoFinishError() { /* completeSetup already toasted */ });
    }

    var bound = false;
    // Renderer-internal cross-module handshake (same idiom as
    // windowRef.jennyWindowExitPreflight): the Home dashboard widget has no
    // wiring path to this controller instance, so resumeSetup self-registers
    // on a well-known global rather than threading a callback through every
    // composition layer between them.
    function bind() {
      if (bound) return;
      disposed = false;
      // A dispose mid-attempt can leave the latch set; a fresh binding starts
      // from a clean auto-finish slate.
      autoFinishLatched = false;
      if (globalRef) {
        globalRef.jennySetupResume = resumeSetup;
      }
      bound = true;
    }

    function dispose() {
      disposed = true;
      lifecycleGeneration += 1;
      disposeActiveScene();
      if (modalLifecycle) modalLifecycle.dispose();
      modalLifecycle = null;
      if (globalRef && globalRef.jennySetupResume === resumeSetup) {
        globalRef.jennySetupResume = null;
      }
      bound = false;
    }

    return {
      init: init,
      refresh: refresh,
      bind: bind,
      dispose: dispose,
      applySnapshot: applySnapshot,
      applyBackendStatus: applyBackendStatus,
      markStep: markStep,
      completeSetup: completeSetup,
      openScene: openScene,
      openTile: openTile,
      resumeSetup: resumeSetup,
      openHelp: openHelp,
      openFactoryReset: openFactoryReset,
      closeModal: closeModal,
      showFromSettings: showFromSettings,
      // exposed for tests
      __internals: {
        allStepsTerminal: allStepsTerminal,
        mergeSetupPayload: mergeSetupPayload,
        makeDefaultState: makeDefaultState,
        computeHealth: computeHealth,
      },
    };
  }

  return {
    createSetupController: createSetupController,
    isFirstRunFlowDue: isFirstRunFlowDue,
    allStepsTerminal: allStepsTerminal,
    mergeSetupPayload: mergeSetupPayload,
    makeDefaultState: makeDefaultState,
  };
});
