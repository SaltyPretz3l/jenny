(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererLifecycleAppearanceUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const fallbackEscapeHtml = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  function createLifecycleAppearanceUtils(deps) {
    const settings = deps || {};
    const state = settings.state;
    const constants = settings.constants || {};
    const callbacks = settings.callbacks || {};
    const fwd = settings.fwd || {};
    const call = settings.call || {};
    const windowObject = settings.window || (typeof window !== 'undefined' ? window : null);
    const documentObject = settings.document || (typeof document !== 'undefined' ? document : null);
    const appendClientLog = typeof settings.appendClientLog === 'function'
      ? settings.appendClientLog
      : function noopAppendClientLog() {};
    const escapeHtml = typeof settings.escapeHtml === 'function' ? settings.escapeHtml : fallbackEscapeHtml;
    const {
      APPEARANCE_STORAGE_KEY,
    } = constants;
    const {
      getDefaultAppearancePreferences,
      normalizeAppearancePreferences,
      applyAppearanceToDocument,
      saveStoredAppearancePreferences,
      getDefaultChatZoomPercent,
      applyChatZoomToDocument,
    } = callbacks;

    function saveAppearancePreferences(preferences = state.ui.appearance) {
      try {
        return saveStoredAppearancePreferences(windowObject.localStorage, preferences);
      } catch (error) {
        appendClientLog('WARN', 'appearance.preferences_write_failed', {
          message: error.message || String(error),
          storageKey: APPEARANCE_STORAGE_KEY,
        });
        return null;
      }
    }

    let activePreviewPaletteId = null;
    let previewSeq = 0;

    function applyAppearancePreferences(preferences, { persist = true } = {}) {
      const hadPreview = activePreviewPaletteId !== null;
      activePreviewPaletteId = null;
      previewSeq += 1;
      let normalized = normalizeAppearancePreferences(preferences);
      if (persist) {
        const saved = saveAppearancePreferences(normalized);
        if (!saved) {
          if (hadPreview) paintDocumentAppearance(normalizeAppearancePreferences(state.ui.appearance));
          return state.ui.appearance;
        }
        normalized = saved;
      }
      const sheets = globalThis.stylesheetLoaderUtils; // row 236 W1.1: a palette shows once its sheet has loaded or failed
      const effectivePaletteId = typeof globalThis.appearanceUtils?.resolveEffectivePaletteId === 'function'
        ? globalThis.appearanceUtils.resolveEffectivePaletteId(normalized, windowObject)
        : normalized.paletteId;
      if (sheets && !sheets.isPaletteStylesheetReady(effectivePaletteId)) {
        state.ui.appearance = normalized; // saved now; a later choice replaces this one before it shows
        sheets.ensurePaletteStylesheet(effectivePaletteId).then(() => state.ui.appearance === normalized && activePreviewPaletteId === null && showAppearance(normalized));
        return normalized;
      }
      return showAppearance(normalized);
    }

    function paintDocumentAppearance(normalized) {
      const applied = applyAppearanceToDocument(documentObject, normalized);
      globalThis.rendererPretextUtils?.invalidateAll?.();
      call.refreshActiveSurfaceEffect?.();
      globalThis.rendererMermaidThemeBridge?.refreshSharedMermaidTheme?.();
      if (
        typeof fwd.syncComposerVisualState === 'function'
        || typeof fwd.updateAssistantSpritePosition === 'function'
      ) {
        const refreshAppearanceSurfaces = () => {
          fwd.syncComposerVisualState?.();
          fwd.updateAssistantSpritePosition?.();
        };
        if (windowObject && typeof windowObject.requestAnimationFrame === 'function') {
          windowObject.requestAnimationFrame(refreshAppearanceSurfaces);
        } else {
          refreshAppearanceSurfaces();
        }
      }
      return applied;
    }

    function showAppearance(normalized) {
      state.ui.appearance = paintDocumentAppearance(normalized);
      return state.ui.appearance;
    }

    // Row 260 D3 A: live non-persisting palette preview on hover/keyboard focus.
    // Never writes localStorage and never mutates committed state.ui.appearance.
    function previewAppearancePalette(paletteId) {
      const committed = normalizeAppearancePreferences(state.ui.appearance);
      const previewPrefs = normalizeAppearancePreferences({ ...committed, paletteId, followSystemTheme: false });
      const targetId = previewPrefs.paletteId;
      const effectiveCommittedId = typeof globalThis.appearanceUtils?.resolveEffectivePaletteId === 'function'
        ? globalThis.appearanceUtils.resolveEffectivePaletteId(committed, windowObject)
        : committed.paletteId;
      if (targetId === effectiveCommittedId) {
        clearAppearancePalettePreview();
        return false;
      }
      if (activePreviewPaletteId === targetId) return true;
      activePreviewPaletteId = targetId;
      const seq = ++previewSeq;
      const sheets = globalThis.stylesheetLoaderUtils;
      if (sheets && !sheets.isPaletteStylesheetReady(targetId)) {
        sheets.ensurePaletteStylesheet(targetId).then(() => {
          if (seq === previewSeq && activePreviewPaletteId === targetId) {
            paintDocumentAppearance(previewPrefs);
          }
        });
        return true;
      }
      paintDocumentAppearance(previewPrefs);
      return true;
    }

    function clearAppearancePalettePreview() {
      const hadPreview = activePreviewPaletteId !== null;
      activePreviewPaletteId = null;
      previewSeq += 1;
      if (!hadPreview) return false;
      const committed = normalizeAppearancePreferences(state.ui.appearance);
      const sheets = globalThis.stylesheetLoaderUtils;
      if (sheets && !sheets.isPaletteStylesheetReady(committed.paletteId)) {
        const seq = previewSeq;
        sheets.ensurePaletteStylesheet(committed.paletteId).then(() => {
          if (seq === previewSeq && activePreviewPaletteId === null) {
            paintDocumentAppearance(committed);
          }
        });
        return true;
      }
      paintDocumentAppearance(committed);
      return true;
    }

    function refreshChatZoomLayout() {
      globalThis.rendererPretextUtils?.invalidateAll?.();
      const updateLayout = () => {
        fwd.updateComposerSafeOffset({
          force: true,
          syncViewport: true,
          preserveSurfaceEffectWidths: true,
        });
        fwd.updateAssistantSpritePosition();
      };
      if (windowObject && typeof windowObject.requestAnimationFrame === 'function') {
        windowObject.requestAnimationFrame(updateLayout);
      } else {
        updateLayout();
      }
      if (state.ui?.activeView === 'settings') {
        fwd.renderSettings();
      }
    }

    // Retired axis: keeps the document clear and state at 100 without writing
    // the persisted chatUi.zoomPercent (user state is preserved, just unused).
    async function applyChatZoomPercent(_percent) {
      state.ui.chatZoomPercent = applyChatZoomToDocument(documentObject, getDefaultChatZoomPercent());
      return state.ui.chatZoomPercent;
    }

    // App zoom steps for the Ctrl+wheel / Ctrl +/-/0 shortcuts. These drive
    // the same persisted windowUi.appZoomPercent the Settings select writes
    // (Electron webContents.setZoomFactor); the retired chat zoom no longer
    // has its own axis.
    const APP_ZOOM_DEFAULT = 110; // Mirrors services/shell-config-zoom-state.js.
    const APP_ZOOM_STEPS = [80, 90, 100, 110, 125, 150];

    function nextAppZoomPercent(current, direction) {
      const value = Number(current) || APP_ZOOM_DEFAULT;
      if (direction > 0) {
        return APP_ZOOM_STEPS.find((step) => step > value) ?? APP_ZOOM_STEPS[APP_ZOOM_STEPS.length - 1];
      }
      for (let index = APP_ZOOM_STEPS.length - 1; index >= 0; index -= 1) {
        if (APP_ZOOM_STEPS[index] < value) return APP_ZOOM_STEPS[index];
      }
      return APP_ZOOM_STEPS[0];
    }

    // Shortcut writes are optimistic and can overlap (a held Ctrl+=). Only the
    // newest write may settle the visible value; a failure rolls back to the
    // last persisted value, never to another write's optimistic one.
    let appZoomWriteSeq = 0;
    let appZoomWritesInFlight = 0;
    let committedAppZoomPercent = APP_ZOOM_DEFAULT;

    async function applyAppZoomPercent(percent) {
      const previousPercent = Number(state.ui?.appZoomPercent) || APP_ZOOM_DEFAULT;
      const requested = Number(percent) || APP_ZOOM_DEFAULT;
      if (requested === previousPercent) return previousPercent;
      if (appZoomWritesInFlight === 0) committedAppZoomPercent = previousPercent;
      const seq = ++appZoomWriteSeq;
      appZoomWritesInFlight += 1;
      state.ui.appZoomPercent = requested;
      try {
        const nextWindowUi = await windowObject?.jennyShell?.windowUi?.updateSettings?.({
          appZoomPercent: requested,
        });
        const applied = Number(nextWindowUi?.appZoomPercent);
        committedAppZoomPercent = Number.isFinite(applied) && applied > 0 ? applied : requested;
        if (seq === appZoomWriteSeq) state.ui.appZoomPercent = committedAppZoomPercent;
      } catch (error) {
        if (seq === appZoomWriteSeq) state.ui.appZoomPercent = committedAppZoomPercent;
        appendClientLog('WARN', 'app.zoom_update_failed', {
          message: error?.message || String(error || 'Could not update app zoom.'),
          zoomPercent: requested,
        });
        throw error;
      } finally {
        appZoomWritesInFlight -= 1;
      }
      const select = documentObject?.getElementById?.('appearanceAppZoomSelect');
      if (select && select.value !== String(state.ui.appZoomPercent)) {
        select.value = String(state.ui.appZoomPercent);
      }
      refreshChatZoomLayout();
      return state.ui.appZoomPercent;
    }

    async function adjustAppZoomPercent(direction) {
      const stepDirection = Number(direction);
      if (!Number.isFinite(stepDirection) || stepDirection === 0) {
        return Number(state.ui?.appZoomPercent) || APP_ZOOM_DEFAULT;
      }
      return applyAppZoomPercent(nextAppZoomPercent(state.ui?.appZoomPercent, stepDirection));
    }

    async function resetAppZoomPercent() {
      return applyAppZoomPercent(APP_ZOOM_DEFAULT);
    }

    // Row 88 D8: the Jenny chat's settings tools read and change palette, typography, text size
    // and chat width through main's one-shot appearance relay. A change goes through
    // applyAppearancePreferences with the merged stored preferences, exactly what the Settings
    // appearance controls write; the reply carries the values now in effect (a refused save shows
    // the old value, which main reports as a failed apply). Option lists are the model presets the
    // Settings option sources use, so no Settings page has to be mounted. Never throws.
    const RELAY_FIELDS = [
      ['paletteId', 'getPalettePresets'], ['typographyId', 'getTypographyPresets'],
      ['fontScaleId', 'getFontScalePresets'], ['chatWidthId', 'getChatWidthPresets'],
    ];
    const RELAY_REQUEST_ID = /^ar_[0-9]{1,12}$/;
    function appearanceModel() {
      return settings.appearanceModel || globalThis.appearanceUtils
        || (typeof require === 'function' ? require('../../shared/appearance-utils') : null);
    }
    function relaySnapshot() {
      const model = appearanceModel();
      const current = normalizeAppearancePreferences(state.ui.appearance);
      const values = {};
      const options = {};
      for (const [field, getter] of RELAY_FIELDS) {
        values[field] = String(current[field]);
        options[field] = (model[getter]() || []).map((preset) => ({ value: String(preset.id), label: String(preset.label || preset.id) }));
      }
      return { values, options };
    }
    function relayApply(requested) {
      const source = requested && typeof requested === 'object' && !Array.isArray(requested) ? requested : null;
      const keys = source ? Object.keys(source) : [];
      const { options } = relaySnapshot();
      const allowed = keys.length > 0 && keys.every((key) => Array.isArray(options[key])
        && typeof source[key] === 'string' && options[key].some((option) => option.value === source[key]));
      if (!allowed) return false;
      // Picking a palette ends "follow system theme", as it does in Settings.
      applyAppearancePreferences({ ...state.ui.appearance, ...source, ...('paletteId' in source && { followSystemTheme: false }) });
      if (state.ui?.activeView === 'settings') fwd.renderSettings?.();
      return true;
    }
    function handleAppearanceRelayRequest(payload) {
      const requestId = payload && typeof payload.request_id === 'string' ? payload.request_id : '';
      const respond = windowObject?.jennyShell?.appearance?.respondRelay;
      if (!RELAY_REQUEST_ID.test(requestId) || typeof respond !== 'function') return;
      let reply;
      try {
        if (payload.op === 'read') reply = { request_id: requestId, ok: true, ...relaySnapshot() };
        else if (payload.op === 'apply') {
          reply = relayApply(payload.values)
            ? { request_id: requestId, ok: true, ...relaySnapshot() }
            : { request_id: requestId, ok: false, reason: 'invalid_value' };
        } else reply = { request_id: requestId, ok: false, reason: 'unavailable' };
      } catch (error) {
        appendClientLog('WARN', 'appearance.relay_failed', { message: error?.message || String(error) });
        reply = { request_id: requestId, ok: false, reason: 'unavailable' };
      }
      try {
        Promise.resolve(respond(reply)).catch(() => {});
      } catch (_error) { /* an unsendable reply degrades to main's timeout */ }
    }
    let relayUnsubscribe = null;
    let systemThemeListener = null;
    function handleSystemThemeChanged(event) {
      const latest = normalizeAppearancePreferences(event?.detail?.preferences || state.ui.appearance);
      if (latest.followSystemTheme !== true || activePreviewPaletteId !== null) return;
      state.ui.appearance = latest;
      const effectivePaletteId = typeof appearanceModel()?.resolveEffectivePaletteId === 'function'
        ? appearanceModel().resolveEffectivePaletteId(latest, windowObject)
        : latest.paletteId;
      const sheets = globalThis.stylesheetLoaderUtils;
      const finish = () => {
        if (activePreviewPaletteId !== null) return;
        paintDocumentAppearance(latest);
        if (state.ui?.activeView === 'settings') fwd.renderSettings?.();
      };
      if (sheets && !sheets.isPaletteStylesheetReady(effectivePaletteId)) {
        sheets.ensurePaletteStylesheet(effectivePaletteId).then(finish);
      } else {
        finish();
      }
    }
    function bindAppearanceRelay() {
      if (!systemThemeListener && typeof windowObject?.addEventListener === 'function') {
        systemThemeListener = handleSystemThemeChanged;
        windowObject.addEventListener('jenny:system-theme-changed', systemThemeListener);
      }
      if (relayUnsubscribe) return disposeAppearanceRelay;
      const subscribe = windowObject?.jennyShell?.appearance?.onRelayRequest;
      if (typeof subscribe !== 'function') return disposeAppearanceRelay;
      try {
        relayUnsubscribe = subscribe(handleAppearanceRelayRequest) || (() => {});
      } catch (_error) {
        relayUnsubscribe = null;
      }
      return disposeAppearanceRelay;
    }
    function disposeAppearanceRelay() {
      if (systemThemeListener && typeof windowObject?.removeEventListener === 'function') {
        windowObject.removeEventListener('jenny:system-theme-changed', systemThemeListener);
      }
      systemThemeListener = null;
      const unsubscribe = relayUnsubscribe;
      relayUnsubscribe = null;
      if (typeof unsubscribe === 'function') { try { unsubscribe(); } catch (_error) { /* best effort */ } }
    }

    // True when Reset Appearance would change nothing: the Appearance page's rows are at their defaults.
    function isDefaultAppearancePreferences(preferences) {
      const normalized = normalizeAppearancePreferences(preferences);
      const defaults = getDefaultAppearancePreferences();
      return appearanceModel().APPEARANCE_PAGE_KEYS.every((key) => normalized[key] === defaults[key]);
    }

    function buildSelectOptionMarkup(options, activeValue) {
      return (Array.isArray(options) ? options : [])
        .map((option) => {
          const value = String(option?.id || '');
          const selected = value === String(activeValue || '');
          return `<option value="${escapeHtml(value)}"${selected ? ' selected' : ''}>${escapeHtml(option?.label || value)}</option>`;
        })
        .join('');
    }

    return {
      // The chat shortcuts keep their historical callback names but now drive
      // app zoom.
      adjustChatZoomPercent: adjustAppZoomPercent,
      adjustAppZoomPercent,
      applyAppearancePreferences,
      previewAppearancePalette,
      clearAppearancePalettePreview,
      applyAppZoomPercent,
      applyChatZoomPercent,
      bindAppearanceRelay,
      disposeAppearanceRelay,
      buildSelectOptionMarkup,
      isDefaultAppearancePreferences,
      refreshChatZoomLayout,
      resetAppZoomPercent,
      resetChatZoomPercent: resetAppZoomPercent,
      saveAppearancePreferences,
    };
  }

  return {
    createLifecycleAppearanceUtils,
  };
});
