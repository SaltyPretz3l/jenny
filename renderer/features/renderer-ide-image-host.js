/* renderer/features/renderer-ide-image-host.js - image preview pane for the
 * Workspace IDE editor stage (W7). Overlays #ideEditorHost exactly like the
 * diff pane; renders images STRICTLY via <img src="..."> (never innerHTML of
 * file bytes - img-loaded SVG is a non-scripting context regardless of
 * whether the src is a data: URI or a blob: object URL from doc.blobUrl -
 * see renderer-ide-image-memory.js, UIUX-034). Checkerboard backdrop,
 * fit/100%/in/out zoom, dimensions + size readout, and an explicit
 * corrupt/unsupported-format/oversized error state (UIUX-034).
 * Composed by renderer-ide-editor-host, which owns the document map. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeImageHost = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};

  const ZOOM_MIN = 10;
  const ZOOM_MAX = 800;
  const ZOOM_STEP = 1.25;
  const MAX_DECODE_PIXELS = 64 * 1000 * 1000;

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

  const { createIdeDocumentPaneHost } = resolveModule('rendererIdeDocumentPaneHost', './renderer-ide-document-pane-host');

  function prettySize(bytes) {
    const size = Number(bytes) || 0;
    if (size < 1024) {
      return `${size} B`;
    }
    if (size < 1024 * 1024) {
      return `${(size / 1024).toFixed(1)} KB`;
    }
    return `${(size / (1024 * 1024)).toFixed(2)} MB`;
  }

  function createIdeImagePane(deps) {
    const getHost = typeof deps?.getHost === 'function' ? deps.getHost : () => null;
    const actionButton = resolveModule('inventoryActionButton', '../inventory/action-button');

    let imgEl = null;
    let metaEl = null;
    let currentDoc = null;

    function buildToolbarMarkup() {
      if (typeof actionButton !== 'function') {
        return '';
      }
      const zoomButton = (action, label, title) => actionButton({
        plain: true,
        className: 'ide-image-zoom-button',
        title,
        trustedHtml: label,
        dataset: { 'ide-image-zoom': action },
      });
      return '<div class="ide-image-toolbar">'
        + zoomButton('fit', 'Fit', jt('ide.image.fitToView', 'Fit to view'))
        + zoomButton('100', '100%', jt('ide.image.actualSize', 'Actual size'))
        + zoomButton('out', '−', jt('ide.image.zoomOut', 'Zoom out'))
        + zoomButton('in', '+', jt('ide.image.zoomIn', 'Zoom in'))
        + '<span class="ide-image-meta"></span>'
        + '</div>';
    }

    const paneHost = createIdeDocumentPaneHost({
      getHost,
      paneClassName: 'ide-image-pane',
      errorSelector: '.ide-image-error',
      buildMarkup: () => buildToolbarMarkup()
        + '<div class="ide-image-stage"><img class="ide-image-el" alt="">'
        + '<div class="ide-image-error hidden" role="status"></div></div>',
      onMount(paneEl) {
        imgEl = paneEl.querySelector('.ide-image-el');
        metaEl = paneEl.querySelector('.ide-image-meta');
        imgEl.addEventListener('load', handleImageLoad);
        imgEl.addEventListener('error', handleImageError);
        paneEl.addEventListener('click', handleToolbarClick);
      },
      onDispose(paneEl) {
        imgEl?.removeEventListener('load', handleImageLoad);
        imgEl?.removeEventListener('error', handleImageError);
        paneEl?.removeEventListener('click', handleToolbarClick);
        imgEl = null;
        metaEl = null;
        currentDoc = null;
      },
    });

    function showError(reason) {
      imgEl?.classList.add('hidden');
      paneHost.showError(reason);
      if (metaEl) {
        metaEl.textContent = currentDoc ? prettySize(currentDoc.size) : '';
      }
    }

    function clearError() {
      imgEl?.classList.remove('hidden');
      paneHost.clearError();
    }

    function refreshMeta() {
      if (!metaEl || !currentDoc) {
        return;
      }
      const dims = currentDoc.naturalWidth
        ? `${currentDoc.naturalWidth}×${currentDoc.naturalHeight} • `
        : '';
      const zoomLabel = currentDoc.zoom === 'fit' ? 'fit' : `${Math.round(currentDoc.zoom)}%`;
      metaEl.textContent = `${dims}${prettySize(currentDoc.size)} • ${zoomLabel}`;
    }

    function applyZoom() {
      if (!imgEl || !currentDoc) {
        return;
      }
      if (currentDoc.zoom === 'fit') {
        imgEl.style.width = '';
        imgEl.style.height = '';
        imgEl.classList.add('ide-image-el--fit');
      } else {
        imgEl.classList.remove('ide-image-el--fit');
        const width = (Number(currentDoc.naturalWidth) || 0) * (currentDoc.zoom / 100);
        imgEl.style.width = width > 0 ? `${width}px` : '';
        imgEl.style.height = 'auto';
      }
      refreshMeta();
    }

    function handleImageLoad() {
      if (!currentDoc || !imgEl) {
        return;
      }
      const width = imgEl.naturalWidth || 0;
      const height = imgEl.naturalHeight || 0;
      if (width * height > MAX_DECODE_PIXELS) {
        imgEl.removeAttribute('src');
        showError(jt('ide.imageHost.tooLarge', 'Image is too large to preview ({width}×{height} decodes past the size budget).', { width, height }));
        return;
      }
      currentDoc.naturalWidth = width;
      currentDoc.naturalHeight = height;
      applyZoom();
    }

    function handleImageError() {
      if (!currentDoc || !imgEl?.getAttribute('src')) {
        return;
      }
      showError(jt('ide.imageHost.loadFailed', 'Could not load this image — the file may be corrupted or an unsupported format.'));
    }

    function handleToolbarClick(event) {
      const button = event.target?.closest?.('[data-ide-image-zoom]');
      if (!button || !currentDoc) {
        return;
      }
      const action = button.dataset.ideImageZoom;
      if (action === 'fit') {
        currentDoc.zoom = 'fit';
      } else if (action === '100') {
        currentDoc.zoom = 100;
      } else {
        const base = currentDoc.zoom === 'fit' ? 100 : Number(currentDoc.zoom) || 100;
        const next = action === 'in' ? base * ZOOM_STEP : base / ZOOM_STEP;
        currentDoc.zoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, next));
      }
      applyZoom();
    }

    function show(doc) {
      if (!paneHost.ensurePane() || !doc) {
        return false;
      }
      currentDoc = doc;
      if (doc.zoom === undefined) {
        doc.zoom = 'fit';
      }
      clearError();
      imgEl.src = doc.blobUrl || `data:${doc.mime || 'application/octet-stream'};base64,${doc.base64 || ''}`;
      paneHost.showPane();
      applyZoom();
      return true;
    }

    function hide() {
      currentDoc = null;
      paneHost.hidePane();
    }

    function dispose() {
      paneHost.dispose();
    }

    return {
      dispose,
      hide,
      show,
    };
  }

  return {
    createIdeImagePane,
  };
});
