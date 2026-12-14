/* renderer/features/renderer-dashboard-widgets-scratchpad-status.js
 * The Home scratchpad widget's footer feedback: the status line, the "Saved - 5m ago" meta, the
 * character counter and the clipboard copy. Split out of renderer-dashboard-widgets-scratchpad.js
 * (row 236 W2.3); it owns the status line's clear timer.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererDashboardWidgetsScratchpadStatus = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const limits = globalThis.rendererScratchpadLimits || (typeof require === 'function' ? require('./renderer-scratchpad-limits.js') : null);
  const { MAX_NOTE_CHARS } = limits;
  const COUNT_VISIBLE_AT = 3600;  // show the n/4000 counter only near the cap
  const STATUS_CLEAR_MS = 4000;

  // ctx: { nowProvider, windowRef }
  function createScratchpadStatus(ctx) {
    const { nowProvider, windowRef } = ctx;
    let statusTimer = null;

    function relativeTime(iso, now) {
      if (!iso) {
        return '';
      }
      const then = Date.parse(iso);
      if (!Number.isFinite(then)) {
        return '';
      }
      const deltaSec = Math.floor((now.getTime() - then) / 1000);
      if (deltaSec < 45) {
        return jt('dashboard.widgets.scratchpad.justNow', 'just now');
      }
      const min = Math.floor(deltaSec / 60);
      if (min < 60) {
        return jtn('dashboard.widgets.scratchpad.minutesAgo', min, { count: min }, '{count}m ago', '{count}m ago');
      }
      const hr = Math.floor(min / 60);
      if (hr < 24) {
        return jtn('dashboard.widgets.scratchpad.hoursAgo', hr, { count: hr }, '{count}h ago', '{count}h ago');
      }
      return jtn('dashboard.widgets.scratchpad.daysAgo', Math.floor(hr / 24), { count: Math.floor(hr / 24) }, '{count}d ago', '{count}d ago');
    }

    function setNote(body, message, isError) {
      const note = body.querySelector('[data-scratchpad-note]');
      if (!note) {
        return;
      }
      note.textContent = message || '';
      note.dataset.state = isError ? 'error' : '';
      if (statusTimer) {
        clearTimeout(statusTimer);
        statusTimer = null;
      }
      if (message) {
        statusTimer = setTimeout(() => {
          statusTimer = null;
          if (note.isConnected !== false) {
            note.textContent = '';
            note.dataset.state = '';
          }
        }, STATUS_CLEAR_MS);
        // Never hold a Node test process (or the app) open on this cosmetic timer.
        statusTimer.unref?.();
      }
    }

    function setMeta(body, text) {
      const meta = body.querySelector('[data-scratchpad-meta]');
      if (meta && meta.textContent !== text) {
        meta.textContent = text;
      }
    }

    function syncSavedAt(body, activeNote) {
      const rel = relativeTime(activeNote?.updatedAt, nowProvider());
      setMeta(body, rel ? jt('dashboard.widgets.scratchpad.savedAt', 'Saved · {time}', { time: rel }) : '');
    }

    function syncCount(body, text) {
      const countEl = body.querySelector('[data-scratchpad-count]');
      if (!countEl) {
        return;
      }
      const len = String(text || '').length;
      const visible = len >= COUNT_VISIBLE_AT;
      const label = visible ? `${len}/${MAX_NOTE_CHARS}` : '';
      const state = visible && len >= MAX_NOTE_CHARS ? 'danger' : '';
      if (countEl.textContent !== label) countEl.textContent = label;
      if (countEl.dataset.state !== state) countEl.dataset.state = state;
    }

    // `hasDraft`: unsaved text is on screen, so leave the meta alone ("Saving…"
    // while queued, blank after a failed write) rather than claim "Saved".
    function syncMeta(body, activeNote, text, hasDraft) {
      syncCount(body, text);
      if (!hasDraft) {
        syncSavedAt(body, activeNote);
      }
    }

    function copyToClipboard(text, documentRef) {
      const nav = (documentRef?.defaultView || windowRef)?.navigator;
      if (nav?.clipboard?.writeText) {
        return nav.clipboard.writeText(String(text)).then(() => true, () => false);
      }
      let area = null;
      try {
        area = documentRef.createElement('textarea');
        area.value = String(text);
        area.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
        documentRef.body.appendChild(area);
        area.select();
        const ok = typeof documentRef.execCommand === 'function' && documentRef.execCommand('copy');
        return Boolean(ok);
      } catch (_error) {
        return false;
      } finally {
        area?.remove();
      }
    }

    function clear() {
      if (statusTimer) {
        clearTimeout(statusTimer);
        statusTimer = null;
      }
    }

    return { setNote, setMeta, syncSavedAt, syncCount, syncMeta, copyToClipboard, clear };
  }

  return { createScratchpadStatus };
});
