/* renderer/chat/renderer-render-pipeline-render-effects.js
 * Owns post-render orchestration for full renders and active-turn patches;
 * renderMessages remains the caller in renderer-render-pipeline-utils.js.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererRenderPipelineRenderEffectsUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const runTimeline = globalThis.rendererTurnElapsedClock || (typeof require === 'function' ? require('./renderer-turn-elapsed-clock') : null);
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  // Threshold for when an assistant turn is "substantial enough" to deserve
  // the Follow up action. Tuned to skip greetings and
  // short acknowledgements without suppressing real recommendations.
  const FOLLOWUP_SUBSTANTIAL_BUBBLE_CHARS = 280;
  const streamRevealUtils = (function resolveStreamRevealUtils() {
    if (typeof globalThis !== 'undefined' && globalThis.rendererStreamRevealUtils) {
      return globalThis.rendererStreamRevealUtils;
    }
    if (typeof require === 'function') {
      try { return require('./renderer-stream-reveal-utils'); } catch (_error) { /* not available */ }
    }
    return null;
  })();
  const decoratorChannelUtils = (function resolveDecoratorChannelUtils() {
    if (typeof globalThis !== 'undefined' && globalThis.rendererTimelineDecoratorChannel) {
      return globalThis.rendererTimelineDecoratorChannel;
    }
    if (typeof require === 'function') {
      try { return require('./renderer-timeline-decorator-channel'); } catch (_error) { /* not available */ }
    }
    return null;
  })();
  const longThreadBudget = (typeof globalThis !== 'undefined' && globalThis.rendererRenderPipelineProjectionCacheUtils)
    || (typeof require === 'function' ? require('./renderer-render-pipeline-projection-cache') : null)
    || {};
  const LONG_THREAD_BUDGETS = longThreadBudget.BUDGETS || { rootMarkupEntries: 128 };
  const tailFirstReopenUtils = (typeof globalThis !== 'undefined' && globalThis.rendererRenderPipelineTailFirstReopen)
    || (typeof require === 'function' ? require('./renderer-render-pipeline-tail-first-reopen') : null);
  const pruneMapOldestFirst = typeof longThreadBudget.pruneMapOldestFirst === 'function'
    ? longThreadBudget.pruneMapOldestFirst
    : () => ({ evicted: [], remaining: 0 });

  function createRenderEffectsPipeline(deps) {
    const {
      state = {},
      dom = {},
      runtime = {},
      callbacks = {},
    } = deps || {};
    const { chatTimeline = null } = dom;
    const { uiRuntime = {} } = runtime;
    const {
      // D2 article-markup pipeline methods:
      buildMessageArticleMarkup = () => '',
      schedulePredictedHeightCleanup = () => {},
      syncPatchedArticlePrediction = () => {},
      // D3 thread-DOM pipeline methods:
      renderThreadTree = () => '',
      renderThreadNode = () => '',
      isNodeExpanded = null,
      updateThreadRailExtents = () => {},
      measureThreadRailExtentsNow = () => {},
      scheduleRailResizeUpdate = () => {},
      attachRailResizeObserver = () => {},
      refreshRailRootObservation = () => {},
      syncTimelineBusyState = () => {},
      // Pipelines passed through:
      thinkingPipeline = {},
      chromePipeline = {},
      // streamReveal controller methods:
      commitStreamRevealFullRender = () => {},
      patchStreamRevealActiveTurnRoot = () => false,
      updateStreamRevealTailState = () => {},
      // C1/C2 helpers:
      resolveProjectionStreamingRowTarget = () => null,
      resolveTurnArticleMessageId = (messageId) => String(messageId || ''),
      computeTailFingerprint = () => '',
      // Injected renderer callbacks:
      syncBackendNotice = () => {},
      renderArtifactReviewPanel = () => {},
      // Review fix (F3 memo-key completeness): the article builder flips the
      // latest settled turn's phase to review_artifact when the split review
      // panel is visible; the memo key must fold that bool or the flip goes
      // stale. Default noop-false keeps flag-off/test paths unchanged.
      isArtifactReviewVisible = () => false,
      scheduleMessageViewportSync = () => {},
      appendClientLog = () => {},
      recordChatTimelineRolloutSignal = () => ({ logged: false, count: 0 }),
      escapeSelectorValue = (value) => String(value || ''),
      // B5 virtualizer facade. setActiveTurnRoot updates the
      // pin-invariant probe before each render; rebuild is scheduled in
      // a rAF after the rail's first measurement so heights are
      // accurate; refreshScope re-observes the entries inside an
      // outerHTML-swapped active-turn root. Default is a no-op stub so
      // small-conversation paths and tests don't need to wire one.
      virtualizerFacade = {
        setActiveTurnRoot() {},
        rebuild() {},
        prepareForStructuralMorph() {},
        refreshScope() {},
      },
      // Split view W1-4a: the session this pane shows (one pane: currentSessionId).
      getPaneSessionId = () => String(state.currentSessionId || '').trim(),
      // Transcript view of the session this pane shows (renderer-render-pipeline-utils.js).
      getPaneTranscriptView = () => 'thinking',
      // Split view W3-1: does THIS pane own selection mode (a bag without one is pane 0)?
      isPaneSelecting = () => state?.ui?.selectionModePaneId === 0,
      // This pane's follow state (one pane: state.ui.followLatest).
      isFollowingLatest = () => state.ui?.followLatest === true,
    } = callbacks;
    let pendingVirtualizerRebuildFrame = null;
    // What a virtualized article (unmounted row or tail-first shell) is rebuilt from.
    const virtualizedArticleSource = tailFirstReopenUtils.createVirtualizedArticleSource();
    let mountedSessionId = null; // the chat whose articles the timeline holds (row 236 W2.1)
    // A click inside a settled root (tool row toggle, Show more, a reasoning
    // panel) changes DOM state its memoized markup lacks: drop that root's memo
    // so the next full render rebuilds it, not morphs it stale.
    const forgetInteractedRoot = (event) => {
      const rootNode = event?.target?.closest?.('.chat-thread-root[data-thread-message-id]');
      if (rootNode) uiRuntime.threadRootMarkupCache?.delete?.(String(rootNode.getAttribute('data-thread-message-id') || '').trim());
    };
    chatTimeline?.addEventListener?.('click', forgetInteractedRoot, true);

    // One record for every timeline DOM write, whatever its scope. The four
    // render lanes all build their markup with buildMessageArticleMarkup and
    // all write through the shared keyed morph, but only two of them could say
    // whether that write morphed or replaced the subtree -- so a flicker was
    // diagnosed by elimination instead of by evidence. `lane` names which of
    // the four wrote; `outcome` uses the shared morph vocabulary.
    function recordTimelineDomWrite(lane, outcome, stats) {
      const describe = typeof streamRevealUtils?.describeDomWrite === 'function'
        ? streamRevealUtils.describeDomWrite
        : null;
      if (!describe) {
        return;
      }
      recordChatTimelineRolloutSignal(
        getPaneSessionId(),
        'timeline_dom_write',
        describe(lane, outcome, stats)
      );
    }

    // `rowList` (optional): { hostId, segments } of the active turn's row list
    // (captureRowListSegments), reconciled per row so its rows keep or gain
    // their reconcile stamps instead of being stripped by this morph.
    function setTimelineMarkup(html, rowList) {
      // The whole-transcript write -- the largest of the four lanes. It now
      // shares the children-scope fallback policy with every other caller of
      // setInnerHtmlPreservingCodeScroll, so a morph that does not take still
      // preserves code-block scroll here instead of discarding it. The bare
      // innerHTML below is reachable only when the sibling module did not
      // resolve at all, which is exactly what 'morph_unavailable' records.
      let outcome = 'morph_unavailable';
      let stats;
      if (
        streamRevealUtils
        && typeof streamRevealUtils.setInnerHtmlPreservingCodeScroll === 'function'
      ) {
        const result = streamRevealUtils.setInnerHtmlPreservingCodeScroll(chatTimeline, html, {
          collectStats: true,
          rowListSegments: rowList?.segments,
          rowListHostId: rowList?.hostId,
          onError(error) {
            appendClientLog('WARN', 'timeline.keyed_morph_fallback', {
              target: 'chatTimeline',
              message: String(error?.message || error).slice(0, 200),
            });
          },
        });
        outcome = String(result?.outcome || 'morph_unavailable');
        stats = result?.stats;
      } else {
        chatTimeline.innerHTML = html;
      }
      recordTimelineDomWrite('full_render', outcome, stats);
    }

    // A full render of another chat (a cold reopen) of a long chat mounts its older settled articles
    // as shells (renderer-render-pipeline-tail-first-reopen.js); null when this render mounts them all.
    function beginTailFirstPass(paneSessionId, messageCount, projectionContext, extra) {
      // Also cold: the timeline holds no article (an empty chat opened in between clears it without a
      // full render, so mountedSessionId still names the chat before it).
      const coldReopen = paneSessionId !== mountedSessionId || !chatTimeline?.querySelector?.('article[data-message-id]');
      if (messageCount > 0) mountedSessionId = paneSessionId;
      if (!coldReopen || state.features?.featureFlags?.chat_tail_first_reopen === false
        || virtualizerFacade.canAdoptShells?.() !== true) return null;
      return tailFirstReopenUtils.createTailFirstPass({ projectionContext, ...(extra || {}) });
    }

    // Both render paths use the same per-render buildArticle closure; centralize it so the dispatcher argument order has one owner.
    function makeBuildArticle({
      messages,
      latestAssistantMessageId,
      latestReplyAssistantMessageId,
      followUpDisabledReason,
      latestRegenerateRequest,
      projectionContext,
    }) {
      // `renderOptions` (optional) passes through to buildMessageArticleMarkup
      // (the active-turn-root lane hands each article its row-segment sink).
      return (message, renderOptions) => {
        // Always handed on: a turn's block hangs on its first message while its action row acts on its last reply,
        // and that row checks for the latest reply itself.
        return buildMessageArticleMarkup(
          message,
          messages,
          latestAssistantMessageId,
          latestReplyAssistantMessageId,
          followUpDisabledReason,
          latestRegenerateRequest,
          projectionContext,
          renderOptions
        );
      };
    }

    // timeline-perf 2026-10-04: each captured article gets its own segment
    // sink. When exactly one captured article fed its sink and holds one turn
    // row list, resolve() names it so the morph reconciles that list per row
    // (settled rows keep their stamps); every other node, the user shell's
    // own row list included, morphs as before.
    function captureRowListSegments(buildArticle, shouldCapture) {
      const builds = [];
      return {
        buildArticle(message, renderOptions) {
          if (!shouldCapture(message)) return buildArticle(message, renderOptions);
          const sink = [];
          const html = buildArticle(message, { ...renderOptions, rowListSegmentSink: sink });
          if (sink.length) {
            const lists = String(html || '').split('data-turn-row-list').length - 1;
            builds.push({ hostId: String(message?.id || ''), segments: lists === 1 ? sink : null });
          }
          return html;
        },
        resolve: () => (builds.length === 1 && builds[0].segments ? builds[0] : null),
      };
    }

    // The message ids rendered under a turn root (its whole subtree).
    function collectTurnMessageIds(threadTree, rootId) {
      const ids = new Set();
      const normalizedRootId = String(rootId || '').trim();
      if (!normalizedRootId) return ids;
      const pending = [threadTree?.nodeById?.get?.(normalizedRootId)];
      while (pending.length) {
        const node = pending.pop();
        if (!node) continue;
        ids.add(String(node.message?.id || node.id || '').trim());
        if (Array.isArray(node.children)) pending.push(...node.children);
      }
      return ids;
    }

    // Finding 3: fingerprint the regenerate-request object into a short,
    // stable string so it can fold into the session-global markup-cache key
    // without threading the whole object through renderThreadTree/renderThreadNode.
    function fingerprintRegenerateRequest(latestRegenerateRequest) {
      if (!latestRegenerateRequest) {
        return '';
      }
      try {
        return JSON.stringify(latestRegenerateRequest);
      } catch (_error) {
        return String(latestRegenerateRequest.reason || latestRegenerateRequest.allowed || '');
      }
    }

    // Finding 3: messageFingerprints (from computeMessageFingerprintList) is
    // an array parallel to `messages`, not keyed by id. Build the id lookup
    // once per full render so computeRootMarkupKey (thread-dom.js) can pull a
    // subtree's content fingerprints in O(1) per message instead of
    // re-fingerprinting.
    // NOTE: deliberately built from THIS render's own `messages`/`messageFingerprints`
    // rather than reusing projectionContext.messageContentFingerprintById — that
    // map is keyed off the projection context's canonical `sourceMessages`, which
    // is not guaranteed index-aligned with the array rendered here. Keeping the
    // build local costs one extra O(n) Map pass (rides on an already-O(n) full
    // render) but keeps the memo key aligned to exactly what is drawn.
    function buildMessageFingerprintById(messages, messageFingerprints) {
      if (!Array.isArray(messageFingerprints) || !Array.isArray(messages)) {
        return null;
      }
      const byId = new Map();
      for (let index = 0; index < messages.length; index += 1) {
        const messageId = String(messages[index]?.id || '').trim();
        if (messageId && !byId.has(messageId)) {
          byId.set(messageId, String(messageFingerprints[index]?.content || ''));
        }
      }
      return byId;
    }

    function performFullMessageRender(
      messages,
      threadTree,
      latestAssistantMessageId,
      latestReplyAssistantMessageId,
      followUpDisabledReason,
      latestRegenerateRequest,
      structureSignature,
      derivedState,
      forcedOpenIds,
      projectionContext,
      timelineDividerByMessageId,
      messageFingerprints
    ) {
      const paneSessionId = getPaneSessionId();
      const buildArticle = makeBuildArticle({
        messages,
        latestAssistantMessageId,
        latestReplyAssistantMessageId,
        followUpDisabledReason,
        latestRegenerateRequest,
        projectionContext,
      });
      virtualizedArticleSource.remember(buildArticle, messages);

      // Finding 3: settled-root markup memoization. Flag-gated the same way
      // other renderer rollout flags read straight off state.features.featureFlags
      // (no state.ui mirror). The active/
      // streaming root is never memoized — renderThreadTree/renderThreadNode
      // skip the cache for String(node.id) === renderOptions.activeTurnRootMessageId.
      const memoEnabled = state.features?.featureFlags?.thread_root_markup_memo === true;
      uiRuntime.threadRootMarkupCache = uiRuntime.threadRootMarkupCache || new Map();
      // Per-node .content fingerprints are what discriminate a settled root's
      // content in the cache key; only memoize when they're available — a
      // blank fingerprint could not tell two revisions of a message apart.
      // (This is the same completeness the whole-transcript render no-op guard
      // already trusts, so a per-node key is as safe as skipping a render.)
      const messageFingerprintById = buildMessageFingerprintById(messages, messageFingerprints);
      // NOTE: do NOT fold the whole-transcript messageTokenSignature into the
      // per-root key. It is just the join of every message's .content, so each
      // subtree's own per-node .content already captures its content — adding
      // the transcript-wide signature over-invalidates (every settled root
      // would miss whenever the active turn streams a token), defeating the
      // memo in exactly the structural-update-while-streaming case it targets.
      //
      // Review fix (memo-key completeness): buildMessageArticleMarkup reads
      // several ambient UI states straight off `state`/callbacks that are NOT
      // captured by the per-root content key. A root memoized before one of
      // them changed would be served stale (the F1 stale-cache class). Guard
      // each markup-affecting ambient input:
      //  - editingMessageId: the edited USER root swaps its bubble for the
      //    inline editor (article-markup buildMessageInnerMarkup) — exclude
      //    that one root from memo eligibility (it is a root: role==='user').
      //  - selection mode (this pane owns it): every settled root grows a selection checkbox/handle
      //    (resolveSelectionState) — suspend the whole cache while selection
      //    mode is active (rare, short); no root memoizes this render.
      //  - review_artifact: isArtifactReviewVisible() flips the latest settled
      //    turn's phase — fold the bool into sessionGlobals so a panel toggle
      //    busts every root's key once (isArtifactReviewVisible is false in the
      //    common case, so this does not perturb keys normally).
      const editingMessageId = state.ui && typeof state.ui.editingMessageId === 'string'
        ? state.ui.editingMessageId
        : '';
      const selectionModeActive = isPaneSelecting() === true;
      const artifactReviewVisible = typeof isArtifactReviewVisible === 'function'
        ? isArtifactReviewVisible() === true
        : false;
      const sessionGlobals = {
        sessionId: paneSessionId,
        latestReplyAssistantMessageId,
        followUpDisabledReason,
        regenerateRequestFingerprint: fingerprintRegenerateRequest(latestRegenerateRequest),
        artifactReviewVisible,
        // Expansion defaults differ per view, so a memoized root must not
        // serve another view's markup (renderer-render-pipeline-thread-dom.js key).
        transcriptView: getPaneTranscriptView(),
        bookmarks: globalThis.rendererChatMessageActionBindings?.bookmarksKey(state, paneSessionId) || '',
      };
      // A projection-state revision bump means projection ROWS changed without
      // any message content changing (terminal reconcile consumption,
      // row-model rollback). The per-root memo key is built from message
      // fingerprints only, so a root memoized during the pre-reconcile render
      // would be served stale — drop the memo so every root rebuilds from the
      // corrected projection this one time (once per turn terminal). This runs
      // before the caller (renderer-render-pipeline-message-renderer.js)
      // advances projectionCommittedRevisionKey, so the compare below sees the
      // last COMMITTED revision — and keeps clearing on every retry if a
      // dropped render leaves the commit stale. `undefined` means no timeline
      // commit has happened yet (fresh runtime): the memo is empty, nothing to
      // drop. A session switch also mismatches (the key is session-scoped) and
      // clears once — deliberate, not just tolerated: a reconcile stored while
      // the session was backgrounded is consumed on its first render after
      // switching back, and roots memoized before that reconcile must not be
      // served over the corrected projection.
      const projectionRevisionKey = String(projectionContext?.projectionStateRevisionKey || '');
      if (
        uiRuntime.projectionCommittedRevisionKey !== undefined
        && uiRuntime.projectionCommittedRevisionKey !== projectionRevisionKey
      ) {
        uiRuntime.threadRootMarkupCache?.clear();
      }
      // Keep per-row reconciliation across the active turn's terminal settle
      // renders (complete, hydration, postwork close) and the latest root so
      // unchanged settled tool rows keep their DOM and syntax highlighting.
      const activeRootId = String(projectionContext?.activeTurnRootMessageId || '').trim();
      if (activeRootId) {
        uiRuntime.rowListReconcileSessionId = paneSessionId;
        uiRuntime.rowListReconcileTurnRootId = activeRootId;
      } else if (uiRuntime.rowListReconcileSessionId !== paneSessionId) {
        uiRuntime.rowListReconcileSessionId = paneSessionId;
        uiRuntime.rowListReconcileTurnRootId = '';
      }
      const rememberedRootId = uiRuntime.rowListReconcileTurnRootId
        && threadTree?.nodeById?.has?.(uiRuntime.rowListReconcileTurnRootId)
        ? uiRuntime.rowListReconcileTurnRootId
        : '';
      const tailRootNode = Array.isArray(threadTree?.roots) && threadTree.roots.length
        ? threadTree.roots[threadTree.roots.length - 1]
        : null;
      const reconcileRootId = activeRootId
        || rememberedRootId
        || String(tailRootNode?.message?.id || tailRootNode?.id || '').trim();
      const tailFirst = beginTailFirstPass(paneSessionId, messages.length, projectionContext, {
        threadTree,
        editingMessageId,
        selectionModeActive,
        isNodeExpanded: typeof isNodeExpanded === 'function'
          ? (node) => isNodeExpanded(node, paneSessionId, forcedOpenIds)
          : null,
      });
      const activeTurnMessageIds = collectTurnMessageIds(threadTree, reconcileRootId);
      const activeRowList = captureRowListSegments(tailFirst ? tailFirst.wrap(buildArticle) : buildArticle,
        (message) => activeTurnMessageIds.has(String(message?.id || '').trim()));
      const html = renderThreadTree(threadTree, paneSessionId, forcedOpenIds, activeRowList.buildArticle, {
        dividerByMessageId: timelineDividerByMessageId,
        markupCache: (!tailFirst && memoEnabled && messageFingerprintById) ? uiRuntime.threadRootMarkupCache : null,
        activeTurnRootMessageId: String(projectionContext?.activeTurnRootMessageId || ''),
        editingMessageId,
        selectionModeActive,
        sessionGlobals,
        messageFingerprintById,
        resolveRunLineText: (messageId) => runTimeline?.buildRunLineMarkup(state, paneSessionId, projectionContext?.turnIdByMessageId?.get?.(messageId), String) || '',
      });
      pruneMapOldestFirst(uiRuntime.threadRootMarkupCache, LONG_THREAD_BUDGETS.rootMarkupEntries, {
        isPinned(rootId) {
          return String(rootId || '').trim() === String(projectionContext?.activeTurnRootMessageId || '').trim();
        },
      });
      const longThreadBudgetStats = {
        ...(state.ui?.longThreadBudgetStats || {}),
        ...(uiRuntime.longThreadBudgetStats || {}),
        rootMarkupEntries: uiRuntime.threadRootMarkupCache.size,
        rootMarkupCap: LONG_THREAD_BUDGETS.rootMarkupEntries,
      };
      uiRuntime.longThreadBudgetStats = longThreadBudgetStats;
      if (state.ui && typeof state.ui === 'object') {
        state.ui.longThreadBudgetStats = longThreadBudgetStats;
      }
      const mounted = tailFirst ? tailFirst.finish(html) : { html, shells: null };
      virtualizerFacade.prepareForStructuralMorph?.();
      setTimelineMarkup(mounted.html, activeRowList.resolve());
      if (mounted.shells) virtualizerFacade.adoptShells(mounted.shells);
      updateStreamRevealTailState([], computeTailFingerprint);
      const streamingRowTarget = resolveProjectionStreamingRowTarget(projectionContext);

      commitStreamRevealFullRender({
        currentSessionId: paneSessionId,
        structureSignature,
        latestAssistantMessageId,
        messages,
        streamingMessage: derivedState ? derivedState.streamingMessage : undefined,
        streamingArticleMessageId: resolveTurnArticleMessageId(
          String(derivedState?.streamingMessage?.id || ''),
          projectionContext
        ),
        streamingRowTarget: streamingRowTarget
          ? {
            turnId: streamingRowTarget.turnId,
            rowKind: streamingRowTarget.rowKind,
            toolCallId: streamingRowTarget.toolCallId,
          }
          : null,
        activeTurnRootMessageId: projectionContext?.activeTurnRootMessageId,
        activeTurnStructureHash: projectionContext?.activeTurnStructureHash,
        activeTurnTailFingerprint: projectionContext?.activeTurnTailFingerprint,
      });

      if (window.markdownUtils && typeof window.markdownUtils.renderInlineMermaidBlocks === 'function') {
        window.markdownUtils.renderInlineMermaidBlocks(chatTimeline, { isStreaming: false });
      }
      renderMathAfterTimelinePatch();
      decorateCodeAfterTimelinePatch();

      schedulePredictedHeightCleanup({ beforePaint: isFollowingLatest() === true });
      // Finding 2: attach first so its cancel clears the PREVIOUS render's
      // pending debounce timer/rAF, then measure synchronously so each
      // thread toggle is placed before paint. The observer's own later
      // initial-fire still runs
      // through the debounced scheduleRailResizeUpdate for subsequent
      // resizes; it will coalesce to the same values (harmless).
      attachRailResizeObserver();
      measureThreadRailExtentsNow();

      // B5 virtualization hook. Update the active-turn-root pin probe
      // first so the virtualizer's first observer-callback batch knows
      // which root to keep mounted while streaming. Defer rebuild() one
      // rAF so the rail tick runs first and entries are laid out — the
      // virtualizer needs accurate getBoundingClientRect heights to size
      // its placeholders.
      virtualizerFacade.setActiveTurnRoot(projectionContext?.activeTurnRootMessageId || '');
      if (pendingVirtualizerRebuildFrame !== null) return;
      pendingVirtualizerRebuildFrame = true;
      const frameId = requestAnimationFrame(function virtualizerRebuildAfterRail() {
        pendingVirtualizerRebuildFrame = null;
        virtualizerFacade.rebuild();
      });
      if (pendingVirtualizerRebuildFrame !== null) pendingVirtualizerRebuildFrame = frameId;
    }

    function tryPatchActiveTurnRoot(messages, threadTree, forcedOpenIds, latestAssistantMessageId, latestReplyAssistantMessageId, followUpDisabledReason, latestRegenerateRequest, structureSignature, projectionContext, timelineDividerByMessageId, buildOptions = null) {
      // Why the fast path declined, charged to the full render that follows
      // (message-renderer); '' when there is no live turn root to patch.
      const decline = (reason) => { uiRuntime.activeTurnRootDecline = reason; return false; };
      uiRuntime.activeTurnRootDecline = '';
      // The root id alone gates the repaint scope because a live turn may have no streaming segment.
      if (!projectionContext?.available || !projectionContext.activeTurnRootMessageId) {
        return false;
      }
      if (!state.ui?.chatTimelineBatch4FastPathEnabled) return decline('fast_path_off');
      const activeRootId = String(projectionContext.activeTurnRootMessageId || '').trim();
      const paneSessionId = getPaneSessionId();
      const activeRootNode = threadTree?.nodeById?.get?.(activeRootId) || null;
      if (!activeRootNode) {
        return decline('root_not_in_tree');
      }
      const diagnostics = { reason: '' };
      const activeRootSelector = '.chat-thread-root[data-thread-message-id="'
        + escapeSelectorValue(activeRootId)
        + '"]';
      const previousRootEl = chatTimeline?.querySelector?.(activeRootSelector) || null;
      const buildTurnArticle = makeBuildArticle({
        messages,
        latestAssistantMessageId,
        latestReplyAssistantMessageId,
        followUpDisabledReason,
        latestRegenerateRequest,
        projectionContext,
      });
      const buildArticle = buildOptions
        ? (message, renderOptions) => buildTurnArticle(message, { ...renderOptions, ...buildOptions }) : buildTurnArticle;
      // timeline-perf 2026-10-04: every tool-gap event repaints this root, and
      // morphing every node of every settled row made a long turn quadratic.
      const rowListCapture = captureRowListSegments(buildArticle, () => true);
      const patched = patchStreamRevealActiveTurnRoot({
        currentSessionId: paneSessionId,
        structureSignature,
        activeTurnRootMessageId: activeRootId,
        turnStructureHash: projectionContext.activeTurnStructureHash,
        turnTailFingerprint: projectionContext.activeTurnTailFingerprint,
        expectedRootOrder: Array.isArray(threadTree?.roots) ? threadTree.roots.map((node) => String(node?.id || '').trim()).filter(Boolean) : [],
        buildTurnRootMarkup: () => renderThreadNode(activeRootNode, 0, paneSessionId, forcedOpenIds, rowListCapture.buildArticle, {
          dividerByMessageId: timelineDividerByMessageId,
          suppressOwnLeadingDivider: true,
        }),
        resolveRowListSegments: rowListCapture.resolve,
        diagnostics,
      });
      if (!patched) decline(diagnostics.reason || 'declined');

      if (patched) {
        // The active-turn root's outerHTML was just swapped — its old
        // .chat-entry observers are pointing at detached nodes. Tell the
        // virtualizer to re-observe the freshly-built subtree.
        virtualizerFacade.setActiveTurnRoot(activeRootId);
        if (chatTimeline) {
          const rootEl = chatTimeline.querySelector(activeRootSelector);
          if (rootEl) {
            virtualizerFacade.refreshScope(rootEl);
          }
          refreshRailRootObservation(rootEl, previousRootEl);
        }
      }

      return patched;
    }

    function decorateTranscriptFollowUpButtonsIn(containerEl) {
      // Scoped variant — used by both the full-render sweep (containerEl
      // = chatTimeline) and B5 onAfterMount re-decoration (containerEl =
      // a freshly-restored .chat-entry). The decorator is idempotent so
      // calling it twice on the same row is safe.
      if (!containerEl || typeof containerEl.querySelectorAll !== 'function') {
        return;
      }
      const hoverRows = containerEl.querySelectorAll('.chat-hover-row[data-hover-row="true"]');
      for (const hoverRow of hoverRows) {
        const messageId = String(hoverRow.getAttribute('data-message-id') || '').trim();
        if (!messageId) {
          continue;
        }
        const entry = hoverRow.closest('.chat-entry[data-message-role]');
        if (!entry || String(entry.getAttribute('data-message-role') || '').trim() !== 'assistant') {
          continue;
        }
        // Skip already-decorated rows before doing any expensive DOM walks
        // — this loop runs on every transcript render.
        const actionContainer = hoverRow.querySelector('.chat-hover-actions');
        if (!actionContainer || actionContainer.querySelector('[data-message-action="follow-up"]')) {
          continue;
        }
        // Gate: only decorate turns the user might actually want to defer
        // (proactive blocks, substantial replies, or an upstream opt-in).
        // Tool work alone doesn't qualify — a chatty turn that happens to
        // invoke an introspection tool shouldn't surface follow-up actions.
        const optedIn = entry.dataset.followupsEligible === 'true';
        const hasProactive = !optedIn
          && !!entry.querySelector('.proactive-suggestion-block, .interactive-card');
        let isSubstantial = false;
        if (!optedIn && !hasProactive) {
          let total = 0;
          for (const bubble of entry.querySelectorAll('.chat-bubble')) {
            total += (bubble.textContent || '').length;
            if (total >= FOLLOWUP_SUBSTANTIAL_BUBBLE_CHARS) {
              isSubstantial = true;
              break;
            }
          }
        }
        if (!optedIn && !hasProactive && !isSubstantial) {
          continue;
        }
        const actionBtn = (typeof globalThis !== 'undefined' && globalThis.inventoryActionButton)
          || (typeof require === 'function' ? require('../inventory/action-button') : null);
        const followUpBtn = actionBtn.createElement(document, {
          plain: true,
          className: 'chat-hover-action chat-hover-action-text message-action-button',
          textContent: jt('chat.renderEffects.followUp', 'Follow up'),
          id: 'follow-up',
          dataset: { 'message-action': 'follow-up', 'message-id': messageId },
          ariaLabel: jt('chat.renderEffects.saveToOpenLoops', 'Save to Open Loops'),
          title: jt('chat.renderEffects.saveToOpenLoops', 'Save to Open Loops'),
        });
        actionContainer.append(followUpBtn);
      }
    }

    function decorateTranscriptFollowUpButtons() {
      // Original full-sweep entry point. Backwards-compatible wrapper
      // around the new scoped variant — runPostTimelineRenderEffects and
      // any external callers keep working unchanged.
      decorateTranscriptFollowUpButtonsIn(chatTimeline);
    }

    // Resolve the patched turn's article so a stream-patch frame can scope the
    // (idempotent, container-scoped) follow-up decorator to that one article
    // instead of sweeping every hover row in the timeline (finding #16).
    function resolvePatchedFollowUpRoot(messageId) {
      const id = String(messageId || '').trim();
      if (!id || /["\\]/.test(id) || !chatTimeline || typeof chatTimeline.querySelector !== 'function') {
        return null;
      }
      try {
        return chatTimeline.querySelector('.chat-entry[data-message-id="' + id + '"]');
      } catch (_error) {
        return null;
      }
    }

    // B5: one decorator channel resolves the patched root once per render/patch and
    // drives the post-render decorators. The follow-up decorator subscribes here; the
    // viewport sync below reuses the same scope.patchedRoot.
    const decoratorChannel = (decoratorChannelUtils
      && typeof decoratorChannelUtils.createTimelineDecoratorChannel === 'function')
      ? decoratorChannelUtils.createTimelineDecoratorChannel({ chatTimeline })
      : null;
    if (decoratorChannel) {
      decoratorChannel.subscribe('follow-up', function followUpDecorator(scope) {
        if (!scope.decorateFollowUps) {
          return;
        }
        if (scope.patchedRoot) {
          decorateTranscriptFollowUpButtonsIn(scope.patchedRoot);
        } else {
          decorateTranscriptFollowUpButtons();
        }
      });
    }

    function renderLiveThinkingChip() {
      return thinkingPipeline.renderLiveThinkingChip?.();
    }

    function renderInlineMermaidAfterTimelinePatch(isStreaming, targetRoot = chatTimeline) {
      if (window.markdownUtils && typeof window.markdownUtils.renderInlineMermaidBlocks === 'function') {
        // The timeline marks the text still being written, so a sketch waits by that mark, not by
        // being last in a live turn (a turn parked on a plan streams nothing).
        window.markdownUtils.renderInlineMermaidBlocks(targetRoot, { isStreaming: Boolean(isStreaming), liveTextMarked: true });
      }
      renderMathAfterTimelinePatch(targetRoot);
      decorateCodeAfterTimelinePatch(targetRoot);
    }

    // KaTeX live-DOM typeset pass: same post-insert seam as the
    // Mermaid pass above. Idempotent — already-rendered wrappers are skipped.
    function renderMathAfterTimelinePatch(targetRoot = chatTimeline) {
      if (window.markdownMathUtils && typeof window.markdownMathUtils.renderMathInto === 'function') {
        window.markdownMathUtils.renderMathInto(targetRoot);
      }
    }

    // Syntax-color pass for code that reaches the DOM outside the markdown
    // renderer: tool-detail sections rendered already expanded (status
    // auto-expand, user-expanded rows on re-render) and legacy diff hunks.
    // Idempotent — nodes marked data-code-highlighted are skipped.
    function decorateCodeAfterTimelinePatch(targetRoot = chatTimeline) {
      const codeHighlight = window.rendererCodeHighlight;
      if (codeHighlight && typeof codeHighlight.decorateCodeBlocks === 'function' && targetRoot) {
        codeHighlight.decorateCodeBlocks(targetRoot);
      }
    }

    // Re-trigger heavy lazy decorations for a virtualizer-restored article:
    // B4 lazy-Mermaid loses its IntersectionObserver targets when markdown
    // blocks unmount (re-observe them), math wrappers re-typeset
    // idempotently, and hover-action follow-up decoration never ran on the
    // un-mounted markup. Every pass is best-effort in isolation so one
    // failing decoration can't suppress the others.
    function redecorateVirtualizedEntry(containerEl) {
      if (!containerEl) return;
      try {
        if (window.markdownUtils && typeof window.markdownUtils.renderInlineMermaidBlocks === 'function') {
          window.markdownUtils.renderInlineMermaidBlocks(containerEl, { isStreaming: false });
        }
      } catch (_mermaidErr) { /* best-effort */ }
      try {
        if (window.markdownMathUtils && typeof window.markdownMathUtils.renderMathInto === 'function') {
          window.markdownMathUtils.renderMathInto(containerEl);
        }
      } catch (_mathErr) { /* best-effort */ }
      try {
        decorateCodeAfterTimelinePatch(containerEl);
      } catch (_codeErr) { /* best-effort */ }
      try {
        decorateTranscriptFollowUpButtonsIn(containerEl);
      } catch (_decorateErr) { /* best-effort */ }
      try {
        resyncQueuedBubbles();
      } catch (_queuedErr) { /* best-effort */ }
      resyncChangePictures(containerEl);
    }

    // A queued send's greyed bubble and its line are applied by the composer
    // render, not the article markup, so every timeline write re-applies them.
    function resyncQueuedBubbles() {
      globalThis.rendererRuntimeQueueView?.resyncQueuedBubbles?.(chatTimeline);
    }

    // Row 122: the chat draws no pictures, but a turn can only be pictured while
    // its files match the disk, so every timeline write lets the last reply ask
    // for its pictures for the Changes view (best-effort).
    function resyncChangePictures(root) {
      try {
        globalThis.rendererCodeReviewRail?.captureChatPictures?.({
          root: root || chatTimeline,
          timeline: chatTimeline,
          getSessionId: getPaneSessionId,
          isEnabled: () => state.features?.featureFlags?.change_pictures !== false,
          getTurns: (sessionId) => {
            const turns = uiRuntime.projectionContextBySession?.get?.(sessionId)?.currentContext?.viewModelByTurnId;
            return turns instanceof Map ? Array.from(turns.values()) : [];
          },
        });
      } catch (_picturesErr) { /* best-effort */ }
    }

    function syncPostRenderChrome() {
      // Inlines the former local utils.js wrappers `syncSurfaceStates()` and
      // `renderOriginChip()` directly onto chromePipeline. Both wrappers were
      // pure delegations; the indirection has no behavioral value here.
      chromePipeline.syncSurfaceStates?.();
      chromePipeline.renderOriginChip?.();
      syncBackendNotice();
      renderArtifactReviewPanel();
    }

    function runPostTimelineRenderEffects(messages, options) {
      const opts = options || {};
      syncTimelineBusyState();
      // Resolve the patched root once and run the follow-up decorator through the channel;
      // the viewport sync below reuses the same scope.patchedRoot.
      const decoratorScope = decoratorChannel
        ? decoratorChannel.dispatch({
          patchedMessageId: opts.patchedMessageId || '',
          decorateFollowUps: opts.decorateFollowUps === true,
          syncViewport: opts.syncViewport === true,
        })
        : null;
      let patchedRoot = decoratorScope ? decoratorScope.patchedRoot : null;
      if (!decoratorChannel && opts.decorateFollowUps) {
        // Defensive: channel module unavailable -> preserve the old inline behavior.
        patchedRoot = opts.patchedMessageId
          ? resolvePatchedFollowUpRoot(opts.patchedMessageId)
          : null;
        if (patchedRoot) {
          decorateTranscriptFollowUpButtonsIn(patchedRoot);
        } else {
          decorateTranscriptFollowUpButtons();
        }
      }
      resyncQueuedBubbles();
      resyncChangePictures(patchedRoot);
      if (opts.patchedMessageId && patchedRoot && typeof patchedRoot.closest === 'function') {
        const patchedRailRoot = patchedRoot.closest('.chat-thread-root');
        if (patchedRailRoot) scheduleRailResizeUpdate(patchedRailRoot);
      }
      if (Object.prototype.hasOwnProperty.call(opts, 'inlineMermaidStreaming')) {
        // A surgical live patch names the nodes it wrote: decorate those, not
        // the whole turn article with every finished checkpoint in it.
        if (Array.isArray(opts.decorateRoots)) {
          opts.decorateRoots.filter((root) => root?.isConnected)
            .forEach((root) => renderInlineMermaidAfterTimelinePatch(opts.inlineMermaidStreaming, root));
        } else {
          renderInlineMermaidAfterTimelinePatch(opts.inlineMermaidStreaming, patchedRoot || chatTimeline);
        }
      }
      if (opts.patchedMessageId) {
        syncPatchedArticlePrediction(opts.patchedMessageId, opts.predictedHeight);
      }
      if (opts.cleanupPredictedHeights) {
        schedulePredictedHeightCleanup({ beforePaint: isFollowingLatest() === true });
      }
      if (opts.liveThinking !== false) {
        renderLiveThinkingChip();
      }
      if (opts.syncViewport) {
        scheduleMessageViewportSync(messages, {
          patchedRoot,
        });
      }
      if (opts.syncChrome) {
        syncPostRenderChrome();
      }
    }

    /* ---- sprite helpers ---- */
    function hideAssistantSprite(options) {
      return thinkingPipeline.hideAssistantSprite?.(options);
    }

    function updateAssistantSpritePosition(messages, derivedState, options) {
      return thinkingPipeline.updateAssistantSpritePosition?.(messages, derivedState, options);
    }

    /* ---- render functions ---- */
    function renderLayout() {
      return chromePipeline.renderLayout?.();
    }

    function dispose() {
      virtualizedArticleSource.clear();
      chatTimeline?.removeEventListener?.('click', forgetInteractedRoot, true);
      if (pendingVirtualizerRebuildFrame === null) return;
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pendingVirtualizerRebuildFrame);
      pendingVirtualizerRebuildFrame = null;
    }

    return {
      performFullMessageRender,
      tryPatchActiveTurnRoot,
      syncPostRenderChrome,
      runPostTimelineRenderEffects,
      renderLiveThinkingChip,
      hideAssistantSprite,
      updateAssistantSpritePosition,
      renderLayout,
      dispose,
      // Scoped follow-up decorator — exported so the B5 virtualizer's
      // onAfterMount can re-decorate a freshly-restored .chat-entry
      // without sweeping the whole timeline.
      decorateTranscriptFollowUpButtonsIn,
      redecorateVirtualizedEntry,
      buildVirtualizedEntryInnerHtml: virtualizedArticleSource.buildInnerHtml,
    };
  }

  return { createRenderEffectsPipeline };
});
