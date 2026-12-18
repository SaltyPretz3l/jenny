// This chat-scoped module also hosts the app-wide delegated text-field menu because the
// renderer script budget is full. Its pure, parameterized pieces can be extracted cheaply later.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererChatEventInteractiveBindings = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  // --- Composer context menu (clipboard + spellcheck corrections) -----------
  //
  // The composer's contextmenu handler preventDefault()s Chromium's native menu,
  // so the spelling suggestions it would have shown arrive out-of-band: Electron
  // main forwards `params.misspelledWord` / `dictionarySuggestions` over the
  // `spellcheck:context` push (services/main/spellcheck-menu-bridge.js). That
  // push round-trips through the browser process, so it lands AFTER the
  // renderer's own contextmenu event — hence the bounded wait below rather than
  // a synchronous read. Missing preload, older preload, or a slow/absent push
  // all degrade to exactly today's clipboard-only menu.
  const SPELLCHECK_SUGGESTION_LIMIT = 5;
  const SPELLCHECK_WAIT_MS = 30;
  // Kept for inventory/test compatibility; bindTextFieldContextMenu matches any editable text field
  // via EDITABLE_FIELD_SELECTOR and gates spellcheck suggestions per field and setting.
  const SPELLCHECK_FIELD_SELECTOR = 'textarea[spellcheck="true"], input[spellcheck="true"]';
  const EDITABLE_FIELD_SELECTOR = 'textarea, input';
  const NON_TEXT_INPUT_TYPES = new Set([
    'hidden', 'password', 'checkbox', 'radio', 'file', 'range', 'color', 'button', 'submit', 'reset', 'image',
  ]);

  function normalizeSpellcheckContext(payload, receivedAt) {
    if (!payload || typeof payload !== 'object') return { word: '', suggestions: [], at: receivedAt };
    const word = typeof payload.misspelled_word === 'string' ? payload.misspelled_word.trim() : '';
    const rawSuggestions = Array.isArray(payload.dictionary_suggestions)
      ? payload.dictionary_suggestions
      : [];
    return {
      word,
      suggestions: word
        ? rawSuggestions
          .filter((entry) => typeof entry === 'string' && entry.trim() !== '')
          .map((entry) => entry.trim())
          .slice(0, SPELLCHECK_SUGGESTION_LIMIT)
        : [],
      at: receivedAt,
    };
  }

  // Latest-wins tracker over the spellcheck push. `wait(clickedAt)` resolves with
  // the first payload stamped at/after the right-click, or null after waitMs — a
  // payload received BEFORE the click is stale (it belongs to a previous
  // right-click) and is never reused.
  function createSpellcheckContextTracker(options) {
    const {
      subscribe = null,
      waitMs = SPELLCHECK_WAIT_MS,
      now = () => Date.now(),
    } = options || {};
    let latest = null;
    let waiters = [];
    const flush = (value) => {
      const pending = waiters;
      waiters = [];
      pending.forEach((resolve) => resolve(value));
    };
    let unsubscribe = null;
    if (typeof subscribe === 'function') {
      try {
        const off = subscribe((payload) => {
          latest = normalizeSpellcheckContext(payload, now());
          flush(latest);
        });
        unsubscribe = typeof off === 'function' ? off : null;
      } catch (_error) {
        // An older/missing preload surface is a normal degraded state.
        unsubscribe = null;
      }
    }
    const fresh = (value, clickedAt) => (value && value.at >= clickedAt ? value : null);
    return {
      wait(clickedAt) {
        if (typeof subscribe !== 'function') return Promise.resolve(null);
        if (fresh(latest, clickedAt)) return Promise.resolve(latest);
        return new Promise((resolve) => {
          let settled = false;
          let timer = null;
          const finish = (value) => {
            if (settled) return;
            settled = true;
            if (timer !== null) clearTimeout(timer);
            const waiterIndex = waiters.indexOf(finish);
            if (waiterIndex >= 0) waiters.splice(waiterIndex, 1);
            resolve(fresh(value, clickedAt));
          };
          waiters.push(finish);
          timer = setTimeout(() => finish(null), waitMs);
        });
      },
      dispose() {
        try {
          if (unsubscribe) unsubscribe();
        } catch (_error) {
          /* best-effort */
        }
        unsubscribe = null;
        latest = null;
        flush(null);
      },
    };
  }

  // Pure: merge up to five corrections + "Add to dictionary" + a separator above
  // the existing clipboard items. No misspelling (or no payload) => baseItems
  // unchanged, byte-for-byte the menu that shipped before this bridge existed.
  function buildComposerContextMenuItems(options) {
    const {
      spellcheck = null,
      baseItems = [],
      onReplace = () => {},
      onAddToDictionary = () => {},
    } = options || {};
    const base = Array.isArray(baseItems) ? baseItems : [];
    const word = spellcheck && typeof spellcheck.word === 'string' ? spellcheck.word.trim() : '';
    if (!word) return base.slice();
    const suggestions = (Array.isArray(spellcheck.suggestions) ? spellcheck.suggestions : [])
      .filter((entry) => typeof entry === 'string' && entry.trim() !== '')
      .slice(0, SPELLCHECK_SUGGESTION_LIMIT);
    const items = suggestions.map((suggestion) => ({
      label: suggestion,
      action: () => onReplace(suggestion),
    }));
    items.push({ label: jt('chat.interactive.addToDictionary', 'Add to dictionary'), action: () => onAddToDictionary(word) });
    items.push({ separator: true });
    return items.concat(base);
  }

  // The menu's Paste for a clipboard that holds a picture. navigator.clipboard.readText() sees
  // only text, so the menu once inserted nothing for a copied image. The picture is read with
  // clipboard.read() and handed to the composer as a paste event on its field, so the same
  // listeners that take Ctrl+V attach it. Resolves true when a listener took the event.
  function pasteClipboardImages(chatInput, view) {
    const clipboard = view && view.navigator && view.navigator.clipboard;
    if (!clipboard || typeof clipboard.read !== 'function'
      || typeof view.DataTransfer !== 'function' || typeof view.ClipboardEvent !== 'function') return Promise.resolve(false);
    return Promise.resolve().then(() => clipboard.read()).then(async (items) => {
      const transfer = new view.DataTransfer();
      let pictures = 0;
      for (const item of Array.from(items || [])) {
        const type = Array.from(item.types || []).find((entry) => String(entry).startsWith('image/'));
        if (!type) continue;
        const blob = await item.getType(type);
        const extension = type.split('/')[1] || 'png';
        transfer.items.add(new view.File([blob], `image.${extension}`, { type }));
        pictures += 1;
      }
      if (!pictures) return false;
      const event = new view.ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true });
      chatInput.dispatchEvent(event);
      return event.defaultPrevented;
    }).catch(() => false); // no permission, an empty clipboard or a format it cannot read: the text path runs
  }

  function buildComposerClipboardItems(options) {
    const { chatInput, doc, view, handleComposerPaste } = options || {};
    const hasSelection = chatInput.selectionStart !== chatInput.selectionEnd;
    const exec = (command, value) => {
      chatInput.focus();
      doc.execCommand(command, false, value);
    };
    return [
      { label: jt('chat.interactive.cut', 'Cut'), shortcutHint: 'Ctrl+X', disabled: !hasSelection, action: () => exec('cut') },
      { label: jt('common.copy', 'Copy'), shortcutHint: 'Ctrl+C', disabled: !hasSelection, action: () => exec('copy') },
      {
        label: jt('chat.interactive.paste', 'Paste'),
        shortcutHint: 'Ctrl+V',
        action: () => {
          chatInput.focus();
          // An image on the clipboard attaches as it does with Ctrl+V: the composer's own paste
          // listeners get it; only when none takes it does the text path below run.
          return pasteClipboardImages(chatInput, view).then((handled) => (handled ? null : view.navigator.clipboard.readText().then((text) => {
            const pasteResult = handleComposerPaste({
              clipboardData: { getData: (type) => (type === 'text/plain' ? text : '') },
              preventDefault: () => {},
            });
            if (pasteResult && pasteResult.accepted === false) return null;
            doc.execCommand('insertText', false, text);
            return null;
          })));
        },
      },
      { separator: true },
      {
        label: jt('chat.interactive.selectAll', 'Select All'),
        shortcutHint: 'Ctrl+A',
        action: () => {
          chatInput.focus();
          chatInput.select();
        },
      },
    ];
  }

  // Generic text-field clipboard items; fields with data-composer-image-paste="true"
  // try clipboard image paste first before falling back to plain text.
  function buildTextFieldClipboardItems(options) {
    const { field, doc, view } = options || {};
    const hasSelection = field.selectionStart !== field.selectionEnd;
    const exec = (command, value) => {
      field.focus();
      doc.execCommand(command, false, value);
    };
    const pasteText = () => view.navigator.clipboard.readText()
      .then((text) => doc.execCommand('insertText', false, text));
    return [
      { label: jt('chat.interactive.cut', 'Cut'), shortcutHint: 'Ctrl+X', disabled: !hasSelection, action: () => exec('cut') },
      { label: jt('common.copy', 'Copy'), shortcutHint: 'Ctrl+C', disabled: !hasSelection, action: () => exec('copy') },
      {
        label: jt('chat.interactive.paste', 'Paste'),
        shortcutHint: 'Ctrl+V',
        action: () => {
          field.focus();
          if (field.dataset && field.dataset.composerImagePaste === 'true') {
            return pasteClipboardImages(field, view).then((handled) => (handled ? null : pasteText()));
          }
          return pasteText();
        },
      },
      { separator: true },
      {
        label: jt('chat.interactive.selectAll', 'Select All'),
        shortcutHint: 'Ctrl+A',
        action: () => { field.focus(); field.select(); },
      },
    ];
  }

  function isTextInputField(field) {
    const tag = String(field.tagName || '').toLowerCase();
    if (tag !== 'input') return true;
    const type = String(field.type || (typeof field.getAttribute === 'function' ? field.getAttribute('type') : '') || 'text').toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }

  function isSpellcheckOptedOut(field) {
    if (!field) return true;
    const attr = typeof field.getAttribute === 'function' ? field.getAttribute('spellcheck') : null;
    if (typeof attr === 'string') return attr.toLowerCase() === 'false';
    return field.spellcheck === false;
  }

  function resolveEditableField(event, { selector = EDITABLE_FIELD_SELECTOR } = {}) {
    if (!event || !event.target || event.defaultPrevented === true
        || typeof event.target.closest !== 'function') return null;
    try {
      const field = event.target.closest(selector);
      if (!field || field.disabled === true || field.readOnly === true
          || !isTextInputField(field)
          || typeof field.closest !== 'function'
          || field.closest('[data-ctx-menu-owner]')) return null;
      return field;
    } catch (_error) {
      return null;
    }
  }

  function bindComposerContextMenu(options) {
    const {
      chatInput,
      registerListener,
      listenerOptions,
      addCleanup = null,
      handleComposerPaste = () => null,
      appendClientLog = () => {},
      showComposerActionError = () => {},
      spellcheckApi = null,
      contextMenuHost = null,
    } = options || {};
    if (!chatInput || typeof registerListener !== 'function') return null;
    try { chatInput.setAttribute('data-ctx-menu-owner', 'composer'); } catch (_error) { /* best-effort */ }
    const doc = chatInput.ownerDocument || globalThis.document;
    const view = (doc && doc.defaultView) || globalThis;
    const canSubscribe = spellcheckApi && typeof spellcheckApi.onContext === 'function';
    const tracker = createSpellcheckContextTracker({
      subscribe: canSubscribe ? (listener) => spellcheckApi.onContext(listener) : null,
    });
    // dispose() resolves pending waiters, so a right-click racing teardown
    // would otherwise still open a menu over the detached composer.
    let torn = false;
    if (typeof addCleanup === 'function') {
      addCleanup(() => {
        torn = true;
        tracker.dispose();
        try { chatInput.removeAttribute('data-ctx-menu-owner'); } catch (_error) { /* best-effort */ }
      });
    }

    // Never throws across the preload seam: a missing method, a rejected
    // promise, or a { ok:false } result all become one bounded WARN.
    const invokeSpellcheck = (method, word) => {
      const fn = spellcheckApi && typeof spellcheckApi[method] === 'function'
        ? spellcheckApi[method]
        : null;
      if (!fn) return Promise.resolve(null);
      return Promise.resolve()
        .then(() => fn(word))
        .then((result) => {
          if (!result || result.ok !== true) {
            appendClientLog('WARN', 'composer.spellcheck_action_failed', {
              method,
              code: String((result && result.code) || 'no_result').slice(0, 64),
            });
          }
          return null;
        })
        .catch((error) => {
          appendClientLog('WARN', 'composer.spellcheck_action_failed', {
            method,
            message: String((error && error.message) || error).slice(0, 200),
          });
          return null;
        });
    };

    registerListener(chatInput, 'contextmenu', (event) => {
      // Chromium reports a context menu to the MAIN process — the only place
      // `params.misspelledWord` exists — ONLY when the DOM event is left
      // uncancelled: Blink runs `Node::DefaultEventHandler` ->
      // `ContextMenuController` from `DispatchEventPostProcess`, which is
      // skipped once `preventDefault()` has been called. Electron renders no
      // default context menu of its own, so declining to preventDefault costs
      // nothing visually and is the only way to reach the suggestions. With no
      // bridge we keep today's preventDefault so an older preload is
      // byte-identical to the menu that shipped before this change.
      if (!canSubscribe) event.preventDefault();
      const inventory = contextMenuHost
        || (typeof globalThis !== 'undefined' ? globalThis.inventory : null);
      const ctxMenu = inventory ? inventory.contextMenu : null;
      if (!ctxMenu) return;
      // The menu opens after an await, so pin the anchor to the click.
      const anchorX = event.clientX;
      const anchorY = event.clientY;
      const clickedAt = Date.now();
      const baseItems = buildComposerClipboardItems({ chatInput, doc, view, handleComposerPaste });
      const onActionError = (error, item) => {
        const itemLabel = String((item && item.label) || '').trim();
        appendClientLog('WARN', 'composer.context_menu_failed', {
          itemLabel,
          message: (error && error.message) || String(error),
        });
        showComposerActionError(
          error,
          itemLabel === 'Paste' ? jt('chat.events.clipboardPasteFailedTitle', 'Clipboard Paste Failed') : jt('chat.events.composerMenuFailedTitle', 'Composer Menu Failed')
        );
      };
      const open = (spellcheck) => {
        if (torn) return;
        ctxMenu.show({
          anchorX,
          anchorY,
          items: buildComposerContextMenuItems({
            spellcheck,
            baseItems,
            onReplace: (suggestion) => {
              chatInput.focus();
              return invokeSpellcheck('replaceMisspelling', suggestion);
            },
            onAddToDictionary: (word) => invokeSpellcheck('addToDictionary', word),
          }),
          onActionError,
        });
      };
      tracker.wait(clickedAt).then(open, () => open(null));
    }, listenerOptions);
    return tracker;
  }

  function bindTextFieldContextMenu(options) {
    const {
      delegateRoot, registerListener = null, listenerOptions, addCleanup = null,
      spellcheckApi = null, contextMenuHost = null, appendClientLog = () => {},
      showActionError = () => {}, isEnabled = null,
    } = options || {};
    if (!delegateRoot) return null;
    const doc = delegateRoot.ownerDocument || delegateRoot;
    const view = (doc && doc.defaultView) || globalThis;
    const canSubscribe = spellcheckApi && typeof spellcheckApi.onContext === 'function';
    const tracker = createSpellcheckContextTracker({
      subscribe: canSubscribe ? (listener) => spellcheckApi.onContext(listener) : null,
    });
    let torn = false;
    let directlyBound = false;
    const invokeSpellcheck = (method, word) => {
      const fn = spellcheckApi && typeof spellcheckApi[method] === 'function'
        ? spellcheckApi[method]
        : null;
      if (!fn) return Promise.resolve(null);
      return Promise.resolve()
        .then(() => fn(word))
        .then((result) => {
          if (!result || result.ok !== true) {
            appendClientLog('WARN', 'textfield.spellcheck_action_failed', {
              method,
              code: String((result && result.code) || 'no_result').slice(0, 64),
            });
          }
          return null;
        })
        .catch((error) => {
          appendClientLog('WARN', 'textfield.spellcheck_action_failed', {
            method,
            message: String((error && error.message) || error).slice(0, 200),
          });
          return null;
        });
    };
    const handler = (event) => {
      const field = resolveEditableField(event);
      if (!field) return;
      // Never preventDefault(): only an uncancelled event reaches Blink's
      // ContextMenuController; keyboard events without coordinates use the field box.
      const fieldRect = typeof field.getBoundingClientRect === 'function' ? field.getBoundingClientRect() : null;
      const anchorX = event.clientX || (fieldRect ? fieldRect.left + 24 : event.clientX);
      const anchorY = event.clientY || (fieldRect ? fieldRect.bottom : event.clientY);
      const clickedAt = Date.now();
      const baseItems = buildTextFieldClipboardItems({ field, doc, view });
      const onActionError = (error, item) => {
        const itemLabel = String((item && item.label) || '').trim();
        appendClientLog('WARN', 'textfield.context_menu_failed', {
          itemLabel,
          message: (error && error.message) || String(error),
        });
        showActionError(error, itemLabel === 'Paste' ? jt('chat.events.clipboardPasteFailedTitle', 'Clipboard Paste Failed') : jt('chat.events.textFieldMenuFailedTitle', 'Text Field Menu Failed'));
      };
      const open = (spellcheck) => {
        if (torn || field.isConnected === false) return;
        const inventory = contextMenuHost
          || (typeof globalThis !== 'undefined' ? globalThis.inventory : null);
        const ctxMenu = inventory ? inventory.contextMenu : null;
        if (!ctxMenu) return;
        ctxMenu.show({
          anchorX,
          anchorY,
          items: buildComposerContextMenuItems({
            spellcheck,
            baseItems,
            onReplace: (suggestion) => {
              field.focus();
              return invokeSpellcheck('replaceMisspelling', suggestion);
            },
            onAddToDictionary: (word) => invokeSpellcheck('addToDictionary', word),
          }),
          onActionError,
        });
      };
      const spellcheckAllowed = (!isEnabled || isEnabled() === true) && !isSpellcheckOptedOut(field);
      if (!spellcheckAllowed) {
        open(null);
        return;
      }
      tracker.wait(clickedAt).then(open, () => open(null));
    };
    if (typeof registerListener === 'function') {
      registerListener(delegateRoot, 'contextmenu', handler, listenerOptions);
    } else {
      delegateRoot.addEventListener('contextmenu', handler, listenerOptions);
      directlyBound = true;
    }
    const dispose = () => {
      if (torn) return;
      torn = true;
      if (directlyBound) delegateRoot.removeEventListener('contextmenu', handler, listenerOptions);
      tracker.dispose();
    };
    if (typeof addCleanup === 'function') addCleanup(dispose);
    return { dispose };
  }

  function bindInteractiveComposerEvents(options) {
    const {
      composerWrap,
      // Delegate interactive-panel events from the timeline root; tool-toggle events remain on composerWrap.
      // Fall back to composerWrap when no timeline root is supplied.
      interactiveDelegateRoot,
      registerListener,
      listenerOptions,
      handleInteractiveOptionSelect,
      handleInteractiveOtherConfirm,
      handleInteractiveSubmit,
      handleInteractiveSkip,
      handleInteractiveSkipQuestion,
      handleInteractiveSkipAll,
      handleInteractiveOtherInputChange,
      handleComposerToggleChange,
      openSettingsSection,
      showComposerActionError,
      state,
    } = options || {};

    if (typeof registerListener !== 'function') {
      return;
    }

    const delegateRoot = interactiveDelegateRoot || composerWrap;

    if (delegateRoot) {
      registerListener(delegateRoot, 'click', (event) => {
        const interactiveOption = event.target.closest('[data-interactive-option]');
        if (interactiveOption) {
          event.preventDefault();
          handleInteractiveOptionSelect(
            interactiveOption.dataset.batchId,
            interactiveOption.dataset.questionId,
            interactiveOption.dataset.optionId
          );
          return;
        }

        const interactiveOtherConfirm = event.target.closest('[data-interactive-other-confirm]');
        if (interactiveOtherConfirm) {
          event.preventDefault();
          handleInteractiveOtherConfirm(
            interactiveOtherConfirm.dataset.batchId,
            interactiveOtherConfirm.dataset.questionId
          );
          return;
        }

        const interactiveSubmit = event.target.closest('[data-interactive-submit]');
        if (interactiveSubmit) {
          event.preventDefault();
          handleInteractiveSubmit(interactiveSubmit.dataset.batchId).catch((error) => {
            showComposerActionError(error, jt('chat.events.interactiveSubmitFailedTitle', 'Interactive Submit Failed'));
          });
          return;
        }

        const interactiveSkip = event.target.closest('[data-interactive-skip]');
        if (interactiveSkip) {
          event.preventDefault();
          handleInteractiveSkip(interactiveSkip.dataset.batchId).catch((error) => {
            showComposerActionError(error, jt('chat.events.interactiveSkipFailedTitle', 'Interactive Skip Failed'));
          });
          return;
        }

        const interactiveSkipQuestion = event.target.closest('[data-interactive-skip-question]');
        if (interactiveSkipQuestion) {
          event.preventDefault();
          handleInteractiveSkipQuestion(
            interactiveSkipQuestion.dataset.batchId,
            interactiveSkipQuestion.dataset.questionId
          );
          return;
        }

        const interactiveSkipAll = event.target.closest('[data-interactive-skip-all]');
        if (interactiveSkipAll) {
          event.preventDefault();
          handleInteractiveSkipAll(interactiveSkipAll.dataset.batchId);
          return;
        }

      }, listenerOptions);

      registerListener(delegateRoot, 'input', (event) => {
        const interactiveOtherInput = event.target.closest('[data-interactive-other-input]');
        if (!interactiveOtherInput) {
          return;
        }
        handleInteractiveOtherInputChange(
          interactiveOtherInput.dataset.batchId,
          interactiveOtherInput.dataset.questionId,
          interactiveOtherInput.value
        );
      }, listenerOptions);

      registerListener(delegateRoot, 'keydown', (event) => {
        const interactiveOtherInput = event.target.closest('[data-interactive-other-input]');
        if (
          interactiveOtherInput
          && event.key === 'Enter'
          && !event.shiftKey
          // IME composition guard: don't confirm on the Enter that
          // commits/selects an IME candidate (keyCode 229 is the legacy
          // commit-keystroke signal).
          && event.isComposing !== true
          && event.keyCode !== 229
        ) {
          event.preventDefault();
          handleInteractiveOtherConfirm(
            interactiveOtherInput.dataset.batchId,
            interactiveOtherInput.dataset.questionId
          );
        }
      }, listenerOptions);
    }

    // inv-toggle-change carries the composer's tool toggles, not an
    // interactive-panel affordance — it stays bound to composerWrap.
    if (composerWrap) {
      registerListener(composerWrap, 'inv-toggle-change', (event) => {
        handleComposerToggleChange(event);
      }, listenerOptions);

      const doc = composerWrap.ownerDocument;
      const panel = doc?.getElementById('composerChatPanel');
      const panelApi = () => panel?.__jennyChatPanel;
      const inventory = () => doc?.defaultView?.inventory || globalThis.inventory;
      // Settings navigation is shell chrome, so it stays open while composer preferences are locked.
      const openSettings = (section, extraOptions) => {
        inventory()?.popover?.close(panel);
        openSettingsSection?.(section, { source: 'composer_chat_panel', ...(extraOptions || {}) });
      };
      if (panel) {
        registerListener(panel, 'keydown', (event) => {
          if (event.key === 'ArrowUp' || event.key === 'ArrowDown') panelApi()?.moveFocus(event);
        }, listenerOptions);
        // Every close (chip, Escape, click-away, Settings) drops the query.
        registerListener(panel, 'inv-popover-toggle', (event) => {
          if (event.target === panel && event.detail?.open === false) panelApi()?.clearFilter();
        }, listenerOptions);
        registerListener(panel, 'input', (event) => {
          if (event.target.matches('[data-chat-panel-filter]')) panelApi()?.render();
        }, listenerOptions);
      }
      registerListener(composerWrap, 'click', (event) => {
        const planMeter = doc?.defaultView?.rendererPlanUsageMeter || globalThis.rendererPlanUsageMeter;
        if (planMeter?.handleClick?.({ event, composerWrap, state })) return;
        if (globalThis.rendererContextMeterDetails?.handleClick?.({ event, composerWrap, state })) return;
        const chip = event.target.closest('[data-inv-chip="composer-tools"], [data-inv-chip="composer-model"]');
        if (chip) {
          const popoverEl = doc?.getElementById(chip.getAttribute('aria-controls') || '');
          inventory()?.popover?.toggle(popoverEl, { trigger: chip, focus: popoverEl !== panel });
          if (popoverEl === panel && !panel.hidden) panelApi()?.focusFirst();
          return;
        }
        if (!panel?.contains(event.target)) return;
        const members = event.target.closest('[data-chat-panel-members]');
        if (members) { panelApi()?.toggleMembers(members.dataset.chatPanelMembers); return; }
        const fix = event.target.closest('[data-tool-fix]');
        if (fix) {
          if (fix.dataset.toolFix === 'settings') openSettings('tools');
          if (fix.dataset.toolFix === 'knowledge') openSettings('tools', { focusId: 'knowledgeFoldersGroup' });
          // Row 63: the project pill sits on the composer bar, outside this panel.
          if (fix.dataset.toolFix === 'project') doc.getElementById('composerProjectPillSlot')?.querySelector('button')?.click();
          return;
        }
        // Switch clicks are toggled by the inventory's delegated handler; handling them here would double-toggle.
        const toolRow = event.target.closest('.composer-tool-row');
        if (toolRow && !event.target.closest('.inv-toggle, .composer-tool-members')) { panelApi()?.toggleRow(toolRow.dataset.toolTarget); return; }
        const action = event.target.closest('[data-chat-panel-action]')?.dataset.chatPanelAction;
        if (action === 'reset') panelApi()?.reset();
        if (action === 'settings') openSettings('tools');
      }, listenerOptions);
    }
  }

  return {
    EDITABLE_FIELD_SELECTOR,
    SPELLCHECK_FIELD_SELECTOR,
    SPELLCHECK_SUGGESTION_LIMIT,
    SPELLCHECK_WAIT_MS,
    bindComposerContextMenu,
    bindTextFieldContextMenu,
    bindInteractiveComposerEvents,
    buildComposerClipboardItems,
    buildComposerContextMenuItems,
    buildTextFieldClipboardItems,
    createSpellcheckContextTracker,
    normalizeSpellcheckContext,
    resolveEditableField,
    resolveSpellcheckField: resolveEditableField,
  };
});
