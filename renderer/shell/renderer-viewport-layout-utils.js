(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererViewportLayoutUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const SAFE_OFFSET_MINIMUM_PX = 28;
  // A change this small is measurement noise between layouts (hero to thread), not a move anyone can see.
  const SAFE_OFFSET_NOISE_PX = 1;
  // Parked in pendingResizeFrame between scheduling a coalesced resize measurement
  // and recording its real rAF handle, so a synchronously-invoked rAF can clear the
  // marker without a late handle assignment clobbering it back to a non-zero value.
  const RESIZE_FRAME_SCHEDULED = -1;

  function createViewportLayoutUtils(deps) {
    const settings = deps || {};
    const state = settings.state || { ui: {} };
    const dom = settings.dom || {};
    const callbacks = settings.callbacks || {};
    const chatView = dom.chatView || null;
    const chatSurfaceEffects = dom.chatSurfaceEffects || null;
    const chatSurfaceEffectLeft = dom.chatSurfaceEffectLeft || null;
    const chatThreadStage = dom.chatThreadStage || null;
    const chatThreadColumn = dom.chatThreadColumn || null;
    const composerWrap = dom.composerWrap || null;
    const getCurrentSessionMessages = typeof callbacks.getCurrentSessionMessages === 'function'
      ? callbacks.getCurrentSessionMessages
      : () => [];
    const scheduleMessageViewportSync = typeof callbacks.scheduleMessageViewportSync === 'function'
      ? callbacks.scheduleMessageViewportSync
      : function noopScheduleMessageViewportSync() {};
    const layoutRuntime = {
      threadColumnWidth: 0,
      columnResized: false,
      measureCanvas: null,
      measureContext: null,
      resizeObserver: null,
      pendingResizeFrame: 0,
      viewportHeight: 0,
      safeOffset: 0,
      appliedSafeOffset: null, // what the custom properties on #chatView hold now (null: never written)
      appliedStageHeight: 0,
      appliedDockRoom: 0,
      pendingNoiseWrite: null,
      chatSurfaceEffectLeftWidth: 0,
      chatSurfaceEffectRightWidth: 0,
    };

    function requestLayoutFrame(callback) {
      if (typeof requestAnimationFrame === 'function') {
        return requestAnimationFrame(callback);
      }
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        return window.requestAnimationFrame(callback);
      }
      // No-rAF fallback fires synchronously (not via setTimeout) so the sentinel
      // reset inside the resize callback lands before the handle is recorded --
      // deferring it would defeat the RESIZE_FRAME_SCHEDULED coalescing guard.
      callback();
      return 0;
    }

    function cancelLayoutFrame(handle) {
      if (!handle) {
        return;
      }
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(handle);
        return;
      }
      if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(handle);
      }
    }

    function getRootStyle() {
      if (typeof document === 'undefined' || !document.documentElement) {
        return null;
      }
      return document.documentElement.style || null;
    }

    function updateAppWindowHeight() {
      const rootStyle = getRootStyle();
      const nextViewportHeight =
        typeof window === 'undefined'
          ? 0
          : Math.max(Math.ceil(Number(window.innerHeight) || 0), 0);
      if (!rootStyle || !nextViewportHeight) {
        return false;
      }
      if (layoutRuntime.viewportHeight === nextViewportHeight) {
        return false;
      }
      layoutRuntime.viewportHeight = nextViewportHeight;
      rootStyle.setProperty('--app-window-height', `${nextViewportHeight}px`);
      return true;
    }

    function setStyleProperty(target, name, value) {
      if (!target || !target.style || typeof target.style.setProperty !== 'function') {
        return;
      }
      target.style.setProperty(name, value);
    }

    function clearStyleProperty(target, name) {
      if (!target || !target.style) {
        return;
      }
      if (typeof target.style.removeProperty === 'function') {
        target.style.removeProperty(name);
        return;
      }
      if (typeof target.style.setProperty === 'function') {
        target.style.setProperty(name, '');
      }
    }

    function clearChatSurfaceEffectWidths() {
      const alreadyCleared =
        layoutRuntime.chatSurfaceEffectLeftWidth === 0
        && layoutRuntime.chatSurfaceEffectRightWidth === 0
        && !String(chatSurfaceEffects?.style?.getPropertyValue?.('--chat-surface-effect-left-width') || '').trim()
        && !String(chatSurfaceEffects?.style?.getPropertyValue?.('--chat-surface-effect-right-width') || '').trim();
      layoutRuntime.chatSurfaceEffectLeftWidth = 0;
      layoutRuntime.chatSurfaceEffectRightWidth = 0;
      if (alreadyCleared) {
        return;
      }
      clearStyleProperty(chatSurfaceEffects, '--chat-surface-effect-left-width');
      clearStyleProperty(chatSurfaceEffects, '--chat-surface-effect-right-width');
    }

    function updateChatSurfaceEffectWidths() {
      if (
        !chatSurfaceEffects
        || !chatSurfaceEffectLeft
        || !chatThreadColumn
        || typeof chatSurfaceEffects.getBoundingClientRect !== 'function'
        || typeof chatThreadColumn.getBoundingClientRect !== 'function'
      ) {
        clearChatSurfaceEffectWidths();
        return false;
      }

      const layerRect = chatSurfaceEffects.getBoundingClientRect();
      const threadRect = chatThreadColumn.getBoundingClientRect();
      if (
        !Number.isFinite(layerRect.left)
        || !Number.isFinite(layerRect.right)
        || !Number.isFinite(threadRect.left)
        || !Number.isFinite(threadRect.right)
        || !(layerRect.right > layerRect.left)
      ) {
        clearChatSurfaceEffectWidths();
        return false;
      }

      const nextLeftWidth = Math.max(Math.round(threadRect.left - layerRect.left), 0);
      const nextRightWidth = Math.max(Math.round(layerRect.right - threadRect.right), 0);
      const widthsChanged =
        layoutRuntime.chatSurfaceEffectLeftWidth !== nextLeftWidth
        || layoutRuntime.chatSurfaceEffectRightWidth !== nextRightWidth;

      layoutRuntime.chatSurfaceEffectLeftWidth = nextLeftWidth;
      layoutRuntime.chatSurfaceEffectRightWidth = nextRightWidth;
      if (!widthsChanged) {
        return false;
      }
      setStyleProperty(chatSurfaceEffects, '--chat-surface-effect-left-width', `${nextLeftWidth}px`);
      setStyleProperty(chatSurfaceEffects, '--chat-surface-effect-right-width', `${nextRightWidth}px`);
      return true;
    }

    function getComposerSafeOffset() {
      return layoutRuntime.safeOffset || 0;
    }

    function measureComposerSafeOffset() {
      if (!chatView || !chatThreadStage || !composerWrap) {
        return null;
      }
      const viewRect = chatView.getBoundingClientRect();
      const stageRect = chatThreadStage.getBoundingClientRect();
      const composerRect = composerWrap.getBoundingClientRect();
      if (
        !Number(viewRect.height)
        || !Number(stageRect.height)
        || !Number(composerRect.height)
      ) {
        return null;
      }
      layoutRuntime.measuredStageHeight = Math.round(stageRect.height);
      // The dock's own room: thread top to message box. Opening the dock shrinks the stage, never this, so a
      // card sized from it does not resize itself.
      const dockRoom = Math.round(composerRect.top - stageRect.top);
      layoutRuntime.measuredDockRoom = dockRoom > 0 ? dockRoom : layoutRuntime.measuredStageHeight;
      const stageBottom = Number.isFinite(stageRect.bottom) ? stageRect.bottom : (stageRect.top + stageRect.height);
      // Row 206 C11: an open permission dock is a row between the stage and the message box, not a gap to pad.
      const dock = composerWrap.previousElementSibling;
      const lowerRect = dock && dock.hidden !== true && dock.hasAttribute?.('data-approval-dock') ? dock.getBoundingClientRect() : composerRect;
      const composerTop = Number.isFinite(lowerRect.top) ? lowerRect.top : 0;
      const stageToComposerGap = Math.max(Math.ceil(composerTop - stageBottom), 0);
      return Math.max(stageToComposerGap + SAFE_OFFSET_MINIMUM_PX, SAFE_OFFSET_MINIMUM_PX);
    }

    // The custom properties inherit into the whole chat subtree: writing a new value restyles every
    // descendant (25-60 ms on a long chat), so a one-pixel change waits until the frame that paints is done.
    function writeSafeOffsetProperties() {
      layoutRuntime.appliedSafeOffset = layoutRuntime.safeOffset;
      layoutRuntime.appliedStageHeight = layoutRuntime.stageHeight;
      layoutRuntime.appliedDockRoom = layoutRuntime.dockRoom;
      chatView.style.setProperty('--composer-safe-offset', `${layoutRuntime.safeOffset}px`);
      chatView.style.setProperty('--empty-hero-stage-bottom', `${layoutRuntime.safeOffset}px`);
      // Row 101 live box: the reasoning box fills the visible thread height.
      chatView.style.setProperty('--chat-thread-viewport-h', `${layoutRuntime.stageHeight}px`);
      chatView.style.setProperty('--chat-dock-room-h', `${layoutRuntime.dockRoom}px`);
    }

    function cancelNoiseWrite() {
      const pending = layoutRuntime.pendingNoiseWrite;
      if (!pending) return;
      layoutRuntime.pendingNoiseWrite = null;
      cancelLayoutFrame(pending.frame);
      if (pending.timer) clearTimeout(pending.timer);
    }

    function writeSafeOffsetOrDefer() {
      const applied = layoutRuntime.appliedSafeOffset;
      if (
        applied !== null
        && layoutRuntime.safeOffset === applied
        && layoutRuntime.stageHeight === layoutRuntime.appliedStageHeight
        && layoutRuntime.dockRoom === layoutRuntime.appliedDockRoom
      ) {
        cancelNoiseWrite();
        return;
      }
      const noise = applied !== null
        && Math.abs(layoutRuntime.safeOffset - applied) <= SAFE_OFFSET_NOISE_PX
        && Math.abs(layoutRuntime.stageHeight - layoutRuntime.appliedStageHeight) <= SAFE_OFFSET_NOISE_PX
        && Math.abs(layoutRuntime.dockRoom - layoutRuntime.appliedDockRoom) <= SAFE_OFFSET_NOISE_PX;
      if (!noise) {
        cancelNoiseWrite();
        writeSafeOffsetProperties();
        return;
      }
      if (layoutRuntime.pendingNoiseWrite) return; // the pending write reads the latest values
      const pending = { frame: 0, timer: 0, fired: false };
      layoutRuntime.pendingNoiseWrite = pending;
      const frame = requestLayoutFrame(() => {
        pending.fired = true;
        pending.frame = 0;
        if (layoutRuntime.pendingNoiseWrite !== pending) return;
        pending.timer = setTimeout(() => {
          if (layoutRuntime.pendingNoiseWrite !== pending) return;
          layoutRuntime.pendingNoiseWrite = null;
          writeSafeOffsetProperties();
        }, 0);
      });
      if (!pending.fired && layoutRuntime.pendingNoiseWrite === pending) {
        pending.frame = frame;
      }
    }

    function updateComposerSafeOffset(options = {}) {
      // No chat on screen, or entering Chat (rects still zero, or the composer's next-frame
      // pass measures with force): reads here would force a layout mid-switch.
      const live = (globalThis.rendererChatSurfaceLiveUtils || {}).isChatSurfaceLive?.(state) ?? (state.ui.activeView === 'chat');
      if (!live || (state.ui.activeView === 'chat' && (state.ui.composerMeasureAfterFrame || chatView?.classList?.contains('hidden')))) {
        updateAppWindowHeight();
        return;
      }
      const viewportHeightChanged = updateAppWindowHeight();
      const preserveSurfaceEffectWidths = options && options.preserveSurfaceEffectWidths === true;
      // Every read before the effect widths are written: one layout, not two.
      const nextSafeOffset = measureComposerSafeOffset();
      const chatSurfaceEffectWidthsChanged = preserveSurfaceEffectWidths
        ? false
        : updateChatSurfaceEffectWidths();
      if (!chatView || !nextSafeOffset) {
        return;
      }
      const safeOffsetChanged = layoutRuntime.safeOffset !== nextSafeOffset;
      const stageHeightChanged = layoutRuntime.stageHeight !== layoutRuntime.measuredStageHeight
        || layoutRuntime.dockRoom !== layoutRuntime.measuredDockRoom;
      layoutRuntime.stageHeight = layoutRuntime.measuredStageHeight;
      layoutRuntime.dockRoom = layoutRuntime.measuredDockRoom;
      if (!safeOffsetChanged && !stageHeightChanged && !viewportHeightChanged && !chatSurfaceEffectWidthsChanged && !options.force) {
        return;
      }
      layoutRuntime.safeOffset = nextSafeOffset;
      writeSafeOffsetOrDefer();
      // A chat surface is live here (the guard at the top), docked ones included.
      if (options.syncViewport && state.ui.chatMode === 'thread') {
        scheduleMessageViewportSync(getCurrentSessionMessages(), {
          preserveFollowLatest: true,
          preserveSurfaceEffectWidths,
        });
      }
    }

    // A new column width (a side panel) forces the next sync, which keeps a follower
    // at the bottom (2026-12-06). A hidden column keeps its width.
    function noteThreadColumnResize(entries) {
      const entry = entries?.find?.((candidate) => candidate.target === chatThreadColumn);
      const width = Math.round(Number(entry?.contentRect?.width) || 0);
      if (!(width > 0) || width === layoutRuntime.threadColumnWidth) return;
      if (layoutRuntime.threadColumnWidth > 0) layoutRuntime.columnResized = true;
      layoutRuntime.threadColumnWidth = width;
    }

    function initializeComposerLayoutObserver() {
      if ((!composerWrap && !chatView) || layoutRuntime.resizeObserver) {
        updateComposerSafeOffset({ force: true });
        return;
      }
      if (typeof ResizeObserver !== 'function') {
        updateComposerSafeOffset({ force: true });
        return;
      }
      layoutRuntime.resizeObserver = new ResizeObserver((entries) => {
        noteThreadColumnResize(entries);
        // Coalesce a burst of RO callbacks into a single measurement per frame:
        // each updateComposerSafeOffset does ~5 getBoundingClientRect reads and
        // writes CSS custom props onto observed elements, which can re-fire the
        // observer. Deferring out of the layout-delivery phase batches the reads
        // and breaks that write -> reflow -> refire loop.
        if (layoutRuntime.pendingResizeFrame) {
          return;
        }
        layoutRuntime.pendingResizeFrame = RESIZE_FRAME_SCHEDULED;
        const handle = requestLayoutFrame(() => {
          layoutRuntime.pendingResizeFrame = 0;
          const force = layoutRuntime.columnResized;
          layoutRuntime.columnResized = false;
          updateComposerSafeOffset({ syncViewport: true, force });
        });
        // A synchronous rAF (or the no-rAF fallback) already reset the marker to 0
        // inside the callback above; only a still-pending async frame keeps the
        // sentinel and needs its real handle recorded for cancellation on dispose.
        if (layoutRuntime.pendingResizeFrame === RESIZE_FRAME_SCHEDULED) {
          layoutRuntime.pendingResizeFrame = handle;
        }
      });
      [chatView, chatThreadStage, chatSurfaceEffects, chatThreadColumn, composerWrap]
        .filter(Boolean)
        .forEach((target) => layoutRuntime.resizeObserver.observe(target));
      updateComposerSafeOffset({ force: true });
    }

    function disposeComposerLayoutObserver() {
      cancelNoiseWrite();
      if (layoutRuntime.pendingResizeFrame) {
        cancelLayoutFrame(layoutRuntime.pendingResizeFrame);
        layoutRuntime.pendingResizeFrame = 0;
      }
      if (layoutRuntime.resizeObserver) {
        layoutRuntime.resizeObserver.disconnect();
        layoutRuntime.resizeObserver = null;
      }
    }

    return {
      composerLayoutRuntime: layoutRuntime,
      getComposerSafeOffset,
      measureComposerSafeOffset,
      updateComposerSafeOffset,
      initializeComposerLayoutObserver,
      disposeComposerLayoutObserver,
    };
  }

  return {
    SAFE_OFFSET_MINIMUM_PX,
    createViewportLayoutUtils,
  };
});
