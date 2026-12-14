/* renderer/chat/renderer-chat-scroll-coordinator.js
 * Sole native-scroll owner for the chat timeline. Coalesces input bursts,
 * classifies reader intent, maintains a detached-reader logical anchor, and
 * dispatches one immutable ScrollFrameSnapshot to scroll consumers per frame.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./chat-scroll-utils'));
    return;
  }
  root.rendererChatScrollCoordinator = factory(root.chatScrollUtils || {});
})(typeof globalThis !== 'undefined' ? globalThis : this, function (scrollUtils) {
  'use strict';

  var FOLLOW_THRESHOLD = Number(scrollUtils.DEFAULT_SCROLL_FOLLOW_THRESHOLD) || 48;
  var USER_INTENT_WINDOW_MS = 180;
  var PROGRAMMATIC_MARKER_TTL_MS = 1000;
  // Backstop for a smooth explicit navigation that never reports scrollend
  // (the target was already in place, or the animation was cut short).
  var SMOOTH_NAVIGATION_BACKSTOP_MS = 1000;
  // A smooth reveal whose target already sits in place animates nothing and
  // reports no scrollend: with no scroll event in this window the hold ends.
  var SMOOTH_NAVIGATION_IDLE_RELEASE_MS = 100;
  var SLOW_FRAME_MS = 50;
  // An unmarked downward move landing this close to the bottom this soon after
  // reader input is the reader arriving (scrollbar release, slow frame), 2026-12-11.
  var BOTTOM_ARRIVAL_PX = 2, BOTTOM_ARRIVAL_INPUT_MS = 1000;
  var DIAGNOSTIC_INTERVAL_MS = 5000;
  var TELEMETRY_INTERVAL_MS = 1000;
  var UNATTRIBUTED_JUMP_PX = 120;
  // Row 131: an upward move this large under a followed reader is a snap.
  var SCROLL_SNAP_MIN_PX = 8;
  var MAX_TELEMETRY_ROW_KINDS = 12;
  // HB-005: one live-follow writer runs at most once per display frame (60-144
  // per second); a sustained rate above this is a write feedback loop.
  var SCROLL_WRITE_RATE_WARN_PER_SECOND = 240;
  var SCROLL_KEYS = new Set([
    'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Spacebar',
  ]);
  var DISPOSED_SNAPSHOT = Object.freeze({
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    bottomDistance: 0,
    nearBottom: true,
    direction: 'none',
    userInitiated: false,
    programmaticReason: null,
    timestamp: 0,
  });

  function finiteNumber(value, fallback) {
    var number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function now(win) {
    var performanceRef = win && win.performance;
    return performanceRef && typeof performanceRef.now === 'function'
      ? performanceRef.now()
      : Date.now();
  }

  function consumesScrollKey(target) {
    if (!target) return false;
    var tagName = String(target.tagName || '').toLowerCase();
    if (['input', 'textarea', 'select', 'button', 'a', 'summary'].includes(tagName)) return true;
    if (target.isContentEditable === true) return true;
    return Boolean(target.closest && target.closest(
      'input, textarea, select, button, a, summary, [contenteditable="true"], [contenteditable=""]'
    ));
  }

  function createChatScrollCoordinator(deps) {
    var options = deps || {};
    var state = options.state || { ui: {} };
    if (!state.ui || typeof state.ui !== 'object') state.ui = {};
    // Split view: the pane's own follow intent and session; unsupplied, the single-pane backing.
    var followState = options.followState || { get: function () { return state.ui.followLatest; } };
    var getSessionId = typeof options.getSessionId === 'function'
      ? options.getSessionId : function () { return state.currentSessionId; };
    var scrollContainer = options.scrollContainer || null;
    var timelineContainer = options.timelineContainer || scrollContainer;
    var win = options.window || (typeof window !== 'undefined' ? window : globalThis);
    var requestFrame = typeof options.requestFrame === 'function'
      ? options.requestFrame
      : function fallbackRequestFrame(callback) {
        if (win && typeof win.requestAnimationFrame === 'function') return win.requestAnimationFrame(callback);
        if (win && typeof win.setTimeout === 'function') {
          return win.setTimeout(function runFallbackFrame() { callback(now(win)); }, 16);
        }
        callback(now(win));
        return 0;
      };
    var cancelFrame = typeof options.cancelFrame === 'function'
      ? options.cancelFrame
      : function fallbackCancelFrame(handle) {
        if (win && typeof win.cancelAnimationFrame === 'function') win.cancelAnimationFrame(handle);
        else if (win && typeof win.clearTimeout === 'function') win.clearTimeout(handle);
      };
    var appendClientLog = typeof options.appendClientLog === 'function'
      ? options.appendClientLog
      : function noopAppendClientLog() {};
    var isStreaming = typeof options.isStreaming === 'function' ? options.isStreaming : null;
    var renderJumpControls = typeof options.renderJumpControls === 'function'
      ? options.renderJumpControls
      : function noopRenderJumpControls() {};
    var contentGeneration = 0;
    var contentMutationObserver = null;
    var hasContentMutationObserver = false;
    var anchorRegistry = typeof scrollUtils.createLogicalScrollAnchorRegistry === 'function'
      ? scrollUtils.createLogicalScrollAnchorRegistry({
          cap: 2,
          threshold: FOLLOW_THRESHOLD,
          preferEntries: true,
          refineEntries: true,
          getContentGeneration: function getContentGeneration() { return contentGeneration; },
        })
      : null;

    var viewportController = null;
    var unreadController = null;
    var wayfinderController = null;
    var timelineVirtualizer = null;
    var frameHandle = 0;
    var attached = false;
    var disposed = false;
    var pointerActive = false;
    var touchActive = false;
    var pendingUserIntent = false;
    var userIntentUntil = 0;
    // A scroll event seen while intent was fresh credits a frame that runs late.
    var scrollIntentPending = false;
    var lastUserInputAt = -Infinity;
    var sessionPositions = typeof scrollUtils.createSessionPositionMemory === 'function'
      ? scrollUtils.createSessionPositionMemory({ now: function sessionNow() { return now(win); } }) : null;
    var pendingProgrammaticReason = null;
    var programmaticMarkerArmedAt = 0;
    var smoothNavigationUntil = 0;
    var smoothNavigationTimer = null;
    var smoothNavigationStartTop = 0;
    var smoothNavigationScrolls = 0;
    var deferredAnchorRestore = false;
    // Where the timeline sat when the reader anchor was last captured or
    // restored; null while no anchor is held.
    var readerAnchorTop = null;
    // Width and content height at the anchor's capture or restore; null: none held.
    var readerAnchorShape = null;
    var lastScrollTop = finiteNumber(scrollContainer && scrollContainer.scrollTop, 0);
    var lastSnapshot = null;
    var detachListeners = [];
    var lastDiagnosticAt = -Infinity;
    var lastTelemetryAtByEvent = new Map();
    var lastAttributedMoveReason = null;
    var lastAttributedFrameAt = 0;
    var lastFrameContentGeneration = 0;
    var frameDurationSamples = [];
    var durationSortScratch = [];
    var p95DurationDirty = false;
    var stats = {
      frames: 0,
      scrollEvents: 0,
      inputEvents: 0,
      coalescedEvents: 0,
      userFrames: 0,
      malformedMetrics: 0,
      lastFrameDurationMs: 0,
      maxFrameDurationMs: 0,
      p95FrameDurationMs: 0,
      listenerCount: 0,
      pendingFrame: false,
      disposed: false,
    };
    var publishedStats = {};
    var writeRateMeter = typeof scrollUtils.createScrollWriteRateMeter === 'function'
      ? scrollUtils.createScrollWriteRateMeter({ windowMs: 1000 })
      : null;
    var writeRateLoggedThisTurn = false;

    // attach() connects; detach and dispose() disconnect. An unbound coordinator watches nothing (runFrame then scans).
    function connectContentObserver() {
      if (contentMutationObserver || !win || typeof win.MutationObserver !== 'function' || !timelineContainer) return;
      try {
        contentMutationObserver = new win.MutationObserver(function handleTimelineMutation() {
          contentGeneration += 1;
          if (sessionPositions && sessionPositions.isPending()) scheduleFrame();
        });
        contentMutationObserver.observe(timelineContainer, { childList: true, subtree: true });
        hasContentMutationObserver = true;
      } catch (_error) {
        try { contentMutationObserver?.disconnect?.(); } catch (_disconnectError) { /* best-effort */ }
        contentMutationObserver = null;
      }
    }

    function disconnectContentObserver() {
      try { contentMutationObserver?.disconnect?.(); } catch (_error) { /* best-effort */ }
      contentMutationObserver = null;
      hasContentMutationObserver = false;
    }

    function logRateLimited(eventName, details) {
      var timestamp = now(win);
      if (timestamp - lastDiagnosticAt < DIAGNOSTIC_INTERVAL_MS) return;
      lastDiagnosticAt = timestamp;
      try { appendClientLog('WARN', eventName, details || {}); } catch (_error) { /* best-effort */ }
    }

    function logTelemetry(level, eventName, details) {
      var timestamp = now(win);
      var lastTimestamp = lastTelemetryAtByEvent.get(eventName);
      if (lastTimestamp !== undefined && timestamp - lastTimestamp < TELEMETRY_INTERVAL_MS) return;
      lastTelemetryAtByEvent.set(eventName, timestamp);
      try { appendClientLog(level, eventName, details || {}); } catch (_error) { /* best-effort */ }
    }

    // Count one snap in the reply's client_timing. Best-effort: a telemetry
    // failure must never break a scroll frame.
    function noteScrollSnap(px, reason) {
      try {
        var metrics = options.streamClientMetrics
          || (globalThis.rendererStreamClientMetricsModule
            && typeof globalThis.rendererStreamClientMetricsModule.getShared === 'function'
            ? globalThis.rendererStreamClientMetricsModule.getShared() : null);
        if (metrics && typeof metrics.noteScrollSnapForSession === 'function') {
          metrics.noteScrollSnapForSession(String(getSessionId() || ''), { px: px, reason: reason });
        }
      } catch (_error) { /* best-effort */ }
    }

    function readStreamingState() {
      try { return isStreaming ? isStreaming() === true : false; } catch (_error) { return false; }
    }

    function buildFrameTelemetryDetails(snapshot, context) {
      var details = context || {};
      var delta = finiteNumber(details.delta, 0);
      return {
        sessionId: String(getSessionId() || ''),
        jumpPx: Math.abs(delta),
        direction: snapshot.direction,
        followLatest: details.followLatest === true,
        reason: String(details.reason || 'marker_absent'),
        rowKinds: scrollUtils.readViewportRowKinds?.(scrollContainer, timelineContainer, MAX_TELEMETRY_ROW_KINDS) || [],
        frameDurationMs: Math.round(finiteNumber(details.duration, 0) * 100) / 100,
        renderedInFrame: details.renderedInFrame === true,
        caseTag: details.followLatest === true ? 'following_bottom' : 'scrolling_away',
      };
    }

    function publishStats(snapshot) {
      if (p95DurationDirty) {
        durationSortScratch.length = 0;
        for (var index = 0; index < frameDurationSamples.length; index += 1) {
          durationSortScratch.push(frameDurationSamples[index]);
        }
        durationSortScratch.sort(function sortDurations(left, right) { return left - right; });
        stats.p95FrameDurationMs = durationSortScratch[
          Math.max(0, Math.ceil(durationSortScratch.length * 0.95) - 1)
        ] || 0;
        p95DurationDirty = false;
      }
      Object.assign(publishedStats, stats); // counters as they are; the three durations rounded to 0.01 ms
      publishedStats.lastFrameDurationMs = Math.round(stats.lastFrameDurationMs * 100) / 100;
      publishedStats.maxFrameDurationMs = Math.round(stats.maxFrameDurationMs * 100) / 100;
      publishedStats.p95FrameDurationMs = Math.round(stats.p95FrameDurationMs * 100) / 100;
      publishedStats.nearBottom = snapshot ? snapshot.nearBottom === true : false;
      publishedStats.bottomDistance = snapshot ? Math.round(snapshot.bottomDistance) : 0;
      publishedStats.direction = snapshot ? snapshot.direction : 'none';
      state.ui.timelineScrollStats = publishedStats;
    }

    // Smooth-write invariant (spec 1b item 2, binding): every write that must
    // KEEP follow latched (anchor restores, clamp compensation) is an instant
    // scrollTop assignment consumed by one frame. All smooth multi-frame writes
    // today are navigation jumps that set followLatest:false, so the guard is
    // inert for their tail frames. Any FUTURE smooth programmatic write that
    // keeps follow latched must renew this marker per animation frame.
    function armProgrammaticMarker(reason) {
      pendingProgrammaticReason = String(reason || '').trim() || 'message_jump';
      programmaticMarkerArmedAt = now(win);
      noteWriteRateWindow(writeRateMeter?.noteWrite(pendingProgrammaticReason, programmaticMarkerArmedAt));
    }

    // At most one WARN per streaming turn: the latch re-opens on any frame or
    // closed window observed while nothing streams.
    function noteWriteRateWindow(summary) {
      if (!summary) return;
      if (!readStreamingState()) {
        writeRateLoggedThisTurn = false;
        return;
      }
      if (writeRateLoggedThisTurn || summary.writesPerSecond < SCROLL_WRITE_RATE_WARN_PER_SECOND) return;
      writeRateLoggedThisTurn = true;
      try {
        appendClientLog('WARN', 'chat.scroll_write_rate_high', {
          sessionId: String(getSessionId() || ''),
          ...summary,
          followLatest: followState.get() !== false,
          frames: stats.frames,
          userFrames: stats.userFrames,
        });
      } catch (_error) { /* best-effort */ }
    }

    function readSnapshot(timestamp) {
      var rawTop = Number(scrollContainer && scrollContainer.scrollTop);
      var rawHeight = Number(scrollContainer && scrollContainer.scrollHeight);
      var rawClient = Number(scrollContainer && scrollContainer.clientHeight);
      if (!Number.isFinite(rawTop) || !Number.isFinite(rawHeight) || !Number.isFinite(rawClient)) {
        stats.malformedMetrics += 1;
        logRateLimited('chat.scroll_metrics_malformed', {
          invalidCount: stats.malformedMetrics,
        });
      }
      var scrollTop = Math.max(0, finiteNumber(rawTop, 0));
      var scrollHeight = Math.max(0, finiteNumber(rawHeight, 0));
      var clientHeight = Math.max(0, finiteNumber(rawClient, 0));
      var bottomDistance = Math.max(0, scrollHeight - (scrollTop + clientHeight));
      var direction = scrollTop > lastScrollTop ? 'down' : scrollTop < lastScrollTop ? 'up' : 'none';
      var intentIsFresh = (userIntentUntil > 0 && timestamp <= userIntentUntil) || scrollIntentPending;
      var programmaticReason = pendingProgrammaticReason
        && timestamp - programmaticMarkerArmedAt <= PROGRAMMATIC_MARKER_TTL_MS ? pendingProgrammaticReason : null;
      var bottomArrival = direction === 'down' && !programmaticReason && bottomDistance <= BOTTOM_ARRIVAL_PX
        && timestamp - lastUserInputAt <= BOTTOM_ARRIVAL_INPUT_MS;
      // Input can bubble from a nested scroller without moving the timeline.
      // Only actual outer movement promotes candidate input to reader intent.
      var userInitiated = direction !== 'none' && ((pendingUserIntent && intentIsFresh)
        || pointerActive || touchActive || intentIsFresh || bottomArrival);
      return Object.freeze({
        scrollTop: scrollTop,
        scrollHeight: scrollHeight,
        clientHeight: clientHeight,
        bottomDistance: bottomDistance,
        nearBottom: bottomDistance <= FOLLOW_THRESHOLD,
        direction: direction,
        userInitiated: userInitiated,
        programmaticReason: programmaticReason,
        timestamp: timestamp,
      });
    }

    function safeDispatch(target, method, snapshot, eventName) {
      if (!target || typeof target[method] !== 'function') return;
      try {
        target[method](snapshot);
      } catch (_error) {
        logRateLimited('chat.scroll_consumer_failed', { consumer: eventName });
      }
    }

    function captureReaderAnchor(snapshot) {
      if (disposed || !anchorRegistry || !scrollContainer) return false;
      var current = snapshot || readSnapshot(now(win));
      if (current.nearBottom || followState.get() !== false) {
        clearReaderAnchor();
        return false;
      }
      var captured = anchorRegistry.capture('reader', scrollContainer, timelineContainer || scrollContainer);
      readerAnchorTop = captured ? finiteNumber(scrollContainer.scrollTop, 0) : null;
      readerAnchorShape = captured ? readContainerShape() : null;
      return captured;
    }

    function clearReaderAnchor() {
      anchorRegistry?.clear?.('reader');
      readerAnchorTop = null;
      readerAnchorShape = null;
    }

    function readContainerShape() {
      return finiteNumber(scrollContainer && scrollContainer.clientWidth, 0) + 'x'
        + finiteNumber(scrollContainer && scrollContainer.scrollHeight, 0);
    }

    // A reflow (a side panel, late layout) can reach this frame before any restore:
    // restore first, never re-anchor on it (2026-12-06).
    function restoreAnchorAfterReflow() {
      if (readerAnchorShape !== null && readContainerShape() !== readerAnchorShape) restoreReaderAnchor();
    }

    // The anchor is re-read once per coordinator frame, but a restore can run
    // earlier in the same frame (the viewport sync a streamed chunk queued).
    // Mid-gesture the anchor then still names the position from before the
    // reader's latest movement, and restoring it put that movement back: the
    // timeline scrolled in place while a reply streamed (2026-11-11).
    function readerMovedSinceAnchor() {
      if (readerAnchorTop === null) return false;
      var intentIsFresh = (userIntentUntil > 0 && now(win) <= userIntentUntil) || scrollIntentPending;
      if (!intentIsFresh && !pointerActive && !touchActive) return false;
      return Math.abs(finiteNumber(scrollContainer.scrollTop, 0) - readerAnchorTop) >= 1;
    }

    // A smooth explicit navigation (message jump) animates toward the target
    // over several frames, and Chromium aborts that animation on any
    // programmatic scrollTop write. The reader anchor still names the row the
    // jump started from, so a restore mid-flight (the view activation's
    // viewport sync, a virtualizer mount) pinned the reader back to the
    // origin: the target got highlighted and the transcript never moved
    // (2026-09-27 gate F5). Restores stand down until the animation settles.
    function isSmoothNavigationInFlight() {
      if (!smoothNavigationUntil) return false;
      if (now(win) <= smoothNavigationUntil) return true;
      // Past the backstop with no timer to have ended it: the caller's own
      // restore is the compensation a deferred one would have replayed.
      clearSmoothNavigation();
      return false;
    }

    function clearSmoothNavigation() {
      smoothNavigationUntil = 0;
      deferredAnchorRestore = false;
      if (smoothNavigationTimer !== null && win && typeof win.clearTimeout === 'function') {
        win.clearTimeout(smoothNavigationTimer);
      }
      smoothNavigationTimer = null;
    }

    // scrollend, the idle release or the backstop. A restore deferred while
    // the reader never moved (the target was already in place) is replayed
    // against the anchor from the navigation start, so growth above the
    // viewport is still compensated; after a real jump the anchor is re-read
    // at the destination.
    function endSmoothNavigation() {
      if (!smoothNavigationUntil) return;
      var replay = deferredAnchorRestore
        && Math.abs(finiteNumber(scrollContainer && scrollContainer.scrollTop, 0) - smoothNavigationStartTop) < 1;
      clearSmoothNavigation();
      if (replay) restoreReaderAnchor();
      captureReaderAnchor();
    }

    function armSmoothNavigation() {
      clearSmoothNavigation();
      smoothNavigationUntil = now(win) + SMOOTH_NAVIGATION_BACKSTOP_MS;
      smoothNavigationStartTop = finiteNumber(scrollContainer && scrollContainer.scrollTop, 0);
      smoothNavigationScrolls = 0;
      if (!win || typeof win.setTimeout !== 'function') return;
      smoothNavigationTimer = win.setTimeout(function releaseIdleNavigation() {
        smoothNavigationTimer = null;
        if (smoothNavigationScrolls === 0) { endSmoothNavigation(); return; }
        smoothNavigationTimer = win.setTimeout(function releaseAtBackstop() {
          smoothNavigationTimer = null;
          endSmoothNavigation();
        }, SMOOTH_NAVIGATION_BACKSTOP_MS - SMOOTH_NAVIGATION_IDLE_RELEASE_MS);
      }, SMOOTH_NAVIGATION_IDLE_RELEASE_MS);
    }

    function restoreReaderAnchor() {
      if (disposed || !anchorRegistry || !scrollContainer || followState.get() !== false) return 'skipped';
      if (sessionPositions && sessionPositions.isPending()) return applySessionRestore() ? 'session_pending' : 'session_restore';
      if (isSmoothNavigationInFlight()) { deferredAnchorRestore = true; return 'navigating'; }
      if (readerMovedSinceAnchor()) {
        captureReaderAnchor();
        return 'reader_moved';
      }
      // A reader already at the bottom stays there: a stale anchor would yank them up (2026-12-11).
      if (readerAnchorTop !== null && readSnapshot(now(win)).nearBottom) { clearReaderAnchor(); return 'near_bottom'; }
      var topBefore = scrollContainer.scrollTop;
      var outcome = anchorRegistry.restore('reader', scrollContainer, timelineContainer || scrollContainer);
      if (readerAnchorTop !== null) {
        readerAnchorTop = finiteNumber(scrollContainer.scrollTop, 0);
        readerAnchorShape = readContainerShape();
      }
      // The registry skips a write when the anchor did not move; a marker for
      // that no-op would excuse the next genuine unattributed jump.
      if (!['skipped', 'unavailable', 'missing'].includes(outcome) && scrollContainer.scrollTop !== topBefore) {
        armProgrammaticMarker('anchor_restore');
      }
      return outcome;
    }

    // Per-chat reading position (2026-12-11): a chat left mid-history reopens there.
    function rememberSessionPosition(sessionId) {
      return !disposed && Boolean(sessionPositions) && sessionPositions.remember(sessionId, scrollContainer, timelineContainer || scrollContainer, {
        messages: state.messagesBySession?.get?.(String(sessionId || '').trim()),
        detached: followState.get() === false && !readSnapshot(now(win)).nearBottom });
    }
    // True when a remembered position will be restored: the caller leaves follow off.
    function armSessionRestore(sessionId) {
      if (disposed || !sessionPositions) return false;
      clearReaderAnchor();
      if (!sessionPositions.arm(sessionId)) return false;
      if (win && typeof win.setTimeout === 'function') win.setTimeout(scheduleFrame, 4100);
      return scheduleFrame() || true;
    }
    // True while the remembered entry has not rendered yet; a miss lands on the latest.
    function applySessionRestore() {
      if (disposed || !sessionPositions || !sessionPositions.isPending()) return false;
      var outcome = sessionPositions.apply(scrollContainer, timelineContainer || scrollContainer, function (top, found) {
        clearReaderAnchor();
        followState.set?.(!found);
        armProgrammaticMarker(found ? 'session_restore' : 'session_restore_miss');
        scrollContainer.scrollTop = top;
      });
      if (outcome === 'waiting' && !hasContentMutationObserver) scheduleFrame();
      return outcome === 'waiting';
    }
    // A deliberate expand/collapse (compaction details): re-read the anchor where the reader now is.
    function noteIntentionalLayoutChange() {
      if (disposed || readerAnchorShape === null) return;
      captureReaderAnchor();
      scheduleFrame();
    }

    function runFrame(timestamp) {
      if (disposed) return null;
      if (!hasContentMutationObserver) contentGeneration += 1;
      frameHandle = 0;
      stats.pendingFrame = false;
      // Content mutations (the terminal render, the next user row) run frames
      // even while the viewport sits still: re-open the per-turn WARN latch.
      if (!readStreamingState()) writeRateLoggedThisTurn = false;
      var sessionRestoreWaiting = applySessionRestore();
      if (!sessionRestoreWaiting) restoreAnchorAfterReflow();
      var startedAt = now(win);
      var followLatestAtFrameStart = followState.get() !== false;
      var frameContentGeneration = contentGeneration;
      var renderedInFrame = hasContentMutationObserver
        && frameContentGeneration !== lastFrameContentGeneration;
      var snapshot = readSnapshot(finiteNumber(timestamp, startedAt));
      // A smooth End/PageDown or wheel glide keeps moving after its one input
      // event: an unmarked frame that continues reader movement renews the
      // window, so the frame that lands at the bottom can re-latch (2026-11-12).
      // Not on an upward frame: a shrink clamping the view up mid-glide is not the reader.
      if (snapshot.userInitiated && !snapshot.programmaticReason && snapshot.direction !== 'up') {
        userIntentUntil = Math.max(userIntentUntil, snapshot.timestamp + USER_INTENT_WINDOW_MS);
      }
      var fromTop = lastScrollTop;
      var delta = snapshot.scrollTop - fromTop;
      var attributionReason = snapshot.programmaticReason || 'marker_absent';
      var pendingTelemetry = null;
      // `tail_cushion:hold` moves the position with the content, so nothing
      // the reader sees moves: not a snap.
      if (delta <= -SCROLL_SNAP_MIN_PX && followLatestAtFrameStart && snapshot.userInitiated !== true
        && attributionReason !== 'tail_cushion:hold') {
        noteScrollSnap(Math.abs(delta), attributionReason);
      }
      if (delta !== 0) {
        // Consumption-based lifetime (spec 1b item 1): the marker is cleared by
        // the frame that consumes it — i.e. the frame that observes the write's
        // movement. A delta==0 frame (intent event, mutation-generation bump)
        // consumed nothing and must leave the marker for the movement frame;
        // the TTL check in readSnapshot stays the stuck-marker backstop.
        pendingProgrammaticReason = null;
        programmaticMarkerArmedAt = 0;
      }
      if (delta !== 0 && snapshot.programmaticReason) {
        var reason = snapshot.programmaticReason;
        if (reason !== 'live_follow' || lastAttributedMoveReason !== 'live_follow') {
          pendingTelemetry = {
            level: 'INFO',
            event: 'chat.scroll_move',
            details: {
              fromTop: fromTop,
              toTop: snapshot.scrollTop,
              delta: delta,
              streaming: readStreamingState(),
            },
          };
        }
        lastAttributedMoveReason = reason;
        lastAttributedFrameAt = startedAt;
      } else if (delta !== 0) {
        lastAttributedMoveReason = null;
        // A smooth programmatic reveal animates across many frames but the
        // marker is consumed by the first one; frames inside the marker-TTL
        // window after an attributed move are its settlement, not a mystery
        // jump, so the WARN stands down there (codex pre-land finding).
        var insideProgrammaticEcho = lastAttributedFrameAt > 0
          && (startedAt - lastAttributedFrameAt) <= PROGRAMMATIC_MARKER_TTL_MS;
        if (!snapshot.userInitiated && !insideProgrammaticEcho && Math.abs(delta) >= UNATTRIBUTED_JUMP_PX) {
          pendingTelemetry = {
            level: 'WARN',
            event: 'chat.scroll_jump_unattributed',
            details: {
              fromTop: fromTop,
              toTop: snapshot.scrollTop,
              delta: delta,
              scrollHeight: snapshot.scrollHeight,
              clientHeight: snapshot.clientHeight,
              // The frame before: says whether the content or the viewport changed (a clamp).
              fromScrollHeight: lastSnapshot ? lastSnapshot.scrollHeight : null,
              fromClientHeight: lastSnapshot ? lastSnapshot.clientHeight : null,
              streaming: readStreamingState(),
            },
          };
        }
      }
      if (snapshot.userInitiated) lastAttributedMoveReason = null;
      lastScrollTop = snapshot.scrollTop;
      lastSnapshot = snapshot;
      stats.frames += 1;
      if (snapshot.userInitiated) stats.userFrames += 1;

      safeDispatch(viewportController, 'syncThreadScrollState', snapshot, 'viewport');
      safeDispatch(unreadController, 'handleScroll', snapshot, 'unread');
      safeDispatch(wayfinderController, 'handleScroll', snapshot, 'wayfinder');
      try { renderJumpControls(snapshot); } catch (_error) {
        logRateLimited('chat.scroll_consumer_failed', { consumer: 'jump_controls' });
      }

      if (snapshot.nearBottom) clearReaderAnchor();
      else if (!sessionRestoreWaiting) captureReaderAnchor(snapshot);
      pendingUserIntent = false;
      scrollIntentPending = false;
      var duration = Math.max(0, now(win) - startedAt);
      lastFrameContentGeneration = frameContentGeneration;
      stats.lastFrameDurationMs = duration;
      stats.maxFrameDurationMs = Math.max(stats.maxFrameDurationMs, duration);
      frameDurationSamples.push(duration);
      if (frameDurationSamples.length > 120) frameDurationSamples.shift();
      p95DurationDirty = true;
      var telemetryDetails = null;
      var emissionAt = now(win);
      var telemetryAllowed = pendingTelemetry && (lastTelemetryAtByEvent.get(pendingTelemetry.event) === undefined
        || emissionAt - lastTelemetryAtByEvent.get(pendingTelemetry.event) >= TELEMETRY_INTERVAL_MS);
      var diagnosticAllowed = duration > SLOW_FRAME_MS && emissionAt - lastDiagnosticAt >= DIAGNOSTIC_INTERVAL_MS;
      if (telemetryAllowed || diagnosticAllowed) {
        telemetryDetails = buildFrameTelemetryDetails(snapshot, {
          delta: delta,
          duration: duration,
          followLatest: followLatestAtFrameStart,
          reason: attributionReason,
          renderedInFrame: renderedInFrame,
        });
      }
      if (telemetryAllowed) {
        logTelemetry(pendingTelemetry.level, pendingTelemetry.event, {
          ...pendingTelemetry.details,
          ...telemetryDetails,
        });
      }
      if (diagnosticAllowed) {
        logRateLimited('chat.scroll_frame_slow', {
          durationMs: Math.round(duration),
          frameCount: stats.frames,
          ...(telemetryDetails || {}),
        });
      }
      publishStats(snapshot);
      return snapshot;
    }

    function scheduleFrame() {
      if (disposed || frameHandle) {
        if (frameHandle) stats.coalescedEvents += 1;
        return false;
      }
      frameHandle = requestFrame(runFrame);
      stats.pendingFrame = Boolean(frameHandle);
      publishStats(lastSnapshot);
      return Boolean(frameHandle);
    }

    function markUserIntent(source, event) {
      if (disposed) return;
      if (event && event.ctrlKey && source === 'wheel') return;
      // The reader took over: their input cancels the animation anyway.
      clearSmoothNavigation();
      sessionPositions?.cancel();
      pendingUserIntent = true;
      lastUserInputAt = now(win);
      userIntentUntil = lastUserInputAt + USER_INTENT_WINDOW_MS;
      stats.inputEvents += 1;
      scheduleFrame();
    }

    function handleNativeScroll() {
      if (disposed) return;
      stats.scrollEvents += 1;
      noteWriteRateWindow(writeRateMeter?.noteScrollEvent(now(win)));
      if (smoothNavigationUntil) smoothNavigationScrolls += 1;
      var eventAt = now(win);
      if (pointerActive || touchActive || (userIntentUntil > 0 && eventAt <= userIntentUntil)) scrollIntentPending = true;
      var nativeSnapshot = readSnapshot(eventAt);
      if (nativeSnapshot.userInitiated) {
        try { viewportController?.noteScrollInputIntent?.(nativeSnapshot.direction); } catch (_error) {
          logRateLimited('chat.scroll_consumer_failed', { consumer: 'viewport_intent' });
        }
      }
      scheduleFrame();
    }

    function handleWheel(event) { markUserIntent('wheel', event); }
    function handlePointerDown(event) {
      if (event && event.isPrimary === false) return;
      var pointerType = String(event && event.pointerType || '').toLowerCase();
      // Mouse clicks on transcript controls are not scroll intent. Native
      // scrollbar drags target the scrolling element itself; touch scrolling
      // is also covered when browsers emit pointer events for the gesture.
      if (event?.target !== scrollContainer && pointerType !== 'touch') return;
      pointerActive = true;
      markUserIntent('pointer', event);
    }
    function handlePointerMove(event) {
      if (pointerActive) markUserIntent('pointer', event);
    }
    // Focusing a control the viewport clips (a click on a half-visible row
    // action) makes the browser scroll it into view: attribute that move
    // instead of reporting it as an unexplained jump. Fully visible targets
    // arm nothing, so a real mystery jump still warns.
    function handleFocusIn(event) {
      var target = event && event.target;
      if (!target || target === scrollContainer || typeof target.getBoundingClientRect !== 'function'
        || typeof scrollContainer.getBoundingClientRect !== 'function') return;
      var box = target.getBoundingClientRect();
      var viewport = scrollContainer.getBoundingClientRect();
      if (box.top < viewport.top || box.bottom > viewport.bottom) armProgrammaticMarker('focus_reveal');
    }
    function handlePointerEnd() {
      pointerActive = false;
    }
    function handleTouchStart(event) {
      touchActive = true;
      markUserIntent('touch', event);
    }
    function handleTouchMove(event) {
      if (touchActive) markUserIntent('touch', event);
    }
    function handleTouchEnd() { touchActive = false; }
    function isChatSurfaceActive() {
      var live = globalThis.rendererChatSurfaceLiveUtils?.isChatSurfaceLive?.(state);
      return live ?? (!state.ui?.activeView || state.ui.activeView === 'chat');
    }
    function handleKeydown(event) {
      if (
        !event
        || event.defaultPrevented
        || !isChatSurfaceActive()
        || !SCROLL_KEYS.has(String(event.key || ''))
        || consumesScrollKey(event.target)
      ) return;
      markUserIntent('keyboard', event);
    }

    function registerManaged(registerListener, target, eventName, handler, listenerOptions) {
      if (!target) return;
      if (typeof registerListener === 'function') {
        registerListener(target, eventName, handler, listenerOptions);
        if (typeof target.removeEventListener === 'function') {
          detachListeners.push(function detachExternallyManagedListener() {
            target.removeEventListener(eventName, handler, listenerOptions);
          });
        }
        stats.listenerCount += 1;
        return;
      }
      if (typeof target.addEventListener !== 'function') return;
      target.addEventListener(eventName, handler, listenerOptions);
      detachListeners.push(function detachManagedListener() {
        target.removeEventListener(eventName, handler, listenerOptions);
      });
      stats.listenerCount += 1;
    }

    function detachAttachedListeners() {
      while (detachListeners.length) {
        try { detachListeners.pop()(); } catch (_error) { /* best-effort */ }
      }
      attached = false;
      stats.listenerCount = 0;
    }

    function attach(config) {
      if (disposed || attached || !scrollContainer) return function noopDetach() {};
      attached = true;
      connectContentObserver();
      var settings = config || {};
      var registerListener = settings.registerListener;
      var listenerOptions = settings.listenerOptions;
      var passiveOptions = settings.passiveListenerOptions
        || Object.assign({}, listenerOptions && typeof listenerOptions === 'object' ? listenerOptions : {}, {
          passive: true,
        });
      registerManaged(registerListener, scrollContainer, 'scroll', handleNativeScroll, passiveOptions);
      registerManaged(registerListener, scrollContainer, 'scrollend', endSmoothNavigation, passiveOptions);
      registerManaged(registerListener, scrollContainer, 'wheel', handleWheel, passiveOptions);
      registerManaged(registerListener, scrollContainer, 'pointerdown', handlePointerDown, passiveOptions);
      registerManaged(registerListener, scrollContainer, 'pointermove', handlePointerMove, passiveOptions);
      registerManaged(registerListener, scrollContainer, 'focusin', handleFocusIn, passiveOptions);
      var pointerEndTarget = win && typeof win.addEventListener === 'function'
        ? win
        : (scrollContainer.ownerDocument || scrollContainer);
      registerManaged(registerListener, pointerEndTarget, 'pointerup', handlePointerEnd, passiveOptions);
      registerManaged(registerListener, pointerEndTarget, 'pointercancel', handlePointerEnd, passiveOptions);
      registerManaged(registerListener, scrollContainer, 'touchstart', handleTouchStart, passiveOptions);
      registerManaged(registerListener, scrollContainer, 'touchmove', handleTouchMove, passiveOptions);
      registerManaged(registerListener, scrollContainer, 'touchend', handleTouchEnd, passiveOptions);
      registerManaged(registerListener, scrollContainer, 'touchcancel', handleTouchEnd, passiveOptions);
      var keyTarget = win && typeof win.addEventListener === 'function' ? win : scrollContainer;
      registerManaged(registerListener, keyTarget, 'keydown', handleKeydown, listenerOptions);
      scheduleFrame();
      return function detachCoordinator() {
        // Event-utils owns signal-backed listener teardown. Direct listeners
        // are removed here so an isolated coordinator can be rebound safely.
        detachAttachedListeners();
        disconnectContentObserver();
      };
    }

    function noteExplicitNavigation(options) {
      if (disposed) return;
      var settings = options || {};
      armProgrammaticMarker(settings.reason);
      sessionPositions?.cancel();
      pendingUserIntent = false;
      userIntentUntil = 0;
      scrollIntentPending = false;
      if (settings.smooth === true && settings.followLatest !== true) armSmoothNavigation();
      else clearSmoothNavigation();
      if (settings.followLatest === true) clearReaderAnchor();
      else captureReaderAnchor();
    }

    function noteProgrammaticWrite(reason) {
      if (disposed) return;
      armProgrammaticMarker(reason);
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      attached = false;
      pointerActive = false;
      touchActive = false;
      pendingUserIntent = false;
      userIntentUntil = 0;
      scrollIntentPending = false;
      sessionPositions?.cancel();
      pendingProgrammaticReason = null;
      programmaticMarkerArmedAt = 0;
      clearSmoothNavigation();
      lastTelemetryAtByEvent.clear();
      lastAttributedMoveReason = null;
      lastAttributedFrameAt = 0;
      lastFrameContentGeneration = 0;
      if (frameHandle) cancelFrame(frameHandle);
      frameHandle = 0;
      detachAttachedListeners();
      disconnectContentObserver();
      anchorRegistry?.dispose?.();
      viewportController = null;
      unreadController = null;
      wayfinderController = null;
      timelineVirtualizer = null;
      lastSnapshot = null;
      frameDurationSamples.length = 0;
      durationSortScratch.length = 0;
      p95DurationDirty = false;
      stats.listenerCount = 0;
      stats.pendingFrame = false;
      stats.disposed = true;
      publishStats(null);
    }

    return {
      attach: attach,
      captureReaderAnchor: captureReaderAnchor,
      dispose: dispose,
      handleNativeScroll: handleNativeScroll,
      isStreaming: readStreamingState,
      markUserIntent: markUserIntent,
      noteExplicitNavigation: noteExplicitNavigation,
      noteIntentionalLayoutChange: noteIntentionalLayoutChange,
      noteProgrammaticWrite: noteProgrammaticWrite,
      rememberSessionPosition: rememberSessionPosition,
      armSessionRestore: armSessionRestore,
      readSnapshot: function readPublicSnapshot() {
        return disposed ? DISPOSED_SNAPSHOT : readSnapshot(now(win));
      },
      restoreReaderAnchor: restoreReaderAnchor,
      scheduleFrame: scheduleFrame,
      setTimelineVirtualizer: function setTimelineVirtualizer(next) {
        if (disposed) return;
        timelineVirtualizer = next || null;
        viewportController?.setTimelineVirtualizer?.(timelineVirtualizer);
      },
      setUnreadController: function setUnreadController(next) { if (!disposed) unreadController = next || null; },
      setViewportController: function setViewportController(next) {
        if (disposed) return;
        viewportController = next || null;
        viewportController?.setTimelineVirtualizer?.(timelineVirtualizer);
      },
      setWayfinderController: function setWayfinderController(next) { if (!disposed) wayfinderController = next || null; },
      getStats: function getStats() { return Object.assign({}, stats); },
      _internals: {
        runFrame: runFrame,
        isAttached: function isAttached() { return attached; },
        isDisposed: function isDisposed() { return disposed; },
      },
    };
  }

  return {
    FOLLOW_THRESHOLD: FOLLOW_THRESHOLD,
    SCROLL_SNAP_MIN_PX: SCROLL_SNAP_MIN_PX,
    createChatScrollCoordinator: createChatScrollCoordinator,
  };
});
