/* renderer/features/renderer-dashboard-manager-layout.js
 * The Home dashboard's layout controls: edit mode (move, hide and restore widgets), the focus-mode
 * toggle and its hotkey, and the config writes they make. Split out of renderer-dashboard-manager.js
 * (row 236 W2.3).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-dashboard-manager-state'));
    return;
  }
  root.rendererDashboardManagerLayout = factory(root.rendererDashboardManagerState);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stateUtils) {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils) || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const { asObject } = stateUtils;

  function noop() {}

  // ctx: { state, registry, actionButton, documentRef, shell, homeDashboardGrid, homeDashboardRail,
  //   appendClientLog, paint, repaintIfHomeActive, applyHomeConfigPayload, isHomeActive }
  function createLayoutControls(ctx) {
    const { state, registry, actionButton, documentRef, shell, homeDashboardGrid, homeDashboardRail,
      appendClientLog, paint, repaintIfHomeActive, applyHomeConfigPayload, isHomeActive } = ctx;

    function isEditMode() {
      return state.ui?.dashboardEditMode === true;
    }

    function buildEditToolbar(widget) {
      if (typeof actionButton !== 'function') {
        return '';
      }
      const name = widget.title || widget.id;
      return ''
        + actionButton({
          plain: true, className: 'dashboard-card__edit-btn', label: '↑',
          ariaLabel: jt('dashboard.widgets.layout.moveEarlier', 'Move {name} earlier', { name }),
          title: jt('dashboard.widgets.layout.moveEarlier', 'Move {name} earlier', { name }),
          dataset: { 'widget-edit': 'up', 'widget-id': widget.id },
        })
        + actionButton({
          plain: true, className: 'dashboard-card__edit-btn', label: '↓',
          ariaLabel: jt('dashboard.widgets.layout.moveLater', 'Move {name} later', { name }),
          title: jt('dashboard.widgets.layout.moveLater', 'Move {name} later', { name }),
          dataset: { 'widget-edit': 'down', 'widget-id': widget.id },
        })
        + actionButton({
          plain: true, className: 'dashboard-card__edit-btn', label: jt('common.hide', 'Hide'),
          ariaLabel: jt('dashboard.widgets.layout.hideWidget', 'Hide {name}', { name }),
          title: jt('dashboard.widgets.layout.hideWidget', 'Hide {name}', { name }),
          dataset: { 'widget-edit': 'hide', 'widget-id': widget.id },
        });
    }

    // In edit mode, hidden-but-registered widgets get a restore strip in a
    // sibling element below the grid (the registry's orphan sweep owns the
    // grid's children, so the strip cannot live inside it).
    function renderHiddenStrip() {
      if (!homeDashboardGrid?.parentNode || !documentRef) {
        return;
      }
      let strip = homeDashboardGrid.parentNode.querySelector('#homeDashboardHiddenStrip');
      const hidden = Array.isArray(state.homeConfig?.widgets?.hidden)
        ? state.homeConfig.widgets.hidden
        : [];
      const known = new Map((registry?.list?.() || []).map((widget) => [widget.id, widget]));
      const entries = hidden.filter((id) => known.has(id));
      if (!isEditMode() || !entries.length || typeof actionButton !== 'function') {
        strip?.remove();
        return;
      }
      if (!strip) {
        strip = documentRef.createElement('div');
        strip.id = 'homeDashboardHiddenStrip';
        strip.className = 'dashboard-hidden-strip';
        strip.addEventListener('click', (event) => {
          const trigger = event?.target?.closest?.('[data-widget-edit]');
          if (trigger) {
            handleWidgetEdit(trigger.dataset.widgetEdit, String(trigger.dataset.widgetId || ''));
          }
        });
        homeDashboardGrid.parentNode.insertBefore(strip, homeDashboardGrid.nextSibling);
      }
      const stripKey = entries.join('|');
      if (strip.dataset.stripKey === stripKey) {
        return;
      }
      strip.dataset.stripKey = stripKey;
      strip.innerHTML = '<span class="dashboard-hidden-strip__label">' + escapeHtml(jt('dashboard.widgets.layout.hiddenLabel', 'Hidden:')) + '</span>'
        + entries.map((id) => actionButton({
          plain: true, className: 'dashboard-card__edit-btn',
          label: jt('dashboard.widgets.layout.showWidget', 'Show {name}', { name: known.get(id).title || id }),
          dataset: { 'widget-edit': 'show', 'widget-id': id },
        })).join('');
    }

    // Optimistic flip (instant dim), then persist. A refused write restores the
    // prior mode; only the latest toggle's echo may land, so a slow first echo
    // cannot undo a second flip.
    let focusToggleSeq = 0;
    function toggleFocusMode() {
      const previous = state.homeConfig?.focusMode === true;
      const seq = ++focusToggleSeq;
      state.homeConfig = { ...(asObject(state.homeConfig) || {}), focusMode: !previous };
      paint();
      persistHomeConfig({ focusMode: !previous }, 'home.focus_mode_persist_failed', {
        isCurrent: () => seq === focusToggleSeq,
        onFailure: () => { state.homeConfig = { ...(asObject(state.homeConfig) || {}), focusMode: previous }; },
      });
    }

    // Writes a home config patch and adopts the echo, repainting only when the
    // echo changed what is on screen.
    function persistHomeConfig(patch, logEvent, { isCurrent = () => true, onFailure = noop } = {}) {
      const updateConfig = shell?.home?.updateConfig;
      if (typeof updateConfig !== 'function') {
        return;
      }
      Promise.resolve(updateConfig(patch))
        .then((config) => {
          if (!config || !isCurrent()) return;
          const before = JSON.stringify(state.homeConfig);
          applyHomeConfigPayload(config);
          if (JSON.stringify(state.homeConfig) !== before) repaintIfHomeActive();
        })
        .catch((error) => {
          appendClientLog('WARN', logEvent, { message: String(error?.message || error || '') });
          if (!isCurrent()) return;
          onFailure();
          repaintIfHomeActive();
        });
    }

    function isEditableTarget(target) {
      const tag = String(target?.tagName || '').toLowerCase();
      return tag === 'input' || tag === 'textarea' || tag === 'select'
        || target?.isContentEditable === true;
    }

    function handleFocusHotkey(event) {
      // Auto-repeat of a held chord would flip (and persist) once per repeat.
      if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey || event.repeat) {
        return;
      }
      if (String(event.key || '').toLowerCase() !== 'f') {
        return;
      }
      if (!isHomeActive() || isEditableTarget(event.target)) {
        return;
      }
      event.preventDefault();
      toggleFocusMode();
    }

    function handleStripClick(event) {
      if (event?.target?.closest?.('[data-dashboard-focus-toggle]')) {
        toggleFocusMode();
        return;
      }
      if (event?.target?.closest?.('[data-dashboard-edit-toggle]')) {
        if (!asObject(state.ui)) {
          state.ui = {};
        }
        state.ui.dashboardEditMode = state.ui.dashboardEditMode !== true;
        paint();
      }
    }

    function persistWidgetsConfig(patch) {
      persistHomeConfig({ widgets: patch }, 'home.widget_layout_persist_failed');
    }

    function handleWidgetEdit(action, widgetId) {
      const widgets = asObject(state.homeConfig?.widgets) || { order: [], hidden: [] };
      const hidden = Array.isArray(widgets.hidden) ? [...widgets.hidden] : [];
      if (action === 'hide') {
        if (!hidden.includes(widgetId)) {
          hidden.push(widgetId);
        }
        persistWidgetsConfig({ hidden });
        return;
      }
      if (action === 'show') {
        persistWidgetsConfig({ hidden: hidden.filter((id) => id !== widgetId) });
        return;
      }
      if (action !== 'up' && action !== 'down') {
        return;
      }
      // Swap with the nearest visible card in the SAME column (the rail and the
      // main grid are separate hosts), then persist the full order including
      // hidden ids, so a restored card returns to its old place.
      const hostOf = (id) => (registry?.list?.().find((entry) => entry.id === id)?.slot === 'rail'
        ? homeDashboardRail || homeDashboardGrid
        : homeDashboardGrid);
      const visible = registry?.listRenderableIds?.({ state, widgetsConfig: widgets }) || [];
      const peers = visible.filter((id) => hostOf(id) === hostOf(widgetId));
      const index = peers.indexOf(widgetId);
      const target = peers[action === 'up' ? index - 1 : index + 1];
      if (index === -1 || !target) {
        return;
      }
      const order = registry.listRenderableIds({ state, widgetsConfig: { ...widgets, hidden: [] } });
      const from = order.indexOf(widgetId);
      const to = order.indexOf(target);
      [order[from], order[to]] = [order[to], order[from]];
      persistWidgetsConfig({ order });
    }

    function handleGridClick(event) {
      const editTrigger = event?.target?.closest?.('[data-widget-edit]');
      if (editTrigger) {
        handleWidgetEdit(editTrigger.dataset.widgetEdit, String(editTrigger.dataset.widgetId || ''));
      }
    }

    return {
      isEditMode: isEditMode,
      buildEditToolbar: buildEditToolbar,
      renderHiddenStrip: renderHiddenStrip,
      handleFocusHotkey: handleFocusHotkey,
      handleStripClick: handleStripClick,
      handleGridClick: handleGridClick,
      toggleFocusMode: toggleFocusMode,
    };
  }

  return { createLayoutControls: createLayoutControls };
});
