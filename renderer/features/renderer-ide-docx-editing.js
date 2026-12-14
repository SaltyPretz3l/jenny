/* renderer/features/renderer-ide-docx-editing.js - selection, typing,
 * formatting, list, IME composition, and image-insertion editing controller
 * for the Workspace IDE DOCX pane (renderer-ide-docx-host.js). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeDocxEditing = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const MAX_INSERT_IMAGE_BYTES = 10 * 1024 * 1024;

  // UTF-16 length of the code point that ends (backward) or starts at `offset`,
  // so Backspace/Delete never strands half of a surrogate pair.
  function codePointLength(text, offset, backward) {
    const index = backward ? offset - 2 : offset;
    const high = text.charCodeAt(index);
    const low = text.charCodeAt(index + 1);
    return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff ? 2 : 1;
  }

  function createDocxEditingController(ctx) {
    const {
      documents,
      renderUtils,
      imageTypes,
      encodeBase64,
      getPane,
      getNotesEl,
      getCurrentPath,
      isDisposed,
      onSaveRequest,
      onEdit,
      syncDirty,
      renderAll,
      renderParagraph,
      paragraphElement,
      refreshNotes,
      refreshToolbar,
    } = ctx;

    const imageInvalidMessage = () => jt('ide.docx.imageInvalid', 'Choose a valid PNG, JPEG, GIF, WebP, or BMP image.');
    const imageTooLargeMessage = () => jt('ide.docx.imageTooLarge', 'Choose an image smaller than 10 MiB.');

    let typing = null;
    let imageInsertion = null;
    let selectedImage = null;

    function restoreCaret(record, point) {
      if (!point) return;
      renderUtils.setCaret(record.container.ownerDocument, paragraphElement(record, point.blockId), point.offset);
      refreshToolbar();
    }

    // Every real model change is an edit (the save path fences on it), even
    // one that undoes back to the saved state. While a typing burst keeps an
    // already-dirty document dirty, the full dirty comparison waits for the
    // burst to end (endTyping) instead of serializing on every keystroke.
    function setDirty(record) {
      const version = record.model.getStateVersion();
      if (version === record.stateVersion) return;
      record.stateVersion = version;
      onEdit(record.path);
      if (record.dirty && typing?.record === record) return;
      syncDirty(record);
    }

    function endTyping() {
      if (!typing) return;
      const { record } = typing;
      clearTimeout(typing.timer);
      typing = null;
      record.model.endTransaction();
      if (documents.get(record.path) === record) syncDirty(record);
    }

    function endTypingForRecord(record) {
      if (typing?.record === record) endTyping();
    }

    function useTypingTransaction(record, blockId) {
      const value = String(blockId || '');
      const owner = value.includes('::') ? value.split('::')[0] : 'body';
      if (typing?.record !== record || typing?.owner !== owner) endTyping();
      if (!typing) {
        record.model.beginTransaction();
        typing = { record, owner, timer: null };
      }
      clearTimeout(typing.timer);
      typing.timer = setTimeout(endTyping, 400);
    }

    function atomic(record, operation) {
      endTyping();
      record.model.beginTransaction();
      try {
        return operation();
      } finally {
        record.model.endTransaction();
      }
    }

    function currentSelection(record) {
      const selection = record.container.ownerDocument.defaultView.getSelection();
      if (!selection?.anchorNode || !record.container.contains(selection.anchorNode)
        || !record.container.contains(selection.focusNode)) return null;
      return renderUtils.resolveSelection(selection);
    }

    function orderedRange(record, resolved) {
      if (!resolved) return null;
      if (resolved.sameBlock) {
        const start = Math.min(resolved.anchor.offset, resolved.focus.offset);
        const end = Math.max(resolved.anchor.offset, resolved.focus.offset);
        return { start: { blockId: resolved.anchor.blockId, offset: start }, end: { blockId: resolved.anchor.blockId, offset: end } };
      }
      const anchor = paragraphElement(record, resolved.anchor.blockId);
      const focus = paragraphElement(record, resolved.focus.blockId);
      if (!anchor || !focus) return null;
      return anchor.compareDocumentPosition(focus) & 4 /* DOCUMENT_POSITION_FOLLOWING */
        ? { start: resolved.anchor, end: resolved.focus }
        : { start: resolved.focus, end: resolved.anchor };
    }

    function deleteSelection(record, resolved) {
      const range = orderedRange(record, resolved);
      if (!range || (range.start.blockId === range.end.blockId && range.start.offset === range.end.offset)) return null;
      if (range.start.blockId === range.end.blockId) {
        record.model.deleteRange(range.start.blockId, range.start.offset, range.end.offset);
        return { point: range.start, structural: false };
      }
      const startElement = paragraphElement(record, range.start.blockId);
      const endElement = paragraphElement(record, range.end.blockId);
      if (!startElement || startElement.parentElement !== endElement?.parentElement) return null;
      const siblings = Array.from(startElement.parentElement.children);
      const startIndex = siblings.indexOf(startElement);
      const endIndex = siblings.indexOf(endElement);
      if (startIndex < 0 || endIndex <= startIndex
        || siblings.slice(startIndex, endIndex + 1).some((item) => !item.classList.contains('ide-docx-p'))) return null;
      const mergeCount = endIndex - startIndex;
      const firstText = record.model.getParagraphText(range.start.blockId);
      if (range.start.offset < firstText.length) record.model.deleteRange(range.start.blockId, range.start.offset, firstText.length);
      // Block ids are positional among siblings: after each merge the next
      // paragraph takes over the id the first follower had.
      const nextId = siblings[startIndex + 1].dataset.block;
      for (let index = 0; index < mergeCount; index += 1) {
        const keep = index === mergeCount - 1 ? range.end.offset : record.model.getParagraphText(nextId).length;
        if (keep > 0) record.model.deleteRange(nextId, 0, keep);
        if (!record.model.mergeWithPrevious(nextId)) break;
      }
      return { point: range.start, structural: true };
    }

    // The selected image is tracked by (block, offset): a text edit in its
    // paragraph shifts that offset and a cross-paragraph edit renumbers blocks,
    // so either one drops the selection instead of retargeting a neighbour.
    function dropImageSelection(record, resolved) {
      if (selectedImage?.path !== record.path) return;
      if (!resolved.sameBlock || selectedImage.blockId === resolved.anchor.blockId) clearSelectedImage();
    }

    function applyInsert(record, resolved, text, coalesce) {
      if (!resolved) return;
      dropImageSelection(record, resolved);
      let result;
      const operation = () => {
        const deletion = resolved.collapsed ? null : deleteSelection(record, resolved);
        const point = deletion?.point || resolved.anchor;
        if (!point || (!resolved.sameBlock && !deletion)) return null;
        // The model drops characters XML cannot carry: the caret follows what it inserted.
        const inserted = record.model.insertText(point.blockId, point.offset, text) || 0;
        return { point: { blockId: point.blockId, offset: point.offset + inserted }, structural: deletion?.structural === true };
      };
      if (resolved.collapsed && coalesce) {
        useTypingTransaction(record, resolved.anchor.blockId);
        result = operation();
      } else {
        result = atomic(record, operation);
      }
      if (!result) return;
      if (result.structural) renderAll(record);
      else renderParagraph(record, result.point.blockId);
      restoreCaret(record, result.point);
      setDirty(record);
    }

    function neighboringParagraph(record, blockId, direction) {
      const element = paragraphElement(record, blockId);
      let sibling = element?.[direction] || null;
      while (sibling && !sibling.classList.contains('ide-docx-p')) sibling = sibling[direction];
      return sibling?.dataset.block ? { id: sibling.dataset.block, length: record.model.getParagraphText(sibling.dataset.block).length } : null;
    }

    function applyDelete(record, resolved, backward) {
      if (!resolved) return;
      if (!resolved.collapsed) {
        dropImageSelection(record, resolved);
        const result = atomic(record, () => deleteSelection(record, resolved));
        if (!result) return;
        if (result.structural) renderAll(record);
        else renderParagraph(record, result.point.blockId);
        restoreCaret(record, result.point);
        setDirty(record);
        return;
      }
      const point = resolved.anchor;
      const text = record.model.getParagraphText(point.blockId);
      const inBlock = backward ? point.offset > 0 : point.offset < text.length;
      if (inBlock) dropImageSelection(record, resolved);
      if (backward && point.offset > 0) {
        const step = codePointLength(text, point.offset, true);
        useTypingTransaction(record, point.blockId);
        record.model.deleteRange(point.blockId, point.offset - step, point.offset);
        renderParagraph(record, point.blockId);
        restoreCaret(record, { blockId: point.blockId, offset: point.offset - step });
      } else if (!backward && point.offset < text.length) {
        useTypingTransaction(record, point.blockId);
        record.model.deleteRange(point.blockId, point.offset, point.offset + codePointLength(text, point.offset, false));
        renderParagraph(record, point.blockId);
        restoreCaret(record, point);
      } else if (backward && point.offset === 0) {
        endTyping();
        const previous = neighboringParagraph(record, point.blockId, 'previousElementSibling');
        const element = paragraphElement(record, point.blockId);
        const merged = previous ? record.model.mergeWithPrevious(point.blockId) : null;
        if (merged) {
          patchOrRenderAll(record, renderUtils.patchMerge(element, merged), merged);
          restoreCaret(record, { blockId: merged, offset: previous.length });
        }
      } else if (!backward && point.offset === text.length) {
        endTyping();
        const next = neighboringParagraph(record, point.blockId, 'nextElementSibling');
        const element = next && paragraphElement(record, next.id);
        const merged = next ? record.model.mergeWithPrevious(next.id) : null;
        if (merged) {
          patchOrRenderAll(record, renderUtils.patchMerge(element, merged), merged);
          restoreCaret(record, point);
        }
      }
      setDirty(record);
    }

    function applySplit(record, resolved) {
      if (!resolved) return;
      const result = atomic(record, () => {
        const deletion = resolved.collapsed ? null : deleteSelection(record, resolved);
        const point = deletion?.point || resolved.anchor;
        if (!point || (!resolved.sameBlock && !deletion)) return null;
        const newId = record.model.splitParagraph(point.blockId, point.offset);
        return newId ? { blockId: newId, offset: 0, from: point.blockId, structural: deletion?.structural === true } : null;
      });
      if (!result) return;
      const halves = [record.model.getBlock(result.from), record.model.getBlock(result.blockId)];
      patchOrRenderAll(record, !result.structural
        && renderUtils.patchSplit(record.container.ownerDocument, paragraphElement(record, result.from), halves));
      restoreCaret(record, result);
      setDirty(record);
    }

    function patchOrRenderAll(record, patched, mergedId) {
      if (!patched) {
        renderAll(record);
        return;
      }
      if (selectedImage?.path === record.path) {
        const image = record.container.querySelector('.ide-docx-img.is-selected');
        if (image) selectedImage.blockId = image.closest('.ide-docx-p')?.dataset.block;
        else selectedImage = null;
      }
      if (mergedId) renderParagraph(record, mergedId);
    }

    function applyFormat(record, property) {
      endTyping();
      const resolved = currentSelection(record);
      if (!resolved || resolved.collapsed || !resolved.sameBlock) return;
      const range = orderedRange(record, resolved);
      record.model.toggleRunProperty(range.start.blockId, range.start.offset, range.end.offset, property);
      renderParagraph(record, range.start.blockId);
      const paragraph = paragraphElement(record, range.start.blockId);
      renderUtils.setCaret(record.container.ownerDocument, paragraph, range.end.offset);
      setDirty(record);
      refreshToolbar();
    }

    function applyList(record, kind) {
      endTyping();
      const resolved = currentSelection(record);
      const blockId = resolved?.anchor.blockId;
      if (!blockId) return;
      const current = record.model.getListInfo(blockId)?.kind || null;
      record.model.setList(blockId, current === kind ? null : kind);
      renderAll(record);
      restoreCaret(record, resolved.anchor);
      setDirty(record);
    }

    function applyHistory(record, redo) {
      endTyping();
      const point = currentSelection(record)?.anchor || null;
      const changed = redo ? record.model.redo() : record.model.undo();
      if (!changed) return;
      renderAll(record);
      restoreCaret(record, point);
      setDirty(record);
    }

    function clearSelectedImage() {
      getPane()?.querySelectorAll('.ide-docx-img.is-selected').forEach((image) => image.classList.remove('is-selected'));
      selectedImage = null;
      refreshToolbar();
    }

    function clearSelectedImageForPath(path) {
      if (selectedImage?.path === path) selectedImage = null;
    }

    function getSelectedImageBlockId() {
      return selectedImage?.blockId || null;
    }

    function restoreSelectedImage(record) {
      if (!selectedImage || selectedImage.path !== record.path) return;
      const paragraph = paragraphElement(record, selectedImage.blockId);
      const image = Array.from(paragraph?.querySelectorAll('.ide-docx-img') || [])
        .find((item) => Number(item.dataset.imageOffset) === selectedImage.offset);
      if (!image) {
        selectedImage = null;
        return;
      }
      image.classList.add('is-selected');
      // Attribute reads: image.width right after a re-render forces a layout.
      selectedImage.width = Number(image.getAttribute('width')) || selectedImage.width;
      selectedImage.height = Number(image.getAttribute('height')) || selectedImage.height;
    }

    function handleDocumentClick(path, event) {
      const image = event.target?.closest?.('.ide-docx-img');
      const record = documents.get(path);
      if (!record || !image) {
        if (selectedImage?.path === path) clearSelectedImage();
        return;
      }
      getPane()?.querySelectorAll('.ide-docx-img.is-selected').forEach((item) => item.classList.remove('is-selected'));
      image.classList.add('is-selected');
      selectedImage = {
        path, blockId: image.closest('.ide-docx-p')?.dataset.block,
        offset: Number(image.dataset.imageOffset), width: image.width, height: image.height,
      };
      refreshToolbar();
    }

    function showImageError(message) {
      const notesEl = getNotesEl();
      if (!notesEl) return;
      notesEl.classList.remove('hidden');
      notesEl.textContent = message;
    }

    async function imageSize(windowRef, bytes, mime) {
      if (typeof windowRef.createImageBitmap !== 'function') return { width: 320, height: 180 };
      const bitmap = await windowRef.createImageBitmap(new windowRef.Blob([bytes], { type: mime }));
      const scale = Math.min(1, 640 / bitmap.width, 720 / bitmap.height);
      const result = { width: Math.max(24, Math.round(bitmap.width * scale)), height: Math.max(24, Math.round(bitmap.height * scale)) };
      bitmap.close?.();
      return result;
    }

    async function handleImageInput(event) {
      const file = event.target?.files?.[0];
      const insertion = imageInsertion;
      imageInsertion = null;
      if (event.target) event.target.value = '';
      if (!file || !insertion) return;
      if (!Object.hasOwn(imageTypes, file.type)) {
        showImageError(imageInvalidMessage());
        return;
      }
      if (!Number.isFinite(file.size) || file.size <= 0 || file.size > MAX_INSERT_IMAGE_BYTES) {
        showImageError(imageTooLargeMessage());
        return;
      }
      const record = documents.get(insertion.path);
      if (!record) return;
      const stale = () => documents.get(insertion.path) !== record || isDisposed();
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (stale()) return;
        if (!bytes.length || bytes.length > MAX_INSERT_IMAGE_BYTES) {
          showImageError(imageTooLargeMessage());
          return;
        }
        const size = await imageSize(record.container.ownerDocument.defaultView, bytes, file.type);
        if (stale()) return;
        const added = atomic(record, () => record.model.insertImage(insertion.point.blockId, insertion.point.offset, {
          mime: file.type, base64: encodeBase64(bytes),
          widthPx: size.width, heightPx: size.height, name: file.name,
        }));
        if (!added) throw new Error('image rejected');
        selectedImage = { path: record.path, blockId: insertion.point.blockId, offset: insertion.point.offset, ...size };
        renderParagraph(record, insertion.point.blockId);
        restoreCaret(record, { blockId: insertion.point.blockId, offset: insertion.point.offset + 1 });
        setDirty(record);
      } catch (_error) {
        if (stale()) return;
        showImageError(imageInvalidMessage());
      }
    }

    function resizeSelectedImage(record, scale) {
      if (!selectedImage || selectedImage.path !== record.path) return;
      const width = Math.round(selectedImage.width * scale);
      const height = Math.round(selectedImage.height * scale);
      if (!atomic(record, () => record.model.resizeImage(selectedImage.blockId, selectedImage.offset, width, height))) return;
      selectedImage.width = Math.max(24, Math.min(1200, width));
      selectedImage.height = Math.max(24, Math.min(1200, height));
      renderParagraph(record, selectedImage.blockId);
      setDirty(record);
      refreshToolbar();
    }

    function handleCompositionStart(path) {
      const record = documents.get(path);
      if (!record || record.locked) return;
      endTyping();
      const resolved = currentSelection(record);
      if (resolved && !resolved.collapsed) applyDelete(record, resolved, true);
      const point = currentSelection(record)?.anchor || null;
      record.composition = point && resolved?.sameBlock !== false ? { point } : null;
    }

    function handleCompositionEnd(path, event) {
      const record = documents.get(path);
      if (!record || record.locked) return;
      const point = record.composition?.point || null;
      record.composition = null;
      if (!point) return;
      renderParagraph(record, point.blockId);
      const text = String(event?.data || '');
      if (text) applyInsert(record, { collapsed: true, sameBlock: true, anchor: point, focus: point }, text, false);
      else restoreCaret(record, point);
    }

    function targetSelection(record, event) {
      const range = event.getTargetRanges?.()[0];
      if (!range) return currentSelection(record);
      const anchor = renderUtils.resolvePoint(range.startContainer, range.startOffset);
      const focus = renderUtils.resolvePoint(range.endContainer, range.endOffset);
      if (!anchor || !focus || !record.container.contains(range.startContainer)
        || !record.container.contains(range.endContainer)) return null;
      return { anchor, focus, collapsed: range.collapsed, sameBlock: anchor.blockId === focus.blockId };
    }

    function handleBeforeInput(path, event) {
      const record = documents.get(path);
      if (!record) return;
      if (record.locked) {
        event.preventDefault();
        return;
      }
      if (event.inputType === 'insertCompositionText' || event.inputType === 'deleteCompositionText') return;
      event.preventDefault();
      const resolved = currentSelection(record);
      switch (event.inputType) {
        case 'insertText':
          if (event.data) applyInsert(record, resolved, event.data, true);
          break;
        case 'insertReplacementText': {
          const text = event.data || event.dataTransfer?.getData?.('text/plain') || '';
          if (text) applyInsert(record, targetSelection(record, event), text, false);
          break;
        }
        case 'deleteWordBackward':
        case 'deleteWordForward':
        case 'deleteSoftLineBackward':
        case 'deleteSoftLineForward':
        case 'deleteHardLineBackward':
        case 'deleteHardLineForward':
        case 'deleteByDrag': {
          const target = targetSelection(record, event);
          if (target && !target.collapsed) applyDelete(record, target, true);
          else applyDelete(record, resolved, !event.inputType.endsWith('Forward'));
          break;
        }
        case 'insertFromDrop': {
          endTyping();
          const text = event.dataTransfer?.getData?.('text/plain') || '';
          if (text) applyInsert(record, targetSelection(record, event), text.replace(/\r\n?/g, '\n'), false);
          break;
        }
        case 'insertParagraph': applySplit(record, resolved); break;
        case 'insertLineBreak': applyInsert(record, resolved, '\n', false); break;
        case 'deleteContentBackward': applyDelete(record, resolved, true); break;
        case 'deleteContentForward': applyDelete(record, resolved, false); break;
        case 'deleteByCut':
        case 'deleteContent':
          if (resolved && !resolved.collapsed) applyDelete(record, resolved, true);
          break;
        case 'insertFromPaste': {
          endTyping();
          const text = event.dataTransfer?.getData?.('text/plain') || '';
          if (text) applyInsert(record, resolved, text.replace(/\r\n?/g, '\n'), false);
          break;
        }
        case 'formatBold': applyFormat(record, 'bold'); break;
        case 'formatItalic': applyFormat(record, 'italic'); break;
        case 'formatUnderline': applyFormat(record, 'underline'); break;
        case 'historyUndo': applyHistory(record, false); break;
        case 'historyRedo': applyHistory(record, true); break;
        default: endTyping();
      }
    }

    function handleKeydown(path, event) {
      const record = documents.get(path);
      if (!record) return;
      const modifier = event.ctrlKey || event.metaKey;
      const key = String(event.key || '').toLowerCase();
      if (modifier && key === 's') {
        event.preventDefault();
        event.stopPropagation();
        endTyping();
        onSaveRequest();
      } else if (record.locked) {
        // Under the review lock only Save passes through.
      } else if (modifier && ['b', 'i', 'u'].includes(key)) {
        event.preventDefault();
        applyFormat(record, { b: 'bold', i: 'italic', u: 'underline' }[key]);
      } else if (modifier && key === 'z') {
        event.preventDefault();
        applyHistory(record, event.shiftKey);
      } else if (modifier && key === 'y') {
        event.preventDefault();
        applyHistory(record, true);
      } else if (!modifier && event.key === 'Tab') {
        event.preventDefault();
        applyInsert(record, currentSelection(record), '\t', true);
      }
    }

    function handleToolbarClick(event) {
      const button = event.target?.closest?.('[data-ide-docx-action]');
      const currentPath = getCurrentPath();
      const record = currentPath ? documents.get(currentPath) : null;
      if (!button || !record) return;
      const action = button.dataset.ideDocxAction;
      if (action === 'editAnyway') ctx.unlockForEditing(record);
      else if (record.locked) return;
      else if (['bold', 'italic', 'underline'].includes(action)) applyFormat(record, action);
      else if (action === 'bullets') applyList(record, 'bullet');
      else if (action === 'numbering') applyList(record, 'number');
      else if (action === 'insertImage') {
        const point = currentSelection(record)?.anchor;
        if (point) {
          imageInsertion = { path: record.path, point };
          getPane()?.querySelector('.ide-docx-image-input')?.click();
        }
      } else if (action === 'imageSmaller') resizeSelectedImage(record, 0.8);
      else if (action === 'imageLarger') resizeSelectedImage(record, 1.25);
      else if (action === 'undo') applyHistory(record, false);
      else if (action === 'redo') applyHistory(record, true);
    }

    function getSelectedImage() {
      return selectedImage;
    }

    return {
      endTyping,
      endTypingForRecord,
      currentSelection,
      orderedRange,
      getSelectedImage,
      getSelectedImageBlockId,
      restoreSelectedImage,
      clearSelectedImageForPath,
      handleBeforeInput,
      handleKeydown,
      handleCompositionStart,
      handleCompositionEnd,
      handleDocumentClick,
      handleImageInput,
      handleToolbarClick,
    };
  }

  return { createDocxEditingController };
});
