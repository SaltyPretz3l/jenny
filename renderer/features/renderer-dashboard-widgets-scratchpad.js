/* Quick-capture scratchpad widget for the Home dashboard.
 *
 * A small set of named notes (tabs), an "⋯" actions menu (send-to-chat /
 * copy / open-loop / calendar / save-as-file), inline rename, and quiet save
 * trust signals. A scratchpad with no notes yet renders the single-textarea
 * pad.
 *
 * The DOM builds once per card body; repaints only sync the textarea value
 * when it is NOT focused (a paint mid-typing never clobbers input) and rebuild
 * the tab strip only when its structure changes (render-key skip). Persistence
 * and routing live in the scratchpad-actions module (injected by the manager).
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererDashboardWidgetsScratchpad = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const windowRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const limits = globalThis.rendererScratchpadLimits || (typeof require === 'function' ? require('./renderer-scratchpad-limits.js') : null);
  const MIN_ROWS = limits.ROWS_MIN;
  const MAX_ROWS = limits.ROWS_MAX;
  const DEFAULT_ROWS = limits.ROWS_DEFAULT;
  // The widget's parts (row 236 W2.3): markup builders, footer status, menus and the body listeners.
  const markupUtils = globalThis.rendererDashboardWidgetsScratchpadMarkup || require('./renderer-dashboard-widgets-scratchpad-markup.js');
  const statusUtils = globalThis.rendererDashboardWidgetsScratchpadStatus || require('./renderer-dashboard-widgets-scratchpad-status.js');
  const menusUtils = globalThis.rendererDashboardWidgetsScratchpadMenus || require('./renderer-dashboard-widgets-scratchpad-menus.js');
  const eventsUtils = globalThis.rendererDashboardWidgetsScratchpadEvents || require('./renderer-dashboard-widgets-scratchpad-events.js');

  function defer(fn) {
    Promise.resolve().then(fn);
  }

  function createScratchpadWidget(deps = {}) {
    const textField = typeof deps.textField === 'function'
      ? deps.textField
      : (typeof windowRef.inventoryTextField === 'function' ? windowRef.inventoryTextField : null);
    const actionButton = typeof deps.actionButton === 'function'
      ? deps.actionButton
      : (typeof windowRef.inventoryActionButton === 'function' ? windowRef.inventoryActionButton : null);
    const actions = deps.actions || null;
    const contextMenu = deps.contextMenu
      || (windowRef.inventoryContextMenu && typeof windowRef.inventoryContextMenu.show === 'function'
        ? windowRef.inventoryContextMenu : null);
    const buildScratchpadMenu = (deps.menuModule && deps.menuModule.buildScratchpadMenu)
      || (windowRef.rendererDashboardScratchpadMenu && windowRef.rendererDashboardScratchpadMenu.buildScratchpadMenu)
      || null;
    // Opt-in markdown/checklist preview (scratchpad.settings.markdown). Absent
    // module ⇒ the preview toggle never renders, so the plain-text path is
    // completely untouched.
    const markdownModule = deps.markdownModule || windowRef.rendererDashboardScratchpadMarkdown || null;
    const nowProvider = typeof deps.nowProvider === 'function' ? deps.nowProvider : () => new Date();
    const escapeHtml = typeof textField?.escapeHtml === 'function' ? textField.escapeHtml : (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
    // Optimistic active note (lazily adopted from config), the last scratchpad
    // rendered (so delegated handlers can read note ids), the in-progress rename
    // target, and a one-shot "focus the textarea
    // after the next render" flag (used after add/switch so focus lands on the
    // freshly-built node, not a node about to be replaced by the echo repaint).
    let localActiveId = null;
    let lastConfigActiveId = null;
    let lastScratchpad = null;
    let renamingNoteId = null;
    let bodyTeardown = null;
    let focusAfterRender = false;
    // Transient view state for the markdown preview (never persisted). Reset to
    // edit on any note switch/add/delete so a tab change always lands on the
    // editable textarea, not a stale preview of the previous note.
    let previewMode = false;
    // The note text last rendered into the preview pane, so a repaint (30s tick /
    // stats update) skips reparsing identical HTML — which would otherwise drop
    // keyboard focus from a focused checklist row and waste work.
    let lastPreviewText = null;
    // Last font/height applied to the field, so an idle repaint skips redundant
    // writes when presentation changes from the widget menu.
    let appliedFont = null;
    let appliedRows = null;
    // One-shot: id of a just-added note so its tab plays the grow-in animation
    // exactly once (cleared the moment the strip is built).
    let newNoteId = null;

    const status = statusUtils.createScratchpadStatus({ nowProvider, windowRef });
    const { setNote, setMeta, syncSavedAt, syncMeta } = status;
    const markup = markupUtils.createScratchpadMarkup({
      actionButton,
      textField,
      escapeHtml,
      markdownModule,
      // The new tab's grow-in plays once: the strip build consumes the id.
      takeNewNoteId: () => { const id = newNoteId; newNoteId = null; return id; },
    });
    const { tabLabel, buildTabsHtml, buildFooterHtml, buildFieldHtml, renderPreviewInner, buildPreviewHtml } = markup;

    function getNotes(scratchpad) {
      return Array.isArray(scratchpad?.notes) ? scratchpad.notes : [];
    }

    function resolveActiveId(scratchpad) {
      const notes = getNotes(scratchpad);
      if (localActiveId && notes.some((note) => note.id === localActiveId)) {
        return localActiveId;
      }
      const configActive = scratchpad?.activeNoteId;
      if (notes.some((note) => note.id === configActive)) {
        return configActive;
      }
      return notes[0]?.id || '';
    }

    function getActiveNote(scratchpad) {
      const notes = getNotes(scratchpad);
      if (notes.length === 0) {
        return null;
      }
      const id = resolveActiveId(scratchpad);
      return notes.find((note) => note.id === id) || notes[0];
    }

    // A pad write settled. Failure replaces "Saving…" with the error (the draft
    // stays pending and retries on the next edit, blur or note action); success
    // refreshes "Saved · …" unless a newer draft is already queued, which also
    // clears a "Saving…" whose write needed no echo (a draft for a deleted note).
    function settleSave(body, saved) {
      if (saved === false) {
        setMeta(body, '');
        setNote(body, jt('dashboard.scratchpad.actions.saveNoteFailed', 'Could not save the note.'), true);
        return;
      }
      const active = getActiveNote(lastScratchpad);
      if (saved === true && active && actions?.pendingDraftFor?.(active.id) == null) {
        syncSavedAt(body, active);
      }
    }

    // Markdown preview is available only when the opt-in setting is on AND the
    // preview module loaded; otherwise the plain textarea path is unchanged.
    function markdownEnabled(scratchpad) {
      return Boolean(markdownModule) && scratchpad?.settings?.markdown === true;
    }

    // Reflect the persisted font/height settings on the live field without a
    // rebuild, so a Settings change shows on the next Home repaint. rows is
    // re-clamped defensively (the schema is the real enforcer).
    function applyFieldSettings(body, scratchpad, force) {
      const settings = scratchpad?.settings || null;
      const font = settings && settings.font === 'mono' ? 'mono' : 'prose';
      const raw = settings && Number.isFinite(Number(settings.rows)) ? Math.trunc(Number(settings.rows)) : DEFAULT_ROWS;
      const rows = Math.max(MIN_ROWS, Math.min(MAX_ROWS, raw));
      // Idle repaints (the 30s tick) skip the DOM writes when nothing changed; a
      // rebuild passes force=true because its textarea is fresh (rows reset to 3).
      if (!force && font === appliedFont && rows === appliedRows) {
        return;
      }
      const rootEl = body.querySelector('.dashboard-scratchpad');
      if (rootEl) {
        rootEl.dataset.font = font;
      }
      const ta = body.querySelector('#homeScratchpadInput');
      if (ta) {
        ta.rows = rows;
        // A new floor (grip drag / Settings change) re-measures against it.
        autosizeField(ta);
      }
      appliedFont = font;
      appliedRows = rows;
    }

    // Auto-grow the field to its content: reset the height so the box collapses
    // to the rows-derived floor, then take the measured scrollHeight. `rows`
    // therefore stays the MINIMUM (a shorter note can never shrink past it) and
    // the stylesheet's max-height is the ceiling, past which the field scrolls
    // internally again. Purely visual — this NEVER writes config; only the
    // corner grip persists rows.
    function autosizeField(textarea) {
      if (!textarea || !textarea.style) {
        return;
      }
      textarea.style.height = 'auto';
      const measured = Number(textarea.scrollHeight);
      if (Number.isFinite(measured) && measured > 0) {
        textarea.style.height = `${measured}px`;
      }
    }

    function tabsKeyFor(notes, activeId) {
      return JSON.stringify([notes.map((n) => n.id), notes.map((n) => String(n.title || '')), activeId]);
    }

    function tabElements(body) {
      return Array.prototype.slice.call(body.querySelectorAll('[data-scratchpad-tab]'));
    }

    function findTab(body, noteId) {
      return tabElements(body).find((el) => el.dataset.scratchpadTab === noteId) || null;
    }

    function focusTextarea(body) {
      const ta = body.querySelector('#homeScratchpadInput');
      if (ta) {
        defer(() => { try { ta.focus(); } catch (_error) { /* focus is best-effort */ } });
      }
    }

    // Keep the active tab visible when the strip overflows (many notes). Minimal
    // scroll (nearest) so it never tugs the page vertically; best-effort across
    // environments that lack scrollIntoView options.
    function scrollActiveTabIntoView(body, activeId) {
      const tab = findTab(body, activeId);
      if (tab && typeof tab.scrollIntoView === 'function') {
        try {
          tab.scrollIntoView({ inline: 'nearest', block: 'nearest' });
        } catch (_error) {
          /* options-form unsupported ⇒ leave scroll position as-is */
        }
      }
    }

    // ---- interactions ------------------------------------------------------

    // Settle a note action: show its { error } in the footer, else hand the
    // result to `onOk` (optional).
    function runNoteAction(body, pending, onOk) {
      void Promise.resolve(pending).then((result) => {
        if (result && result.error) {
          setNote(body, result.error, true);
          return;
        }
        onOk?.(result);
      });
    }

    function switchTo(body, noteId) {
      if (!noteId || !actions?.setActiveNote) {
        return;
      }
      if (resolveActiveId(lastScratchpad) === noteId) {
        focusTextarea(body);
        return;
      }
      // setActiveNote flushes the outgoing note's pending save first (the queued
      // save is pinned to the OLD note id), then persists the pointer.
      runNoteAction(body, actions.setActiveNote(noteId), (result) => {
        if (result?.ok === true) adoptActive(body, noteId);
      });
    }

    // Select `noteId` after a switch/add/delete settled: back to the editable
    // textarea, focus it, and re-render now — the config echo already repainted
    // with the OLD active id, so this makes the right note selected before any
    // input can fire and consumes the focus flag immediately.
    function adoptActive(body, noteId) {
      localActiveId = noteId;
      previewMode = false;
      focusAfterRender = renamingNoteId == null;
      renderMulti(body, lastScratchpad);
    }

    function addNote(body) {
      if (!actions?.addNote) {
        return;
      }
      runNoteAction(body, actions.addNote(), (result) => {
        if (result && result.activeNoteId) {
          // Play the grow-in once. The write's echo already rebuilt the strip
          // (before this id was known), so force one more strip build to show it.
          newNoteId = result.activeNoteId;
          body.dataset.scratchpadTabsKey = '';
          adoptActive(body, result.activeNoteId);
        }
      });
    }

    function deleteNote(body, noteId) {
      if (!actions?.deleteNote) {
        return;
      }
      const activeBefore = resolveActiveId(lastScratchpad);
      runNoteAction(body, actions.deleteNote(noteId), (result) => {
        // Deleting a background tab keeps the active note, its view and focus.
        if (result && result.activeNoteId && result.activeNoteId !== activeBefore) {
          adoptActive(body, result.activeNoteId);
        }
      });
    }

    // Quick-delete entry point for the per-tab × and the Delete key. A note with
    // content routes through a one-item confirm (reuse the context menu) so a
    // stray click can't drop written text; an empty note deletes immediately.
    function requestDelete(body, noteId, anchor) {
      const notes = getNotes(lastScratchpad);
      const note = notes.find((n) => n.id === noteId);
      if (!note) {
        return;
      }
      // The active note's live field may hold text its save hasn't persisted yet.
      const live = noteId === resolveActiveId(lastScratchpad)
        ? body.querySelector('#homeScratchpadInput')?.value
        : undefined;
      const hasText = String(live ?? note.text ?? '').trim() !== '';
      if (!hasText || !contextMenu?.show) {
        deleteNote(body, noteId);
        return;
      }
      const label = tabLabel(note, notes.indexOf(note));
      contextMenu.show({
        items: [
          { label: jt('dashboard.widgets.scratchpad.deleteNamedNoteQuoted', 'Delete “{label}”', { label }), action: () => deleteNote(body, noteId) },
        ],
        anchorX: anchor.x,
        anchorY: anchor.y,
        rootEl: body,
      });
    }

    function beginRename(body, noteId) {
      const tab = findTab(body, noteId);
      // Every tab is wrapped (buildTabsHtml). Bail if the wrap or the field
      // primitive is somehow missing.
      const wrap = tab?.closest?.('.dashboard-scratchpad__tab-wrap');
      if (!wrap || !textField) {
        return;
      }
      renamingNoteId = noteId;
      const note = getNotes(lastScratchpad).find((n) => n.id === noteId);
      // Replace the WHOLE tab wrapper, not just the label button — otherwise the
      // sibling hover controls (× / pencil) linger over the rename input.
      // endRename rebuilds the strip, restoring everything.
      wrap.innerHTML = textField({
        id: 'homeScratchpadRename',
        value: String(note?.title || ''),
        maxLength: 60,
        ariaLabel: jt('dashboard.widgets.scratchpad.renameNote', 'Rename note'),
        spellcheck: true,
        className: 'dashboard-scratchpad__rename',
        dataset: { 'scratchpad-rename': noteId },
      });
      defer(() => {
        const input = body.querySelector('#homeScratchpadRename');
        if (input) {
          input.focus();
          if (typeof input.select === 'function') {
            input.select();
          }
        }
      });
    }

    function endRename(body, commit, input) {
      if (renamingNoteId == null) {
        return;
      }
      const noteId = renamingNoteId;
      const value = input ? input.value : '';
      renamingNoteId = null;
      if (commit && actions?.renameNote) {
        runNoteAction(body, actions.renameNote(noteId, value));
      }
      // Force a strip rebuild so the inline input is replaced even when the title
      // is unchanged (an unchanged title leaves the render-key untouched, so the
      // echo repaint alone would leave the input in place).
      body.dataset.scratchpadTabsKey = '';
      if (lastScratchpad) {
        renderMulti(body, lastScratchpad);
      }
    }

    // Toggle a `- [ ]`/`- [x]` checklist line from the preview, persist, and
    // re-render. Optimistic: the preview repaints from a local copy of the note
    // immediately (shared app state only changes through the echo), then the
    // debounced writer is flushed so the change lands without waiting.
    function toggleCheck(body, lineIndex) {
      if (!markdownModule || typeof markdownModule.toggleChecklistLine !== 'function') {
        return;
      }
      // Settle any in-flight/pending pad save FIRST (e.g. edits made right before
      // entering preview, flushed on the textarea's focusout) so the toggle lands
      // on the latest reconciled text, never a stale pre-echo snapshot — then
      // read, toggle, persist. A failed settle leaves an unsaved draft the toggle
      // would overwrite, so stop and say so instead.
      Promise.resolve(actions?.flushSave?.()).then((saved) => {
        if (saved === false) {
          settleSave(body, false);
          return;
        }
        const note = getActiveNote(lastScratchpad);
        if (!note) {
          return;
        }
        const current = String(note.text || '');
        const nextText = markdownModule.toggleChecklistLine(current, lineIndex);
        if (nextText === current) {
          return;
        }
        lastScratchpad = {
          ...lastScratchpad,
          notes: getNotes(lastScratchpad).map((n) => (n === note ? { ...n, text: nextText } : n)),
        };
        renderMulti(body, lastScratchpad);
        if (actions?.queueSave) {
          actions.queueSave(nextText, note.id);
          void Promise.resolve(actions.flushSave?.()).then((ok) => settleSave(body, ok));
        }
      });
    }

    function togglePreview(body) {
      previewMode = !previewMode;
      renderMulti(body, lastScratchpad);
    }

    const menus = menusUtils.createScratchpadMenus({
      actions,
      contextMenu,
      buildScratchpadMenu,
      getLastScratchpad: () => lastScratchpad,
      getNotes,
      getActiveNote,
      setNote,
      copyToClipboard: status.copyToClipboard,
      beginRename,
      deleteNote,
    });
    const { openActionsMenu, openTabMenu, menuAnchor } = menus;
    const { bindBody } = eventsUtils.createScratchpadEvents({
      actions,
      status,
      getBodyTeardown: () => bodyTeardown,
      setBodyTeardown: (teardown) => { bodyTeardown = teardown; },
      getLastScratchpad: () => lastScratchpad,
      getNotes,
      getRenamingNoteId: () => renamingNoteId,
      autosizeField,
      tabElements,
      settleSave,
      beginRename,
      endRename,
      requestDelete,
      switchTo,
      addNote,
      toggleCheck,
      togglePreview,
      openActionsMenu,
      openTabMenu,
      menuAnchor,
    });

    // ---- render ------------------------------------------------------------

    function renderMulti(body, scratchpad) {
      const activeNote = getActiveNote(scratchpad);
      if (!activeNote) {
        return;
      }
      const notes = getNotes(scratchpad);
      const activeId = activeNote.id;
      // A queued or failed-save draft is newer than the persisted text: show it,
      // never repaint the older text over it (the next keystroke would save that).
      const draft = actions?.pendingDraftFor?.(activeId) ?? null;
      const text = draft ?? String(activeNote.text ?? '');
      const key = tabsKeyFor(notes, activeId);
      const markdownOn = markdownEnabled(scratchpad);
      if (!markdownOn) {
        previewMode = false;
      }
      const showPreview = markdownOn && previewMode;
      // markdownOn is part of the view: it decides the footer's Preview toggle
      // and the field placeholder, which only a rebuild writes.
      const wantView = showPreview ? 'preview' : (markdownOn ? 'edit-md' : 'edit');

      const existing = body.querySelector('#homeScratchpadInput');
      // Rebuild on a mode change, a view flip (edit⇄preview, markdown on/off), or
      // when the view's own node is missing (e.g. after the registry replaced a
      // body whose render threw). The view dataset is what lets the preview
      // toggle swap the field for the preview pane (the textarea still exists at
      // that moment, so the sync path alone would never switch views).
      const needsRebuild = body.dataset.scratchpadMode !== 'multi'
        || body.dataset.scratchpadView !== wantView
        || !(showPreview ? body.querySelector('[data-scratchpad-preview]') : existing);
      if (needsRebuild) {
        body.dataset.scratchpadMode = 'multi';
        body.dataset.scratchpadView = wantView;
        body.innerHTML = '<div class="dashboard-scratchpad" data-scratchpad-v2>'
          + buildTabsHtml(notes, activeId)
          + '<div class="dashboard-scratchpad__panel" id="homeScratchpadPanel"'
          + ' role="tabpanel" aria-label="' + escapeHtml(jt('dashboard.widgets.scratchpad.noteContent', 'Note content')) + '">'
          + (showPreview ? buildPreviewHtml(text) : buildFieldHtml(text, markdownOn))
          + '</div>'
          + buildFooterHtml(markdownOn, previewMode)
          + '</div>';
        body.dataset.scratchpadTabsKey = key;
        lastPreviewText = showPreview ? text : null;
        // The fresh DOM has no rename input, so no rename is open any more.
        renamingNoteId = null;
        scrollActiveTabIntoView(body, activeId);
      } else if (showPreview) {
        // Only rebuild the preview when the text actually changed (see lastPreviewText).
        if (lastPreviewText !== text) {
          body.querySelector('[data-scratchpad-preview]').innerHTML = renderPreviewInner(text);
          lastPreviewText = text;
        }
      } else if (body.ownerDocument.activeElement !== existing && existing.value !== text) {
        // Note switch / echoed save: the new text needs a fresh measurement.
        existing.value = text;
        autosizeField(existing);
      }
      // The strip-only sync is the single guard that protects a live rename
      // input (its `renamingNoteId == null` condition skips the rebuild).
      if (!needsRebuild && renamingNoteId == null && body.dataset.scratchpadTabsKey !== key) {
        const strip = body.querySelector('.dashboard-scratchpad__tabs');
        if (strip) {
          strip.outerHTML = buildTabsHtml(notes, activeId);
          scrollActiveTabIntoView(body, activeId);
        }
        body.dataset.scratchpadTabsKey = key;
      }
      applyFieldSettings(body, scratchpad, needsRebuild); // fresh DOM ⇒ always apply
      syncMeta(body, activeNote, text, draft !== null);
      if (focusAfterRender && !showPreview) {
        focusAfterRender = false;
        focusTextarea(body);
      }
    }

    return {
      id: 'scratchpad',
      title: jt('dashboard.widgets.scratchpad.title', 'Scratchpad'),
      render(body, ctx) {
        if (!body || !textField || !actionButton) {
          return;
        }
        bindBody(body);
        const scratchpad = ctx?.state?.homeConfig?.scratchpad;
        lastScratchpad = scratchpad;
        // Another writer (the pin popover's Open in Home) moved the persisted
        // active note: adopt it over this widget's last local pick.
        if (scratchpad?.activeNoteId !== lastConfigActiveId) {
          lastConfigActiveId = scratchpad?.activeNoteId;
          localActiveId = null;
        }
        // The saved config always carries at least one note (home-config-schema),
        // so a scratchpad with none is not loaded yet: draw nothing until it is.
        if (getNotes(scratchpad).length > 0) {
          renderMulti(body, scratchpad);
        }
      },
      dispose() {
        bodyTeardown?.();
      },
    };
  }

  return { createScratchpadWidget };
});
