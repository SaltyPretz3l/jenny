/* renderer/chat/renderer-diff-hunks-render.js
 * Shared escaped-HTML unified-diff hunk renderer. Lifted out of
 * renderer-transcript-tool-calls.js so the in-row collapsed diff
 * (tool-result row) and the code-review rail render byte-identical
 * markup. Consumers pass their own escapeHtml so the rendering stays
 * pure and free of DOM/global dependencies.
 *
 * Hunk shape (from sidecar/ai/tools/builtins/structured_diff.py in LF-normalized space):
 *   { oldStart, oldLines, newStart, newLines, lines: ['<prefix><text>', ...] }
 * Each line starts with '+' (addition), '-' (deletion), ' ' (context),
 * or '\\' (meta — typically "\\ No newline at end of file"). Anything
 * else falls through to the meta branch.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('../../shared/string-utils'),
      require('./renderer-code-highlight'),
      require('../../shared/unified-diff-lines'),
    );
    return;
  }
  root.rendererDiffHunksRender = factory(
    root.stringUtils || {},
    root.rendererCodeHighlight || {},
    root.sharedUnifiedDiffLines || {},
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils, codeHighlight, unifiedDiffLines) {
  const classifyHunkLine = typeof unifiedDiffLines.classifyHunkLine === 'function'
    ? unifiedDiffLines.classifyHunkLine
    : function fallbackClassifyHunkLine(line) {
      const text = String(line == null ? '' : line);
      if (text === '') return { kind: 'ctx', content: '' };
      const marker = text.charAt(0);
      if (marker === '+') return { kind: 'add', content: text.slice(1) };
      if (marker === '-') return { kind: 'del', content: text.slice(1) };
      if (marker === ' ') return { kind: 'ctx', content: text.slice(1) };
      return { kind: 'meta', content: text };
    };
  const defaultEscape = typeof stringUtils.escapeHtml === 'function'
    ? stringUtils.escapeHtml
    : function fallbackEscape(value) { return String(value == null ? '' : value); };
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };

  // Opt-in `gapLabels` (the Changes page's This chat scope): the lines between two hunks, counted, as a greyed
  // label that says where they can be read (or the caller's `gapReason`). The plain separator when the two sides disagree.
  function separatorHtml(previous, hunk, escape, gapReason) {
    const first = (start, count) => (count > 0 ? start : start + 1);
    const count = first(Number(hunk?.newStart), Number(hunk?.newLines)) - first(Number(previous?.newStart), Number(previous?.newLines)) - Number(previous?.newLines);
    const oldCount = first(Number(hunk?.oldStart), Number(hunk?.oldLines)) - first(Number(previous?.oldStart), Number(previous?.oldLines)) - Number(previous?.oldLines);
    if (!Number.isInteger(count) || count < 1 || count !== oldCount) return '<div class="diff-hunk-separator">...</div>';
    const reason = escape(typeof gapReason === 'string' && gapReason ? gapReason : jt('chat.changesDetail.gapThisChatReason', 'Open Working tree to read around this change.'));
    return `<div class="diff-hunk-separator diff-hunk-separator--label" title="${reason}" aria-description="${reason}">${escape(jtn('chat.fileDiff.unchangedLines', count, { count }, '{count} unmodified line', '{count} unmodified lines'))}</div>`;
  }

  function renderDiffHunks(hunks, escapeHtml, options) {
    if (!Array.isArray(hunks) || hunks.length === 0) {
      return '';
    }
    const escape = typeof escapeHtml === 'function' ? escapeHtml : defaultEscape;
    const settings = options || {};
    return hunks.map(function renderHunk(hunk, hunkIdx) {
      const hunkPath = String(hunk?.path || hunk?.file_path || settings.path || '');
      const languageId = String(settings.languageId || codeHighlight?.getLanguageId?.(hunkPath) || '');
      // Only tag lines when a language is known; an empty hint would make the
      // highlight pass re-wrap every line as plain text for nothing.
      const highlightAttrs = languageId ? ` data-code-highlight-line data-language-id="${escape(languageId)}"` : '';
      const oldStart = Number(hunk?.oldStart) || 0;
      const oldLines = Number(hunk?.oldLines) || 0;
      const newStart = Number(hunk?.newStart) || 0;
      const newLines = Number(hunk?.newLines) || 0;
      const hunkHeader = `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`;
      let oldLine = oldStart;
      let newLine = newStart;
      const rawLines = Array.isArray(hunk?.lines) ? hunk.lines : [];
      const linesHtml = rawLines.map(function renderLine(line) {
        const classified = classifyHunkLine(line);
        let lineClass;
        let gutterOld;
        let gutterNew;
        let markerChar;
        if (classified.kind === 'add') {
          lineClass = 'diff-line-add';
          gutterOld = '';
          gutterNew = String(newLine++);
          markerChar = '+';
        } else if (classified.kind === 'del') {
          lineClass = 'diff-line-remove';
          gutterOld = String(oldLine++);
          gutterNew = '';
          markerChar = '-';
        } else if (classified.kind === 'ctx') {
          lineClass = 'diff-line-context';
          gutterOld = String(oldLine++);
          gutterNew = String(newLine++);
          markerChar = ' ';
        } else {
          return `<div class="diff-line diff-line-meta"><span class="diff-gutter diff-gutter-old"></span><span class="diff-gutter diff-gutter-new"></span><span class="diff-marker"></span><span class="diff-content"${highlightAttrs}>${escape(classified.content)}</span></div>`;
        }
        const lineAttrs = (gutterOld ? ` data-old-line="${escape(gutterOld)}"` : '') + (gutterNew ? ` data-new-line="${escape(gutterNew)}"` : '');
        return `<div class="diff-line ${lineClass}"${lineAttrs}><span class="diff-gutter diff-gutter-old">${escape(gutterOld)}</span><span class="diff-gutter diff-gutter-new">${escape(gutterNew)}</span><span class="diff-marker">${markerChar}</span><span class="diff-content"${highlightAttrs}>${escape(classified.content)}</span></div>`;
      }).join('');
      const separator = hunkIdx === 0 ? ''
        : (settings.gapLabels === true ? separatorHtml(hunks[hunkIdx - 1], hunk, escape, settings.gapReason) : '<div class="diff-hunk-separator">...</div>');
      return `${separator}<div class="diff-hunk"><div class="diff-hunk-header">${escape(hunkHeader)}</div>${linesHtml}</div>`;
    }).join('');
  }

  return { renderDiffHunks };
});
