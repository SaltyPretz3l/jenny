/* global document, window */
/* renderer/features/renderer-attachment-event-utils.js - Attachment tray, paste/capture, and drag/drop bindings.
 * Split view W2-2b: an optional `sessionContext` ({ paneId, getSessionId }) makes one instance pane-scoped.
 * Without it (pane 0) every callback is called exactly as before. With it, the queue callbacks
 * (beginAttachmentToken, removeQueuedAttachment, resetAttachmentQueue) also get the pane's session id,
 * and a pane that is not pane 0 binds only its own nodes: the document/window listeners (popover
 * dismissal, resize, drop-navigation suppression, the document paste fallback) stay pane 0's, bound once. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    let composerFlowUtils = {};
    try { composerFlowUtils = require('../chat/renderer-composer-flow-utils'); } catch (_error) { /* Optional in CommonJS tests. */ }
    module.exports = factory(composerFlowUtils);
    return;
  }
  root.rendererAttachmentEventUtils = factory(root.rendererComposerFlowUtils);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (composerFlowUtils) {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  // The slash menu's open request (renderer-slash-autocomplete.js SLASH_MENU_EVENT).
  const SLASH_MENU_EVENT = 'jenny:open-slash-menu';
  const LIVE_CAPTURE_WAIT_MS = 2500; // the longest the composer's capture waits for the Live picture's window request
  function createAttachmentEventBindings(deps) {
    const { state, sessionContext = null } = deps;
    const documentLevel = !sessionContext || (sessionContext.paneId ?? 0) === 0;
    const sessionArgs = () => (sessionContext ? [sessionContext.getSessionId()] : []);
    const {
      attachmentTray,
      composerAttachMenu,
      composerAttachShortcut,
      chatInput,
      chatView,
      attachFilesButton,
      captureScreenButton,
    } = deps.dom;
    const { TOAST_SOURCE } = deps.constants;
    const {
      resetAttachmentQueue,
      removeQueuedAttachment,
      suppressFileDropNavigation,
      setDropActive,
      prepareDroppedAttachments,
      getDroppedFilePaths,
      renderComposerPopover,
      updateComposerSafeOffset,
      closeComposerPopover,
      openComposerPopover,
      queueInlineImageAttachment,
      handleAttachmentPicker,
      beginAttachmentToken = () => null,
      cancelAttachmentToken = () => false,
      showToastMessage,
      toErrorMessage,
      appendClientLog = function noopAppendClientLog() {},
    } = deps.callbacks;
    const globalDropEvents = ['dragenter', 'dragover', 'dragleave', 'drop'];
    const chatDropEnterEvents = ['dragenter', 'dragover'];
    const cleanupFns = [];
    const attachmentTokens = new Set();
    let bound = false;
    let disposed = false;

    function beginTrackedAttachmentToken() {
      // A pane showing no session has no queue: its op settles as discarded (never pane 0's live queue).
      if (sessionContext && !sessionContext.getSessionId()) { return null; }
      const token = beginAttachmentToken(...sessionArgs());
      if (token) { attachmentTokens.add(token); }
      return token;
    }

    function settleAttachmentToken(token, cancel = false) {
      if (!token) { return; }
      attachmentTokens.delete(token);
      if (cancel) { cancelAttachmentToken(token); }
    }

    // Logging must never break the paste/attach flow.
    function safeLog(level, event, data) {
      try { appendClientLog(level, event, data); } catch (_error) { /* noop */ }
    }

    async function handleClipboardImagePaste(event) {
      const clipboardItems = event.clipboardData?.items ? [...event.clipboardData.items] : [];
      const types = Array.from(event.clipboardData?.types || []);
      const imageItem = clipboardItems.find((item) => String(item?.type || '').startsWith('image/'));
      safeLog('DEBUG', 'composer.paste.received', { types, itemCount: clipboardItems.length, fileCount: event.clipboardData?.files?.length || 0, hasImage: Boolean(imageItem) });
      if (!imageItem) {
        return;
      }
      const file = typeof imageItem.getAsFile === 'function' ? imageItem.getAsFile() : null;
      if (!file) {
        safeLog('WARN', 'composer.paste.image_item_no_file', { type: imageItem.type });
        return;
      }
      event.preventDefault();
      const token = beginTrackedAttachmentToken();
      const given = String(file.name || '').trim();
      const displayName = given && !/^image\.[a-z]{3,4}$/i.test(given) ? given
        : window.rendererComposerPictures?.pastedPictureName?.(file.type || 'image/png', ...sessionArgs()) || given || 'image.png';
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        safeLog('INFO', 'composer.paste.image_decoded', { mimeType: file.type || 'image/png', sizeBytes: bytes.byteLength, displayName });
        const saved = await queueInlineImageAttachment({
          bytes,
          mimeType: file.type || 'image/png',
          displayName,
          sourceKind: 'clipboard',
        }, token);
        const bindingActive = !disposed && attachmentTokens.has(token);
        safeLog('INFO', 'composer.paste.saved', { id: saved?.id || '', sizeBytes: saved?.sizeBytes ?? null, bindingActive });
        settleAttachmentToken(token);
        if (bindingActive) { closeComposerPopover(); }
      } catch (error) {
        safeLog('WARN', 'composer.paste.failed', { message: error?.message || String(error) });
        settleAttachmentToken(token, true);
        throw error;
      }
    }

    function getClipboardText(event) {
      if (!event?.clipboardData || typeof event.clipboardData.getData !== 'function') {
        return '';
      }
      return String(event.clipboardData.getData('text/plain') || '');
    }

    function guardNativeTextPaste(event) {
      const text = getClipboardText(event);
      if (!text || typeof composerFlowUtils?.guardComposerTextPaste !== 'function') {
        return true;
      }
      const result = composerFlowUtils.guardComposerTextPaste(text, {
        source: 'native',
        appendClientLog,
        showToastMessage,
        toastSource: TOAST_SOURCE.composerAction || TOAST_SOURCE.attachments,
      });
      if (!result.allowed) {
        event.preventDefault();
        return false;
      }
      return true;
    }

    async function handleScreenCaptureRequest() {
      const token = beginTrackedAttachmentToken();
      const getDisplayMedia = navigator?.mediaDevices?.getDisplayMedia;
      if (typeof getDisplayMedia !== 'function') {
        settleAttachmentToken(token, true);
        throw new Error('Screen capture is not available in this environment.');
      }
      let stream = null;
      try {
        // The Live picture holds main's one-use capture slot while it asks for its window: wait for it, but never long.
        const liveIdle = window.__jennyLiveCaptureIdle;
        if (liveIdle && typeof liveIdle.then === 'function') {
          let timer = null;
          await Promise.race([liveIdle, new Promise((resolve) => { timer = setTimeout(resolve, LIVE_CAPTURE_WAIT_MS); })]);
          clearTimeout(timer);
        }
        stream = await getDisplayMedia.call(navigator.mediaDevices, {
          video: true,
          audio: false,
        });
        const [track] = Array.isArray(stream?.getVideoTracks?.()) ? stream.getVideoTracks() : [];
        if (!track) {
          throw new Error('No video track was returned from screen capture.');
        }
        const video = document.createElement('video');
        video.srcObject = stream;
        video.muted = true;
        await video.play();
        if (video.readyState < 2) {
          await new Promise((resolve) => {
            video.onloadedmetadata = () => resolve();
          });
        }
        const width = Math.max(Number(video.videoWidth || track.getSettings?.().width || 0), 1);
        const height = Math.max(Number(video.videoHeight || track.getSettings?.().height || 0), 1);
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d');
        if (!context) {
          throw new Error('Could not create a screen capture canvas.');
        }
        context.drawImage(video, 0, 0, width, height);
        const blob = await new Promise((resolve, reject) => {
          canvas.toBlob((value) => {
            if (value) {
              resolve(value);
              return;
            }
            reject(new Error('Could not serialize the captured screen.'));
          }, 'image/png');
        });
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const saved = await queueInlineImageAttachment({
          bytes,
          mimeType: 'image/png',
          displayName: jt('attachments.screenCaptureFileName', 'Screen Capture {timestamp}.png', { timestamp: new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') }),
          sourceKind: 'capture',
        }, token);
        const bindingActive = !disposed && attachmentTokens.has(token);
        settleAttachmentToken(token);
        if (bindingActive) { closeComposerPopover(); }
        // Row 279: a capture holds a whole screen or window, so it opens ready to crop. Not when its chat no longer shows.
        if (bindingActive && saved?.id) { void trayMarkup(saved.id)?.edit({ tool: 'crop' }); }
      } catch (error) {
        settleAttachmentToken(token, true);
        throw error;
      } finally {
        if (typeof stream?.getTracks === 'function') {
          stream.getTracks().forEach((entry) => entry.stop());
        }
      }
    }

    function registerListener(target, eventName, handler, options) {
      if (!target || typeof target.addEventListener !== 'function') {
        return;
      }
      target.addEventListener(eventName, handler, options);
      cleanupFns.push(() => {
        target.removeEventListener(eventName, handler, options);
      });
    }

    function focusComposerInput() {
      try { chatInput?.focus?.(); } catch (_error) { /* noop */ }
    }

    // Row 153: after a remove, focus stays in the tray (the next item, else the one before),
    // and leaves for the message box only when the tray has no items left.
    function restoreTrayFocus(removedId, index) {
      const items = [...attachmentTray.querySelectorAll('[data-attachment-id]')]
        .filter((node) => node.dataset.attachmentId !== removedId);
      const target = items[index] || items[index - 1];
      const control = target?.querySelector('[data-attachment-remove]');
      if (control) control.focus();
      else focusComposerInput();
    }

    // Row 279, Mark up: what the opened picture's viewer offers, and the pencil and capture that open the editor.
    const trayMarkup = (id) => window.rendererPictureMarkupController?.forTray?.({ id, sessionId: sessionArgs()[0], tray: attachmentTray, show: openTrayImage }) || null;

    // Row 153: a thumbnail opens the image viewer, view-only, on the tray's images in their order.
    function openTrayImage(button) {
      const viewer = globalThis.rendererImageViewerController || window.rendererImageViewerController;
      if (!viewer || typeof viewer.open !== 'function') return;
      const thumbs = [...attachmentTray.querySelectorAll('[data-attachment-open]')]
        .filter((thumb) => thumb.querySelector('img')?.getAttribute('src'));
      const index = thumbs.indexOf(button);
      if (index < 0) return;
      const items = thumbs.map((thumb) => ({
        kind: 'source',
        src: thumb.querySelector('img').getAttribute('src'),
        title: thumb.dataset.attachmentTitle || '',
        caption: thumb.dataset.attachmentCaption || '',
        markup: trayMarkup(thumb.dataset.attachmentOpen),
      }));
      Promise.resolve(viewer.open({ items, index, contextNode: button })).catch(() => false);
    }

    function handleAttachmentTrayClick(event) {
      const removeButton = event.target.closest('[data-attachment-remove]');
      if (removeButton) {
        const removedId = removeButton.dataset.attachmentRemove;
        const items = [...attachmentTray.querySelectorAll('[data-attachment-id]')];
        const index = items.findIndex((node) => node.dataset.attachmentId === removedId);
        removeQueuedAttachment(removedId, ...sessionArgs());
        restoreTrayFocus(removedId, Math.max(index, 0));
        return;
      }

      const markupButton = event.target.closest('[data-attachment-markup]');
      if (markupButton) { void trayMarkup(markupButton.dataset.attachmentMarkup)?.edit(); return; }

      const openButton = event.target.closest('[data-attachment-open]');
      if (openButton) {
        openTrayImage(openButton);
        return;
      }

      const fitButton = event.target.closest('[data-attachment-fit]');
      if (fitButton) {
        const queue = window.rendererComposerPictures;
        if (fitButton.dataset.attachmentFit === 'remove') queue?.removeUnfittingPictures?.(...sessionArgs());
        else {
          fitButton.disabled = true; // the tray is drawn again when something changed; when nothing could be, the button comes back
          void Promise.resolve(queue?.makePicturesSmaller?.(...sessionArgs())).finally(() => { fitButton.disabled = false; });
        }
        return;
      }

      const clearButton = event.target.closest('[data-attachment-clear]');
      if (clearButton) {
        // resetAttachmentQueue renders the tray of the session it cleared (this pane's).
        resetAttachmentQueue(...sessionArgs());
        focusComposerInput();
      }
    }

    function handleAttachmentTrayKeydown(event) {
      const removeButton = event.target.closest('[data-attachment-remove], [data-attachment-clear]')
        || event.target.closest('[data-attachment-id]')?.querySelector('[data-attachment-remove]');
      if (!removeButton || (event.key !== 'Delete' && event.key !== 'Backspace')) {
        return;
      }
      event.preventDefault();
      // Focus moves to the next item after a remove: a held key must not walk through the tray.
      if (event.repeat) return;
      removeButton.click();
    }

    function handleDocumentMouseDown(event) {
      const target = event?.target || null;
      const hasComposerPopoverTargets =
        composerAttachMenu
        && composerAttachShortcut
        && typeof composerAttachMenu.contains === 'function'
        && typeof composerAttachShortcut.contains === 'function';
      if (state.ui.composerPopoverOpen) {
        if (!hasComposerPopoverTargets) {
          closeComposerPopover();
        } else if (
          !composerAttachMenu.contains(target) &&
          !composerAttachShortcut.contains(target)
        ) {
          closeComposerPopover();
        }
      }
    }

    /* Row 63: the + menu's Commands and Skills rows open this composer's searchable
       slash menu under the + button. Without one, they start a / in the message box. */
    function openSlashMenu(kind) {
      if (!chatInput) return;
      const request = new window.CustomEvent(SLASH_MENU_EVENT, {
        cancelable: true,
        detail: { anchor: composerAttachShortcut, kind },
      });
      if (!chatInput.dispatchEvent(request)) return;
      if (!String(chatInput.value || '').startsWith('/')) chatInput.value = '/' + String(chatInput.value || '');
      chatInput.focus();
      chatInput.setSelectionRange?.(1, 1);
      chatInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    }

    function handleAttachMenuKeydown(event) {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const items = [...composerAttachMenu.querySelectorAll('[role="menuitem"]')].filter((item) => (
        !item.disabled && item.getAttribute('aria-disabled') !== 'true'
        && !item.closest('[hidden], .hidden')
        && window.getComputedStyle(item).display !== 'none' && window.getComputedStyle(item).visibility !== 'hidden'
      ));
      if (!items.length) return;
      const at = items.indexOf(document.activeElement);
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : (at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      event.preventDefault();
      items[index].focus();
    }

    function handleDocumentKeydown(event) {
      if (
        event.defaultPrevented
        || event.isComposing === true
        || event.keyCode === 229
      ) {
        return;
      }
      if (event.key === 'Escape' && state.ui.composerPopoverOpen) {
        event.preventDefault();
        event.stopPropagation();
        closeComposerPopover({ restoreFocus: true });
        return;
      }
      if (event.key === 'Tab' && state.ui.composerPopoverOpen) {
        closeComposerPopover();
        return;
      }
      if (state.ui.composerPopoverOpen) handleAttachMenuKeydown(event);
    }

    function handleWindowResize() {
      if (state.ui.composerPopoverOpen) {
        renderComposerPopover();
      }
      updateComposerSafeOffset({
        force: true,
        syncViewport: true,
      });
    }

    function handleChatDragEnter(event) {
      suppressFileDropNavigation(event);
      setDropActive(true);
    }

    function handleChatDragLeave(event) {
      suppressFileDropNavigation(event);
      if (!(chatView.querySelector?.(':scope > .chat-pane[data-pane-id="0"]') || chatView).contains(event.relatedTarget)) { // W3 gate D11: pane 0's own root
        setDropActive(false);
      }
    }

    function handleChatDrop(event) {
      suppressFileDropNavigation(event);
      setDropActive(false);
      const token = beginTrackedAttachmentToken();
      const files = event.dataTransfer?.files ? [...event.dataTransfer.files] : []; // the preload resolves Files
      prepareDroppedAttachments(files.length ? files : getDroppedFilePaths(event), token).then(
        () => settleAttachmentToken(token),
        (error) => {
          settleAttachmentToken(token, true);
          if (disposed) { return; }
          showToastMessage(toErrorMessage(error, jt('attachments.errors.attachDroppedFiles', 'Could not attach dropped files.')), {
            title: jt('attachments.errors.attachmentTitle', 'Attachment Error'),
            tone: 'danger',
            sticky: true,
            source: TOAST_SOURCE.attachments,
            dedupeKey: `${TOAST_SOURCE.attachments}:error`,
          });
        }
      );
    }

    function handleChatPaste(event) {
      const imagePaste = handleClipboardImagePaste(event);
      if (event.defaultPrevented) {
        imagePaste.catch((error) => {
          if (disposed) { return; }
          showToastMessage(toErrorMessage(error, jt('attachments.errors.pasteImage', 'Could not paste image attachment.')), {
            title: jt('attachments.errors.attachmentTitle', 'Attachment Error'),
            tone: 'danger',
            sticky: true,
            source: TOAST_SOURCE.attachments,
            dedupeKey: `${TOAST_SOURCE.attachments}:error`,
          });
        });
        return;
      }
      if (!guardNativeTextPaste(event)) {
        return;
      }
      imagePaste.catch((error) => {
        if (disposed) { return; }
        showToastMessage(toErrorMessage(error, jt('attachments.errors.pasteImage', 'Could not paste image attachment.')), {
          title: jt('attachments.errors.attachmentTitle', 'Attachment Error'),
          tone: 'danger',
          sticky: true,
          source: TOAST_SOURCE.attachments,
          dedupeKey: `${TOAST_SOURCE.attachments}:error`,
        });
      });
    }

    function handleDocumentPaste(event) {
      if (event.defaultPrevented || event.target === chatInput) {
        return;
      }
      const targetIsEditable = typeof event.target?.closest === 'function' && Boolean(event.target.closest('input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=reset]):not([type=range]), textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], .monaco-editor'));
      if (targetIsEditable) {
        return;
      }
      const items = event.clipboardData?.items ? [...event.clipboardData.items] : [];
      const hasImage = items.some((item) => String(item?.type || '').startsWith('image/'));
      if (!hasImage) {
        return;
      }
      const targetTag = String(event.target?.tagName || '').toLowerCase();
      if (!chatInput || chatInput.disabled || chatInput.readOnly || typeof chatInput.getClientRects !== 'function' || chatInput.getClientRects().length === 0) {
        safeLog('DEBUG', 'composer.paste.no_composer', { targetTag, reason: chatInput?.disabled || chatInput?.readOnly ? 'disabled' : 'not_rendered' });
        return;
      }
      handleChatPaste(event);
      if (event.defaultPrevented) {
        safeLog('DEBUG', 'composer.paste.rerouted', { targetTag });
        try { chatInput.focus(); } catch (_error) { /* noop */ }
      } else {
        safeLog('DEBUG', 'composer.paste.reroute_skipped', { targetTag });
      }
    }

    function handleAttachFilesClick() {
      const token = beginTrackedAttachmentToken();
      handleAttachmentPicker(token).then(
        () => settleAttachmentToken(token),
        (error) => {
          settleAttachmentToken(token, true);
          if (disposed) { return; }
          showToastMessage(toErrorMessage(error, jt('attachments.errors.attachFiles', 'Could not attach files.')), {
            title: jt('attachments.errors.attachmentTitle', 'Attachment Error'),
            tone: 'danger',
            sticky: true,
            source: TOAST_SOURCE.attachments,
            dedupeKey: `${TOAST_SOURCE.attachments}:error`,
          });
        }
      );
    }

    function handleCaptureScreenClick() {
      const capture = state.displayMediaCapture
        || (state.displayMediaCapture = { inFlight: false, lastOutcome: null });
      if (capture.inFlight) {
        // A capture (and its source-picker modal) is already in flight; ignore
        // the re-entrant click so we never open two modals / two live streams.
        return;
      }
      capture.inFlight = true;
      capture.lastOutcome = null;
      handleScreenCaptureRequest()
        .catch((error) => {
          if (disposed) { return; }
          // The source picker records a deliberate cancel on the shared capture
          // state; a getDisplayMedia rejection on its own can't be told apart
          // from a genuine OS denial by error name, so trust the picker outcome.
          const cancelled = capture.lastOutcome === 'cancelled';
          capture.lastOutcome = null;
          if (cancelled) {
            return;
          }
          showToastMessage(toErrorMessage(error, jt('attachments.errors.captureScreen', 'Could not capture the screen.')), {
            title: jt('attachments.errors.captureTitle', 'Capture Error'),
            tone: 'danger',
            sticky: true,
            source: TOAST_SOURCE.attachments,
            dedupeKey: `${TOAST_SOURCE.attachments}:capture:error`,
          });
        })
        .finally(() => {
          capture.inFlight = false;
        });
    }

    function dispose() {
      disposed = true;
      for (const token of attachmentTokens) {
        cancelAttachmentToken(token);
      }
      attachmentTokens.clear();
      while (cleanupFns.length) {
        const cleanup = cleanupFns.pop();
        try {
          cleanup();
        } catch (_) {
          // Best-effort teardown for tests and renderer re-init.
        }
      }
      bound = false;
    }

    function bind() {
      if (bound || disposed) {
        return;
      }
      bound = true;
      registerListener(attachmentTray, 'click', handleAttachmentTrayClick);
      registerListener(attachmentTray, 'keydown', handleAttachmentTrayKeydown);
      if (!documentLevel) {
        chatDropEnterEvents.forEach((eventName) => registerListener(chatView, eventName, handleChatDragEnter));
        registerListener(chatView, 'dragleave', handleChatDragLeave);
        registerListener(chatView, 'drop', handleChatDrop);
        registerListener(chatInput, 'paste', handleChatPaste);
        registerListener(composerAttachShortcut, 'click', handleAttachFilesClick);
        return;
      }
      registerListener(document, 'mousedown', handleDocumentMouseDown);
      registerListener(document, 'keydown', handleDocumentKeydown);
      registerListener(window, 'resize', handleWindowResize);
      globalDropEvents.forEach((eventName) => {
        registerListener(window, eventName, suppressFileDropNavigation);
      });
      chatDropEnterEvents.forEach((eventName) => {
        registerListener(chatView, eventName, handleChatDragEnter);
      });
      registerListener(chatView, 'dragleave', handleChatDragLeave);
      registerListener(chatView, 'drop', handleChatDrop);
      registerListener(chatInput, 'paste', handleChatPaste);
      registerListener(document, 'paste', handleDocumentPaste);
      registerListener(attachFilesButton, 'click', handleAttachFilesClick);
      registerListener(composerAttachShortcut, 'click', () => {
        if (composerAttachShortcut.disabled || composerAttachShortcut.getAttribute('aria-disabled') === 'true') return;
        if (state.ui.composerPopoverOpen) closeComposerPopover({ restoreFocus: true });
        else openComposerPopover();
      });
      registerListener(composerAttachMenu, 'click', (event) => {
        const item = event.target.closest?.('[role="menuitem"]');
        if (!item) return;
        closeComposerPopover();
        const action = item.getAttribute('data-composer-menu-action');
        if (action === 'commands' || action === 'skills') openSlashMenu(action);
      });
      registerListener(captureScreenButton, 'click', handleCaptureScreenClick);
    }

    return { bind, dispose };
  }

  return { createAttachmentEventBindings };
});
