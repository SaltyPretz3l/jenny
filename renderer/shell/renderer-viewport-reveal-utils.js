/* Shared viewport target reveal helpers (UMD). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererViewportRevealUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const SCROLL_KEYS = new Set(['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' ']);

  function createViewportRevealUtils(deps) {
    const {
      setFollowLatest,
      getScrollCoordinator,
      reducedMotionQuery,
    } = deps;

    let cancelPendingSettle = null;

    function findVerticalScroller(element) {
      const view = element?.ownerDocument?.defaultView;
      for (let node = element?.parentElement; node; node = node.parentElement) {
        const overflowY = view?.getComputedStyle?.(node)?.overflowY;
        if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) {
          return node;
        }
      }
      return null;
    }

    // F4: a long element revealed to centre can still hold the target range
    // (a search match) off-screen; centre the range in its scroll container.
    function centerRangeInScroller(element, range) {
      const rect = typeof range?.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null;
      if (!rect || (!rect.width && !rect.height)) return;
      const node = findVerticalScroller(element);
      if (!node) return;
      const box = node.getBoundingClientRect();
      if (rect.top < box.top || rect.bottom > box.bottom) {
        node.scrollTop += (rect.top + rect.height / 2) - (box.top + box.height / 2);
      }
    }

    // Long chats use content-visibility: auto, so the first scrollIntoView computes its
    // destination from estimated off-screen heights and can land hundreds of px short.
    // Re-centre once after layout settles unless the user scrolls or navigates elsewhere.
    function scheduleCenterSettle(element, behavior) {
      if (cancelPendingSettle) {
        cancelPendingSettle();
        cancelPendingSettle = null;
      }
      const scroller = findVerticalScroller(element);
      const view = element?.ownerDocument?.defaultView;
      if (!scroller || !view) return;
      const giveUpAt = Date.now() + 3000;
      const listening = new view.AbortController();
      const on = (target, type, handler) => target.addEventListener(type, handler, { passive: true, capture: true, signal: listening.signal });
      let timerId = null;
      const settleIn = (ms) => { view.clearTimeout(timerId); timerId = view.setTimeout(onSettle, ms); };
      const cleanup = () => {
        view.clearTimeout(timerId);
        listening.abort();
        if (cancelPendingSettle === cleanup) cancelPendingSettle = null;
      };
      const refine = () => {
        if (!element.isConnected) return;
        const er = element.getBoundingClientRect();
        const sr = scroller.getBoundingClientRect();
        if (!sr.height || !er.height) return;
        const inView = er.bottom > sr.top && er.top < sr.bottom;
        const delta = Math.abs((er.top + er.height / 2) - (sr.top + sr.height / 2));
        if (!inView || delta > 48) {
          element.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'nearest' });
        }
      };
      const onSettle = () => {
        cleanup();
        refine();
      };
      cancelPendingSettle = cleanup;
      for (const type of ['wheel', 'pointerdown', 'touchstart']) on(scroller, type, cleanup);
      on(element.ownerDocument, 'keydown', (event) => { if (SCROLL_KEYS.has(event.key)) cleanup(); });
      settleIn(behavior === 'auto' ? 120 : 420);
      if (behavior === 'auto') return;
      // A smooth scroll has ended when its events have, however long it takes. An inner box's do not count.
      const own = (handler) => (event) => { if (event.target === scroller) handler(); };
      on(scroller, 'scrollend', own(onSettle));
      on(scroller, 'scroll', own(() => (Date.now() > giveUpAt ? cleanup() : settleIn(160))));
    }

    function revealElement(element, options = {}) {
      if (cancelPendingSettle) {
        cancelPendingSettle();
        cancelPendingSettle = null;
      }
      if (!element || typeof element.scrollIntoView !== 'function') {
        return false;
      }

      let ancestor = element.parentElement;
      while (ancestor) {
        if (ancestor.tagName === 'DETAILS' && ancestor.open === false) {
          ancestor.open = true;
        }
        ancestor = ancestor.parentElement;
      }

      // Caller-supplied 'smooth' must still lose to reduced motion; only
      // 'auto' (instant) may override the gate.
      const behavior = reducedMotionQuery.matches ? 'auto' : (options.behavior || 'smooth');
      const block = options.block || 'center';
      element.scrollIntoView({
        behavior,
        block,
        inline: 'nearest',
      });
      // A smooth scroll is still moving the range, so only an instant one is refined.
      if (options.range && behavior === 'auto') centerRangeInScroller(element, options.range);
      if (!options.range && block === 'center' && options.reason === 'citation_jump') {
        scheduleCenterSettle(element, behavior);
      }
      // Explicit navigation releases follow unless the caller opts back in.
      // A smooth one is still animating: the coordinator holds anchor
      // restores off until it settles, or they would cancel it.
      const followLatest = Boolean(options.followLatest);
      setFollowLatest(followLatest);
      getScrollCoordinator()?.noteExplicitNavigation?.({
        followLatest,
        reason: String(options.reason || ''),
        smooth: behavior === 'smooth',
      });
      return true;
    }

    return {
      revealElement,
      dispose() {
        if (cancelPendingSettle) {
          cancelPendingSettle();
          cancelPendingSettle = null;
        }
      },
    };
  }

  return { createViewportRevealUtils };
});
