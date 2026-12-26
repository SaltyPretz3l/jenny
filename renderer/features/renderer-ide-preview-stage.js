/* renderer/features/renderer-ide-preview-stage.js — the unified Preview STAGE
 * surface (WORKSPACE_PREVIEW_AND_MAP_PANELS_PLAN.md Phase 4). Renders a
 * workspace file into the keep-alive #idePreviewHost stage sibling:
 *   - md / markdown / mmd / mermaid → the chat's existing sanitized markdown
 *     pipeline (marked + DOMPurify + lazy mermaid runtime — never a second
 *     mermaid load), live-updating from the Monaco buffer (200ms debounce);
 *   - html / htm → ALWAYS the strict sandboxed-iframe path
 *     (renderer-html-artifact-frame-utils.js: staged jenny-artifact:// src +
 *     sandbox="allow-scripts", CSP default-src 'none') — NEVER the DOMPurify
 *     inline artifact path.
 *     Linked workspace files are built into the page first (the html surface
 *     module); web addresses and network stay blocked. Buffer edits rebuild the
 *     frame on a longer debounce so the postMessage height handshake can
 *     settle (the artifact renderer's churn lesson); a busy/never-reporting
 *     frame lands in a bounded "stopped responding" state via the frame
 *     factory's own timeout.
 *   - png / jpg / gif / webp → one <img> via readImage (SVG stays out).
 *   - everything else (unsupported / missing / binary / too large) → an
 *     explicit bounded state, never injected into a renderer.
 *
 * Display precedence (handoff §C.3): explicit target (ide.previewPath, set by
 * open() or workspace_present) > the active editor file when previewable >
 * an empty pick-a-file state. Artifact reuse is out of v1 scope (no trivial
 * existing state reaches this surface without new public API).
 *
 * Visibility is owned by the stage-surface controller (sync(active) is called
 * from its sync()); this module only owns the host's CONTENT. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdePreviewStage = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  function noop() {}

  function resolveModule(globalName, requirePath) {
    if (globalRef[globalName]) {
      return globalRef[globalName];
    }
    if (typeof require === 'function') {
      try {
        return require(requirePath);
      } catch (_error) {
        /* unavailable */
      }
    }
    return {};
  }

  // Kept in sync BY CONVENTION with the main-process previewable gate in
  // services/tools/builtin/workspace-present-tool.js (services cannot import
  // renderer UMD modules — the RAIL_PANELS mirroring precedent).
  const MARKDOWN_EXTENSIONS = new Set(['md', 'markdown', 'mmd', 'mermaid']);
  const HTML_EXTENSIONS = new Set(['html', 'htm']);
  const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);
  const IMAGE_FAILURE_STATES = Object.freeze({ 'CMP-WORKSPACEFS-0012': 'too-large', 'CMP-WORKSPACEFS-0014': 'unsupported' });
  // Derived from the Sets above so the unsupported-state copy can't drift
  // from what kindOf() actually accepts.
  const SUPPORTED_LABEL = jt('ide.previewStage.supportedFormats', 'Markdown ({markdownExtensions}) and self-contained HTML ({htmlExtensions})', { markdownExtensions: [...MARKDOWN_EXTENSIONS].map((ext) => `.${ext}`).join(', '), htmlExtensions: [...HTML_EXTENSIONS].map((ext) => `.${ext}`).join(', ') })
    + jt('ide.previewStage.supportedImages', ', and images ({imageExtensions})', { imageExtensions: [...IMAGE_EXTENSIONS].map((ext) => `.${ext}`).join(', ') });
  const MAX_PREVIEW_BYTES = 1_500_000;
  // Bounded state-card copy shared by the text and image lanes.
  const STATE_COPY = {
    'too-large': (path) => jt('ide.previewStage.tooLarge', '“{path}” is too large to preview safely.', { path }),
    unsupported: (path) => jt('ide.previewStage.unsupported', '“{path}” can’t be previewed — supported: {supported}.', { path, supported: SUPPORTED_LABEL }),
    missing: (path) => jt('ide.previewStage.readFailed', '“{path}” could not be read — it may have been deleted, renamed, or the workspace is unavailable.', { path }),
  };
  // Render-outcome wire codes for workspacePresentation.reportOutcome (not UI copy).
  const RENDER_DETAIL = Object.freeze({ frameFailed: 'frame_failed', unsupported: 'unsupported' });
  const previewUtf8Encoder = new globalRef.TextEncoder();
  const MARKDOWN_DEBOUNCE_MS = 200;
  // HTML rebuilds replace the sandboxed iframe (its handshake is async), so
  // they debounce longer than markdown to leave it an uninterrupted window.
  const HTML_DEBOUNCE_MS = 600;

  function createIdePreviewStage(deps) {
    const d = deps || {};
    const getDom = typeof d.getDom === 'function' ? d.getDom : () => ({});
    const getIde = typeof d.getIde === 'function' ? d.getIde : () => ({});
    const ideStateUtils = d.ideStateUtils || {};
    const editorHost = d.editorHost || null;
    const getWorkspaceFsApi = typeof d.getWorkspaceFsApi === 'function' ? d.getWorkspaceFsApi : () => null;
    const getFileOperations = typeof d.getFileOperations === 'function' ? d.getFileOperations : () => null;
    const escapeHtml = typeof d.escapeHtml === 'function' ? d.escapeHtml : (v) => String(v == null ? '' : v);
    const appendClientLog = typeof d.appendClientLog === 'function' ? d.appendClientLog : noop;
    const activateStage = typeof d.activateStage === 'function' ? d.activateStage : noop;
    const schedulePersist = typeof d.schedulePersist === 'function' ? d.schedulePersist : noop;
    const isWatchActive = typeof d.isWatchActive === 'function' ? d.isWatchActive : () => false;
    const windowRef = d.windowRef || globalRef.window || globalRef;
    const chrome = resolveModule('rendererIdePreviewStageChrome', './renderer-ide-preview-stage-chrome');
    const markdownUtils = resolveModule('markdownUtils', '../shared/markdown-utils');
    const frameUtils = resolveModule('rendererHtmlArtifactFrameUtils', './renderer-html-artifact-frame-utils');
    const surfaceModule = resolveModule('rendererIdePreviewHtmlSurface', './renderer-ide-preview-html-surface');
    const assetsUtils = resolveModule('rendererIdePreviewAssets', './renderer-ide-preview-assets');

    let disposed = false;
    let mounted = false;
    let barEl = null;
    let bodyEl = null;
    let htmlSurface = null;
    let renderToken = 0;
    // The render token of the latest HTML mount: frame events from older mounts are stale.
    let mountedToken = 0;
    let lastRenderedSignature = '';
    let lastRequestedSignature = '';
    let pendingRequestSignature = '';
    let debounceTimer = null;
    let diskRevisionPath = '';
    let diskRevision = 0;
    // The text the body currently shows for a path: an unchanged buffer is not re-rendered.
    let shown = { path: '', text: null };
    // Bar controller (inputs, Live cue, transient note); built on first mount.
    let bar = null;
    let onBarClick = null;
    // One pending render report for a workspace_present open(): settled by the
    // next render of that exact path (or replaced by a newer open()).
    let renderReport = null;

    function settleRenderReport(path, outcome) {
      if (!renderReport || renderReport.path !== path) {
        return;
      }
      const { callback } = renderReport;
      renderReport = null;
      try {
        callback(outcome);
      } catch (_error) { /* reporter owns its failures */ }
    }

    const extensionOf = (path) => (typeof ideStateUtils.fileExtensionOf === 'function' ? ideStateUtils.fileExtensionOf(path) : '');

    function kindOf(path) {
      const extension = extensionOf(path);
      if (MARKDOWN_EXTENSIONS.has(extension)) return 'markdown';
      if (HTML_EXTENSIONS.has(extension)) return 'html';
      // An outside-Workspace key has no readImage lane, so it never previews as an image.
      return IMAGE_EXTENSIONS.has(extension) && !isOutside(path) ? 'image' : '';
    }

    // Row 137: an outside-Workspace key (outside://<id>/<name>) previews by its name; other schemes never do.
    // Its pin is local to the stage: an outside key is never persisted as previewPath.
    let outsideTarget = '';
    const isOutside = (path) => typeof path === 'string' && path.startsWith('outside://');

    function isPreviewablePath(path) {
      return !!path && (isOutside(path) || !String(path).includes('://')) && kindOf(path) !== '';
    }

    // Handoff §C.3 precedence: explicit target > active editor file > none.
    function resolveDisplayPath() {
      const ide = getIde() || {};
      const explicit = outsideTarget || String(ide.previewPath || '');
      if (explicit && isPreviewablePath(explicit)) {
        return explicit;
      }
      const active = String(ide.activeTabPath || '');
      return isPreviewablePath(active) ? active : '';
    }

    function ensureMounted() {
      if (mounted || disposed) {
        return;
      }
      const hostEl = (getDom() || {}).idePreviewHost;
      if (!hostEl || !hostEl.ownerDocument) {
        return;
      }
      const documentRef = hostEl.ownerDocument;
      hostEl.replaceChildren();
      barEl = documentRef.createElement('div');
      barEl.className = 'ide-preview-stage-bar';
      bodyEl = documentRef.createElement('div');
      bodyEl.className = 'ide-preview-stage-body';
      hostEl.appendChild(barEl);
      hostEl.appendChild(bodyEl);
      htmlSurface = surfaceModule.createPreviewHtmlSurface({ getBodyEl: () => bodyEl, windowRef, frameUtils, assetsUtils, editorHost, getWorkspaceFsApi, getFileOperations, appendClientLog, maxPreviewBytes: MAX_PREVIEW_BYTES });
      bar = chrome.createBarController({ getBarEl: () => barEl, windowRef, ideStateUtils, escapeHtml, isWatchActive });
      onBarClick = (event) => {
        if (event.target?.closest?.('[data-preview-reload]')) reload();
      };
      barEl.addEventListener('click', onBarClick);
      bodyEl.addEventListener('click', onBarClick);
      mounted = true;
    }

    function disposeFrame() {
      htmlSurface?.disposeFrames();
      shown = { path: '', text: null };
    }

    // UTF-8 is at most 3 bytes per UTF-16 code unit and at least 1, so only text
    // between those bounds is encoded to measure it.
    function exceedsPreviewBytes(text) {
      if (text.length * 3 <= MAX_PREVIEW_BYTES) return false;
      return text.length > MAX_PREVIEW_BYTES || previewUtf8Encoder.encode(text).length > MAX_PREVIEW_BYTES;
    }

    function clearTimer(timer) {
      if (timer) windowRef.clearTimeout(timer);
      return null;
    }

    function cardActionLabel(stateKind) {
      if (stateKind === 'frame-failed' || stateKind === 'missing') {
        return jt('ide.previewStage.tryAgain', 'Try again');
      }
      return stateKind === 'navigated-away' ? jt('ide.previewStage.reload', 'Reload preview') : '';
    }

    // Bounded state card. Every non-render outcome routes here — nothing
    // unsupported/binary/oversized is ever injected into a renderer.
    function renderState(path, stateKind, message) {
      settleRenderReport(path, { render: 'failed', detail: stateKind });
      bar?.render(path, '', '', true);
      if (!bodyEl) {
        return;
      }
      disposeFrame();
      bodyEl.innerHTML = chrome.previewStateHtml({ stateKind, message, actionLabel: cardActionLabel(stateKind), escapeHtml });
    }

    // .mmd/.mermaid wraps as a mermaid fence so the SAME sanitize +
    // lazy-mermaid path renders both kinds.
    function buildMarkdownHtml(path, text) {
      const extension = extensionOf(path);
      const source = extension === 'mmd' || extension === 'mermaid'
        ? `\`\`\`mermaid\n${String(text || '')}\n\`\`\``
        : String(text || '');
      if (typeof markdownUtils.renderMarkdown !== 'function') {
        return '';
      }
      const options = extension === 'md' || extension === 'markdown'
        ? { frontmatter: 'metadata', inlinePaths: false } // nothing here opens a path
        : { inlinePaths: false };
      return markdownUtils.renderMarkdown(source, options) || '';
    }

    // One <img> from readImage; failures land the text path's bounded state cards.
    async function renderImage(path, token, requestSignature) {
      const read = await htmlSurface.readDataUrl(path);
      if (disposed || token !== renderToken) return abandonRequest(requestSignature);
      completeRequest(requestSignature);
      if (!read.ok) {
        const state = IMAGE_FAILURE_STATES[read.code] || 'missing';
        return renderState(path, state, STATE_COPY[state](path));
      }
      const version = read.version || read.dataUrl;
      if (shown.path === path && shown.text === version && renderReport?.path !== path) return bar.settle();
      disposeFrame();
      bar.render(path, '', '', true);
      const current = () => !disposed && token === renderToken;
      htmlSurface.mountImage(read.dataUrl, ideStateUtils.fileNameOf?.(path) || path, {
        onLoad: () => { if (current()) settleRenderReport(path, { render: 'loaded' }); },
        onError: () => {
          // A late error forgets the shown image, so an unchanged-version skip cannot keep it broken.
          if (shown.path === path && shown.text === version) shown = { path: '', text: null };
          if (!current()) return;
          settleRenderReport(path, { render: 'failed', detail: RENDER_DETAIL.frameFailed });
          renderState(path, 'frame-failed', jt('ide.previewStage.imageFailed', 'The image “{path}” could not be displayed — the file may be damaged.', { path }));
        },
      });
      shown = { path, text: version };
    }

    function signatureFor(path) {
      const buffered = editorHost?.hasDocument?.(path) === true;
      const operations = getFileOperations();
      let version;
      if (buffered) {
        version = editorHost.getAltVersionId?.(path) || 0;
      } else {
        if (diskRevisionPath !== path) {
          diskRevisionPath = path;
          diskRevision = 0;
        }
        version = operations?.getPreviewRequestSignature?.(path) || `disk-${diskRevision}`;
      }
      return `${kindOf(path)}::${path}::${version}`;
    }

    function abandonRequest(requestSignature) {
      if (pendingRequestSignature === requestSignature) pendingRequestSignature = '';
    }

    function completeRequest(requestSignature, renderedSignature = requestSignature) {
      abandonRequest(requestSignature);
      lastRequestedSignature = requestSignature;
      lastRenderedSignature = renderedSignature;
    }

    async function renderPath(path) {
      if (!mounted) return;
      if (renderReport && renderReport.path !== path) {
        settleRenderReport(renderReport.path, { render: 'cancelled' });
      }
      const token = ++renderToken;
      const requestSignature = path ? signatureFor(path) : 'empty';
      pendingRequestSignature = requestSignature;
      if (!path) {
        completeRequest(requestSignature);
        renderState('', 'empty', jt('ide.previewStage.selectFile', 'Select a Markdown, Mermaid, or HTML file to preview — right-click a file and choose "Open Preview", or open one in the editor.'));
        return;
      }
      const kind = kindOf(path);
      if (!kind) {
        completeRequest(requestSignature);
        renderState(path, 'unsupported', STATE_COPY.unsupported(path));
        return;
      }
      if (kind === 'image') return renderImage(path, token, requestSignature);
      const source = await htmlSurface.readSource(path);
      if (disposed || token !== renderToken) return abandonRequest(requestSignature);
      if (source.reason === 'stale') {
        abandonRequest(requestSignature);
        bar.settle();
        return;
      }
      if (!source.ok) {
        completeRequest(requestSignature);
        renderState(path, 'missing', STATE_COPY.missing(path));
        return;
      }
      const text = source.text;
      if (exceedsPreviewBytes(text)) {
        completeRequest(requestSignature);
        renderState(path, 'too-large', STATE_COPY['too-large'](path));
        return;
      }
      // The main-process decoder (services/versioned-workspace-file-encoding.js)
      // decodes non-UTF-8 bytes as a hex sample with editable:false instead of
      // throwing — that hex dump IS the binary case, but its bytes are
      // rendered as printable ASCII (`89 50 4e 47 ...`), so the \0 sniff below
      // never trips on it. editable===false is checked first as the real
      // binary signal; \0 stays as a belt-and-braces catch for any source
      // that reaches here with a literal embedded NUL.
      if (source.editable === false || text.includes('\0')) {
        completeRequest(requestSignature);
        appendClientLog('WARN', 'ide_preview_stage.binary_blocked', {
          kind,
          reason: source.editable === false ? 'non_utf8' : 'null_byte',
        });
        renderState(path, 'binary', jt('ide.previewStage.binary', '“{path}” looks like a binary or non-UTF-8 file and can’t be previewed.', { path }));
        return;
      }
      // Linked files are built in before the unchanged check, so editing one re-stages the page.
      const built = kind === 'html' ? await htmlSurface.build(path, text) : null;
      if (disposed || token !== renderToken) return abandonRequest(requestSignature);
      const content = built ? built.html : text;
      completeRequest(requestSignature, source.signature || requestSignature);
      // A pending workspace_present report always gets a fresh render.
      if (!bodyEl || (shown.path === path && shown.text === content && renderReport?.path !== path)) {
        bar.settle();
        return;
      }
      if (kind === 'markdown') {
        disposeFrame();
        bar.render(path, 'markdown', '', true);
        bodyEl.innerHTML = `<div class="ide-preview-content">${buildMarkdownHtml(path, text)}</div>`;
        htmlSurface.loadOutsideImages?.(bodyEl.firstElementChild, path);
        // The chat's lazy mermaid pass (single shared runtime).
        markdownUtils.renderInlineMermaidBlocks?.(bodyEl.firstElementChild, { isStreaming: false });
        shown = { path, text };
        settleRenderReport(path, { render: 'loaded' });
        return;
      }
      // kind === 'html': strict sandboxed iframe only; its onFailure lands the bounded state.
      bar.render(path, 'html', built.note, false, built.noteTitle);
      if (!frameUtils || typeof frameUtils.createHtmlArtifactFrame !== 'function') {
        renderState(path, 'unavailable', jt('ide.previewStage.frameUnavailable', 'The sandboxed HTML preview frame is unavailable in this build.'));
        return;
      }
      const externalResources = renderReport?.path === path ? htmlSurface.countExternalResources(content) : {};
      shown = { path, text: content };
      mountedToken = token;
      const isCurrent = () => !disposed && token === mountedToken;
      htmlSurface.mount(path, content, {
        onLinkBlocked: () => {
          if (isCurrent()) bar.showNote(jt('ide.previewStage.linkBlocked', 'Links don’t open in the preview'));
        },
        onNavigatedAway: () => {
          if (!isCurrent()) return;
          if (!bar.claimAutoReturn(path)) {
            renderState(path, 'navigated-away', jt('ide.previewStage.navigatedAway', '“{path}” tried to open another page, and the preview can only show this file.', { path }));
            return;
          }
          bar.showNote(jt('ide.previewStage.wentBack', 'The page tried to leave, so the preview went back'));
          reload();
        },
        onSuccess: () => {
          if (!isCurrent()) return;
          bar.markLive();
          settleRenderReport(path, { render: 'loaded', ...externalResources });
        },
        onFailure: (payload) => {
          if (!isCurrent()) return;
          const error = typeof payload?.error === 'string' ? payload.error.trim().slice(0, 200) : null;
          settleRenderReport(path, { render: 'failed', detail: error ?? RENDER_DETAIL.frameFailed, ...externalResources });
          // The frame's own error text names a broken artifact's defect; renderState
          // escapes it (attacker-influenced frame content).
          const detail = error ? ` (${error})` : '';
          renderState(path, 'frame-failed', jt('ide.previewStage.frameFailed', 'The preview for “{path}” stopped responding or failed to render{detail}. Its scripts may be busy, or the document may rely on external resources that sandboxed previews never load.', { path, detail }));
        },
      });
    }

    // Re-renders the resolved path past every "unchanged" skip (Reload button, navigation auto-return).
    function reload() {
      if (disposed) return;
      debounceTimer = clearTimer(debounceTimer);
      lastRequestedSignature = '';
      lastRenderedSignature = '';
      pendingRequestSignature = '';
      shown = { path: '', text: null };
      htmlSurface?.resetScroll();
      bar?.beginUpdating();
      renderPath(resolveDisplayPath());
    }

    // Explicit open (context menu, workspace_present): pin the target and
    // bring the Preview surface on stage. Returns the normalized target.
    // options.onRendered (workspace_present) receives the render outcome of
    // this open — { render: 'loaded'|'failed'|'replaced', detail?,
    // external_scripts?, external_stylesheets? } — and forces a fresh render
    // so the report describes the content on disk now, not a cached frame.
    function open(path, options = {}) {
      if (disposed) {
        return '';
      }
      outsideTarget = isOutside(path) ? path : '';
      const applied = outsideTarget || (typeof ideStateUtils.setPreviewPath === 'function'
        ? ideStateUtils.setPreviewPath(getIde(), path)
        : '');
      if (typeof options?.onRendered === 'function') {
        if (renderReport) {
          const { callback } = renderReport;
          renderReport = null;
          try { callback({ render: 'replaced' }); } catch (_error) { /* reporter owns its failures */ }
        }
        if (applied && isPreviewablePath(applied)) {
          renderReport = { path: applied, callback: options.onRendered };
          lastRequestedSignature = '';
        } else {
          try { options.onRendered({ render: 'failed', detail: RENDER_DETAIL.unsupported }); } catch (_error) { /* reporter owns its failures */ }
        }
      }
      schedulePersist();
      activateStage('preview');
      return applied;
    }

    // Preview button / palette / Ctrl+Shift+V: the focused editor's file (a split group's
    // wins); a CSS/JS file keeps the pin. On stage, the toolbar toggle returns to the editor.
    function openActiveFile({ toggle = false } = {}) {
      if (disposed) return '';
      if (toggle && isPreviewActive()) { activateStage('editor'); return ''; }
      const active = String(editorHost?.getFocusedPath?.() || (getIde() || {}).activeTabPath || '');
      if (isPreviewablePath(active)) return open(active);
      activateStage('preview');
      return resolveDisplayPath();
    }

    function refreshLiveCue() {
      if (!disposed) bar?.refresh();
    }

    // Called from the stage-surface controller's sync() on every renderIde.
    // Content re-renders only when the resolved target/version changed; a
    // hidden pass keeps the last DOM (keep-alive, like the map host).
    function sync(active) {
      if (disposed || active !== true) {
        return;
      }
      ensureMounted();
      if (!mounted) {
        return;
      }
      const path = resolveDisplayPath();
      const signature = path ? signatureFor(path) : 'empty';
      if ((signature === lastRequestedSignature && Boolean(lastRenderedSignature))
        || signature === pendingRequestSignature) {
        return;
      }
      renderPath(path);
    }

    const isPreviewActive = () => ideStateUtils.coerceStageSurface?.((getIde() || {}).activeStageSurface) === 'preview';

    function scheduleRender(path) {
      const delay = kindOf(path) === 'html' ? HTML_DEBOUNCE_MS : MARKDOWN_DEBOUNCE_MS;
      debounceTimer = clearTimer(debounceTimer);
      bar?.beginUpdating();
      debounceTimer = windowRef.setTimeout(() => {
        debounceTimer = null;
        if (!disposed) renderPath(resolveDisplayPath());
      }, delay);
    }

    // True for a file the displayed page was built from (linked CSS, JS, images).
    const isLinkedDependency = (path, target) => !!target && target !== path && kindOf(target) === 'html' && htmlSurface?.isDependency(path) === true;

    // Editor-buffer live updates (wired from the controller's onModelChange
    // choke point). Markdown keeps the W8 200ms debounce; HTML rebuilds on a
    // longer one so the handshake can settle. A linked file re-renders its page.
    function handleModelChange(path) {
      if (disposed || !path) return;
      const target = resolveDisplayPath();
      const dependency = isLinkedDependency(path, target);
      if (target !== path && !dependency) return;
      // On stage the debounce re-renders; hidden, the next sync() must not skip.
      if (isPreviewActive()) scheduleRender(target);
      else if (dependency) lastRequestedSignature = '';
    }

    function handleExternalChange(change) {
      const path = typeof ideStateUtils.normalizeIdeRelativePath === 'function'
        ? ideStateUtils.normalizeIdeRelativePath(change?.relPath)
        : String(change?.relPath || '');
      if (!path || disposed || editorHost?.hasDocument?.(path)) return;
      const target = resolveDisplayPath();
      if (isLinkedDependency(path, target)) {
        handleModelChange(path);
        return;
      }
      if (target !== path) return;
      if (diskRevisionPath !== path) {
        diskRevisionPath = path;
        diskRevision = 0;
      }
      diskRevision += 1;
      if (!isPreviewActive()) return;
      lastRequestedSignature = '';
      // An image rewritten in a burst (a capture loop) is read once per pause, not per write.
      if (kindOf(path) === 'image') return scheduleRender(path);
      bar?.beginUpdating();
      renderPath(path);
    }

    function handleWorkspaceRootCommitted() {
      if (renderReport) settleRenderReport(renderReport.path, { render: 'cancelled' });
      renderToken += 1;
      getFileOperations()?.cancelPreviewIntents?.();
      lastRenderedSignature = '';
      lastRequestedSignature = '';
      pendingRequestSignature = '';
      diskRevisionPath = '';
      diskRevision = 0;
      htmlSurface?.resetScroll();
      disposeFrame();
    }

    function dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      if (renderReport) settleRenderReport(renderReport.path, { render: 'cancelled' });
      renderToken += 1;
      getFileOperations()?.cancelPreviewIntents?.();
      debounceTimer = clearTimer(debounceTimer);
      bar?.dispose();
      barEl?.removeEventListener('click', onBarClick);
      bodyEl?.removeEventListener('click', onBarClick);
      disposeFrame();
      barEl = null;
      bodyEl = null;
      mounted = false;
    }

    return {
      dispose,
      handleExternalChange,
      handleModelChange,
      handleWorkspaceRootCommitted,
      open,
      openActiveFile,
      refreshLiveCue,
      reload,
      sync,
    };
  }

  return {
    HTML_EXTENSIONS,
    IMAGE_EXTENSIONS,
    MARKDOWN_EXTENSIONS,
    MAX_PREVIEW_BYTES,
    SUPPORTED_LABEL,
    createIdePreviewStage,
  };
});
