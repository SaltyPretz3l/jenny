/**
 * shared/unified-diff-lines.js — Pure unified-diff and hunk-line classification shared
 * across Desktop diff views (renderer/chat/renderer-file-diff-view.js) and Remote PWA
 * (renderer/remote/views/diff-view.js).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
    return;
  }
  root.sharedUnifiedDiffLines = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /**
   * Classifies one line of a raw unified diff string (`---`, `+++`, `@@`, `+`, `-`, context).
   * Returns 'meta' | 'hunk' | 'add' | 'del' | 'ctx'.
   */
  function classifyUnifiedDiffLine(line, index) {
    const text = String(line == null ? '' : line);
    if (index === 0 && text.startsWith('---')) return 'meta';
    if (index === 1 && text.startsWith('+++')) return 'meta';
    if (text.startsWith('@@')) return 'hunk';
    if (text.startsWith('+')) return 'add';
    if (text.startsWith('-')) return 'del';
    return 'ctx';
  }

  /**
   * Classifies one line inside a structured hunk (`+`, `-`, ` `/empty, or `\`/other meta).
   * Returns { kind: 'add' | 'del' | 'ctx' | 'meta', content: string }.
   */
  function classifyHunkLine(line) {
    const text = String(line == null ? '' : line);
    if (text === '') return { kind: 'ctx', content: '' };
    const marker = text.charAt(0);
    if (marker === '+') return { kind: 'add', content: text.slice(1) };
    if (marker === '-') return { kind: 'del', content: text.slice(1) };
    if (marker === ' ') return { kind: 'ctx', content: text.slice(1) };
    return { kind: 'meta', content: text };
  }

  const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

  /**
   * Splits one file's unified diff into the hunks renderer-file-diff-view.js draws:
   * [{ oldStart, oldLines, newStart, newLines, lines }], every line keeping its marker.
   * Never cuts or drops a changed line: an approval is read from what this returns, so a
   * diff the sender cut short is taken as far as it goes, whatever its header counts say.
   * Header lines and "\ No newline at end of file" are left out; text with no hunk
   * header gives no hunks.
   */
  function parseUnifiedDiffHunks(text) {
    const rows = String(text == null ? '' : text).split('\n');
    if (rows[rows.length - 1] === '') rows.pop();
    const hunks = [];
    for (const raw of rows) {
      const row = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      // Content always carries a marker, so a row starting "@@" is a header, whole or cut.
      if (row.startsWith('@@')) {
        const header = HUNK_HEADER.exec(row);
        if (header) {
          const count = (value) => (value === undefined ? 1 : Number(value));
          hunks.push({
            oldStart: Number(header[1]), oldLines: count(header[2]), newStart: Number(header[3]), newLines: count(header[4]), lines: [],
          });
        }
        continue;
      }
      if (!hunks.length || row.startsWith('\\')) continue;
      hunks[hunks.length - 1].lines.push(row === '' ? ' ' : row);
    }
    return hunks;
  }

  return {
    classifyUnifiedDiffLine,
    classifyHunkLine,
    parseUnifiedDiffHunks,
  };
});
