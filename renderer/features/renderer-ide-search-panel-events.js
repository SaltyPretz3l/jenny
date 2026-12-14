/* renderer/features/renderer-ide-search-panel-events.js - input, keyboard, IME and click delegation
 * for the Workspace IDE search panel. Split from renderer-ide-search-panel.js; the panel binds
 * these once on its persistent host. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeSearchPanelEvents = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function createIdeSearchPanelEvents(deps) {
    const {
      getSearchState, schedulePreviewRender, scheduleSearch, runSearch, commitHistory, stepHistory,
      requestReplaceAll, requestUndo, requestReplaceMatch, requestReplaceFile, renderSearchPanel,
      collapsedFiles, onOpenResult, resetHistoryCursor,
    } = deps;
    // The query/replace input with an open IME composition (null otherwise):
    // its input events defer to compositionend and a re-render never writes it.
    let composingEl = null;

    function handleInput(event) {
      // Mid-composition keystrokes wait for compositionend (no preview rebuild
      // or search per partial IME character).
      if (event.isComposing === true || (composingEl && event.target === composingEl)) {
        return;
      }
      const replaceInput = event.target?.closest?.('[data-ide-replace-input]');
      if (replaceInput) {
        getSearchState().replaceText = String(replaceInput.value || '');
        schedulePreviewRender(); // before/after previews, one repaint per frame; no new search
        return;
      }
      const filterInput = event.target?.closest?.('[data-ide-search-include], [data-ide-search-exclude]');
      const input = filterInput || event.target?.closest?.('[data-ide-search-input]');
      if (!input) {
        return;
      }
      const search = getSearchState();
      if (filterInput) search[filterInput.hasAttribute('data-ide-search-include') ? 'includeText' : 'excludeText'] = String(input.value || '');
      else {
        search.query = String(input.value || '');
        resetHistoryCursor(); // typing leaves history browsing
      }
      search.replaceSummary = ''; // a stale replace summary clears on a new query
      search.replaceError = '';
      search.busy = true;
      scheduleSearch();
    }

    function isPanelInput(target) {
      return Boolean(target?.closest?.('[data-ide-replace-input], [data-ide-search-input], [data-ide-search-include], [data-ide-search-exclude]'));
    }

    function handleCompositionStart(event) {
      if (isPanelInput(event.target)) composingEl = event.target;
    }

    function handleCompositionEnd(event) {
      if (!isPanelInput(event.target)) return;
      composingEl = null;
      handleInput({ target: event.target });
    }

    function handleKeydown(event) {
      // An IME confirms its composition with Enter (and cancels with Escape):
      // those keys belong to the IME, never to Replace All / search / clear.
      if (isPanelInput(event.target) && (event.isComposing || event.keyCode === 229 || composingEl)) {
        return;
      }
      const replaceInput = event.target?.closest?.('[data-ide-replace-input]');
      if (replaceInput) {
        if (event.key === 'Enter') {
          event.preventDefault();
          requestReplaceAll();
        }
        return;
      }
      if (event.target?.closest?.('[data-ide-search-include], [data-ide-search-exclude]')) {
        if (event.key === 'Enter') {
          event.preventDefault();
          runSearch();
        }
        return;
      }
      const input = event.target?.closest?.('[data-ide-search-input]');
      if (input) {
        if (event.key === 'Enter') {
          event.preventDefault();
          commitHistory();
          runSearch();
        } else if ((event.key === 'ArrowUp' || event.key === 'ArrowDown')
          && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
          if (stepHistory(event.key === 'ArrowUp' ? 'up' : 'down')) event.preventDefault();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          const search = getSearchState();
          search.query = '';
          search.replaceSummary = '';
          search.replaceError = '';
          runSearch();
        }
        return;
      }
      // UIUX-037: file-group toggle and match-open are custom role="button"
      // spans (see buildResultsMarkup) so Enter/Space activation isn't native
      // -- re-dispatch through the same click delegation handleClick already
      // owns, rather than duplicating the open/toggle logic here. The
      // per-row replace button element is a sibling, not an ancestor of
      // these spans, so it never matches this closest() and keeps its own
      // native Enter/Space (a real button) with no double-fire.
      if (event.key === 'Enter' || event.key === ' ') {
        const activateEl = event.target?.closest?.('[data-ide-search-file], [data-ide-search-path]');
        if (activateEl) {
          event.preventDefault();
          activateEl.click();
        }
      }
    }

    // Delegation order is load-bearing: the per-match and per-file replace
    // button elements render as SIBLINGS of the clickable open/toggle activation
    // spans (not nested inside them, per UIUX-037), so their checks must
    // precede the row checks (each with an early return) -- a click landing
    // on a replace button must never also open the file / collapse the group.
    function handleClick(event) {
      // Scope chip (not nested in any result row): clicking it clears the
      // Find-in-Folder scope and re-runs the query against the whole workspace.
      const scopeClearBtn = event.target?.closest?.('[data-ide-search-clear-scope]');
      if (scopeClearBtn) {
        getSearchState().scope = '';
        runSearch();
        return;
      }
      const toolbarBtn = event.target?.closest?.('[data-ide-replace-action]');
      if (toolbarBtn) {
        const kind = toolbarBtn.dataset.ideReplaceAction;
        const search = getSearchState();
        if (kind === 'toggle-details') {
          search.detailsOpen = !search.detailsOpen;
          renderSearchPanel();
        } else if (kind === 'toggle-case' || kind === 'toggle-regex' || kind === 'toggle-word') {
          const option = { 'toggle-case': 'caseSensitive', 'toggle-regex': 'useRegex', 'toggle-word': 'wholeWord' }[kind];
          search[option] = !search[option];
          search.replaceSummary = '';
          search.replaceError = '';
          runSearch();
        } else if (kind === 'replace-all') {
          requestReplaceAll();
        } else if (kind === 'undo') {
          requestUndo();
        }
        return;
      }
      const matchReplaceBtn = event.target?.closest?.('[data-ide-replace-match]');
      if (matchReplaceBtn) {
        requestReplaceMatch(
          matchReplaceBtn.dataset.ideReplacePath,
          Number(matchReplaceBtn.dataset.ideReplaceLine) || 1,
          Number(matchReplaceBtn.dataset.ideReplaceColumn) || 1
        );
        return;
      }
      const fileReplaceBtn = event.target?.closest?.('[data-ide-replace-file]');
      if (fileReplaceBtn) {
        requestReplaceFile(fileReplaceBtn.dataset.ideReplaceFile);
        return;
      }
      const fileRow = event.target?.closest?.('[data-ide-search-file]');
      if (fileRow) {
        const path = fileRow.dataset.ideSearchFile;
        if (collapsedFiles.has(path)) {
          collapsedFiles.delete(path);
        } else {
          collapsedFiles.add(path);
        }
        renderSearchPanel();
        return;
      }
      const matchRow = event.target?.closest?.('[data-ide-search-path]');
      if (matchRow) {
        commitHistory();
        onOpenResult(
          matchRow.dataset.ideSearchPath,
          Number(matchRow.dataset.ideSearchLine) || 1,
          Number(matchRow.dataset.ideSearchColumn) || 1
        );
      }
    }

    return {
      handleInput,
      handleKeydown,
      handleClick,
      handleCompositionStart,
      handleCompositionEnd,
      getComposingEl: () => composingEl,
      clearComposingEl() { composingEl = null; },
    };
  }

  return { createIdeSearchPanelEvents };
});
