(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      root,
      require('../inventory/number-input'),
      require('./renderer-model-tuning-engine-utils'),
      require('./renderer-model-tuning-rows'),
      require('./renderer-model-tuning-drawer-view'),
      require('./renderer-model-tuning-drawer-apply')
    );
    return;
  }
  root.rendererModelTuningDrawer = factory(root, root.inventoryNumberInput, root.rendererModelTuningEngineUtils, root.rendererModelTuningRows, root.rendererModelTuningDrawerView, root.rendererModelTuningDrawerApply);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root, bundledNumberInput, engineUtils, rows, viewUtils, applyUtils) {
  'use strict';
  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  var GENERATION_PROFILE_BOUNDS = {
    temperature: { min: 0, max: 2 },
    topP: { min: 0, max: 1 },
    topK: { min: 0, max: 200, integer: true },
    minP: { min: 0, max: 1 },
    presencePenalty: { min: -2, max: 2 },
    repetitionPenalty: { min: 0, max: 2 },
    maxOutputTokens: { min: 1, max: 200000, integer: true },
  };
  // The generation-profile fields, in collect order (rows: renderer-model-tuning-rows.js).
  var PROFILE_KEYS = ['temperature', 'topP', 'topK', 'minP', 'repetitionPenalty', 'presencePenalty', 'maxOutputTokens'];
  var SUPPORTED_ENGINES = new Set(['ollama', 'vllm', 'openai-compatible', 'api-provider']);
  // Engine restarts owed by model key ({runtimeChanged, launch}): a reflected
  // engine write on the served model whose restart could not run (a chat was
  // streaming, or its tuning follow-up failed). Per window, so they survive the
  // drawer's close and reopen; each runs on its model's next Apply, and only on
  // the llama-server launch it was owed on.
  var owedRestartsByWindow = new WeakMap();

  function createModelTuningDrawerController(deps) {
    var d = deps || {};
    var shellState = d.state || {};
    var windowRef = d.windowRef || root;
    var documentRef = d.documentRef || windowRef.document;
    var owedRestarts = owedRestartsByWindow.get(windowRef) || new Map();
    owedRestartsByWindow.set(windowRef, owedRestarts);
    var inventory = d.inventory || windowRef.inventory || {};
    var drawerFactory = d.drawerFactory || windowRef.inventoryDrawer;
    var disposed = false;
    var generation = 0;
    var visible = false;
    var rendering = false;
    var returnFocusTarget = null;
    var activeModelId = '';
    var activeDisplayName = '';
    var activeState = null;
    var statusMessage = '';
    var pending = false;
    var boundActionsHost = null;
    var engineSettings = null;
    var localGgufs = null;
    var serverStatus = null;
    var engineView = null;
    var engineDraft = null;
    var engineHints = null;
    var engineTypeHint = '';
    // Row 54: an NInfer row's drawer (context window + MTP through jennyShell.ninfer).
    var apiTuning = rows.api; // an api-provider model's rows
    var ninferModule = root.rendererModelTuningNinfer || (typeof require === 'function' ? require('./renderer-model-tuning-ninfer') : null);
    var ninferSection = null;
    var strataSection = null; // lazy, resolved on open
    var pickFailure = ''; // the status copy a failed pick put up
    var pickingGguf = null; // the drawer generation whose pick (dialog, then probe) is in flight
    var pickingRuntime = null;
    var buildRemedies = null; // row 142: "Use build N" beside a failed restart's status line
    var advancedOpen = null; // Advanced sampling fold: null until the first render decides
    var getStreamingSessionIds = typeof d.getStreamingSessionIds === 'function'
      ? d.getStreamingSessionIds
      : function () { return []; };
    var confirmDialog = d.confirmDialog || null;
    if (!confirmDialog) {
      var confirmDialogFactory = windowRef?.rendererIdeConfirmDialog?.createIdeConfirmDialog;
      var helpOverlayFactory = windowRef?.inventoryHelpOverlay?.createHelpOverlay;
      if (typeof confirmDialogFactory === 'function' && typeof helpOverlayFactory === 'function') {
        confirmDialog = confirmDialogFactory({
          document: documentRef,
          actionButton: inventory.actionButton || windowRef.inventoryActionButton,
          helpOverlayFactory: helpOverlayFactory,
          hostId: 'modelTuningContextRestartConfirmOverlay',
        });
      }
    }
    var drawer = drawerFactory?.createDrawer?.({
      id: 'modelTuningDrawer',
      documentRef: documentRef,
      overlayManager: d.overlayManager || windowRef.rendererOverlayManagerController || null,
      onClose: function () {
        if (!rendering && visible) {
          visible = false;
          generation += 1;
        }
      },
    }) || null;

    const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
      || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

    // The drawer's state, read and written by the view, restart and apply parts (row 236 W2.3).
    var s = {
      get disposed() { return disposed; }, set disposed(value) { disposed = value; },
      get generation() { return generation; }, set generation(value) { generation = value; },
      get visible() { return visible; }, set visible(value) { visible = value; },
      get rendering() { return rendering; }, set rendering(value) { rendering = value; },
      get activeModelId() { return activeModelId; }, set activeModelId(value) { activeModelId = value; },
      get activeDisplayName() { return activeDisplayName; }, set activeDisplayName(value) { activeDisplayName = value; },
      get activeState() { return activeState; }, set activeState(value) { activeState = value; },
      get statusMessage() { return statusMessage; }, set statusMessage(value) { statusMessage = value; },
      get pending() { return pending; }, set pending(value) { pending = value; },
      get boundActionsHost() { return boundActionsHost; }, set boundActionsHost(value) { boundActionsHost = value; },
      get engineSettings() { return engineSettings; }, set engineSettings(value) { engineSettings = value; },
      get localGgufs() { return localGgufs; }, set localGgufs(value) { localGgufs = value; },
      get serverStatus() { return serverStatus; }, set serverStatus(value) { serverStatus = value; },
      get engineView() { return engineView; }, set engineView(value) { engineView = value; },
      get engineDraft() { return engineDraft; }, set engineDraft(value) { engineDraft = value; },
      get engineHints() { return engineHints; }, set engineHints(value) { engineHints = value; },
      get advancedOpen() { return advancedOpen; }, set advancedOpen(value) { advancedOpen = value; },
      get buildRemedies() { return buildRemedies; }, set buildRemedies(value) { buildRemedies = value; },
    };
    var view = viewUtils.createTuningView({
      s: s, inventory: inventory, windowRef: windowRef, apiTuning: apiTuning, bundledNumberInput: bundledNumberInput,
      escapeHtml: escapeHtml, PROFILE_KEYS: PROFILE_KEYS, managedSection: managedSection, engineSectionEnabled: engineSectionEnabled,
      resolveEngineType: resolveEngineType, resolveProfile: resolveProfile, supportsTuning: supportsTuning,
      supportsContextTuning: supportsContextTuning, profileBounds: profileBounds, formatContextLength: formatContextLength,
      engineLabel: engineLabel,
    });
    var buildBodyHtml = view.buildBodyHtml, statusHtml = view.statusHtml, updateDirtyState = view.updateDirtyState;
    var restart = applyUtils.createTuningRestart({
      s: s, shellState: shellState, windowRef: windowRef, root: root, owedRestarts: owedRestarts, confirmDialog: confirmDialog,
      getStreamingSessionIds: getStreamingSessionIds, render: render, paintStatus: paintStatus,
      deriveEngineState: deriveEngineState, resolveEngineType: resolveEngineType,
    });
    var streamingCount = restart.streamingCount, restartManagedServer = restart.restartManagedServer;
    var save = applyUtils.createTuningApply({
      s: s, d: d, windowRef: windowRef, documentRef: documentRef, apiTuning: apiTuning, owedRestarts: owedRestarts,
      PROFILE_KEYS: PROFILE_KEYS, render: render, supportsTuning: supportsTuning, api: api, resolveEngineType: resolveEngineType,
      managedSection: managedSection, deriveEngineState: deriveEngineState, syncContextCustom: syncContextCustom,
      updateDirtyState: updateDirtyState, dirtyFields: view.dirtyFields, contextBounds: view.contextBounds, restart: restart,
    }).save;

    function resolveEngineType() {
      var models = Array.isArray(shellState?.modelList?.data) ? shellState.modelList.data : [];
      var entry = models.find(function (candidate) {
        return String(candidate?.id || candidate?.model || candidate || '').trim() === activeModelId;
      });
      var entryEngine = entry && typeof entry === 'object'
        ? String(entry.engine_type || entry.engineType || '').trim().toLowerCase()
        : '';
      if (entryEngine) return entryEngine;
      var activeModel = String(shellState?.status?.model || shellState?.modelList?.active_model || '').trim();
      var servedEngine = activeModel === activeModelId
        ? String(shellState?.status?.engine || shellState?.status?.engine_type
          || shellState?.modelList?.engine_type || '').trim().toLowerCase()
        : '';
      // Last: the opener's hint (a Local GGUF card that is neither listed nor served).
      return servedEngine || engineTypeHint || apiTuning.engineOf(activeModelId);
    }

    function supportsTuning() {
      var engineType = resolveEngineType();
      return Boolean(engineType) && SUPPORTED_ENGINES.has(engineType);
    }

    // The managed engine's section (NInfer or Strata) that replaces the Engine section for this row, or null.
    function managedSection() { return [ninferSection, strataSection].find(function (section) { return section && section.active(); }) || null; }

    function supportsContextTuning() {
      var engineType = resolveEngineType();
      // NInfer's context window is the runtime's own (--max-context), set in its section.
      return Boolean(engineType) && (engineType === 'ollama' || engineType === 'openai-compatible') && !managedSection();
    }

    function engineSectionEnabled() {
      var engineType = resolveEngineType();
      return shellState?.features?.featureFlags?.llama_server_acceleration === true
        && (engineType === 'ollama' || engineType === 'openai-compatible')
        && Boolean(windowRef?.jennyShell?.engines) && !managedSection();
    }

    function deriveEngineState() {
      engineView = engineUtils.deriveEngineView({
        activeModelId: activeModelId, engineType: resolveEngineType(), shellState: shellState,
        engineSettings: engineSettings, localGgufs: localGgufs, serverStatus: serverStatus, engineHints: engineHints,
      });
      engineDraft = engineView.draft;
      var requestGeneration = generation, requestModelId = activeModelId;
      engineUtils.loadRuntimeAuto(windowRef, activeModelId, engineDraft, function () {
        return disposed || !visible || generation !== requestGeneration || activeModelId !== requestModelId;
      }, function () { engineUtils.paintRuntimeValue(boundActionsHost, engineDraft); });
    }

    function api() {
      return windowRef?.jennyShell?.modelTuning || null;
    }

    function formatContextLength(value) {
      var parsed = Number(value) || 0;
      return parsed ? Math.round(parsed / 1024) + 'K' : jt('models.tuning.modelDefault', 'Model default');
    }

    function resolveProfile() {
      return activeState?.generationProfilesByModel?.[activeModelId] || {};
    }

    function engineLabel(engineType) {
      if (engineType === 'ollama') return 'Ollama';
      if (engineType === 'vllm') return 'vLLM';
      if (engineType === 'openai-compatible') {
        // NInfer or Strata serves this engine when the row says so, or the status snapshot names it as the
        // managed server for this very model; another row keeps its llama-server identity.
        var managed = (activeState?.status || shellState?.diagnosticsSnapshot)?.runtime?.managed_server;
        var section = managedSection();
        var kind = section ? (section === ninferSection ? 'ninfer' : 'strata') : (String(managed?.alias || '') === String(activeModelId || '') ? managed?.kind : '');
        return { ninfer: 'NInfer', strata: 'Strata' }[kind] || 'llama-server';
      }
      return engineType || jt('models.tuning.engineUnknown', 'engine unknown');
    }

    function profileBounds(field) {
      return rows.resolveProfileBounds(GENERATION_PROFILE_BOUNDS[field], activeState?.generationProfileBounds?.[field]);
    }






    function paintStatus() {
      var status = visible && !disposed && boundActionsHost?.querySelector?.('.model-tuning-drawer-status');
      if (status) status.innerHTML = statusHtml();
    }

    function recheckEngine() {
      statusMessage = resolveEngineType()
        ? ''
        : jt('models.tuning.engineStillUnverified', "Still can't verify the engine. Refresh the model list and try again.");
      render();
    }




    // Custom… shows the token field (seeded with the saved size); a preset hides it.
    function syncContextCustom(host, seed) {
      var select = host?.querySelector?.('#modelTuningContextLength');
      var wrap = host?.querySelector?.('[data-model-tuning-context-custom]');
      if (!select || !wrap) return;
      var custom = select.value === rows.CUSTOM_CONTEXT;
      var input = wrap.querySelector('input');
      if (custom && seed && input && !input.value) input.value = String(activeState?.contextLengthByModel?.[activeModelId] || '');
      wrap.hidden = !custom;
      if (custom && seed) input?.focus?.();
    }

    function revertField(event) {
      buildRemedies?.handleClick(event?.target); // row 142: the "Use build N" buttons share this host click
      var key = event?.target?.closest?.('[data-model-tuning-revert]')?.dataset?.modelTuningRevert;
      var input = key && boundActionsHost?.querySelector?.('[data-model-tuning-field="' + key + '"]');
      if (!input || input.disabled || pending) return;
      input.value = '';
      input.focus?.();
      updateDirtyState(boundActionsHost);
    }

    // Back to the saved settings: every draft (fields, engine, NInfer or Strata) is rebuilt.
    function discardDraft() {
      // Never mid-apply: discarding the managed engine's draft then would leave a change that undoes the apply.
      if (pending || managedSection()?.busy()) return;
      if (engineView) deriveEngineState();
      managedSection()?.discard?.();
      statusMessage = '';
      render();
    }

    function handleTuningChange(event) {
      // The NInfer and Strata context selects keep their own draft and Apply; they are no generic tuning field.
      if (managedSection()?.onChange(event)) { render(); return; }
      if (event?.type === 'change' && event.target?.id === 'modelTuningContextLength') syncContextCustom(boundActionsHost, true);
      updateDirtyState(boundActionsHost);
    }

    function applyManaged() { void managedSection()?.apply(function () { if (visible && !disposed) render(); }); }

    function handleEngineChange(event) {
      var id = event?.detail?.id;
      if (!engineDraft) return;
      if (id === 'modelTuningSlots') {
        engineDraft.slots = Number(event.detail.value) || 1;
        updateDirtyState(boundActionsHost);
        return;
      }
      if (id === 'modelTuningKvCacheType') {
        engineDraft.kvCacheType = String(event.detail.value || 'q8_0');
        updateDirtyState(boundActionsHost);
        return;
      }
      if (id !== 'modelTuningEngine') return;
      engineDraft.engine = event.detail.value;
      engineUtils.syncEngineRows(boundActionsHost, engineView, engineDraft, {
        pending: pending, serverStatus: serverStatus, activeState: activeState,
        activeModelId: activeModelId, formatContextLength: formatContextLength,
      });
      var status = boundActionsHost?.querySelector?.('[data-model-tuning-engine] [data-model-tuning-section-status]');
      if (status) status.textContent = engineUtils.engineStatusText(engineView, engineDraft, serverStatus);
      updateDirtyState(boundActionsHost);
    }

    // Slots and memory format belong to the Strata section; every other segmented control is the Engine's.
    function handleSegmentedChange(event) {
      if (strataSection?.active() && strataSection.onSegment(event)) updateDirtyState(boundActionsHost); else handleEngineChange(event);
    }

    function handleMtpChange(event) {
      if (managedSection()?.onToggle(event)) { render(); return; }
      if (!engineDraft) return;
      if (event?.detail?.id === 'modelTuningSkipFitCap') {
        engineDraft.skipFitCap = Boolean(event.detail.checked);
        updateDirtyState(boundActionsHost);
        return;
      }
      if (event?.detail?.id !== 'modelTuningMtp') return;
      engineDraft.mtp = Boolean(event.detail.checked);
      updateDirtyState(boundActionsHost);
    }

    // Picker failures patch the status line in place: render() rebuilds the
    // inputs and would drop unapplied edits. The next successful pick (or Use
    // bundled) clears that copy, never a line a pending Apply or restart took.
    function showStatusInPlace(message) {
      statusMessage = message;
      pickFailure = message;
      var status = boundActionsHost?.querySelector?.('.model-tuning-drawer-status');
      if (status) status.textContent = message;
      else render();
    }

    function clearPickFailure() {
      if (pickFailure && !pending && statusMessage === pickFailure) showStatusInPlace('');
      pickFailure = '';
    }

    // One pick at a time per picker and drawer session: the dialog is modal, but
    // its probe can take seconds. A reopened drawer picks afresh (the old result is stale).
    async function chooseGguf() {
      if (pickingGguf === generation) return;
      var operationGeneration = pickingGguf = generation, operationModelId = activeModelId;
      try {
        var result = await windowRef.jennyShell.llamaServer.chooseGguf({
          defaultPath: engineUtils.pickerDefaultDir(engineView, engineDraft),
        });
        if (disposed || generation !== operationGeneration || activeModelId !== operationModelId) return;
        if (result && result.ok === false) return showStatusInPlace(engineUtils.pickerFailureText(result));
        if (!result?.path) return;
        engineUtils.applyPickedGguf(engineView, engineDraft, result);
        clearPickFailure();
        var code = boundActionsHost?.querySelector?.('[data-model-tuning-gguf]');
        if (code) { code.textContent = engineUtils.modelPathName(result.path); code.title = result.path; }
        var note = boundActionsHost?.querySelector?.('[data-model-tuning-row="mtp"] [data-model-tuning-note]');
        if (note) note.textContent = engineUtils.engineNote(engineView);
        var group = boundActionsHost?.querySelector?.('[data-inv-segmented="modelTuningEngine"]');
        var option = group?.querySelector?.('[data-value="llama-server"]');
        option?.removeAttribute?.('disabled'); option?.removeAttribute?.('aria-disabled');
        // The pick is the intent to run with llama-server: select() dispatches inv-segmented-change -> handleEngineChange (dirty state included).
        (inventory.segmentedControl || windowRef.inventorySegmentedControl)?.select?.(group, 'llama-server');
      } catch (_error) {
        if (!disposed && visible && generation === operationGeneration && activeModelId === operationModelId) {
          showStatusInPlace(jt('models.tuning.filePickerFailed', 'Could not open the file picker.'));
        }
      } finally {
        if (pickingGguf === operationGeneration) pickingGguf = null;
      }
    }

    // The build row, patched in place from the draft (no re-render: unapplied
    // inputs survive). Hiding a focused "Use bundled" hands focus to Choose….
    function syncRuntimeRow() {
      clearPickFailure();
      engineUtils.paintRuntimeValue(boundActionsHost, engineDraft);
      var useBundled = boundActionsHost?.querySelector?.('[data-action="use-bundled-llama-server"]');
      if (useBundled) {
        if (!engineDraft.runtimePath && documentRef?.activeElement === useBundled) {
          boundActionsHost.querySelector('[data-action="choose-llama-server-runtime"]')?.focus?.();
        }
        useBundled.hidden = !engineDraft.runtimePath;
      }
      updateDirtyState(boundActionsHost);
    }

    // Mirrors chooseGguf: the pick only edits the draft; Apply is the commit.
    async function chooseRuntime() {
      if (pickingRuntime === generation) return;
      var operationGeneration = pickingRuntime = generation, operationModelId = activeModelId;
      try {
        var result = await windowRef.jennyShell.llamaServer.chooseRuntime({
          defaultPath: engineUtils.runtimePickerDefaultDir(engineDraft),
        });
        if (disposed || generation !== operationGeneration || activeModelId !== operationModelId) return;
        if (result && result.ok === false) return showStatusInPlace(engineUtils.runtimePickerFailureText(result));
        if (engineUtils.applyPickedRuntime(engineView, engineDraft, result)) syncRuntimeRow();
      } catch (_error) {
        if (!disposed && visible && generation === operationGeneration && activeModelId === operationModelId) {
          showStatusInPlace(jt('models.tuning.filePickerFailed', 'Could not open the file picker.'));
        }
      } finally {
        if (pickingRuntime === operationGeneration) pickingRuntime = null;
      }
    }

    function useBundledRuntime() {
      if (!engineDraft) return;
      engineDraft.runtimePath = '';
      engineDraft.runtimeBuild = 0;
      syncRuntimeRow();
    }

    function bindDrawerActions() {
      var host = documentRef?.getElementById?.('modelTuningDrawer');
      var segmented = inventory.segmentedControl || windowRef.inventorySegmentedControl;
      var toggleModule = inventory.toggleSwitch || windowRef.inventoryToggleSwitch;
      segmented?.initSegmentedHandlers?.(documentRef);
      toggleModule?.initToggleHandlers?.(documentRef);
      if (host && boundActionsHost !== host) {
        boundActionsHost = host;
        host.addEventListener('input', handleTuningChange);
        host.addEventListener('change', handleTuningChange);
        host.addEventListener('inv-segmented-change', handleSegmentedChange);
        host.addEventListener('inv-toggle-change', handleMtpChange);
        host.addEventListener('click', revertField);
      }
      // Load-bearing: the number-input primitive does not emit a disabled
      // attribute, so the numeric fields are only disabled here.
      var controlsDisabled = pending || !resolveEngineType();
      host?.querySelectorAll?.('.model-tuning-drawer-grid input:not([data-model-tuning-locked]), .model-tuning-drawer-grid select:not([data-model-tuning-locked])').forEach(function (control) {
        control.disabled = controlsDisabled;
      });
      host?.querySelector?.('[data-action="save-model-tuning"]')?.addEventListener('click', save);
      host?.querySelector?.('[data-action="reset-model-tuning"]')?.addEventListener('click', reset);
      host?.querySelector?.('[data-action="discard-model-tuning"]')?.addEventListener('click', discardDraft);
      host?.querySelector?.('[data-action="recheck-model-tuning-engine"]')?.addEventListener('click', recheckEngine);
      host?.querySelector?.('[data-action="choose-model-gguf"]')?.addEventListener('click', chooseGguf);
      host?.querySelector?.('[data-action="choose-llama-server-runtime"]')?.addEventListener('click', chooseRuntime);
      host?.querySelector?.('[data-action="use-bundled-llama-server"]')?.addEventListener('click', useBundledRuntime);
      host?.querySelector?.('[data-action="apply-ninfer-tuning"], [data-action="apply-strata-tuning"]')?.addEventListener('click', applyManaged);
      (root.rendererModelTuningCompanions || (typeof require === 'function' ? require('./renderer-model-tuning-companions') : null))
        ?.mount?.(host, { tag: activeModelId, modelPath: engineView?.effectiveModelPath, serving: Boolean(engineView?.serving), restart: function () { return restartManagedServer('engine'); } });
      engineUtils.extraArgs()?.mount(host, { windowRef: windowRef, tag: activeModelId, view: engineView, draft: engineDraft, pending: pending, onChange: function () { updateDirtyState(host); } });
      updateDirtyState(host);
    }

    function render() {
      if (!drawer || disposed || !visible) return false;
      rendering = true;
      try {
        // innerHTML re-renders close a <details>: carry its state over.
        var fold = documentRef?.getElementById?.('modelTuningDrawer')?.querySelector?.('[data-model-tuning-fold]');
        if (fold && advancedOpen != null) advancedOpen = fold.open;
        var opened = drawer.open({
          title: jt('models.tuning.tuneModel', 'Tune {model}', { model: activeDisplayName || activeModelId }),
          bodyHtml: buildBodyHtml(),
          restoreFocusTo: returnFocusTarget,
        });
        var heading = documentRef?.getElementById?.('modelTuningDrawer')?.querySelector?.('.inv-drawer-header h2');
        heading?.setAttribute?.('data-tooltip', activeDisplayName || activeModelId);
        bindDrawerActions();
        return opened;
      } finally {
        rendering = false;
      }
    }


    // Every render rebuilds the fields from the saved state. An Apply refused
















    // Reset clears the fields into a draft (the engine choice stays); Apply commits it.
    function reset() {
      var host = boundActionsHost;
      host?.querySelectorAll?.('.model-tuning-drawer-grid [data-model-tuning-field]').forEach(function (control) {
        if (control.closest('[data-model-tuning-engine], [data-model-tuning-ninfer], [data-model-tuning-strata]')) return;
        control.value = '';
      });
      syncContextCustom(host, false);
      updateDirtyState(host);
    }

    async function open(modelId, restoreFocusTo, options) {
      var normalizedModelId = String(modelId || '').trim();
      if (!normalizedModelId || disposed) return false;
      if (!visible) {
        returnFocusTarget = restoreFocusTo || documentRef?.activeElement || null;
      }
      visible = true;
      var requestGeneration = ++generation;
      activeModelId = normalizedModelId;
      activeDisplayName = String(options?.displayName || normalizedModelId).trim() || normalizedModelId;
      engineSettings = null; localGgufs = null; serverStatus = null; engineView = null; engineDraft = null;
      engineHints = options?.engines || null; // the library card's merged engine facts, when opened from a card
      engineTypeHint = String(options?.engineTypeHint || '').trim().toLowerCase(); // per open(): resolveEngineType's last resort
      advancedOpen = null; activeState = null; // the fold decides from this model's loaded profile
      var sectionDeps = { windowRef: windowRef, escapeHtml: escapeHtml, confirmDialog: confirmDialog, getStreamingCount: function () { return streamingCount(); } };
      if (!ninferSection && typeof ninferModule?.createNinferTuningSection === 'function') ninferSection = ninferModule.createNinferTuningSection(sectionDeps);
      if (!strataSection) try { strataSection = (root.rendererModelTuningStrata || (typeof require === 'function' ? require('./renderer-model-tuning-strata') : null))?.createStrataTuningSection?.(sectionDeps) || null; } catch (_e) { /* lazy */ }
      statusMessage = jt('models.tuning.loadingProfile', 'Loading model profile…');
      render();
      var requests = [Promise.resolve().then(function () { return api()?.getState?.(); })];
      if (ninferSection) requests.push(ninferSection.open(options?.ninfer || null));
      if (strataSection) requests.push(strataSection.open(options?.strata || null));
      if (engineSectionEnabled()) requests.push(
        Promise.resolve().then(function () { return windowRef.jennyShell.engines.getSettings(); }),
        Promise.resolve().then(function () { return windowRef.jennyShell.llamaServer?.listLocalGgufs?.(); }),
        Promise.resolve().then(function () { return windowRef.jennyShell.llamaServer?.getStatus?.(); })
      );
      var results = await Promise.allSettled(requests);
      if (disposed || requestGeneration !== generation) return false;
      activeState = results[0].status === 'fulfilled' && results[0].value && typeof results[0].value === 'object' ? results[0].value : {};
      statusMessage = results[0].status === 'rejected' ? jt('models.tuning.profileUnavailable', 'Model profile is unavailable.') : '';
      // The managed sections' reads (when present) sit right after the profile; the engine reads follow them.
      var engineResults = results.slice(1 + [ninferSection, strataSection].filter(Boolean).length);
      if (engineResults.length) {
        engineSettings = engineResults[0].status === 'fulfilled' ? engineResults[0].value : null;
        localGgufs = engineResults[1].status === 'fulfilled' ? engineResults[1].value : null;
        serverStatus = engineResults[2].status === 'fulfilled' ? engineResults[2].value : null;
        deriveEngineState();
      }
      return render();
    }

    function close() {
      if (!visible) return;
      visible = false;
      generation += 1;
      ninferSection?.close(); strataSection?.close();
      buildRemedies?.clear(); drawer?.close?.();
    }

    function dispose() {
      disposed = true;
      visible = false;
      generation += 1;
      boundActionsHost?.removeEventListener?.('input', handleTuningChange);
      boundActionsHost?.removeEventListener?.('change', handleTuningChange);
      boundActionsHost?.removeEventListener?.('inv-segmented-change', handleSegmentedChange);
      boundActionsHost?.removeEventListener?.('inv-toggle-change', handleMtpChange);
      boundActionsHost?.removeEventListener?.('click', revertField);
      boundActionsHost = null;
      confirmDialog?.dispose?.(); buildRemedies?.dispose();
      drawer?.dispose?.();
      returnFocusTarget = null;
    }

    return { open: open, close: close, dispose: dispose };
  }

  return { createModelTuningDrawerController: createModelTuningDrawerController };
});
