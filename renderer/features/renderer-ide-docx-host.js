/* renderer/features/renderer-ide-docx-host.js - preservation-first DOCX
 * editing pane for the Workspace IDE document host. Editing, selection,
 * formatting, and image insertion live in renderer-ide-docx-editing.js; shared
 * DOM lifecycle and generation gating live in renderer-ide-document-pane-host.js. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeDocxHost = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const MAX_MEDIA_BYTES = 32 * 1024 * 1024;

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
  const { createDocxEditingController } = resolveModule('rendererIdeDocxEditing', './renderer-ide-docx-editing');
  const packageUtils = resolveModule('rendererIdeDocxPackage', './renderer-ide-docx-package');
  const viewsUtils = resolveModule('rendererIdeDocxViews', './renderer-ide-docx-views');
  const { decodeBase64, encodeBase64 } = resolveModule('rendererBytesBase64', '../shared/bytes-base64');

  function createIdeDocxPane(deps) {
    const getHost = typeof deps?.getHost === 'function' ? deps.getHost : () => null;
    const onDirtyChange = typeof deps?.onDirtyChange === 'function' ? deps.onDirtyChange : () => {};
    const onSaveRequest = typeof deps?.onSaveRequest === 'function' ? deps.onSaveRequest : () => {};
    const onEdit = typeof deps?.onEdit === 'function' ? deps.onEdit : () => {};
    const log = typeof deps?.log === 'function' ? deps.log : () => {};
    const zipUtils = deps?.zipUtils || resolveModule('rendererIdeDocxZip', './renderer-ide-docx-zip');
    const modelUtils = deps?.modelUtils || resolveModule('rendererIdeDocxModel', './renderer-ide-docx-model');
    const richUtils = deps?.richUtils || resolveModule('rendererIdeDocxRich', './renderer-ide-docx-rich');
    const renderUtils = deps?.renderUtils || resolveModule('rendererIdeDocxRender', './renderer-ide-docx-render');
    const imageTypes = resolveModule('rendererIdeDocxImageModel', './renderer-ide-docx-image-model').IMAGE_TYPES || {};
    const mimeByExtension = Object.fromEntries(Object.entries(imageTypes).map(([mime, extension]) => [extension, mime]));
    mimeByExtension.jpeg = 'image/jpeg';
    const actionButton = resolveModule('inventoryActionButton', '../inventory/action-button');
    const fileInput = resolveModule('inventoryFileInput', '../inventory/file-input');
    const documents = new Map();

    let documentsEl = null;
    let notesEl = null;
    let reviewEl = null;
    let currentPath = null;

    const views = viewsUtils.createDocxViews({
      ...deps, onSaveRequest, log, exportBytes,
      getPane: () => paneHost.getPane(), getCurrentPath: () => currentPath, getRecord: (path) => documents.get(path) || null,
    });

    function paragraphElement(record, blockId) {
      const id = String(blockId ?? '').replace(/["\\]/g, '\\$&');
      return record.container.querySelector(`.ide-docx-p[data-block="${id}"]`);
    }

    function syncDirty(record) {
      const next = record.model.isDirty();
      if (record.dirty === next) return;
      record.dirty = next;
      onDirtyChange(record.path, next);
    }

    function renderAll(record) {
      record.container.replaceChildren(renderUtils.renderRegions(record.container.ownerDocument, record.model.getRegions()));
      editing.restoreSelectedImage(record);
    }

    function renderParagraph(record, blockId) {
      const oldParagraph = paragraphElement(record, blockId);
      const block = record.model.getBlock(blockId);
      if (!oldParagraph || !block || (oldParagraph.dataset.listKey || '') !== renderUtils.listKey(block.list)) {
        renderAll(record);
        return;
      }
      const paragraph = renderUtils.renderBlocks(record.container.ownerDocument, [block]).firstChild;
      if (block.list) paragraph.dataset.listLabel = oldParagraph.dataset.listLabel;
      oldParagraph.replaceWith(paragraph);
      if (editing.getSelectedImageBlockId() === blockId) editing.restoreSelectedImage(record);
    }

    function refreshNotes(record) {
      const noteLabels = {
        fields: jt('ide.docx.note.fields', 'fields'),
        footnotes: jt('ide.docx.note.footnotes', 'footnotes'),
        comments: jt('ide.docx.note.comments', 'comments'),
        trackedChanges: jt('ide.docx.note.trackedChanges', 'tracked changes'),
        contentControls: jt('ide.docx.note.contentControls', 'content controls'),
        textBoxes: jt('ide.docx.note.textBoxes', 'text boxes'),
        math: jt('ide.docx.note.math', 'math'),
        nestedTables: jt('ide.docx.note.nestedTables', 'nested tables'),
      };
      const notes = record.model.getUnsupportedNotes();
      reviewEl.classList.toggle('hidden', !record.locked);
      notesEl.classList.toggle('hidden', notes.length === 0);
      notesEl.textContent = notes.length ? jt(
        'ide.docx.preservedNotice',
        'Some content is preserved but not editable here: {items}.',
        { items: notes.map((item) => noteLabels[item] || item).join(', ') },
      ) : '';
    }

    function toolbarButton(action, label, title) {
      return actionButton({
        plain: true,
        className: 'ide-docx-action',
        label,
        title,
        ariaLabel: title,
        ariaPressed: false,
        dataset: { 'ide-docx-action': action },
      });
    }

    function buildToolbarMarkup() {
      return '<div class="ide-docx-toolbar" role="toolbar">'
        + toolbarButton('bold', jt('ide.docx.boldShort', 'B'), jt('ide.docx.bold', 'Bold'))
        + toolbarButton('italic', jt('ide.docx.italicShort', 'I'), jt('ide.docx.italic', 'Italic'))
        + toolbarButton('underline', jt('ide.docx.underlineShort', 'U'), jt('ide.docx.underline', 'Underline'))
        + '<span class="ide-docx-toolbar-separator" aria-hidden="true"></span>'
        + toolbarButton('bullets', jt('ide.docx.bullets', 'Bullets'), jt('ide.docx.bullets', 'Bullets'))
        + toolbarButton('numbering', jt('ide.docx.numbering', 'Numbering'), jt('ide.docx.numbering', 'Numbering'))
        + '<span class="ide-docx-toolbar-separator" aria-hidden="true"></span>'
        + toolbarButton('insertImage', jt('ide.docx.insertImage', 'Insert image'), jt('ide.docx.insertImage', 'Insert image'))
        + toolbarButton('imageSmaller', '−', jt('ide.docx.imageSmaller', 'Make image smaller'))
        + toolbarButton('imageLarger', '+', jt('ide.docx.imageLarger', 'Make image larger'))
        + '<span class="ide-docx-toolbar-separator" aria-hidden="true"></span>'
        + toolbarButton('undo', jt('ide.docx.undo', 'Undo'), jt('ide.docx.undo', 'Undo'))
        + toolbarButton('redo', jt('ide.docx.redo', 'Redo'), jt('ide.docx.redo', 'Redo'))
        + '</div>';
    }

    const paneHost = createIdeDocumentPaneHost({
      getHost,
      log,
      paneClassName: 'ide-docx-pane',
      buildMarkup: () => views.barMarkup() + buildToolbarMarkup()
        + '<div class="ide-docx-notes hidden" role="status"></div>'
        + '<div class="ide-docx-notes ide-docx-review-lock hidden" role="status"><span class="ide-docx-review-lock-text"></span>'
        + actionButton({
          plain: true, className: 'ide-docx-action ide-docx-review-unlock', label: jt('ide.docx.reviewEditAnyway', 'Edit anyway'),
          dataset: { 'ide-docx-action': 'editAnyway' },
        }) + '</div>'
        + '<div class="ide-docx-documents"></div>',
      onMount(paneEl, documentRef) {
        paneEl.prepend(fileInput(documentRef, {
          className: 'ide-docx-image-input', accept: Object.keys(imageTypes).join(','), hidden: true,
        }));
        notesEl = paneEl.querySelector('.ide-docx-notes');
        reviewEl = paneEl.querySelector('.ide-docx-review-lock');
        reviewEl.querySelector('.ide-docx-review-lock-text').textContent = jt('ide.docx.reviewLocked',
          'This document tracks changes. Edits made here are not recorded as revisions, so reviewers will not see them as changes.');
        documentsEl = paneEl.querySelector('.ide-docx-documents');
        views.mount();
        paneEl.addEventListener('click', editing.handleToolbarClick);
        paneEl.addEventListener('mousedown', handleToolbarMouseDown);
        paneEl.querySelector('.ide-docx-image-input')?.addEventListener('change', editing.handleImageInput);
        documentRef.addEventListener('selectionchange', refreshToolbar);
      },
      onDispose(paneEl, documentRef) {
        editing.endTyping();
        for (const path of [...documents.keys()]) close(path);
        views.dispose();
        paneEl?.removeEventListener('click', editing.handleToolbarClick);
        paneEl?.removeEventListener('mousedown', handleToolbarMouseDown);
        documentRef?.removeEventListener('selectionchange', refreshToolbar);
        documentsEl = null;
        notesEl = null;
        reviewEl = null;
        currentPath = null;
      },
    });

    function selectionProperty(record, resolved, block, property) {
      if (!resolved?.sameBlock || !block?.runs) return false;
      if (resolved.collapsed) {
        let offset = 0;
        const run = block.runs.find((item) => {
          const end = offset + item.text.length;
          const match = resolved.anchor.offset > offset && resolved.anchor.offset <= end;
          offset = end;
          return match;
        }) || block.runs[0];
        return run?.[property] === true;
      }
      const range = editing.orderedRange(record, resolved);
      let offset = 0;
      const selected = block.runs.filter((run) => {
        const start = offset;
        offset += run.text.length;
        return run.kind === 'text' && start < range.end.offset && offset > range.start.offset;
      });
      return selected.length > 0 && selected.every((run) => run[property] === true);
    }

    function refreshToolbar() {
      const paneEl = paneHost.getPane();
      if (!paneEl || paneEl.classList.contains('hidden')) return;
      const record = currentPath ? documents.get(currentPath) : null;
      const resolved = record ? editing.currentSelection(record) : null;
      const block = resolved?.sameBlock ? record.model.getBlock(resolved.anchor.blockId) : null;
      const listKind = resolved ? record.model.getListInfo(resolved.anchor.blockId)?.kind : null;
      const selectedImage = editing.getSelectedImage();
      const values = {
        bold: selectionProperty(record, resolved, block, 'bold'),
        italic: selectionProperty(record, resolved, block, 'italic'),
        underline: selectionProperty(record, resolved, block, 'underline'),
        bullets: listKind === 'bullet',
        numbering: listKind === 'number',
      };
      for (const button of paneEl.querySelectorAll('.ide-docx-toolbar [data-ide-docx-action]')) {
        const action = button.dataset.ideDocxAction;
        if (Object.hasOwn(values, action)) button.setAttribute('aria-pressed', String(values[action]));
        let disabled = record?.locked === true;
        if (['imageSmaller', 'imageLarger'].includes(action)) disabled ||= !selectedImage || selectedImage.path !== currentPath;
        if (['bullets', 'numbering'].includes(action)) {
          disabled ||= !record || !resolved || record.model.canSetList?.(resolved.anchor.blockId) === false;
        }
        button.disabled = disabled;
      }
    }

    function unlockForEditing(record) {
      record.locked = false;
      record.reviewOptIn = true;
      record.container.setAttribute('contenteditable', 'true');
      refreshNotes(record);
      refreshToolbar();
      record.container.focus?.();
    }

    function handleToolbarMouseDown(event) {
      if (event.target?.closest?.('[data-ide-docx-action]')) event.preventDefault();
    }

    const editing = createDocxEditingController({
      documents,
      renderUtils,
      imageTypes,
      encodeBase64,
      getPane: paneHost.getPane,
      getNotesEl: () => notesEl,
      getCurrentPath: () => currentPath,
      isDisposed: paneHost.isDisposed,
      onSaveRequest,
      onEdit,
      syncDirty,
      renderAll,
      renderParagraph,
      paragraphElement,
      refreshNotes,
      refreshToolbar,
      unlockForEditing,
    });

    function makeFailure(code, message) {
      const defaults = {
        document_corrupt: jt('ide.docx.corrupt', 'Could not open this Word document because it is corrupted or incomplete.'),
        document_unsupported: jt('ide.docx.unsupported', 'This Word document is not supported.'),
        document_too_large: jt('ide.docx.tooLarge', 'This Word document is too large to open.'),
      };
      return { ok: false, code, message: message || defaults[code] };
    }

    function classifyError(error) {
      return makeFailure({ zip_too_large: 'document_too_large', zip_unsupported: 'document_unsupported' }[error?.code] || 'document_corrupt');
    }

    async function readOptionalText(zip, name) {
      return zip.entries.has(name) ? zipUtils.readEntryText(zip, name) : null;
    }

    async function readMedia(zip) {
      const media = new Map();
      let total = 0;
      for (const name of zip.order) {
        if (!name.startsWith('word/media/')) continue;
        const mime = mimeByExtension[name.split('.').pop().toLowerCase()] || '';
        const entry = zip.entries.get(name);
        if (!mime || !entry) continue;
        if (total + entry.uncompressedSize > MAX_MEDIA_BYTES) break;
        const bytes = await zipUtils.readEntryBytes(zip, name);
        total += bytes.length;
        media.set(name, { mime, base64: encodeBase64(bytes) });
      }
      return media;
    }

    function createContainer(path, documentRef) {
      const container = documentRef.createElement('div');
      container.className = 'ide-docx-doc hidden';
      container.setAttribute('contenteditable', 'true');
      container.setAttribute('spellcheck', 'true');
      container.dataset.path = path;
      const listeners = {
        beforeinput: (event) => editing.handleBeforeInput(path, event),
        keydown: (event) => editing.handleKeydown(path, event),
        compositionstart: () => editing.handleCompositionStart(path),
        compositionend: (event) => editing.handleCompositionEnd(path, event),
        click: (event) => editing.handleDocumentClick(path, event),
      };
      for (const [type, listener] of Object.entries(listeners)) container.addEventListener(type, listener);
      documentsEl.appendChild(container);
      return { container, listeners };
    }

    function removeRecord(record) {
      if (!record) return;
      for (const [type, listener] of Object.entries(record.listeners)) record.container.removeEventListener(type, listener);
      record.container.remove();
      record.mediaUrls.revoke();
    }

    async function load(path, source) {
      const normalizedPath = String(path || '');
      const root = paneHost.ensurePane();
      if (!normalizedPath || !root) return makeFailure('document_unsupported');
      const documentRef = root.ownerDocument;
      const windowRef = documentRef.defaultView;
      const Parser = windowRef?.DOMParser;
      const Serializer = windowRef?.XMLSerializer;
      const token = paneHost.nextGeneration(normalizedPath);
      const isCurrent = () => paneHost.isCurrentGeneration(normalizedPath, token);
      const mediaUrls = packageUtils.createMediaUrls(windowRef, decodeBase64);
      let zip;
      let model;
      let reviewed;
      let bytes;
      try {
        bytes = decodeBase64(source?.base64);
        zip = await zipUtils.readZip(bytes);
        if (!zip.entries.has('word/document.xml')) {
          return makeFailure('document_unsupported', jt('ide.docx.notWordDocument', 'not a Word document'));
        }
        const documentXml = await zipUtils.readEntryText(zip, 'word/document.xml');
        const numberingXml = await readOptionalText(zip, 'word/numbering.xml');
        const relsXml = await readOptionalText(zip, 'word/_rels/document.xml.rels');
        const settingsXml = await readOptionalText(zip, 'word/settings.xml');
        const media = await readMedia(zip);
        const relatedParts = [];
        const discovered = richUtils.discoverRelatedParts({ documentXml, relsXml, DOMParser: Parser });
        for (const descriptor of discovered) {
          if (!zip.entries.has(descriptor.path)) continue;
          relatedParts.push({
            ...descriptor,
            xml: await zipUtils.readEntryText(zip, descriptor.path),
            relsXml: await readOptionalText(zip, descriptor.relsPath),
          });
        }
        model = richUtils.createCompositeDocxModel({
          documentXml, numberingXml, relsXml, media, mediaUrl: mediaUrls.get, relatedParts, occupiedNames: new Set(zip.entries.keys()),
          DOMParser: Parser, XMLSerializer: Serializer, createDocxModel: modelUtils.createDocxModel,
        });
        reviewed = packageUtils.tracksRevisions(settingsXml, Parser) || model.getUnsupportedNotes().includes('trackedChanges');
      } catch (error) {
        mediaUrls.revoke();
        paneHost.safeLog('WARN', 'ide.docx_load_failed', { path: normalizedPath, code: error?.code || 'unknown' });
        return classifyError(error);
      }
      if (!isCurrent() || (typeof source?.shouldCommit === 'function' && source.shouldCommit() !== true)) {
        if (isCurrent() && !documents.has(normalizedPath)) paneHost.clearGeneration(normalizedPath, token);
        mediaUrls.revoke();
        return makeFailure('document_stale', jt('ide.docx.staleReload', 'The document changed before the reload could be applied.'));
      }
      editing.endTyping();
      const existing = documents.get(normalizedPath);
      const wasVisible = currentPath === normalizedPath && paneHost.isVisible();
      if (existing?.dirty) onDirtyChange(normalizedPath, false);
      removeRecord(existing);
      views.release(normalizedPath);
      const handlers = createContainer(normalizedPath, documentRef);
      const reviewOptIn = existing?.reviewOptIn === true;
      const record = {
        path: normalizedPath, zip, model, mediaUrls, dirty: false, stateVersion: model.getStateVersion(),
        sourceBytes: bytes, sourceVersion: model.getStateVersion(),
        locked: reviewed && !reviewOptIn, reviewOptIn, ...handlers,
      };
      record.container.setAttribute('contenteditable', String(!record.locked));
      documents.set(normalizedPath, record);
      renderAll(record);
      if (wasVisible) show(normalizedPath);
      return { ok: true };
    }

    function show(path) {
      const normalizedPath = String(path || '');
      const record = documents.get(normalizedPath);
      if (!record || !paneHost.ensurePane()) return false;
      currentPath = normalizedPath;
      paneHost.showOnlyContainer(documents.values(), record);
      refreshNotes(record);
      paneHost.showPane();
      refreshToolbar();
      views.show(normalizedPath);
      return true;
    }

    function hide() {
      paneHost.hidePane();
    }

    function close(path) {
      const normalizedPath = String(path || '');
      paneHost.clearGeneration(normalizedPath);
      const record = documents.get(normalizedPath);
      if (!record) return;
      editing.endTypingForRecord(record);
      if (record.dirty) onDirtyChange(normalizedPath, false);
      editing.clearSelectedImageForPath(normalizedPath);
      documents.delete(normalizedPath);
      removeRecord(record);
      views.release(normalizedPath);
      if (currentPath === normalizedPath) {
        currentPath = null;
        paneHost.hidePane();
        if (notesEl) notesEl.textContent = '';
      }
    }

    function hasDocument(path) {
      return documents.has(String(path || ''));
    }

    function isDirty(path) {
      return documents.get(String(path || ''))?.model.isDirty() === true;
    }

    function markSaved(path) {
      const record = documents.get(String(path || ''));
      if (!record) return;
      editing.endTypingForRecord(record);
      record.model.markSaved();
      syncDirty(record);
    }

    async function exportBytes(path) {
      const record = documents.get(String(path || ''));
      if (!record) return null;
      editing.endTypingForRecord(record);
      const windowRef = record.container.ownerDocument.defaultView;
      const { replacements, media, newNumberingPart } = record.model.serialize();
      for (const [name, item] of media) replacements.set(name, decodeBase64(item.base64));
      if (newNumberingPart || media.size) {
        await packageUtils.patchPackageParts({
          zip: record.zip, zipUtils, replacements, Parser: windowRef.DOMParser, Serializer: windowRef.XMLSerializer,
          numbering: newNumberingPart, media,
        });
      }
      const bytes = await zipUtils.writeZip(record.zip, replacements);
      return encodeBase64(bytes);
    }

    function dispose() {
      paneHost.dispose();
    }

    return { load, show, hide, close, hasDocument, isDirty, markSaved, exportBytes, dispose };
  }

  return { createIdeDocxPane };
});
