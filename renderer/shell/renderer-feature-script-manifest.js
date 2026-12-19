/* Ordered renderer/features/ scripts that load on first use of their surface (row 236 W1.2), one list per
 * group, each in the order index.html loaded it before the move; plus the single-flight loader for them.
 * renderer/app/renderer-app-shell-services-composition.js owns the loader and decides when each group loads:
 * - `setup`: the first-run sheet, its three rows, Help and Reset onboarding. Loaded at boot only while the
 *   first-run sheet is due, otherwise on the first Setup open. scene-utils.js, ollama-daemon-view.js and
 *   renderer-setup-controller.js stay in index.html: boot scripts read them (Settings, Diagnostics, the
 *   controller's construction and its every-launch state.setup hydration).
 * - `dashboard`: the Home dashboard. Loaded on the first Home render. The calendar core Chat draws from, the
 *   Scratchpad actions, markdown, capture and pinned tabs, and the away digest stay in index.html.
 * - `surfaceEffects`: the background effects, their shared runtime and the Settings preview. Loaded when an effect
 *   other than None first activates (renderer/app.js) or the preview first renders. The manager, layout and input
 *   router stay in index.html.
 * - `modelTuning`: the Tune drawer. Loaded on its first open (renderer-app-shell-bindings.js). Its rows and engine
 *   helpers stay in index.html: Settings, the model library and the context table read them.
 * sharedLoader(windowRef) hands every caller outside the composition one loader per window. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererFeatureScriptManifest = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const entries = (list) => Object.freeze(list.map((entry) => Object.freeze(entry)));
  const setup = entries([
    ['renderer/features/setup-scenes/scene-help.js', 'rendererSetupSceneHelp'],
    ['renderer/features/setup-scenes/scene-factory-reset.js', 'rendererSetupSceneFactoryReset'],
    ['renderer/features/setup-scenes/first-run-model-ranking.js', 'rendererFirstRunModelRanking'],
    ['renderer/features/setup-scenes/ollama-setup-model.js', 'rendererOllamaSetupModel'],
    ['renderer/features/setup-scenes/first-run-route-ollama.js', 'rendererFirstRunRouteOllama'],
    ['renderer/features/setup-scenes/first-run-route-builtin-helpers.js', 'rendererFirstRunRouteBuiltinHelpers'],
    ['renderer/features/setup-scenes/first-run-route-builtin.js', 'rendererFirstRunRouteBuiltin'],
    ['renderer/features/setup-scenes/first-run-route-server.js', 'rendererFirstRunRouteServer'],
    ['renderer/features/setup-scenes/first-run-sandbox-row.js', 'rendererFirstRunSandboxRow'],
    ['renderer/features/setup-scenes/scene-first-run-sheet.js', 'rendererSetupSceneFirstRunSheet'],
  ]);
  const dashboard = entries([
    ['renderer/features/renderer-dashboard-registry.js', 'rendererDashboardRegistry'],
    ['renderer/features/renderer-dashboard-calendar-form.js', 'rendererDashboardCalendarForm'],
    ['renderer/features/renderer-dashboard-calendar-month.js', 'rendererDashboardCalendarMonth'],
    ['renderer/features/renderer-dashboard-calendar-toolbar.js', 'rendererDashboardCalendarToolbar'],
    ['renderer/features/renderer-dashboard-calendar-rail.js', 'rendererDashboardCalendarRail'],
    ['renderer/features/renderer-dashboard-calendar.js', 'rendererDashboardCalendar'],
    ['renderer/features/renderer-dashboard-scratchpad-menu.js', 'rendererDashboardScratchpadMenu'],
    ['renderer/features/renderer-dashboard-widgets-scratchpad-markup.js', 'rendererDashboardWidgetsScratchpadMarkup'],
    ['renderer/features/renderer-dashboard-widgets-scratchpad-status.js', 'rendererDashboardWidgetsScratchpadStatus'],
    ['renderer/features/renderer-dashboard-widgets-scratchpad-menus.js', 'rendererDashboardWidgetsScratchpadMenus'],
    ['renderer/features/renderer-dashboard-widgets-scratchpad-events.js', 'rendererDashboardWidgetsScratchpadEvents'],
    ['renderer/features/renderer-dashboard-widgets-scratchpad.js', 'rendererDashboardWidgetsScratchpad'],
    ['renderer/features/renderer-dashboard-loops.js', 'rendererDashboardLoops'],
    ['renderer/features/renderer-dashboard-widget-usage-stats.js', 'rendererDashboardWidgetUsageStats'],
    ['renderer/features/renderer-dashboard-daybook.js', 'rendererDashboardDaybook'],
    ['renderer/features/renderer-dashboard-page-menu.js', 'rendererDashboardPageMenu'],
    ['renderer/features/renderer-dashboard-manager-state.js', 'rendererDashboardManagerState'],
    ['renderer/features/renderer-dashboard-manager-chat.js', 'rendererDashboardManagerChat'],
    ['renderer/features/renderer-dashboard-manager-layout.js', 'rendererDashboardManagerLayout'],
    ['renderer/features/renderer-dashboard-manager-widgets.js', 'rendererDashboardManagerWidgets'],
    ['renderer/features/renderer-dashboard-manager.js', 'rendererDashboardUtils'],
  ]);
  const surfaceEffects = entries([
    ['renderer/shell/renderer-surface-effect-runtime.js', 'rendererSurfaceEffectRuntime'],
    ['renderer/shell/renderer-reactive-grid-core.js', 'rendererReactiveGridCore'],
    ['renderer/shell/renderer-reactive-grid-utils.js', 'rendererReactiveGridUtils'],
    ['renderer/shell/renderer-playlist-scroll-core.js', 'rendererPlaylistScrollCore'],
    ['renderer/shell/renderer-playlist-scroll-utils.js', 'rendererPlaylistScrollUtils'],
    ['renderer/shell/renderer-atomic-burst-core.js', 'rendererAtomicBurstCore'],
    ['renderer/shell/renderer-atomic-burst-utils.js', 'rendererAtomicBurstUtils'],
    ['renderer/shell/renderer-circuit-trace-core.js', 'rendererCircuitTraceCore'],
    ['renderer/shell/renderer-circuit-trace-layout.js', 'rendererCircuitTraceLayout'],
    ['renderer/shell/renderer-circuit-trace-board.js', 'rendererCircuitTraceBoard'],
    ['renderer/shell/renderer-circuit-trace-gestures.js', 'rendererCircuitTraceGestures'],
    ['renderer/shell/renderer-circuit-trace-utils.js', 'rendererCircuitTraceUtils'],
    ['renderer/shell/renderer-context-weave-core.js', 'rendererContextWeaveCore'],
    ['renderer/shell/renderer-context-weave-utils.js', 'rendererContextWeaveUtils'],
    ['renderer/shell/renderer-aurora-ridge-core.js', 'rendererAuroraRidgeCore'],
    ['renderer/shell/renderer-aurora-ridge-utils.js', 'rendererAuroraRidgeUtils'],
    ['renderer/shell/renderer-surface-effect-preview.js', 'rendererSurfaceEffectPreview'],
  ]);
  const modelTuning = entries([
    ['renderer/shell/renderer-model-tuning-ninfer.js', 'rendererModelTuningNinfer'],
    ['renderer/shell/renderer-model-tuning-drawer-view.js', 'rendererModelTuningDrawerView'],
    ['renderer/shell/renderer-model-tuning-drawer-apply.js', 'rendererModelTuningDrawerApply'],
    ['renderer/shell/renderer-model-tuning-drawer.js', 'rendererModelTuningDrawer'],
  ]);
  const groups = { setup, dashboard, surfaceEffects, modelTuning };

  // ensureGroup(name): resolves true once every script of the group has run; a second caller during a load gets
  // the same promise. A failed load logs once, rejects, and clears the in-flight entry so the next call retries.
  function createFeatureScriptLoader(options) {
    const windowRef = (options && options.windowRef) || globalThis;
    const appendClientLog = typeof options?.appendClientLog === 'function' ? options.appendClientLog : () => {};
    const inFlight = new Map();
    const scriptsOf = (name) => groups[name] || [];
    const isGroupLoaded = (name) => scriptsOf(name).length > 0 && scriptsOf(name).every(([, global]) => Boolean(windowRef[global]));

    function ensureGroup(name) {
      if (isGroupLoaded(name)) return Promise.resolve(true);
      if (inFlight.has(name)) return inFlight.get(name);
      const scripts = scriptsOf(name);
      // Start the whole batch synchronously: async=false preserves document order.
      const loads = scripts.map(([src], index) => {
        const isReady = () => scripts.slice(0, index + 1).every(([, global]) => Boolean(windowRef[global]));
        try {
          return Promise.resolve(windowRef.scriptLoaderUtils?.ensureScript?.({ src, isReady, log: appendClientLog }))
            .then((loaded) => loaded === true, () => false);
        } catch (_error) {
          return Promise.resolve(false);
        }
      });
      const load = Promise.all(loads).then((results) => {
        const failed = scripts.findIndex(([, global], index) => !results[index] || !windowRef[global]);
        if (failed < 0 && scripts.length) return true;
        const src = scripts[failed]?.[0] || '';
        appendClientLog('WARN', 'renderer.feature_scripts_load_failed', { group: name, src });
        // Only entries that resolved false lost their ensureScript cache; a cached success keeps its global.
        scripts.forEach(([, global], index) => { if (!results[index]) delete windowRef[global]; });
        throw new Error(`The ${name} scripts did not load (${src || 'no scripts'}).`);
      }).finally(() => { inFlight.delete(name); });
      inFlight.set(name, load);
      return load;
    }

    return { ensureGroup, isGroupLoaded };
  }

  const shared = new WeakMap();
  function sharedLoader(windowRef, options) {
    if (!shared.has(windowRef)) shared.set(windowRef, createFeatureScriptLoader({ ...options, windowRef }));
    return shared.get(windowRef);
  }

  return Object.freeze({ setup, dashboard, surfaceEffects, modelTuning, createFeatureScriptLoader, sharedLoader });
});
