/* renderer/features/renderer-ide-map-controller-mount.js - the File Map
 * controller's mount step: resolves the sibling presentation modules and builds
 * the map stage (viewport, content, hosts and every part) for
 * renderer-ide-map-controller.js. Split out of that controller (row 236 W3.4);
 * the controller keeps the lifecycle and owns the returned parts.
 *
 * Sibling presentation modules resolve lazily (per controller/mount) so a
 * missing one degrades to {}; the controller's hard dependencies load earlier in
 * the IDE script manifest and resolve directly.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeMapControllerMount = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};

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

  // Builds the map stage inside env.hostEl and returns every part. The
  // controller's handlers arrive in env.handlers; env.initialState seeds the controls.
  function buildMapParts(env) {
    const {
      hostEl, escapeHtml, timers, windowRef, appendClientLog, atlasViewModule, labelMeasureModule,
      workspaceId, initialState, getGraph, handlers,
    } = env;
    const documentRef = hostEl.ownerDocument;
    hostEl.replaceChildren();

    const viewportEl = documentRef.createElement('div');
    viewportEl.className = 'ide-map-viewport';
    viewportEl.tabIndex = 0;

    const contentEl = documentRef.createElement('div');
    contentEl.className = 'ide-map-content';
    viewportEl.appendChild(contentEl);

    const stateHostEl = documentRef.createElement('div');
    stateHostEl.className = 'ide-map-state-host';

    const controlsHostEl = documentRef.createElement('div');
    controlsHostEl.className = 'ide-map-controls';

    const findingsHostEl = documentRef.createElement('div');
    findingsHostEl.className = 'ide-map-findings';

    const footerHostEl = Object.assign(documentRef.createElement('div'), { className: 'ide-map-footer' });

    hostEl.appendChild(viewportEl);
    hostEl.appendChild(stateHostEl);
    viewportEl.appendChild(controlsHostEl);
    viewportEl.appendChild(findingsHostEl);
    viewportEl.appendChild(footerHostEl);

    const transform = resolveModule('rendererIdeMapTransform', './renderer-ide-map-transform')
      .createMapTransform?.({
        viewportEl,
        contentEl,
        workspaceId,
        capFit: true, // the Atlas fit stops just past the tiles tier
        getTopInset: () => (controlsHostEl ? controlsHostEl.offsetTop + controlsHostEl.offsetHeight : 0),
      }) || null;

    const measureLabel = labelMeasureModule.createLabelMeasurer?.(contentEl) || null;
    const view = atlasViewModule.createAtlasView?.({ contentEl, escapeHtml, measureLabel }) || null;

    const states = resolveModule('rendererIdeMapStates', './renderer-ide-map-states')
      .createMapStates?.({
        hostEl: stateHostEl,
        onGenerate: () => handlers.runScan(),
        onRetry: () => handlers.runScan(),
        onChooseFolder: handlers.onChooseFolder,
      }) || null;

    let controls = null;
    const a11y = resolveModule('rendererIdeMapA11y', './renderer-ide-map-a11y')
      .createMapA11y?.({
        viewportEl,
        contentEl,
        view,
        transform,
        getGraph,
        onOpenFile: (nodeId) => handlers.onOpenFile(nodeId),
        onFocusFilter: () => controls?.focusSearch?.(),
      }) || null;

    const findings = resolveModule('rendererIdeMapFindings', './renderer-ide-map-findings')
      .createMapFindings?.({
        hostEl: findingsHostEl,
        view,
        transform,
      }) || null;
    const footer = resolveModule('rendererIdeMapFooter', './renderer-ide-map-footer')
      .createMapFooter?.({ hostEl: footerHostEl, documentRef, escapeHtml }) || null;
    footer?.adoptFindings?.(findingsHostEl);

    controls = resolveModule('rendererIdeMapControls', './renderer-ide-map-controls')
      .createMapControls?.({
        hostEl: controlsHostEl,
        onSearchChange: handlers.onSearchChange,
        onSearchSubmit: handlers.onSearchSubmit,
        onSearchClear: handlers.onSearchClear,
        onLayerToggle: handlers.onLayerToggle,
        onHideTestsChange: handlers.onHideTestsChange,
        onGenerate: () => handlers.runScan(),
        onRefresh: () => handlers.refreshScan(),
        onOverviewToggle: () => handlers.toggleOverview(),
        onLensChange: (next) => handlers.setLens(next, 'controls'),
        timers,
      }) || null;
    controls?.setState?.(initialState);

    const lod = resolveModule('rendererIdeMapLod', './renderer-ide-map-lod')
      .createMapLod?.({
        transform,
        view,
        viewportEl,
        timers,
        getGraph,
        onLodChange: handlers.onLodChange,
      }) || null;

    const overviewHostEl = documentRef.createElement('div');
    overviewHostEl.className = 'ide-map-overview hidden';
    viewportEl.appendChild(overviewHostEl);
    const overview = resolveModule('rendererIdeMapOverview', './renderer-ide-map-overview')
      .createMapOverview?.({
        hostEl: overviewHostEl,
        escapeHtml,
        onAsk: (payload) => handlers.onOverviewAsk(payload),
      }) || null;
    overview?.hide?.();
    const componentsLens = resolveModule('rendererIdeMapComponentsLens', './renderer-ide-map-components-lens')
      .createComponentsLens?.({
        viewportEl,
        controlsEl: controlsHostEl,
        escapeHtml,
        windowRef,
        log: appendClientLog,
        onRevealFile: (path) => handlers.revealInMap(path),
        onShowAtlas: () => handlers.setLens('atlas'),
      }) || null;

    return {
      viewportEl, contentEl, findingsHostEl,
      transform, measureLabel, view, states, a11y, findings, footer, controls, lod, overview, componentsLens,
    };
  }

  return { resolveModule, buildMapParts };
});
