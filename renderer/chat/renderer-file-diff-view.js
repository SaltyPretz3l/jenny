(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererFileDiffView = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const TOKEN_CLASSES = new Set([
    'tok-default', 'tok-comment', 'tok-string', 'tok-number', 'tok-keyword',
    'tok-type', 'tok-function', 'tok-delimiter', 'tok-invalid',
  ]);
  const NO_ANNOTATIONS = Object.freeze([]);
  const CHEVRON_GLYPH = '<span class="file-diff-chevron inv-disclosure-chevron" aria-hidden="true"></span>';
  const EXTERNAL_LINK_GLYPH = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 6h-6a2 2 0 0 0 -2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2 -2v-6"/><path d="M11 13l9 -9"/><path d="M15 4h5v5"/></svg>';

  const fallbackEscape = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const codeHighlight = () => globalThis.rendererCodeHighlight
    || (typeof require === 'function' ? require('./renderer-code-highlight') : null);
  const resolveLanguageId = (explicit, pathHint) => String(explicit || (pathHint && codeHighlight()?.getLanguageId?.(pathHint)) || '');
  const unifiedDiffLines = globalThis.sharedUnifiedDiffLines
    || (typeof require === 'function' ? require('../../shared/unified-diff-lines') : {});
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

  function normalizeNonNegative(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
  }

  function resolveCounts(file) {
    const additions = normalizeNonNegative(file?.additions);
    const deletions = normalizeNonNegative(file?.deletions);
    if (additions > 0 || deletions > 0) return { additions, deletions };
    const hunks = Array.isArray(file?.hunks) ? file.hunks : [];
    let derivedAdds = 0;
    let derivedRemoves = 0;
    let sawLine = false;
    for (const hunk of hunks) {
      for (const line of Array.isArray(hunk?.lines) ? hunk.lines : []) {
        sawLine = true;
        const marker = String(line == null ? '' : line).charAt(0);
        if (marker === '+') derivedAdds += 1;
        else if (marker === '-') derivedRemoves += 1;
      }
    }
    if (!sawLine || (derivedAdds === 0 && derivedRemoves === 0)) return null;
    return { additions: derivedAdds, deletions: derivedRemoves };
  }

  // `mark` is an optional [start, end) span of `text`: the changed words of an isolated -/+ pair.
  // A syntax token the span edge cuts keeps its class on both sides.
  function renderTokens(text, languageId, highlight, escape, allowHighlight, mark) {
    let tokens = [{ text, cls: 'tok-default' }];
    if (allowHighlight && typeof highlight === 'function') {
      try {
        const highlighted = highlight(text, languageId);
        if (Array.isArray(highlighted) && highlighted.length) tokens = highlighted;
      } catch (_error) { /* Default coloring is the fail-safe rendering contract. */ }
    }
    if (!mark) {
      return tokens.map((token) => {
        const cls = TOKEN_CLASSES.has(String(token?.cls || '')) ? token.cls : 'tok-default';
        return `<span class="tok ${cls}">${escape(token?.text)}</span>`;
      }).join('');
    }
    const out = [];
    let marking = false;
    let position = 0;
    for (const token of tokens) {
      const cls = TOKEN_CLASSES.has(String(token?.cls || '')) ? token.cls : 'tok-default';
      const value = String(token?.text == null ? '' : token.text);
      const start = position;
      position += value.length;
      const pieces = [];
      if (mark && mark[1] > start && mark[0] < position) {
        const from = Math.max(mark[0], start) - start;
        const to = Math.min(mark[1], position) - start;
        if (from > 0) pieces.push([value.slice(0, from), false]);
        pieces.push([value.slice(from, to), true]);
        if (to < value.length) pieces.push([value.slice(to), false]);
      } else {
        pieces.push([value, false]);
      }
      for (const [piece, marked] of pieces) {
        if (marked && !marking) out.push('<mark class="diff-word">');
        if (!marked && marking) out.push('</mark>');
        marking = marked;
        out.push(`<span class="tok ${cls}">${escape(piece)}</span>`);
      }
    }
    if (marking) out.push('</mark>');
    return out.join('');
  }

  // The changed span of one isolated -/+ pair: between the common prefix and suffix, when the two
  // lines are alike enough to read as an edit and short enough to stay cheap.
  function pairMarks(lines) {
    const marks = new Map();
    const markerAt = (index) => String(lines[index] == null ? '' : lines[index]).charAt(0);
    for (let index = 0; index + 1 < lines.length; index += 1) {
      if (markerAt(index) !== '-' || markerAt(index + 1) !== '+') continue;
      if (index > 0 && markerAt(index - 1) === '-') continue;
      if (index + 2 < lines.length && markerAt(index + 2) === '+') continue;
      const before = String(lines[index]).slice(1);
      const after = String(lines[index + 1]).slice(1);
      if (before.length > 500 || after.length > 500) continue;
      const shortest = Math.min(before.length, after.length);
      let prefix = 0;
      while (prefix < shortest && before[prefix] === after[prefix]) prefix += 1;
      let suffix = 0;
      while (suffix < shortest - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix += 1;
      // Keep astral characters (emoji) whole at both edges.
      if (prefix > 0 && /[\uD800-\uDBFF]/.test(before[prefix - 1])) prefix -= 1;
      if (suffix > 0 && /[\uDC00-\uDFFF]/.test(before[before.length - suffix])) suffix -= 1;
      if (prefix + suffix < 0.2 * shortest) continue;
      if (before.length - suffix > prefix) marks.set(index, [prefix, before.length - suffix]);
      if (after.length - suffix > prefix) marks.set(index + 1, [prefix, after.length - suffix]);
    }
    return marks;
  }

  // A created file whose every line is an addition reads as plain code, not as a change.
  function isNewFileBody(settings) {
    if (settings.status !== 'created' || !Array.isArray(settings.hunks) || !settings.hunks.length) return false;
    // A '\\ No newline at end of file' meta line does not make it a change.
    return settings.hunks.every((hunk) => Array.isArray(hunk?.lines) && hunk.lines.length > 0
      && hunk.lines.every((line) => /^[+\\]/.test(String(line == null ? '' : line)))
      && hunk.lines.some((line) => String(line == null ? '' : line).charAt(0) === '+'));
  }

  const unmodifiedText = (count) => jtn('chat.fileDiff.unchangedLines', count, { count }, '{count} unmodified line', '{count} unmodified lines');

  // One number column, or (opt-in `lineNumbers: 'both'`, the Changes page) the old then the new number.
  function gutterCells(both, oldText, newText, oneText, hidden) {
    const aria = hidden ? ' aria-hidden="true"' : '';
    return both
      ? `<span class="diff-gutter diff-gutter-old"${aria}>${oldText}</span><span class="diff-gutter diff-gutter-new"${aria}>${newText}</span>`
      : `<span class="diff-gutter"${aria}>${oneText}</span>`;
  }

  function gapLabelRow(both, count, escape, reason) {
    const attrs = reason ? ` title="${escape(reason)}" aria-description="${escape(reason)}"` : '';
    return `<div class="diff-gap" role="listitem"${attrs}>${gutterCells(both, '⋯', '', '⋯', true)}<span class="diff-gap-label">${escape(unmodifiedText(count))}</span></div>`;
  }

  // Opt-in `gaps`: the unmodified lines before hunk `index` (index === hunks.length: below the last one), new side
  // `from..to` with the old side starting at `oldFrom`; null where there is nothing to draw or the length is unknown.
  function gapAt(hunks, index, oldTotal, newTotal) {
    const first = (start, count) => (count > 0 ? start : start + 1);
    const prev = index > 0 ? hunks[index - 1] : null;
    const next = index < hunks.length ? hunks[index] : null;
    const from = prev ? first(Number(prev.newStart), Number(prev.newLines)) + Number(prev.newLines) : 1;
    const oldFrom = prev ? first(Number(prev.oldStart), Number(prev.oldLines)) + Number(prev.oldLines) : 1;
    const to = next ? first(Number(next.newStart), Number(next.newLines)) - 1 : newTotal;
    const oldTo = next ? first(Number(next.oldStart), Number(next.oldLines)) - 1 : oldTotal;
    const count = to - from + 1;
    const oldCount = oldTo - oldFrom + 1;
    if (to === null || oldTo === null || !Number.isInteger(count) || !Number.isInteger(oldCount) || (count <= 0 && oldCount <= 0)) return null;
    return { from, to, oldFrom, count, oldCount, tail: !next, index };
  }

  // The rows of one gap: opened lines in place, a button for each run still closed (or its stale / failed row).
  function gapRows(place, ctx) {
    if (!place) return '';
    if (!ctx.known || place.count !== place.oldCount) return place.oldCount > 0 ? gapLabelRow(ctx.both, place.oldCount, ctx.escape) : '';
    const out = [];
    const hole = (from, to) => {
      const key = `${from}-${to}`;
      const state = Object.prototype.hasOwnProperty.call(ctx.states, key) ? ctx.states[key] : '';
      const dataset = { 'changes-gap': key, 'changes-gap-at': String(place.index) };
      if (place.tail) dataset['changes-gap-tail'] = '';
      let label = '';
      let control;
      if (state === 'file_changed') {
        label = jt('chat.changesDetail.gapFileChanged', 'This file changed.');
        control = ctx.button({ plain: true, className: 'diff-gap-button', label: jt('chat.changesDetail.gapRefresh', 'Refresh'), dataset: { 'changes-gap-refresh': '', 'changes-gap-at': String(place.index) } });
      } else if (state === 'failed') {
        label = jt('chat.changesDetail.gapFailed', 'Couldn’t read these lines.');
        control = ctx.button({ plain: true, className: 'diff-gap-button', label: jt('chat.changesDetail.gapRetry', 'Try again'), dataset });
      } else {
        control = ctx.button({ plain: true, className: 'diff-gap-button', label: unmodifiedText(to - from + 1), dataset, disabled: state === 'busy' });
        // The primitive has no aria-busy option: it goes on the one opening tag the primitive wrote.
        if (state === 'busy') control = control.replace(' type="button"', ' type="button" aria-busy="true"');
      }
      out.push(`<div class="diff-gap diff-gap--open" role="listitem">${gutterCells(ctx.both, '⋯', '', '⋯', true)}`
        + (label ? `<span class="diff-gap-label">${ctx.escape(label)}</span>` : '') + `${control}</div>`);
    };
    const delta = place.oldFrom - place.from;
    let line = place.from;
    for (const range of ctx.opened) {
      const start = Math.max(range.start, line);
      const end = Math.min(range.start + range.lines.length - 1, place.to);
      if (start > end) continue;
      if (start > line) hole(line, start - 1);
      const rows = [];
      const openedHighlightAttrs = ctx.allowHighlight && ctx.languageId
        ? ` data-code-highlight-line data-language-id="${ctx.escape(ctx.languageId)}"`
        : '';
      for (let number = start; number <= end; number += 1) {
        const oldNumber = String(number + delta);
        rows.push(`<div class="diff-line diff-line-context" role="listitem" data-old-line="${oldNumber}" data-new-line="${number}" data-opened-line>${gutterCells(ctx.both, oldNumber, String(number), String(number))}<span class="diff-marker"> </span><span class="diff-content"${openedHighlightAttrs}>${renderTokens(String(range.lines[number - range.start] ?? ''), ctx.languageId, ctx.highlight, ctx.escape, ctx.allowHighlight)}</span></div>`);
      }
      out.push(`<div class="diff-hunk diff-hunk--opened">${rows.join('')}</div>`);
      line = end + 1;
    }
    if (line <= place.to) hole(line, place.to);
    return out.join('');
  }

  function buildFileDiffBodyMarkup(options) {
    const settings = options || {};
    const escape = typeof settings.escapeHtml === 'function' ? settings.escapeHtml : fallbackEscape;
    const languageId = resolveLanguageId(settings.languageId, settings.path);
    const hunks = Array.isArray(settings.hunks) ? settings.hunks : [];
    const both = settings.lineNumbers === 'both';
    // How much of a changed line a screen reader is told. `wholeLines` is for a reader who approves by it.
    const spoken = settings.wholeLines === true ? Infinity : 240;
    const gaps = settings.gaps && typeof settings.gaps === 'object' && typeof settings.gaps.actionButton === 'function' ? settings.gaps : null;
    const opened = gaps && Array.isArray(gaps.opened)
      ? gaps.opened.filter((range) => range && Number.isSafeInteger(range.start) && range.start > 0 && Array.isArray(range.lines)).sort((a, b) => a.start - b.start)
      : [];
    // Changed lines keep their highlighting however many unmodified lines are opened; opened lines lose theirs first.
    const hunkLines = hunks.reduce((sum, hunk) => sum + (Array.isArray(hunk?.lines) ? hunk.lines.length : 0), 0);
    const allowHighlight = hunkLines <= 400;
    const allowOpenedHighlight = hunkLines + opened.reduce((sum, range) => sum + range.lines.length, 0) <= 400;
    const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
    const oldTotal = gaps ? count(gaps.oldLineCount) : null;
    const newTotal = gaps ? count(gaps.newLineCount) : null;
    const gapCtx = gaps ? {
      both, escape, languageId, highlight: settings.highlight, allowHighlight: allowOpenedHighlight, opened, button: gaps.actionButton,
      known: oldTotal !== null && newTotal !== null, states: gaps.states && typeof gaps.states === 'object' ? gaps.states : {},
    } : null;
    // Opt-in comments under new-side lines (row 64 review findings): trusted markup from the caller.
    // One the hunks do not reach is listed before the first hunk in its `unplacedHtml` form.
    const annotations = (Array.isArray(settings.annotations) ? settings.annotations : [])
      .filter((item) => item && Number.isSafeInteger(item.line) && item.line > 0 && typeof item.html === 'string');
    const annotationsByLine = new Map();
    for (const item of annotations) {
      if (!annotationsByLine.has(item.line)) annotationsByLine.set(item.line, []);
      annotationsByLine.get(item.line).push(item);
    }
    const placed = new Set();
    const gapReason = typeof settings.gapReason === 'string' && settings.gapReason ? settings.gapReason : '';
    const groups = [];
    hunks.forEach((hunk, hunkIndex) => {
      if (gapCtx) {
        groups.push(gapRows(gapAt(hunks, hunkIndex, oldTotal, newTotal), gapCtx));
      } else if (hunkIndex > 0) {
        const previous = hunks[hunkIndex - 1];
        const hidden = Number(hunk?.oldStart) - (Number(previous?.oldStart) + Number(previous?.oldLines));
        groups.push(Number.isInteger(hidden) && hidden > 0 && Number(previous?.oldLines) > 0
          ? gapLabelRow(both, hidden, escape, gapReason)
          : `<div class="diff-gap" role="listitem" aria-hidden="true">${gutterCells(both, '⋯', '', '⋯', false)}</div>`);
      }
      let oldLine = Number(hunk?.oldStart) || 0;
      let newLine = Number(hunk?.newStart) || 0;
      const rows = [];
      const hunkLines = Array.isArray(hunk?.lines) ? hunk.lines : [];
      const hunkLanguageId = resolveLanguageId(settings.languageId, hunk?.path || hunk?.file_path || settings.path);
      const highlightAttrs = allowHighlight && hunkLanguageId
        ? ` data-code-highlight-line data-language-id="${escape(hunkLanguageId)}"`
        : '';
      const wordMarks = pairMarks(hunkLines);
      for (const [lineIndex, rawLine] of hunkLines.entries()) {
        const classified = classifyHunkLine(rawLine);
        const content = classified.content;
        let lineClass = 'diff-line-meta';
        let gutter;
        let oldText = '';
        let markerText;
        let aria = '';
        let lineAttrs;
        const newSideLine = classified.kind === 'add' || classified.kind === 'ctx' ? newLine : 0;
        if (classified.kind === 'add') {
          lineClass = 'diff-line-add'; gutter = String(newLine++); markerText = '+';
          lineAttrs = ` data-new-line="${gutter}"`;
          aria = ` aria-label="${escape(jt('chat.fileDiff.addedLine', 'Added line {line}: {content}', { line: gutter, content: content.slice(0, spoken) }))}"`;
        } else if (classified.kind === 'del') {
          lineClass = 'diff-line-remove'; gutter = String(oldLine++); markerText = '−'; oldText = gutter;
          lineAttrs = ` data-old-line="${gutter}"`;
          aria = ` aria-label="${escape(jt('chat.fileDiff.removedLine', 'Removed line {line}: {content}', { line: gutter, content: content.slice(0, spoken) }))}"`;
        } else if (classified.kind === 'ctx') {
          lineAttrs = ` data-old-line="${oldLine}" data-new-line="${newLine}"`;
          oldText = String(oldLine);
          lineClass = 'diff-line-context'; gutter = String(newLine++); oldLine += 1; markerText = ' ';
        } else {
          rows.push(`<div class="diff-line ${lineClass}" role="listitem">${gutterCells(both, '', '', '')}<span class="diff-marker"></span><span class="diff-content">${escape(content)}</span></div>`);
          continue;
        }
        const newText = classified.kind === 'del' ? '' : gutter;
        const atLine = annotationsByLine.get(newSideLine);
        const lineAnnotations = atLine ? atLine.filter((item) => !placed.has(item)) : NO_ANNOTATIONS;
        const severity = lineAnnotations.length && /^(high|medium|low)$/.test(lineAnnotations[0].severity) ? lineAnnotations[0].severity : 'medium';
        const severityAttr = lineAnnotations.length ? ` data-review-severity="${severity}"` : '';
        rows.push(`<div class="diff-line ${lineClass}" role="listitem"${lineAttrs}${aria}${severityAttr}>${gutterCells(both, escape(oldText), escape(newText), escape(gutter))}<span class="diff-marker">${markerText}</span><span class="diff-content"${highlightAttrs}>${renderTokens(content, hunkLanguageId, settings.highlight, escape, allowHighlight, wordMarks.get(lineIndex))}</span></div>`);
        for (const item of lineAnnotations) {
          placed.add(item);
          rows.push(`<div class="diff-annotation" role="listitem">${item.html}</div>`);
        }
      }
      groups.push(`<div class="diff-hunk">${rows.join('')}</div>`);
    });
    if (gapCtx && hunks.length) groups.push(gapRows(gapAt(hunks, hunks.length, oldTotal, newTotal), gapCtx));
    const unplaced = annotations.filter((item) => !placed.has(item))
      .map((item) => `<div class="diff-annotation diff-annotation--unplaced" role="listitem">${typeof item.unplacedHtml === 'string' ? item.unplacedHtml : item.html}</div>`);
    return unplaced.join('') + groups.join('');
  }

  function splitPath(path) {
    const normalized = String(path || '');
    const slash = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
    return slash >= 0
      ? { directory: normalized.slice(0, slash + 1), basename: normalized.slice(slash + 1) }
      : { directory: '', basename: normalized };
  }

  function sanitizeLanguageDot(value) {
    const dot = String(value || '');
    return /^(?:#[0-9A-Fa-f]{6}|var\(--tl-status-muted\))$/.test(dot) ? dot : 'var(--tl-status-muted)';
  }

  function stableIdHash(value) {
    let hash = 2166136261;
    for (const char of String(value || '')) {
      hash ^= char.codePointAt(0);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  function buildBodyId(diffId) {
    if (/^[A-Za-z0-9_.:-]{1,200}$/.test(diffId)) return `file-diff-${diffId}-body`;
    const prefix = diffId.replace(/[^A-Za-z0-9_.:-]/g, '-').slice(0, 120);
    return `file-diff-${prefix}-${stableIdHash(diffId)}-body`;
  }

  // Why a summary-only row has no diff, from the sidecar's truncation_reason.
  function truncationReasonLabel(reason) {
    switch (String(reason || '')) {
      case 'hunk_limit': case 'line_limit': case 'byte_limit': return jt('chat.fileDiff.reason.tooLong', 'too long to show here');
      case 'binary': return jt('chat.fileDiff.reason.binary', 'binary file');
      case 'decode_error': return jt('chat.fileDiff.reason.notText', 'not text');
      case 'diff_generation_failed': return jt('chat.fileDiff.reason.unavailable', 'diff unavailable');
      case 'preimage_unavailable': return jt('chat.fileDiff.reason.earlierUnavailable', 'earlier version unavailable');
      case 'time_limit': return jt('chat.fileDiff.reason.timeLimit', 'took too long to compare');
      default: return jt('chat.fileDiff.reason.notShown', 'not shown');
    }
  }

  function buildCountsMarkup(settings, escape) {
    // An optional caller note explains a summary-only row (a sensitive path).
    if (settings.truncated === true && settings.note) {
      return '<span class="file-diff-truncated">' + escape(settings.note) + '</span>';
    }
    if (settings.truncated === true) {
      return '<span class="file-diff-truncated">' + escape(truncationReasonLabel(settings.truncationReason)) + '</span>';
    }
    const counts = resolveCounts(settings);
    if (!counts) return '';
    return '<span class="file-diff-counts">'
      + `<span class="file-diff-count-add">+${escape(counts.additions)}</span>`
      + `<span class="file-diff-count-remove">−${escape(counts.deletions)}</span>`
      + '</span>';
  }

  // Opt-in short labels between the path and the counts ("new", "untracked", "binary").
  function buildNotesMarkup(settings, escape) {
    const notes = Array.isArray(settings.notes) ? settings.notes.map((note) => String(note || '').trim()).filter(Boolean) : [];
    return notes.length ? `<span class="file-diff-note">${escape(notes.join(' \u00b7 '))}</span>` : '';
  }

  function buildFileDiffMarkup(options) {
    const settings = options || {};
    const escape = typeof settings.escapeHtml === 'function' ? settings.escapeHtml : fallbackEscape;
    const path = String(settings.path || '').trim();
    const diffId = String(settings.diffId || settings.changeId || '').trim();
    if (!path || !diffId) return '';
    const bodyId = buildBodyId(diffId);
    // Opt-in (the working-tree Changes page): a row whose diff loads on demand is expandable before
    // it has hunks, and its caller may supply the expanded body (loading, binary, error text).
    const lazy = settings.expandable === true && settings.truncated !== true;
    const expandable = lazy || (settings.truncated !== true && Array.isArray(settings.hunks) && settings.hunks.length > 0);
    const expanded = expandable && settings.expanded === true;
    const pathParts = splitPath(path);
    // Opt-in two-line layout: the name leads and the folder (no trailing slash) sits under it.
    const stacked = settings.stacked === true;
    const directory = stacked ? pathParts.directory.replace(/[\\/]+$/, '') : pathParts.directory;
    const dot = sanitizeLanguageDot(settings.languageDot);
    const headContent = (expandable ? CHEVRON_GLYPH : '')
      + `<span class="file-diff-language-dot" style="--lang-dot: ${escape(dot)}" aria-hidden="true"></span>`
      + '<span class="file-diff-path">'
      + (directory ? `<span class="file-diff-directory">${escape(directory)}</span>` : '')
      + `<span class="file-diff-basename">${escape(pathParts.basename)}</span></span>`
      + buildNotesMarkup(settings, escape)
      + buildCountsMarkup(settings, escape);
    const actionButton = typeof settings.actionButton === 'function' ? settings.actionButton : null;
    const labelShow = jt('chat.fileDiff.showForPath', 'Show diff for {path}', { path: path.slice(0, 240) });
    const labelHide = jt('chat.fileDiff.hideForPath', 'Hide diff for {path}', { path: path.slice(0, 240) });
    const customTitle = typeof settings.toggleTitle === 'string' && settings.toggleTitle.trim() ? settings.toggleTitle.trim() : '';
    const titleShow = customTitle || jt('chat.fileDiff.show', 'Show diff');
    const titleHide = customTitle || jt('chat.fileDiff.hide', 'Hide diff');
    const toggle = expandable && actionButton
      ? actionButton({
          plain: true, className: 'file-diff-toggle', ariaLabel: expanded ? labelHide : labelShow,
          title: expanded ? titleHide : titleShow, ariaExpanded: expanded, ariaControls: bodyId,
          dataset: {
            'file-diff-toggle': '', 'diff-id': diffId,
            'label-show': labelShow, 'label-hide': labelHide, 'title-show': titleShow, 'title-hide': titleHide,
          },
          trustedHtml: headContent,
        })
      : `<span class="file-diff-toggle file-diff-toggle--static"${customTitle ? ` title="${escape(customTitle)}"` : ''}>${headContent}</span>`;
    const changeId = String(settings.changeId || '').trim();
    const customOpen = settings.openDataset && typeof settings.openDataset === 'object' && actionButton;
    const openLabel = String(settings.openLabel || jt('chat.fileDiff.openInEditor', 'Open in editor'));
    // Chat rows say "Open"; the Changes page keeps the glyph.
    const openText = settings.openStyle === 'text';
    const openClass = `file-diff-open${openText ? ' file-diff-open--text' : ''}`;
    const openContent = openText ? escape(jt('chat.fileDiff.open', 'Open')) : EXTERNAL_LINK_GLYPH;
    const open = customOpen
      ? actionButton({
          plain: true, className: openClass, ariaLabel: openLabel, title: openLabel,
          dataset: settings.openDataset, trustedHtml: openContent,
        })
      : (changeId && actionButton
        ? actionButton({
            plain: true, className: openClass, ariaLabel: jt('chat.fileDiff.openInEditor', 'Open in editor'), title: jt('chat.fileDiff.openInEditor', 'Open in editor'),
            dataset: { 'jenny-open-change-diff': '', 'change-id': changeId }, trustedHtml: openContent,
          })
        : '');
    const bodyClass = `file-diff-body${isNewFileBody(settings) ? ' file-diff-body--new-file' : ''}`;
    if (settings.bare === true && settings.truncated !== true && Array.isArray(settings.hunks) && settings.hunks.length > 0) {
      // One file: the diff itself, no head, and one quiet link to the editor.
      const link = changeId && actionButton
        ? actionButton({
            plain: true, className: 'file-diff-open file-diff-open--text',
            title: jt('chat.fileDiff.openInEditor', 'Open in editor'),
            dataset: { 'jenny-open-change-diff': '', 'change-id': changeId },
            trustedHtml: escape(jt('chat.fileDiff.openDiffInEditor', 'Open diff in editor')),
          })
        : '';
      return `<div class="file-diff file-diff--bare" data-diff-id="${escape(diffId)}" data-expanded="true"><div class="${bodyClass}" role="list" data-file-diff-materialized>${buildFileDiffBodyMarkup(settings)}</div>${link ? `<div class="file-diff-foot">${link}</div>` : ''}</div>`;
    }
    const suppliedBody = typeof settings.bodyHtml === 'string' ? settings.bodyHtml : null;
    const body = expanded
      ? `<div class="${bodyClass}" id="${escape(bodyId)}" role="list" data-file-diff-materialized>${suppliedBody !== null ? suppliedBody : buildFileDiffBodyMarkup(settings)}</div>`
      : (expandable ? `<div class="${bodyClass}" id="${escape(bodyId)}" role="list" data-file-diff-pending="1" hidden></div>` : '');
    return `<div class="file-diff${stacked ? ' file-diff--stacked' : ''}" data-diff-id="${escape(diffId)}" data-expanded="${expanded ? 'true' : 'false'}"><div class="file-diff-head">${toggle}${open}</div>${body}</div>`;
  }

  return { buildFileDiffMarkup, buildFileDiffBodyMarkup, resolveCounts, isNewFileBody };
});
