/**
 * renderer/features/renderer-artifacts-render-web.js – html + svg artifact
 * kind renderers (WS2 registry).
 *
 * These run in the PRIVILEGED renderer, so both kinds sanitize strictly:
 * html through the dedicated HTML_ARTIFACT_SANITIZE DOMPurify profile (no
 * scripts, no event handlers, no style attributes, no data attrs), svg
 * through the same sanitizeMermaidSvgMarkup pipeline Mermaid output uses.
 * A sandbox-iframe preview (HTML Artifact Preview, Wave 3) is the documented
 * escalation for richer HTML — never a looser profile here.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererArtifactsRenderWeb = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  function resolveDOMPurify() {
    if (typeof globalThis !== 'undefined' && typeof globalThis.DOMPurify !== 'undefined') return globalThis.DOMPurify;
    try {
      const createDOMPurify = require('dompurify');
      if (typeof window !== 'undefined') return createDOMPurify(window);
      try {
        const { JSDOM } = require('jsdom');
        return createDOMPurify(new JSDOM('').window);
      } catch (_e2) { /* jsdom unavailable */ }
      return null;
    } catch (_e) { /* dompurify unavailable */ }
    return null;
  }

  function resolveSvgSanitizer() {
    if (typeof globalThis !== 'undefined' && globalThis.rendererMermaidSanitizeUtils) {
      return globalThis.rendererMermaidSanitizeUtils;
    }
    try { return require('./renderer-mermaid-sanitize-utils'); } catch (_e) { /* unavailable */ }
    return null;
  }

  // Strict allowlist for HTML artifacts rendered in the privileged renderer.
  // Mirrors the chat markdown SANITIZE_CONFIG posture: structural/text markup
  // only — no scripts, iframes, forms, styles, or event handlers.
  const HTML_ARTIFACT_SANITIZE = {
    ALLOWED_TAGS: [
      'p', 'br', 'strong', 'b', 'em', 'i', 'del', 's', 'u',
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'ul', 'ol', 'li', 'dl', 'dt', 'dd',
      'a',
      'code', 'pre',
      'blockquote',
      'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
      'hr', 'span', 'div', 'img', 'figure', 'figcaption',
      'sup', 'sub', 'section', 'article', 'header', 'footer', 'main', 'nav', 'aside',
    ],
    // No 'target': artifact links must not open new windows from the
    // privileged renderer (reverse-tabnabbing surface); rel stays for
    // harmless annotations.
    ALLOWED_ATTR: ['class', 'href', 'rel', 'alt', 'src', 'title', 'colspan', 'rowspan'],
    FORBID_ATTR: ['style', 'onerror', 'onload', 'onclick'],
    ALLOW_DATA_ATTR: false,
  };

  function resolveSafeMarkdownPolicy() {
    if (typeof globalThis !== 'undefined' && (globalThis.sharedSafeMarkdown || globalThis.markdownSanitizePolicy)) {
      return globalThis.sharedSafeMarkdown || globalThis.markdownSanitizePolicy;
    }
    try { return require('../../shared/safe-markdown'); } catch (_e) { /* unavailable */ }
    return null;
  }

  // The chat markdown policy hook (class allowlist, rel on targets) is normally
  // installed on the shared DOMPurify instance by markdown-utils on its first
  // render. An artifact can render before any markdown does, so install it here
  // too, under the same instance flag markdown-utils checks, so it never runs twice.
  function ensurePolicyHook(purify) {
    if (!purify || typeof purify.addHook !== 'function' || purify.__jennyMarkdownPolicyHook) return;
    const policy = resolveSafeMarkdownPolicy();
    if (!policy || typeof policy.hardenAttributes !== 'function') return;
    purify.addHook('afterSanitizeAttributes', policy.hardenAttributes);
    purify.__jennyMarkdownPolicyHook = true;
  }

  function sanitizeHtmlArtifactMarkup(rawHtml) {
    const purify = resolveDOMPurify();
    if (!purify || typeof purify.sanitize !== 'function') return '';
    ensurePolicyHook(purify);
    return purify.sanitize(String(rawHtml || ''), HTML_ARTIFACT_SANITIZE);
  }

  function applyKindNotes(surface, deps, editable, editMode, kindLabel) {
    const { state, setDetailNote } = deps;
    if (state.artifacts.lastError) {
      setDetailNote(surface, state.artifacts.lastError, true);
    } else if (state.artifacts.loading) {
      setDetailNote(surface, jt('artifacts.web.loading', 'Loading artifact...'));
    } else if (editable) {
      setDetailNote(
        surface,
        editMode
          ? jt('artifacts.web.editingSourceNote', 'Editing {kind} source. Save writes back to the session scratch file.', { kind: kindLabel })
          : jt('artifacts.web.sanitizedPreviewNote', 'Sanitized {kind} preview with source and edit access below.', { kind: kindLabel })
      );
    } else {
      setDetailNote(surface, jt('artifacts.web.readOnlyNote', 'Read-only {kind} artifact. You can inspect the source below.', { kind: kindLabel }));
    }
  }

  function enterEditMode(surface, file, editable, deps, fallbackLanguage) {
    const { state, ensureEditor, getPreferredEditorValue } = deps;
    surface.editorShell.classList.remove('hidden');
    ensureEditor(surface.key)?.setDocument({
      value: getPreferredEditorValue(),
      language: file?.language || fallbackLanguage,
      readOnly: !editable || state.artifacts.loading || Boolean(state.artifacts.lastError),
    }).catch(() => {});
  }

  // The Canvas chrome owns the preview/code view control, so the body carries
  // no in-content mode toolbar.
  function renderWebKind(ctx, kind, kindLabel, sanitizeMarkup, fallbackLanguage) {
    const { surface, file, editable, deps } = ctx;
    const { escapeHtml, getPreferredEditorValue, getArtifactViewMode } = deps;
    const source = getPreferredEditorValue();
    const editMode = (typeof getArtifactViewMode === 'function' ? getArtifactViewMode(kind) : 'preview') === 'edit';
    applyKindNotes(surface, deps, editable, editMode, kindLabel);

    surface.previewContent.classList.remove('hidden');
    if (editMode) {
      surface.previewContent.innerHTML = `<div class="artifacts-empty">${escapeHtml(jt('artifacts.web.editingSource', 'Editing {kind} source below. Switch back to Preview to re-render.', { kind: kindLabel }))}</div>`;
      enterEditMode(surface, file, editable, deps, fallbackLanguage);
      return;
    }

    surface.editorShell.classList.add('hidden');
    if (!source.trim()) {
      surface.previewContent.innerHTML = `<div class="artifacts-empty">${escapeHtml(jt('artifacts.web.emptySource', 'Preview unavailable. {kind} source is empty.', { kind: kindLabel }))}</div>`;
      return;
    }
    const sanitized = sanitizeMarkup(source);
    if (!String(sanitized || '').trim()) {
      surface.previewContent.innerHTML = (
        `<div class="artifacts-empty">${escapeHtml(jt('artifacts.web.sourceShown', 'Preview unavailable. {kind} source is shown below.', { kind: kindLabel }))}</div>`
        + `<pre class="artifact-preview-pre">${escapeHtml(source)}</pre>`
      );
      return;
    }
    surface.previewContent.innerHTML = (
      `<div class="artifact-preview-web-shell" data-artifact-web-kind="${escapeHtml(kind)}">`
      + sanitized
      + '</div>'
    );
  }

  // Module absence (or a preview predicate that declines) falls back to
  // sanitized inline rendering.
  function resolveHtmlPreviewModule() {
    if (typeof globalThis !== 'undefined' && globalThis.rendererArtifactHtmlPreviewRender) {
      return globalThis.rendererArtifactHtmlPreviewRender;
    }
    try { return require('./renderer-artifact-html-preview-render'); } catch (_e) { /* unavailable */ }
    return null;
  }

  function renderWebKindWithPreview(ctx, kind, kindLabel, sanitizeMarkup, fallbackLanguage) {
    const preview = resolveHtmlPreviewModule();
    if (preview
      && typeof preview.shouldRenderHtmlPreview === 'function'
      && typeof preview.renderHtmlPreviewKind === 'function'
      && preview.shouldRenderHtmlPreview(ctx, kind) === true) {
      preview.renderHtmlPreviewKind(ctx, kind);
      return;
    }
    renderWebKind(ctx, kind, kindLabel, sanitizeMarkup, fallbackLanguage);
  }

  function renderHtmlArtifactKind(ctx) {
    renderWebKindWithPreview(ctx, 'html', 'HTML', sanitizeHtmlArtifactMarkup, 'html');
  }

  function renderSvgArtifactKind(ctx) {
    const sanitizer = resolveSvgSanitizer();
    const purify = resolveDOMPurify();
    // Fail CLOSED like the html kind: sanitizeMermaidSvgMarkup returns the
    // empty result without DOMPurify, and the artifact path hands it the
    // instance it resolved so the sanitizer never has to find one on the
    // global window. No DOMPurify -> no preview, source fallback.
    const sanitizeSvg = sanitizer
      && typeof sanitizer.sanitizeMermaidSvgMarkup === 'function'
      && purify && typeof purify.sanitize === 'function'
      ? (source) => sanitizer.sanitizeMermaidSvgMarkup(source, { DOMPurify: purify })
      : () => '';
    // An svg carrying <script> is executable and may route to the sandbox
    // iframe (flag-gated); inert svg always stays on this inline path.
    renderWebKindWithPreview(ctx, 'svg', 'SVG', sanitizeSvg, 'xml');
  }

  return {
    HTML_ARTIFACT_SANITIZE,
    sanitizeHtmlArtifactMarkup,
    renderHtmlArtifactKind,
    renderSvgArtifactKind,
  };
});
