/* Home dashboard orchestrator (parallel to the companion manager). Owns the
 * #homeDashboardGrid widget registry, seeds the dashboard state slices
 * (scheduler / homeConfig), primes them over the shell
 * bridge on the first render, and repaints on the bridge change events.
 * render() is cheap and idempotent — the
 * lifecycle activates Home twice (sync paint + post-refresh) by design.
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('../shared/async-fence'),
      require('./renderer-dashboard-manager-state'),
      require('./renderer-dashboard-manager-chat'),
      require('./renderer-dashboard-manager-layout'),
      require('./renderer-dashboard-manager-widgets')
    );
    return;
  }
  root.rendererDashboardUtils = factory(
    root.rendererAsyncFence,
    root.rendererDashboardManagerState,
    root.rendererDashboardManagerChat,
    root.rendererDashboardManagerLayout,
    root.rendererDashboardManagerWidgets
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (asyncFence, stateUtils, chatUtils, layoutUtils, widgetsUtils) {
  const { asObject } = stateUtils;
  const windowRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const registryModuleFallback = typeof windowRef.rendererDashboardRegistry !== 'undefined'
    ? windowRef.rendererDashboardRegistry
    : typeof require === 'function'
      ? require('./renderer-dashboard-registry')
      : {};
  const CLOCK_REPAINT_INTERVAL_MS = 30 * 1000;

  function noop() {}

  function pinnedNotesKey(scratchpad) {
    const pins = Array.isArray(scratchpad?.pins) ? scratchpad.pins : [];
    if (pins.length === 0) return '';
    const notes = Array.isArray(scratchpad.notes) ? scratchpad.notes : [];
    return JSON.stringify(pins.map((id) => {
      const note = notes.find((entry) => entry?.id === id);
      return [id, String(note?.title || ''), String(note?.text || '')];
    }));
  }

  // The same without the text: the pin set and each pin's title, in pin order. An autosave echo of a
  // pinned note moves only the text, which the overlay can repaint by itself.
  function pinnedNotesStructureKey(scratchpad) {
    const pins = Array.isArray(scratchpad?.pins) ? scratchpad.pins : [];
    if (pins.length === 0) return '';
    const notes = Array.isArray(scratchpad.notes) ? scratchpad.notes : [];
    return JSON.stringify(pins.map((id) => [id, String(notes.find((entry) => entry?.id === id)?.title || '')]));
  }

  // The home config minus the scratchpad: tells a pad-only echo from one that moved another section.
  function homeConfigWithoutScratchpadKey(homeConfig) {
    return JSON.stringify({ ...(asObject(homeConfig) || {}), scratchpad: null });
  }

  function createDashboardManager(deps) {
    const { state } = deps;
    const {
      homeInfoStrip = null, homeDashboardGrid = null, homeDaybook = null,
      homeDashboardRail = null, homeRailResizer = null, homeRailGrip = null,
    } = deps.dom || {};
    const {
      appendClientLog = noop,
      clearPendingOrigin = noop,
      activateWorkspaceSession = null,
      setActiveView = noop,
      renderAll = noop,
      applyCompanionPayload = noop,
      // The ask pill's seam: the shell's real New chat path. A Home ask then
      // goes out through the composer's own send control, never a second
      // send path.
      handleCreateSession = null,
    } = deps.callbacks || {};
    // Owner document of the grid first: the hidden strip and every registry
    // widget are created here and inserted around/into that deps-provided host.
    const documentRef = (homeDashboardGrid && homeDashboardGrid.ownerDocument)
      || deps.documentRef || windowRef.document || null;
    const shell = deps.shell || windowRef.jennyShell || null;
    const setTimeoutImpl = deps.setTimeoutImpl
      || function defaultSetTimeout(fn, ms) { return setTimeout(fn, ms); };
    const clearTimeoutImpl = deps.clearTimeoutImpl
      || function defaultClearTimeout(timer) { clearTimeout(timer); };
    const setIntervalImpl = deps.setIntervalImpl
      || function defaultSetInterval(fn, ms) { return setInterval(fn, ms); };
    const clearIntervalImpl = deps.clearIntervalImpl
      || function defaultClearInterval(timer) { clearInterval(timer); };
    const registryModule = deps.modules?.dashboardRegistry || registryModuleFallback;
    const registry = registryModule?.createDashboardRegistry?.({
      documentRef,
      appendClientLog,
    }) || null;
    // Widget modules resolve from explicit injection or the window global
    // only (no require fallback) so bare unit tests get an empty registry.
    const widgetsCoreModule = deps.modules?.dashboardWidgetsCore
      || windowRef.rendererDashboardWidgetsCore
      || null;
    const calendarModule = deps.modules?.dashboardCalendar
      || windowRef.rendererDashboardCalendar
      || null;
    const awayDigestModule = deps.modules?.dashboardAwayDigest || windowRef.rendererDashboardWidgetAwayDigest || null;
    const usageStatsModule = deps.modules?.dashboardUsageStats || windowRef.rendererDashboardWidgetUsageStats || null;
    const remindersModule = deps.modules?.dashboardCalendarReminders || windowRef.rendererDashboardCalendarReminders || null;
    const scratchpadModule = deps.modules?.dashboardWidgetsScratchpad
      || windowRef.rendererDashboardWidgetsScratchpad
      || null;
    const scratchpadActionsModule = deps.modules?.dashboardScratchpadActions
      || windowRef.rendererDashboardScratchpadActions
      || null;
    const actionButton = typeof deps.actionButton === 'function'
      ? deps.actionButton
      : (typeof windowRef.inventoryActionButton === 'function' ? windowRef.inventoryActionButton : null);
    const loopsModule = deps.modules?.dashboardLoops
      || windowRef.rendererDashboardLoops
      || null;
    const infoStripRenderer = widgetsCoreModule?.createInfoStripRenderer?.({
      nowProvider: deps.nowProvider,
    }) || null;
    const daybookModule = deps.modules?.dashboardDaybook || windowRef.rendererDashboardDaybook || null;
    const pageMenuModule = deps.modules?.dashboardPageMenu || windowRef.rendererDashboardPageMenu || null;

    // The state appliers, the chat hand-offs and the layout controls (row 236 W2.3). Built before the
    // controllers below, whose callbacks reach them.
    const {
      applySchedulerPayload, applyCalendarPayload, applyCalendarChange, applyHomeConfigPayload, applyProactivePayload,
      seedDashboardState,
    } = stateUtils.createStateAppliers(state);
    const { sendScratchpadToChat, startAskFromPill } = chatUtils.createChatHandoff({
      state, documentRef, windowRef, handleCreateSession, appendClientLog, setActiveView, renderAll,
    });
    const {
      isEditMode, buildEditToolbar, renderHiddenStrip, handleFocusHotkey, handleStripClick, handleGridClick,
    } = layoutUtils.createLayoutControls({
      state, registry, actionButton, documentRef, shell, homeDashboardGrid, homeDashboardRail,
      appendClientLog, paint, repaintIfHomeActive, applyHomeConfigPayload, isHomeActive,
    });

    // The hero's page-level controls (focus mode / edit layout) live in one
    // popover menu beside the ask pill; the items reuse the strip delegation's
    // datasets, so this controller owns presentation only.
    const pageMenuController = pageMenuModule?.createPageMenuController?.({
      documentRef,
      getState: () => state,
      inventory: deps.inventory,
      actionButton: actionButton || undefined,
    }) || null;

    // Owns the rail width, the scratchpad-height grip, and the hero ask pill's
    // keys. Callbacks below are hoisted declarations, live before any pointer
    // or key event can fire.
    const daybookController = daybookModule?.createDaybookController?.({
      documentRef,
      shell,
      dom: { homeDaybook, homeDashboardRail, homeRailResizer, homeRailGrip, homeInfoStrip },
      getHomeConfig: () => state.homeConfig,
      onConfigApplied: (config) => { applyHomeConfigPayload(config); repaintIfHomeActive(); },
      onAsk: (text, options) => startAskFromPill(text, options),
      appendClientLog,
      setTimeoutImpl,
      clearTimeoutImpl,
    }) || null;

    let bound = false;
    let primeStarted = false;
    const fence = asyncFence.createDisposalFence();
    let scratchpadActions = null;
    let scratchpadWidget = null;
    let clockUpdateTimer = null;
    let gridClickHandler = null;
    let stripClickHandler = null;
    let focusHotkeyHandler = null;
    let lifecycleFlushHandler = null;
    let visibilityFlushHandler = null;
    let awayDigestRepaintScheduled = false;
    let awayDigestWidget = null;
    let usageStatsWidget = null;
    const unsubscribes = [];

    function scheduleAwayDigestRepaint() {
      if (awayDigestRepaintScheduled) return;
      awayDigestRepaintScheduled = true;
      Promise.resolve().then(() => { awayDigestRepaintScheduled = false; if (!fence.isDisposed()) repaintIfHomeActive(); });
    }
    // The shell creates the reader at boot (Home may never be visited); this
    // manager adopts it, or builds its own when it is constructed standalone.
    const ownsAwayDigestReader = !state.awayDigestReader;
    const awayDigestReader = state.awayDigestReader
      || awayDigestModule?.createAwayDigestReader?.({ windowRef, documentRef, state, callbacks: { appendClientLog } }) || null;
    state.awayDigestReader = awayDigestReader;
    if (awayDigestReader?.subscribe) unsubscribes.push(awayDigestReader.subscribe(scheduleAwayDigestRepaint));

    const widgetParts = widgetsUtils.createDefaultWidgets({
      state, shell, documentRef, windowRef, registry, actionButton, appendClientLog, setTimeoutImpl, clearTimeoutImpl,
      nowProvider: deps.nowProvider, clearPendingOrigin, activateWorkspaceSession, setActiveView, renderAll,
      scratchpadModule, scratchpadActionsModule, calendarModule, awayDigestModule, usageStatsModule, loopsModule, awayDigestReader,
      applyHomeConfigPayload, applyCompanionPayload, applyCalendarPayload, applyCalendarChange, applyProactivePayload,
      applyHomeAiPayload, refreshCompanionPayload, repaintIfHomeActive, repaintScratchpadIfHomeActive, requestPinnedNotesRepaint,
      sendScratchpadToChat, pinnedNotesKey, pinnedNotesStructureKey, homeConfigWithoutScratchpadKey,
    });
    const { reminderActions } = widgetParts;
    scratchpadActions = widgetParts.scratchpadActions;
    scratchpadWidget = widgetParts.scratchpadWidget;
    awayDigestWidget = widgetParts.awayDigestWidget;
    usageStatsWidget = widgetParts.usageStatsWidget;

    seedDashboardState();

    async function refreshCompanionPayload() {
      const payload = await shell?.companion?.getState?.();
      if (payload) applyCompanionPayload(payload);
      return payload;
    }

    // AI payloads carry {journal, proactive} ONLY; the fold preserves the
    // workspace-root fields applyProactivePayload owns and they do not carry.
    function applyHomeAiPayload(payload) {
      const next = remindersModule?.foldHomeAiPayload?.(state, payload);
      if (next) { state.proactive = next.proactive; state.homeJournal = next.journal; }
      repaintIfHomeActive();
    }

    function isHomeActive() {
      return state.ui?.activeView === 'home';
    }

    function paint() {
      if (!registry || !homeDashboardGrid) {
        return null;
      }
      // The dim scope is the whole Daybook (both columns), not just the main
      // grid; the grid stays the fallback host for bare-DOM harnesses.
      const focusHost = homeDaybook || homeDashboardGrid;
      if (state.homeConfig?.focusMode === true) {
        focusHost.dataset.focusMode = 'on';
      } else {
        delete focusHost.dataset.focusMode;
      }
      // A throw in the chrome must not cost the widgets their paint.
      guardPaintStep('home.dashboard_daybook_sync_failed', () => daybookController?.syncFromConfig?.());
      paintInfoStrip();
      guardPaintStep('home.dashboard_hidden_strip_failed', renderHiddenStrip);
      return registry.renderInto(homeDashboardGrid, paintContext());
    }

    function guardPaintStep(logEvent, step) {
      try {
        step();
      } catch (error) {
        appendClientLog('WARN', logEvent, { message: String(error?.message || error || '') });
      }
    }

    function paintInfoStrip() {
      if (!infoStripRenderer || !homeInfoStrip) return;
      guardPaintStep('home.dashboard_info_strip_failed', () => {
        infoStripRenderer.render(homeInfoStrip, { state });
        // The page menu joins the ask pill INSIDE the built-once region,
        // so the chrome repaint above never touches a live draft.
        const askRegion = homeInfoStrip.querySelector?.('.home-info-strip__ask');
        if (askRegion && pageMenuController) {
          pageMenuController.ensure(askRegion);
          pageMenuController.sync();
        }
      });
    }

    function paintContext() {
      return {
        state,
        documentRef,
        slotHosts: { main: homeDashboardGrid, rail: homeDashboardRail || homeDashboardGrid },
        infoStripEl: homeInfoStrip,
        widgetsConfig: asObject(state.homeConfig?.widgets),
        editMode: isEditMode(),
        buildEditToolbar,
      };
    }

    function repaintIfHomeActive() {
      if (!fence.isDisposed() && isHomeActive()) {
        paint();
      }
    }

    // A pad autosave echo touches no other card: repaint just the pad (full paint when absent).
    function repaintScratchpadIfHomeActive() {
      if (fence.isDisposed() || !isHomeActive()) return;
      if (!registry?.renderOne?.(homeDashboardGrid, 'scratchpad', paintContext())) {
        paint();
      }
    }

    // Asks the shell-level pinned-note controller (renderer-scratchpad-pin.js) to repaint itself.
    function requestPinnedNotesRepaint() {
      const view = documentRef?.defaultView;
      if (!view?.Event || typeof documentRef.dispatchEvent !== 'function') return;
      documentRef.dispatchEvent(new view.Event('jenny:pinned-notes-repaint'));
    }

    let primeFailed = false;
    async function refreshDashboardState() {
      if (fence.isDisposed()) return state;
      primeFailed = false;
      const sources = [
        ['scheduler', () => shell?.scheduler?.getState?.(), applySchedulerPayload],
        ['home_config', () => shell?.home?.getConfig?.(), applyHomeConfigPayload],
        ['reminders', () => shell?.proactive?.getState?.(), applyProactivePayload],
        ['calendar', () => shell?.calendar?.getState?.(), applyCalendarPayload],
        ['home_ai_journal', () => shell?.home?.getAiJournal?.(), (payload) => applyHomeAiPayload({ journal: payload })],
      ];
      await Promise.all(sources.map(async ([sourceId, read, apply]) => {
        try {
          const payload = await read();
          if (fence.isDisposed()) return;
          if (payload) {
            apply(payload);
          }
        } catch (error) {
          if (fence.isDisposed()) return;
          primeFailed = true;
          appendClientLog('WARN', 'home.dashboard_refresh_failed', {
            source: sourceId,
            message: String(error?.message || error || ''),
          });
        }
      }));
      return state;
    }

    // The clock, the next-event digest, the greeting, the date and the
    // calendar's now-line and "in 35m" labels all move with the minute and
    // nothing else, so the tick repaints once per new minute while Home is
    // visible (render keys keep unchanged cards cheap) and is idle otherwise.
    let lastTickMinute = null;
    function repaintOnMinuteTick() {
      if (fence.isDisposed() || !isHomeActive() || documentRef?.visibilityState === 'hidden') {
        return;
      }
      const now = typeof deps.nowProvider === 'function' ? deps.nowProvider() : new Date();
      const minute = Math.floor(now.getTime() / 60000);
      if (minute === lastTickMinute) return;
      lastTickMinute = minute;
      paint();
    }

    function track(unsubscribe) {
      if (typeof unsubscribe === 'function') {
        unsubscribes.push(unsubscribe);
      }
    }

    function bind() {
      if (bound || fence.isDisposed()) {
        return;
      }
      bound = true;
      if (homeDashboardGrid && !gridClickHandler) {
        gridClickHandler = handleGridClick;
        homeDashboardGrid.addEventListener('click', gridClickHandler);
      }
      if (homeInfoStrip && !stripClickHandler) {
        stripClickHandler = handleStripClick;
        homeInfoStrip.addEventListener('click', stripClickHandler);
      }
      const keyTarget = documentRef?.defaultView || windowRef;
      if (keyTarget?.addEventListener && !focusHotkeyHandler) {
        focusHotkeyHandler = handleFocusHotkey;
        keyTarget.addEventListener('keydown', focusHotkeyHandler);
      }
      // Flush the scratchpad's pending debounced save before the window closes
      // or is hidden, so the last <600ms of typing is never lost on a hard exit.
      if (keyTarget?.addEventListener && !lifecycleFlushHandler) {
        lifecycleFlushHandler = () => { scratchpadActions?.flushSave?.(); };
        keyTarget.addEventListener('beforeunload', lifecycleFlushHandler);
        keyTarget.addEventListener('pagehide', lifecycleFlushHandler);
      }
      if (documentRef?.addEventListener && !visibilityFlushHandler) {
        visibilityFlushHandler = () => {
          if (documentRef.visibilityState === 'hidden') {
            scratchpadActions?.flushSave?.();
          }
        };
        documentRef.addEventListener('visibilitychange', visibilityFlushHandler);
      }
      // Only the info-strip digest reads the scheduler slice, and its "in 5m"
      // etas move every minute: repaint the strip, not every widget.
      track(shell?.scheduler?.onChanged?.((payload) => {
        applySchedulerPayload(payload);
        if (!fence.isDisposed() && isHomeActive()) paintInfoStrip();
      }));
      track(shell?.calendar?.onChanged?.((payload) => {
        if (applyCalendarChange(payload)) repaintIfHomeActive();
      }));
      // The ONLY push channel reminders have: entity pushes ride calendar.onChanged,
      // but a reminder Jenny adds reaches Home over this event alone.
      track(shell?.home?.onAiChanged?.(applyHomeAiPayload));
      if (infoStripRenderer && homeInfoStrip && !clockUpdateTimer) {
        clockUpdateTimer = setIntervalImpl(repaintOnMinuteTick, CLOCK_REPAINT_INTERVAL_MS);
        if (typeof clockUpdateTimer?.unref === 'function') {
          clockUpdateTimer.unref();
        }
      }
    }

    function render() {
      if (fence.isDisposed()) return null;
      if (!primeStarted) {
        primeStarted = true;
        refreshDashboardState().then(() => {
          // A failed source (main busy at boot) re-primes on the next render
          // instead of leaving the seeded placeholders up until a push.
          if (primeFailed) primeStarted = false;
          repaintIfHomeActive();
        }).catch(noop);
      }
      return paint();
    }

    async function dispose() {
      if (!fence.dispose()) return;
      awayDigestWidget?.dispose?.();
      usageStatsWidget?.dispose?.();
      if (ownsAwayDigestReader) {
        awayDigestReader?.dispose?.();
        if (state.awayDigestReader === awayDigestReader) state.awayDigestReader = null;
      }
      // Start the scratchpad's final flush first — it clears its own save timer
      // synchronously and hands back the write promise — then tear the rest
      // down while that write is in flight and await it at the end, so a caller
      // that can wait sees the last <600ms of typing land before teardown ends.
      scratchpadWidget?.dispose?.();
      const scratchpadFlush = scratchpadActions?.dispose?.();
      for (const unsubscribe of unsubscribes.splice(0)) {
        try {
          unsubscribe();
        } catch (_error) {
          // Best-effort unsubscribe only.
        }
      }
      if (clockUpdateTimer) {
        clearIntervalImpl(clockUpdateTimer);
        clockUpdateTimer = null;
      }
      if (gridClickHandler && homeDashboardGrid) {
        homeDashboardGrid.removeEventListener('click', gridClickHandler);
        gridClickHandler = null;
      }
      if (stripClickHandler && homeInfoStrip) {
        homeInfoStrip.removeEventListener('click', stripClickHandler);
        stripClickHandler = null;
      }
      daybookController?.dispose?.();
      pageMenuController?.dispose?.();
      if (focusHotkeyHandler) {
        const keyTarget = documentRef?.defaultView || windowRef;
        keyTarget?.removeEventListener?.('keydown', focusHotkeyHandler);
        focusHotkeyHandler = null;
      }
      if (lifecycleFlushHandler) {
        const keyTarget = documentRef?.defaultView || windowRef;
        keyTarget?.removeEventListener?.('beforeunload', lifecycleFlushHandler);
        keyTarget?.removeEventListener?.('pagehide', lifecycleFlushHandler);
        lifecycleFlushHandler = null;
      }
      if (visibilityFlushHandler) {
        documentRef?.removeEventListener?.('visibilitychange', visibilityFlushHandler);
        visibilityFlushHandler = null;
      }
      bound = false;
      try {
        await scratchpadFlush;
      } catch (_error) {
        // The scratchpad write logs its own failures; teardown never rejects.
      }
    }

    return {
      bind,
      render,
      refreshDashboardState,
      registry,
      // Reachable for the Daybook agenda wave, which becomes their only caller.
      reminderActions,
      dispose,
    };
  }

  return { createDashboardManager, pinnedNotesKey, pinnedNotesStructureKey };
});
