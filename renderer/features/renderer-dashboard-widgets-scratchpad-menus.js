/* renderer/features/renderer-dashboard-widgets-scratchpad-menus.js
 * The Home scratchpad widget's menus: the "..." note-actions menu and the per-tab context menu.
 * Split out of renderer-dashboard-widgets-scratchpad.js (row 236 W2.3).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererDashboardWidgetsScratchpadMenus = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const limits = globalThis.rendererScratchpadLimits || (typeof require === 'function' ? require('./renderer-scratchpad-limits.js') : null);
  const { MAX_PINS } = limits;

  // ctx: { actions, contextMenu, buildScratchpadMenu, getLastScratchpad, getNotes, getActiveNote, setNote,
  //   copyToClipboard, beginRename, deleteNote }
  function createScratchpadMenus(ctx) {
    const { actions, contextMenu, buildScratchpadMenu, getLastScratchpad, getNotes, getActiveNote, setNote, copyToClipboard, beginRename, deleteNote } = ctx;

    function openActionsMenu(body, anchor) {
      if (!contextMenu?.show || !buildScratchpadMenu) {
        return;
      }
      const ta = body.querySelector('#homeScratchpadInput');
      const active = getActiveNote(getLastScratchpad());
      // In markdown preview the textarea is gone; act on the note's saved text.
      const text = ta ? ta.value : String(active?.text || '');
      const selection = ta && typeof ta.selectionStart === 'number'
        ? String(ta.value).slice(ta.selectionStart, ta.selectionEnd)
        : '';
      const documentRef = body.ownerDocument;
      // Pin state for the active note.
      const pins = Array.isArray(getLastScratchpad()?.pins) ? getLastScratchpad().pins : [];
      const pinOpts = active
        ? { noteId: active.id, isPinned: pins.includes(active.id), pinsAtCap: pins.length >= MAX_PINS }
        : {};
      const present = (items) => contextMenu.show({
        items,
        anchorX: anchor.x,
        anchorY: anchor.y,
        rootEl: body,
        onActionError: (error) => setNote(body, String(error?.message || error || jt('dashboard.widgets.scratchpad.actionFailed', 'Action failed.')), true),
      });
      const finish = (canSaveFile) => present(buildScratchpadMenu({
        actions,
        text,
        selection,
        title: String(active?.title || ''),
        canSaveFile,
        settings: getLastScratchpad()?.settings || {},
        copyText: (value) => copyToClipboard(value, documentRef),
        onResult: (message, isError) => setNote(body, message, isError),
        ...pinOpts,
      }));
      if (actions?.canSaveFile) {
        Promise.resolve(actions.canSaveFile()).then(finish, () => finish(false));
      } else {
        finish(false);
      }
    }

    function openTabMenu(body, noteId, anchor) {
      if (!contextMenu?.show) {
        return;
      }
      const isLast = getNotes(getLastScratchpad()).length <= 1;
      contextMenu.show({
        items: [
          { label: jt('common.rename', 'Rename'), action: () => beginRename(body, noteId) },
          { separator: true },
          {
            label: jt('dashboard.widgets.scratchpad.deleteNote', 'Delete note'),
            disabled: isLast,
            shortcutHint: isLast ? jt('dashboard.widgets.scratchpad.lastNoteHint', 'last note') : '',
            action: isLast ? undefined : () => deleteNote(body, noteId),
          },
        ],
        anchorX: anchor.x,
        anchorY: anchor.y,
        rootEl: body,
      });
    }

    // Pointer position when the event has one, else just below `fallbackEl`
    // (keyboard paths pass a null event).
    function menuAnchor(event, fallbackEl) {
      if (event?.clientX || event?.clientY) {
        return { x: event.clientX || 0, y: event.clientY || 0 };
      }
      const rect = fallbackEl?.getBoundingClientRect?.();
      return { x: rect ? rect.left : 0, y: rect ? rect.bottom : 0 };
    }

    return { openActionsMenu, openTabMenu, menuAnchor };
  }

  return { createScratchpadMenus };
});
