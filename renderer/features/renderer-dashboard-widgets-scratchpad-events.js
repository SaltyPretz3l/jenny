/* renderer/features/renderer-dashboard-widgets-scratchpad-events.js
 * The Home scratchpad widget's delegated body listeners (input, click, double-click, context menu,
 * keyboard, focus-out) and their per-body teardown. Split out of renderer-dashboard-widgets-scratchpad.js
 * (row 236 W2.3); every action they trigger stays in the widget.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererDashboardWidgetsScratchpadEvents = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const BODY_TEARDOWNS = new WeakMap();

  // ctx: { actions, status, getBodyTeardown, setBodyTeardown, getLastScratchpad, getNotes, getRenamingNoteId,
  //   autosizeField, tabElements, settleSave, beginRename, endRename, requestDelete, switchTo, addNote, toggleCheck,
  //   togglePreview, openActionsMenu, openTabMenu, menuAnchor }
  function createScratchpadEvents(ctx) {
    const { actions, status, getLastScratchpad, getNotes, getRenamingNoteId, autosizeField, tabElements, settleSave, beginRename, endRename, requestDelete, switchTo, addNote, toggleCheck, togglePreview, openActionsMenu, openTabMenu, menuAnchor } = ctx;
    const { syncCount, setNote, setMeta } = status;

    // Delegated listeners are bound once per body (render() calls this first);
    // the WeakMap entry identifies this widget's live binding.
    function bindBody(body) {
      if (ctx.getBodyTeardown() && BODY_TEARDOWNS.get(body) === ctx.getBodyTeardown()) {
        return;
      }
      BODY_TEARDOWNS.get(body)?.();
      ctx.getBodyTeardown()?.();

      function handleInput(event) {
        const target = event.target;
        if (target?.id !== 'homeScratchpadInput') {
          return;
        }
        // Auto-grow first: it is presentation only, so it must not depend on a
        // save pipeline being wired.
        autosizeField(target);
        syncCount(body, target.value);
        if (!actions) {
          return;
        }
        // Per keystroke: touch the status line only when it actually changes.
        if (body.querySelector('[data-scratchpad-note]')?.textContent) {
          setNote(body, '', false);
        }
        setMeta(body, jt('common.saving', 'Saving…'));
        const noteId = body.querySelector('.dashboard-scratchpad__tab[aria-selected="true"]')
          ?.dataset.scratchpadTab || '';
        actions.queueSave(target.value, noteId, (saved) => settleSave(body, saved));
      }

      function handleClick(event) {
        const target = event.target;
        if (!actions || !target?.closest) {
          return;
        }
        const editBtn = target.closest('[data-scratchpad-edit]');
        if (editBtn) {
          beginRename(body, editBtn.dataset.scratchpadEdit);
          return;
        }
        const closeBtn = target.closest('[data-scratchpad-close]');
        if (closeBtn) {
          requestDelete(body, closeBtn.dataset.scratchpadClose, menuAnchor(event, closeBtn));
          return;
        }
        const tab = target.closest('[data-scratchpad-tab]');
        if (tab) {
          switchTo(body, tab.dataset.scratchpadTab);
          return;
        }
        if (target.closest('[data-scratchpad-add]')) {
          addNote(body);
          return;
        }
        if (target.closest('[data-scratchpad-preview-toggle]')) {
          togglePreview(body);
          return;
        }
        const checkRow = target.closest('[data-scratchpad-check]');
        if (checkRow) {
          toggleCheck(body, Number(checkRow.dataset.scratchpadCheck));
          return;
        }
        const menuBtn = target.closest('[data-scratchpad-actions]');
        if (menuBtn) {
          openActionsMenu(body, menuAnchor(event, menuBtn));
        }
      }

      function handleDoubleClick(event) {
        const tab = event.target?.closest?.('[data-scratchpad-tab]');
        if (tab) {
          beginRename(body, tab.dataset.scratchpadTab);
        }
      }

      function handleContextMenu(event) {
        const tab = event.target?.closest?.('[data-scratchpad-tab]');
        if (tab) {
          event.preventDefault();
          openTabMenu(body, tab.dataset.scratchpadTab, menuAnchor(event, tab));
        }
      }

      function handleKeydown(event) {
        const target = event.target;
        if (target?.dataset?.scratchpadRename != null) {
          if (event.isComposing) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            endRename(body, true, target);
          } else if (event.key === 'Escape') {
            event.preventDefault();
            endRename(body, false, target);
          }
          return;
        }
        const tab = target?.closest?.('[data-scratchpad-tab]');
        if (!tab) {
          return;
        }
        if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
          event.preventDefault();
          const tabs = tabElements(body);
          const index = tabs.indexOf(tab);
          const next = event.key === 'ArrowRight' ? tabs[index + 1] : tabs[index - 1];
          if (next) {
            next.focus();
          }
        } else if ((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu') {
          event.preventDefault();
          openTabMenu(body, tab.dataset.scratchpadTab, menuAnchor(null, tab));
        } else if (event.key === 'Delete') {
          event.preventDefault();
          if (getNotes(getLastScratchpad()).length > 1) {
            requestDelete(body, tab.dataset.scratchpadTab, menuAnchor(null, tab));
          }
        } else if (event.key === 'F2') {
          event.preventDefault();
          beginRename(body, tab.dataset.scratchpadTab);
        }
      }

      function handleFocusOut(event) {
        const target = event.target;
        if (target?.dataset?.scratchpadRename != null && getRenamingNoteId() != null) {
          const relatedTarget = event.relatedTarget;
          const movedIntoContextMenu = relatedTarget
            && typeof relatedTarget.closest === 'function'
            && relatedTarget.closest('.inv-context-menu');
          // Opening the body-level menu is not leaving the field: it synchronously takes focus.
          if (!movedIntoContextMenu) endRename(body, true, target);
        }
        // Persist the pad the moment the textarea loses focus, so the last
        // <600ms of typing survives a click-away AND a capture-from-anywhere
        // write (which reads shared state) can never race this debounce.
        if (target?.id === 'homeScratchpadInput' && actions?.flushSave) {
          void Promise.resolve(actions.flushSave()).then((saved) => settleSave(body, saved));
        }
      }

      body.addEventListener('input', handleInput);
      body.addEventListener('click', handleClick);
      body.addEventListener('dblclick', handleDoubleClick);
      body.addEventListener('contextmenu', handleContextMenu);
      body.addEventListener('keydown', handleKeydown);
      body.addEventListener('focusout', handleFocusOut);
      const teardown = () => {
        body.removeEventListener('input', handleInput);
        body.removeEventListener('click', handleClick);
        body.removeEventListener('dblclick', handleDoubleClick);
        body.removeEventListener('contextmenu', handleContextMenu);
        body.removeEventListener('keydown', handleKeydown);
        body.removeEventListener('focusout', handleFocusOut);
        status.clear();
        if (BODY_TEARDOWNS.get(body) === teardown) BODY_TEARDOWNS.delete(body);
        if (ctx.getBodyTeardown() === teardown) ctx.setBodyTeardown(null);
      };
      ctx.setBodyTeardown(teardown);
      BODY_TEARDOWNS.set(body, teardown);
    }

    return { bindBody };
  }

  return { createScratchpadEvents };
});
