/* renderer/chat/renderer-chat-timeline-virtualizer.js
 * Long-thread strategy controller. JS DOM-windowing, CSS content visibility,
 * and fully mounted rendering are mutually exclusive.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./renderer-chat-keyboard-utils'),
      require('./renderer-chat-timeline-virtualizer-entry-store'),
      require('./renderer-chat-timeline-virtualizer-pins'),
      require('./renderer-chat-timeline-virtualizer-windowing')
    );
    return;
  }
  root.rendererChatTimelineVirtualizer = factory(
    root.rendererChatKeyboardUtils,
    root.rendererChatTimelineVirtualizerEntryStore,
    root.rendererChatTimelineVirtualizerPins,
    root.rendererChatTimelineVirtualizerWindowing
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (keyboardUtils, entryStoreUtils, pinsUtils, windowingUtils) {
  'use strict';

  var longThreadBudget = (typeof globalThis !== 'undefined' && globalThis.rendererRenderPipelineProjectionCacheUtils)
    || (typeof require === 'function' ? require('./renderer-render-pipeline-projection-cache') : null)
    || {};
  var LONG_THREAD_BUDGETS = longThreadBudget.BUDGETS || {
    virtualizedMarkupEntries: 160,
    targetMaterializedArticles: 160,
  };
  var getChatEntries = keyboardUtils && typeof keyboardUtils.getChatEntries === 'function'
    ? keyboardUtils.getChatEntries
    : function fallbackGetChatEntries(timeline) {
      return timeline?.querySelectorAll ? Array.from(timeline.querySelectorAll('.chat-entry')) : [];
    };

  var VIRT_THRESHOLD = 80;
  var VIRT_WEIGHT_THRESHOLD_CHARS = 400000;
  var DEFAULT_ROOT_MARGIN = windowingUtils.DEFAULT_ROOT_MARGIN;
  var MAX_UNMOUNTS_PER_FRAME = windowingUtils.MAX_UNMOUNTS_PER_FRAME;
  var MAX_UNMOUNT_WORK_MS = windowingUtils.MAX_UNMOUNT_WORK_MS;
  var SLOW_CALLBACK_MS = windowingUtils.SLOW_CALLBACK_MS;
  var DIAGNOSTIC_INTERVAL_MS = 5000;
  var STRATEGY_DOM_WINDOW = 'dom-window';
  var STRATEGY_CONTENT_VISIBILITY = 'content-visibility';
  var STRATEGY_NONE = 'none';

  function createTimelineVirtualizer(deps) {
    var options = deps || {};
    var chatTimeline = options.chatTimeline || null;
    var chatThreadScroll = options.chatThreadScroll || null;
    var doc = options.document || (typeof document !== 'undefined' ? document : null);
    var win = options.window || (doc && doc.defaultView) || (typeof globalThis !== 'undefined' ? globalThis : null);
    var getActiveTurnRootMessageId = typeof options.getActiveTurnRootMessageId === 'function'
      ? options.getActiveTurnRootMessageId
      : function emptyActiveRoot() { return ''; };
    var appendClientLog = typeof options.appendClientLog === 'function'
      ? options.appendClientLog
      : function noopAppendClientLog() {};
    var onStatsChange = typeof options.onStatsChange === 'function' ? options.onStatsChange : null;
    var captureReaderAnchor = typeof options.captureReaderAnchor === 'function'
      ? options.captureReaderAnchor
      : function noopCaptureReaderAnchor() {};
    var noteProgrammaticWrite = typeof options.noteProgrammaticWrite === 'function'
      ? options.noteProgrammaticWrite
      : null;
    var restoreReaderAnchor = typeof options.restoreReaderAnchor === 'function'
      ? options.restoreReaderAnchor
      : function noopRestoreReaderAnchor() {};
    var requestCanonicalRerender = typeof options.requestCanonicalRerender === 'function'
      ? options.requestCanonicalRerender
      : null;
    var threshold = Number.isFinite(Number(options.threshold))
      ? Math.max(0, Number(options.threshold))
      : VIRT_THRESHOLD;
    var weightThreshold = Number.isFinite(Number(options.weightThreshold))
      ? Math.max(0, Number(options.weightThreshold))
      : VIRT_WEIGHT_THRESHOLD_CHARS;
    var configuredRootMargin = typeof options.rootMargin === 'string' && options.rootMargin
      ? options.rootMargin
      : '';

    var observerFallbackReason = '';
    var resizeTimer = null;
    var layoutEpoch = 0;
    var layoutWidth = 0;
    var strategy = STRATEGY_NONE;
    var fallbackReason = '';
    var disposed = false;
    var canonicalRerenderFrame = 0;
    var lastDiagnosticAtByEvent = new Map();
    var stats = {
      articles: 0,
      entryWeight: 0,
      observerFallbacks: 0,
      observeFailures: 0,
      materializedHighWater: 0,
      queueDepth: 0,
      lastCallbackDurationMs: 0,
      maxCallbackDurationMs: 0,
      lastBatchRecords: 0,
      pinnedExemptions: { streaming: 0, activeRoot: 0, focused: 0, approval: 0, liveState: 0, fallback: 0 },
      statefulPinnedEntries: 0,
    };

    function now() {
      return win?.performance?.now ? win.performance.now() : Date.now();
    }

    function logRateLimited(level, eventName, details) {
      var timestamp = now();
      var lastTimestamp = lastDiagnosticAtByEvent.get(eventName);
      if (lastTimestamp !== undefined && timestamp - lastTimestamp < DIAGNOSTIC_INTERVAL_MS) return;
      lastDiagnosticAtByEvent.set(eventName, timestamp);
      safeLog(level, eventName, details);
    }

    // The one catch that cannot forward anywhere: the guarded call IS the logger.
    function safeLog(level, eventName, details) {
      try { appendClientLog(level, eventName, details || {}); } catch (_error) { /* logger failed; nothing to report to */ }
    }

    function logIgnoredError(site, error) {
      safeLog('DEBUG', 'chat.timeline_virtualizer_ignored_error', { site: site, error: String(error?.message || error || '') });
    }

    function getEntries() {
      return getChatEntries(chatTimeline);
    }

    function getLayoutWidth() {
      var direct = Number(chatThreadScroll?.clientWidth) || Number(chatTimeline?.clientWidth) || 0;
      if (direct > 0) return direct;
      try {
        return Math.max(0, Number((chatThreadScroll || chatTimeline)?.getBoundingClientRect?.().width) || 0);
      } catch (_error) {
        return 0;
      }
    }

    function getLayout() {
      return { epoch: layoutEpoch, width: layoutWidth || getLayoutWidth() };
    }

    function setStrategy(nextStrategy, reason) {
      var normalized = nextStrategy || STRATEGY_NONE;
      var changed = strategy !== normalized || fallbackReason !== String(reason || '');
      strategy = normalized;
      fallbackReason = String(reason || '');
      chatTimeline?.setAttribute?.('data-timeline-render-strategy', strategy);
      if (changed) {
        safeLog('INFO', 'chat.timeline_virtualizer_strategy', {
          strategy: strategy,
          reason: fallbackReason || 'selected',
          articleCount: stats.articles,
          threshold: threshold,
        });
      }
    }

    function scheduleCanonicalRerender() {
      if (disposed || canonicalRerenderFrame || !requestCanonicalRerender) return;
      var requestFrame = win && typeof win.requestAnimationFrame === 'function'
        ? win.requestAnimationFrame.bind(win)
        : null;
      if (!requestFrame) {
        try { requestCanonicalRerender(); }
        catch (_error) {
          logRateLimited('WARN', 'chat.timeline_virtualizer_rerender_failed', { phase: 'immediate' });
        }
        finally { entryStore?.acknowledgeCanonicalRerender?.(); }
        return;
      }
      canonicalRerenderFrame = requestFrame(function runCanonicalRerender() {
        canonicalRerenderFrame = 0;
        if (!disposed) {
          try { requestCanonicalRerender(); }
          catch (_error) {
            logRateLimited('WARN', 'chat.timeline_virtualizer_rerender_failed', { phase: 'scheduled' });
          }
          finally { entryStore?.acknowledgeCanonicalRerender?.(); }
        }
      });
    }

    var entryStore = entryStoreUtils?.createTimelineVirtualizerEntryStore?.({
      chatTimeline: chatTimeline,
      document: doc,
      budgets: LONG_THREAD_BUDGETS,
      requestEntryMarkup: options.requestEntryMarkup,
      requestCanonicalRerender: scheduleCanonicalRerender,
      onAfterMount: options.onAfterMount,
      appendClientLog: appendClientLog,
    });
    if (!entryStore) throw new Error('timeline virtualizer entry store is unavailable');

    var pins = pinsUtils.createPinPolicy({
      chatTimeline: chatTimeline,
      doc: doc,
      getActiveTurnRootMessageId: getActiveTurnRootMessageId,
      getEntryStore: function getEntryStore() { return entryStore; },
    });
    var isPinned = pins.isPinned;
    var windowing = windowingUtils.createWindowing({
      win: win,
      chatThreadScroll: chatThreadScroll,
      entryStore: entryStore,
      stats: stats,
      budgets: LONG_THREAD_BUDGETS,
      configuredRootMargin: configuredRootMargin,
      noteProgrammaticWrite: noteProgrammaticWrite,
      now: now,
      logRateLimited: logRateLimited,
      logIgnoredError: logIgnoredError,
      isDisposed: function isDisposed() { return disposed; },
      isDomWindow: function isDomWindow() { return strategy === STRATEGY_DOM_WINDOW; },
      getLayoutEpoch: function getLayoutEpoch() { return layoutEpoch; },
      getLayout: getLayout,
      isPinned: isPinned,
      captureIfDetached: captureIfDetached,
      restoreIfDetached: restoreIfDetached,
      mountEntryContents: mountEntryContents,
      publishStats: publishStats,
    });
    var layoutHooks = windowingUtils.createLayoutHooks({
      win: win,
      doc: doc,
      chatThreadScroll: chatThreadScroll,
      chatTimeline: chatTimeline,
      isDisposed: function isDisposed() { return disposed; },
      getLayoutWidth: getLayoutWidth,
      getKnownLayoutWidth: function getKnownLayoutWidth() { return layoutWidth; },
      scheduleLayoutInvalidation: scheduleLayoutInvalidation,
      restoreIfDetached: restoreIfDetached,
      handleTimelineFocus: handleTimelineFocus,
    });

    function getCurrentBudgetStats() {
      return pinsUtils.buildBudgetStats({
        storeStats: entryStore.getStats(),
        stats: stats,
        budgets: LONG_THREAD_BUDGETS,
        strategy: strategy,
        fallbackReason: fallbackReason,
        weightThreshold: weightThreshold,
        observerCount: (windowing.hasObserver() ? 1 : 0) + layoutHooks.getObserverCount(),
        observerGeneration: windowing.getObserverGeneration(),
        queueDepth: windowing.getQueueDepth(),
        scheduledLayoutTasks: resizeTimer == null ? 0 : 1,
      });
    }

    function publishStats(reason) {
      stats.queueDepth = windowing.getQueueDepth();
      if (!onStatsChange) return;
      try { onStatsChange(getCurrentBudgetStats(), reason || 'update'); } catch (error) { logIgnoredError('stats_change', error); }
    }

    function captureIfDetached() {
      try { captureReaderAnchor(); } catch (error) { logIgnoredError('capture_anchor', error); }
    }

    // A resize the virtualizer did not cause passes attribute=false: the coordinator arms
    // `anchor_restore` itself when a restore moves the viewport (2026-10-17 scroll report).
    function restoreIfDetached(attribute) {
      if (attribute !== false) try { noteProgrammaticWrite?.('virtualizer'); } catch (error) { logIgnoredError('note_write', error); }
      try { restoreReaderAnchor(); } catch (error) { logIgnoredError('restore_anchor', error); }
    }

    function mountEntryContents(entryEl) {
      if (!entryEl || disposed || !entryStore.has(entryEl)) {
        return { ok: false, reason: 'not_virtualized' };
      }
      // No layout read here: a read after each write forced one layout per row
      // of a batch; the batch's single anchor restore measures once (2026-11-12).
      return entryStore.mount(entryEl, getLayout());
    }

    function mountEntry(entryEl) {
      if (!entryEl || disposed || !entryStore.has(entryEl)) return false;
      captureIfDetached();
      var result;
      try {
        result = mountEntryContents(entryEl);
      } finally {
        restoreIfDetached();
      }
      publishStats(result.ok ? 'mount' : result.reason);
      return result.ok;
    }

    function restoreAll(entries) {
      captureIfDetached();
      var restored = entryStore.restoreAll(entries, getLayout());
      restoreIfDetached();
      return restored;
    }

    function fallbackToFullyMounted(reason, entries) {
      windowing.disconnectObserver();
      windowing.cancelUnmountQueue();
      restoreAll(entries || getEntries());
      if (!observerFallbackReason) stats.observerFallbacks += 1;
      observerFallbackReason = String(reason || 'observer_unavailable');
      setStrategy(STRATEGY_NONE, reason);
      logRateLimited('WARN', 'chat.timeline_virtualizer_fallback', {
        reason: reason,
        articleCount: stats.articles,
        fallbackCount: stats.observerFallbacks,
      });
      publishStats('fallback');
    }

    function chooseStrategy(entryCount, entryWeight = 0) {
      if (observerFallbackReason) return STRATEGY_NONE;
      if (entryCount > threshold || entryWeight > weightThreshold) return STRATEGY_DOM_WINDOW;
      return STRATEGY_CONTENT_VISIBILITY;
    }

    function rebuild(entryWeight) {
      if (disposed) return;
      if (entryWeight !== undefined) stats.entryWeight = Number.isSafeInteger(entryWeight) && entryWeight > 0 ? entryWeight : 0;
      var rebuildStartedAt = now();
      entryStore.pruneIndexes();
      var entries = getEntries();
      var entriesCollectedAt = now();
      stats.articles = entries.length;
      var nextLayoutWidth = getLayoutWidth();
      if (layoutWidth > 0 && nextLayoutWidth > 0 && Math.abs(nextLayoutWidth - layoutWidth) > 1) {
        scheduleLayoutInvalidation();
        return;
      }
      layoutWidth = nextLayoutWidth;
      var pinCounts = pins.countPinnedExemptions(entries);
      stats.pinnedExemptions = pinCounts.counts;
      stats.statefulPinnedEntries = pinCounts.statefulPinnedEntries;
      var pinsCountedAt = now();
      var desiredStrategy = chooseStrategy(entries.length, stats.entryWeight);
      if (desiredStrategy !== STRATEGY_DOM_WINDOW) {
        windowing.disconnectObserver();
        windowing.cancelUnmountQueue();
        if (entryStore.getStats().virtualizedEntries > 0) restoreAll(entries);
        setStrategy(desiredStrategy, desiredStrategy === STRATEGY_NONE ? observerFallbackReason : 'css_containment');
        publishStats('rebuild');
        return;
      }

      setStrategy(STRATEGY_DOM_WINDOW, 'long_thread');
      var nextRootMargin = windowing.calculateRootMargin(entries);
      var marginCalculatedAt = now();
      if (!windowing.syncObserver(nextRootMargin)) {
        fallbackToFullyMounted('observer_unavailable', entries);
        return;
      }
      if (!windowing.reconcileObserverMembership(entries)) {
        fallbackToFullyMounted('observe_failed', entries);
        return;
      }
      var membershipReconciledAt = now();
      if (membershipReconciledAt - rebuildStartedAt > SLOW_CALLBACK_MS) {
        logRateLimited('WARN', 'chat.timeline_virtualizer_slow_rebuild', {
          durationMs: Math.round(membershipReconciledAt - rebuildStartedAt),
          articleCount: entries.length,
          collectMs: Math.round(entriesCollectedAt - rebuildStartedAt),
          pinScanMs: Math.round(pinsCountedAt - entriesCollectedAt),
          rootMarginMs: Math.round(marginCalculatedAt - pinsCountedAt),
          membershipMs: Math.round(membershipReconciledAt - marginCalculatedAt),
        });
      }
      publishStats('rebuild');
    }

    function refreshScope(rootEl) {
      if (disposed || strategy !== STRATEGY_DOM_WINDOW || !windowing.hasObserver()) return;
      if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return;
      entryStore.pruneIndexes();
      var scoped = Array.from(rootEl.querySelectorAll('.chat-entry'));
      if (rootEl.matches?.('.chat-entry')) scoped.unshift(rootEl);
      for (var index = 0; index < scoped.length; index += 1) {
        var entryEl = scoped[index];
        if (windowing.isObserved(entryEl)) continue;
        try {
          windowing.observe(entryEl);
        } catch (_error) {
          stats.observeFailures += 1;
          fallbackToFullyMounted('observe_failed', getEntries());
          return;
        }
      }
      publishStats('refresh_scope');
    }

    function ensureMountedForRowId(rowId) {
      var entryEl = entryStore.resolveRowId(rowId);
      return entryEl ? mountEntry(entryEl) : false;
    }

    function ensureMountedForToolCallId(toolCallId) {
      var entryEl = entryStore.resolveToolCallId(toolCallId);
      return entryEl ? mountEntry(entryEl) : false;
    }

    function ensureMountedForMessageId(messageId) {
      var entryEl = entryStore.resolveMessageId(messageId);
      return entryEl ? mountEntry(entryEl) : false;
    }

    function prepareForStructuralMorph() {
      if (disposed) return;
      captureIfDetached();
      restoreIfDetached();
    }

    function clearResizeTimer() {
      if (resizeTimer == null) return;
      win?.clearTimeout?.(resizeTimer);
      resizeTimer = null;
    }

    function scheduleLayoutInvalidation() {
      if (disposed) return;
      clearResizeTimer();
      // Reapply the coordinator's pre-layout logical anchor before observing
      // any new geometry. Placeholders retain their old size until mounted;
      // each invalidated mount then performs its own anchor compensation.
      restoreIfDetached();
      layoutEpoch += 1;
      layoutWidth = getLayoutWidth();
      windowing.disconnectObserver();
      windowing.cancelUnmountQueue();
      var setTimeoutFn = win && typeof win.setTimeout === 'function' ? win.setTimeout.bind(win) : null;
      if (!setTimeoutFn) {
        rebuild();
        return;
      }
      resizeTimer = setTimeoutFn(function runLayoutInvalidation() {
        resizeTimer = null;
        if (!disposed) rebuild();
      }, 150);
      publishStats('layout_invalidated');
    }

    function handleTimelineFocus(event) {
      if (disposed) return;
      var entryEl = event?.target?.closest?.('.chat-entry[data-virtualized="true"]');
      if (entryEl) mountEntry(entryEl);
    }

    function dispose() {
      if (disposed) return;
      // Never strand semantic placeholders after the owner is gone. A later
      // pipeline/controller instance cannot reconstruct rows once this
      // instance releases its bounded entry store.
      restoreAll(getEntries());
      disposed = true;
      windowing.disconnectObserver();
      windowing.cancelUnmountQueue();
      clearResizeTimer();
      layoutHooks.disconnect();
      if (canonicalRerenderFrame) {
        win?.cancelAnimationFrame?.(canonicalRerenderFrame);
      }
      canonicalRerenderFrame = 0;
      lastDiagnosticAtByEvent.clear();
      entryStore.dispose();
    }

    layoutWidth = getLayoutWidth();
    setStrategy(STRATEGY_NONE, 'initial');
    layoutHooks.connect();

    return {
      rebuild: rebuild,
      refreshScope: refreshScope,
      prepareForStructuralMorph: prepareForStructuralMorph,
      // A tail-first reopen's shells (renderer-render-pipeline-tail-first-reopen.js), indexed at once.
      adoptShells: function adoptShells(shells) { return entryStore.adoptShells(shells, { epoch: layoutEpoch, width: layoutWidth }); },
      ensureMounted: mountEntry,
      ensureMountedForMessageId: ensureMountedForMessageId,
      ensureMountedForRowId: ensureMountedForRowId,
      ensureMountedForToolCallId: ensureMountedForToolCallId,
      dispose: dispose,
      _internals: {
        isPinned: isPinned,
        hasObserver: windowing.hasObserver,
        isVirtualized: function isVirtualized(entryEl) { return entryStore.has(entryEl); },
        getVirtualIndexSizes: function getVirtualIndexSizes() {
          var indexSizes = entryStore._internals.getIndexSizes();
          return { rows: indexSizes.rows, tools: indexSizes.tools };
        },
        getRetentionMode: function getRetentionMode(entryEl) { return entryStore.getRetentionMode(entryEl); },
        getBudgetStats: getCurrentBudgetStats,
        getStrategy: function getStrategy() { return strategy; },
        onIntersect: windowing.onIntersect,
        processUnmountQueue: windowing.processUnmountQueue,
      },
    };
  }

  return {
    DEFAULT_ROOT_MARGIN: DEFAULT_ROOT_MARGIN,
    MAX_UNMOUNTS_PER_FRAME: MAX_UNMOUNTS_PER_FRAME,
    MAX_UNMOUNT_WORK_MS: MAX_UNMOUNT_WORK_MS,
    STRATEGY_CONTENT_VISIBILITY: STRATEGY_CONTENT_VISIBILITY,
    STRATEGY_DOM_WINDOW: STRATEGY_DOM_WINDOW,
    STRATEGY_NONE: STRATEGY_NONE,
    VIRT_THRESHOLD: VIRT_THRESHOLD,
    createTimelineVirtualizer: createTimelineVirtualizer,
  };
});
