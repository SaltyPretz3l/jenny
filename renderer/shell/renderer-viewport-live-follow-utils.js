(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererViewportLiveFollowUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const LIVE_FOLLOW_SETTLE_PX = 1;
  const LIVE_FOLLOW_RESPONSE_MS = 120;
  const LIVE_FOLLOW_MIN_STEP_PX = 2;
  // Damped profile while the growing tail is a live reasoning panel: at 100+ tok/s
  // a new line lands several times a second, so a slower glide replaces the
  // per-line staircase. A reader lagging past the cap gets the default profile.
  const LIVE_FOLLOW_REASONING_RESPONSE_MS = 320;
  const LIVE_FOLLOW_REASONING_MAX_LAG_PX = 96;
  // Release only past the 48 px near-bottom band; 24 px dropped follow on a nudge (2026-12-06).
  const LIVE_FOLLOW_USER_OVERRIDE_PX = 48;
  const LIVE_FOLLOW_RELATCH_REACH_PX = 160;
  const LIVE_FOLLOW_USER_INTENT_WINDOW_MS = 300;
  // A pending gesture older than this is spent: it never counts as a fresh
  // scroll-away (review 2026-11-12). Long enough for two 230 ms long tasks.
  const LIVE_FOLLOW_READER_INTENT_MAX_AGE_MS = 1500;

  // True while the live turn's last row is an expanded, still-growing
  // reasoning panel (Thinking view); follow then uses the damped glide.
  function isLiveReasoningTailIn(root) {
    if (!root || typeof root.querySelectorAll !== 'function') {
      return false;
    }
    const rows = root.querySelectorAll('.turn-row-list[data-turn-live="true"] .chat-row');
    const lastRow = rows && rows[rows.length - 1];
    if (!lastRow || lastRow.getAttribute('data-row-kind') !== 'reasoning') {
      return false;
    }
    return Boolean(lastRow.querySelector(
      '.reasoning-row-panel.expanded:not([hidden]):not(.reasoning-row-panel--settled)'
    ));
  }

  // A streaming bottom moves between notches: a reader's own move down within reach re-latches (2026-12-06).
  function isWithinRelatchReach(snapshot, metrics, streaming) {
    if (streaming !== true || snapshot?.userInitiated !== true || snapshot.direction !== 'down'
      || snapshot.programmaticReason) return false;
    const bottomDistance = (Number(metrics?.scrollHeight) || 0) - (Number(metrics?.clientHeight) || 0)
      - (Number(metrics?.scrollTop) || 0);
    return bottomDistance <= LIVE_FOLLOW_RELATCH_REACH_PX;
  }

  function createViewportLiveFollowUtils(deps) {
    const settings = deps || {};
    const state = settings.state || { ui: {} };
    // Split view: each pane owns its follow intent and shows its own session; the
    // defaults are the single-pane backing (state.ui.followLatest / currentSessionId).
    const followState = settings.followState || {
      get: () => state.ui.followLatest,
      set: (value) => { state.ui.followLatest = value; },
    };
    const getSessionId = typeof settings.getSessionId === 'function'
      ? settings.getSessionId : () => state.currentSessionId;
    const chatThreadScroll = settings.chatThreadScroll || null;
    const noteProgrammaticWrite = typeof settings.noteProgrammaticWrite === 'function'
      ? settings.noteProgrammaticWrite : null;
    const onFollowWrite = typeof settings.onFollowWrite === 'function' ? settings.onFollowWrite : null;
    const appendClientLog = typeof settings.appendClientLog === 'function' ? settings.appendClientLog : null;
    const isLiveReasoningTail = typeof settings.isLiveReasoningTail === 'function'
      ? settings.isLiveReasoningTail : null;
    const requestViewportFrame = typeof settings.requestViewportFrame === 'function'
      ? settings.requestViewportFrame
      : function fallbackRequestViewportFrame(callback) {
        if (typeof requestAnimationFrame === 'function') {
          return requestAnimationFrame(callback);
        }
        return 0;
      };
    const cancelViewportFrame = typeof settings.cancelViewportFrame === 'function'
      ? settings.cancelViewportFrame
      : function fallbackCancelViewportFrame(handle) {
        if (typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(handle);
        }
      };
    const liveFollowRuntime = {
      frameHandle: 0,
      targetScrollTop: 0,
      lastTimestamp: 0,
      active: false,
      // Row 101: the growing tail is a live reasoning panel (damped glide).
      reasoningTail: false,
      lastProgrammaticScrollTop: 0,
      lastUserIntentAt: 0,
      // Reader input seen since the animator last wrote. Sticky until that
      // next write, not a time window: back-to-back long frames used to
      // expire the window before the follow ran, so it dragged the reader
      // back down (F13).
      readerIntentPending: false,
      // A settled animator keeps its last position as the follow baseline
      // (per session) so the next streamed chunk can tell a reader who
      // scrolled away in between from one still sitting where it left them.
      baselineRetained: false,
      baselineSessionId: '',
      // Session whose reader scrolled away. Held until the reader scrolls back
      // to the bottom or explicitly jumps there, so a render-driven sync cannot
      // re-latch (and drag) a reader who left on their own.
      releasedSessionId: '',
    };

    function getLiveFollowTargetScrollTop() {
      if (!chatThreadScroll) {
        return 0;
      }
      return Math.max(
        Math.round((Number(chatThreadScroll.scrollHeight) || 0) - (Number(chatThreadScroll.clientHeight) || 0)),
        0
      );
    }

    function cancelLiveStreamingFollow() {
      liveFollowRuntime.active = false;
      liveFollowRuntime.targetScrollTop = 0;
      liveFollowRuntime.lastTimestamp = 0;
      liveFollowRuntime.lastProgrammaticScrollTop = 0;
      liveFollowRuntime.lastUserIntentAt = 0;
      liveFollowRuntime.readerIntentPending = false;
      liveFollowRuntime.baselineRetained = false;
      liveFollowRuntime.baselineSessionId = '';
      stopLiveStreamingFollowFrame();
    }

    function stopLiveStreamingFollowFrame() {
      if (liveFollowRuntime.frameHandle) {
        cancelViewportFrame(liveFollowRuntime.frameHandle);
      }
      liveFollowRuntime.frameHandle = 0;
    }

    // Caught up with the bottom: stop animating but keep the baseline.
    function settleLiveStreamingFollow() {
      liveFollowRuntime.active = false;
      liveFollowRuntime.targetScrollTop = 0;
      liveFollowRuntime.lastTimestamp = 0;
      liveFollowRuntime.baselineRetained = true;
      liveFollowRuntime.baselineSessionId = String(getSessionId() || '');
      stopLiveStreamingFollowFrame();
    }

    function hasFollowBaseline() {
      return liveFollowRuntime.active || (liveFollowRuntime.baselineRetained
        && liveFollowRuntime.baselineSessionId === String(getSessionId() || ''));
    }

    // Reader input since the animator's last write, and the viewport now sits
    // more than the tolerance above where the animator placed (or left) it
    // once the baseline is clamped to the current maximum (shrink is not a
    // scroll-away).
    function hasPendingReaderIntent() {
      return liveFollowRuntime.readerIntentPending
        && Date.now() - liveFollowRuntime.lastUserIntentAt <= LIVE_FOLLOW_READER_INTENT_MAX_AGE_MS;
    }

    function isReaderAwayFromFollow(currentScrollTop, maximumScrollTop) {
      if (!hasFollowBaseline()) return false;
      clampProgrammaticScrollTop(maximumScrollTop);
      return hasPendingReaderIntent()
        && (Number(currentScrollTop) || 0)
          < (liveFollowRuntime.lastProgrammaticScrollTop || 0) - LIVE_FOLLOW_USER_OVERRIDE_PX;
    }

    function writeFollowScrollTop(nextScrollTop) {
      // An unchanged position fires no scroll event to consume the marker, and
      // a live marker would excuse the next genuine unattributed jump.
      if (Number(chatThreadScroll.scrollTop) !== nextScrollTop) {
        noteProgrammaticWrite?.('live_follow');
        chatThreadScroll.scrollTop = nextScrollTop;
      }
      liveFollowRuntime.readerIntentPending = false;
      advanceProgrammaticScrollTop(chatThreadScroll.scrollTop);
      onFollowWrite?.(chatThreadScroll.scrollTop);
    }

    // A real upward user scroll past the override tolerance releases follow
    // outright: stop the animator AND flip followLatest immediately, rather
    // than leaving followLatest stale-true until a later syncThreadScrollState()
    // call happens to observe the runtime is no longer active. Without the
    // immediate write-through, shouldAutoScrollThread()'s next decision (which
    // gates on followLatest) would still read true and call
    // startLiveStreamingFollow() again, re-anchoring to the user's scrolled-
    // away position and reproducing the latch bug one call later.
    function releaseFollowForUserScrollAway(why) {
      const wasFollowing = followState.get() !== false;
      const intent = { readerIntentPending: liveFollowRuntime.readerIntentPending, baselineTop: liveFollowRuntime.lastProgrammaticScrollTop };
      cancelLiveStreamingFollow();
      followState.set(false);
      liveFollowRuntime.releasedSessionId = String(getSessionId() || '');
      if (wasFollowing) noteFollowReleased({ why: why || 'reader_away', ...intent });
    }

    // One INFO line each time follow turns off by itself (not by an explicit jump), with what decided it,
    // so a follow that "breaks" can be traced to its rule from shell.log (2026-12-14).
    function noteFollowReleased(details) {
      if (!appendClientLog || !chatThreadScroll) return;
      try {
        appendClientLog('INFO', 'chat.follow_released', {
          sessionId: String(getSessionId() || ''),
          scrollTop: Math.round(Number(chatThreadScroll.scrollTop) || 0),
          scrollHeight: Math.round(Number(chatThreadScroll.scrollHeight) || 0),
          clientHeight: Math.round(Number(chatThreadScroll.clientHeight) || 0),
          intentAgeMs: liveFollowRuntime.lastUserIntentAt ? Date.now() - liveFollowRuntime.lastUserIntentAt : null,
          ...details,
        });
      } catch (_error) { /* logging never blocks */ }
    }

    function isReaderReleaseHeld() {
      return followState.get() === false
        && Boolean(liveFollowRuntime.releasedSessionId)
        && liveFollowRuntime.releasedSessionId === String(getSessionId() || '');
    }

    function clearReaderRelease() {
      liveFollowRuntime.releasedSessionId = '';
    }

    // An explicit latch (Send, open, jump to latest) spends the reader's
    // gesture and any held release: neither belongs to the new follow.
    function spendReaderIntent() {
      clearReaderRelease();
      liveFollowRuntime.readerIntentPending = false;
      liveFollowRuntime.lastUserIntentAt = 0;
    }

    // Reader re-latched: spend the gesture, re-baseline (2026-11-03).
    function relatchFollowAtBottom(currentScrollTop) {
      spendReaderIntent();
      if (liveFollowRuntime.active) return;
      liveFollowRuntime.lastProgrammaticScrollTop = Math.max(0, Number(currentScrollTop) || 0);
      liveFollowRuntime.baselineRetained = true;
      liveFollowRuntime.baselineSessionId = String(getSessionId() || '');
    }

    function scheduleLiveStreamingFollowFrame() {
      if (liveFollowRuntime.frameHandle || !liveFollowRuntime.active) {
        return;
      }
      liveFollowRuntime.frameHandle = requestViewportFrame((timestamp) => {
        liveFollowRuntime.frameHandle = 0;
        stepLiveStreamingFollow(timestamp);
      });
    }

    function noteUserScrollIntent() {
      liveFollowRuntime.lastUserIntentAt = Date.now();
      liveFollowRuntime.readerIntentPending = true;
    }

    function hasRecentUserScrollIntent() {
      return liveFollowRuntime.lastUserIntentAt > 0
        && Date.now() - liveFollowRuntime.lastUserIntentAt <= LIVE_FOLLOW_USER_INTENT_WINDOW_MS;
    }

    // Advance the baseline for normal growth. A separate clamp handles a
    // legitimate maximum-scroll decrease so shrink cannot masquerade as an
    // upward reader gesture.
    function advanceProgrammaticScrollTop(nextScrollTop) {
      liveFollowRuntime.lastProgrammaticScrollTop = Math.max(
        liveFollowRuntime.lastProgrammaticScrollTop || 0,
        Number(nextScrollTop) || 0
      );
    }

    function clampProgrammaticScrollTop(maxScrollTop) {
      const maximum = Math.max(0, Number(maxScrollTop) || 0);
      liveFollowRuntime.lastProgrammaticScrollTop = Math.min(
        liveFollowRuntime.lastProgrammaticScrollTop || 0,
        maximum
      );
    }

    function stepLiveStreamingFollow(timestamp) {
      if (!liveFollowRuntime.active || !chatThreadScroll || followState.get() === false) {
        cancelLiveStreamingFollow();
        return;
      }
      const currentScrollTop = Number(chatThreadScroll.scrollTop) || 0;
      const targetScrollTop = getLiveFollowTargetScrollTop();
      /* The animator's own recurring frame loop reaches this point directly
         (not just via startLiveStreamingFollow). A viewport above the
         animator's last position past the tolerance is a scroll-away, not
         the animator's own trailing lag - release follow instead of dragging
         the viewport back toward the bottom and re-anchoring the baseline
         from that programmatic move (which would mask the scroll-away). */
      if (isReaderAwayFromFollow(currentScrollTop, targetScrollTop)) {
        releaseFollowForUserScrollAway('animator_reader_away');
        return;
      }
      // A reader gesture still inside the tolerance (the first frames of a
      // smooth wheel scroll): hold briefly instead of writing over it.
      if (
        hasPendingReaderIntent()
        && hasRecentUserScrollIntent()
        && currentScrollTop < (liveFollowRuntime.lastProgrammaticScrollTop || 0) - LIVE_FOLLOW_MIN_STEP_PX
      ) {
        scheduleLiveStreamingFollowFrame();
        return;
      }
      // Clamped a screen up with no reader input (HB-006): snap back.
      const clientHeight = Number(chatThreadScroll.clientHeight) || 0;
      if (
        !hasPendingReaderIntent()
        && clientHeight > 0
        && currentScrollTop < (liveFollowRuntime.lastProgrammaticScrollTop || 0) - clientHeight
      ) {
        writeFollowScrollTop(targetScrollTop);
        settleLiveStreamingFollow();
        return;
      }
      liveFollowRuntime.targetScrollTop = targetScrollTop;
      const remaining = targetScrollTop - currentScrollTop;
      if (Math.abs(remaining) <= LIVE_FOLLOW_SETTLE_PX) {
        writeFollowScrollTop(targetScrollTop);
        settleLiveStreamingFollow();
        return;
      }
      const nextTimestamp = Number.isFinite(Number(timestamp)) ? Number(timestamp) : 0;
      const lastTimestamp = liveFollowRuntime.lastTimestamp || 0;
      const elapsedMs = lastTimestamp > 0
        ? Math.max(nextTimestamp - lastTimestamp, 0)
        : 16;
      liveFollowRuntime.lastTimestamp = nextTimestamp || (lastTimestamp + elapsedMs);
      const fastAlpha = Math.min(Math.max(elapsedMs / LIVE_FOLLOW_RESPONSE_MS, 0.12), 0.45);
      // Blend from the damped to the default rate over one more lag span, as
      // the live box does: a hard switch at 96 px lurched, then stalled.
      const blend = Math.min(Math.max(
        (Math.abs(remaining) - LIVE_FOLLOW_REASONING_MAX_LAG_PX) / LIVE_FOLLOW_REASONING_MAX_LAG_PX, 0), 1);
      const alpha = liveFollowRuntime.reasoningTail
        ? fastAlpha * blend
          + Math.min(Math.max(elapsedMs / LIVE_FOLLOW_REASONING_RESPONSE_MS, 0.04), 0.25) * (1 - blend)
        : fastAlpha;
      const stepPx = Math.max(Math.abs(remaining) * alpha, LIVE_FOLLOW_MIN_STEP_PX);
      writeFollowScrollTop(remaining > 0
        ? Math.min(currentScrollTop + stepPx, targetScrollTop)
        : Math.max(currentScrollTop - stepPx, targetScrollTop));
      scheduleLiveStreamingFollowFrame();
    }

    // No baseline to compare against (after a release, a snap or the approval
    // brake): a fresh gesture that left the viewport above the bottom past the
    // tolerance is a scroll-away. Returns true when it released follow.
    function releaseIfReaderScrolledAway() {
      if (!chatThreadScroll || !hasPendingReaderIntent()) return false;
      if ((Number(chatThreadScroll.scrollTop) || 0)
        >= getLiveFollowTargetScrollTop() - LIVE_FOLLOW_USER_OVERRIDE_PX) return false;
      releaseFollowForUserScrollAway('no_baseline_reader_away');
      return true;
    }

    function startLiveStreamingFollow() {
      if (!chatThreadScroll) {
        return;
      }
      const currentScrollTop = Number(chatThreadScroll.scrollTop) || 0;
      const targetScrollTop = getLiveFollowTargetScrollTop();
      if (hasFollowBaseline()) {
        /* Following (or settled since the last chunk): if the viewport sits
           above the animator's last known position past the tolerance, this
           is a scroll-away, not the animator's own trailing lag. Release
           follow instead of re-anchoring/stepping - otherwise the synchronous
           stepLiveStreamingFollow() call below would drag the viewport back
           toward the bottom on this very call, and then overwrite
           lastProgrammaticScrollTop from that just-moved position, closing
           the gap the tolerance check relies on to detect the scroll-away. */
        if (isReaderAwayFromFollow(currentScrollTop, targetScrollTop)) {
          releaseFollowForUserScrollAway('stream_sync_reader_away');
          return;
        }
        // Otherwise, never regress the baseline upward toward the user's
        // current position - only allow it to advance downward.
        advanceProgrammaticScrollTop(currentScrollTop);
      } else {
        if (releaseIfReaderScrolledAway()) return;
        liveFollowRuntime.lastProgrammaticScrollTop = currentScrollTop;
      }
      liveFollowRuntime.active = true;
      liveFollowRuntime.baselineRetained = false;
      liveFollowRuntime.targetScrollTop = targetScrollTop;
      // The tail probe is a DOM query: run it once per streamed commit (each
      // start), not on every animator frame; the frames reuse the answer.
      liveFollowRuntime.reasoningTail = Boolean(isLiveReasoningTail && isLiveReasoningTail());
      stepLiveStreamingFollow();
    }

    function snapThreadToBottom({ behavior = 'auto' } = {}) {
      if (!chatThreadScroll) {
        return;
      }
      cancelLiveStreamingFollow();
      clearReaderRelease();
      const sentinel = chatThreadScroll.querySelector('.chat-thread-scroll-sentinel');
      if (sentinel) {
        noteProgrammaticWrite?.('live_follow');
        sentinel.scrollIntoView({ behavior, block: 'end', inline: 'nearest' });
        return;
      }
      const targetScrollTop = getLiveFollowTargetScrollTop();
      if (behavior && behavior !== 'auto') {
        noteProgrammaticWrite?.('live_follow');
        chatThreadScroll.scrollTo({
          top: targetScrollTop,
          behavior,
        });
        return;
      }
      noteProgrammaticWrite?.('live_follow');
      chatThreadScroll.scrollTop = targetScrollTop;
    }

    return {
      liveFollowRuntime,
      noteUserScrollIntent,
      spendReaderIntent,
      releaseIfReaderScrolledAway,
      isReaderAwayFromFollow,
      isReaderReleaseHeld,
      clearReaderRelease,
      relatchFollowAtBottom,
      releaseFollowForUserScrollAway,
      noteFollowReleased,
      getLiveFollowTargetScrollTop,
      cancelLiveStreamingFollow,
      startLiveStreamingFollow,
      snapThreadToBottom,
    };
  }

  return {
    LIVE_FOLLOW_USER_OVERRIDE_PX,
    createViewportLiveFollowUtils,
    isWithinRelatchReach,
    isLiveReasoningTailIn,
  };
});
