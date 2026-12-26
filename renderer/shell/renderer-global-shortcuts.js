/* renderer/shell/renderer-global-shortcuts.js – app-level keyboard shortcuts (UMD)
   Ctrl+1..5 (view tabs, order = VIEW_TAB_ORDER), Ctrl+6/7 (the Team/Board tab,
   only while it exists), Ctrl+N (new chat), Ctrl+B (first move a focused eligible
   foreground helper to the background, else toggle the active view's panel), Ctrl+Alt+B (the Board's chat column), Ctrl+Shift+\ (split view W1-4c: open the
   most recent other tab beside, or close the non-focused pane), Ctrl+Alt+W
   (row 92: Wide transcript on/off), Ctrl+\ (row 115: close the open side panel,
   else hide the focused pane's docked Session rail, else nothing).

   Inside the Workspace view (row 82, picks O1/O2) Ctrl+1..5 and Ctrl+N belong to
   the IDE keymap (editor groups, new file); Ctrl+Alt+1..5 switch views from
   anywhere. Ctrl+B also fires from the Workspace's Monaco editor (VS Code's
   toggle side bar works from the editor).

   Text-editing surfaces own Ctrl+1..7/N/B. The Ctrl+Shift+Space capture chord
   is exempt by design and may fire from anywhere, including editors. The
   split chord also fires from a chat composer (.composer-input) and stands
   down in every other editor (Monaco binds Ctrl+Shift+\ to jump-to-bracket).
   Ctrl+Alt+W follows the split chord's editor rule, and stands down for AltGr.
   Ctrl+\ (no Shift, no Alt) follows the same rule, also stands down inside the
   Workspace view (Monaco owns it), and only prevents the default when
   deps.callbacks.closeFocusedPanel() closed something. Ctrl+` (row 178) toggles the
   chat's Terminal panel (window.rendererChatTerminalPanel) from Chat only, also from
   the panel's own terminal, and keeps the key while the feature is off.
   Every chord here stands down while the shared overlay manager reports an
   open overlay, with one exception: over a launcher-style overlay listed in
   deps.captureYieldingOverlayIds (the command palette) the capture chord
   dismisses it through the owner's close path and proceeds.
   After a view switch lands, focus moves to the destination toprail tab
   via window.rendererTopNavShellController. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererGlobalShortcuts = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  var DIGIT_KEYS = ['1', '2', '3', '4', '5'];
  // Ctrl+6 / Ctrl+7 (and with Alt) open the Team and Board tabs, not in VIEW_TAB_ORDER: each exists only sometimes.
  var TAB_DIGITS = { 6: 'team', 7: 'board' };

  // Same predicate as renderer-chat-keyboard-utils.js's isTextInputFocused,
  // duplicated (not required) so this module has no load-order dependency on
  // the chat bundle -- it must work even when chat scripts haven't run yet.
  function isTextEditingSurfaceFocused(doc) {
    const activeEl = doc && doc.activeElement;
    if (!activeEl) return false;
    const tag = String(activeEl.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
      const type = String(activeEl.type || '').toLowerCase();
      return type !== 'checkbox' && type !== 'radio' && type !== 'button' && type !== 'submit';
    }
    return Boolean(activeEl.isContentEditable);
  }

  function isForeignTextEditingSurfaceFocused(doc) {
    if (!isTextEditingSurfaceFocused(doc)) return false;
    return !(doc.activeElement.classList && doc.activeElement.classList.contains('composer-input'));
  }

  function closestOf(target, selector) {
    try {
      return target && typeof target.closest === 'function' ? target.closest(selector) : null;
    } catch (_err) { return null; }
  }

  function isInsideWorkspaceView(event) {
    return Boolean(closestOf(event.target, '#ideView'));
  }

  function isPaneSplitChord(event) {
    return Boolean(event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey
      && !event.defaultPrevented && !event.isComposing
      && (event.code === 'Backslash' || event.key === '\\' || event.key === '|'));
  }

  function isPanelCloseChord(event) {
    return Boolean(event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey
      && !event.defaultPrevented && !event.isComposing
      && (event.code === 'Backslash' || event.key === '\\'));
  }

  // Ctrl+` (row 178): the chat's Terminal panel, from Chat only. Typed in the panel's own terminal it still toggles.
  function isTerminalChord(event) {
    return Boolean(event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey
      && !event.defaultPrevented && !event.isComposing
      && (event.code === 'Backquote' || event.key === '`'));
  }

  // Ctrl+Alt with no other modifier; stands down for AltGr, which reports Ctrl+Alt on Windows layouts that type characters with it.
  function isCtrlAlt(event) {
    return Boolean(event.ctrlKey && event.altKey && !event.metaKey && !event.shiftKey
      && !event.defaultPrevented && !event.isComposing
      && !(typeof event.getModifierState === 'function' && event.getModifierState('AltGraph')));
  }

  function isCtrlAltKey(event, letter) {
    return isCtrlAlt(event) && (event.code === `Key${letter.toUpperCase()}` || String(event.key || '').toLowerCase() === letter);
  }

  function createGlobalShortcutsController(deps) {
    const windowRef = deps.windowRef || (typeof window !== 'undefined' ? window : null);
    const documentRef = deps.documentRef || (windowRef && windowRef.document)
      || (typeof document !== 'undefined' ? document : null);
    const {
      setActiveView,
      newChat,
      togglePanel,
      openCapture,
      togglePaneSplit,
      toggleChatWidth,
      closeFocusedPanel,
      promoteHelper,
      appendClientLog,
    } = deps.callbacks || {};
    const isOverlayOpen = typeof deps.isOverlayOpen === 'function'
      ? deps.isOverlayOpen
      : function () { return false; };
    const rootRef = typeof globalThis !== 'undefined' ? globalThis : {};
    // Single source of truth shared with the rail; never re-declare the order.
    const viewOrder = (rootRef.rendererTopRailUtils || {}).VIEW_TAB_ORDER
      || ['home', 'chat', 'ide', 'logs', 'settings'];
    // A launcher-style overlay (the command palette) yields to the capture
    // chord: the chord dismisses it through the owner's close path -- the same
    // one Escape runs -- and proceeds. A modal, or anything stacked on the
    // launcher, still stands every chord down.
    const overlayManager = deps.overlayManager || null;
    const captureYieldingOverlayIds = Array.isArray(deps.captureYieldingOverlayIds)
      ? deps.captureYieldingOverlayIds.filter(Boolean) : [];

    function isCaptureChord(event) {
      return Boolean(event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey
        && !event.defaultPrevented && !event.isComposing
        && (event.key === ' ' || event.code === 'Space'));
    }

    function dismissCaptureYieldingOverlay() {
      if (!overlayManager || typeof overlayManager.getDepth !== 'function'
        || typeof overlayManager.requestClose !== 'function') return false;
      let depth;
      try { depth = overlayManager.getDepth(); } catch (_err) { return false; }
      if (depth !== 1) return false;
      const id = captureYieldingOverlayIds.find((candidate) => overlayManager.isOpen?.(candidate) === true);
      return Boolean(id) && overlayManager.requestClose(id, 'capture_chord') === true;
    }

    function handleKeydown(event) {
      // A managed overlay (quick settings, a confirm dialog) owns the keyboard
      // while it is up: switching views or creating a chat behind a modal --
      // and handing focus to a rail tab the overlay just marked inert -- is
      // never what the chord meant. The capture chord stands down too, unless
      // the only open overlay is a launcher it may dismiss (the palette).
      let overlayOpen = false;
      try { overlayOpen = isOverlayOpen() === true; } catch (_err) { /* noop */ }
      if (overlayOpen && !(isCaptureChord(event) && dismissCaptureYieldingOverlay())) {
        return;
      }
      // Ctrl+Shift+Space → scratchpad quick-capture, handled before the no-shift
      // guard below (this is the one shifted chord we own). Fires from any view
      // and even from inside editors — it is the dedicated capture trigger.
      if (isCaptureChord(event)) {
        if (typeof openCapture === 'function') {
          event.preventDefault();
          // A held chord auto-repeats keydown; act on the first press only.
          if (event.repeat) return;
          openCapture();
          appendClientLog?.('INFO', 'shortcuts.scratchpad_capture', { key: 'Ctrl+Shift+Space' });
        }
        return;
      }
      if (isCtrlAltKey(event, 'w')) {
        if (typeof toggleChatWidth !== 'function' || isForeignTextEditingSurfaceFocused(documentRef)) return;
        event.preventDefault();
        if (event.repeat) return;
        // The toggle logs chat.chat_width_toggle with source 'shortcut'.
        toggleChatWidth();
        return;
      }
      if (isPanelCloseChord(event)) {
        if (typeof closeFocusedPanel !== 'function' || event.repeat || isInsideWorkspaceView(event)
          || isForeignTextEditingSurfaceFocused(documentRef)) return;
        // The chord is claimed only when it closed something; otherwise the key keeps its default.
        if (closeFocusedPanel() === true) {
          event.preventDefault();
          appendClientLog?.('INFO', 'shortcuts.panel_close', { key: 'Ctrl+\\' });
        }
        return;
      }
      if (isTerminalChord(event)) {
        const panel = (windowRef && windowRef.rendererChatTerminalPanel) || rootRef.rendererChatTerminalPanel;
        if (!panel || typeof panel.toggle !== 'function' || panel.isAvailable?.() === false || isInsideWorkspaceView(event)
          || documentRef?.documentElement?.dataset?.activeView !== 'chat'
          || (!closestOf(event.target, '.chat-terminal-panel') && isForeignTextEditingSurfaceFocused(documentRef))) return;
        event.preventDefault();
        event.stopPropagation(); // the terminal itself would read it as NUL
        if (event.repeat) return;
        // Row 204: open in the drawer but focused elsewhere, the chord brings the keyboard to it; from inside, it closes.
        const term = panel.isOpen?.() === true && !closestOf(event.target, '.chat-terminal-panel')
          ? documentRef?.querySelector?.('.chat-terminal-panel .xterm-helper-textarea') : null;
        if (term && typeof term.focus === 'function') { term.focus(); return; }
        Promise.resolve(panel.toggle({})).catch(() => {});
        appendClientLog?.('INFO', 'shortcuts.terminal_toggle', { key: 'Ctrl+`' });
        return;
      }
      // Ctrl+Alt+B on the Board: its chat column; in Chat (row 190): the right stack; in the Workspace: the chat's stack,
      // when focus sits outside the page (on its top tab, say). Inside it the Workspace keymap keeps the key.
      if (isCtrlAltKey(event, 'b')) {
        const view = documentRef?.documentElement?.dataset?.activeView;
        if (isInsideWorkspaceView(event) || isForeignTextEditingSurfaceFocused(documentRef) || (view !== 'board' && view !== 'chat' && view !== 'ide')) return;
        // A held chord auto-repeats keydown; toggle on the first press only.
        if (event.repeat) { event.preventDefault(); return; }
        if (view === 'chat') {
          const chat = (windowRef && windowRef.rendererChatWorkbenchController) || rootRef.rendererChatWorkbenchController;
          if (chat?.toggle?.('right') === true) {
            event.preventDefault();
            appendClientLog?.('INFO', 'shortcuts.chat_right_toggle', { key: 'Ctrl+Alt+B' });
          }
          return;
        }
        if (view === 'ide') {
          const wiring = (windowRef && windowRef.rendererIdeWorkbenchWiring) || rootRef.rendererIdeWorkbenchWiring;
          if (wiring?.getActive?.()?.toggleSecondarySide?.() === true) {
            event.preventDefault();
            appendClientLog?.('INFO', 'shortcuts.ide_chat_toggle', { key: 'Ctrl+Alt+B' });
          }
          return;
        }
        const page = (windowRef && windowRef.rendererBoardPage) || rootRef.rendererBoardPage;
        if (page?.toggleChat?.() === true) {
          event.preventDefault();
          appendClientLog?.('INFO', 'shortcuts.board_chat_toggle', { key: 'Ctrl+Alt+B' });
        }
        return;
      }
      if (isPaneSplitChord(event)) {
        if (typeof togglePaneSplit !== 'function' || isForeignTextEditingSurfaceFocused(documentRef)) return;
        event.preventDefault();
        if (event.repeat) return;
        const toggled = togglePaneSplit();
        appendClientLog?.('INFO', 'shortcuts.pane_split_toggle', { toggled: toggled === true });
        return;
      }
      // Ctrl+Alt+1..7: the view tabs from anywhere, editors included (O1).
      if (isCtrlAlt(event) && (DIGIT_KEYS.indexOf(digitOf(event)) >= 0 || TAB_DIGITS[digitOf(event)])) {
        if (TAB_DIGITS[digitOf(event)]) openTabView(event, digitOf(event), 'Ctrl+Alt+');
        else switchView(event, DIGIT_KEYS.indexOf(digitOf(event)), `Ctrl+Alt+${digitOf(event)}`);
        return;
      }
      if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
        return;
      }
      if (event.defaultPrevented || event.isComposing) {
        return;
      }
      const lowerKey = String(event.key || '').toLowerCase();
      // Ctrl+B from the Workspace's Monaco editor toggles the side that holds Files.
      const workspaceEditorB = lowerKey === 'b' && isInsideWorkspaceView(event)
        && Boolean(closestOf(event.target, '.monaco-editor'));
      // UIUX-020: Monaco, the terminal, the composer, and every other
      // text-editing surface own their own keystrokes while focused --
      // digit/N/B must not steal focus out from under someone mid-edit.
      // The Ctrl+Shift+Space chord above is exempt by design; everything
      // past this point is not.
      if (isTextEditingSurfaceFocused(documentRef) && !workspaceEditorB) {
        return;
      }
      const key = String(event.key || '');
      const digitIndex = DIGIT_KEYS.indexOf(key);
      const lower = key.toLowerCase();
      // The Workspace keymap owns Ctrl+1..5 (editor groups) and Ctrl+N (new file).
      if ((digitIndex >= 0 || TAB_DIGITS[key] || lower === 'n') && isInsideWorkspaceView(event)) {
        return;
      }
      if (digitIndex >= 0) {
        switchView(event, digitIndex, `Ctrl+${key}`);
        return;
      }
      if (TAB_DIGITS[key]) {
        openTabView(event, key, 'Ctrl+');
        return;
      }
      if (lower === 'n') {
        event.preventDefault();
        if (event.repeat) return;
        newChat?.();
        appendClientLog?.('INFO', 'shortcuts.new_chat', { key: 'Ctrl+N' });
        return;
      }
      if (lower === 'b') {
        event.preventDefault();
        if (event.repeat) return;
        // Row 257 (2E): a focused eligible foreground helper takes the key before the panel toggle.
        if (promoteHelper?.() === true) { appendClientLog?.('INFO', 'shortcuts.helper_background', {}); return; }
        const toggled = togglePanel?.();
        appendClientLog?.('INFO', 'shortcuts.panel_toggle', { toggled: toggled === true });
      }
    }

    // Digit from the physical key so Ctrl+Alt+digit holds on layouts where Alt
    // changes event.key.
    function digitOf(event) {
      const code = String(event.code || '');
      return /^Digit[1-7]$/.test(code) ? code.slice(5) : String(event.key || '');
    }

    // The Team tab exists only with a team (row 123, slice 1g-2), the Board tab only with its flag: the shell opens
    // it, lands focus on its tab and says whether it did. Without the tab the chord is not claimed and the key keeps its default.
    function openTabView(event, digit, prefix) {
      const viewId = TAB_DIGITS[digit];
      const open = viewId === 'team' ? 'openTeamView' : 'openBoardView';
      if (rootRef.rendererTopNavShellController?.[open]?.() !== true) return;
      event.preventDefault();
      appendClientLog?.('INFO', 'shortcuts.view_switch', { viewId, key: prefix + digit });
    }

    function switchView(event, digitIndex, chord) {
      event.preventDefault();
      const viewId = viewOrder[digitIndex];
      if (viewId && typeof setActiveView === 'function') {
        setActiveView(viewId);
        appendClientLog?.('INFO', 'shortcuts.view_switch', { viewId, key: chord });
        // Land focus on the destination toprail tab -- the same handoff
        // activateRailTab() does for mouse/arrow-key rail navigation, so the
        // chord never leaves focus stranded on a control that just moved into
        // a hidden/inert view.
        rootRef.rendererTopNavShellController?.focusActiveViewTab?.(viewId);
      }
    }

    function bind() {
      windowRef?.addEventListener?.('keydown', handleKeydown, true);
    }

    function dispose() {
      windowRef?.removeEventListener?.('keydown', handleKeydown, true);
    }

    return { bind, dispose, handleKeydown };
  }

  return { createGlobalShortcutsController };
});
