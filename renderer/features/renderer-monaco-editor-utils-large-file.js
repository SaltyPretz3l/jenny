/* global window */

/* renderer/features/renderer-monaco-editor-utils-large-file.js - the Monaco
 * large-file guard (Tier-3 local-model viability): classifying a file as large,
 * the degraded editor options and the "features reduced" notice. Split out of
 * renderer-monaco-editor-utils.js (row 236 W3.4), which re-exposes these four.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererMonacoEditorUtilsLargeFile = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  // ── Large-file guard (Tier-3 local-model viability) ──
  // Past these thresholds a file opens in a degraded Monaco mode (expensive
  // chrome off) and is excluded from the auto active-file context window so a
  // huge/minified file never gets sliced into a small model's token budget.
  const LARGE_FILE_MAX_BYTES = 256 * 1024; // 256 KB
  const LARGE_FILE_MAX_LINES = 20000;
  const LARGE_FILE_MINIFIED_BYTES = 50 * 1024; // 50 KB packed into very few lines
  const LARGE_FILE_AVG_LINE_LEN = 2000;

  // Pure: classify a file's text as "large" (degrade + exclude from context).
  // Counts newlines without allocating a giant array (split() on a multi-MB
  // string is wasteful and this runs on every open).
  function classifyLargeFile(text) {
    const value = String(text == null ? '' : text);
    const bytes = value.length;
    if (bytes > LARGE_FILE_MAX_BYTES) {
      return true;
    }
    let lines = 1;
    for (let i = 0; i < bytes; i += 1) {
      if (value.charCodeAt(i) === 10) {
        lines += 1;
        if (lines > LARGE_FILE_MAX_LINES) {
          return true; // already classified large — stop counting
        }
      }
    }
    // Minified heuristic: substantial content packed into very few lines.
    return bytes > LARGE_FILE_MINIFIED_BYTES && bytes / lines > LARGE_FILE_AVG_LINE_LEN;
  }

  // Cheap content fingerprint for the large-file classification cache: a same-
  // length rewrite (e.g. minified <-> normal) must not collide with the prior
  // fingerprint, so length alone is not a valid cache key (WIDE-053).
  function fingerprintText(text) {
    const value = String(text == null ? '' : text);
    let hash = 0;
    for (let i = 0; i < value.length; i += 1) {
      hash = (Math.imul(hash, 31) + value.charCodeAt(i)) | 0;
    }
    return `${value.length}:${hash}`;
  }

  // Degraded editor options: keep the caller's base (so session wordWrap/minimap
  // toggles survive) but switch off the expensive per-line chrome.
  function largeFileEditorOptions(base) {
    return {
      ...(base && typeof base === 'object' ? base : {}),
      minimap: { enabled: false },
      stickyScroll: { enabled: false },
      occurrencesHighlight: 'off',
      bracketPairColorization: { enabled: false },
      guides: { bracketPairs: false, indentation: false },
      folding: false,
      fontLigatures: false,
      linkedEditing: false,
      renderWhitespace: 'none',
    };
  }

  // Show/hide the "large file — features reduced" notice inside the editor host.
  // Builds the restore control through the inventory action-button primitive
  // (no raw element in source) and delegates the click. Idempotent per host.
  function renderLargeFileNotice(hostEl, show, onRestore) {
    if (!hostEl || !hostEl.ownerDocument) {
      return;
    }
    const documentRef = hostEl.ownerDocument;
    let notice = hostEl.querySelector ? hostEl.querySelector('.ide-large-file-notice') : null;
    if (!show) {
      if (notice) {
        notice.classList.add('hidden');
      }
      return;
    }
    if (!notice) {
      const actionButton = (typeof window !== 'undefined' && window.inventoryActionButton) || null;
      notice = documentRef.createElement('div');
      notice.className = 'ide-large-file-notice';
      notice.setAttribute('role', 'status');
      const restoreHtml = actionButton
        ? actionButton({
            label: jt('ide.monaco.restoreFullFeatures', 'Restore full features'),
            className: 'ide-large-file-notice-restore',
            dataset: { 'large-file-restore': '1' },
          })
        : '';
      notice.innerHTML =
        '<span class="ide-large-file-notice-label">' + jt('ide.monaco.largeFileNotice', 'Large file — editor features reduced and not auto-shared with Jenny.') + '</span>' + restoreHtml;
      notice.addEventListener('click', function onNoticeClick(event) {
        const target = event && event.target;
        if (target && typeof target.closest === 'function'
          && target.closest('[data-large-file-restore]')) {
          notice.classList.add('hidden');
          // Call the LATEST restore handler (rebound per activation below), not
          // the one captured when the notice was first created — otherwise a
          // second large file would restore the first file's options snapshot.
          if (typeof notice._jennyOnRestore === 'function') {
            notice._jennyOnRestore();
          }
        }
      });
      hostEl.appendChild(notice);
    }
    notice._jennyOnRestore = typeof onRestore === 'function' ? onRestore : null;
    notice.classList.remove('hidden');
  }

  // Apply degraded (or full) editor options for the active file and toggle the
  // notice. `fullOptions` is the host's live option set so restore/normal files
  // keep the user's wordWrap/minimap choices.
  function applyLargeFileEditorMode(editor, hostEl, isLarge, fullOptions) {
    if (!editor || typeof editor.updateOptions !== 'function') {
      return;
    }
    editor.updateOptions(isLarge ? largeFileEditorOptions(fullOptions) : fullOptions);
    renderLargeFileNotice(hostEl, isLarge === true, function onRestore() {
      editor.updateOptions(fullOptions);
    });
  }

  return {
    classifyLargeFile,
    fingerprintText,
    largeFileEditorOptions,
    applyLargeFileEditorMode,
  };
});
