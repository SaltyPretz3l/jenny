/* renderer/features/renderer-ide-pdf-host.js - PDF.js viewer and annotation
 * pane for Workspace IDE document tabs. The editor host owns file IO; this
 * module owns per-path PDF.js resources and exports saved bytes on request;
 * toolbar/zoom/find/mode actions live in renderer-ide-pdf-controls.js; shared
 * DOM lifecycle and generation gating live in renderer-ide-document-pane-host.js. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdePdfHost = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const MAX_PDF_BYTES = 32 * 1024 * 1024;
  const MAX_PDF_PAGES = 5000;

  function resolveModule(globalName, requirePath) {
    if (globalRef[globalName]) return globalRef[globalName];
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
  const {
    createPdfControls, isZoomValue, makeLoadFailure, classifyDocumentError, formatRecordState, formatViewPosition,
  } = resolveModule('rendererIdePdfControls', './renderer-ide-pdf-controls');
  const { createPdfjsLoader, createViewerParts, decodeBase64, encodeBase64, repoUrl } = resolveModule(
    'rendererIdePdfRuntime', './renderer-ide-pdf-runtime');
  const loadDefaultPdfjs = createPdfjsLoader();
  const { FIND_OPTIONS, buildToolbarMarkup, keyAction } = resolveModule(
    'rendererIdePdfToolbar', './renderer-ide-pdf-toolbar');
  const { createPdfSaveState } = resolveModule('rendererIdePdfSaveState', './renderer-ide-pdf-save-state');
  const { createPdfSidebar } = resolveModule('rendererIdePdfSidebar', './renderer-ide-pdf-sidebar');
  const { createPdfReadingContext } = resolveModule('rendererIdePdfReadingContext', './renderer-ide-pdf-reading-context');
  const { closePasswordPrompt, focusPasswordPrompt, openPasswordPrompt } = resolveModule(
    'rendererIdePdfPassword', './renderer-ide-pdf-password');
  const LOCKED = Symbol('locked');

  function createIdePdfPane(deps) {
    const getHost = typeof deps?.getHost === 'function' ? deps.getHost : () => null;
    const onDirtyChange = typeof deps?.onDirtyChange === 'function' ? deps.onDirtyChange : () => {};
    const onSaveRequest = typeof deps?.onSaveRequest === 'function' ? deps.onSaveRequest : () => {};
    const onEdit = typeof deps?.onEdit === 'function' ? deps.onEdit : () => {};
    const log = typeof deps?.log === 'function' ? deps.log : () => {};
    const loadPdfjs = typeof deps?.loadPdfjs === 'function' ? deps.loadPdfjs : loadDefaultPdfjs;
    const onAsk = typeof deps?.onAsk === 'function' ? deps.onAsk
      : () => globalRef.rendererIdeActiveFileContext?.askAboutActiveFile?.();
    const canAsk = typeof deps?.canAsk === 'function' ? deps.canAsk
      : () => globalRef.rendererIdeActiveFileContext?.canAsk?.() === true;
    const actionButton = resolveModule('inventoryActionButton', '../inventory/action-button');
    const textField = resolveModule('inventoryTextField', '../inventory/text-field');
    const documents = new Map();
    const pending = new Map();
    const pendingViews = new Map();

    let docsEl = null;
    let fields = {};
    let resizeObserver = null;
    let sidebar = null;
    let reading = null;
    let currentPath = null;
    let api = null;

    function activeRecord() {
      const record = currentPath ? documents.get(currentPath) : null;
      return record?.pdfViewer ? record : null;
    }

    function scrollerOf(record) {
      return record.container.querySelector('.ide-pdf-viewer-scroll');
    }

    function setDirty(path, dirty) {
      const record = documents.get(path);
      if (!record || record.dirty === dirty) return;
      record.dirty = dirty;
      onDirtyChange(path, dirty);
    }

    const paneHost = createIdeDocumentPaneHost({
      getHost,
      log,
      paneClassName: 'ide-pdf-pane',
      dataset: { ideSaveShortcut: 'pane' },
      errorSelector: '.ide-pdf-error',
      buildMarkup: () => buildToolbarMarkup({ actionButton, textField })
        + '<div class="ide-pdf-error hidden" role="status"></div>'
        + '<div class="ide-pdf-body"><div class="ide-pdf-documents"></div></div>',
      onMount(paneEl, documentRef) {
        docsEl = paneEl.querySelector('.ide-pdf-documents');
        sidebar = createPdfSidebar({
          documentRef,
          log: paneHost.safeLog,
          onPage: (page) => { const record = activeRecord(); if (record) controls.changePage(record, page); },
          onDestination: (dest) => activeRecord()?.linkService.goToDestination(dest)?.catch?.((error) => {
            paneHost.safeLog('warn', 'ide.pdf.destination_failed', { message: String(error?.message || error) });
          }),
        });
        docsEl.before(sidebar.element);
        reading = createPdfReadingContext({ documentRef, hostEl: docsEl, log: paneHost.safeLog, canAsk, onAsk: (path) => onAsk(path) });
        fields = {
          pageFieldEl: paneEl.querySelector('[data-ide-pdf-page]'),
          pageReadoutEl: paneEl.querySelector('.ide-pdf-page-readout'),
          findFieldEl: paneEl.querySelector('[data-ide-pdf-find]'),
          findReadoutEl: paneEl.querySelector('.ide-pdf-find-readout'),
        };
        paneEl.addEventListener('click', controls.handleClick);
        paneEl.addEventListener('keydown', controls.handleKeydown);
        paneEl.addEventListener('focusout', controls.handleEditorInteraction);
        documentRef.addEventListener('pointerdown', controls.handleDocumentFocusMove, true);
        documentRef.addEventListener('focusin', controls.handleDocumentFocusMove, true);
        documentRef.addEventListener('pointerup', controls.handleEditorInteraction, true);
        documentRef.addEventListener('keyup', controls.handleEditorInteraction, true);
        const ResizeObserverRef = documentRef.defaultView?.ResizeObserver;
        if (typeof ResizeObserverRef === 'function') {
          resizeObserver = new ResizeObserverRef(controls.scheduleRefit);
          resizeObserver.observe(docsEl);
        }
        controls.refreshToolbar();
      },
      onDispose(paneEl, documentRef) {
        for (const candidate of [...pending.values()]) discardPending(candidate, null);
        for (const path of [...documents.keys()]) close(path);
        pendingViews.clear();
        resizeObserver?.disconnect();
        resizeObserver = null;
        controls.cancelRefit();
        sidebar?.dispose();
        reading?.dispose();
        sidebar = null;
        reading = null;
        if (paneEl && documentRef) {
          documentRef.removeEventListener('pointerdown', controls.handleDocumentFocusMove, true);
          documentRef.removeEventListener('focusin', controls.handleDocumentFocusMove, true);
          documentRef.removeEventListener('pointerup', controls.handleEditorInteraction, true);
          documentRef.removeEventListener('keyup', controls.handleEditorInteraction, true);
          paneEl.removeEventListener('click', controls.handleClick);
          paneEl.removeEventListener('keydown', controls.handleKeydown);
          paneEl.removeEventListener('focusout', controls.handleEditorInteraction);
        }
        docsEl = null;
        fields = {};
        currentPath = null;
      },
    });

    const saveState = createPdfSaveState({ isLive: (record) => documents.get(record.path) === record, onEdit, setDirty, log: paneHost.safeLog });
    const controls = createPdfControls({
      FIND_OPTIONS, keyAction, getPane: paneHost.getPane, getDocsEl: () => docsEl, getFields: () => fields,
      getSidebar: () => sidebar, getApi: () => api, isPaneVisible: paneHost.isVisible, activeRecord, scrollerOf,
      saveState, onSaveRequest, safeLog: paneHost.safeLog,
    });

    function isCurrent(record) {
      return (documents.get(record.path) === record || pending.get(record.path) === record)
        && paneHost.isCurrentGeneration(record.path, record.generation)
        && !record.destroyed;
    }

    function detachHelpers() {
      sidebar?.detach();
      reading?.detach();
    }

    function showError(message) {
      paneHost.ensurePane();
      detachHelpers();
      for (const record of documents.values()) {
        record.container?.classList.add('hidden');
      }
      currentPath = null;
      paneHost.showError(message);
      paneHost.showPane();
      controls.refreshToolbar();
    }

    function addBusListener(record, name, listener) {
      record.eventBus.on(name, listener);
      record.busListeners.push([name, listener]);
    }

    function refreshIfCurrent(record) {
      if (record.path === currentPath) controls.refreshToolbar();
    }

    function updateFindMatch(record, detail) {
      const count = detail?.matchesCount;
      if (!count) return;
      record.state.findMatch = { current: Number(count.current) || 0, total: Number(count.total) || 0 };
      refreshIfCurrent(record);
    }

    function bindViewerEvents(record) {
      addBusListener(record, 'pagechanging', (detail) => {
        record.state.pageNumber = Number(detail?.pageNumber) || record.pdfViewer.currentPageNumber || 1;
        sidebar?.setPage(record.path, record.state.pageNumber);
        reading?.setPage(record.path, record.state.pageNumber);
        refreshIfCurrent(record);
      });
      addBusListener(record, 'scalechanging', (detail) => {
        record.state.scale = detail?.presetValue || detail?.scale || record.pdfViewer.currentScaleValue;
        refreshIfCurrent(record);
      });
      addBusListener(record, 'updatefindmatchescount', (detail) => updateFindMatch(record, detail));
      addBusListener(record, 'updatefindcontrolstate', (detail) => updateFindMatch(record, detail));
      addBusListener(record, 'annotationeditormodechanged', (detail) => {
        if (record.editorSuspended) {
          if (detail?.mode !== record.modeValues.none) controls.applyEditorMode(record, 'none');
          return;
        }
        record.state.editorMode = record.modeNames.get(detail?.mode) || record.state.editorMode;
        refreshIfCurrent(record);
      });
      addBusListener(record, 'annotationeditorstateschanged', () => saveState.schedule(record));
    }

    function destroyRecord(record) {
      if (!record || record.destroyed) return;
      record.destroyed = true;
      record.resolvePagesInit?.();
      if (record.pdfDocument?.annotationStorage) {
        record.pdfDocument.annotationStorage.onSetModified = null;
      }
      for (const [name, listener] of record.busListeners || []) {
        record.eventBus?.off(name, listener);
      }
      try {
        record.pdfViewer?.cleanup();
        record.pdfViewer?.setDocument(null);
        record.linkService?.setDocument(null, null);
      } catch (error) {
        paneHost.safeLog('warn', 'ide.pdf.cleanup_failed', { path: record.path, message: String(error?.message || error) });
      }
      try {
        const destroyResult = record.loadingTask ? record.loadingTask.destroy() : record.pdfDocument?.destroy?.();
        destroyResult?.catch?.((error) => {
          paneHost.safeLog('warn', 'ide.pdf.destroy_failed', { path: record.path, message: String(error?.message || error) });
        });
      } catch (error) {
        paneHost.safeLog('warn', 'ide.pdf.destroy_failed', { path: record.path, message: String(error?.message || error) });
      }
      record.container?.remove();
    }

    function removeFailedRecord(record, failure) {
      if (documents.get(record.path) === record) documents.delete(record.path);
      if (pending.get(record.path) === record) pending.delete(record.path);
      destroyRecord(record);
      if (!documents.has(record.path) && currentPath === record.path) showError(failure.message);
      paneHost.safeLog('warn', 'ide.pdf.load_failed', { path: record.path, code: failure.code });
      return failure;
    }

    function discardPending(record, failure) {
      if (pending.get(record.path) === record) pending.delete(record.path);
      if (!documents.has(record.path)) paneHost.clearGeneration(record.path, record.generation);
      destroyRecord(record);
      return failure;
    }

    function failOrStale(record, failure) {
      return isCurrent(record)
        ? removeFailedRecord(record, failure)
        : discardPending(record, makeLoadFailure('document_stale'));
    }

    function createRecord(path, generation) {
      const documentRef = paneHost.getPane().ownerDocument;
      const container = documentRef.createElement('div');
      container.className = 'ide-pdf-doc hidden';
      container.innerHTML = '<div class="ide-pdf-viewer-scroll" tabindex="0"><div class="pdfViewer"></div></div>';
      docsEl.appendChild(container);
      return {
        path, generation, container, dirty: false, destroyed: false, loadingTask: null, pdfDocument: null,
        pdfViewer: null, linkService: null, eventBus: null, busListeners: [], resolvePagesInit: null,
        modeValues: null, modeNames: null, editorSuspended: false, savedHash: null, seenHash: null,
        exportedHash: null, storageCheckQueued: false, scroll: null, password: null, passwordRefused: false, isLocked: false,
        state: {
          pageNumber: 1, pageCount: 0, scale: 'page-width', editorMode: 'none', findQuery: '', findMatch: null,
          findOptions: { caseSensitive: false, entireWord: false, matchDiacritics: false },
        },
      };
    }

    async function load(path, source) {
      const paneEl = paneHost.ensurePane();
      if (!paneEl) return makeLoadFailure('document_engine_unavailable');
      const generation = paneHost.nextGeneration(path);
      const existing = documents.get(path);
      const staleCandidate = pending.get(path);
      if (staleCandidate) discardPending(staleCandidate, null);
      const record = createRecord(path, generation);
      record.password = existing?.password || null;
      pending.set(path, record);
      if (!existing) paneHost.clearError();

      if ((Number(source?.size) || 0) > MAX_PDF_BYTES) {
        return removeFailedRecord(record, makeLoadFailure('document_too_large'));
      }
      let bytes;
      try {
        bytes = decodeBase64(source?.base64);
      } catch (_error) {
        return removeFailedRecord(record, makeLoadFailure('document_corrupt'));
      }
      if (bytes.byteLength > MAX_PDF_BYTES) {
        return removeFailedRecord(record, makeLoadFailure('document_too_large'));
      }
      let modules;
      try {
        modules = await loadPdfjs();
      } catch (error) {
        paneHost.safeLog('warn', 'ide.pdf.engine_load_failed', { message: String(error?.message || error) });
        return failOrStale(record, makeLoadFailure('document_engine_unavailable'));
      }
      if (!isCurrent(record)) return discardPending(record, makeLoadFailure('document_stale'));

      const { pdfjs } = modules;
      try {
        record.loadingTask = pdfjs.getDocument({
          data: bytes, isEvalSupported: false,
          cMapUrl: repoUrl('node_modules/pdfjs-dist/cmaps/', paneEl.ownerDocument), cMapPacked: true,
          standardFontDataUrl: repoUrl('node_modules/pdfjs-dist/standard_fonts/', paneEl.ownerDocument),
          wasmUrl: repoUrl('node_modules/pdfjs-dist/wasm/', paneEl.ownerDocument),
          disableAutoFetch: true, enableXfa: false,
        });
        const lockSignal = new Promise((resolve) => {
          record.loadingTask.onPassword = (updatePassword, reason) => handlePassword(record, existing, modules, updatePassword, reason, resolve);
        });
        const parsed = await Promise.race([record.loadingTask.promise, lockSignal]);
        if (parsed === LOCKED) return commitLocked(record, existing, source, modules);
        record.pdfDocument = parsed;
        const refused = await checkParsed(record);
        if (refused) return refused;
      } catch (error) {
        return failOrStale(record, record.passwordRefused ? makeLoadFailure('document_unsupported') : classifyDocumentError(error));
      }
      if (typeof source?.shouldCommit === 'function' && source.shouldCommit() !== true) {
        return discardPending(record, makeLoadFailure('document_stale'));
      }
      return mountViewer(record, modules, commitRecord(record, existing));
    }

    function commitRecord(record, existing) {
      pending.delete(record.path);
      let reloadScale = null;
      if (existing) {
        leaveRecord(existing);
        record.scroll = existing.scroll;
        if (!existing.isLocked) {
          reloadScale = existing.state.scale;
          if (record.pdfDocument) record.state.pageNumber = Math.min(existing.state.pageNumber, record.pdfDocument.numPages);
        }
        setDirty(record.path, false);
        destroyRecord(existing);
      }
      documents.set(record.path, record);
      paneHost.clearError();
      reading?.reset(record.path);
      sidebar?.forget(record.path);
      return reloadScale;
    }

    async function checkParsed(record) {
      if (isCurrent(record)) await record.pdfDocument.getPage(1);
      if (!isCurrent(record)) return discardPending(record, makeLoadFailure('document_stale'));
      if ((Number(record.pdfDocument.numPages) || 0) > MAX_PDF_PAGES) {
        return removeFailedRecord(record, makeLoadFailure('document_too_large'));
      }
      return null;
    }

    function handlePassword(record, existing, modules, updatePassword, reason, lock) {
      if (record.destroyed) return;
      const incorrect = reason === (modules.pdfjs.PasswordResponses?.INCORRECT_PASSWORD ?? 2);
      if (record.password && !incorrect) {
        updatePassword(record.password);
        return;
      }
      record.password = null;
      if (existing && !existing.isLocked) {
        record.passwordRefused = true;
        record.loadingTask.destroy();
        return;
      }
      lock(LOCKED);
      openPasswordPrompt(record.container, { actionButton, textField, incorrect }).then((password) => {
        if (record.destroyed) return;
        record.password = password;
        updatePassword(password);
      });
      if (record.path === currentPath && paneHost.isVisible()) focusPasswordPrompt(record.container);
    }

    async function commitLocked(record, existing, source, modules) {
      if (!isCurrent(record)) return discardPending(record, makeLoadFailure('document_stale'));
      if (typeof source?.shouldCommit === 'function' && source.shouldCommit() !== true) {
        return discardPending(record, makeLoadFailure('document_stale'));
      }
      commitRecord(record, existing);
      record.isLocked = true;
      if (currentPath === record.path && paneHost.isVisible()) show(record.path);
      const isLive = () => !record.destroyed && documents.get(record.path) === record;
      record.loadingTask.promise.then(async (pdfDocument) => {
        if (!isLive()) return;
        record.generation = paneHost.nextGeneration(record.path);
        record.pdfDocument = pdfDocument;
        if (await checkParsed(record)) return;
        record.isLocked = false;
        closePasswordPrompt(record.container);
        await mountViewer(record, modules, null);
      }).catch((error) => {
        if (isLive()) removeFailedRecord(record, classifyDocumentError(error));
      });
      return { ok: true, pageCount: 0, locked: true };
    }

    async function mountViewer(record, modules, reloadScale) {
      const { path } = record;
      try {
        Object.assign(record, createViewerParts(modules, {
          container: scrollerOf(record),
          viewerElement: record.container.querySelector('.pdfViewer'),
        }));
        record.modeNames = new Map(Object.entries(record.modeValues).map(([name, value]) => [value, name]));
        record.state.pageCount = record.pdfDocument.numPages;
        saveState.track(record);
        bindViewerEvents(record);
        const pagesInit = new Promise((resolve) => {
          record.resolvePagesInit = resolve;
          addBusListener(record, 'pagesinit', resolve);
        });
        record.pdfViewer.setDocument(record.pdfDocument);
        record.linkService.setDocument(record.pdfDocument, null);
        await Promise.race([pagesInit, Promise.resolve(record.pdfViewer.pagesPromise).then(() => pagesInit)]);
        if (!isCurrent(record)) return makeLoadFailure('document_stale');
        record.state.scale = reloadScale || 'page-width';
      } catch (error) {
        paneHost.safeLog('warn', 'ide.pdf.viewer_init_failed', { message: String(error?.message || error) });
        if (!isCurrent(record)) return makeLoadFailure('document_stale');
        return removeFailedRecord(record, makeLoadFailure('document_engine_unavailable'));
      }
      if (currentPath === path && paneHost.isVisible()) show(path);
      return { ok: true, pageCount: record.state.pageCount };
    }

    function leaveRecord(record) {
      if (!record) return;
      controls.suspendEditing(record);
      if (paneHost.isVisible()) {
        const scroller = scrollerOf(record);
        record.scroll = { top: scroller.scrollTop, left: scroller.scrollLeft };
      }
    }

    function show(path) {
      const record = documents.get(path);
      if (!record || record.destroyed || !(record.pdfViewer || record.isLocked) || !paneHost.ensurePane()) return false;
      if (currentPath !== path) {
        leaveRecord(activeRecord());
        if (fields.findFieldEl) fields.findFieldEl.value = record.state.findQuery;
      }
      currentPath = path;
      paneHost.clearError();
      paneHost.showOnlyContainer(documents.values(), record);
      paneHost.showPane();
      if (record.isLocked) {
        detachHelpers();
        controls.refreshToolbar();
        focusPasswordPrompt(record.container);
        return true;
      }
      sidebar?.attach(path, { pdfDocument: record.pdfDocument, pageCount: record.state.pageCount, pageNumber: record.state.pageNumber });
      reading?.attach(path, {
        pdfDocument: record.pdfDocument, viewerEl: record.container.querySelector('.pdfViewer'),
        pageCount: record.state.pageCount, pageNumber: record.state.pageNumber,
      });
      const view = pendingViews.get(path);
      pendingViews.delete(path);
      if (view?.zoom) record.state.scale = view.zoom;
      record.pdfViewer.currentScaleValue = record.state.scale;
      record.pdfViewer.update();
      if (view?.page) {
        record.scroll = null;
        controls.changePage(record, view.page);
      }
      if (record.scroll) {
        const scroller = scrollerOf(record);
        scroller.scrollTop = record.scroll.top;
        scroller.scrollLeft = record.scroll.left;
        record.scroll = null;
      }
      if (docsEl.contains(paneHost.getPane().ownerDocument.activeElement)) controls.resumeEditing(record);
      controls.refreshToolbar();
      return true;
    }

    function hide() {
      leaveRecord(activeRecord());
      detachHelpers();
      paneHost.hidePane();
    }

    function close(path) {
      paneHost.clearGeneration(path);
      pendingViews.delete(path);
      const candidate = pending.get(path);
      if (candidate) discardPending(candidate, null);
      const record = documents.get(path);
      if (!record) return;
      setDirty(path, false);
      documents.delete(path);
      sidebar?.forget(path);
      reading?.forget(path);
      destroyRecord(record);
      if (currentPath === path) {
        currentPath = null;
        paneHost.hidePane();
        controls.refreshToolbar();
      }
    }

    function hasDocument(path) {
      const record = documents.get(path);
      return Boolean(record && !record.destroyed && (record.pdfDocument || record.isLocked));
    }

    function getReadingContext(path, options) {
      const record = documents.get(path);
      return record?.pdfViewer && !record.destroyed ? reading?.getContext(path, options) || null : null;
    }

    function isDirty(path) {
      return Boolean(documents.get(path)?.dirty);
    }

    function markSaved(path) {
      const record = documents.get(path);
      if (record?.pdfViewer) saveState.markSaved(record);
    }

    async function exportBytes(path) {
      const record = documents.get(path);
      if (!record?.pdfViewer || record.destroyed) return null;
      return encodeBase64(await saveState.exportData(record));
    }

    function getViewPosition(path) {
      return formatViewPosition(documents.get(path), pendingViews.get(path));
    }

    function restoreViewPosition(path, position) {
      const page = Number.isSafeInteger(position?.page) && position.page >= 1 ? position.page : null;
      const zoom = isZoomValue(position?.zoom) ? position.zoom : null;
      if (!page && !zoom) return false;
      pendingViews.set(path, { page, zoom });
      if (path === currentPath && paneHost.isVisible()) show(path);
      return true;
    }

    function getState(path) {
      return formatRecordState(documents.get(path)?.state);
    }

    function dispose() {
      paneHost.dispose();
    }

    api = {
      load, show, hide, close, hasDocument, isDirty, markSaved, exportBytes,
      getState, getReadingContext, getViewPosition, restoreViewPosition, dispose,
    };
    return api;
  }

  return { createIdePdfPane };
});
