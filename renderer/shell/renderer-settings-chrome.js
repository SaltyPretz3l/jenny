(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsChrome = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const settingsComposerMeasure = (typeof globalThis !== 'undefined' && globalThis.rendererSettingsComposerMeasure)
    || (typeof require === 'function' ? require('./renderer-settings-composer-measure') : null)
    || {};

  function positionPopover(button, popover, windowRef) {
    if (!button || !popover || !windowRef || typeof button.getBoundingClientRect !== 'function') {
      return;
    }
    const buttonRect = button.getBoundingClientRect();
    const popoverRect = popover.getBoundingClientRect();
    const viewportWidth = Number(windowRef.innerWidth || 0) || 0;
    const top = Math.max(buttonRect.top - popoverRect.height - 10, 16);
    const left = Math.min(
      Math.max(buttonRect.left, 16),
      Math.max(viewportWidth - popoverRect.width - 16, 16)
    );
    popover.style.top = `${top}px`;
    popover.style.left = `${left}px`;
  }

  function createComposerPopoverRenderer(deps) {
    const state = deps?.state || {};
    const windowRef = deps?.windowRef || (typeof globalThis !== 'undefined' ? globalThis : {});
    const { composerAttachMenu, composerAttachShortcut } = deps?.dom || {};
    function renderComposerPopover() {
      const open = Boolean(state.ui?.composerPopoverOpen);
      if (!composerAttachMenu || !composerAttachShortcut) return;
      composerAttachMenu.classList.toggle('hidden', !open);
      composerAttachShortcut.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (!open) return;
      positionPopover(composerAttachShortcut, composerAttachMenu, windowRef);
    }
    function dispose() {}
    return { renderComposerPopover, dispose };
  }

  function createSettingsRenderer(deps) {
    const { state, composerLayoutRuntime } = deps;
    const windowRef = deps.windowRef || globalThis;
    const {
      composerModelSelect, composerEffortSelect, chatInput,
      composerAttachMenu, composerAttachShortcut,
    } = deps.dom;
    const {
      getCurrentRuntimePreferences, getRuntimePreferencesFromSession = null,
      buildModelOptionMarkup, buildSelectOptionMarkup,
      getChatZoomOptions = function fallbackGetChatZoomOptions() { return []; },
      normalizeChatZoomPercent = function fallbackNormalizeChatZoomPercent(value) { return Number(value) || 100; },
      resolveComposerModelSelectWidth, updateComposerSafeOffset,
    } = deps.callbacks;
    const overlayRenderer = createComposerPopoverRenderer({
      state,
      windowRef,
      dom: {
        composerAttachMenu,
        composerAttachShortcut,
      },
    });
    const composerMeasure = settingsComposerMeasure.createComposerMeasure?.({
      state, composerLayoutRuntime, chatInput,
      resolveComposerModelSelectWidth, updateComposerSafeOffset,
    }) || {};
    function renderComposerCarriers() {
      const models = Array.isArray(state.modelList?.data) ? state.modelList.data : [];
      const defaultChat = globalThis.rendererComposerModelPickerUtils?.resolveDefaultChatModel?.(state) || {
        model: String(state.status?.model || state.modelList?.active_model || '').trim(),
        engineType: String(state.status?.engine || state.status?.engine_type || state.modelList?.engine_type || '').trim().toLowerCase(),
      };
      const runtimePreferences = getCurrentRuntimePreferences();
      // "Use default" (value '') runs on this model; the effort control reads it
      // from here to offer that model's efforts. Stamped before the rebuild so
      // the rebuild's mutation-driven reconcile sees the current pair.
      composerModelSelect.dataset.backendModel = defaultChat.model;
      composerModelSelect.dataset.backendEngineType = defaultChat.engineType;
      // Split view W2-2a: pane 0's rail carriers carry pane 0's session (one pane: the current preferences).
      const composerPreferences = globalThis.rendererRenderPipelineChromeUtils?.resolvePaneRuntimePreferences?.({ state, sessionId: globalThis.rendererPaneVisibilityUtils?.resolvePaneSessionId?.(state, 0), fromSession: getRuntimePreferencesFromSession, current: () => runtimePreferences }) || runtimePreferences;
      composerModelSelect.innerHTML = buildModelOptionMarkup(models, composerPreferences.preferredModel, {
        compact: true,
      });
      composerModelSelect.value = composerPreferences.preferredModel;
      globalThis.rendererComposerModelPicker?.instance?.syncPill?.();
      composerEffortSelect.dataset.requestedEffort = String(composerPreferences.reasoningEffort || '');
      composerEffortSelect.value = composerPreferences.reasoningEffort;
      // The Force-local posture (dot, row, tooltip) belongs to the offline manager; painting it here as well
      // lets a Quick Settings change show on the next render pass instead of the next offline refresh.
      if (state.offline) globalThis.rendererOfflineUtils?.renderComposerPosture?.(state.offline);
    }

    let pageRenderer = null;
    let pageLoad = null;
    let dirty = false;
    let disposed = false;
    const readyCallbacks = [];

    function whenSettingsPageReady(fn) {
      if (disposed) return;
      if (pageRenderer) fn();
      else readyCallbacks.push(fn);
    }

    function ensureSettingsPage() {
      if (disposed) return Promise.resolve(null);
      if (pageRenderer) return Promise.resolve(pageRenderer);
      if (pageLoad) return pageLoad;
      const scripts = Array.isArray(windowRef.rendererSettingsScriptManifest) ? windowRef.rendererSettingsScriptManifest : [];
      // Start the whole batch synchronously: async=false preserves document order.
      // A missing predecessor invalidates later evaluation-time captures too.
      const loads = scripts.map(([src, name], index) => {
        const isReady = () => scripts.slice(0, index + 1).every(([, globalName]) => Boolean(windowRef[globalName]));
        try {
          return Promise.resolve(windowRef.scriptLoaderUtils?.ensureScript?.({ src, isReady }))
            .then((loaded) => loaded === true, () => false);
        } catch (_error) {
          return Promise.resolve(false);
        }
      });
      pageLoad = Promise.all(loads).then((results) => {
        if (disposed) return null;
        const failed = scripts.findIndex(([, name], index) => !results[index] || !windowRef[name]);
        if (failed >= 0 || !scripts.length) {
          deps.callbacks.appendClientLog?.('WARN', 'settings.page_load_failed', { src: scripts[failed]?.[0] || '' });
          // Only entries that resolved false lost their ensureScript cache; a cached
          // success must keep its global or a retry can never re-inject it.
          scripts.forEach(([, name], index) => { if (!results[index]) delete windowRef[name]; });
          return null;
        }
        pageRenderer = windowRef.rendererSettingsUtils.createSettingsRenderer(deps);
        // One throwing callback must not drop the ones queued behind it.
        readyCallbacks.splice(0).forEach((fn) => {
          try { fn(); } catch (error) { deps.callbacks.appendClientLog?.('WARN', 'settings.page_ready_callback_failed', { message: String(error?.message || error) }); }
        });
        return pageRenderer;
      }).finally(() => { pageLoad = null; });
      return pageLoad;
    }

    // Tears down the Appearance effect preview (the page renderer's dispose
    // releases only that), so its rAF never runs behind a closed Settings view.
    function releasePreview() {
      pageRenderer?.dispose?.();
    }

    let loadFailed = false;
    let wasOnSettings = false;
    function renderSettings() {
      if (disposed) return;
      // The composer carriers never wait for the page (direct callers on chat rely on this).
      renderComposerCarriers();
      const onSettings = state.ui.activeView === 'settings';
      if (pageRenderer) {
        // Off Settings the page waits: entering Settings renders it in full.
        if (!onSettings) {
          releasePreview();
          dirty = true;
          return;
        }
        dirty = false;
        pageRenderer.renderSettings();
        return;
      }
      dirty = true;
      // A failed load is retried on the next Settings activation, not on every render pass.
      if (onSettings && !wasOnSettings) loadFailed = false;
      wasOnSettings = onSettings;
      if (onSettings && !loadFailed) {
        ensureSettingsPage().then((page) => {
          if (!page) loadFailed = true;
          else if (dirty && !disposed) renderSettings();
        });
      }
    }

    function dispose() {
      pageRenderer?.dispose?.();
      overlayRenderer.dispose?.();
      composerMeasure.dispose?.();
      disposed = true;
      readyCallbacks.length = 0;
    }

    return {
      renderSettings,
      renderComposerCarriers,
      releasePreview,
      renderComposerPopover: (...args) => overlayRenderer.renderComposerPopover?.(...args),
      syncComposerInputHeight: (...args) => composerMeasure.syncComposerInputHeight?.(...args),
      measureInlineTextWidth: (...args) => composerMeasure.measureInlineTextWidth?.(...args),
      ensureSettingsPage,
      whenSettingsPageReady,
      isSettingsPageLoaded: () => Boolean(pageRenderer),
      dispose,
    };
  }

  return { createSettingsRenderer, createComposerPopoverRenderer };
});
