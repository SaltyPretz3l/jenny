/* renderer/features/renderer-background-tasks-output.js - the open command row's output (row 206 wave 6, UMD).

   Split out of renderer-background-tasks-panel.js. One command or server row is open in the Background tasks list; this
   holds what that row reads: the output text, whether the reader is following the bottom, the 1500 ms re-read (one at a
   time, once more when the command settles) and the actions in its foot (Copy, Open full output, Open in browser, Jump
   to latest). A read patches only the open row's output box, its truncated note and its foot, never the list, so the
   box's scroll position and a text selection inside it survive. The owner hands in what it knows (the open row's task,
   the root, the jobs bridge, timers, and its `swap`, which replaces a part only when its markup changed). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererBackgroundTasksOutput = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const POLL_MS = 1500;
  const COPIED_MS = 1600;
  function noop() {}

  function createBackgroundTasksOutput(deps) {
    const d = deps || {};
    const { rr, win, rootEl, jobsApi, openTask, visible, setT, clearT, swap } = d;
    let out = null; // { jobId, text, truncated, fullOutputPath, failed, loaded } for the open row
    let following = true;
    let pollTimer = null, reading = false, rereadAfter = false, disposed = false, copiedTimer = null, copiedReset = noop;

    const area = () => rootEl()?.querySelector('[data-bgt-open-area]') || null;
    const pre = () => area()?.querySelector('[data-bgt-output]') || null;
    const swapFoot = () => { const task = openTask(); if (task) swap('[data-bgt-foot]', rr.footHtml(task, out, following)); };

    // Only a live open row is polled, while the pane and the document show.
    const wantsPoll = () => Boolean(openTask()?.live && visible());
    function stopPolling() { if (pollTimer) clearT(pollTimer); pollTimer = null; }
    function syncPolling() {
      if (!wantsPoll()) return stopPolling();
      if (!pollTimer && !reading) pollTimer = setT(() => { pollTimer = null; if (wantsPoll()) void readNow(); }, POLL_MS);
    }

    // A fresh row: nothing read yet, following the bottom. A read still in flight answers a row that is gone and is dropped.
    function reset() {
      stopPolling();
      [out, following, rereadAfter] = [null, true, false];
    }

    // Writes what is held into the open row: the text (only when it changed), the truncated note, the foot.
    function patch() {
      const task = openTask();
      const box = pre();
      if (!task || !box) return;
      const text = rr.outputText(task, out);
      if (box.textContent !== text) {
        box.textContent = text;
        if (following) box.scrollTop = box.scrollHeight;
      }
      const note = area().querySelector('[data-bgt-truncated]');
      if (note && note.hidden === (out?.truncated === true)) note.hidden = out?.truncated !== true;
      swapFoot();
    }

    // A list rebuild drops the box: its scroll position is read before and put back after (the bottom while following).
    const capture = () => pre()?.scrollTop || 0;
    function restore(scrollTop) {
      patch();
      const box = pre();
      if (box) box.scrollTop = following ? box.scrollHeight : scrollTop;
    }

    async function readNow() {
      const task = openTask();
      if (disposed || !task) return;
      if (reading) { rereadAfter = true; return; }
      reading = true;
      let result;
      try { result = await jobsApi()?.readOutput?.(task.jobId); } catch (_error) { result = null; }
      reading = false;
      if (disposed) return;
      const open = openTask();
      if (!open || open.id !== task.id) { // a stale answer: the row open now still needs its own read
        rereadAfter = false;
        if (open) void readNow();
        return;
      }
      // A live read that found no usable file (stale) or a failed read never blanks a tail already on screen.
      if (result?.ok === true) {
        if (!(result.stale === true && out?.text)) out = { jobId: task.jobId, text: String(result.text || ''), truncated: result.truncated === true, fullOutputPath: String(result.fullOutputPath || ''), failed: false, loaded: true };
      } else if (!out?.text) out = { ...(out || {}), jobId: task.jobId, failed: true, loaded: true };
      patch();
      if (rereadAfter) { rereadAfter = false; void readNow(); return; }
      syncPolling();
    }

    // Following the bottom stops once the reader scrolls up (8 px) and resumes at the bottom.
    function handleScroll(event) {
      const box = event.target;
      if (!box?.matches?.('[data-bgt-output]')) return;
      const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight <= 8;
      if (atBottom === following) return;
      following = atBottom;
      swapFoot();
    }

    function jumpToLatest() {
      const box = pre();
      following = true;
      if (box) box.scrollTop = box.scrollHeight;
      swapFoot();
      box?.focus?.();
    }

    function copy(button, text) {
      const clipboard = win.jennyShell?.clipboard;
      const region = rootEl()?.querySelector('[data-bgt-announce]');
      const say = (words) => { if (region?.isConnected) region.textContent = words; };
      if (!text || typeof clipboard?.writeText !== 'function') return;
      Promise.resolve().then(() => clipboard.writeText(text)).then(() => {
        const copied = jt('backgroundTasks.copied', 'Copied');
        say(copied);
        if (copiedTimer) { clearT(copiedTimer); copiedReset(); } // the button flashed before gets its label back first
        const label = button.textContent;
        if (button.isConnected) button.textContent = copied;
        copiedReset = () => { copiedTimer = null; if (button.isConnected) button.textContent = label; };
        copiedTimer = setT(copiedReset, COPIED_MS);
      }, () => say(jt('backgroundTasks.copyFailed', 'Could not copy.')));
    }
    const copyOutput = (button) => copy(button, out?.failed ? '' : out?.text || '');

    function openFull() {
      const target = out?.fullOutputPath;
      if (!target || typeof win.CustomEvent !== 'function') return;
      win.dispatchEvent(new win.CustomEvent('ide:open-file-at-line', { detail: { path: target, line: null, column: null, preferIde: true }, bubbles: true, cancelable: true }));
    }

    // Row 176: a serving job's address opens in the user's own browser (window.open, which the main window turns into
    // the OS default browser), and only a loopback http(s) address does.
    function openAddress() {
      const href = rr.loopbackUrl(openTask()?.serving?.url);
      if (href && typeof win.open === 'function') win.open(href, '_blank', 'noopener,noreferrer');
    }

    function dispose() {
      disposed = true;
      stopPolling();
      if (copiedTimer) clearT(copiedTimer);
      copiedTimer = null;
    }

    return { reset, patch, capture, restore, readNow, syncPolling, stopPolling, handleScroll, jumpToLatest, copy, copyOutput, openFull, openAddress, dispose, outputOf: () => out };
  }

  return { createBackgroundTasksOutput, POLL_MS };
});
