/* renderer/chat/renderer-subagent-monitor-host.js -- how an open helper monitor answers its action clicks (row 257 2D, UMD).

   Split from renderer-subagent-monitor-controller.js along the open/route seam: the controller keeps what is open (key, page,
   selection), where it shows, and the page controls (select a row, Back, Close, the keyboard). This module routes the rest of the
   clicks inside the hosted content: Open as full chat, Background, Stop, the message box, Show more, Copy, and the Overview |
   Transcript | Diff switch. It loads lazily with the monitor (like the tabs), so it is only needed once a monitor is open.
   `c` is the controller's own view of itself: plain getters and its few actions. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-subagent-monitor-model'));
    return;
  }
  root.rendererSubagentMonitorHost = factory(root.rendererSubagentMonitorModel || {});
})(typeof globalThis !== 'undefined' ? globalThis : this, function (modelUtils) {
  'use strict';

  function createMonitorHost(c) {
    const { windowRef, documentRef } = c;
    const rerender = () => c.render({ force: true });

    // Stop on a helper shown from its own session: by session, outcome in words (the live region and the detail's notice).
    async function stopSessionHelper(child) {
      const words = await c.session()?.stopHelper(child);
      if (!words || c.isDisposed()) return;
      c.controls()?.setNotice?.(child.attemptId, words);
      rerender();
      c.announce(words); // after the repaint, which would clear the region
    }

    // The tab a child shows changes; focus follows the chosen option without scrolling to it (a running transcript opens at its end).
    function setView(key, value) {
      const next = value === 'transcript' || value === 'diff' ? value : '';
      if (!key || (c.views.get(key) || '') === next) return false;
      if (next) c.views.set(key, next); else c.views.delete(key);
      rerender();
      c.root()?.querySelector?.('[data-subagent-view] [aria-checked="true"]')?.focus?.({ preventScroll: true });
      return true;
    }

    function handleClick(event) {
      const sessionId = c.sessionId();
      const show = event.target?.closest?.('[data-subagent-show-view]'); // the Work row and "Read the report in Overview"
      if (show) {
        event.preventDefault();
        const view = show.getAttribute('data-view');
        const moved = setView(show.getAttribute('data-subagent-show-view'), view);
        // A running transcript opens at its newest step (the controls' keepPlace); everything else at the top.
        const body = moved && !(view === 'transcript' && c.model()?.selected?.terminal === false) && c.root()?.querySelector?.('.subagent-monitor-body');
        if (body) body.scrollTop = 0;
        return;
      }
      if (event.target?.closest?.('[data-subagent-retry-read]')) { event.preventDefault(); c.session()?.retry?.(); return; }
      // Row 257 2F: "Open as full chat" (its confirm, the IPC and opening the chat live in renderer-subagent-open-chat.js).
      if (windowRef.rendererSubagentOpenChat?.handleClick?.(event, { windowRef, documentRef, state: c.state, sessionId, child: c.model()?.selected,
        rootEl: c.root(), announce: c.announce, close: () => c.close({ restoreFocus: false }), log: c.log })) return;
      if (windowRef.rendererHelperApprovalCard?.handleClick(event, { windowRef, state: c.state, announce: c.announce, log: c.log })) return; // Wave 4: the approval it waits on
      if (c.edits?.()?.handleClick(event)) return; // Wave 4: Merge, Keep, Discard and the files of a writing helper
      if (c.followUp?.()?.handleClick(event)) return; // row 257 3D: Follow up and Start fresh on a finished helper
      const promoteTrigger = event.target?.closest?.('[data-subagent-promote]');
      if (promoteTrigger) { event.preventDefault(); void c.background()?.promote(promoteTrigger.getAttribute('data-subagent-promote'), c.model()?.selected, sessionId, rerender); return; }
      const stopTrigger = event.target?.closest?.('[data-subagent-stop]');
      if (stopTrigger) {
        event.preventDefault();
        if (stopTrigger.getAttribute('aria-disabled') === 'true') {
          c.announce(stopTrigger.getAttribute('title') || '');
          return;
        }
        const selected = c.model()?.selected;
        if (selected?.source === 'session' && !selected.controlRef) { void stopSessionHelper(selected); return; }
        if (selected && c.controls()?.stopHelper) void c.controls().stopHelper(selected, sessionId, { announce: c.announce, rerender });
        return;
      }
      if (c.controls()?.handleMonitorClick?.(event, { child: c.model()?.selected, sessionId, rootEl: c.root(), announce: c.announce, rerender })) return;
      // A transcript call's output "Show more" (the chat's own detail body).
      const clamp = event.target?.closest?.('[data-tool-detail-toggle]');
      if (clamp) { event.preventDefault(); globalThis.rendererToolDetailBody?.toggleDetailClamp?.(clamp); return; }
      const copyTrigger = event.target?.closest?.('[data-subagent-copy]');
      if (copyTrigger) {
        event.preventDefault();
        const child = c.model()?.children?.find((entry) => entry.key === copyTrigger.getAttribute('data-subagent-copy'));
        c.copyAnswer?.(copyTrigger, modelUtils.splitReport(child?.answer).body || child?.answer || child?.summary || '', windowRef);
      }
    }

    // The Overview | Transcript | Diff switch event from the inventory control.
    function handleViewChange(event) {
      const group = event.target?.closest?.('[data-subagent-view]');
      if (!group || !c.root()?.contains?.(group)) return;
      setView(group.getAttribute('data-subagent-view'), event.detail?.value);
    }

    return { handleClick, handleViewChange };
  }

  return { createMonitorHost };
});
