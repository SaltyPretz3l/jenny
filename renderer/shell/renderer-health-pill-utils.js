(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'));
    return;
  }
  root.rendererHealthPillUtils = factory(root.stringUtils);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const POPOVER_OPEN_REFRESH_MS = 4000;
  const RECENT_LOG_LIMIT = 25;
  const DEFAULT_REFRESH_OPTIONS = Object.freeze({ recentLogLimit: RECENT_LOG_LIMIT, includeHarness: false }); // nothing the popover shows comes from the harness

  const normString = stringUtils.normalizeString;
  // The model named in the control and the popover's engine block (row 194); the markup module loads first.
  const engineUi = globalThis.rendererHealthPillGpu || require('./renderer-health-pill-gpu');
  // Row 210 C4: the popover is a fixed set of regions patched in place (focus, selection and an open fold survive).
  const popoverPatch = globalThis.rendererHealthPillPopoverPatch || require('./renderer-health-pill-popover-patch');

  function resolveLifecycleTone(state) {
    switch (normString(state).toLowerCase()) {
      case 'ready': return { tone: 'success', label: jt('healthPill.ready', 'Ready') };
      case 'sidecar_spawned': return { tone: 'pending', label: jt('healthPill.startingEngine', 'Starting engine') };
      case 'model_acquiring':
      case 'acquiring': return { tone: 'pending', label: jt('healthPill.downloadingModel', 'Downloading model') };
      case 'model_loading':
      case 'loading': return { tone: 'pending', label: jt('healthPill.loadingModel', 'Loading model') };
      case 'model_unavailable':
      case 'unavailable': return { tone: 'danger', label: jt('healthPill.modelFailed', 'Model failed') };
      case 'starting': return { tone: 'pending', label: jt('healthPill.starting', 'Starting') };
      case 'retrying': return { tone: 'pending', label: jt('healthPill.retrying', 'Retrying') };
      case 'stopping': return { tone: 'warning', label: jt('healthPill.stopping', 'Stopping') };
      case 'error': return { tone: 'danger', label: jt('healthPill.error', 'Error') };
      case 'stopped': return { tone: 'muted', label: jt('healthPill.offline', 'Offline') };
      default: return { tone: 'muted', label: jt('healthPill.unknown', 'Unknown') };
    }
  }

  const ELAPSED_TICK_MS = 1000;
  // m:ss for the model-load clock ("0:14", "1:15"): the popover's "Last time"
  // clock, one formatter (the markup module loads first).
  const formatElapsed = resolveMarkupHelpers({}).formatLoadClock;

  // The start the backend stamps on each initialization, else the moment
  // this pill first saw the load.
  function resolveLoadStart(acquisition, now, loadingSinceMs) {
    const stamped = Date.parse(acquisition && acquisition.started_at);
    if (Number.isFinite(stamped) && stamped <= now) return stamped;
    return Number(loadingSinceMs) > 0 ? Number(loadingSinceMs) : now;
  }

  function combineHealthSignal(snapshot, deps) {
    const lifecycle = snapshot && snapshot.runtime && snapshot.runtime.lifecycle
      ? snapshot.runtime.lifecycle
      : null;
    const modelState = normString(lifecycle && lifecycle.model_state).toLowerCase();
    const lifecycleState = modelState && modelState !== 'unloaded' ? modelState : normString(lifecycle && lifecycle.state).toLowerCase();
    const lifecycleTone = resolveLifecycleTone(lifecycleState);

    let derivedTone = null;
    let derivedSummary = '';
    if (deps.deriveRuntimeHealthState && lifecycle) {
      try {
        const derived = deps.deriveRuntimeHealthState(snapshot || {});
        if (derived && typeof derived === 'object') {
          derivedTone = normString(derived.tone) || null;
          derivedSummary = normString(derived.summary);
        }
      } catch (_error) {
        derivedTone = null;
      }
    }

    let tone = lifecycleTone.tone;
    let label = lifecycleTone.label;
    let summary = '';
    if (derivedTone === 'danger') {
      tone = 'danger';
      label = jt('titlebar.runtimeHealth.blocked', 'Blocked');
      summary = derivedSummary;
    } else if (derivedTone === 'warning' && tone !== 'danger') {
      tone = 'warning';
      label = jt('titlebar.runtimeHealth.degraded', 'Degraded');
      summary = derivedSummary;
    }

    const acquisition = lifecycle && lifecycle.model_acquisition;
    // A load names its model and carries a live clock; the accessible name
    // (statusLabel) stays still so it never re-announces every second.
    const loading = tone === 'pending' && (lifecycleState === 'model_loading' || lifecycleState === 'loading');
    let statusLabel = '';
    let clock = '';
    if (loading) {
      const now = Number.isFinite(deps.now) ? deps.now : Date.now();
      const model = normString((acquisition && acquisition.requested_model) || (lifecycle && lifecycle.requested_model));
      statusLabel = model ? jt('shell.progress.loadingNamedModel', 'Loading {model}', { model }) : label;
      clock = ' · ' + formatElapsed(now - resolveLoadStart(acquisition, now, deps.loadingSinceMs));
      label = statusLabel + clock;
    }
    const acquisitionPercent = Number(acquisition && acquisition.percent);
    if (
      (lifecycleState === 'model_acquiring' || lifecycleState === 'acquiring')
      && acquisition
      && normString(acquisition.stage) === 'acquiring'
      && Number.isFinite(acquisitionPercent)
      && acquisitionPercent > 0
    ) {
      label += ' · ' + Math.round(Math.max(0, Math.min(100, acquisitionPercent))) + '%';
    }

    return { tone, label, clock, summary, lifecycle, segments: [], loading, statusLabel, lifecycleState, plain: label === lifecycleTone.label || loading };
  }

  function resolveMarkupHelpers(deps) {
    if (deps.markupHelpers && typeof deps.markupHelpers === 'object') {
      return deps.markupHelpers;
    }
    if (typeof globalThis !== 'undefined' && globalThis.rendererHealthPillMarkupUtils) {
      return globalThis.rendererHealthPillMarkupUtils;
    }
    if (typeof require === 'function') {
      try { return require('./renderer-health-pill-markup-utils'); } catch (_error) { /* not available */ }
    }
    return null;
  }

  /* Linux packaging decision 2 (NEXT_STEPS.md): the AppImage runtime adds
   * --no-sandbox where unprivileged user namespaces are restricted, and the
   * main process records that in jenny_status.runtime.chromium_sandbox. The
   * renderer paints model output, so the first snapshot that reports the OS
   * sandbox off raises one sticky warning per profile; "Do not show again"
   * persists in storage. No toast or storage dependency -> no notice. */
  const SANDBOX_NOTICE_DISMISSED_KEY = 'jenny.chromiumSandboxNotice.dismissed';

  // localStorage on an opaque origin throws on access (JSDOM about:blank), so
  // tests inject a storage and production falls back to the window's, guarded.
  function resolveNoticeStorage(injected, windowRef) {
    if (injected && typeof injected.getItem === 'function' && typeof injected.setItem === 'function') {
      return injected;
    }
    try {
      const storage = windowRef ? windowRef.localStorage : null;
      return storage && typeof storage.getItem === 'function' ? storage : null;
    } catch (_error) {
      return null;
    }
  }

  function readSandboxFacet(snapshot) {
    const facet = snapshot && snapshot.runtime ? snapshot.runtime.chromium_sandbox : null;
    return facet && typeof facet === 'object' && !Array.isArray(facet) ? facet : null;
  }

  function sandboxNoticeMessage(facet) {
    if (facet.package_kind === 'appimage') {
      return jt('titlebar.sandboxNotice.appImage', 'Jenny is running without the Chromium OS sandbox: this system restricts unprivileged user namespaces, so the AppImage launcher disabled it. Install the .deb package for full sandboxing.');
    }
    return jt('titlebar.sandboxNotice.noSandboxFlag', 'Jenny is running without the Chromium OS sandbox because it was launched with --no-sandbox. Remove that flag to restore it.');
  }

  function createHealthPillController(deps) {
    const dependencies = deps || {};
    const windowRef = dependencies.window || (typeof window !== 'undefined' ? window : null);
    const documentRef = dependencies.document
      || (windowRef && windowRef.document)
      || (typeof document !== 'undefined' ? document : null);
    const slot = dependencies.slot || (documentRef && documentRef.getElementById('workbenchHealthPillSlot'));
    const deriveRuntimeHealthState = dependencies.deriveRuntimeHealthState
      || (windowRef && windowRef.rendererRuntimeHealthUtils
        ? windowRef.rendererRuntimeHealthUtils.deriveRuntimeHealthState
        : null);
    const markup = resolveMarkupHelpers(dependencies);
    const buildPillMarkup = markup && typeof markup.buildPillMarkup === 'function'
      ? markup.buildPillMarkup
      : function fallbackPillMarkup() { return ''; };
    const positionPopover = markup && typeof markup.positionPopover === 'function'
      ? markup.positionPopover
      : function noopPositionPopover() {};
    const ID_PILL_BUTTON = (markup && markup.ID_PILL_BUTTON) || 'workbenchHealthPillButton';
    /* EH-W10: flag-gated intake route (error-center only — the pill's own
     * tone/summary stays the visible surface). Null when routing is off. */
    const reportError = typeof dependencies.reportError === 'function'
      ? dependencies.reportError
      : null;
    const showToastMessage = typeof dependencies.showToastMessage === 'function'
      ? dependencies.showToastMessage
      : function noopShowToastMessage() {};
    /* EH-W11: optional error-center store. Absent store -> the pill
     * renders exactly as before (no badge, no Recent errors section). */
    const errorCenterStore = dependencies.errorCenterStore
      && typeof dependencies.errorCenterStore.list === 'function'
      ? dependencies.errorCenterStore
      : null;
    const noticeStorage = resolveNoticeStorage(dependencies.storage, windowRef);
    const now = typeof dependencies.now === 'function' ? dependencies.now : () => Date.now();
    /* Row 59 cp6: GPU-memory evidence (renderer-health-pill-gpu.js). Null without the performance bridge. */
    const gpuFeed = globalThis.rendererHealthPillGpu?.createGpuFeed({ window: windowRef, showToastMessage, openPopover: () => { if (!state.open) openPopover(); }, onChange: () => onGpuChange() }) || null;
    let unsubscribeErrorCenter = null;
    let unsubscribeUnattendedPause = null;
    let unsubscribeReminderFired = null;
    let unsubscribeReminderOpen = null;
    /* The popover's reads and actions (default model, card name, load, unload, retry, restart). */
    const engineFacts = engineUi.createEngineFacts({
      window: windowRef,
      now,
      onChange: () => { if (!state.disposed && state.open) refreshPopoverContent(); },
      toast: (message) => { if (!state.disposed) showToastMessage(message, { tone: 'warning' }); },
      refresh: () => { if (!state.disposed) void refresh({ silent: true }); },
      fetchSeq: () => state.fetchSeq,
      retryBackendStart: typeof dependencies.retryBackendStart === 'function' ? dependencies.retryBackendStart : null,
    });

    const state = {
      snapshot: null,
      toneLabel: { tone: 'muted', label: jt('healthPill.unknown', 'Unknown'), summary: '' },
      error: '',
      open: false,
      pollTimer: null,
      disposed: false,
      inFlight: false,
      queuedRefresh: null,
      recoveryPolls: 0,
      lastFetchAt: 0,
      lastPillSig: '',
      lastPopoverSig: '',
      consecutiveFailures: 0,
      runModeFacet: { runMode: 'ask', pauseState: 'none' },
      unattendedPause: null,
      sandboxNoticeShown: false,
      loadingSince: 0,
      elapsedTimer: null,
      systemStats: null,
      fetchSeq: 0, // status reads started, so a busy action ends only on a read begun after its call settled
    };
    let unsubscribeStats = null;

    let popoverNode = null;
    let pillButton = null;
    const patcher = popoverPatch.createPopoverPatcher({ document: documentRef, window: windowRef });

    function computeSignal() {
      const signal = combineHealthSignal(state.snapshot, {
        deriveRuntimeHealthState, now: now(), loadingSinceMs: state.loadingSince,
      });
      state.loadingSince = signal.loading ? (state.loadingSince || now()) : 0;
      return engineUi.nameSignal(gpuFeed ? gpuFeed.adjustSignal(signal) : signal, state.snapshot);
    }

    function onGpuChange() {
      if (state.disposed) return;
      if (state.snapshot && !state.error) state.toneLabel = computeSignal();
      renderPill();
      if (state.open) refreshPopoverContent();
    }

    function cancelElapsedTick() {
      if (state.elapsedTimer && windowRef) windowRef.clearTimeout(state.elapsedTimer);
      state.elapsedTimer = null;
    }

    // Visibility-gated 1 s clock for "Loading {model} · m:ss". It rewrites
    // the label text in place, so the button and its focus are never rebuilt.
    function scheduleElapsedTick() {
      cancelElapsedTick();
      if (state.disposed || !windowRef || !state.toneLabel.loading || documentRef?.visibilityState === 'hidden') return;
      state.elapsedTimer = windowRef.setTimeout(function elapsedTick() {
        state.elapsedTimer = null;
        if (state.disposed || !state.toneLabel.loading) return;
        state.toneLabel = computeSignal();
        const labelNode = pillButton && pillButton.querySelector('.workbench-health-pill-label');
        const clockNode = labelNode && labelNode.querySelector('.workbench-health-pill-clock');
        const nameNode = labelNode && labelNode.querySelector('.workbench-health-pill-name');
        const shown = String(state.toneLabel.words || state.toneLabel.label || '');
        if (clockNode && nameNode && state.toneLabel.clock && shown.endsWith(state.toneLabel.clock)) {
          // The name ellipsizes and the clock stays whole: each keeps its own box (gate 2026-12-12).
          nameNode.textContent = shown.slice(0, shown.length - state.toneLabel.clock.length);
          clockNode.textContent = state.toneLabel.clock;
          state.lastPillSig = buildPillSignature();
        } else if (labelNode) {
          labelNode.textContent = state.toneLabel.words || state.toneLabel.label;
          state.lastPillSig = buildPillSignature();
        } else renderPill();
        if (state.open) refreshPopoverContent(); // the badge's clock is one text node the patch rewrites in place
        scheduleElapsedTick();
      }, ELAPSED_TICK_MS);
    }

    function getUnseenErrorCount() {
      return errorCenterStore ? errorCenterStore.getUnseenCount() : 0;
    }

    function getRecentErrors() {
      return errorCenterStore ? errorCenterStore.list().slice(0, 5) : [];
    }

    function getRuntimeNames() {
      const runtime = state.snapshot && state.snapshot.runtime;
      return {
        engine: markup && typeof markup.engineLabelForRuntime === 'function'
          ? markup.engineLabelForRuntime(runtime || null) : normString(runtime && runtime.engine),
        model: normString(runtime && runtime.model),
      };
    }

    function buildPillSignature() {
      const names = getRuntimeNames();
      return state.toneLabel.tone + '|' + state.toneLabel.label + '|' + (state.toneLabel.statusLabel || '') + '|' + (state.toneLabel.words || '') + '|'
        + (state.toneLabel.segments?.[0]?.label || '') + '|' + getUnseenErrorCount()
        + '|' + state.runModeFacet.runMode + '|' + state.runModeFacet.pauseState
        + '|' + names.engine + '|' + names.model;
    }

    // The title-bar read-out is shown when its group is visible (the header
    // owns it; Settings > Appearance persists the choice).
    function isTitlebarLoadShown() {
      const metricList = documentRef && documentRef.getElementById('metricList');
      return Boolean(metricList) && metricList.hidden !== true;
    }

    function buildPopoverExtras() {
      return {
        recentErrors: getRecentErrors(),
        runMode: state.runModeFacet.runMode,
        pauseState: state.runModeFacet.pauseState,
        systemStats: state.systemStats,
        titlebarLoad: isTitlebarLoadShown(),
        gpuSection: gpuFeed ? gpuFeed.sectionHtml() : '',
        engine: engineUi.describeEngine({ signal: state.toneLabel, snapshot: state.snapshot, reading: state.systemStats, facts: engineFacts.facts() }),
        busy: engineFacts.pending(), recentLogLimit: RECENT_LOG_LIMIT,
      };
    }

    function statsSignature() {
      const stats = state.systemStats;
      if (!stats) return '';
      const gpu = stats.gpuMemory || {};
      const usage = markup.adapterUsageMb(gpu);
      // Processor, memory and GPU load show only in an open "Technical details" (or the generic facts): a closed fold skips them.
      const fold = popoverNode && popoverNode.querySelector('.workbench-health-popover-tech');
      const load = fold && !fold.open ? [] : [Math.round(stats.cpuPercent), Math.round(stats.ramPercent), gpu.utilAvailable, Math.round(gpu.utilPercent)];
      return [gpu.available, Math.round(usage.usedMb / 102.4), usage.totalMb, Boolean(fold && fold.open)].concat(load).join(':');
    }

    function buildPopoverSignature() {
      const lifecycle = state.snapshot && state.snapshot.runtime && state.snapshot.runtime.lifecycle;
      const runtime = state.snapshot && state.snapshot.runtime;
      const logs = state.snapshot && state.snapshot.logs;
      const slow = state.snapshot && state.snapshot.slow_operations;
      const server = runtime && (runtime.managed_server || runtime.llama_server);
      return [
        state.error,
        state.toneLabel.tone, state.toneLabel.label, state.toneLabel.summary,
        state.runModeFacet.runMode, state.runModeFacet.pauseState,
        lifecycle && lifecycle.state, lifecycle && lifecycle.phase, lifecycle && lifecycle.detail,
        lifecycle && lifecycle.pid, lifecycle && lifecycle.startup_ms,
        lifecycle && lifecycle.model_state,
        lifecycle && lifecycle.model_acquisition && lifecycle.model_acquisition.requested_model,
        lifecycle && lifecycle.model_acquisition && lifecycle.model_acquisition.stage,
        lifecycle && lifecycle.model_acquisition && lifecycle.model_acquisition.percent,
        lifecycle && lifecycle.model_acquisition && lifecycle.model_acquisition.completed_bytes,
        lifecycle && lifecycle.model_acquisition && lifecycle.model_acquisition.total_bytes,
        lifecycle && lifecycle.model_acquisition && lifecycle.model_acquisition.status,
        runtime && runtime.engine, runtime && runtime.model, runtime && runtime.model_loaded,
        runtime && runtime.local_runtime && runtime.local_runtime.model && [runtime.local_runtime.model.residency, runtime.local_runtime.model.configured].join(':'),
        server && server.state, server && server.alias, server && server.port, server && server.runtime_label,
        server && server.acceleration_mode, server && server.last_error, server && server.kind,
        server && server.stopped_by, server && server.watchdog_watts,
        logs && logs.available && Array.isArray(logs.recent_issues) ? logs.recent_issues.length : 0,
        slow && slow.available && Array.isArray(slow.items) ? slow.items.length : 0,
        statsSignature(), isTitlebarLoadShown(), gpuFeed ? gpuFeed.signature() : '', engineFacts.signature(), state.toneLabel.words,
        getRecentErrors().map(function entrySig(entry) {
          return entry.key + ':' + entry.code + ':' + entry.at + ':' + entry.seen;
        }).join(','),
      ].join('|');
    }

    function getDiagnosticsApi() {
      if (!windowRef) return null;
      const shell = windowRef.jennyShell;
      if (!shell || !shell.diagnostics) return null;
      const fn = shell.diagnostics.getJennyStatus;
      return typeof fn === 'function' ? fn.bind(shell.diagnostics) : null;
    }

    function renderPill() {
      if (!slot) return;
      const sig = buildPillSignature();
      if (sig === state.lastPillSig && pillButton) {
        pillButton.setAttribute('aria-expanded', state.open ? 'true' : 'false');
        return;
      }
      const restorePillFocus = pillButton && documentRef && documentRef.activeElement === pillButton;
      // The Auto chip is rebuilt with the pill: keep keyboard focus on it too.
      const restoreChipFocus = Boolean(documentRef && documentRef.activeElement
        && documentRef.activeElement.classList && documentRef.activeElement.classList.contains('workbench-health-pill-mode')
        && slot.contains(documentRef.activeElement));
      state.lastPillSig = sig;
      const names = getRuntimeNames();
      slot.innerHTML = buildPillMarkup(state.toneLabel, {
        unseenErrorCount: getUnseenErrorCount(),
        runMode: state.runModeFacet.runMode,
        pauseState: state.runModeFacet.pauseState,
        engine: names.engine,
        model: names.model,
      });
      const modeChip = slot.querySelector('.workbench-health-pill-mode');
      modeChip?.addEventListener('click', handleRunModeChipClick);
      if (restoreChipFocus && modeChip) modeChip.focus();
      pillButton = slot.querySelector('#' + ID_PILL_BUTTON);
      if (pillButton) {
        pillButton.addEventListener('click', handlePillClick);
        pillButton.setAttribute('aria-expanded', state.open ? 'true' : 'false');
        if (restorePillFocus) pillButton.focus();
      }
    }

    function ensurePopoverNode() {
      if (popoverNode || !documentRef || !documentRef.body) return popoverNode;
      const view = markup.buildPopoverRegions(state, state.snapshot, buildPopoverExtras());
      const wrapper = documentRef.createElement('div');
      wrapper.innerHTML = popoverPatch.buildPopoverShell(view);
      popoverNode = wrapper.firstElementChild;
      documentRef.body.appendChild(popoverNode);
      patcher.mount(popoverNode, view);
      popoverNode.addEventListener('click', handlePopoverClick);
      popoverNode.addEventListener('inv-toggle-change', handlePopoverSwitch);
      popoverNode.addEventListener('toggle', refreshPopoverContent, true); // an opened fold shows the current load
      return popoverNode;
    }

    // Each change patches only the regions whose markup moved; the patcher holds a pressed region and a closed fold.
    function refreshPopoverContent() {
      if (!popoverNode || !documentRef) return;
      const sig = buildPopoverSignature();
      if (sig === state.lastPopoverSig) return; // open, resize and scroll position it; a patch moves it only when it changed
      state.lastPopoverSig = sig;
      patcher.patch(popoverNode, markup.buildPopoverRegions(state, state.snapshot, buildPopoverExtras()));
      if (state.open) positionPopover(pillButton, popoverNode);
    }

    function handlePillClick(event) {
      event.preventDefault();
      event.stopPropagation();
      if (state.open) {
        closePopover();
      } else {
        openPopover();
      }
    }

    /* The Auto chip opens the run-mode setting: the composer's run-mode
     * switcher in the chat view, focused. */
    function handleRunModeChipClick(event) {
      event.preventDefault();
      event.stopPropagation();
      if (state.open) closePopover();
      invokeNavigation('chat', null);
      const focusSwitcher = function focusRunModeSwitcher() {
        if (!documentRef) return;
        // The focused pane (the pane controller stamps data-pane-focused);
        // pane 0 addresses its slot by id, a second pane by data-chat-node.
        const pane = documentRef.querySelector('.chat-pane[data-pane-focused="true"]') || documentRef;
        // A compact composer keeps the switcher inside a closed settings
        // group: open it through its own pill first so the target is visible.
        const composer = pane.querySelector('.composer[data-toolbar-compact]');
        if (composer && !composer.hasAttribute('data-settings-open')) {
          composer.querySelector('.composer-settings-summary')?.click?.();
        }
        // In priority order, one query each: a selector list would return the
        // first match in document order, i.e. the unpressed segment.
        const slot = pane.querySelector('#composerRunModeSlot, [data-chat-node="composerRunModeSlot"]');
        const target = slot?.querySelector('[aria-pressed="true"]')
          || slot?.querySelector('[data-inv-chip="composer-run-mode"]')
          || pane.querySelector('#composerRunModeChip')
          || slot?.querySelector('button');
        if (target && typeof target.focus === 'function') target.focus();
      };
      if (windowRef && typeof windowRef.setTimeout === 'function') windowRef.setTimeout(focusSwitcher, 0);
      else focusSwitcher();
    }

    // Machine load for the facts, only while the popover is open.
    function applyStats(payload) {
      if (state.disposed || !state.open || !payload || typeof payload !== 'object') return; // a late read after close is dropped
      state.systemStats = payload;
      if (state.open) refreshPopoverContent();
    }

    // A stats watcher (system.setStatsWatch): main ticks at 2 s only while one is on screen. Best effort.
    function sendStatsWatch(watched) {
      try { Promise.resolve(windowRef?.jennyShell?.system?.setStatsWatch?.({ source: 'popover', watched })).catch(function ignoreWatchFailure() {}); } catch (_error) { /* best effort */ }
    }
    function subscribeStats() {
      const system = windowRef && windowRef.jennyShell && windowRef.jennyShell.system;
      if (!system || unsubscribeStats) return;
      sendStatsWatch(true);
      try { unsubscribeStats = typeof system.onStats === 'function' ? system.onStats(applyStats) : null; } catch (_error) { unsubscribeStats = null; }
      if (typeof unsubscribeStats !== 'function') unsubscribeStats = null;
      const read = typeof system.refreshStats === 'function' ? system.refreshStats : system.getStats; // the card is not read while idle: force one now
      if (typeof read === 'function') Promise.resolve().then(() => read.call(system)).then(applyStats, function ignoreStatsFailure() {});
    }

    function unsubscribeStatsFeed() {
      if (unsubscribeStats) sendStatsWatch(false);
      try { unsubscribeStats?.(); } catch (_error) { /* best effort */ }
      unsubscribeStats = null;
    }

    function handlePopoverClick(event) {
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      const actionButton = target.closest('[data-health-pill-action]');
      if (!actionButton) return;
      const action = actionButton.getAttribute('data-health-pill-action');
      if (action === 'hide-gpu-warning') { if (gpuFeed) void gpuFeed.dismiss(); return; }
      if (action === 'clear-errors') {
        /* EH-W11: clear the error center and keep the popover open —
         * the section omits itself on the re-render. */
        if (errorCenterStore) errorCenterStore.clear();
        return;
      }
      if (engineFacts.run(action)) return; // an engine action keeps the popover open, its button busy
      if (action === 'open-runtime-health') {
        dependencies.setActiveDiagnosticsTab?.('overview');
        invokeNavigation('logs', null);
      } else if (action === 'open-models') {
        invokeNavigation('settings', 'models');
      } else if (action === 'open-logs') {
        invokeNavigation('logs', null);
      }
      closePopover();
    }

    // The title-bar switch (the inventory's document handler flips it). Settings owns the appearance record and commits
    // it, possibly later (a lazy Settings page replays the request). The switch region is re-drawn from the read-out at
    // the next refresh, so a request Settings never applied does not leave the switch on.
    function handlePopoverSwitch(event) {
      if (!event.detail || event.detail.id !== 'health-titlebar-load' || !windowRef || typeof windowRef.CustomEvent !== 'function') return;
      documentRef.dispatchEvent(new windowRef.CustomEvent('jenny:titlebar-load-toggle', { detail: { enabled: event.detail.checked === true } }));
      patcher.invalidate('pref');
      state.lastPopoverSig = '';
    }

    function invokeNavigation(view, settingsSection) {
      const setActiveView = typeof dependencies.setActiveView === 'function'
        ? dependencies.setActiveView
        : null;
      const setActiveSettingsSection = typeof dependencies.setActiveSettingsSection === 'function'
        ? dependencies.setActiveSettingsSection
        : null;
      if (settingsSection && setActiveSettingsSection) {
        try { setActiveSettingsSection(settingsSection); } catch (_error) { /* noop */ }
      }
      if (setActiveView) {
        try { setActiveView(view); } catch (_error) { /* noop */ }
      }
    }

    function handleDocumentClickAway(event) {
      if (!state.open) return;
      const target = event.target;
      if (!target) return;
      if (popoverNode && popoverNode.contains(target)) return;
      if (pillButton && pillButton.contains(target)) return;
      closePopover();
    }

    function handleEscape(event) {
      if (state.open && (event.key === 'Escape' || event.keyCode === 27)) {
        closePopover();
        if (pillButton && typeof pillButton.focus === 'function') {
          pillButton.focus();
        }
      }
    }

    function handleViewportChange() {
      if (!state.open) return;
      positionPopover(pillButton, popoverNode);
    }

    function openPopover() {
      ensurePopoverNode();
      if (!popoverNode) return;
      state.open = true;
      if (pillButton) pillButton.setAttribute('aria-expanded', 'true');
      popoverNode.setAttribute('data-open', 'true');
      positionPopover(pillButton, popoverNode);
      popoverNode.focus();
      schedulePoll();
      if (documentRef) {
        documentRef.addEventListener('click', handleDocumentClickAway, true);
        documentRef.addEventListener('keydown', handleEscape);
      }
      if (windowRef) {
        windowRef.addEventListener('resize', handleViewportChange);
        windowRef.addEventListener('scroll', handleViewportChange, true);
      }
      /* EH-W11: opening the popover acknowledges the error badge. */
      if (errorCenterStore) errorCenterStore.markSeen();
      subscribeStats();
      void engineFacts.load();
      refresh({ silent: false });
    }

    function closePopover() {
      state.open = false;
      state.systemStats = null;
      engineFacts.drop();
      unsubscribeStatsFeed();
      if (pillButton) pillButton.setAttribute('aria-expanded', 'false');
      if (popoverNode) popoverNode.setAttribute('data-open', 'false');
      schedulePoll();
      if (documentRef) {
        documentRef.removeEventListener('click', handleDocumentClickAway, true);
        documentRef.removeEventListener('keydown', handleEscape);
      }
      if (windowRef) {
        windowRef.removeEventListener('resize', handleViewportChange);
        windowRef.removeEventListener('scroll', handleViewportChange, true);
      }
    }

    function needsReconciliation() {
      const lifecycle = state.snapshot && state.snapshot.runtime && state.snapshot.runtime.lifecycle;
      const modelState = normString(lifecycle && lifecycle.model_state).toLowerCase();
      const lifecycleState = modelState && modelState !== 'unloaded' ? modelState : normString(lifecycle && lifecycle.state).toLowerCase();
      const signal = resolveLifecycleTone(lifecycleState);
      return Boolean(state.error) || signal.tone === 'pending' || lifecycleState === 'stopping'
        || (signal.tone === 'muted' && lifecycleState !== 'stopped');
    }

    function schedulePoll() {
      cancelPoll();
      if (state.disposed || state.inFlight || !windowRef || documentRef?.visibilityState === 'hidden') return;
      if (!state.open && (!needsReconciliation() || (!state.error && state.lifecycleDriven === true))) {
        state.recoveryPolls = 0;
        return;
      }
      // Closed-pill recovery backs off to 30s; stable closed pills do not poll.
      const delay = state.open ? POPOVER_OPEN_REFRESH_MS
        : Math.min(30000, POPOVER_OPEN_REFRESH_MS * (2 ** state.recoveryPolls));
      state.pollTimer = windowRef.setTimeout(function pollTick() {
        state.pollTimer = null;
        if (state.disposed || documentRef?.visibilityState === 'hidden') return;
        if (!state.open) state.recoveryPolls = Math.min(3, state.recoveryPolls + 1);
        refresh({ silent: true });
      }, delay);
    }

    function handleVisibilityChange() {
      if (state.disposed) return;
      cancelPoll();
      cancelElapsedTick();
      if (documentRef?.visibilityState === 'hidden') return;
      state.recoveryPolls = 0;
      refresh({ silent: true });
    }

    function cancelPoll() {
      if (state.pollTimer && windowRef) {
        windowRef.clearTimeout(state.pollTimer);
      }
      state.pollTimer = null;
    }

    function announceSandboxNoticeOnce(snapshot) {
      if (state.sandboxNoticeShown || !showToastMessage) return;
      const facet = readSandboxFacet(snapshot);
      if (!facet || facet.packaged !== true || facet.sandboxed !== false) return;
      let dismissed;
      try {
        dismissed = Boolean(noticeStorage && noticeStorage.getItem(SANDBOX_NOTICE_DISMISSED_KEY) === '1');
      } catch (_error) {
        dismissed = false;
      }
      if (dismissed) return;
      state.sandboxNoticeShown = true;
      showToastMessage(sandboxNoticeMessage(facet), {
        title: jt('titlebar.sandboxNotice.title', 'Chromium sandbox is off'),
        tone: 'warning',
        sticky: true,
        dedupeKey: 'chromium-sandbox-notice',
        actions: [{
          id: 'chromium_sandbox_notice_dismiss',
          label: jt('titlebar.sandboxNotice.dismiss', 'Do not show again'),
          onClick: () => {
            try {
              if (noticeStorage) noticeStorage.setItem(SANDBOX_NOTICE_DISMISSED_KEY, '1');
            } catch (_error) {
              /* storage unavailable: the notice simply returns next launch */
            }
          },
        }],
      });
    }

    async function refresh(options) {
      if (state.disposed) return null;
      const silent = options && options.silent === true;
      if (state.inFlight) {
        // Preserve one trailing refresh; an explicit request wins over silent ones.
        state.queuedRefresh = { silent: silent && (!state.queuedRefresh || state.queuedRefresh.silent) };
        return state.snapshot;
      }
      cancelPoll();
      const fetchFn = getDiagnosticsApi();
      if (!fetchFn) {
        /* A missing bridge is a failure episode like a throwing fetch: it
         * counts toward degradation and reports once, so a torn-down preload
         * cannot leave a stale green dot or swallow the next real error. */
        state.consecutiveFailures += 1;
        const hadBridgeError = Boolean(state.error);
        state.error = jt('diagnostics.unavailable', 'jennyShell.diagnostics unavailable');
        if (!hadBridgeError && reportError) {
          reportError({ message: state.error, dedupeKey: 'health-poll:status' }, { origin: 'health-poll' });
        }
        if (state.consecutiveFailures >= 2) {
          state.toneLabel = { tone: 'muted', label: jt('healthPill.unknown', 'Unknown'), summary: state.error };
        }
        renderPill();
        if (state.open) refreshPopoverContent();
        schedulePoll();
        return null;
      }
      state.inFlight = true;
      try {
        const seq = ++state.fetchSeq;
        const snapshot = await fetchFn(DEFAULT_REFRESH_OPTIONS);
        if (state.disposed) return null;
        state.snapshot = snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)
          ? snapshot
          : null;
        state.toneLabel = computeSignal();
        state.consecutiveFailures = 0;
        state.error = '';
        state.lastFetchAt = Date.now();
        engineFacts.noteSnapshot(state.snapshot, seq);
        announceSandboxNoticeOnce(state.snapshot);
        renderPill();
        if (state.open) refreshPopoverContent();
        scheduleElapsedTick();
        return state.snapshot;
      } catch (error) {
        if (state.disposed) return null;
        state.consecutiveFailures += 1;
        const hadError = Boolean(state.error);
        state.error = (error && error.message) || String(error || jt('healthPill.statusRequestFailed', 'status request failed'));
        /* Report once per failure episode (resets when a refresh succeeds)
         * so the open-popover poll cannot stack error-center records. */
        if (!hadError && reportError) {
          reportError({ message: state.error, dedupeKey: 'health-poll:status' }, { origin: 'health-poll' });
        }
        if (state.consecutiveFailures >= 2) {
          state.toneLabel = { tone: 'muted', label: jt('healthPill.unknown', 'Unknown'), summary: state.error };
          renderPill();
        } else if (!silent) {
          state.toneLabel = { tone: 'danger', label: jt('healthPill.error', 'Error'), summary: state.error };
          renderPill();
        }
        if (state.open) refreshPopoverContent();
        return null;
      } finally {
        state.inFlight = false;
        const queued = state.queuedRefresh;
        state.queuedRefresh = null;
        if (!state.disposed && queued) await refresh(queued);
        else schedulePoll();
      }
    }

    function refreshRunModeFacet() {
      if (state.disposed) return false;
      let runMode = 'ask';
      try {
        const currentRunMode = globalThis.rendererRunModeControl?.currentRunMode;
        const value = typeof currentRunMode === 'function' ? currentRunMode() : 'ask';
        if (value === 'auto' || value === 'plan') runMode = value;
      } catch (_error) {
        runMode = 'ask';
      }
      if (state.runModeFacet.runMode === runMode) return false;
      state.runModeFacet.runMode = runMode;
      renderPill();
      if (state.open) refreshPopoverContent();
      return true;
    }

    function setRunModePauseState(value) {
      if (state.disposed) return false;
      const pauseState = value === 'requested' || value === 'paused' ? value : 'none';
      if (state.runModeFacet.pauseState === pauseState) return false;
      state.runModeFacet.pauseState = pauseState;
      renderPill();
      if (state.open) refreshPopoverContent();
      return true;
    }

    function handleUnattendedPause(payload) {
      if (state.disposed || payload?.state !== 'requested') return;
      const streamId = String(payload.stream_id || '');
      state.unattendedPause = {
        streamId,
        sessionId: String(payload.session_id || ''),
      };
      setRunModePauseState('requested');
      refreshRunModeFacet();
      const minutes = Math.max(1, Math.round(Number(payload.threshold_minutes) || 0));
      try {
        showToastMessage(jt(
          'safety.unattendedPause.toast',
          'You were away for about {minutes} minutes, so Auto run is pausing: Jenny will ask before its next step, or stop safely if there is nothing left to ask. If nobody answers within 10 minutes the turn stops.',
          { minutes }
        ), {
          tone: 'warning',
          source: 'safety.unattended_guard',
          dedupeKey: 'safety:unattended-pause:' + streamId,
        });
      } catch (_error) { /* toast presentation must not break the safety listener */ }
    }

    function handleReminderFired(payload) {
      if (state.disposed) return;
      const reminderId = String(payload?.id || '').trim();
      const label = String(payload?.label || '').trim() || jt('reminders.toast.title', 'Reminder');
      const prompt = String(payload?.prompt || '').trim()
        || jt('reminders.toast.due', 'This reminder is due.');
      try {
        showToastMessage(prompt, {
          title: label,
          tone: 'info',
          sticky: true,
          source: 'reminders.notifier',
          dedupeKey: 'reminders:fired:' + reminderId,
          actions: [{
            id: 'reminder_snooze_10',
            label: jt('reminders.toast.snooze10', 'Snooze 10 min'),
            kind: 'secondary',
            onClick: async () => {
              const snooze = windowRef?.jennyShell?.reminders?.snooze;
              if (typeof snooze !== 'function') {
                throw new Error(jt('reminders.toast.snoozeUnavailable', 'Reminder snooze is unavailable.'));
              }
              await snooze.call(windowRef.jennyShell.reminders, reminderId, 10);
              showToastMessage(
                jt('reminders.toast.snoozed', 'Snoozed 10 min while Jenny stays open'),
                {
                  tone: 'success',
                  source: 'reminders.notifier',
                  dedupeKey: 'reminders:snoozed:' + reminderId,
                }
              );
            },
          }],
        });
      } catch (_error) { /* toast presentation must not break the reminder listener */ }
    }

    function handleReminderOpen() {
      if (!state.disposed) invokeNavigation('home', null);
    }

    function observeStreamPayload(payload) {
      if (!state.unattendedPause) return;
      try {
        const events = Array.isArray(payload?.events) ? payload.events : [payload];
        for (const event of events) {
          if (!event || typeof event !== 'object') continue;
          const eventPayload = event.payload && typeof event.payload === 'object' ? event.payload : event;
          const streamId = String(event.streamId || payload?.streamId || '');
          if (streamId !== state.unattendedPause.streamId) continue;
          const type = String(event.type || eventPayload.type || (event.eventKind === 'reset' ? 'stream_reset' : ''));
          if (type === 'tool_approval_needed'
            || (type === 'tool_result' && eventPayload.errorCode === 'CMP-TOOL-0046')) {
            setRunModePauseState('paused');
          } else if (type === 'complete' || type === 'error'
            // The card now waits by itself: this stream ends here, and the answer resumes the turn on a new one.
            || (type === 'tool_approval_withdrawn' && eventPayload.reason === 'runtime_pause')
            || (type === 'stream_reset' && eventPayload.reason !== 'tool_continuation')) {
            setRunModePauseState('none');
            state.unattendedPause = null;
            refreshRunModeFacet();
            return;
          }
        }
      } catch (_error) { /* observer is an optional presentation tap */ }
    }

    function dispose() {
      if (state.disposed) return;
      state.disposed = true;
      state.queuedRefresh = null;
      cancelElapsedTick();
      closePopover();
      if (gpuFeed) gpuFeed.dispose();
      if (documentRef) documentRef.removeEventListener('visibilitychange', handleVisibilityChange);
      if (typeof unsubscribeUnattendedPause === 'function') {
        try { unsubscribeUnattendedPause(); } catch (_error) { /* optional bridge cleanup */ }
        unsubscribeUnattendedPause = null;
      }
      for (const unsubscribe of [unsubscribeReminderFired, unsubscribeReminderOpen]) {
        try { unsubscribe?.(); } catch (_error) { /* optional bridge cleanup */ }
      }
      unsubscribeReminderFired = null;
      unsubscribeReminderOpen = null;
      if (unsubscribeErrorCenter) {
        unsubscribeErrorCenter();
        unsubscribeErrorCenter = null;
      }
      unsubscribeStatsFeed();
      patcher.dispose();
      if (popoverNode) {
        popoverNode.removeEventListener('click', handlePopoverClick);
        popoverNode.removeEventListener('inv-toggle-change', handlePopoverSwitch);
        popoverNode.removeEventListener('toggle', refreshPopoverContent, true);
        if (popoverNode.parentNode) {
          popoverNode.parentNode.removeChild(popoverNode);
        }
        popoverNode = null;
      }
      if (pillButton) {
        pillButton.removeEventListener('click', handlePillClick);
        pillButton = null;
      }
      if (slot) slot.replaceChildren();
      if (globalThis.rendererHealthPillController === controller) {
        delete globalThis.rendererHealthPillController;
      }
    }

    if (errorCenterStore && typeof errorCenterStore.subscribe === 'function') {
      unsubscribeErrorCenter = errorCenterStore.subscribe(function onErrorCenterChange() {
        if (state.disposed) return;
        renderPill();
        if (state.open) refreshPopoverContent();
      });
    }

    if (documentRef) documentRef.addEventListener('visibilitychange', handleVisibilityChange);

    function syncFromBackendStatus(backendStatus) {
      if (state.disposed) return false;
      const merged = engineUi.mergeBackendStatusSnapshot?.(state.snapshot, backendStatus);
      if (!merged) return false;
      state.lifecycleDriven = true;
      state.snapshot = merged.snapshot;
      state.toneLabel = computeSignal();
      announceSandboxNoticeOnce(state.snapshot);
      renderPill();
      if (state.open) refreshPopoverContent();
      scheduleElapsedTick();
      if (state.open || merged.isFailure) void refresh({ silent: true }).catch(() => null);
      return true;
    }

    const controller = {
      refresh,
      syncFromBackendStatus,
      refreshRunModeFacet,
      setRunModePauseState,
      observeStreamPayload,
      dispose,
      isPopoverOpen: function isPopoverOpen() { return state.open === true; },
      getState: function getState() {
        return {
          tone: state.toneLabel.tone,
          label: state.toneLabel.label,
          summary: state.toneLabel.summary,
          error: state.error,
        };
      },
    };
    const subscribeUnattendedPause = windowRef?.jennyShell?.safety?.onUnattendedPause;
    if (typeof subscribeUnattendedPause === 'function') {
      try {
        const unsubscribe = subscribeUnattendedPause.call(
          windowRef.jennyShell.safety,
          handleUnattendedPause
        );
        if (typeof unsubscribe === 'function') unsubscribeUnattendedPause = unsubscribe;
      } catch (_error) { /* optional bridge */ }
    }
    const remindersApi = windowRef?.jennyShell?.reminders;
    if (typeof remindersApi?.onFired === 'function') {
      try {
        const unsubscribe = remindersApi.onFired(handleReminderFired);
        if (typeof unsubscribe === 'function') unsubscribeReminderFired = unsubscribe;
      } catch (_error) { /* optional bridge */ }
    }
    if (typeof remindersApi?.onOpen === 'function') {
      try {
        const unsubscribe = remindersApi.onOpen(handleReminderOpen);
        if (typeof unsubscribe === 'function') unsubscribeReminderOpen = unsubscribe;
      } catch (_error) { /* optional bridge */ }
    }
    globalThis.rendererHealthPillController = controller;
    if (gpuFeed) gpuFeed.start();
    renderPill();
    refreshRunModeFacet();
    return controller;
  }

  return {
    createHealthPillController,
    RECENT_LOG_LIMIT,
    resolveLifecycleTone,
    combineHealthSignal,
    formatElapsed,
  };
});
