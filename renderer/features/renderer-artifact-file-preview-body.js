/* renderer/features/renderer-artifact-file-preview-body.js
 *
 * The BODY of the chat rail's read-only file preview: its markup, the two
 * one-entry caches the slot keeps for it, the syntax pass over its code rows
 * and the scroll to the cited row. The controller
 * (renderer-artifact-file-preview.js) owns the slot, the reads, the sandboxed
 * frame and the panel delegates, and asks this module for the body to write.
 *
 * renderRailContent runs on every renderAll() pass, a streaming reply among
 * them, so an unchanged slot must cost nothing:
 *   - slot.bodyCache keys the last body by (path, projectId, payload
 *     signature, view, status, line, frameFailed, renderBlocked), plus the
 *     payload and error objects themselves; a hit hands back the stored
 *     markup without building any HTML, Markdown or code rows.
 *   - slot.syntaxTokens holds the last tokenized code list for the loaded
 *     payload and cited line, so Preview -> Code -> Preview -> Code
 *     tokenizes the source once.
 * Both live on the renderer-local slot (never persisted) and go when the
 * controller resets or opens another target.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-artifact-file-preview-render'));
    return;
  }
  root.rendererArtifactFilePreviewBody = factory(root.rendererArtifactFilePreviewRender);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (filePreviewRender) {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const render = filePreviewRender || {};
  const MARKDOWN_FENCE_EXTENSIONS = new Set(['mmd', 'mermaid']);
  const CODE_LIST_SELECTOR = '.artifact-file-preview-code';

  function isRenderableKind(kind) {
    if (kind === 'markdown') return true;
    return kind === 'html';
  }

  function bodyCacheMatches(cache, slot) {
    return Boolean(cache)
      && cache.path === slot.path
      && cache.projectId === slot.projectId
      && cache.payload === slot.payload
      && cache.signature === String(slot.payload?.signature || '')
      && cache.view === slot.view
      && cache.status === slot.status
      && cache.line === slot.line
      && cache.column === slot.column
      && cache.frameFailed === slot.frameFailed
      && cache.renderBlocked === slot.renderBlocked
      && cache.error === slot.error;
  }

  // deps: escapeHtml (required), markdownUtils, codeHighlight, panelEl.
  function createFilePreviewBody(deps) {
    const d = deps || {};
    const escapeHtml = d.escapeHtml;
    const markdownUtils = d.markdownUtils || null;
    const codeHighlight = d.codeHighlight || null;
    const panelEl = d.panelEl || null;

    function truncationNoteHtml(slot) {
      const payload = slot.payload;
      if (!payload || payload.truncated !== true) return '';
      const last = (payload.startLine || 1) + (payload.lines?.length || 0) - 1;
      return '<p class="artifact-file-preview-note">'
        + escapeHtml(jt('artifacts.filePreview.showingLines', 'Showing lines {start}–{end} of {total}.', { start: payload.startLine || 1, end: last, total: payload.totalLines || last }))
        + '</p>';
    }

    function markdownSourceFor(slot) {
      const extension = String(render.fileExtensionOf ? render.fileExtensionOf(slot.path) : '');
      const text = String(slot.payload?.text || '');
      // Mirrors renderer-ide-preview-stage.js: .mmd/.mermaid wrap as a mermaid
      // fence so the SAME sanitize + lazy-mermaid path renders both kinds.
      return MARKDOWN_FENCE_EXTENSIONS.has(extension) ? '```mermaid\n' + text + '\n```' : text;
    }

    function codeListHtml(slot) {
      const tokens = slot.syntaxTokens;
      if (tokens && tokens.payload === slot.payload && tokens.line === slot.line) return tokens.html;
      const payload = slot.payload;
      return render.buildCodeListHtml({
        lines: payload.lines,
        startLine: payload.startLine,
        languageId: payload.languageId,
        citedLine: slot.line,
      }, { escapeHtml });
    }

    function buildReadyBodyHtml(slot) {
      const payload = slot.payload;
      if (payload.kind === 'image') {
        return '<div class="artifact-file-preview-image">'
          + '<img alt="' + escapeHtml(render.fileNameOf ? render.fileNameOf(slot.path) : slot.path) + '"'
          + ' src="data:' + escapeHtml(payload.mime) + ';base64,' + escapeHtml(payload.base64) + '">'
          + '</div>';
      }
      if (payload.kind === 'html' && slot.view !== 'code' && isRenderableKind('html')
        && typeof render.buildFilePreviewFrameHostHtml === 'function') {
        return render.buildFilePreviewFrameHostHtml();
      }
      if (payload.kind === 'markdown' && slot.view !== 'code' && typeof markdownUtils?.renderMarkdown === 'function') {
        return '<div class="artifact-file-preview-doc chat-bubble-markdown">'
          + (markdownUtils.renderMarkdown(markdownSourceFor(slot), { frontmatter: 'metadata', inlinePaths: false }) || '')
          + '</div>';
      }
      return truncationNoteHtml(slot) + codeListHtml(slot);
    }

    function buildBodyHtml(slot) {
      const kind = slot.payload?.kind || render.resolveFilePreviewKind(slot.path);
      const canToggleView = isRenderableKind(kind) && slot.status === 'ready'
        && slot.frameFailed !== true && !slot.renderBlocked;
      const note = kind === 'html' && slot.view !== 'code' && slot.status === 'ready'
        && !slot.renderBlocked && slot.frameFailed !== true
        ? (render.SELF_CONTAINED_NOTE || '') : '';
      const bar = render.buildFilePreviewBarHtml({
        path: slot.path, line: slot.line, column: slot.column, kind, view: slot.view, canToggleView, note,
      }, { escapeHtml });
      if (slot.status === 'loading') {
        return bar + render.buildFilePreviewStateHtml('loading', jt('artifacts.filePreview.loading', 'Loading preview…'), { escapeHtml, openInIde: false });
      }
      if (slot.status === 'error' || !slot.payload) {
        const failure = slot.error || render.describeFilePreviewFailure(null);
        return bar + render.buildFilePreviewStateHtml(failure.stateKind, failure.message, {
          escapeHtml, openInIde: true, retry: true,
        });
      }
      return bar + buildReadyBodyHtml(slot);
    }

    // The body for the slot as it stands: { html, unchanged }. `unchanged` says the
    // slot matches the cached body, so the markup was not rebuilt.
    function bodyFor(slot) {
      const cache = slot.bodyCache;
      if (bodyCacheMatches(cache, slot)) return { html: cache.html, unchanged: true };
      const html = buildBodyHtml(slot);
      slot.bodyCache = {
        path: slot.path,
        projectId: slot.projectId,
        payload: slot.payload,
        signature: String(slot.payload?.signature || ''),
        view: slot.view,
        status: slot.status,
        line: slot.line,
        column: slot.column,
        frameFailed: slot.frameFailed,
        renderBlocked: slot.renderBlocked,
        error: slot.error,
        html,
      };
      // A rebuilt body identical to the last one keeps the mounted DOM (scroll, selection, find).
      return { html, unchanged: Boolean(cache) && cache.html === html };
    }

    // Syntax-colours the code rows in `host`; a pass that tokenized rows keeps the
    // coloured list for the slot (and its body, so a re-mount of it does not tokenize again).
    function decorateCode(host, slot) {
      const decorated = Number(codeHighlight?.decorateCodeBlocks?.(host)) || 0;
      const list = decorated > 0 ? host.querySelector?.(CODE_LIST_SELECTOR) : null;
      if (!list) return;
      slot.syntaxTokens = { payload: slot.payload, line: slot.line, html: list.outerHTML };
      if (bodyCacheMatches(slot.bodyCache, slot)) slot.bodyCache.html = host.innerHTML;
    }

    // jsdom-safe scroll (renderer-artifacts-surface-controller.js idiom).
    function setScrollContainerTop(container, top) {
      if (!container) return;
      const nextTop = Math.max(Number(top) || 0, 0);
      if (typeof container.scrollTo === 'function') {
        try {
          container.scrollTo({ top: nextTop, behavior: 'auto' });
          return;
        } catch (_error) {
          /* fall through to direct assignment */
        }
      }
      container.scrollTop = nextTop;
    }

    function scrollToCitedRow(host) {
      const row = host?.querySelector?.('.artifact-file-preview-row.is-cited');
      if (!row) return;
      const container = panelEl?.querySelector?.('.artifact-review-scroll')
        || host.closest?.('.artifact-review-scroll')
        || null;
      if (!container) return;
      const offsetTop = Number(row.offsetTop || 0);
      if (offsetTop > 0) {
        setScrollContainerTop(container, Math.max(offsetTop - 80, 0));
        return;
      }
      const containerRect = container.getBoundingClientRect?.();
      const rowRect = row.getBoundingClientRect?.();
      const base = Number(container.scrollTop || 0);
      setScrollContainerTop(container, containerRect && rowRect
        ? Math.max(base + rowRect.top - containerRect.top - 80, 0)
        : base);
    }

    return { bodyFor, decorateCode, scrollToCitedRow };
  }

  return { createFilePreviewBody, isRenderableKind };
});
