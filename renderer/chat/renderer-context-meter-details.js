(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
    return;
  }
  root.rendererContextMeterDetails = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var POPOVER_MARGIN_PX = 12;
  var POPOVER_GAP_PX = 8;
  var positionedPopover = null;
  var positionedTrigger = null;
  var positionedWindow = null;

  // Resolved per call: the pane composer rail's tag loads after this module's.
  function paneComposerRail() {
    if (root?.rendererPaneComposerRail) return root.rendererPaneComposerRail;
    try { return typeof require === 'function' ? require('./renderer-pane-composer-rail') : null; } catch (_error) { return null; }
  }

  function positiveNumber(value, fallback) {
    var parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  }

  function computePopoverLayout(triggerRect, popoverRect, viewport, options) {
    var margin = positiveNumber(options?.margin, POPOVER_MARGIN_PX);
    var gap = positiveNumber(options?.gap, POPOVER_GAP_PX);
    var viewportLeft = positiveNumber(viewport?.left, 0);
    var viewportTop = positiveNumber(viewport?.top, 0);
    var viewportWidth = positiveNumber(viewport?.width, 0);
    var viewportHeight = positiveNumber(viewport?.height, 0);
    var viewportRight = viewportLeft + viewportWidth;
    var viewportBottom = viewportTop + viewportHeight;
    var triggerTop = positiveNumber(triggerRect?.top, viewportTop);
    var triggerBottom = positiveNumber(triggerRect?.bottom, triggerTop);
    var triggerRight = positiveNumber(triggerRect?.right, viewportLeft);
    var popoverWidth = positiveNumber(popoverRect?.width, 0);
    var popoverHeight = positiveNumber(popoverRect?.height, 0);
    var availableAbove = Math.max(triggerTop - viewportTop - margin - gap, 0);
    var availableBelow = Math.max(viewportBottom - triggerBottom - margin - gap, 0);
    var placeAbove = availableAbove >= availableBelow;
    var maxHeight = Math.floor(placeAbove ? availableAbove : availableBelow);
    var renderedHeight = Math.min(popoverHeight, maxHeight);
    var maxLeft = Math.max(viewportRight - margin - popoverWidth, viewportLeft + margin);
    var left = Math.min(Math.max(triggerRight - popoverWidth, viewportLeft + margin), maxLeft);
    var preferredTop = placeAbove
      ? triggerTop - gap - renderedHeight
      : triggerBottom + gap;
    var maxTop = Math.max(viewportBottom - margin - renderedHeight, viewportTop + margin);
    var top = Math.min(Math.max(preferredTop, viewportTop + margin), maxTop);
    return { left: left, top: top, maxHeight: maxHeight, placeAbove: placeAbove };
  }

  function handleViewportResize() {
    if (!positionedPopover?.isConnected || positionedPopover.hidden) return;
    positionPopover(positionedPopover, positionedTrigger);
  }

  function trackPositionTarget(popover, trigger) {
    var nextWindow = popover?.ownerDocument?.defaultView || null;
    if (positionedWindow !== nextWindow) {
      positionedWindow?.removeEventListener?.('resize', handleViewportResize);
      nextWindow?.addEventListener?.('resize', handleViewportResize);
      positionedWindow = nextWindow;
    }
    positionedPopover = popover;
    positionedTrigger = trigger;
  }

  function positionPopover(popover, trigger) {
    if (!popover || !trigger || popover.hidden
      || typeof popover.getBoundingClientRect !== 'function'
      || typeof trigger.getBoundingClientRect !== 'function') return false;
    var windowRef = popover.ownerDocument?.defaultView;
    if (!windowRef) return false;
    popover.style.maxHeight = '';
    popover.style.overflowY = '';
    // Opened from the collapsed composer's settings list: it covers the list
    // (bottom-end corner on the list's, at least its size; offsetParent-relative).
    var rail = paneComposerRail();
    var anchorGroup = rail?.resolveSettingsPopoverAnchor?.(trigger);
    var cover = anchorGroup ? rail.placePopoverOverAnchor(popover, anchorGroup, { margin: POPOVER_MARGIN_PX }) : null;
    if (cover) {
      popover.style.right = 'auto';
      popover.style.bottom = 'auto';
      if (cover.maxHeight > 0) popover.style.maxHeight = cover.maxHeight + 'px';
      popover.style.overflowY = 'auto';
      trackPositionTarget(popover, trigger);
      return true;
    }
    rail?.clearPopoverCover?.(popover);
    var visualViewport = windowRef.visualViewport;
    var viewport = {
      left: positiveNumber(visualViewport?.offsetLeft, 0),
      top: positiveNumber(visualViewport?.offsetTop, 0),
      width: positiveNumber(visualViewport?.width, positiveNumber(windowRef.innerWidth, 0)),
      height: positiveNumber(visualViewport?.height, positiveNumber(windowRef.innerHeight, 0)),
    };
    var layout = computePopoverLayout(
      trigger.getBoundingClientRect(),
      popover.getBoundingClientRect(),
      viewport,
    );
    var offsetParentRect = popover.offsetParent?.getBoundingClientRect?.() || { left: 0, top: 0 };
    popover.style.right = 'auto';
    popover.style.bottom = 'auto';
    popover.style.left = Math.round(layout.left - positiveNumber(offsetParentRect.left, 0)) + 'px';
    popover.style.top = Math.round(layout.top - positiveNumber(offsetParentRect.top, 0)) + 'px';
    popover.style.maxHeight = Math.max(layout.maxHeight, 0) + 'px';
    popover.style.overflowY = 'auto';
    trackPositionTarget(popover, trigger);
    return true;
  }

  /* Row 230 C6 (display spec 3, D1 A). Where the Session column is, the ring routes there: it opens the column when it is closed,
     expands Context (the head's own click, so the same toggle and the same persisted write), scrolls it into view and gives its head
     the focus. Where it is not (a pane docked in the Workspace or the Board, a pane whose rail is not the hosted one, a column that
     cannot be shown), the ring opens the three-line glance. Neither makes a request: the ring's estimate is all either reads. */
  function revealInSession(composerWrap) {
    var workbench = root?.rendererChatWorkbenchController;
    var pane = composerWrap?.closest?.('[data-session-rail]'); // this pane's rail is the one the Session column hosts
    if (!composerWrap?.closest?.('#chatView') || composerWrap.closest('.ide-chat-dock-body') || !workbench?.isMounted?.()
      || pane?.dataset.sessionRail !== 'hosted') return false;
    if (!workbench.isViewVisible?.('session') && workbench.openView?.('session', { overlay: true }) !== true) return false;
    root?.rendererSessionRail?.syncHosts?.(); // a column opened a moment ago paints its rail now
    var head = composerWrap.ownerDocument.querySelector('.session-rail:not([hidden]) [data-rail-section="context"]');
    if (!head) return false;
    if (head.getAttribute('aria-expanded') !== 'true') head.click();
    if (typeof head.scrollIntoView === 'function') head.scrollIntoView({ block: 'nearest' });
    head.focus();
    return true;
  }

  /* The glance closes on Escape (focus goes back to the ring) or a click outside it (focus stays where the click put it). Its two document listeners exist
     only while it is open; the first event that finds it closed (a repaint replaced it, another control closed it) takes them
     off too, and dispose() does. */
  var glanceDoc = null;

  function glanceElements(doc) {
    var popover = doc.getElementById('composerContextDetailsPopover');
    return popover && popover.hidden !== true ? { popover: popover, chip: popover.__invPopoverTrigger || null } : null;
  }

  function closeGlance(doc, restoreFocus) {
    var open = glanceElements(doc);
    if (open) root?.inventory?.popover?.close?.(open.popover, { restoreFocus: restoreFocus === true });
    stopGlanceListening();
  }

  function onGlanceKeydown(event) {
    if (event.key !== 'Escape') return;
    if (glanceDoc) closeGlance(glanceDoc, true);
  }

  function onGlanceClick(event) {
    var open = glanceDoc ? glanceElements(glanceDoc) : null;
    if (!open) { stopGlanceListening(); return; }
    if (open.popover.contains(event.target) || open.chip?.contains?.(event.target)) return;
    closeGlance(glanceDoc, false);
  }

  function startGlanceListening(doc) {
    if (glanceDoc === doc) return;
    stopGlanceListening();
    glanceDoc = doc;
    doc.addEventListener('keydown', onGlanceKeydown, true);
    doc.addEventListener('click', onGlanceClick, true);
  }

  function stopGlanceListening() {
    if (!glanceDoc) return;
    glanceDoc.removeEventListener('keydown', onGlanceKeydown, true);
    glanceDoc.removeEventListener('click', onGlanceClick, true);
    glanceDoc = null;
  }

  function handleClick(options) {
    var event = options?.event;
    var composerWrap = options?.composerWrap;
    var state = options?.state;
    var target = event?.target;
    if (!target?.closest) return false;
    var compactButton = target.closest('[data-action="context-meter-compact"]');
    if (compactButton) {
      event.preventDefault();
      var sessionId = String(state?.currentSessionId || '').trim();
      if (sessionId && state?.compactionCoordinator?.invoke) {
        void state.compactionCoordinator.invoke(sessionId, { source: 'meter' });
      }
      return true;
    }
    var chip = target.closest('[data-inv-chip="composer-context-ring"]');
    if (!chip) return false;
    var tooltipApi = root?.inventory?.tooltip;
    tooltipApi?.unpin?.();
    tooltipApi?.hide?.();
    if (revealInSession(composerWrap)) return true;
    var doc = composerWrap?.ownerDocument;
    var popover = doc?.getElementById?.('composerContextDetailsPopover');
    var popoverApi = root?.inventory?.popover;
    if (popover && popoverApi) {
      if (popover.hidden && typeof popover.__syncContextGlance === 'function') {
        popover.__syncContextGlance();
      }
      popoverApi.toggle(popover, { trigger: chip, restoreFocus: true });
      if (!popover.hidden) {
        positionPopover(popover, chip);
        startGlanceListening(doc);
      } else {
        stopGlanceListening();
      }
    }
    return true;
  }

  function dispose() {
    stopGlanceListening();
    positionedWindow?.removeEventListener?.('resize', handleViewportResize);
    positionedPopover = null;
    positionedTrigger = null;
    positionedWindow = null;
  }

  return {
    computePopoverLayout: computePopoverLayout,
    dispose: dispose,
    handleClick: handleClick,
    positionPopover: positionPopover,
  };
});
