/* renderer/features/renderer-ide-map-controller.js - the Workspace File Map's
 * orchestrator/factory, reworked for the Living Atlas presentation. Owns the
 * map stage lifecycle: lazy mount, the workspaceFileMap bridge scans, wiring
 * transform/atlas-view/states/a11y/findings/controls/lod together, the
 * interaction surface, git decorations, and the debounced fs-change rescan.
 *
 * Atlas rework: layout = renderer-ide-map-atlas-layout (nested districts);
 * rendering = renderer-ide-map-atlas-view (districts + one dots svg +
 * viewport-culled tiles + on-demand selection rays). Node dragging, the
 * minimap, directory clustering, and the lens dropdown are RETIRED; layer
 * chips (Activity / Health / Deps) gate presentation instead. The camera
 * fits content ONCE per mount — later rescans keep the user's viewpoint.
 * Interactions: click tile/dot opens (drag-distance guarded); hover lights
 * 1-hop dependency rays (dots hit-test via the view's spatial index —
 * circles carry no listeners); district-header click zooms to the district
 * (canvas click does the same at the regions tier); search Enter-cycles
 * matches with a pan + spotlight; Escape clears blast/selection.
 *
 * Layout freeze (activity contract): while an assistant turn is active
 * (setActivityTurnActive(true), wired by the activity bus), a completed
 * scan is HELD so the geometry never reflows mid-turn; the pending result
 * applies on turn end. Root switches/disposal bypass the hold.
 *
 * Hidden map: while the map stage is not shown, watcher rescans, git
 * decoration passes and activity paints are deferred (marked dirty); the
 * next syncVisibility that shows it runs one catch-up pass. The automatic
 * first scan runs once per mount — a failed scan waits for Retry/Refresh.
 *
 * WIDE-030 (unchanged): scans run through renderer-ide-map-scan-coordinator;
 * stale completions drop; root identity is the CANONICAL rootId (the binding
 * tracker's committed context wins over a lagging state accessor); a root
 * commit tears the old root's map down BEFORE the new root's scan; empty/
 * error/no-root results PHYSICALLY clear rendered surfaces.
 *
 * Row 236 W3.4 split: -mount builds the stage, -search the file search, -watchers the
 * fs/git watchers and hidden-map gate, -graph the scan-result application and selection.
 *
 * Public: createIdeMapController(deps) → { bindEvents, dispose,
 * syncVisibility, openFileMap, handleWorkspaceRootCommitted,
 * revealInMap ('revealed'|'not-in-map'|'unavailable'), showBlastRadius,
 * setActivityTurnActive, refreshActivity }. refreshActivity() is the hook
 * for an active-chat switch: it re-evaluates the new session's turn state
 * and repaints its activity. deps unchanged from the pre-atlas controller.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeMapController = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const { isMapTabId } = globalRef.rendererIdeState || require('./renderer-ide-state');
  const {
    defaultEscapeHtml, resolveTimers, createFileMapBridge, defaultFilterState,
    observeViewportResize, collectGitStatusByPath, createChooseFolderHandler, createContentInteractions,
    panNodeToCenter: panNodeToCenterIn, zoomToDistrict: zoomToDistrictIn,
  } = globalRef.rendererIdeMapControllerUtils || require('./renderer-ide-map-controller-utils');
  const scanCoordModule = globalRef.rendererIdeMapScanCoordinator || require('./renderer-ide-map-scan-coordinator');
  const { resolveModule, buildMapParts } = globalRef.rendererIdeMapControllerMount || require('./renderer-ide-map-controller-mount');
  const { createMapSearch } = globalRef.rendererIdeMapControllerSearch || require('./renderer-ide-map-controller-search');
  const { createMapWatchers } = globalRef.rendererIdeMapControllerWatchers || require('./renderer-ide-map-controller-watchers');
  const { createMapGraphSession } = globalRef.rendererIdeMapControllerGraph || require('./renderer-ide-map-controller-graph');

  function noop() {}

  function createIdeMapController(deps) {
    const d = deps || {};
    const getDom = typeof d.getDom === 'function' ? d.getDom : () => ({});
    const windowRef = d.windowRef || globalRef.window || globalRef;
    const escapeHtml = typeof d.escapeHtml === 'function' ? d.escapeHtml : defaultEscapeHtml;
    const appendClientLog = typeof d.appendClientLog === 'function' ? d.appendClientLog : noop;
    const onOpenFile = typeof d.onOpenFile === 'function' ? d.onOpenFile : noop;
    const chooseWorkspaceRoot = typeof d.chooseWorkspaceRoot === 'function' ? d.chooseWorkspaceRoot : null;
    const activateStage = typeof d.activateStage === 'function' ? d.activateStage : noop;
    const getWorkspaceRootContext = typeof d.getWorkspaceRootContext === 'function'
      ? d.getWorkspaceRootContext
      : null;
    const getGitDecoration = typeof d.getGitDecoration === 'function' ? d.getGitDecoration : null;
    const subscribeGitChange = typeof d.subscribeGitChange === 'function' ? d.subscribeGitChange : null;
    const sendToJenny = typeof d.sendToJenny === 'function' ? d.sendToJenny : null;
    const activityBus = d.activityBus || null;
    const getActiveSessionId = typeof d.getActiveSessionId === 'function' ? d.getActiveSessionId : () => '';
    const timers = resolveTimers(d.timers, windowRef);
    const layoutModule = resolveModule('rendererIdeMapAtlasLayout', './renderer-ide-map-atlas-layout');
    const atlasViewModule = resolveModule('rendererIdeMapAtlasView', './renderer-ide-map-atlas-view');
    const labelMeasureModule = resolveModule('rendererIdeMapLabelMeasure', './renderer-ide-map-label-measure');

    let disposed = false;
    let bound = false;
    let mounted = false;

    let viewportEl = null;
    let contentEl = null;
    let findingsHostEl = null;
    let measureLabel = null;
    let footer = null;

    let transform = null;
    let view = null;
    let states = null;
    let a11y = null;
    let findings = null;
    let controls = null;
    let lod = null;
    let overview = null;
    let componentsLens = null;
    let activityUi = null;

    let prefs = null;
    let { hideTests, layers, lens } = defaultFilterState();
    let stopResizeWatch = null;
    let interactions = null;
    // The automatic first scan runs once per mount (a failed scan must not
    // restart on every visibility sync); explicit Generate/Retry still scan.
    let scanAttempted = false;

    // Canonical root identity (WIDE-030); NEVER a 'default' fallback.
    function resolveRootIdentity() {
      const ctx = getWorkspaceRootContext ? getWorkspaceRootContext() : null;
      if (ctx && String(ctx.rootId || '')) {
        return { rootId: String(ctx.rootId), generation: Number(ctx.generation) || 0 };
      }
      return { rootId: '', generation: 0 };
    }

    const bindingTracker = scanCoordModule.createRootBindingTracker({
      getRootContext: resolveRootIdentity,
    });
    // Persistence keys follow the tracker's binding: right after a root
    // commit it holds the COMMITTED root while the state accessor may lag.
    const currentRootId = () => bindingTracker.getBinding().rootId;
    const getParts = () => ({
      viewportEl, measureLabel, transform, view, states, a11y, findings, footer, controls, overview, componentsLens, activityUi,
    });
    const search = createMapSearch({
      getParts,
      getGraph: () => graph.getGraph(),
      getLens: () => lens,
      selectNode: (id) => graph.selectNode(id),
      panNodeToCenter: (id) => panNodeToCenter(id),
    });
    const graph = createMapGraphSession({
      getParts,
      getFilters: () => ({ hideTests, layers }),
      isDisposed: () => disposed,
      isMounted: () => mounted,
      search,
      layoutModule,
      labelMeasureModule,
      appendClientLog,
      applyGitDecorations: () => applyGitDecorationsFromSource(),
    });
    const watchers = createMapWatchers({
      timers,
      windowRef,
      subscribeGitChange,
      isDisposed: () => disposed,
      acceptFsChange: (payload) => {
        const decision = scanCoordModule.classifyWorkspaceInvalidation?.(payload, bindingTracker.getBinding())
          || { accepted: true };
        if (!decision.accepted) return false;
        bindingTracker.noteMutation();
        return true;
      },
      applyGitDecorations: () => applyGitDecorationsFromSource(),
      refreshScan: () => refreshScan(),
      refreshActivity: () => activityUi?.refresh?.(),
    });
    const scanCoordinator = scanCoordModule.createMapScanCoordinator({
      getBinding: () => bindingTracker.getBinding(),
      execute: (kind, binding) => beginScanFetch(kind, binding),
      applyResult: (result) => graph.applyScanResult(result),
      onDropped: () => controls?.clearStatus?.(),
      appendClientLog,
    });

    const fileMapBridge = createFileMapBridge(windowRef);

    function ensureMounted() {
      if (mounted || disposed) {
        return;
      }
      const dom = getDom() || {};
      const hostEl = dom.ideMapHost;
      if (!hostEl || !hostEl.ownerDocument) {
        return;
      }
      // Per-workspace persistence (hideTests + layer chips), constructed
      // inside the mount path; keys use the CANONICAL rootId.
      prefs = resolveModule('rendererIdeMapPrefs', './renderer-ide-map-prefs')
        .createMapPrefs?.({ storage: d.storage, windowRef, getWorkspaceId: currentRootId }) || null;
      if (prefs) ({ hideTests, layers, lens } = prefs.restore());
      ({
        viewportEl, contentEl, findingsHostEl,
        transform, measureLabel, view, states, a11y, findings, footer, controls, lod, overview, componentsLens,
      } = buildMapParts({
        hostEl,
        escapeHtml,
        timers,
        windowRef,
        appendClientLog,
        atlasViewModule,
        labelMeasureModule,
        workspaceId: currentRootId(),
        initialState: { hideTests, layers, search: search.getText(), lens },
        getGraph: graph.getGraph,
        handlers: {
          runScan,
          refreshScan,
          onChooseFolder: handleChooseFolder,
          onOpenFile: (nodeId) => onOpenFile(nodeId),
          onSearchChange: search.change,
          onSearchSubmit: search.submit,
          onSearchClear: search.clear,
          onLayerToggle: handleLayerToggle,
          onHideTestsChange: handleHideTestsChange,
          toggleOverview,
          setLens,
          onLodChange: handleLodChange,
          onOverviewAsk: handleOverviewAsk,
          revealInMap,
        },
      }));
      setLens(lens, 'restore');

      // Activity presenter (heat/trail painting + rail + layout freeze).
      // The bus is app-shared and optional; without it the map is simply
      // activity-silent.
      activityUi = activityBus
        ? resolveModule('rendererIdeMapActivityRail', './renderer-ide-map-activity-rail')
          .createMapActivityPresenter?.({
            bus: activityBus,
            getSessionId: getActiveSessionId,
            view,
            viewportEl,
            escapeHtml,
            timers,
            isHostVisible: () => watchers.isVisible(),
            onTurnActiveChange: graph.setActivityTurnActive,
            onRowClick: (nodeId) => revealInMap(nodeId),
          }) || null
        : null;
      activityUi?.setVisible?.(layers.activity);

      view?.setHideTests?.(hideTests);
      footer?.setHideTests?.(hideTests);
      view?.setLayerState?.(layers);
      syncHealthChrome();

      watchers.start();

      bindContentDelegation();
      // Retry the first fit when the viewport gains real size (mount while
      // the stage is hidden makes fitToContent a 0×0 no-op), and reclamp on
      // ordinary resizes so the map never drifts fully off-screen.
      stopResizeWatch = observeViewportResize(viewportEl, handleViewportResize);
      mounted = true;
      states?.render('idle');
    }

    function handleViewportResize() {
      if (disposed || !mounted || !transform) return;
      if (graph.retryFirstFit()) return;
      transform.reclampToBounds?.('resize');
    }

    function toggleOverview() {
      if (!overview) return;
      if (overview.isVisible()) {
        overview.hide();
        controls?.setOverviewPressed?.(false);
        return;
      }
      overview.update(graph.getGraph());
      overview.show();
      controls?.setOverviewPressed?.(true);
    }

    function handleOverviewAsk(payload) {
      if (typeof sendToJenny === 'function') {
        sendToJenny(payload);
        return;
      }
      appendClientLog('WARN', 'ide_map.overview_ask_unavailable', {});
    }

    // LOD drives the view directly (setTier/setViewportRect); the controller
    // only needs to resync the roving focus when the materialized set moved.
    function handleLodChange() {
      a11y?.syncRovingFocus?.();
    }

    // Row 77: the Atlas | Components switch. `from` is 'controls' (the bar
    // already shows it) or 'restore' (mount: nothing to persist).
    function setLens(next, from) {
      lens = next === 'components' ? 'components' : 'atlas';
      viewportEl?.classList?.toggle('is-components', lens === 'components');
      if (lens === 'components') componentsLens?.show?.();
      else componentsLens?.hide?.();
      if (search.getText().trim()) search.change(search.getText()); // the status line follows the lens
      if (from === 'restore') return;
      if (from !== 'controls') controls?.setState?.({ lens });
      persistPrefs();
    }

    // ── layers / hide-tests ─────────────────────────────────────────────────
    function persistPrefs() {
      prefs?.persistPrefs?.({ hideTests, layers, lens });
    }

    // The findings chip bar is the Health layer's detail row — hidden with it
    // (and the footer key follows).
    function syncHealthChrome() {
      if (findingsHostEl && findingsHostEl.classList) {
        findingsHostEl.classList.toggle('hidden', layers.health !== true);
      }
      footer?.setHealth?.(layers.health === true);
    }

    function handleLayerToggle(name, pressed) {
      if (name !== 'activity' && name !== 'health' && name !== 'deps') return;
      layers = { ...layers, [name]: pressed === true };
      persistPrefs();
      view?.setLayerState?.(layers);
      syncHealthChrome();
      if (name === 'activity') activityUi?.setVisible?.(layers.activity);
      if (name === 'deps' && !layers.deps) {
        graph.selectNode(null);
      }
    }

    function handleHideTestsChange(checked) {
      hideTests = checked === true;
      persistPrefs();
      view?.setHideTests?.(hideTests);
      footer?.setHideTests?.(hideTests);
      const selectedId = graph.getSelectedId();
      if (selectedId && view?.isNodeNavigable?.(selectedId) === false) graph.selectNode(null);
      search.rerank();
      a11y?.refreshSummary?.(graph.getGraph());
      a11y?.syncRovingFocus?.();
      graph.updateTestCounts();
    }

    function panNodeToCenter(id) {
      panNodeToCenterIn(view, transform, viewportEl, id);
    }

    function zoomToDistrict(key) {
      zoomToDistrictIn(view, transform, key);
    }

    // Coordinator `execute` seam. First scan uses the full-screen loading
    // state; a refresh keeps the drawn map (chip only) — never blanks it.
    function beginScanFetch(kind, binding) {
      if (!graph.getGraph()) {
        states?.render('loading');
      }
      controls?.setStatus?.('Rescanning…', { spinner: true });
      return kind === 'refresh'
        ? fileMapBridge.refresh(binding.rootId)
        : fileMapBridge.getGraph(binding.rootId);
    }

    // Opens the map stage and frames relPath; returns 'revealed' |
    // 'not-in-map' | 'unavailable' so callers can report honestly.
    async function revealInMap(relPath) {
      if (disposed || !relPath) {
        return 'unavailable';
      }
      openFileMap();
      if (lens === 'components') setLens('atlas');
      if (!graph.getGraph()) {
        await runScan();
      }
      if (disposed || !graph.getGraph()) {
        return 'unavailable';
      }
      if (!view?.getNodePosition?.(relPath)) {
        controls?.setStatus?.(
          jt('ide.map.pathNotMapped', '“{path}” isn’t in the map (ignored, unsupported, or not scanned yet)', { path: relPath }),
          { autoClearMs: 5000 }
        );
        return 'not-in-map';
      }
      if (view?.isNodeNavigable?.(relPath) === false) {
        controls?.setStatus?.(jt('ide.map.pathHiddenByTests', '“{path}” is hidden by Hide tests', { path: relPath }), { autoClearMs: 5000 });
        return 'not-in-map';
      }
      panNodeToCenter(relPath);
      // Materialize the tile regardless of tier/viewport so focus can land.
      view?.ensureTileFor?.(relPath);
      if (a11y && typeof a11y.focusNode === 'function') {
        a11y.focusNode(relPath);
      } else {
        view?.getNodeElement?.(relPath)?.focus?.();
      }
      graph.selectNode(relPath);
      return 'revealed';
    }

    // All scans route through the coordinator (WIDE-030).
    function requestScan(kind) {
      if (disposed) {
        return Promise.resolve(null);
      }
      ensureMounted();
      if (!mounted) {
        return Promise.resolve(null);
      }
      scanAttempted = true;
      return scanCoordinator.request(kind);
    }

    function runScan() {
      return requestScan('scan');
    }

    function refreshScan() {
      return requestScan('refresh');
    }

    // First-show scan: once per mount, never while one is in flight.
    function autoScanIfNeeded() {
      if (mounted && !graph.getGraph() && !scanAttempted && !scanCoordinator.isInFlight()) {
        runScan();
      }
    }

    // ── interaction surface ─────────────────────────────────────────────────
    // Handler logic lives in ctrlUtils.createContentInteractions (file-cap
    // extraction); the controller owns binding, the keyboard shortcuts, and
    // the state the getters read.
    const CONTENT_EVENTS = [
      ['click', 'handleClick'], ['dblclick', 'handleDblClick'],
      ['mouseover', 'handleHoverIn'], ['mouseout', 'handleHoverOut'],
    ];
    const VIEWPORT_EVENTS = [
      ['keydown', 'handleKeyDown'], ['pointerdown', 'handlePointerDown'],
      ['pointerup', 'handlePointerUp'], ['pointercancel', 'handlePointerCancel'],
      ['pointermove', 'handlePointerMove'], ['pointerleave', 'handlePointerLeave'],
    ];

    function bindContentDelegation() {
      if (!contentEl || typeof contentEl.addEventListener !== 'function') {
        return;
      }
      interactions = createContentInteractions({
        view,
        transform,
        viewportEl,
        timers,
        onOpenFile: (id) => onOpenFile(id),
        zoomToDistrict,
        selectNode: graph.selectNode,
        getLastBounds: () => graph.getBounds(),
        isBlastActive: () => graph.isBlastActive(),
        isActive: () => mounted && !disposed,
        hasSelection: () => graph.getSelectedId() != null,
        clearSelection: () => graph.selectNode(null),
        clearBlast: () => graph.showBlastRadius(null),
        exitToEditor: () => activateStage('editor'),
      });
      for (const [type, name] of CONTENT_EVENTS) contentEl.addEventListener(type, interactions[name]);
      for (const [type, name] of VIEWPORT_EVENTS) viewportEl.addEventListener(type, interactions[name]);
    }
    function unbindContentDelegation() {
      if (!interactions) return;
      for (const [type, name] of CONTENT_EVENTS) contentEl?.removeEventListener?.(type, interactions[name]);
      for (const [type, name] of VIEWPORT_EVENTS) viewportEl?.removeEventListener?.(type, interactions[name]);
      interactions.dispose();
      interactions = null;
    }

    function applyGitDecorationsFromSource() {
      const lastGraph = graph.getGraph();
      if (!view || !lastGraph || typeof getGitDecoration !== 'function') {
        return;
      }
      view.applyGitStatus(collectGitStatusByPath(lastGraph.nodes || [], getGitDecoration));
    }

    const handleChooseFolder = createChooseFolderHandler(chooseWorkspaceRoot, appendClientLog);

    // ── lifecycle ───────────────────────────────────────────────────────────
    function bindEvents() {
      if (bound || disposed) {
        return;
      }
      bound = true;
    }

    function syncVisibility(activeTabPath) {
      if (disposed) {
        return;
      }
      const dom = getDom() || {};
      const hostEl = dom.ideMapHost;
      if (!hostEl || typeof hostEl.classList === 'undefined') {
        return;
      }
      const active = isMapTabId(activeTabPath);
      const wasVisible = watchers.isVisible();
      watchers.setVisible(active);
      if (active) {
        ensureMounted();
        hostEl.classList.remove('hidden');
        if (!wasVisible && mounted) watchers.catchUp();
        autoScanIfNeeded();
      } else {
        hostEl.classList.add('hidden');
      }
    }

    function openFileMap() {
      if (disposed) {
        return;
      }
      activateStage('file_map');
      watchers.setVisible(true);
      ensureMounted();
      autoScanIfNeeded();
    }

    // WIDE-030: adopt the committed root, tear the OLD map down first.
    function handleWorkspaceRootCommitted(payload) {
      if (disposed) {
        return;
      }
      bindingTracker.noteRootCommitted(payload && payload.context ? payload.context : null);
      const wasMounted = mounted;
      unmountMap();
      if (wasMounted) {
        ensureMounted();
        if (mounted) {
          runScan();
        }
      }
    }

    // Full teardown; reused by dispose() and the root-commit path (which
    // re-mounts fresh prefs/transform keyed by the NEW rootId). Visibility
    // is the shell's and survives; deferred hidden work is moot after it.
    function unmountMap() {
      unbindContentDelegation();
      watchers.stop();
      if (stopResizeWatch) {
        try { stopResizeWatch(); } catch (_error) { /* already gone */ }
      }
      stopResizeWatch = null;
      for (const part of [componentsLens, activityUi, overview, lod, footer, findings, controls, a11y, states, view, measureLabel, transform]) {
        part?.dispose?.();
      }
      componentsLens = activityUi = overview = lod = footer = findings = controls = a11y = states = view = measureLabel = transform = null;
      viewportEl = contentEl = findingsHostEl = null;
      const dom = getDom() || {};
      if (dom.ideMapHost && 'innerHTML' in dom.ideMapHost) {
        dom.ideMapHost.replaceChildren();
      }
      mounted = false;
      graph.reset(); // part refs are null: resets the plain state only
      prefs = null;
      scanAttempted = false;
      // UIUX-013: reset BEFORE the next root's conditional restore() so a
      // root with no persisted prefs never inherits the OLD root's state.
      search.resetText();
      ({ hideTests, layers, lens } = defaultFilterState());
    }

    function dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      unmountMap();
      scanCoordinator.dispose?.();
      bound = false;
    }

    return {
      bindEvents,
      dispose,
      syncVisibility,
      openFileMap,
      handleWorkspaceRootCommitted,
      revealInMap,
      showBlastRadius: (relPath) => graph.showBlastRadius(relPath),
      setActivityTurnActive: (active) => graph.setActivityTurnActive(active),
      refreshActivity: () => activityUi?.refresh?.(),
    };
  }

  return { createIdeMapController };
});
