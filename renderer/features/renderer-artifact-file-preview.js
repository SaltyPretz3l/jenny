/* renderer/features/renderer-artifact-file-preview.js
 *
 * The chat rail's read-only FILE PREVIEW surface (`file_preview` rail mode).
 *
 * Shape mirrors renderer-code-review-rail.js (the other rail-mode owner):
 *   - `state.ui.filePreview` is renderer-local and never persisted (the prefs
 *     module already omits `mode` from saveArtifactReviewPreferences).
 *   - `renderRailContent(surface)` is called by the artifact manager's
 *     renderSplitDetail when mode === 'file_preview'.
 *   - click/keydown delegate off the STABLE #artifactReviewPanel container so
 *     it survives the Panel V2 innerHTML swap.
 *
 * Reads go through the EXISTING versioned workspaceFs bridge
 * (workspaceFs.readText / readImage). No new IPC channel, no preload change.
 * A target with a `projectId` is a file of another registered project (a chat link from the
 * primary chat): it reads through workspaceFs.readProjectText / readProjectImage, stays read-only
 * (this surface has no edit or save at all), and a missing folder is a failure card, never the
 * silent hand-back below.
 * Those calls never throw across the seam — they resolve
 * { ok:true, ... } or { ok:false, code, error_code, message } — so every
 * failure lands in a bounded in-panel state card instead of a crash, and the
 * two rootless codes (0001 / 0008) resolve FALSE so the caller's IDE ->
 * default-app -> toast ladder still runs.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-artifact-file-preview-render'), require('./renderer-artifact-file-preview-actions'),
      require('./renderer-artifact-file-preview-body'));
    return;
  }
  root.rendererArtifactFilePreview = factory(root.rendererArtifactFilePreviewRender, root.rendererArtifactFilePreviewActions,
    root.rendererArtifactFilePreviewBody);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (filePreviewRender, filePreviewActions, filePreviewBody) {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  function noop() {}

  const render = filePreviewRender || {};
  const MAX_FILE_PREVIEW_BYTES = render.MAX_FILE_PREVIEW_BYTES || 512000;
  const MAX_FILE_PREVIEW_LINES = render.MAX_FILE_PREVIEW_LINES || 2000;
  const isRenderableKind = filePreviewBody.isRenderableKind;

  function positiveInt(value) {
    const numeric = parseInt(value, 10);
    return Number.isFinite(numeric) && numeric >= 1 ? numeric : null;
  }

  const fallbackEscapeHtml = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  function createArtifactFilePreview(deps) {
    const d = deps || {};
    const state = d.state;
    if (!state || typeof state !== 'object') {
      throw new Error('renderer-artifact-file-preview: state dep is required');
    }
    const windowRef = d.windowRef || globalRef.window || globalRef;
    const escapeHtml = typeof d.escapeHtml === 'function' ? d.escapeHtml : fallbackEscapeHtml;
    const markdownUtils = d.markdownUtils || windowRef.markdownUtils || globalRef.markdownUtils || null;
    const codeHighlight = d.codeHighlight || windowRef.rendererCodeHighlight || globalRef.rendererCodeHighlight || null;
    const frameUtils = d.frameUtils || windowRef.rendererHtmlArtifactFrameUtils || globalRef.rendererHtmlArtifactFrameUtils || null;
    const pathOpenUtils = d.pathOpenUtils || windowRef.rendererChatPathOpen || globalRef.rendererChatPathOpen || null;
    const openArtifactRail = typeof d.openArtifactRail === 'function' ? d.openArtifactRail : noop;
    const renderArtifactReviewPanel = typeof d.renderArtifactReviewPanel === 'function' ? d.renderArtifactReviewPanel : noop;
    const syncArtifactReviewLayout = typeof d.syncArtifactReviewLayout === 'function' ? d.syncArtifactReviewLayout : noop;
    const appendClientLog = typeof d.appendClientLog === 'function' ? d.appendClientLog : noop;
    const getWorkspaceFsApi = typeof d.getWorkspaceFsApi === 'function'
      ? d.getWorkspaceFsApi
      : function defaultGetWorkspaceFsApi() {
        return (windowRef.jennyShell && windowRef.jennyShell.workspaceFs) || null;
      };
    const panelEl = (d.dom && d.dom.artifactReviewPanel)
      || windowRef?.document?.getElementById?.('artifactReviewPanel')
      || null;

    let disposed = false;
    let bound = false;
    // Monotonic guard (renderer-ide-preview-stage.js idiom): a slower earlier
    // read must never repaint over a newer target's result.
    let renderToken = 0;
    let frameHandle = null;
    let frameSignature = '';  // "<path>::<payload.signature>" of the LIVE frame
    let renderedFirst = null; // the first node of the body last written
    const body = filePreviewBody.createFilePreviewBody({ escapeHtml, markdownUtils, codeHighlight, panelEl });

    function disposeFrame() {
      try { frameHandle?.dispose?.(); } catch (_error) { /* already torn down */ }
      frameHandle = null;
      frameSignature = '';
    }

    // The panel's Open-in-IDE affordance re-enters the SAME cancelable
    // `ide:open-file-at-line` seam the chat timeline uses, marked preferIde so
    // renderer-chat-path-open routes it straight to the IDE instead of
    // bouncing back into this panel. Unclaimed (IDE wiring absent) degrades to
    // the OS default app, matching the chat fallback ladder.
    function defaultOpenInIde(path, line, column, projectId) {
      try {
        if (typeof windowRef.CustomEvent === 'function' && typeof windowRef.dispatchEvent === 'function') {
          const event = new windowRef.CustomEvent('ide:open-file-at-line', {
            detail: projectId ? { projectId, path, line, column, preferIde: true } : { path, line, column, preferIde: true },
            bubbles: true,
            cancelable: true,
          });
          if (windowRef.dispatchEvent(event) === false) return true;
        }
      } catch (_error) {
        /* fall through to the default-app degradation */
      }
      if (projectId) return false; // a project-relative path must never reach the OS default app
      const api = getWorkspaceFsApi();
      if (api && typeof api.openInDefaultApp === 'function') {
        Promise.resolve(api.openInDefaultApp({ path })).catch(() => {});
        return true;
      }
      return false;
    }

    const openInIde = typeof d.openInIde === 'function' ? d.openInIde : defaultOpenInIde;
    // Text actions (copy, Ask Jenny, find) live in their own module, built on first use.
    let actions = null;
    const getActions = () => actions || (actions = filePreviewActions?.createFilePreviewActions({
      windowRef, appendClientLog, showToast: d.showToastMessage,
      openInIde: (slot, line) => openInIde(slot.path, line, null, slot.projectId), reload: () => openFilePreviewTarget(getFilePreviewTarget()),
    }));

    function isOpenableRelPath(value) {
      if (pathOpenUtils && typeof pathOpenUtils.isOpenableRelPath === 'function') {
        return pathOpenUtils.isOpenableRelPath(value) === true;
      }
      // Conservative local parity guard when the chat module has not loaded.
      const path = String(value || '');
      if (!path || path.length > 512) return false;
      for (let index = 0; index < path.length; index += 1) {
        const code = path.charCodeAt(index);
        if (code <= 0x20 || code === 0x7f) return false;
      }
      if (path.charAt(0) === '/' || /^[a-zA-Z]:/.test(path)) return false;
      return path.split('/').indexOf('..') === -1;
    }

    function ensureSlot() {
      if (!state.ui || typeof state.ui !== 'object') state.ui = {};
      if (!state.ui.filePreview || typeof state.ui.filePreview !== 'object') {
        state.ui.filePreview = {
          path: '', projectId: '', display: '', line: null, column: null, status: 'idle', error: null, payload: null, view: 'read',
          frameFailed: false, renderBlocked: '', bodyCache: null, syntaxTokens: null,
        };
      }
      return state.ui.filePreview;
    }

    function isFilePreviewMode() {
      return String(state.ui?.artifactReview?.mode || '') === 'file_preview';
    }

    function resolveLanguageId(path) {
      if (codeHighlight && typeof codeHighlight.getLanguageId === 'function') {
        return String(codeHighlight.getLanguageId(path) || '');
      }
      return String(render.fileExtensionOf ? render.fileExtensionOf(path) : '');
    }

    // A project read carries no root id or generation: its signature is the project and file version.
    function buildTextPayload(result, path, line, projectId) {
      if (typeof result.content !== 'string'
        || (!projectId && (typeof result.rootId !== 'string' || !result.rootId
          || !Number.isSafeInteger(result.generation)
          || typeof result.fileVersion !== 'string' || !result.fileVersion))) {
        return null;
      }
      const text = result.content;
      const windowed = render.sliceCodeWindow(text.split(/\r\n|\r|\n/), line, MAX_FILE_PREVIEW_LINES);
      return {
        kind: render.resolveFilePreviewKind(path),
        text,
        lines: windowed.lines,
        startLine: windowed.startLine,
        truncated: windowed.truncated === true || result.truncated === true,
        byteTruncated: result.truncated === true,
        totalLines: windowed.totalLines,
        // For the panel footer: the reader's file size (whole even when the read
        // was cut short), else measured once here, never per repaint.
        byteSize: Number.isFinite(result.size) ? result.size
          : (typeof TextEncoder === 'function' ? new TextEncoder().encode(text).length : text.length),
        languageId: resolveLanguageId(path),
        signature: projectId ? `project:${projectId}:${result.fileVersion || result.size}` : `${result.rootId}:${result.generation}:${result.fileVersion}`,
      };
    }

    function buildImagePayload(result, path, projectId) {
      const mime = String(result.mime || '') || String(render.imageMimeForPath?.(path) || '');
      if (typeof result.base64 !== 'string' || !result.base64 || !mime
        || (!projectId && (typeof result.rootId !== 'string' || !result.rootId
          || !Number.isSafeInteger(result.generation)))) {
        return null;
      }
      return { kind: 'image', mime, base64: result.base64, truncated: false, totalLines: 0, byteSize: Number.isFinite(result.size) ? result.size : Math.floor(result.base64.length * 3 / 4) };
    }

    function setFailure(slot, failure) {
      slot.status = 'error';
      slot.error = failure;
      slot.payload = null;
    }

    function reset() {
      renderToken += 1;
      disposeFrame();
      const slot = ensureSlot();
      slot.path = '';
      slot.projectId = '';
      slot.display = '';
      slot.line = null;
      slot.column = null;
      slot.status = 'idle';
      slot.error = null;
      slot.payload = null;
      slot.view = 'read';
      slot.frameFailed = false;
      slot.renderBlocked = '';
      slot.bodyCache = null;
      slot.syntaxTokens = null;
    }

    // Hand the rail back to artifact mode: used when this controller cannot
    // own the target after all (rootless / root transitioning) so the caller's
    // IDE fallback runs against a rail that is not showing a dead preview.
    function resetToArtifactMode() {
      const wasPreview = isFilePreviewMode();
      reset();
      if (wasPreview && state.ui?.artifactReview && typeof state.ui.artifactReview === 'object') {
        state.ui.artifactReview.mode = 'artifact';
        syncArtifactReviewLayout();
      }
      renderArtifactReviewPanel();
    }

    function handleWorkspaceRootCommitted() {
      if (disposed || ensureSlot().projectId) return; // a project file's bytes do not belong to the Workspace root
      resetToArtifactMode();
    }

    async function readTarget(api, kind, path, projectId) {
      try {
        if (projectId) {
          // A bridge without the project reads (hosted browser mode) fails soft into a card.
          if (typeof api?.[kind === 'image' ? 'readProjectImage' : 'readProjectText'] !== 'function') {
            return { ok: false, code: 'bridge_unavailable', message: '' };
          }
          return kind === 'image'
            ? await api.readProjectImage({ projectId, path })
            : await api.readProjectText({ projectId, path, intent: 'preview', maxBytes: MAX_FILE_PREVIEW_BYTES });
        }
        if (kind === 'image') {
          return await api.readImage({ path });
        }
        return await api.readText({ path, intent: 'preview', maxBytes: MAX_FILE_PREVIEW_BYTES });
      } catch (error) {
        // The bridge contract is non-throwing; a throw here means the seam
        // itself failed (preload torn down mid-call).
        return { ok: false, code: 'bridge_unavailable', message: String(error?.message || error || '') };
      }
    }

    async function openFilePreviewTarget(target) {
      if (disposed) return false;
      const path = render.normalizePreviewPath
        ? render.normalizePreviewPath(target?.path)
        : String(target?.path || '').trim().replace(/\\/g, '/');
      if (!path || !isOpenableRelPath(path)) return false;
      // A present projectId must be a non-empty string: never fall back to reading the Workspace.
      const rawProject = target?.projectId;
      const projectId = typeof rawProject === 'string' ? rawProject.trim() : '';
      if (rawProject != null && !projectId) return false;
      const kind = render.resolveFilePreviewKind(path);
      const api = getWorkspaceFsApi();
      const reader = kind === 'image' ? api?.readImage : api?.readText;
      if (!projectId && typeof reader !== 'function') return false;

      const token = ++renderToken;
      disposeFrame();
      const line = positiveInt(target?.line);
      const column = positiveInt(target?.column);
      const slot = ensureSlot();
      slot.path = path;
      slot.projectId = projectId;
      slot.display = projectId && typeof target.display === 'string' ? target.display.slice(0, 1024) : '';
      slot.line = line;
      slot.column = column;
      slot.status = 'loading';
      slot.error = null;
      slot.payload = null;
      slot.view = isRenderableKind(kind) && !line ? 'read' : 'code';
      slot.frameFailed = false;
      slot.renderBlocked = '';
      slot.syntaxTokens = null;
      // Synchronous so the loading card paints in the same frame as the click.
      openArtifactRail('file_preview');
      renderArtifactReviewPanel();

      const result = await readTarget(api, kind, path, projectId);
      if (disposed || token !== renderToken) return true;

      if (!result || result.ok !== true) {
        let failure = render.describeFilePreviewFailure(result);
        if (projectId && failure.stateKind === 'root-missing') {
          failure = { stateKind: 'root-missing', message: jt('projects.application.folderMissing', 'The project folder is missing. Locate it first.'), retryInIde: false };
        }
        // Codes only — never the raw path (redaction contract).
        appendClientLog('WARN', 'artifact_file_preview.read_failed', {
          code: String((result && (result.error_code || result.code)) || 'unknown'),
          kind,
          state: failure.stateKind,
        });
        if (!projectId && (failure.stateKind === 'root-missing' || failure.stateKind === 'root-transitioning')) {
          resetToArtifactMode();
          return false;
        }
        setFailure(slot, failure);
        renderArtifactReviewPanel();
        return true;
      }

      // intent:'preview' decodes non-UTF-8 bytes as a hex sample with
      // editable:false instead of an error result — that IS the binary case,
      // and rendering the hex dump as code would defeat the bounded card.
      if (kind !== 'image' && result.editable === false) {
        appendClientLog('WARN', 'artifact_file_preview.read_failed', { code: 'binary_preview', kind, state: 'binary' });
        setFailure(slot, render.describeFilePreviewFailure({ ok: false, error_code: 'CMP-WORKSPACEFS-0013' }));
        renderArtifactReviewPanel();
        return true;
      }

      const payload = kind === 'image'
        ? buildImagePayload(result, path, projectId)
        : buildTextPayload(result, path, line, projectId);
      if (!payload) {
        appendClientLog('WARN', 'artifact_file_preview.read_failed', { code: 'invalid_payload', kind, state: 'failed' });
        setFailure(slot, render.describeFilePreviewFailure(null));
        renderArtifactReviewPanel();
        return true;
      }
      if (payload.kind === 'html' && payload.truncated === true) {
        // Truncated HTML has unclosed tags and must never render; the existing
        // truncation note + code view show instead, toggle disabled.
        slot.view = 'code';
        slot.renderBlocked = 'truncated';
      }
      slot.status = 'ready';
      slot.error = null;
      slot.payload = payload;
      renderArtifactReviewPanel();
      return true;
    }

    function getFilePreviewTarget() {
      const slot = ensureSlot();
      if (!slot.path) return null;
      return slot.projectId
        ? Object.assign({ path: slot.path, line: slot.line, column: slot.column, projectId: slot.projectId }, slot.display ? { display: slot.display } : {})
        : { path: slot.path, line: slot.line, column: slot.column };
    }

    function writeDetailTitle(surface) {
      const liveTitle = surface?.root?.querySelector?.('#artifactReviewDetailTitle') || surface?.detailTitle || null;
      // The V3 header titles a file preview by its file (renderer-artifact-panel-v2-render.js);
      // blanking it here would only make that pass rebuild it.
      if (!liveTitle || liveTitle.closest?.('.artifact-panel-v3')) return;
      const textNode = liveTitle.querySelector?.('.artifact-panel-title-text') || liveTitle;
      textNode.textContent = '';
    }

    function hydrate(host, slot) {
      if (slot.status !== 'ready' || !slot.payload) return;
      if (slot.payload.kind === 'html' && slot.view !== 'code') {
        mountHtmlFrame(host, slot);
        return;
      }
      if (slot.payload.kind === 'markdown' && slot.view !== 'code') {
        markdownUtils?.renderInlineMermaidBlocks?.(host.querySelector('.artifact-file-preview-doc'), { isStreaming: false });
        return;
      }
      if (slot.payload.kind !== 'image') {
        body.decorateCode(host, slot);
      }
    }

    function mountHtmlFrame(host, slot) {
      const frameHost = host.querySelector('[data-file-preview-frame-host]');
      if (!frameHost) return;
      if (!frameUtils || typeof frameUtils.createHtmlArtifactFrame !== 'function') {
        failFrame(slot, jt('artifacts.filePreview.frameUnavailable', 'The sandboxed HTML preview frame is unavailable in this build.'));
        return;
      }
      const token = renderToken;
      frameHandle = frameUtils.createHtmlArtifactFrame(frameHost, slot.payload.text, {
        requestKey: slot.path,
        sizing: 'fill',
        onFailure: (payload) => {
          if (disposed || token !== renderToken) return;
          failFrame(slot, payload?.error);
        },
      });
    }

    function failFrame(slot, errorText) {
      slot.frameFailed = true;
      // Codes/messages only, never the path (redaction contract); the error
      // text is attacker-influenced frame content, so cap it and keep it log-only.
      appendClientLog('WARN', 'artifact_file_preview.frame_failed', {
        kind: 'html',
        message: String(errorText || '').slice(0, 200),
      });
      slot.view = 'code';
      disposeFrame();
      renderArtifactReviewPanel();
    }

    function liveFrameSignature(slot) {
      return slot.status === 'ready' && slot.payload?.kind === 'html'
        && slot.view !== 'code' && slot.frameFailed !== true && !slot.renderBlocked
        ? `${slot.path}::${slot.payload.signature || ''}`
        : '';
    }

    function renderRailContent(surface) {
      if (!surface) return;
      // The shared rail reset hides every artifact-mode affordance and blanks the header fields;
      // the title is left to writeDetailTitle, which keeps the V3 header's file name.
      const prepare = (globalThis.rendererChatRightStack || (typeof require === 'function' ? require('../chat/renderer-chat-right-stack') : null))?.prepareRailPreviewSurface;
      prepare?.(Object.assign({}, surface, { detailTitle: null }));
      writeDetailTitle(surface);
      const host = surface.previewContent;
      if (!host) return;
      const slot = ensureSlot();
      const nextSignature = liveFrameSignature(slot);
      if (nextSignature
        && nextSignature === frameSignature
        && host.querySelector('[data-file-preview-frame-host] iframe')) {
        // Hold the live frame: renderRailContent re-runs on every renderAll() pass.
        // Rebuilding the iframe per repaint starves its async postMessage handshake
        // and degrades a healthy document to "failed" from churn alone.
        return;
      }
      // Hold an unchanged body too: a rebuild per repaint dropped the reader's scroll,
      // selection and open find field whenever anything else re-rendered (a streaming reply).
      const next = body.bodyFor(slot);
      if (!nextSignature && next.unchanged && renderedFirst && host.firstElementChild === renderedFirst) return;
      disposeFrame();
      host.innerHTML = next.html;
      renderedFirst = host.firstElementChild;
      markdownUtils?.pruneDetachedMermaidObservations?.();
      frameSignature = nextSignature;
      hydrate(host, slot);
      getActions()?.hydrate(host, slot);
      body.scrollToCitedRow(host);
    }

    function setView(nextView) {
      const slot = ensureSlot();
      const normalized = nextView === 'code' ? 'code' : 'read';
      if (slot.view === normalized) return;
      const toggleSelector = '[data-inv-segmented="file-preview-view"]';
      const hadFocus = Boolean(panelEl?.ownerDocument?.activeElement?.closest?.(toggleSelector));
      slot.view = normalized;
      disposeFrame();
      renderArtifactReviewPanel();
      // The toggle lives in the bar the re-render replaced: keep the keyboard
      // on it so arrow keys keep working.
      if (hadFocus) panelEl?.querySelector?.(toggleSelector + ' [aria-checked="true"]')?.focus?.({ preventScroll: true });
    }

    function handleRailClick(event) {
      if (disposed || !isFilePreviewMode()) return;
      const target = event?.target;
      if (!target || typeof target.closest !== 'function') return;
      if (target.closest('[data-artifact-panel-v2-copy]')) return void getActions()?.copyContents(ensureSlot());
      const retryButton = target.closest('[data-file-preview-retry]');
      if (retryButton) {
        event.preventDefault?.();
        const current = getFilePreviewTarget();
        if (current) openFilePreviewTarget(current).catch(() => {});
        return;
      }
      const ideButton = target.closest('[data-file-preview-open-ide]');
      if (ideButton) {
        event.preventDefault?.();
        const current = getFilePreviewTarget();
        if (!current) return;
        try {
          openInIde(current.path, current.line, current.column, current.projectId);
        } catch (error) {
          appendClientLog('WARN', 'artifact_file_preview.open_in_ide_failed', {
            message: String(error?.message || error || ''),
          });
        }
      }
    }

    function handleRailKeydown(event) {
      if (disposed || !isFilePreviewMode()) return;
      const key = String(event?.key || '');
      if (key !== 'Enter' && key !== ' ') return;
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      if (!target.closest('[data-file-preview-retry], [data-file-preview-open-ide]')) return;
      handleRailClick(event);
    }

    // Preview / Code is an inventory segmented control: its own delegated
    // handlers (renderer/inventory/index.js) turn a click or arrow key into
    // this event.
    function handleViewChange(event) {
      if (disposed || !isFilePreviewMode() || event?.detail?.id !== 'file-preview-view') return;
      setView(event.detail.value);
    }

    function bind() {
      if (bound || !panelEl || typeof panelEl.addEventListener !== 'function') return;
      bound = true;
      panelEl.addEventListener('click', handleRailClick);
      panelEl.addEventListener('keydown', handleRailKeydown);
      panelEl.addEventListener('inv-segmented-change', handleViewChange);
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      renderToken += 1;
      disposeFrame();
      markdownUtils?.pruneDetachedMermaidObservations?.();
      actions?.dispose();
      if (bound && panelEl && typeof panelEl.removeEventListener === 'function') {
        panelEl.removeEventListener('click', handleRailClick);
        panelEl.removeEventListener('keydown', handleRailKeydown);
        panelEl.removeEventListener('inv-segmented-change', handleViewChange);
      }
      bound = false;
    }

    return {
      bind,
      dispose,
      openFilePreviewTarget,
      renderRailContent,
      handleRailClick,
      handleRailKeydown,
      getFilePreviewTarget,
      handleWorkspaceRootCommitted,
      reset,
    };
  }

  return { createArtifactFilePreview };
});
