/* renderer/features/renderer-ide-explode-toggle.js — the Code | Exploded
 * segmented control shown in #ideViewModeBar for TS/JS file tabs. Reflects the
 * active tab's viewMode (sync) and calls onSelect(mode) when the user picks
 * one (the shared control's inv-segmented-change event). The controller
 * decides visibility (file-tab + TS/JS) and passes it in; this module only
 * paints + reports picks. UMD. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeExplodeToggle = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};

  function resolveModule(globalName, requirePath) {
    if (globalRef[globalName]) return globalRef[globalName];
    if (typeof require === 'function') {
      try { return require(requirePath); } catch (_error) { /* unavailable */ }
    }
    return {};
  }

  const segmented = resolveModule('inventorySegmentedControl', '../inventory/segmented-control');

  // createExplodeToggle({ bar, onSelect }) — bar is #ideViewModeBar.
  function createExplodeToggle(deps) {
    const d = deps || {};
    const bar = d.bar || null;
    const onSelect = typeof d.onSelect === 'function' ? d.onSelect : null;
    const documentRef = bar && bar.ownerDocument ? bar.ownerDocument : null;

    let disposed = false;
    let seg = null;
    let uninstallSegmented = null;

    function onSegChange(event) {
      const detail = event.detail;
      if (detail && detail.id === 'ide-viewmode' && onSelect && !disposed) onSelect(detail.value);
    }

    function build() {
      if (seg || !documentRef || !bar || typeof segmented !== 'function') return;
      const showCode = jt('ide.explode.showCode', 'Show file as code');
      const showExploded = jt('ide.explode.showExploded', 'Show file as an exploded node graph');
      const holder = documentRef.createElement('div');
      holder.innerHTML = segmented({
        id: 'ide-viewmode',
        className: 'inv-segmented--compact ide-viewmode-seg',
        ariaLabel: jt('ide.explode.viewModeLabel', 'File view mode'),
        value: 'code',
        options: [
          { value: 'code', label: jt('ide.explode.code', 'Code'), ariaLabel: showCode, tooltip: showCode },
          { value: 'exploded', label: jt('ide.explode.exploded', 'Exploded'), ariaLabel: showExploded, tooltip: showExploded },
        ],
      });
      seg = holder.firstElementChild;
      if (!seg) return;
      seg.addEventListener('inv-segmented-change', onSegChange);
      // The inventory barrel installs the picker handlers on the document; a page without it gets them here.
      if (!documentRef.__invSegmentedHandlersInstalled) uninstallSegmented = segmented.initSegmentedHandlers(seg);
      bar.appendChild(seg);
    }

    // render({ visible, mode }) — visible=false hides the whole bar (byte-clean
    // for non-TS/JS tabs and flag-off). mode marks the active segment.
    function render(opts) {
      if (disposed || !bar) return;
      const o = opts || {};
      if (!o.visible) {
        bar.classList.add('hidden');
        return;
      }
      build();
      bar.classList.remove('hidden');
      if (seg) segmented.sync(seg, o.mode === 'exploded' ? 'exploded' : 'code');
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      if (uninstallSegmented) uninstallSegmented();
      if (seg && seg.parentNode) seg.parentNode.removeChild(seg);
      seg = null;
      if (bar) bar.classList.add('hidden');
    }

    return { render, dispose };
  }

  return { createExplodeToggle };
});
