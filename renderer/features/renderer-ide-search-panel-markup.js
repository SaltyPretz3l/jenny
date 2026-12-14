/* renderer/features/renderer-ide-search-panel-markup.js - markup builders for the Workspace IDE
 * find-and-replace panel: query/replace fields, toggle chips, status line and the grouped,
 * previewed result rows. Split from renderer-ide-search-panel.js; pure string building over the
 * panel's search slice, with no DOM writes. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeSearchPanelMarkup = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  // Regex before/after previews run on the main thread: one render expands at
  // most this many rows (the rest show the plain hit).
  const PREVIEW_EXPANSIONS_PER_RENDER = 200;

  // Clamped [start, end) of a preview's hit inside its text.
  function previewBounds(preview) {
    const text = String(preview?.text ?? '');
    const start = Math.max(0, Math.min(text.length, Number(preview?.matchStart) || 0));
    const end = Math.max(start, Math.min(text.length, Number(preview?.matchEnd) || 0));
    return { text, start, end };
  }

  function fileNameOf(path) {
    const normalized = String(path || '');
    return normalized.split('/').pop() || normalized;
  }

  function parentDirOf(path) {
    const index = String(path || '').lastIndexOf('/');
    return index === -1 ? '' : String(path).slice(0, index);
  }

  function createIdeSearchPanelMarkup(deps) {
    const {
      escapeHtml, textField, actionButton, replaceController, getSearchState, currentReplaceOpts, collapsedFiles,
    } = deps;
    const MIN_QUERY_LENGTH = deps.minQueryLength;
    // The results markup and what it was built from: a status-only change
    // (busy, summary, error) reuses it instead of rebuilding every row.
    let resultsCache = { results: null, key: '', markup: '' };

    function buildPreviewMarkup(preview) {
      const { text, start, end } = previewBounds(preview);
      return escapeHtml(text.slice(0, start))
        + `<span class="ide-search-hit">${escapeHtml(text.slice(start, end))}</span>`
        + escapeHtml(text.slice(end));
    }

    // Before/after preview: struck old hit + green replacement, computed through
    // the replace controller. Falls back to the plain hit when the controller
    // cannot compute (e.g. mid-edit invalid regex).
    function buildReplacePreviewMarkup(match, budget) {
      const preview = match.preview || {};
      const { text, start, end } = previewBounds(preview);
      let replacement;
      try {
        replacement = String(replaceController?.computeReplacementForMatch?.(match, { ...currentReplaceOpts(), budget }) ?? '');
      } catch (_error) {
        return buildPreviewMarkup(preview);
      }
      return escapeHtml(text.slice(0, start))
        + `<span class="ide-search-hit ide-search-replace-before">${escapeHtml(text.slice(start, end))}</span>`
        + `<span class="ide-search-replace-after">${escapeHtml(replacement)}</span>`
        + escapeHtml(text.slice(end));
    }

    function buildStatusMarkup(search) {
      let text;
      let cls = 'ide-search-status';
      if (search.replaceError) {
        text = search.replaceError;
        cls += ' ide-search-status--error';
      } else if (search.replacing) {
        text = 'Replacing…';
      } else if (search.replaceSummary) {
        text = search.replaceSummary;
        cls += ' ide-search-status--ok';
      } else if (search.busy) {
        text = 'Searching…';
      } else if (search.error) {
        text = search.error;
        cls += ' ide-search-status--error';
      } else if (search.ranQuery) {
        const count = search.results.length;
        text = count
          ? jtn('ide.search.matchCountInFiles', count, { count, files: jtn('ide.search.fileCount', search.fileCount, { count: search.fileCount }, '{count} file', '{count} files'), capped: search.limitHit ? jt('ide.search.cappedSuffix', ' (capped)') : '' }, '{count} match in {files}{capped}', '{count} matches in {files}{capped}')
          : jt('ide.search.noMatches', 'No matches.');
      } else {
        text = jt('ide.search.prompt', 'Search across workspace files.');
      }
      return `<div class="${cls}">${escapeHtml(text)}</div>`;
    }

    // Toggle chips (case / regex) + Replace All + Undo. Toggles clone the rail
    // activity-button pattern (plain button + aria-pressed). Action buttons
    // carry data-ide-replace-action for click delegation.
    function buildReplaceToolbarMarkup(search) {
      if (typeof actionButton !== 'function') {
        return '';
      }
      const hasResults = search.results.length > 0;
      const hasFind = String(search.query || '').trim().length >= MIN_QUERY_LENGTH;
      // Also disabled while a find is in flight (search.busy): the visible
      // results are stale mid-find, so acting on them could replace text the
      // panel isn't currently showing.
      const replaceDisabled = !hasResults || !hasFind || search.replacing === true || search.busy === true;
      const toggleChip = (active, label, title, action, extra = {}) => actionButton({
        plain: true,
        className: `ide-search-toggle${active ? ' ide-search-toggle--active' : ''}`,
        ariaPressed: active === true,
        label,
        title,
        dataset: { 'ide-replace-action': action },
        ...extra,
      });
      const caseChip = toggleChip(search.caseSensitive, jt('ide.search.matchCaseGlyph', 'Aa'), jt('ide.search.matchCase', 'Match case'), 'toggle-case');
      const wordChip = toggleChip(search.wholeWord, jt('ide.search.matchWholeWordGlyph', 'a\u0332b\u0332'), jt('ide.search.matchWholeWord', 'Match whole word'), 'toggle-word');
      const regexChip = toggleChip(search.useRegex, '.*', jt('ide.search.useRegularExpression', 'Use regular expression'), 'toggle-regex');
      const detailsChip = toggleChip(search.detailsOpen, '\u2026', jt('ide.search.toggleDetails', 'Toggle search details'), 'toggle-details', { ariaPressed: undefined, ariaExpanded: search.detailsOpen === true });
      const replaceAll = actionButton({
        label: jt('ide.search.replaceAll', 'Replace All'),
        variant: 'primary',
        size: 'sm',
        disabled: replaceDisabled,
        dataset: { 'ide-replace-action': 'replace-all' },
      });
      const undo = search.canUndo === true
        ? actionButton({
          label: jt('ide.search.undoReplace', 'Undo replace'),
          size: 'sm',
          dataset: { 'ide-replace-action': 'undo' },
        })
        : '';
      return '<div class="ide-search-toolbar">'
        + `<span class="ide-search-toggles">${caseChip}${wordChip}${regexChip}${detailsChip}</span>`
        + `<span class="ide-search-actions">${replaceAll}${undo}</span>`
        + '</div>';
    }

    // Rebuilt only when the rows, the collapsed set or the replace options
    // changed; a status-only render reuses the cached markup.
    function resultsMarkupFor(search) {
      const opts = currentReplaceOpts();
      // The translated row title rides along so a locale switch rebuilds the rows.
      const key = [jt('ide.search.replaceOccurrence', 'Replace this occurrence'), opts.query, opts.replaceText,
        opts.useRegex, opts.caseSensitive, opts.wholeWord, ...collapsedFiles].join('\u0000');
      if (resultsCache.results !== search.results || resultsCache.key !== key) {
        resultsCache = { results: search.results, key, markup: buildResultsMarkup(search) };
      }
      return resultsCache.markup;
    }

    function buildResultsMarkup(search) {
      if (!search.results.length) {
        return '';
      }
      const hasReplace = typeof actionButton === 'function';
      const budget = { remaining: PREVIEW_EXPANSIONS_PER_RENDER };
      const byFile = new Map();
      for (const result of search.results) {
        if (!byFile.has(result.path)) {
          byFile.set(result.path, []);
        }
        byFile.get(result.path).push(result);
      }
      let markup = '';
      for (const [path, matches] of byFile) {
        const collapsed = collapsedFiles.has(path);
        const dirHint = parentDirOf(path);
        // UIUX-037: the row-activation control (toggle collapse) and the
        // per-file replace action are semantic SIBLINGS, not nested
        // interactives -- role="button" lives on the activation span only,
        // the replace action stays a real button element. Enter/Space on the
        // activation span is wired by hand in handleKeydown below (a plain
        // span has no native key activation, so there's no double-fire risk
        // with the replace button's native button semantics).
        markup += `<div class="ide-search-file${collapsed ? ' ide-search-file--collapsed' : ''}">`
          + `<span class="ide-search-file-activate" role="button" tabindex="0"`
          + ` data-ide-search-file="${escapeHtml(path)}" title="${escapeHtml(path)}"`
          + ` aria-expanded="${collapsed ? 'false' : 'true'}">`
          + `<span class="ide-search-file-twisty" aria-hidden="true">${collapsed ? '▸' : '▾'}</span>`
          + `<span class="ide-search-file-name">${escapeHtml(fileNameOf(path))}</span>`
          + (dirHint ? `<span class="ide-search-file-dir">${escapeHtml(dirHint)}</span>` : '')
          + `<span class="ide-search-file-count">${matches.length}</span>`
          + '</span>'
          + (hasReplace ? actionButton({
            plain: true,
            className: 'ide-search-file-replace',
            title: jt('ide.search.replaceAllInFile', 'Replace all in this file'),
            ariaLabel: jt('ide.search.replaceAllInNamedFile', 'Replace all in {name}', { name: fileNameOf(path) }),
            trustedHtml: '<span aria-hidden="true">&#8618;</span>',
            dataset: { 'ide-replace-file': path },
          }) : '')
          + '</div>';
        if (collapsed) {
          continue;
        }
        for (const match of matches) {
          markup += '<div class="ide-search-match">'
            + `<span class="ide-search-match-activate" role="button" tabindex="0"`
            + ` data-ide-search-path="${escapeHtml(match.path)}"`
            + ` data-ide-search-line="${Number(match.line) || 1}"`
            + ` data-ide-search-column="${Number(match.column) || 1}">`
            + `<span class="ide-search-match-line">${Number(match.line) || 1}</span>`
            + `<span class="ide-search-match-preview">${hasReplace ? buildReplacePreviewMarkup(match, budget) : buildPreviewMarkup(match.preview)}</span>`
            + '</span>'
            + (hasReplace ? actionButton({
              plain: true,
              className: 'ide-search-match-replace',
              title: jt('ide.search.replaceOccurrence', 'Replace this occurrence'),
              ariaLabel: jt('ide.search.replaceOccurrence', 'Replace this occurrence'),
              trustedHtml: '<span aria-hidden="true">&#8618;</span>',
              dataset: {
                'ide-replace-match': '1',
                'ide-replace-path': match.path,
                'ide-replace-line': String(Number(match.line) || 1),
                'ide-replace-column': String(Number(match.column) || 1),
              },
            }) : '')
            + '</div>';
        }
      }
      return `<div class="ide-search-results">${markup}</div>`;
    }

    // The panel split into regions so a re-render can patch the stable parts
    // (query/replace inputs, option toggles) in place and swap only the scope
    // chip or the status + results tail when they change.
    function buildPanelParts() {
      const search = getSearchState();
      const placeholder = search.scope ? jt('ide.search.searchInScope', 'Search in {scope}', { scope: search.scope }) : jt('ide.search.searchInWorkspace', 'Search in workspace');
      const field = typeof textField === 'function'
        ? textField({
          className: 'ide-search-field',
          value: search.query,
          placeholder,
          ariaLabel: jt('ide.search.searchInWorkspace', 'Search in workspace'),
          maxLength: 256,
          dataset: { 'ide-search-input': '1' },
        })
        : '';
      // Find-in-Folder scope pill: the whole chip is the clear control (clicking
      // it drops back to a whole-workspace search). actionButton escapes the label.
      const scopeChip = search.scope && typeof actionButton === 'function'
        ? actionButton({
          plain: true,
          className: 'ide-search-scope-chip',
          label: search.scope,
          title: jt('ide.search.scopeClearTitle', 'Search scope: {scope} — click to clear', { scope: search.scope }),
          ariaLabel: jt('ide.search.clearScopeLabel', 'Clear search scope {scope}', { scope: search.scope }),
          dataset: { 'ide-search-clear-scope': '1' },
        })
        : '';
      const replaceField = typeof textField === 'function'
        ? textField({
          className: 'ide-search-replace-field',
          value: search.replaceText,
          placeholder: jt('ide.search.replace', 'Replace'),
          ariaLabel: jt('ide.search.replaceInWorkspace', 'Replace in workspace'),
          maxLength: 256,
          dataset: { 'ide-replace-input': '1' },
        })
        : '';
      const filterField = (kind, value, text) => textField({ className: `ide-search-${kind}-field`, value, placeholder: text, ariaLabel: text, maxLength: 1024, dataset: { [`ide-search-${kind}`]: '1' } });
      const details = search.detailsOpen && typeof textField === 'function'
        ? '<div class="ide-search-details">'
          + filterField('include', search.includeText, jt('ide.search.filesToInclude', 'files to include'))
          + filterField('exclude', search.excludeText, jt('ide.search.filesToExclude', 'files to exclude'))
          + '</div>'
        : '';
      return {
        search,
        placeholder,
        field,
        scopeChip,
        replaceField,
        details,
        toolbar: buildReplaceToolbarMarkup(search),
        status: buildStatusMarkup(search),
        results: resultsMarkupFor(search),
      };
    }

    function panelMarkupOf(parts) {
      return `<div class="ide-search">${parts.field}${parts.scopeChip}${parts.replaceField}`
        + `${parts.toolbar}${parts.details}${parts.status}${parts.results}</div>`;
    }

    return { buildPanelParts, panelMarkupOf };
  }

  return { createIdeSearchPanelMarkup };
});
