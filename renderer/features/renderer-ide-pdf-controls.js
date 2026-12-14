/* renderer/features/renderer-ide-pdf-controls.js - toolbar state, page/zoom
 * actions, find dispatch, annotation editor suspension, and resize refit for
 * the Workspace IDE PDF pane (renderer-ide-pdf-host.js). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdePdfControls = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const ZOOM_MIN = 0.25;
  const ZOOM_MAX = 8;
  const ZOOM_STEP = 1.25;
  const EDITOR_MODE_BY_ACTION = Object.freeze({ select: 'none', highlight: 'highlight', text: 'freetext', draw: 'ink' });
  const FIT_SCALE_BY_ACTION = Object.freeze({ 'fit-width': 'page-width', 'fit-page': 'page-fit' });
  const FIT_SCALES = new Set(Object.values(FIT_SCALE_BY_ACTION));
  const REFIT_DELAY_MS = 120;

  function isZoomValue(zoom) {
    return FIT_SCALES.has(zoom) || zoom === 'auto' || zoom === 'page-actual'
      || (Number.isFinite(zoom) && zoom >= ZOOM_MIN && zoom <= ZOOM_MAX);
  }

  function makeLoadFailure(code) {
    const messages = {
      document_stale: jt('ide.pdf.staleReload', 'The document changed before the reload could be applied.'),
      document_corrupt: jt('ide.pdf.corrupt', 'Could not open this PDF because it is corrupted or incomplete.'),
      document_unsupported: jt('ide.pdf.passwordFailed', 'This PDF needs a password that did not work.'),
      document_too_large: jt('ide.pdf.tooLarge', 'This PDF is too large to open.'),
      document_engine_unavailable: jt('ide.pdf.engineUnavailable', 'The PDF viewer is unavailable.'),
    };
    return { ok: false, code, message: messages[code] };
  }

  function classifyDocumentError(error) {
    return makeLoadFailure(error?.name === 'PasswordException' ? 'document_unsupported' : 'document_corrupt');
  }

  function formatRecordState(state) {
    return state ? {
      pageNumber: state.pageNumber, pageCount: state.pageCount, scale: state.scale,
      editorMode: state.editorMode, findQuery: state.findQuery,
      findMatch: state.findMatch ? { ...state.findMatch } : null,
    } : null;
  }

  function formatViewPosition(record, pendingView) {
    if (!record?.pdfDocument || record.destroyed) return null;
    const scale = pendingView?.zoom ?? record.state.scale;
    const zoom = typeof scale === 'string' ? scale : Number(scale);
    return { page: pendingView?.page || record.state.pageNumber, zoom: isZoomValue(zoom) ? zoom : 'page-width' };
  }

  function createPdfControls(ctx) {
    const {
      FIND_OPTIONS,
      keyAction,
      getPane,
      getDocsEl,
      getFields,
      getSidebar,
      getApi,
      isPaneVisible,
      activeRecord,
      scrollerOf,
      saveState,
      onSaveRequest,
      safeLog,
    } = ctx;

    let refitTimer = null;

    function applyEditorMode(record, modeName) {
      try {
        record.pdfViewer.annotationEditorMode = { mode: record.modeValues[modeName] };
        return true;
      } catch (error) {
        safeLog('warn', 'ide.pdf.editor_mode_failed', { path: record.path, message: String(error?.message || error) });
        return false;
      }
    }

    function suspendEditing(record) {
      if (!record || record.editorSuspended || record.state.editorMode === 'none') return;
      record.editorSuspended = true;
      applyEditorMode(record, 'none');
      saveState.schedule(record);
    }

    function resumeEditing(record) {
      if (!record.editorSuspended) return;
      record.editorSuspended = false;
      applyEditorMode(record, record.state.editorMode);
    }

    function isDocumentRoot(target) {
      const documentRef = getPane()?.ownerDocument;
      return Boolean(documentRef && (target === documentRef.body || target === documentRef.documentElement));
    }

    function handleDocumentFocusMove(event) {
      const record = activeRecord();
      const paneEl = getPane();
      const docsEl = getDocsEl();
      const target = event.target;
      if (!record || !paneEl || typeof target?.nodeType !== 'number') return;
      if (docsEl?.contains(target)) {
        if (isPaneVisible()) resumeEditing(record);
      } else if (!paneEl.contains(target) && !isDocumentRoot(target)) {
        suspendEditing(record);
      }
    }

    function handleEditorInteraction(event) {
      const record = activeRecord();
      const docsEl = getDocsEl();
      if (record && isPaneVisible() && (docsEl?.contains(event.target) || isDocumentRoot(event.target))) {
        saveState.scheduleAfterGesture(record);
      }
    }

    function refreshToolbar() {
      const paneEl = getPane();
      const fields = getFields();
      const sidebar = getSidebar();
      const record = activeRecord();
      const state = record?.state;
      if (fields.pageFieldEl) fields.pageFieldEl.value = String(state?.pageNumber || 1);
      if (fields.pageReadoutEl) {
        fields.pageReadoutEl.textContent = jt('ide.pdf.pageReadout', '{current} / {total}', {
          current: state?.pageNumber || 0,
          total: state?.pageCount || 0,
        });
      }
      if (fields.findReadoutEl) {
        fields.findReadoutEl.textContent = jt('ide.pdf.findReadout', '{current} of {total}', {
          current: state?.findMatch?.current || 0,
          total: state?.findMatch?.total || 0,
        });
      }
      for (const element of paneEl?.querySelectorAll('.ide-pdf-mode-button') || []) {
        const mode = EDITOR_MODE_BY_ACTION[element.dataset.idePdfAction];
        element.setAttribute('aria-pressed', String(Boolean(state && state.editorMode === mode)));
      }
      paneEl?.querySelector('[data-ide-pdf-action="sidebar"]')?.setAttribute('aria-pressed', String(Boolean(sidebar?.isOpen())));
      for (const [action, key] of Object.entries(FIND_OPTIONS)) {
        paneEl?.querySelector(`[data-ide-pdf-action="${action}"]`)
          ?.setAttribute('aria-pressed', String(Boolean(state?.findOptions[key])));
      }
    }

    function refitActiveRecord() {
      const record = activeRecord();
      if (!record || !isPaneVisible() || !FIT_SCALES.has(record.state.scale)) return;
      record.pdfViewer.currentScaleValue = record.state.scale;
    }

    function scheduleRefit() {
      globalRef.clearTimeout(refitTimer);
      refitTimer = globalRef.setTimeout(() => {
        refitTimer = null;
        refitActiveRecord();
      }, REFIT_DELAY_MS);
    }

    function cancelRefit() {
      globalRef.clearTimeout(refitTimer);
      refitTimer = null;
    }

    function changePage(record, value) {
      const requested = Math.round(Number(value));
      if (String(value ?? '').trim() === '' || !Number.isFinite(requested)) {
        refreshToolbar();
        return;
      }
      const pageNumber = Math.max(1, Math.min(record.state.pageCount, requested));
      record.pdfViewer.currentPageNumber = pageNumber;
      record.state.pageNumber = pageNumber;
      refreshToolbar();
    }

    function setScale(record, scale) {
      record.pdfViewer.currentScaleValue = scale;
      record.state.scale = scale;
      refreshToolbar();
    }

    function changeZoom(record, direction) {
      const current = Number(record.pdfViewer.currentScaleValue) || Number(record.pdfViewer.currentScale) || 1;
      setScale(record, Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, direction === 'in' ? current * ZOOM_STEP : current / ZOOM_STEP)));
    }

    function dispatchFind(record, findPrevious, type) {
      const findFieldEl = getFields().findFieldEl;
      const query = findFieldEl?.value || '';
      if (query !== record.state.findQuery) {
        record.state.findMatch = null;
        refreshToolbar();
      }
      record.state.findQuery = query;
      record.eventBus.dispatch('find', {
        source: getApi(),
        type,
        query,
        ...record.state.findOptions,
        highlightAll: true,
        findPrevious,
      });
    }

    function toggleFindOption(record, action) {
      const key = FIND_OPTIONS[action];
      record.state.findOptions = { ...record.state.findOptions, [key]: !record.state.findOptions[key] };
      refreshToolbar();
      if (record.state.findQuery || getFields().findFieldEl?.value) dispatchFind(record, false, '');
    }

    function closeFind(record) {
      record.eventBus.dispatch('findbarclose', { source: getApi() });
      record.state.findMatch = null;
      refreshToolbar();
      scrollerOf(record).focus?.({ preventScroll: true });
    }

    function setEditorMode(record, modeName) {
      record.editorSuspended = false;
      if (!applyEditorMode(record, modeName)) return;
      record.state.editorMode = modeName;
      refreshToolbar();
    }

    function runAction(record, action, event) {
      const findFieldEl = getFields().findFieldEl;
      const pageCount = record.state.pageCount;
      if (action === 'prev' || action === 'page-prev') changePage(record, record.state.pageNumber - 1);
      else if (action === 'next' || action === 'page-next') changePage(record, record.state.pageNumber + 1);
      else if (action === 'page-first') changePage(record, 1);
      else if (action === 'page-last') changePage(record, pageCount);
      else if (action === 'zoom-out') changeZoom(record, 'out');
      else if (action === 'zoom-in') changeZoom(record, 'in');
      else if (FIT_SCALE_BY_ACTION[action]) setScale(record, FIT_SCALE_BY_ACTION[action]);
      else if (action === 'find-prev' || action === 'find-next') {
        if (!(findFieldEl?.value || '')) {
          findFieldEl?.focus();
          return true;
        }
        dispatchFind(record, action === 'find-prev', record.state.findQuery === findFieldEl.value ? 'again' : '');
      } else if (FIND_OPTIONS[action]) toggleFindOption(record, action);
      else if (action === 'find-close') closeFind(record);
      else if (action === 'sidebar') {
        getSidebar()?.toggle();
        refreshToolbar();
      } else if (EDITOR_MODE_BY_ACTION[action]) setEditorMode(record, EDITOR_MODE_BY_ACTION[action]);
      else return false;
      event?.preventDefault?.();
      return true;
    }

    function handleClick(event) {
      const action = event.target?.closest?.('[data-ide-pdf-action]')?.dataset.idePdfAction;
      const record = activeRecord();
      if (action && record) runAction(record, action);
    }

    function handleKeydown(event) {
      const action = keyAction(event);
      if (action === 'save') {
        event.preventDefault();
        event.stopPropagation();
        onSaveRequest();
        return;
      }
      if (action === 'find-focus') {
        event.preventDefault();
        event.stopPropagation();
        const findFieldEl = getFields().findFieldEl;
        findFieldEl?.focus();
        findFieldEl?.select();
        return;
      }
      const record = activeRecord();
      if (!record) return;
      if (action) {
        runAction(record, action, event);
        return;
      }
      if (event.key !== 'Enter' || event.isComposing) return;
      if (event.target?.matches?.('[data-ide-pdf-page]')) {
        changePage(record, event.target.value);
      } else if (event.target?.matches?.('[data-ide-pdf-find]')) {
        dispatchFind(record, event.shiftKey, record.state.findQuery ? 'again' : '');
      }
    }

    return {
      applyEditorMode,
      suspendEditing,
      resumeEditing,
      handleDocumentFocusMove,
      handleEditorInteraction,
      refreshToolbar,
      scheduleRefit,
      cancelRefit,
      changePage,
      handleClick,
      handleKeydown,
    };
  }

  return { createPdfControls, isZoomValue, makeLoadFailure, classifyDocumentError, formatRecordState, formatViewPosition };
});
