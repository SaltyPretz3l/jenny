(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererArtifactsSurfaceController = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  function resolveRendererModule(globalName, modulePath) {
    if (typeof globalThis !== 'undefined' && globalThis[globalName]) {
      return globalThis[globalName];
    }
    if (typeof require === 'function') {
      try { return require(modulePath); } catch (_error) { /* not available */ }
    }
    return null;
  }
  const rendererRegistryModule = resolveRendererModule('rendererArtifactsRendererRegistry', './renderer-artifacts-renderer-registry');
  const mermaidKindModule = resolveRendererModule('rendererArtifactsRenderMermaid', './renderer-artifacts-render-mermaid');
  const markdownKindModule = resolveRendererModule('rendererArtifactsRenderMarkdown', './renderer-artifacts-render-markdown');
  const codeKindModule = resolveRendererModule('rendererArtifactsRenderCode', './renderer-artifacts-render-code');
  const imageKindModule = resolveRendererModule('rendererArtifactsRenderImage', './renderer-artifacts-render-image');
  const textKindModule = resolveRendererModule('rendererArtifactsRenderText', './renderer-artifacts-render-text');
  const webKindModule = resolveRendererModule('rendererArtifactsRenderWeb', './renderer-artifacts-render-web');
  const chartKindModule = resolveRendererModule('rendererArtifactsRenderChart', './renderer-artifacts-render-chart');
  const operationTargetModule = resolveRendererModule('rendererArtifactOperationTarget', './renderer-artifact-operation-target');
  const draftStoreModule = resolveRendererModule('rendererArtifactDraftStore', './renderer-artifact-draft-store');
  const asyncOpsModule = resolveRendererModule('rendererArtifactAsyncOps', './renderer-artifact-async-ops');
  const documentNavModule = resolveRendererModule('rendererArtifactsSurfaceControllerDocumentNav', './renderer-artifacts-surface-controller-document-nav');
  const imagesModule = resolveRendererModule('rendererArtifactsSurfaceControllerImages', './renderer-artifacts-surface-controller-images');
  const detailModule = resolveRendererModule('rendererArtifactsSurfaceControllerDetail', './renderer-artifacts-surface-controller-detail');

  function createArtifactSurfaceController(deps = {}) {
    const noop = () => {};
    const {
      state: inputState,
      surfaces = {},
      artifactReviewScrollContainer = null,
      artifactRender = {},
      renderMermaidPreviewIntoHost = () => false,
      escapeHtml = (value) => String(value ?? ''),
      appendClientLog = null,
      showToastMessage = null,
      toErrorMessage = null,
      getSelectedArtifact = () => null,
      getArtifactByTarget = null,
      getArtifactReviewState = () => ({}),
      normalizeArtifactReviewMode = (value) => (String(value || '').trim().toLowerCase() === 'code_review' ? 'code_review' : 'artifact'),
      renderCodeReviewSurface = null,
      renderArtifactsPanel = noop,
      renderArtifactReviewPanel = noop,
      // The panel exposes a cheap per-keystroke dirty/save patch.
      panelV2 = null,
      invalidateSessionArtifacts = noop,
      clearSelection = noop,
      isGeneratedFile = (artifact) => artifact?.artifactType === 'generated_file',
      isImageArtifact = (artifact) => artifact?.artifactType === 'image',
      isMarkdownGeneratedArtifact = () => false,
      isMermaidGeneratedArtifact = () => false,
      isHtmlGeneratedArtifact = () => false,
      isSvgGeneratedArtifact = () => false,
      isChartGeneratedArtifact = () => false,
      extractMermaidSourceFromToolArtifact = () => '',
      prettyPrintJson = (text) => String(text || ''),
      formatArtifactTimestamp = (value) => String(value || ''),
      formatArtifactStatus = (value) => String(value || ''),
      formatLanguageLabel = (value) => String(value || ''),
    } = deps || {};
    const state = inputState && typeof inputState === 'object' ? inputState : { artifacts: {} };
    if (!state.artifacts || typeof state.artifacts !== 'object') state.artifacts = {};
    const artifactOperationTarget = operationTargetModule.createArtifactOperationTarget({ state });
    const artifactDraftStore = draftStoreModule.createArtifactDraftStore();
    const editorState = {
      full: { editor: null, dispose: null },
      split: { editor: null, dispose: null },
    };
    const documentViewModeBySurface = { full: 'read', split: 'read' };

    const renderDetailMeta = (items, stacked) => (artifactRender.renderDetailMeta || (() => ''))(items, stacked, escapeHtml);
    const renderProvenanceTimeline = (target, artifact) => (artifactRender.renderProvenanceTimeline || (() => {}))(target, artifact, {
      escapeHtml,
      formatArtifactTimestamp,
      isGeneratedFile,
      isImageArtifact,
      formatLanguageLabel,
    });
    const setDetailNote = (surface, text, isError) => (artifactRender.setDetailNote || (() => {}))(surface, text, isError);
    const renderMermaidGeneratedArtifact = (surface, artifact, file, editable) => (artifactRender.renderMermaidGeneratedArtifact || (() => {}))(surface, artifact, file, editable, {
      state,
      escapeHtml,
      ensureEditor,
      getPreferredEditorValue,
      renderMermaidPreviewIntoHost,
      setDetailNote,
    });
    const buildMarkdownArtifactDocumentHtml = (input) => (artifactRender.buildMarkdownArtifactDocumentHtml || (() => ''))(input, {
      escapeHtml,
      renderMarkdown: typeof window !== 'undefined' ? window.markdownUtils?.renderMarkdown : null,
      onRenderError: (error) => {
        appendClientLog?.('WARN', 'artifacts.markdown_render_failed', {
          message: String(error?.message || error || 'Markdown render failed.'),
        });
      },
    });
    const decorateMarkdownArtifactDocument = (container) => (artifactRender.decorateMarkdownArtifactDocument || (() => {}))(container, {
      documentRef: typeof document !== 'undefined' ? document : null,
    });
    const readArtifactDocumentCodeBlockText = (button) => (artifactRender.readArtifactDocumentCodeBlockText || (() => ''))(button);
    const buildMarkdownArtifactDocumentSignature = (input) => {
      if (typeof artifactRender.buildMarkdownArtifactDocumentSignature === 'function') {
        return artifactRender.buildMarkdownArtifactDocumentSignature(input);
      }
      return JSON.stringify(input || {});
    };
    const setArtifactDocumentActiveOutlineItem = (documentNode, activeId) => {
      if (typeof artifactRender.setActiveOutlineItem === 'function') {
        artifactRender.setActiveOutlineItem(documentNode, activeId);
      }
    };
    function getArtifactDocumentRevision() {
      const value = Number(state.artifacts.artifactDocumentRevision);
      return Number.isFinite(value) && value >= 0 ? value : 0;
    }
    function bumpArtifactDocumentRevision() {
      const nextRevision = getArtifactDocumentRevision() + 1;
      state.artifacts.artifactDocumentRevision = nextRevision;
      return nextRevision;
    }
    function resetLoadedState() {
      state.artifacts.loadedArtifactId = '';
      state.artifacts.loadState = 'idle';
      state.artifacts.loadedArtifactContent = '';
      state.artifacts.dirtyContent = '';
      bumpArtifactDocumentRevision();
      state.artifacts.lastError = '';
      state.artifacts.mermaidViewMode = 'preview';
      state.artifacts.viewModeByKind = {};
      documentViewModeBySurface.full = 'read';
      documentViewModeBySurface.split = 'read';
    }
    // Keystrokes patch only save/dirty chrome. Defer preview and metadata work
    // until typing pauses, then render through the current rail-mode owner.
    const PREVIEW_REFRESH_DEBOUNCE_MS = 220;
    let previewRefreshTimer = null;
    function cancelScheduledPreviewRefresh() {
      if (previewRefreshTimer) {
        clearTimeout(previewRefreshTimer);
        previewRefreshTimer = null;
      }
    }
    function computeArtifactDirtyChrome(artifact) {
      const isGenerated = isGeneratedFile(artifact);
      const file = artifact?.generatedFile || null;
      const editable = isGenerated && file?.editable === true && artifact?.status !== 'missing';
      const dirty = isGenerated
        && state.artifacts.loadedArtifactId === file?.artifactId
        && state.artifacts.dirtyContent !== state.artifacts.loadedArtifactContent;
      return { isGenerated, editable, dirty };
    }
    function patchArtifactDirtyChrome(surface, chrome) {
      if (!surface) return;
      const { isGenerated, editable, dirty } = chrome;
      if (surface.dirtyBadge) surface.dirtyBadge.classList.toggle('hidden', !dirty);
      if (surface.saveButton) surface.saveButton.disabled = !editable || !dirty || state.artifacts.loading || state.artifacts.savePending;
      if (surface.revertButton) surface.revertButton.disabled = !isGenerated || state.artifacts.loading || state.artifacts.savePending || (!dirty && !state.artifacts.lastError);
    }
    function patchDirtyStateInPlace() {
      const artifact = getSelectedArtifact();
      const chrome = computeArtifactDirtyChrome(artifact);
      patchArtifactDirtyChrome(surfaces.full, chrome);
      patchArtifactDirtyChrome(surfaces.split, chrome);
      panelV2?.patchDirtyState?.(artifact);
    }
    function schedulePreviewRefresh() {
      cancelScheduledPreviewRefresh();
      previewRefreshTimer = setTimeout(() => {
        previewRefreshTimer = null;
        renderArtifactReviewPanel();
      }, PREVIEW_REFRESH_DEBOUNCE_MS);
    }
    function getEditorState(key = 'full') { return editorState[String(key || 'full').trim()] || editorState.full; }
    function getEditorSurface(key = 'full') { return surfaces[String(key || 'full').trim()] || surfaces.full; }
    function getExistingEditor(key = 'full') { return getEditorState(key).editor || null; }
    function ensureEditor(key = 'full') {
      const slot = getEditorState(key);
      if (slot.editor) return slot.editor;
      const surface = getEditorSurface(key);
      if (!surface) return null; // W1-5: the 'full' (studio) surface is null now
      slot.editor = window.rendererMonacoEditorUtils?.createArtifactEditor?.({
        host: surface.editorHost,
        fallbackTextarea: surface.editorFallback,
        log: appendClientLog,
      }) || null;
      if (slot.editor && !slot.dispose) {
        slot.dispose = slot.editor.onDidChange((value) => {
          if (!isGeneratedFile(getSelectedArtifact())) return;
          const nextValue = String(value || '');
          if (state.artifacts.dirtyContent === nextValue) return;
          state.artifacts.dirtyContent = nextValue;
          bumpArtifactDocumentRevision();
          patchDirtyStateInPlace();
          schedulePreviewRefresh();
        });
      }
      return slot.editor;
    }
    function disposeEditors() {
      for (const slot of Object.values(editorState)) {
        try { slot.dispose?.(); } catch (_) { /* ignore */ }
        slot.dispose = null;
        slot.editor?.dispose?.();
        slot.editor = null;
      }
    }
    function getPreferredEditorValue() {
      return state.artifacts.dirtyContent || '';
    }
    function normalizeArtifactDocumentViewMode(nextMode) {
      return String(nextMode || '').trim().toLowerCase() === 'source' ? 'source' : 'read';
    }
    function getArtifactDocumentViewMode(surfaceKey) {
      const key = String(surfaceKey || 'full').trim() === 'split' ? 'split' : 'full';
      return normalizeArtifactDocumentViewMode(documentViewModeBySurface[key]);
    }
    function setArtifactDocumentViewMode(surfaceKey, nextMode) {
      const artifact = getSelectedArtifact();
      if (!isMarkdownGeneratedArtifact(artifact)) return;
      const key = String(surfaceKey || 'full').trim() === 'split' ? 'split' : 'full';
      const normalized = normalizeArtifactDocumentViewMode(nextMode);
      if (documentViewModeBySurface[key] === normalized) return;
      documentViewModeBySurface[key] = normalized;
      renderArtifactsPanel();
      renderArtifactReviewPanel();
    }
    function escapeSelectorValue(value) {
      if (typeof window !== 'undefined' && window.CSS?.escape) return window.CSS.escape(String(value || ''));
      return String(value || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    }
    const {
      getArtifactDocumentNode,
      updateArtifactDocumentProgress,
      handleArtifactDocumentAction,
      handleArtifactDocumentKeydown,
      handleArtifactDocumentScroll,
    } = documentNavModule.createArtifactDocumentNav({
      surfaces,
      artifactReviewScrollContainer,
      getEditorSurface,
      setArtifactDocumentActiveOutlineItem,
    });
    function formatError(error, fallback) {
      return typeof toErrorMessage === 'function'
        ? toErrorMessage(error)
        : String(error?.message || error || fallback || jt('common.unknownError', 'Unknown error.'));
    }
    const {
      toFileAssetUrl,
      isGeneratedImageArtifactReadRequired,
      resolveImagePreviewUrl,
      clearImageArtifactDataForSession,
      loadGeneratedImageArtifactAsset,
      handleImagePreviewError,
      resetImageArtifactState,
      pruneImageArtifactDataForSessions,
      isImageArtifactLoading,
      hasImageArtifactLoadFailed,
      forgetImageArtifactFailure,
    } = imagesModule.createArtifactImageStore({
      state,
      artifactOperationTarget,
      isImageArtifact,
      renderArtifactsPanel,
      renderArtifactReviewPanel,
      formatError,
    });
    // Async file operations own target fencing; image loading stays local.
    const artifactAsyncOps = asyncOpsModule.createArtifactAsyncOps({
      state,
      surfaces,
      artifactOperationTarget,
      draftStore: artifactDraftStore,
      getSelectedArtifact,
      getArtifactByTarget,
      isGeneratedFile,
      isMermaidGeneratedArtifact,
      ensureEditor,
      getExistingEditor,
      getPreferredEditorValue,
      resetLoadedState,
      bumpArtifactDocumentRevision,
      renderArtifactsPanel,
      renderArtifactReviewPanel,
      invalidateSessionArtifacts,
      clearSelectionUi: clearSelection,
      showToastMessage,
      toErrorMessage,
    });
    const {
      stashDirtyArtifactIfNeeded,
      loadGeneratedArtifactContent,
      saveSelectedArtifact,
      revertSelectedArtifact,
      revealSelectedArtifact,
      openSelectedArtifactExternal,
      deleteSelectedArtifact,
    } = artifactAsyncOps;

    function preloadSelectedArtifact(artifact, eventName) {
      if (isGeneratedFile(artifact)) {
        const fileId = String(artifact?.generatedFile?.artifactId || '').trim();
        if (!fileId || state.artifacts.loadedArtifactId === fileId || state.artifacts.loading === true || state.artifacts.loadState === 'error') {
          return;
        }
        loadGeneratedArtifactContent(artifact).catch((error) => appendClientLog('WARN', eventName || 'artifacts.autoload_failed', {
          message: String(error?.message || error || ''),
          artifactId: artifact.id,
        }));
      } else if (isGeneratedImageArtifactReadRequired(artifact)) {
        loadGeneratedImageArtifactAsset(artifact).catch((error) => appendClientLog('WARN', eventName || 'artifacts.image_autoload_failed', {
          message: String(error?.message || error || ''),
          artifactId: artifact.id,
        }));
      }
    }

    async function writeArtifactTextToClipboard(text, successMessage) {
      if (text == null) return;
      try {
        const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null;
        if (!clipboard?.writeText) {
          throw new Error('Clipboard is unavailable.');
        }
        await clipboard.writeText(text);
        showToastMessage?.(successMessage, { title: jt('artifacts.detail.title', 'Artifact'), tone: 'success' });
      } catch (error) {
        showToastMessage?.(formatError(error, jt('artifacts.errors.copyFailed', 'Copy failed.')), { title: jt('artifacts.titles.copyFailed', 'Copy Failed'), tone: 'danger' });
      }
    }
    async function copyArtifactDocumentCodeBlock(copyButton) {
      const text = readArtifactDocumentCodeBlockText(copyButton);
      await writeArtifactTextToClipboard(text, jt('artifacts.code.copied', 'Code copied.'));
    }
    function getSelectedArtifactSource() {
      const artifact = getSelectedArtifact();
      if (!artifact || isImageArtifact(artifact)) return null;
      if (isGeneratedFile(artifact)) {
        const file = artifact.generatedFile || null;
        const isLoaded = Boolean(file) && state.artifacts.loadedArtifactId === file.artifactId;
        return isLoaded && !state.artifacts.loading && !['error', 'unavailable'].includes(state.artifacts.loadState)
          ? getPreferredEditorValue()
          : null;
      }
      const mermaidSource = extractMermaidSourceFromToolArtifact(artifact);
      return mermaidSource || prettyPrintJson(artifact.outputText || artifact.previewText || '');
    }
    async function copySelectedArtifactSource() {
      const text = getSelectedArtifactSource();
      if (text == null) return;
      await writeArtifactTextToClipboard(text, jt('artifacts.copied', 'Artifact copied.'));
    }
    // WS2 per-kind view-mode model: state.artifacts.viewModeByKind, with
    // state.artifacts.mermaidViewMode kept as the synced alias the mermaid
    // renderer (and older callers) still read.
    function normalizeArtifactViewModeToken(nextMode) {
      return String(nextMode || '').trim().toLowerCase() === 'edit' ? 'edit' : 'preview';
    }
    function getArtifactViewModeMap() {
      if (!state.artifacts.viewModeByKind || typeof state.artifacts.viewModeByKind !== 'object') {
        state.artifacts.viewModeByKind = {};
      }
      return state.artifacts.viewModeByKind;
    }
    function getArtifactViewMode(kind) {
      const token = String(kind || '').trim().toLowerCase();
      if (token === 'mermaid') {
        return normalizeArtifactViewModeToken(state.artifacts.mermaidViewMode);
      }
      return normalizeArtifactViewModeToken(getArtifactViewModeMap()[token]);
    }
    function setArtifactViewMode(kind, nextMode) {
      const token = String(kind || '').trim().toLowerCase();
      if (!token) return;
      const normalized = normalizeArtifactViewModeToken(nextMode);
      if (getArtifactViewMode(token) === normalized) return;
      getArtifactViewModeMap()[token] = normalized;
      if (token === 'mermaid') {
        state.artifacts.mermaidViewMode = normalized;
      }
      renderArtifactsPanel();
      renderArtifactReviewPanel();
    }
    function setArtifactMermaidViewMode(nextMode) {
      const artifact = getSelectedArtifact();
      if (!isMermaidGeneratedArtifact(artifact)) return;
      setArtifactViewMode('mermaid', nextMode);
    }
    // Retarget reads and reset the selected UI without losing pending saves.
    function applySelection(sessionId, artifactId) {
      forgetImageArtifactFailure(sessionId, artifactId);
      artifactOperationTarget.setSelection(sessionId, artifactId);
      resetLoadedState();
      state.artifacts.loading = false;
      state.artifacts.savePending = artifactAsyncOps.isSelectedArtifactSaving();
    }
    function captureSelectedTarget() { return artifactOperationTarget.captureSelected(); }
    // Only generated markdown has the Read/Source toggle.
    function isSelectedArtifactMarkdownGenerated() {
      const artifact = getSelectedArtifact();
      return isGeneratedFile(artifact) && isMarkdownGeneratedArtifact(artifact);
    }

    function clearEditorDocuments() {
      Object.keys(surfaces).forEach((key) => getExistingEditor(key)?.setDocument({
        value: '',
        language: 'plaintext',
        readOnly: true,
      }).catch(() => {}));
    }


    // Draft-store half of the session prune: a deferred dirty draft whose
    // session no longer exists can never be taken back out, so drop it
    // alongside the image caches. Called from pruneSessionArtifacts
    // (renderer-artifacts-utils.js) AFTER its clearSelection() runs — that
    // call stashes a dirty leaving selection, which must not survive here.
    function pruneArtifactDraftsForSessions(validSessionIds) {
      artifactDraftStore.pruneToAllowedSessions(validSessionIds);
    }

    function clearArtifactDrafts() {
      artifactDraftStore.clear();
    }

    function dispose() {
      cancelScheduledPreviewRefresh();
      artifactAsyncOps.dispose();
      resetImageArtifactState();
      clearArtifactDrafts();
      disposeEditors();
    }

    const {
      renderSelectedArtifactDetail,
      renderMermaidToolOutputArtifact,
    } = detailModule.createArtifactDetailRenderer({
      state,
      escapeHtml,
      setDetailNote,
      renderProvenanceTimeline,
      renderDetailMeta,
      renderCodeReviewSurface,
      getArtifactReviewState,
      normalizeArtifactReviewMode,
      isGeneratedFile,
      isImageArtifact,
      isMermaidGeneratedArtifact,
      isMarkdownGeneratedArtifact,
      formatArtifactTimestamp,
      formatArtifactStatus,
      formatLanguageLabel,
      extractMermaidSourceFromToolArtifact,
      renderMermaidPreviewIntoHost,
      getArtifactViewMode,
      cancelScheduledPreviewRefresh,
      rendererRegistryModule,
      getRendererWiring: () => ({ rendererKindPredicates, artifactRendererRegistry, rendererDeps }),
    });
    // ── WS2 renderer registry wiring ──
    // One deps bundle shared by the registry ctx and the controller delegations.
    const rendererDeps = {
      state,
      escapeHtml,
      prettyPrintJson,
      isGeneratedFile,
      setDetailNote,
      ensureEditor,
      getPreferredEditorValue,
      renderMermaidPreviewIntoHost,
      extractMermaidSourceFromToolArtifact,
      // mermaid kind (controller-wrapped implementations)
      renderMermaidGeneratedArtifact,
      renderMermaidToolOutputArtifact,
      // markdown kind
      getArtifactDocumentViewMode,
      getArtifactDocumentRevision,
      getArtifactDocumentNode,
      buildMarkdownArtifactDocumentSignature,
      buildMarkdownArtifactDocumentHtml,
      decorateMarkdownArtifactDocument,
      updateArtifactDocumentProgress,
      // image kind
      resolveImagePreviewUrl,
      isGeneratedImageArtifactReadRequired,
      isImageArtifactLoading,
      showToastMessage,
      hasImageArtifactLoadFailed,
      // web/chart kinds
      getArtifactViewMode,
    };
    const rendererKindPredicates = {
      isGeneratedFile,
      isImageArtifact,
      isMermaidGeneratedArtifact,
      isMarkdownGeneratedArtifact,
      isHtmlGeneratedArtifact,
      isSvgGeneratedArtifact,
      isChartGeneratedArtifact,
      extractMermaidSourceFromToolArtifact,
    };
    const artifactRendererRegistry = rendererRegistryModule
      && typeof rendererRegistryModule.createArtifactRendererRegistry === 'function'
      ? rendererRegistryModule.createArtifactRendererRegistry({
        mermaid: mermaidKindModule?.renderMermaidArtifactKind,
        markdown: markdownKindModule?.renderMarkdownArtifactKind,
        code: codeKindModule?.renderCodeArtifactKind,
        image: imageKindModule?.renderImageArtifactKind,
        text: textKindModule?.renderTextArtifactKind,
        html: webKindModule?.renderHtmlArtifactKind,
        svg: webKindModule?.renderSvgArtifactKind,
        chart: chartKindModule?.renderChartArtifactKind,
      })
      : null;

    return {
      applySelection,
      captureSelectedTarget,
      clearEditorDocuments,
      getExistingEditor,
      clearImageArtifactDataForSession,
      copyArtifactDocumentCodeBlock,
      copySelectedArtifactSource,
      getSelectedArtifactSource,
      deleteSelectedArtifact,
      stashDirtyArtifactIfNeeded,
      dispose,
      handleArtifactDocumentAction,
      handleArtifactDocumentKeydown,
      handleArtifactDocumentScroll,
      handleImagePreviewError,
      isGeneratedImageArtifactReadRequired,
      loadGeneratedArtifactContent,
      loadGeneratedImageArtifactAsset,
      openSelectedArtifactExternal,
      preloadSelectedArtifact,
      pruneArtifactDraftsForSessions,
      clearArtifactDrafts,
      pruneImageArtifactDataForSessions,
      renderSelectedArtifactDetail,
      resetImageArtifactState,
      resetLoadedState,
      revealSelectedArtifact,
      revertSelectedArtifact,
      saveSelectedArtifact,
      setArtifactDocumentViewMode,
      setArtifactMermaidViewMode,
      setArtifactViewMode,
      getArtifactViewMode,
      getArtifactDocumentViewMode,
      isSelectedArtifactMarkdownGenerated,
      toFileAssetUrl,
    };
  }

  return { createArtifactSurfaceController };
});
