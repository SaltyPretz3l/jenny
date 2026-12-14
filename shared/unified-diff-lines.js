/**
 * shared/unified-diff-lines.js — Pure unified-diff and hunk-line classification shared
 * across Desktop diff views (renderer/chat/renderer-diff-hunks-render.js,
 * renderer/chat/renderer-file-diff-view.js) and Remote PWA (renderer/remote/views/diff-view.js).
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

  return {
    classifyUnifiedDiffLine,
    classifyHunkLine,
  };
});
