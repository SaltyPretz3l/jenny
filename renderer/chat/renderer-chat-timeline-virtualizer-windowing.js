/* renderer/chat/renderer-chat-timeline-virtualizer-windowing.js
 * The DOM-window half of the timeline virtualizer: the IntersectionObserver that watches the timeline's
 * entries, the batched intersection queue, and the per-frame unmount queue. Split out of
 * renderer-chat-timeline-virtualizer.js (row 236 W2.3), together with the layout-invalidation hooks (window resize,
 * ResizeObserver, MutationObserver, focusin); the virtualizer passes in the pieces of its own
 * state this code reads and keeps choosing the strategy, the layout and the public API.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererChatTimelineVirtualizerWindowing = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var DEFAULT_ROOT_MARGIN = '2000px 0px';
  var MAX_UNMOUNTS_PER_FRAME = 64;
  var MAX_UNMOUNT_WORK_MS = 8;
  // The count cap protects clocks that do not advance during a work chunk.
  var MAX_INTERSECTION_LEAVES_PER_FRAME = 8192;
  var MAX_INTERSECTION_WORK_MS = 8;
  var MAX_SYNC_INTERSECTION_RECORDS = 256;
  var SLOW_CALLBACK_MS = 50;

  // ctx: { win, chatThreadScroll, entryStore, stats, budgets, configuredRootMargin, noteProgrammaticWrite,
  //   now, logRateLimited, logIgnoredError, isDisposed, isDomWindow, getLayoutEpoch, getLayout, isPinned,
  //   captureIfDetached, restoreIfDetached, mountEntryContents, publishStats }
  function createWindowing(ctx) {
    var win = ctx.win;
    var chatThreadScroll = ctx.chatThreadScroll;
    var entryStore = ctx.entryStore;
    var stats = ctx.stats;
    var LONG_THREAD_BUDGETS = ctx.budgets;
    var configuredRootMargin = ctx.configuredRootMargin;
    var noteProgrammaticWrite = ctx.noteProgrammaticWrite;
    var now = ctx.now;
    var logRateLimited = ctx.logRateLimited;
    var logIgnoredError = ctx.logIgnoredError;
    var isDisposed = ctx.isDisposed;
    var isDomWindow = ctx.isDomWindow;
    var getLayoutEpoch = ctx.getLayoutEpoch;
    var getLayout = ctx.getLayout;
    var isPinned = ctx.isPinned;
    var captureIfDetached = ctx.captureIfDetached;
    var restoreIfDetached = ctx.restoreIfDetached;
    var mountEntryContents = ctx.mountEntryContents;
    var publishStats = ctx.publishStats;

    var observedEntries = new Set();
    var visibilityByEntry = new WeakMap();
    var pendingIntersectionBatches = [];
    var pendingIntersectionRecordCount = 0;
    var intersectionSequence = 0;
    var latestIntersectionEnterByEntry = new WeakMap();
    var unmountQueue = new Map();
    var observer = null;
    var observerRootMargin = '';
    var observerGeneration = 0;
    var unmountFrame = 0;
    var intersectionFrame = 0;
    var measuredDensityEpoch = -1;
    var measuredAverageHeight = 0;

    function measureHeight(entryEl) {
      if (!entryEl || typeof entryEl.getBoundingClientRect !== 'function') return 0;
      try {
        var height = Math.max(0, Number(entryEl.getBoundingClientRect().height) || 0);
        return Math.round(height * 1000) / 1000;
      }
      catch (_error) { return 0; }
    }

    function canUnmountEntry(entryEl) {
      return Boolean(entryEl) && !isDisposed() && !entryStore.has(entryEl) && !isPinned(entryEl);
    }

    function cancelUnmountFrame() {
      if (!unmountFrame) return;
      win?.cancelAnimationFrame?.(unmountFrame);
      unmountFrame = 0;
    }

    function processUnmountQueue() {
      unmountFrame = 0;
      if (isDisposed() || !isDomWindow()) {
        unmountQueue.clear();
        publishStats('queue_cancelled');
        return;
      }
      var startedAt = now();
      var processed = 0;
      var didUnmount = false;
      // Measure the whole batch before writing any placeholder: a geometry read
      // after a write forces a synchronous style and layout of the entire
      // timeline, and interleaving them drained ~2 rows per 50 ms frame.
      var measured = [];
      var iterator = unmountQueue.keys();
      var next = iterator.next();
      while (!next.done && processed < MAX_UNMOUNTS_PER_FRAME && now() - startedAt < MAX_UNMOUNT_WORK_MS) {
        var entryEl = next.value;
        unmountQueue.delete(entryEl);
        if (visibilityByEntry.get(entryEl) === false && canUnmountEntry(entryEl)) {
          var height = measureHeight(entryEl);
          if (height > 0) measured.push({ entryEl: entryEl, height: height });
        }
        processed += 1;
        next = iterator.next();
      }
      var layout = measured.length ? getLayout() : null;
      for (var index = 0; index < measured.length; index += 1) {
        // Out of budget: requeue the rest; they are re-measured next frame.
        if (index > 0 && now() - startedAt >= MAX_UNMOUNT_WORK_MS) {
          for (; index < measured.length; index += 1) unmountQueue.set(measured[index].entryEl, true);
          break;
        }
        if (entryStore.applyUnmount(measured[index].entryEl, measured[index].height, layout).ok) didUnmount = true;
      }
      if (didUnmount) {
        // Spec 1b item 4 (binding): a large unmount can shrink scrollHeight
        // below scrollTop + clientHeight, letting the browser clamp scrollTop
        // with no restore write to attribute (restore is skipped while follow
        // is latched). The virtualizer knows its own mutations — attribute the
        // batch regardless of whether a restore ran.
        try { noteProgrammaticWrite?.('virtualizer'); } catch (error) { logIgnoredError('note_write', error); }
      }
      if (unmountQueue.size > 0) scheduleUnmountWork();
      publishStats('unmount_batch');
    }

    function scheduleUnmountWork() {
      if (isDisposed() || unmountFrame || unmountQueue.size === 0) return;
      if (win && typeof win.requestAnimationFrame === 'function') {
        unmountFrame = win.requestAnimationFrame(processUnmountQueue);
      } else {
        processUnmountQueue();
      }
    }

    function cancelIntersectionFrame() {
      if (!intersectionFrame) return;
      win?.cancelAnimationFrame?.(intersectionFrame);
      intersectionFrame = 0;
    }

    function recordIntersectionDuration(startedAt, recordCount, phase, details) {
      var duration = Math.max(0, now() - startedAt);
      stats.lastCallbackDurationMs = duration;
      stats.maxCallbackDurationMs = Math.max(stats.maxCallbackDurationMs, duration);
      if (duration > SLOW_CALLBACK_MS) {
        logRateLimited('WARN', 'chat.timeline_virtualizer_slow_batch', Object.assign({
          durationMs: Math.round(duration),
          recordCount: recordCount,
          queueDepth: pendingIntersectionRecordCount + unmountQueue.size,
          phase: phase,
        }, details || {}));
      }
    }

    function processIntersectionLeave(target, generation) {
      if (!target || isDisposed() || generation !== observerGeneration) return;
      visibilityByEntry.set(target, false);
      // Large observer batches mostly contain placeholders that are already
      // offscreen. Avoid serializing each placeholder's innerHTML merely to
      // reconfirm it has not morphed; a keyed morph strips the ownership
      // marker, and entering/rebuild performs the complete integrity check.
      if (entryStore.has(target)
          && target.getAttribute?.('data-virtualized') !== 'true') {
        entryStore.dropIfMorphed(target);
      }
      if (!entryStore.has(target) && !isPinned(target)) unmountQueue.set(target, true);
    }

    function processIntersectionEnter(target, generation, sequence, anchorState) {
      if (!target || isDisposed() || generation !== observerGeneration) return false;
      latestIntersectionEnterByEntry.set(target, sequence);
      visibilityByEntry.set(target, true);
      entryStore.dropIfMorphed(target);
      unmountQueue.delete(target);
      if (!entryStore.has(target)) return false;
      if (!anchorState.captured) {
        captureIfDetached();
        anchorState.captured = true;
      }
      return mountEntryContents(target).ok;
    }

    function processIntersectionLeaveQueue() {
      intersectionFrame = 0;
      if (isDisposed()) {
        pendingIntersectionBatches.length = 0;
        pendingIntersectionRecordCount = 0;
        publishStats('intersection_queue_cancelled');
        return;
      }
      var startedAt = now();
      var processed = 0;
      var enteringRecords = 0;
      var mountedRecords = 0;
      var anchorState = { captured: false };
      var canYield = Boolean(win && typeof win.requestAnimationFrame === 'function');
      try {
        while (pendingIntersectionBatches.length > 0
            && (!canYield || processed < MAX_INTERSECTION_LEAVES_PER_FRAME)
            && (!canYield || now() - startedAt < MAX_INTERSECTION_WORK_MS)) {
          var batch = pendingIntersectionBatches[0];
          var record = batch.records[batch.index];
          batch.index += 1;
          pendingIntersectionRecordCount = Math.max(0, pendingIntersectionRecordCount - 1);
          if (batch.index >= batch.records.length) pendingIntersectionBatches.shift();
          var target = record && record.target;
          if (target && record.isIntersecting === true && batch.processEnters) {
            enteringRecords += 1;
            if (processIntersectionEnter(target, batch.generation, batch.sequence, anchorState)) {
              mountedRecords += 1;
            }
          } else if (target && record.isIntersecting !== true
              && Number(latestIntersectionEnterByEntry.get(target) || 0) <= batch.sequence) {
            processIntersectionLeave(target, batch.generation);
          }
          processed += 1;
        }
      } finally {
        if (anchorState.captured) restoreIfDetached();
      }
      if (unmountQueue.size > 0 && !unmountFrame) processUnmountQueue();
      recordIntersectionDuration(startedAt, processed, 'deferred_intersection', {
        enteringRecords: enteringRecords,
        mountedRecords: mountedRecords,
      });
      if (pendingIntersectionRecordCount > 0) scheduleIntersectionLeaveWork();
      publishStats('intersection_leave_batch');
    }

    function scheduleIntersectionLeaveWork() {
      if (isDisposed() || intersectionFrame || pendingIntersectionRecordCount === 0) return;
      if (win && typeof win.requestAnimationFrame === 'function') {
        intersectionFrame = win.requestAnimationFrame(processIntersectionLeaveQueue);
      } else {
        processIntersectionLeaveQueue();
      }
    }

    function onIntersect(records, generation) {
      if (isDisposed() || generation !== observerGeneration) return;
      var startedAt = now();
      var list = Array.isArray(records) ? records : Array.from(records || []);
      stats.lastBatchRecords = list.length;
      intersectionSequence += 1;
      var sequence = intersectionSequence;
      var anchorState = { captured: false };
      var hasLeavingRecord = false;
      var enteringRecords = 0;
      var mountedRecords = 0;
      var canDeferEnters = list.length > MAX_SYNC_INTERSECTION_RECORDS
        && Boolean(win && typeof win.requestAnimationFrame === 'function');
      var deferredEnteringRecords = [];
      try {
        for (var index = 0; index < list.length; index += 1) {
          var record = list[index];
          var target = record && record.target;
          if (!target) continue;
          var isIntersecting = record.isIntersecting === true;
          if (isIntersecting) {
            enteringRecords += 1;
            latestIntersectionEnterByEntry.set(target, sequence);
            if (canDeferEnters) deferredEnteringRecords.push(record);
            else if (processIntersectionEnter(target, generation, sequence, anchorState)) {
              mountedRecords += 1;
            }
          } else {
            hasLeavingRecord = true;
          }
        }
      } finally {
        if (anchorState.captured) restoreIfDetached();
      }
      if (deferredEnteringRecords.length > 0) {
        pendingIntersectionBatches.push({
          records: deferredEnteringRecords,
          generation: generation,
          sequence: sequence,
          index: 0,
          processEnters: true,
        });
        pendingIntersectionRecordCount += deferredEnteringRecords.length;
      }
      if (hasLeavingRecord) {
        pendingIntersectionBatches.push({
          records: list,
          generation: generation,
          sequence: sequence,
          index: 0,
          processEnters: false,
        });
        pendingIntersectionRecordCount += list.length;
        var pendingCap = Math.max(8192, observedEntries.size * 3);
        while (pendingIntersectionRecordCount > pendingCap && pendingIntersectionBatches.length > 1) {
          var dropped = pendingIntersectionBatches.shift();
          pendingIntersectionRecordCount = Math.max(0,
            pendingIntersectionRecordCount - (dropped.records.length - dropped.index));
          logRateLimited('WARN', 'chat.timeline_virtualizer_intersection_backpressure', {
            droppedRecords: dropped.records.length - dropped.index,
            pendingRecords: pendingIntersectionRecordCount,
            pendingCap: pendingCap,
          });
        }
      }
      scheduleIntersectionLeaveWork();
      recordIntersectionDuration(startedAt, list.length, 'observer', {
        enteringRecords: enteringRecords,
        mountedRecords: mountedRecords,
      });
      publishStats('intersection');
    }

    function calculateRootMargin(entries) {
      if (configuredRootMargin) return configuredRootMargin;
      if (measuredDensityEpoch !== getLayoutEpoch() || measuredAverageHeight <= 0) {
        var heights = [];
        for (var index = 0; index < entries.length && heights.length < 32; index += 1) {
          if (entryStore.has(entries[index])) continue;
          var height = measureHeight(entries[index]);
          if (height > 0) heights.push(height);
        }
        measuredAverageHeight = heights.length
          ? heights.reduce(function sum(total, value) { return total + value; }, 0) / heights.length
          : 0;
        measuredDensityEpoch = getLayoutEpoch();
      }
      if (measuredAverageHeight <= 0) return DEFAULT_ROOT_MARGIN;
      var viewportHeight = Math.max(1, Number(chatThreadScroll?.clientHeight) || 800);
      var visibleRows = Math.max(1, Math.ceil(viewportHeight / measuredAverageHeight));
      var bufferRowsPerSide = Math.max(1,
        Math.floor((LONG_THREAD_BUDGETS.targetMaterializedArticles - visibleRows) / 2));
      var margin = Math.max(viewportHeight * 1.5, measuredAverageHeight * bufferRowsPerSide);
      return Math.round(Math.min(Math.max(margin, 1000), 12000)) + 'px 0px';
    }

    function disconnectObserver() {
      observerGeneration += 1;
      if (observer) {
        observer.disconnect();
      }
      observer = null;
      observerRootMargin = '';
      observedEntries.clear();
      cancelIntersectionFrame();
      pendingIntersectionBatches.length = 0;
      pendingIntersectionRecordCount = 0;
    }

    function buildObserver(rootMargin) {
      var IO = win?.IntersectionObserver
        || (typeof IntersectionObserver !== 'undefined' ? IntersectionObserver : null);
      if (!IO) return null;
      var generation = observerGeneration + 1;
      try {
        var nextObserver = new IO(function handleIntersection(records) {
          onIntersect(records, generation);
        }, { root: chatThreadScroll || null, rootMargin: rootMargin });
        observerGeneration = generation;
        return nextObserver;
      } catch (_error) {
        return null;
      }
    }

    function cancelUnmountQueue() {
      cancelIntersectionFrame();
      pendingIntersectionBatches.length = 0;
      pendingIntersectionRecordCount = 0;
      cancelUnmountFrame();
      unmountQueue.clear();
    }

    function reconcileObserverMembership(entries) {
      var nextEntries = new Set(entries);
      observedEntries.forEach(function unobserveRemoved(entryEl) {
        if (nextEntries.has(entryEl)) return;
        observer?.unobserve?.(entryEl);
        observedEntries.delete(entryEl);
        unmountQueue.delete(entryEl);
      });
      for (var index = 0; index < entries.length; index += 1) {
        var entryEl = entries[index];
        entryStore.dropIfMorphed(entryEl);
        if (observedEntries.has(entryEl)) continue;
        try {
          observer.observe(entryEl);
          observedEntries.add(entryEl);
        } catch (_error2) {
          stats.observeFailures += 1;
          return false;
        }
      }
      return true;
    }

    // Rebuilds the observer when the root margin changed; false when none could be built.
    function syncObserver(nextRootMargin) {
      if (!observer || observerRootMargin !== nextRootMargin) {
        disconnectObserver();
        observer = buildObserver(nextRootMargin);
        observerRootMargin = observer ? nextRootMargin : '';
      }
      return Boolean(observer);
    }

    function observe(entryEl) {
      observer.observe(entryEl);
      observedEntries.add(entryEl);
    }

    return {
      onIntersect: onIntersect,
      processUnmountQueue: processUnmountQueue,
      calculateRootMargin: calculateRootMargin,
      syncObserver: syncObserver,
      disconnectObserver: disconnectObserver,
      cancelUnmountQueue: cancelUnmountQueue,
      reconcileObserverMembership: reconcileObserverMembership,
      observe: observe,
      isObserved: function isObserved(entryEl) { return observedEntries.has(entryEl); },
      hasObserver: function hasObserver() { return observer !== null; },
      getObserverGeneration: function getObserverGeneration() { return observerGeneration; },
      getQueueDepth: function getQueueDepth() { return pendingIntersectionRecordCount + unmountQueue.size; },
    };
  }

  // ctx: { win, doc, chatThreadScroll, chatTimeline, isDisposed, getLayoutWidth, getKnownLayoutWidth,
  //   scheduleLayoutInvalidation, restoreIfDetached, handleTimelineFocus }
  function createLayoutHooks(ctx) {
    var win = ctx.win;
    var doc = ctx.doc;
    var chatThreadScroll = ctx.chatThreadScroll;
    var chatTimeline = ctx.chatTimeline;
    var isDisposed = ctx.isDisposed;
    var getLayoutWidth = ctx.getLayoutWidth;
    var restoreIfDetached = ctx.restoreIfDetached;
    var resizeObserver = null;
    var layoutAxisObserver = null;
    var layoutSignature = '';

    function handleObservedResize() {
      if (isDisposed()) return;
      var nextWidth = getLayoutWidth();
      if (Math.abs(nextWidth - ctx.getKnownLayoutWidth()) > 1) {
        ctx.scheduleLayoutInvalidation();
        return;
      }
      // Row/content height changes arrive after layout. The coordinator keeps
      // the last detached-reader logical anchor, so restoring it here repairs
      // Mermaid/tool/reasoning reflow without measuring the shell broadly.
      restoreIfDetached(false);
    }

    function handleWindowResize() {
      if (isDisposed()) return;
      var nextWidth = getLayoutWidth();
      if (nextWidth <= 0 || ctx.getKnownLayoutWidth() <= 0 || Math.abs(nextWidth - ctx.getKnownLayoutWidth()) > 1) {
        ctx.scheduleLayoutInvalidation();
      } else {
        restoreIfDetached(false);
      }
    }

    /* Root-level layout axes that change the rendered row width WITHOUT
       resizing #chatThreadScroll. getLayoutWidth() measures the scroll
       container first, and that box is unaffected by --content-column-width,
       so the ResizeObserver path alone never trips scheduleLayoutInvalidation()
       for these -- the cached row heights would silently go stale. Every axis
       listed here must also appear in the attributeFilter below. */
    function readLayoutSignature() {
      var rootEl = doc?.documentElement;
      if (!rootEl) return '';
      var inlineStyle = rootEl.style;
      return [
        rootEl.getAttribute?.('data-font-scale') || '',
        rootEl.getAttribute?.('data-chat-width') || '',
        rootEl.getAttribute?.('data-typography') || '', // font families: wrapping and heading heights
        inlineStyle?.getPropertyValue?.('--font-scale') || '',
      ].join('\x1f');
    }

    function handleLayoutMutation() {
      if (isDisposed()) return;
      var nextSignature = readLayoutSignature();
      if (nextSignature === layoutSignature) return;
      layoutSignature = nextSignature;
      ctx.scheduleLayoutInvalidation();
    }

    function connect() {
      win?.addEventListener?.('resize', handleWindowResize);
      var ResizeObserverCtor = win && typeof win.ResizeObserver === 'function' ? win.ResizeObserver : null;
      if (ResizeObserverCtor && (chatThreadScroll || chatTimeline)) {
        try {
          resizeObserver = new ResizeObserverCtor(handleObservedResize);
          if (chatThreadScroll) resizeObserver.observe(chatThreadScroll);
          if (chatTimeline && chatTimeline !== chatThreadScroll) resizeObserver.observe(chatTimeline);
        } catch (_error2) { resizeObserver = null; }
      }
      var MutationObserverCtor = win?.MutationObserver
        || (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
      if (MutationObserverCtor && doc?.documentElement) {
        try {
          layoutSignature = readLayoutSignature();
          layoutAxisObserver = new MutationObserverCtor(handleLayoutMutation);
          layoutAxisObserver.observe(doc.documentElement, {
            attributes: true,
            attributeFilter: ['data-font-scale', 'data-chat-width', 'data-typography', 'style'],
          });
        } catch (_error3) { layoutAxisObserver = null; }
      }
      chatTimeline?.addEventListener?.('focusin', ctx.handleTimelineFocus, true);
    }

    function disconnect() {
      win?.removeEventListener?.('resize', handleWindowResize);
      chatTimeline?.removeEventListener?.('focusin', ctx.handleTimelineFocus, true);
      resizeObserver?.disconnect?.();
      layoutAxisObserver?.disconnect?.();
      resizeObserver = null;
      layoutAxisObserver = null;
    }

    return {
      connect: connect,
      disconnect: disconnect,
      getObserverCount: function getObserverCount() { return (resizeObserver ? 1 : 0) + (layoutAxisObserver ? 1 : 0); },
    };
  }

  return {
    createLayoutHooks: createLayoutHooks,
    DEFAULT_ROOT_MARGIN: DEFAULT_ROOT_MARGIN,
    MAX_UNMOUNTS_PER_FRAME: MAX_UNMOUNTS_PER_FRAME,
    MAX_UNMOUNT_WORK_MS: MAX_UNMOUNT_WORK_MS,
    SLOW_CALLBACK_MS: SLOW_CALLBACK_MS,
    createWindowing: createWindowing,
  };
});
