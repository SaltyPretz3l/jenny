/* renderer/features/renderer-ide-diff-toolbar-markup.js - the safety toolbar markup of a Jenny-change
 * diff tab: revert and per-hunk Reject/Restore controls. Split from
 * renderer-ide-diff-controller.js; pure string building over a review context. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeDiffToolbarMarkup = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  function createIdeDiffToolbarMarkup(deps) {
    const {
      actionButton, escapeHtml, fileNameOf, hunkUtils,
    } = deps;

    function perHunkAvailable(ctx) {
      return !ctx.reverted
        && ctx.reviewState === 'full'
        && ctx.hunks.length > 0
        && ctx.originalText !== null
        && ctx.baseConsistent
        && typeof hunkUtils.applyHunkDecisions === 'function';
    }

    function revertAvailable(ctx) {
      return ctx.originalText !== null && !ctx.reverted;
    }

    function hunkSummary(hunk, index) {
      const lines = Array.isArray(hunk.lines) ? hunk.lines : [];
      let added = 0;
      let removed = 0;
      for (const line of lines) {
        const prefix = String(line).charAt(0);
        if (prefix === '+') {
          added += 1;
        } else if (prefix === '-') {
          removed += 1;
        }
      }
      const at = Number(hunk.newStart) || 0;
      return jt('ide.diff.partAtLine', 'Part {part} (+{added} -{removed}) at line {line}', { part: index + 1, added, removed, line: at });
    }

    function buildHunkRow(ctx, hunk, index) {
      const rejected = ctx.rejected.has(index);
      const conflicted = ctx.conflicts.includes(index);
      const toggle = actionButton
        ? actionButton({
          label: rejected ? jt('ide.diff.restore', 'Restore') : jt('ide.diff.reject', 'Reject'),
          variant: rejected ? 'secondary' : 'ghost',
          size: 'sm',
          disabled: conflicted,
          ariaPressed: rejected,
          dataset: { 'ide-diff-hunk-toggle': String(index) },
          title: rejected ? jt('ide.diff.reapplyPart', 'Re-apply this part of Jenny’s change') : jt('ide.diff.undoPart', 'Undo just this part of Jenny’s change'),
        })
        : '';
      return `<span class="ide-diff-hunk${rejected ? ' ide-diff-hunk--rejected' : ''}`
        + `${conflicted ? ' ide-diff-hunk--conflict' : ''}">`
        + `<span class="ide-diff-hunk-summary">${escapeHtml(hunkSummary(hunk, index))}</span>`
        + toggle
        + '</span>';
    }

    function buildToolbarMarkup(ctx) {
      const fileName = fileNameOf(ctx.path);
      const canRevert = revertAvailable(ctx);
      const revertBtn = actionButton
        ? actionButton({
          label: jt('ide.diff.revertChange', 'Revert this change'),
          variant: 'danger',
          size: 'sm',
          disabled: !canRevert,
          dataset: { 'ide-diff-revert': '1' },
          title: canRevert
            ? jt('ide.diff.restoreVersionTitle', 'Restore {file} to the version before Jenny’s edit', { file: fileName })
            : jt('ide.diff.originalVersionUnavailable', 'The original version of this change is no longer available.'),
        })
        : '';
      let body;
      if (ctx.reverted) {
        body = '<span class="ide-diff-toolbar-note">' + escapeHtml(jt('ide.diff.changeReverted', 'This change has been reverted.')) + '</span>';
      } else if (perHunkAvailable(ctx)) {
        body = '<div class="ide-diff-toolbar-hunks">'
          + ctx.hunks.map((hunk, index) => buildHunkRow(ctx, hunk, index)).join('')
          + '</div>';
      } else {
        let note = jt('ide.diff.perLineUnavailableSummarized', 'Per-line review isn’t available for this change (the diff is summarized or too large).');
        if (ctx.originalText === null) {
          note = jt('ide.diff.perLineUnavailableOriginalMissing', 'Per-line review isn’t available for this change (the original version is no longer available).');
        } else if (ctx.reviewState === 'partial') {
          note = jt('ide.diff.perLineUnavailablePartial', 'Per-line review isn’t available for this change (only part of this change was captured for line-by-line review).');
        } else if (ctx.reviewState === 'full' && ctx.hunks.length > 0 && !ctx.baseConsistent) {
          note = jt('ide.diff.perLineUnavailableChanged', 'Per-line review isn’t available for this change (the file has changed since Jenny’s edit).');
        }
        body = `<span class="ide-diff-toolbar-note">${escapeHtml(note)}</span>`;
      }
      return '<div class="ide-diff-toolbar-inner">'
        + `<span class="ide-diff-toolbar-title">${escapeHtml(jt('ide.diff.reviewingChangeTo', 'Reviewing Jenny’s change to'))} <strong>${escapeHtml(fileName)}</strong></span>`
        + body
        + `<span class="ide-diff-toolbar-actions">${revertBtn}</span>`
        + '</div>';
    }

    return { perHunkAvailable, buildToolbarMarkup };
  }

  return { createIdeDiffToolbarMarkup };
});
