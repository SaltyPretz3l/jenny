/* renderer/chat/renderer-chat-timeline-virtualizer-pins.js
 * Which timeline entries the virtualizer must keep mounted (live approval, streaming bubble, active
 * turn root, focused entry, live form state, fallback) and the budget stats it reports. Split out of
 * renderer-chat-timeline-virtualizer.js (row 236 W2.3); it holds no state of its own.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-chat-timeline-virtualizer-entry-store'));
    return;
  }
  root.rendererChatTimelineVirtualizerPins = factory(root.rendererChatTimelineVirtualizerEntryStore);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (entryStoreUtils) {
  'use strict';

  // An entry holding a live approval is never unmounted. A resolved approval's
  // receipt (HB-038 H2) is settled history and windows like any other row.
  var PINNED_APPROVAL_SELECTOR = '.approval-gap-row:not([data-approval-status="resolved"]), '
    + '.tool-approval-block:not([data-approval-status="resolved"]), '
    + '[data-approval-id]:not([data-approval-status="resolved"]), [data-approval-state="pending"]';

  // options: { chatTimeline, doc, getActiveTurnRootMessageId(), getEntryStore() }
  function createPinPolicy(options) {
    var chatTimeline = options.chatTimeline;
    var doc = options.doc;
    var getActiveTurnRootMessageId = options.getActiveTurnRootMessageId;

    function getPinReason(entryEl) {
      if (!entryEl) return 'invalid';
      if (entryEl.getAttribute?.('data-virtualizer-fallback') === 'true') return 'fallback';
      if (entryEl.querySelector?.('.chat-bubble-streaming')) return 'streaming';
      var activeRootId = String(getActiveTurnRootMessageId() || '').trim();
      if (activeRootId) {
        var rootEl = entryEl.closest?.('.chat-thread-root');
        if (rootEl?.getAttribute?.('data-thread-message-id') === activeRootId) return 'activeRoot';
      }
      var activeEl = doc && doc.activeElement;
      if (activeEl && (activeEl === entryEl || entryEl.contains?.(activeEl))) return 'focused';
      if (entryEl.querySelector?.(
        PINNED_APPROVAL_SELECTOR
      )) return 'approval';
      if (options.getEntryStore()?.hasLiveState?.(entryEl)) return 'liveState';
      return '';
    }

    function isPinned(entryEl) {
      return Boolean(getPinReason(entryEl));
    }

    // Returns { counts, statefulPinnedEntries }; the caller stores them on its stats.
    function countPinnedExemptions(entries) {
      var counts = { streaming: 0, activeRoot: 0, focused: 0, approval: 0, liveState: 0, fallback: 0 };
      function collectOwningEntries(selector) {
        var owners = new Set();
        var matches;
        try { matches = Array.from(chatTimeline?.querySelectorAll?.(selector) || []); }
        catch (_error) { return owners; }
        for (var matchIndex = 0; matchIndex < matches.length; matchIndex += 1) {
          var match = matches[matchIndex];
          var owner = match?.matches?.('.chat-entry') ? match : match?.closest?.('.chat-entry');
          if (owner) owners.add(owner);
        }
        return owners;
      }

      var fallbackEntries = collectOwningEntries('.chat-entry[data-virtualizer-fallback="true"]');
      var streamingEntries = collectOwningEntries('.chat-bubble-streaming');
      var approvalEntries = collectOwningEntries(
        PINNED_APPROVAL_SELECTOR
      );
      var liveStateEntries = collectOwningEntries(entryStoreUtils?.LIVE_STATE_SELECTOR || '[data-virtualizer-pin-live]');
      var activeEntry = doc?.activeElement?.closest?.('.chat-entry') || null;
      var activeRootEntries = new Set();
      var activeRootId = String(getActiveTurnRootMessageId() || '').trim();
      if (activeRootId) {
        var roots;
        try { roots = Array.from(chatTimeline?.querySelectorAll?.('.chat-thread-root') || []); }
        catch (_error2) { roots = []; }
        for (var rootIndex = 0; rootIndex < roots.length; rootIndex += 1) {
          if (roots[rootIndex].getAttribute?.('data-thread-message-id') !== activeRootId) continue;
          var rootEntries = roots[rootIndex].querySelectorAll?.('.chat-entry') || [];
          for (var rootEntryIndex = 0; rootEntryIndex < rootEntries.length; rootEntryIndex += 1) {
            activeRootEntries.add(rootEntries[rootEntryIndex]);
          }
        }
      }
      for (var index = 0; index < entries.length; index += 1) {
        var entryEl = entries[index];
        var reason = fallbackEntries.has(entryEl) ? 'fallback'
          : streamingEntries.has(entryEl) ? 'streaming'
            : activeRootEntries.has(entryEl) ? 'activeRoot'
              : activeEntry === entryEl ? 'focused'
                : approvalEntries.has(entryEl) ? 'approval'
                  : liveStateEntries.has(entryEl) ? 'liveState'
                    : '';
        if (counts[reason] !== undefined) counts[reason] += 1;
      }
      return { counts: counts, statefulPinnedEntries: liveStateEntries.size };
    }

    return { getPinReason: getPinReason, isPinned: isPinned, countPinnedExemptions: countPinnedExemptions };
  }

  // input: { storeStats, stats, budgets, strategy, fallbackReason, weightThreshold, observerCount, observerGeneration, queueDepth, scheduledLayoutTasks }
  function buildBudgetStats(input) {
    var storeStats = input.storeStats;
    var stats = input.stats;
    var LONG_THREAD_BUDGETS = input.budgets;
    var materialized = Math.max(0, stats.articles - storeStats.virtualizedEntries);
    var uniquePinnedCount = Object.values(stats.pinnedExemptions)
      .reduce(function sum(total, value) { return total + value; }, 0);
    var nonStatefulPinnedCount = uniquePinnedCount - stats.pinnedExemptions.liveState;
    var statefulOverflow = Math.min(
      stats.pinnedExemptions.liveState,
      Math.max(0, materialized - LONG_THREAD_BUDGETS.targetMaterializedArticles - nonStatefulPinnedCount)
    );
    stats.materializedHighWater = Math.max(stats.materializedHighWater, materialized);
    return {
      strategy: input.strategy,
      fallbackReason: input.fallbackReason,
      articles: stats.articles,
      entryWeight: stats.entryWeight,
      weightThreshold: input.weightThreshold,
      materializedArticles: materialized,
      normalMaterializedArticles: Math.max(0, materialized
        - uniquePinnedCount),
      targetMaterializedArticles: LONG_THREAD_BUDGETS.targetMaterializedArticles,
      materializedHighWater: stats.materializedHighWater,
      serializedMarkupEntries: storeStats.serializedMarkupEntries,
      serializedMarkupCap: storeStats.serializedMarkupCap,
      statefulPinnedEntries: stats.statefulPinnedEntries,
      statefulOverflow: statefulOverflow,
      rebuiltMarkupCount: storeStats.rebuiltMarkupCount,
      rebuildFailureCount: storeStats.rebuildFailureCount,
      pinnedExemptions: Object.assign({}, stats.pinnedExemptions),
      observers: input.observerCount,
      observerGeneration: input.observerGeneration,
      observerFallbacks: stats.observerFallbacks,
      observeFailures: stats.observeFailures,
      queueDepth: input.queueDepth,
      lastBatchRecords: stats.lastBatchRecords,
      lastCallbackDurationMs: Math.round(stats.lastCallbackDurationMs * 100) / 100,
      maxCallbackDurationMs: Math.round(stats.maxCallbackDurationMs * 100) / 100,
      scheduledLayoutTasks: input.scheduledLayoutTasks,
    };
  }

  return {
    createPinPolicy: createPinPolicy,
    buildBudgetStats: buildBudgetStats,
  };
});
