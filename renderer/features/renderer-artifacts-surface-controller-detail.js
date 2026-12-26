/* renderer/features/renderer-artifacts-surface-controller-detail.js - the selected artifact's detail
 * panel: title, meta rows, action buttons, load/error notes and the render through the kind registry,
 * plus the tool-output Mermaid view. Split out of renderer-artifacts-surface-controller.js (row 236
 * W3.4); getRendererWiring() hands over the registry, kind predicates and deps the controller builds later.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererArtifactsSurfaceControllerDetail = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  function createArtifactDetailRenderer(env) {
    const {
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
      getRendererWiring,
    } = env;
    // Tool-output mermaid, kept controller-local because it leans on
    // renderMermaidPreviewIntoHost and shared note/editor toggles; the registry
    // mermaid kind receives it through rendererDeps.
    function renderMermaidToolOutputArtifact(surface, artifact) {
      surface.editorShell.classList.add('hidden');
      surface.previewContent.classList.remove('hidden');
      const mermaidSource = extractMermaidSourceFromToolArtifact(artifact);
      const hostId = `${surface.key}-artifact-mermaid-preview-${String(artifact.id || 'preview').replace(/[^a-z0-9_-]+/gi, '-').toLowerCase()}`;
      const sourceHtml = `<pre class="artifact-preview-pre artifact-preview-mermaid-source">${escapeHtml(mermaidSource)}</pre>`;
      if (getArtifactViewMode('mermaid') === 'edit') {
        surface.previewContent.innerHTML = sourceHtml;
        setDetailNote(surface, jt('artifacts.mermaid.viewingReadOnlySource', 'Viewing read-only Mermaid source.'));
        return;
      }
      surface.previewContent.innerHTML = (
        `<div class="artifact-preview-mermaid-shell">`
        + `<div class="artifact-preview-mermaid-host" id="${escapeHtml(hostId)}">`
        + '<div class="artifacts-empty">' + jt('artifacts.mermaid.renderingPreview', 'Rendering Mermaid preview...') + '</div>'
        + '</div>'
        + '</div>'
        + sourceHtml
      );
      const host = typeof document !== 'undefined' ? document.getElementById(hostId) : null;
      const previewStarted = renderMermaidPreviewIntoHost(
        host,
        mermaidSource,
        `artifact-mermaid-svg-${String(hostId || '').replace(/[^a-z0-9_-]+/gi, '-').toLowerCase() || 'preview'}`
      );
      if (!previewStarted) {
        surface.previewContent.innerHTML = (
          '<div class="artifacts-empty">' + jt('artifacts.mermaid.previewUnavailable', 'Preview unavailable. Mermaid source is shown below.') + '</div>'
          + sourceHtml
        );
      }
      setDetailNote(surface, jt('artifacts.mermaid.toolOutputNote', 'Mermaid tool output with preview and source fallback.'));
    }

    function writeDetailTitle(surface, value) {
      const liveTitle = surface?.root?.querySelector?.('#artifactReviewDetailTitle') || surface?.detailTitle || null;
      if (!liveTitle) return;
      surface.detailTitle = liveTitle;
      const textNode = liveTitle.querySelector?.('.artifact-panel-title-text') || liveTitle;
      // An equal title keeps the chrome's middle-ellipsis head/tail spans.
      if (textNode.textContent !== String(value || '')) textNode.textContent = String(value || '');
    }

    function renderSelectedArtifactDetail(surface, artifact) {
      const { rendererKindPredicates, artifactRendererRegistry, rendererDeps } = getRendererWiring();
      // A full render supersedes the pending preview refresh.
      cancelScheduledPreviewRefresh();
      if (!surface) return;
      const prefs = getArtifactReviewState();
      const isCodeReviewSurface = surface.key === 'split' && normalizeArtifactReviewMode(prefs.mode) === 'code_review';
      if (isCodeReviewSurface && typeof renderCodeReviewSurface === 'function') {
        // The code-review owner replaces the artifact body and actions.
        surface.detailEmpty?.classList.add('hidden');
        surface.detailPanel?.classList.remove('hidden');
        if (surface.metaPane) surface.metaPane.classList.add('hidden');
        for (const btn of [surface.saveButton, surface.revertButton, surface.revealButton, surface.openExternalButton, surface.deleteButton]) {
          btn?.classList?.add('hidden');
        }
        if (surface.editorShell) surface.editorShell.classList.add('hidden');
        if (surface.previewContent) surface.previewContent.classList.add('hidden');
        if (surface.detailKicker) surface.detailKicker.textContent = '';
        writeDetailTitle(surface, '');
        if (surface.detailPath) surface.detailPath.textContent = '';
        if (surface.detailStatus) surface.detailStatus.textContent = '';
        if (surface.detailMeta) surface.detailMeta.replaceChildren();
        if (surface.dirtyBadge) surface.dirtyBadge.classList.add('hidden');
        renderProvenanceTimeline(surface.provenanceTimeline, null);
        setDetailNote(surface, '');
        renderCodeReviewSurface(surface);
        return;
      }
      surface.detailEmpty?.classList.toggle('hidden', Boolean(artifact));
      surface.detailPanel?.classList.toggle('hidden', !artifact);
      if (surface.metaPane) surface.metaPane.classList.toggle('hidden', !artifact);
      if (!artifact) {
        if (surface.detailEmpty) surface.detailEmpty.textContent = jt("artifactsSurfaceController.noArtifactsInThisConversationAskJennyToCreate", "No artifacts in this conversation. Ask Jenny to create a document, diagram, or visualization.");
        if (surface.detailPanel?.dataset) {
          delete surface.detailPanel.dataset.artifactType;
          delete surface.detailPanel.dataset.detailMode;
        }
        renderProvenanceTimeline(surface.provenanceTimeline, null);
        return;
      }
      const isGenerated = isGeneratedFile(artifact);
      const isImage = isImageArtifact(artifact);
      const isMermaidGenerated = isGenerated && isMermaidGeneratedArtifact(artifact);
      const isMarkdownGenerated = isGenerated && isMarkdownGeneratedArtifact(artifact) && !isMermaidGenerated;
      const file = artifact.generatedFile || null;
      const editable = isGenerated && file?.editable === true && artifact.status !== 'missing' && state.artifacts.loadState !== 'unavailable';
      const dirty = isGenerated && state.artifacts.loadedArtifactId === file?.artifactId && state.artifacts.dirtyContent !== state.artifacts.loadedArtifactContent;
      if (surface.detailPanel?.dataset) {
        surface.detailPanel.dataset.artifactType = String(artifact.artifactType || 'artifact');
        surface.detailPanel.dataset.detailMode = isGenerated ? 'generated' : isImage ? 'image' : 'tool';
      }
      if (surface.dirtyBadge) surface.dirtyBadge.classList.toggle('hidden', !dirty);
      surface.detailKicker.textContent = isMermaidGenerated
        ? jt('artifacts.types.mermaidDiagram', 'Mermaid Diagram')
        : isMarkdownGenerated
          ? jt('artifacts.types.markdownDocument', 'Markdown Document')
          : isGenerated ? jt('artifacts.types.generatedFile', 'Generated File') : isImage ? jt('artifacts.types.image', 'Image') : jt('artifacts.types.toolOutput', 'Tool Output');
      writeDetailTitle(surface, artifact.title || 'Artifact');
      surface.detailPath.textContent = isGenerated ? String(file?.displayPath || file?.fileName || '').trim() : artifact.filePath || artifact.previewText || '';
      surface.detailStatus.textContent = formatArtifactStatus(artifact.status);
      const metaItems = isGenerated
        ? [
          { label: jt('artifacts.detail.created', 'Created'), value: formatArtifactTimestamp(artifact.timestamp) },
          { label: jt('artifacts.detail.kind', 'Kind'), value: String(file?.artifactKind || 'document').replace(/_/g, ' ') },
          { label: jt('artifacts.detail.language', 'Language'), value: formatLanguageLabel(file?.language || 'plaintext') },
        ]
        : isImage
          ? [
            { label: jt('artifacts.detail.created', 'Created'), value: formatArtifactTimestamp(artifact.timestamp) },
            {
              label: jt('artifacts.detail.source', 'Source'),
              value: String(artifact?.image?.sourceKind || '').trim().toLowerCase() === 'capture'
                ? 'Screenshot'
                : String(artifact?.image?.sourceKind || '').trim().toLowerCase() === 'clipboard'
                  ? 'Clipboard'
                  : 'Attachment',
            },
            { label: jt('artifacts.detail.status', 'Status'), value: formatArtifactStatus(artifact.status) },
          ]
          : [
            { label: jt('artifacts.detail.created', 'Created'), value: formatArtifactTimestamp(artifact.timestamp) },
            { label: jt('artifacts.detail.tool', 'Tool'), value: artifact.tool?.toolName || 'Tool' },
            { label: jt('artifacts.detail.status', 'Status'), value: formatArtifactStatus(artifact.status) },
          ];
      surface.detailMeta.innerHTML = renderDetailMeta(metaItems, surface.stackedMeta === true);
      surface.jumpButton.dataset.artifactJump = artifact.sourceMessageId || '';
      surface.jumpButton.disabled = !artifact.sourceMessageId;
      for (const btn of [surface.saveButton, surface.revertButton, surface.revealButton, surface.openExternalButton, surface.deleteButton]) {
        btn.classList.toggle('hidden', !isGenerated);
      }
      surface.saveButton.disabled = !editable || !dirty || state.artifacts.loading || state.artifacts.savePending;
      surface.revertButton.disabled = !isGenerated || state.artifacts.loading || state.artifacts.savePending || (!dirty && !state.artifacts.lastError);
      const retry = state.artifacts.loadState === 'error';
      surface.revertButton.textContent = retry ? jt("common.retry", "Retry") : jt("common.revert", "Revert");
      surface.revertButton.setAttribute?.('aria-label', retry ? jt("artifactsSurfaceController.retryLoadingArtifact", "Retry loading artifact") : jt("artifacts.actions.revertLabel", "Revert artifact"));
      surface.revealButton.disabled = !isGenerated;
      surface.openExternalButton.disabled = !isGenerated;
      surface.deleteButton.disabled = !isGenerated || state.artifacts.loading || state.artifacts.savePending;
      const kind = rendererRegistryModule.resolveArtifactRenderKind(artifact, rendererKindPredicates);
      // A turn-settle re-read of an HTML artifact keeps its live preview frame on screen: the
      // preview renderer holds the frame until the read lands, so hiding it here would blink it
      // every turn (renderer-artifact-html-preview-render.js shouldRenderHtmlPreview).
      const htmlPreview = globalThis.rendererArtifactHtmlPreviewRender || null;
      const holdsLiveFrame = state.artifacts.loadState === 'loading'
        && htmlPreview?.hasLiveFrameForArtifact?.({ surface, artifact }, kind) === true;
      if (isGenerated && !holdsLiveFrame && ['loading', 'error', 'unavailable'].includes(state.artifacts.loadState)) {
        const failed = state.artifacts.loadState === 'error';
        surface.editorShell?.classList.add('hidden');
        surface.previewContent?.classList.add('hidden');
        setDetailNote(surface, failed ? state.artifacts.lastError : state.artifacts.loading
          ? jt("artifactsSurfaceController.loadingArtifact", "Loading artifact…") : jt("artifactsSurfaceController.contentIsNotAvailableForInlineViewingTheFile", "Content is not available for inline viewing. The file may be missing or exceed the 512 KB editor limit. Reveal or open externally to inspect it."), failed);
        if (state.artifacts.loadState === 'unavailable' && surface.previewContent) {
          surface.previewContent.textContent = surface.detailNote?.textContent || jt("artifactsSurfaceController.contentUnavailableRevealOrOpenExternallyToInspectIt", "Content unavailable. Reveal or open externally to inspect it.");
          surface.previewContent.classList.remove('hidden');
          setDetailNote(surface, jt("artifactsSurfaceController.readOnlyArtifact", "Read-only artifact."));
        }
        renderProvenanceTimeline(surface.provenanceTimeline, artifact);
        return;
      }
      artifactRendererRegistry.render(kind, {
        surface,
        artifact,
        file,
        editable,
        deps: rendererDeps,
      });
      renderProvenanceTimeline(surface.provenanceTimeline, artifact);
    }

    return {
      renderSelectedArtifactDetail,
      renderMermaidToolOutputArtifact,
    };
  }

  return { createArtifactDetailRenderer };
});
