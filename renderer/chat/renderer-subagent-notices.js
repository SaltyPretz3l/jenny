/* renderer/chat/renderer-subagent-notices.js -- toasts for a background helper that finished and for a held wake (row 257 1E, UMD). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSubagentNotices = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const SOURCE = 'subagent_notice';
  const MAX_SEEN = 256;
  // A title is model text: no control or bidi characters, and short enough for a toast.
  function cleanTitle(title) {
    let out = '';
    for (const ch of String(title == null ? '' : title)) {
      const code = ch.codePointAt(0);
      out += code < 32 || code === 127 || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) ? ' ' : ch;
    }
    return out.replace(/\s+/g, ' ').trim().slice(0, 80);
  }

  function finishedText(title, outcome) {
    const named = cleanTitle(title) || jt('chat.subagentNotices.untitled', 'Helper');
    if (outcome === 'failed') return jt('chat.subagentNotices.failed', '“{title}” stopped with an error.', { title: named });
    if (outcome === 'cancelled') return jt('chat.subagentNotices.cancelled', '“{title}” was stopped.', { title: named });
    return jt('chat.subagentNotices.finished', '“{title}” finished.', { title: named });
  }

  // The Helpers panel is open on this chat, or a pane's monitor shows it (in the panel or the IDE dock): the result is on screen, so no toast.
  function monitorOpenOn(state, sessionId, windowRef) {
    const monitors = windowRef && windowRef.rendererSubagentMonitors;
    if (monitors && typeof monitors.values === 'function' && [...monitors.values()].some((monitor) => monitor && typeof monitor.isShowing === 'function' && monitor.isShowing(sessionId) === true)) return true;
    const review = state && state.ui && state.ui.artifactReview;
    if (!review || review.enabled !== true || review.mode !== 'subagents') return false;
    if (windowRef?.rendererSubagentHelpers?.isShown?.() === false) return false; // enabled, but another view is up
    const record = state.ui.subagentMonitor;
    return String((record && record.sessionId) || state.currentSessionId || '') === sessionId;
  }

  function createSubagentNotices(options = {}) {
    const windowRef = options.windowRef || globalThis;
    const state = options.state || {};
    const showToast = typeof options.showToastMessage === 'function' ? options.showToastMessage : () => '';
    const isMonitorOpen = typeof options.isMonitorOpen === 'function' ? options.isMonitorOpen : (sessionId) => monitorOpenOn(state, sessionId, windowRef);
    const dismissToast = typeof options.dismissToast === 'function' ? options.dismissToast : () => {};
    const log = typeof options.appendClientLog === 'function' ? options.appendClientLog : () => {};
    const bridge = () => (windowRef.jennyShell && windowRef.jennyShell.subagentControl) || null;
    const seen = new Set(); // attempt ids already toasted: a repeated event never toasts twice
    const shown = new Map(); // toast id -> its chat, while the toast is up
    let off = null;

    // The delegate card's "Open Helpers" path, aimed at the helper itself; the chat's list when no pane shows its chat.
    function openHelper(event) {
      const helpers = windowRef.rendererSubagentHelpers;
      if (event.helperSessionId && typeof helpers?.openRun === 'function') helpers.openRun('', { sessionId: event.sessionId, helperSessionId: event.helperSessionId }); // falls back to the list itself
      else helpers?.open?.({ sessionId: event.sessionId });
    }

    function call(name, sessionId, attemptId) {
      const api = bridge();
      if (typeof api?.[name] !== 'function') return;
      Promise.resolve().then(() => api[name]({ sessionId, attemptId })).catch(() => log('WARN', 'subagent_notice.bridge_failed', { method: name }));
    }

    function toastFinished(event) {
      const sessionId = String(event.sessionId || '').trim();
      const attemptId = String(event.attemptId || '').trim();
      if (!sessionId || !attemptId || seen.has(attemptId) || isMonitorOpen(sessionId)) return;
      seen.add(attemptId);
      if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value);
      let opened = false;
      let toastId = '';
      toastId = showToast(finishedText(event.title, event.outcome), {
        tone: 'info', source: SOURCE, sessionId, dedupeKey: `${SOURCE}:finished:${attemptId}`,
        actions: [{ id: 'open', label: jt('chat.subagentNotices.open', 'Open'), kind: 'primary', onClick: () => { opened = true; openHelper({ ...event, sessionId }); } }],
        // The toast has left (closed, timed out or replaced): Open already used it, anything else dismisses the notice.
        onExpire: () => { shown.delete(toastId); if (!opened) call('dismissNotice', sessionId, attemptId); },
      });
      if (toastId) { shown.set(toastId, sessionId); call('markNotified', sessionId, attemptId); }
    }

    function toastHeld(event) {
      const sessionId = String(event.sessionId || '').trim();
      showToast(jt('chat.subagentNotices.wakeHeld', 'Helpers finished. Jenny will read their results with your next message.'), {
        tone: 'info', source: SOURCE, sessionId, dedupeKey: `${SOURCE}:wake_held:${sessionId}`,
      });
    }

    // JB-327: a deleted chat's toasts go with it, so Open never leads to a chat that is gone.
    function dropChat(sessionId) {
      for (const [toastId, owner] of [...shown]) if (owner === sessionId) dismissToast(toastId);
    }

    function handle(event) {
      if (!event || typeof event !== 'object') return;
      if (event.kind === 'helper_finished') toastFinished(event);
      else if (event.kind === 'wake_held') toastHeld(event);
      else if (event.kind === 'session_cleared' && event.reason === 'session_deleted') dropChat(event.sessionId);
    }

    function start() {
      const api = bridge();
      if (off || typeof api?.onChanged !== 'function') return false;
      off = api.onChanged(handle);
      return true;
    }

    function stop() {
      if (typeof off === 'function') { try { off(); } catch { /* advisory */ } }
      off = null;
    }

    return { handle, start, stop };
  }

  return { createSubagentNotices, finishedText, monitorOpenOn };
});
