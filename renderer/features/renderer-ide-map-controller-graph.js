/* renderer/features/renderer-ide-map-controller-graph.js - the File Map
 * controller's graph session: applying a scan result to the mounted surfaces
 * (layout, render-key skip, bounds fit, footer, findings, a11y), the layout
 * freeze while an assistant turn runs, and the selection / blast-radius state
 * that belongs to the drawn graph. Split out of renderer-ide-map-controller.js
 * (row 236 W3.4); the controller owns the parts and passes them in per call.
 *
 * Layout freeze (activity contract): while an assistant turn is active
 * (setActivityTurnActive(true), wired by the activity bus), a completed
 * scan is HELD so the geometry never reflows mid-turn; the pending result
 * applies on turn end. Root switches/disposal bypass the hold.
 *
 * WIDE-030: empty/error/no-root results and root switches PHYSICALLY
 * clear graph DOM, bounds, findings chips, Overview content, a11y state.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeMapControllerGraph = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const {
    queryDependentsLocal, createNeighborIndex, buildScanSummaryStatus, computeGraphRenderSignature,
  } = globalRef.rendererIdeMapControllerUtils || require('./renderer-ide-map-controller-utils');

  const EMPTY_LAYOUT = Object.freeze({ districts: [], positions: {}, buckets: [], bounds: null });
  const EMPTY_FOOTER = Object.freeze({ buckets: [], districts: [], hasTests: false });

  // env: getParts() -> the controller's mounted parts (all null after teardown),
  // getFilters() -> { hideTests, layers }, isDisposed(), isMounted(), search (the
  // controller's search), layoutModule, labelMeasureModule, appendClientLog,
  // applyGitDecorations().
  function createMapGraphSession(env) {
    const {
      getParts, getFilters, isDisposed, isMounted, search, layoutModule, labelMeasureModule, appendClientLog,
      applyGitDecorations,
    } = env;
    let lastGraph = null;
    let lastRenderSignature = '';
    let neighborsOf = null;
    let blastActive = false;
    let selectedId = null;
    let hasFittedOnce = false;
    let lastBounds = null;
    let activityTurnActive = false;
    let pendingScanResult = null;

    // ── selection / hover ───────────────────────────────────────────────────
    function selectNode(id) {
      const { view } = getParts();
      if (!view || !lastGraph) return;
      const next = id == null ? null : id;
      // Re-hovering the selected node is a no-op (no ray rebuild); a shown
      // blast still gets replaced.
      if (next === selectedId && !blastActive) return;
      selectedId = next;
      if (next == null) {
        view.setSelection(null);
        return;
      }
      blastActive = false;
      view.setSelection(next, neighborsOf(next));
    }

    // ── blast radius ────────────────────────────────────────────────────────
    function showBlastRadius(relPath) {
      const { view } = getParts();
      if (isDisposed() || !view) {
        return;
      }
      if (!relPath || !lastGraph) {
        blastActive = false;
        view.setSpotlightSet?.(null, []);
        return;
      }
      blastActive = true;
      view.setSpotlightSet?.(relPath, queryDependentsLocal(lastGraph, relPath));
    }

    function updateTestCounts() {
      if (!lastGraph) return;
      const { controls } = getParts();
      const { hideTests } = getFilters();
      const nodes = Array.isArray(lastGraph.nodes) ? lastGraph.nodes : [];
      const totalTests = nodes.filter((n) => n && n.isTest && !n.bucket).length;
      controls?.setTestCounts?.(hideTests ? totalTests : 0, totalTests);
    }

    // ── scan pipeline ───────────────────────────────────────────────────────
    // WIDE-030: empty/error/no-root results and root switches PHYSICALLY
    // clear graph DOM, bounds, findings chips, Overview content, a11y state.
    function clearRenderedSurfaces() {
      const { controls, view, transform, findings, overview, componentsLens, a11y, footer } = getParts();
      lastGraph = null;
      neighborsOf = null;
      lastBounds = null;
      lastRenderSignature = '';
      blastActive = false;
      selectedId = null;
      pendingScanResult = null;
      search.resetMatches();
      controls?.clearPersistentStatus?.();
      controls?.setHasMap?.(false);
      view?.renderAtlas?.({ nodes: [] }, EMPTY_LAYOUT);
      transform?.setBounds?.(null);
      findings?.clear?.();
      overview?.update?.(null);
      componentsLens?.update?.(null);
      a11y?.reset?.();
      footer?.update?.(EMPTY_FOOTER);
    }

    // Coordinator `applyResult` seam: runs ONLY for a fresh, non-disposed
    // completion. While a turn is active AND a map is drawn, the result is
    // HELD (layout freeze); first-ever results apply immediately.
    function applyScanResult(result) {
      const { controls } = getParts();
      controls?.clearStatus?.();
      if (isDisposed() || !isMounted()) {
        return;
      }
      if (activityTurnActive && lastGraph) {
        pendingScanResult = result;
        controls?.setStatus?.(jt('ide.map.updateHeld', 'Map update held while Jenny works…'), { tone: 'default' });
        return;
      }
      applyScanResultNow(result);
    }

    // "Map updated · N files …" chip + the persistent partial-scan line.
    function reportScanSummary(graph) {
      const { controls } = getParts();
      const summary = buildScanSummaryStatus(graph);
      if (summary.partialStatus) controls?.setPersistentStatus?.(summary.partialStatus, { tone: 'warning' });
      else controls?.clearPersistentStatus?.();
      controls?.setStatus?.(summary.message, { autoClearMs: 4000 });
    }

    function applyScanResultNow(result) {
      if (isDisposed() || !isMounted()) {
        return;
      }
      const {
        viewportEl, measureLabel, view, transform, states, a11y, findings, footer, controls, overview, componentsLens,
        activityUi,
      } = getParts();
      const { hideTests, layers } = getFilters();
      if (!result || result.ok !== true || !result.graph) {
        const reason = (result && (result.reason || result.error_code)) || 'unknown';
        clearRenderedSurfaces();
        if (reason === 'CMP-WORKSPACEFS-0001') {
          states?.render('no-root');
        } else {
          appendClientLog('WARN', 'ide_map.scan_failed', {
            reason,
            message: (result && result.message) || '',
          });
          states?.render('error', { message: (result && result.message) || jt('ide.map.unknownError', 'Unknown error.') });
        }
        return;
      }
      const graph = {
        nodes: Array.isArray(result.graph.nodes) ? result.graph.nodes : [],
        edges: Array.isArray(result.graph.edges) ? result.graph.edges : [],
        findings: result.graph.findings || { hubs: [], cycles: [], orphans: [] },
        meta: result.graph.meta || {},
        // Row 77: the drafted component tree (null when off or failed).
        components: result.graph.components && typeof result.graph.components === 'object' ? result.graph.components : null,
      };
      const layOut = (g) => (typeof layoutModule.layout === 'function'
        ? layoutModule.layout(g, labelMeasureModule.buildAtlasLayoutOptions?.(viewportEl, measureLabel)) : EMPTY_LAYOUT);
      // A graph with no REAL files (empty, or bucket summary nodes only —
      // e.g. a root whose every file is ignored) renders the empty state, but
      // keeps the footer's not-mapped rows so what got excluded stays visible.
      if (!graph.nodes.some((n) => n && !n.bucket)) {
        const bucketsOnly = graph.nodes.length > 0 ? (layOut(graph).buckets || []) : [];
        clearRenderedSurfaces();
        footer?.update?.({ ...EMPTY_FOOTER, buckets: bucketsOnly });
        states?.render('empty');
        return;
      }
      states?.clear();
      // Render-key skip. THREE guards, each load-bearing:
      //   lastGraph     — an error/empty apply cleared the surfaces; never skip onto
      //                   a blank map.
      //   hasFittedOnce — a FAILED first fit (hidden 0×0 viewport) must still be
      //                   retried on the next apply; skipping here would latch an
      //                   unfitted camera forever (see the 'failed first fit' test).
      //   signature     — '' from the helper never matches, so an unkeyable graph
      //                   always takes the full path.
      // The skip also keeps the ranked search (same graph, same matches).
      const renderSignature = computeGraphRenderSignature(graph);
      if (renderSignature && renderSignature === lastRenderSignature && lastGraph && hasFittedOnce) {
        reportScanSummary(lastGraph);
        return;
      }
      lastRenderSignature = '';
      // Atlas layout renderer-side; positions BAKED onto lastGraph.nodes so
      // every consumer (a11y nav, findings fit, reveal) reads one coord set.
      const laid = layOut(graph);
      const positions = laid.positions || {};
      lastGraph = {
        ...graph,
        nodes: graph.nodes.map((node) => {
          const p = node && positions[node.id];
          return p ? { ...node, x: p.x, y: p.y } : node;
        }),
      };
      neighborsOf = createNeighborIndex(lastGraph.edges);
      // renderAtlas rebuilds the DOM without any spotlight or selection, so
      // the controller's blast/selection state resets with it.
      blastActive = false;
      selectedId = null;
      const bounds = view?.renderAtlas?.(lastGraph, laid) || laid.bounds || null;
      lastBounds = bounds;
      if (bounds) {
        transform?.setBounds?.(bounds);
        // Fit ONCE per mount: later rescans keep the user's viewpoint. Only
        // latch when the fit actually applied (a hidden 0×0 viewport returns
        // false) — the resize watcher retries it once the stage is visible.
        if (!hasFittedOnce) {
          hasFittedOnce = transform?.fitToContent?.(bounds) === true;
        } else {
          transform?.reclampToBounds?.('rescan');
        }
      }
      view?.setHideTests?.(hideTests);
      view?.setLayerState?.(layers);
      applyGitDecorations();
      controls?.setHasMap?.(true);
      footer?.update?.({ buckets: laid.buckets || [], districts: laid.districts || [], hasTests: graph.nodes.some((n) => n && !n.bucket && n.isTest) });
      findings?.update?.(lastGraph);
      a11y?.refreshSummary?.(lastGraph);
      a11y?.syncRovingFocus?.();
      // renderAtlas wiped heat classes + the trail overlay; repaint them.
      activityUi?.refresh?.();
      updateTestCounts();
      if (overview?.isVisible?.()) {
        overview.update(lastGraph);
      }
      // The render-skip path above keeps lastGraph, so the lens already has it.
      componentsLens?.update?.(lastGraph);
      search.rerank();
      reportScanSummary(lastGraph);
      // Only latch once the view has actually rendered (this line is
      // unreachable from the error/empty early-returns above).
      lastRenderSignature = renderSignature;
    }

    // ── activity contract (wired by the activity bus, W3) ───────────────────
    function setActivityTurnActive(active) {
      const next = active === true;
      if (next === activityTurnActive) return;
      activityTurnActive = next;
      if (!next && pendingScanResult) {
        const held = pendingScanResult;
        pendingScanResult = null;
        applyScanResultNow(held);
      }
    }

    // A hidden first apply laid out against a 0×0 viewport: lay out again at the
    // real size (that apply fits). False when no first fit is owed.
    function retryFirstFit() {
      if (hasFittedOnce || !lastGraph) return false;
      applyScanResultNow({ ok: true, graph: lastGraph });
      return true;
    }

    // Teardown: the part refs are already null, so this resets the plain state only.
    function reset() {
      clearRenderedSurfaces();
      hasFittedOnce = false;
      activityTurnActive = false;
    }

    return {
      getGraph: () => lastGraph,
      getBounds: () => lastBounds,
      getSelectedId: () => selectedId,
      isBlastActive: () => blastActive,
      selectNode,
      showBlastRadius,
      updateTestCounts,
      applyScanResult,
      setActivityTurnActive,
      retryFirstFit,
      reset,
    };
  }

  return { createMapGraphSession };
});
