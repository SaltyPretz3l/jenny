/* renderer/features/renderer-dashboard-widgets-scratchpad-markup.js
 * Markup builders for the Home scratchpad widget: the note tab strip, the footer, the text field and the
 * markdown preview. Split out of renderer-dashboard-widgets-scratchpad.js (row 236 W2.3); pure string
 * builders, the widget keeps the DOM and the state.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererDashboardWidgetsScratchpadMarkup = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const limits = globalThis.rendererScratchpadLimits || (typeof require === 'function' ? require('./renderer-scratchpad-limits.js') : null);
  const { MAX_NOTES, MAX_NOTE_CHARS } = limits;

  // ctx: { actionButton, textField, escapeHtml, markdownModule, takeNewNoteId() }
  function createScratchpadMarkup(ctx) {
    const { actionButton, textField, escapeHtml, markdownModule } = ctx;

    function tabLabel(note, index) {
      const title = String(note?.title || '').trim();
      const generated = /^Note (\d+)$/.exec(title);
      if (title && !generated) {
        return title;
      }
      return jt('dashboard.widgets.scratchpad.noteNumber', 'Note {number}', { number: generated ? generated[1] : index + 1 });
    }

    // The active tab gets a rename pencil; every tab past the one-note floor
    // gets a close ×. Both sit at tabIndex -1 (reached via hover / right-click
    // / Delete) so the roving-tabindex arrow nav still cycles only the tab
    // buttons, never these controls.
    function tabControl(noteId, kind, glyph, ariaLabel, title) {
      return actionButton({
        plain: true,
        className: `dashboard-scratchpad__tab-${kind}`,
        label: glyph,
        ariaLabel,
        tabIndex: -1,
        title,
        dataset: { [`scratchpad-${kind}`]: noteId },
      });
    }

    function buildTabsHtml(notes, activeId) {
      const atFloor = notes.length <= 1;
      const newNoteId = ctx.takeNewNoteId();
      const renameLabel = jt('dashboard.widgets.scratchpad.renameNote', 'Rename note');
      const tabs = notes.map((note, index) => {
        const label = tabLabel(note, index);
        const selected = note.id === activeId;
        const tab = actionButton({
          plain: true,
          className: 'dashboard-scratchpad__tab',
          label,
          role: 'tab',
          ariaSelected: selected,
          ariaControls: 'homeScratchpadPanel',
          tabIndex: selected ? 0 : -1,
          title: jt('dashboard.widgets.scratchpad.doubleClickRename', '{label} — double-click to rename', { label }),
          dataset: { 'scratchpad-tab': note.id },
        });
        const edit = selected ? tabControl(note.id, 'edit', '✎', renameLabel, renameLabel) : '';
        const close = atFloor ? '' : tabControl(note.id, 'close', '×', jt('dashboard.widgets.scratchpad.deleteNamedNote', 'Delete {label}', { label }), jt('dashboard.widgets.scratchpad.deleteNote', 'Delete note'));
        const wrapClass = 'dashboard-scratchpad__tab-wrap'
          + (note.id === newNoteId ? ' dashboard-scratchpad__tab-wrap--new' : '');
        return `<div class="${wrapClass}">` + tab + edit + close + '</div>';
      }).join('');
      const atCap = notes.length >= MAX_NOTES;
      const add = actionButton({
        plain: true,
        className: 'dashboard-scratchpad__tab-add',
        label: '+',
        ariaLabel: jt('dashboard.widgets.scratchpad.newNote', 'New note'),
        disabled: atCap,
        title: atCap ? jt('dashboard.widgets.scratchpad.noteLimit', 'Up to {count} notes — delete one to add another', { count: MAX_NOTES }) : jt('dashboard.widgets.scratchpad.newNote', 'New note'),
        dataset: { 'scratchpad-add': '1' },
      });
      // The grow-in is one-shot: takeNewNoteId() consumed the id above, so a later repaint
      // (idle tick / note switch) rebuilds the same tab without re-animating.
      return '<div class="dashboard-scratchpad__tabs" role="tablist" aria-label="' + escapeHtml(jt('dashboard.widgets.scratchpad.notesLabel', 'Scratchpad notes')) + '">'
        + tabs + add + '</div>';
    }

    function buildFooterHtml(markdownOn, inPreview) {
      const previewToggle = markdownOn
        ? actionButton({
          plain: true,
          className: 'dashboard-scratchpad__preview-toggle',
          label: inPreview ? jt('common.edit', 'Edit') : jt('dashboard.widgets.scratchpad.preview', 'Preview'),
          ariaPressed: inPreview,
          title: inPreview ? jt('dashboard.widgets.scratchpad.backToEditing', 'Back to editing') : jt('dashboard.widgets.scratchpad.previewMarkdown', 'Preview markdown & checklists'),
          dataset: { 'scratchpad-preview-toggle': '1' },
        })
        : '';
      return '<div class="dashboard-scratchpad__footer">'
        + '<span class="dashboard-scratchpad__note" data-scratchpad-note aria-live="polite"></span>'
        + '<div class="dashboard-scratchpad__actions">'
        + '<span class="dashboard-scratchpad__count" data-scratchpad-count></span>'
        + '<span class="dashboard-scratchpad__saved" data-scratchpad-meta></span>'
        + previewToggle
        + actionButton({
          plain: true,
          className: 'dashboard-scratchpad__menu-btn',
          label: '⋯',
          ariaLabel: jt('dashboard.widgets.scratchpad.noteActions', 'Note actions'),
          title: jt('dashboard.widgets.scratchpad.noteActions', 'Note actions'),
          ariaHaspopup: 'menu',
          dataset: { 'scratchpad-actions': '1' },
        })
        + '</div>'
        + '</div>';
    }

    function buildFieldHtml(text, markdownOn) {
      return textField({
        id: 'homeScratchpadInput',
        multiline: true,
        value: text,
        maxLength: MAX_NOTE_CHARS,
        placeholder: markdownOn
          ? jt('dashboard.widgets.scratchpad.markdownPlaceholder', 'New note — jot, list, or “- [ ] task” for a checklist')
          : jt('dashboard.widgets.scratchpad.placeholder', 'Jot something down…'),
        ariaLabel: jt('dashboard.widgets.scratchpad.quickLabel', 'Quick scratchpad'),
        spellcheck: true,
        className: 'dashboard-scratchpad__field',
      });
    }

    function renderPreviewInner(text) {
      if (String(text || '').trim() === '') {
        return '<div class="dashboard-scratchpad__preview-empty">' + escapeHtml(jt('dashboard.widgets.scratchpad.nothingToPreview', 'Nothing to preview yet.')) + '</div>';
      }
      if (markdownModule && typeof markdownModule.renderPreviewHtml === 'function') {
        return markdownModule.renderPreviewHtml(String(text || ''), { actionButton, escapeHtml });
      }
      return '<div class="dashboard-scratchpad__preview-line">' + escapeHtml(String(text || '')) + '</div>';
    }

    function buildPreviewHtml(text) {
      return '<div class="dashboard-scratchpad__preview" data-scratchpad-preview'
        + ' role="group" aria-label="' + escapeHtml(jt('dashboard.widgets.scratchpad.previewLabel', 'Note preview')) + '">'
        + renderPreviewInner(text)
        + '</div>';
    }

    return { tabLabel, buildTabsHtml, buildFooterHtml, buildFieldHtml, renderPreviewInner, buildPreviewHtml };
  }

  return { createScratchpadMarkup };
});
