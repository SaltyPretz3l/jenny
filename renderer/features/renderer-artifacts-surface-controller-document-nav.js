/* renderer/features/renderer-artifacts-surface-controller-document-nav.js - the generated Markdown
 * document's scroll nav: outline jumps, back-to-top, the progress bar and the active section.
 * Split out of renderer-artifacts-surface-controller.js (row 236 W3.4); that controller wires it.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererArtifactsSurfaceControllerDocumentNav = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function createArtifactDocumentNav(env) {
    const {
      surfaces,
      artifactReviewScrollContainer,
      getEditorSurface,
      setArtifactDocumentActiveOutlineItem,
    } = env;
    function getArtifactDocumentNode(surface) {
      return surface?.previewContent?.querySelector?.('.artifact-document') || null;
    }
    function getArtifactDocumentScrollContainer(surface) {
      if (!surface) return null;
      if (surface.key === 'split') {
        return artifactReviewScrollContainer
          || surface.previewContent?.closest?.('.artifact-review-scroll')
          || surface.previewContent
          || null;
      }
      return surface.detailPanel
        || surface.previewContent?.closest?.('.artifacts-detail-panel')
        || surface.previewContent
        || null;
    }
    function clampPercent(value) {
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) return 0;
      return Math.max(0, Math.min(100, numeric));
    }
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
    function getHeadingScrollTop(container, heading) {
      const offsetTop = Number(heading?.offsetTop || 0);
      if (offsetTop > 0) return Math.max(offsetTop - 16, 0);
      const containerRect = container?.getBoundingClientRect?.();
      const headingRect = heading?.getBoundingClientRect?.();
      if (containerRect && headingRect) {
        return Math.max(Number(container.scrollTop || 0) + headingRect.top - containerRect.top - 16, 0);
      }
      return Number(container?.scrollTop || 0);
    }
    function findArtifactDocumentHeading(documentNode, targetId) {
      const normalized = String(targetId || '').trim();
      if (!documentNode || !normalized) return null;
      return Array.from(documentNode.querySelectorAll('[data-artifact-document-heading]'))
        .find((heading) => heading.id === normalized) || null;
    }
    function updateArtifactDocumentProgress(surface, activeId = '') {
      const documentNode = getArtifactDocumentNode(surface);
      const container = getArtifactDocumentScrollContainer(surface);
      if (!documentNode || !container) return;
      const progress = documentNode.querySelector('[data-artifact-document-progress]');
      const progressBar = documentNode.querySelector('[data-artifact-document-progress-bar]');
      const maxScroll = Math.max(Number(container.scrollHeight || 0) - Number(container.clientHeight || 0), 0);
      const percent = maxScroll > 0 ? clampPercent((Number(container.scrollTop || 0) / maxScroll) * 100) : 0;
      if (progress) {
        progress.setAttribute('aria-valuenow', String(Math.round(percent)));
        progress.dataset.artifactDocumentProgress = String(Math.round(percent));
      }
      if (progressBar) {
        progressBar.style.width = `${percent.toFixed(1)}%`;
      }
      if (activeId) {
        setArtifactDocumentActiveOutlineItem(documentNode, activeId);
      }
    }
    function updateArtifactDocumentActiveSection(surface) {
      const documentNode = getArtifactDocumentNode(surface);
      const container = getArtifactDocumentScrollContainer(surface);
      if (!documentNode || !container) return;
      const headings = Array.from(documentNode.querySelectorAll('[data-artifact-document-heading]'));
      if (!headings.length) return;
      const currentTop = Number(container.scrollTop || 0) + 24;
      let activeId = headings[0].id;
      for (const heading of headings) {
        const headingTop = Number(heading.offsetTop || 0);
        if (headingTop <= currentTop) {
          activeId = heading.id;
        }
      }
      updateArtifactDocumentProgress(surface, activeId);
    }
    function scrollArtifactDocumentToTarget(surface, targetId) {
      const documentNode = getArtifactDocumentNode(surface);
      const container = getArtifactDocumentScrollContainer(surface);
      const heading = findArtifactDocumentHeading(documentNode, targetId);
      if (!documentNode || !container || !heading) return false;
      setScrollContainerTop(container, getHeadingScrollTop(container, heading));
      updateArtifactDocumentProgress(surface, heading.id);
      return true;
    }
    function scrollArtifactDocumentToTop(surface) {
      const documentNode = getArtifactDocumentNode(surface);
      const container = getArtifactDocumentScrollContainer(surface);
      if (!documentNode || !container) return false;
      setScrollContainerTop(container, 0);
      const firstHeading = documentNode.querySelector('[data-artifact-document-heading]');
      updateArtifactDocumentProgress(surface, firstHeading?.id || '');
      return true;
    }
    function handleArtifactDocumentAction(event, surfaceKey) {
      const surface = getEditorSurface(surfaceKey);
      const outlineButton = event.target.closest?.('[data-artifact-document-outline-target]');
      if (outlineButton) {
        event.preventDefault();
        return scrollArtifactDocumentToTarget(surface, outlineButton.dataset.artifactDocumentOutlineTarget);
      }
      const backToTopButton = event.target.closest?.('[data-artifact-document-back-to-top]');
      if (backToTopButton) {
        event.preventDefault();
        return scrollArtifactDocumentToTop(surface);
      }
      return false;
    }
    function handleArtifactDocumentKeydown(event, surfaceKey) {
      const key = String(event.key || '');
      if (key !== 'Enter' && key !== ' ') return false;
      const target = event.target.closest?.('[data-artifact-document-outline-target], [data-artifact-document-back-to-top]');
      if (!target) return false;
      event.preventDefault();
      return handleArtifactDocumentAction(event, surfaceKey);
    }
    function handleArtifactDocumentScroll(event) {
      if (surfaces.full && event.currentTarget === surfaces.full.detailPanel) {
        updateArtifactDocumentActiveSection(surfaces.full);
        return;
      }
      if (event.currentTarget === artifactReviewScrollContainer) {
        updateArtifactDocumentActiveSection(surfaces.split);
      }
    }

    return {
      getArtifactDocumentNode,
      updateArtifactDocumentProgress,
      handleArtifactDocumentAction,
      handleArtifactDocumentKeydown,
      handleArtifactDocumentScroll,
    };
  }

  return { createArtifactDocumentNav };
});
