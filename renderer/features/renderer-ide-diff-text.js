/* renderer/features/renderer-ide-diff-text.js - pure text helpers for the Workspace IDE diff review
 * flows: mixed line-ending detection, the recorded-hunks placeholder, safe-read failure
 * messages and the legacy workspace-id test. Split from renderer-ide-diff-controller.js. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeDiffText = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  // More than one line-ending style (CRLF, lone CR, lone LF) in one file.
  // restoreEol can only re-apply ONE style, so a safety write over such a
  // file would rewrite every line ending (one stray CR made it all-CR).
  function hasMixedEol(raw) {
    const text = String(raw ?? '');
    const styles = [/\r\n/, /\r(?!\n)/, /(^|[^\r])\n/].filter((pattern) => pattern.test(text));
    return styles.length > 1;
  }

  // Plain-text rendering of a change whose pre-edit snapshot is gone
  // (evicted / never captured): the recorded hunks - or an honest note when
  // even those were truncated away - instead of a misleading side-by-side.
  function buildHunksSummaryText(change) {
    const path = String(change?.path || '');
    const status = String(change?.status || 'modified');
    const additions = Number(change?.additions) || 0;
    const deletions = Number(change?.deletions) || 0;
    const header = jt('ide.changes.recordedChangeSummary', 'The original version of this file is no longer available, '
      + 'so a side-by-side diff cannot be shown.\nRecorded change summary:\n\n'
      + '{path} - {status} (+{additions} -{deletions})', { path, status, additions, deletions });
    const hunks = Array.isArray(change?.hunks) ? change.hunks : [];
    if (!hunks.length) {
      const reason = change?.truncated
        ? jt('ide.changes.diffTooLargeForLineDetails', '\n\nThe diff was too large to record line by line ({reason}).', { reason: change.truncationReason || jt('ide.changes.truncatedReason', 'truncated') })
        : jt('ide.changes.noLineDetails', '\n\nNo line-level details were recorded for this change.');
      return header + reason;
    }
    const parts = hunks.map((hunk) => {
      const lines = Array.isArray(hunk?.lines) ? hunk.lines : [];
      return `@@ -${Number(hunk?.oldStart) || 0},${Number(hunk?.oldLines) || 0}`
        + ` +${Number(hunk?.newStart) || 0},${Number(hunk?.newLines) || 0} @@\n`
        + lines.join('\n');
    });
    return `${header}\n\n${parts.join('\n\n')}`;
  }

  function safeReadFailure(error) {
    const code = String(error?.code || error?.error_code || '').trim();
    if (code === 'CMP-WORKSPACEFS-0002') {
      return { code, message: jt('error.workspaceFs.pathInvalid', 'Path must be a workspace-relative path.') };
    }
    if (code === 'CMP-WORKSPACEFS-0011') {
      return { code, message: jt('error.workspaceFs.fileTooLarge', 'File is too large to open or save in the editor.') };
    }
    if (code === 'CMP-WORKSPACEFS-0008') {
      return { code, message: jt('error.workspaceFs.rootTransitioning', 'The workspace root is changing; retry after the transition completes.') };
    }
    if (code === 'CMP-WORKSPACEFS-0009' || code === 'workspace_file_operation_stale') {
      return { code, message: jt('ide.fileOps.rootChangedDuringRead', 'The workspace root changed during the file read.') };
    }
    if (code === 'CMP-WORKSPACEFS-0003') {
      return {
        code: code || 'unsafe_path',
        message: jt('ide.diff.outsideOriginatingWorkspace', 'This change cannot be opened because its file is outside the originating workspace.'),
      };
    }
    if (code === 'CMP-WORKSPACEFS-0004') {
      return {
        code,
        message: jt('ide.diff.fileUnavailable', 'This change cannot be opened because the file is no longer available.'),
      };
    }
    if (['CMP-WORKSPACEFS-0001', 'CMP-WORKSPACEFS-0007'].includes(code)) {
      return {
        code,
        message: jt('ide.diff.workspaceUnavailable', 'This change belongs to a workspace that is not currently available.'),
      };
    }
    return {
      code: code || 'workspace_read_failed',
      message: jt('ide.diff.safeReadFailed', 'Jenny could not safely read this file to build the diff.'),
    };
  }

  // Changes persisted before the workspace_id stamp existed ('' or the
  // ledger's 'unknown' fallback). Distinct from a positively different
  // workspace: the snapshot store is content-addressed by before_hash, so a
  // snapshot hit is proof of the right original regardless of the missing
  // stamp, and a miss degrades to the recorded-hunks placeholder.
  function isLegacyWorkspaceId(originWorkspaceId) {
    return originWorkspaceId === '' || originWorkspaceId === 'unknown';
  }

  return {
    hasMixedEol, buildHunksSummaryText, safeReadFailure, isLegacyWorkspaceId,
  };
});
