/* renderer/features/renderer-ide-search-panel.js - Workspace IDE find-AND-
 * replace panel. Renders the query + replace fields (inventory text-field
 * primitives), the literal/regex/case toggle chips, per-match/per-file/Replace
 * All actions, and the grouped match list with an inline before/after preview
 * into the rail panel. Literal find debounces workspaceFs.searchInFiles; regex
 * find + every replace/undo is delegated to the panel-owned replace controller
 * (renderer-ide-replace-controller). Search + replace state lives on the
 * runtime ide.search slice and never persists; query history is the root-bound
 * ide.searchHistory (helpers in renderer-ide-search-filters). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeSearchPanel = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  function noop() {}

  const SEARCH_DEBOUNCE_MS = 300;
  const MIN_QUERY_LENGTH = 2;

  function resolveModule(globalName, requirePath) {
    if (globalRef[globalName]) return globalRef[globalName];
    if (typeof require === 'function') {
      try {
        return require(requirePath);
      } catch (_error) {
        /* unavailable */
      }
    }
    return null;
  }

  function createIdeSearchPanel(deps) {
    const getIde = typeof deps?.getIde === 'function' ? deps.getIde : () => ({});
    const getApi = typeof deps?.getWorkspaceFsApi === 'function' ? deps.getWorkspaceFsApi : () => null;
    // Host + active-gate are injectable so the single search instance can render
    // into the secondary sidebar when moved there (the "Move View" model); both
    // default to the primary rail for standalone use.
    const getMountEl = typeof deps?.getMountEl === 'function' ? deps.getMountEl : () => null;
    const isActivePanel = typeof deps?.isActivePanel === 'function'
      ? deps.isActivePanel
      : () => getIde().railPanel === 'search';
    const escapeHtml = typeof deps?.escapeHtml === 'function'
      ? deps.escapeHtml
      : (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
    const onOpenResult = typeof deps?.onOpenResult === 'function' ? deps.onOpenResult : noop;
    const appendClientLog = typeof deps?.appendClientLog === 'function' ? deps.appendClientLog : noop;
    const editorHost = deps?.editorHost || null;
    const renderTabs = typeof deps?.renderTabs === 'function' ? deps.renderTabs : noop;
    const isSavingDep = typeof deps?.isSaving === 'function' ? deps.isSaving : () => false;
    // Find-in-Folder activates the search rail via the controller (which owns rail
    // state + renderIde); noop in standalone use where the panel is already shown.
    const onActivateSearch = typeof deps?.onActivateSearch === 'function' ? deps.onActivateSearch : noop;
    const textField = resolveModule('inventoryTextField', '../inventory/text-field');
    const actionButton = resolveModule('inventoryActionButton', '../inventory/action-button');
    const searchFilters = resolveModule('rendererIdeSearchFilters', '../../shared/renderer-ide-search-filters') || {};
    const searchMarkup = resolveModule('rendererIdeSearchPanelMarkup', './renderer-ide-search-panel-markup');
    const searchPaint = resolveModule('rendererIdeSearchPanelPaint', './renderer-ide-search-panel-paint');
    const searchEventsUtils = resolveModule('rendererIdeSearchPanelEvents', './renderer-ide-search-panel-events');

    // The panel owns its replace controller (keeps the IDE controller under the
    // line cap). renderSearchPanel/runSearch are hoisted declarations, so the
    // callback arrows below resolve fine even though they are referenced here
    // before those functions appear textually.
    const replaceControllerUtils = resolveModule('rendererIdeReplaceController', './renderer-ide-replace-controller');
    const replaceController = replaceControllerUtils?.createIdeReplaceController?.({
      getIde: () => getIde(),
      getWorkspaceFsApi: () => getApi(),
      getFileOperations: () => deps?.getFileOperations?.(),
      editorHost,
      callbacks: {
        appendClientLog,
        renderSearchPanel: () => renderSearchPanel(),
        requestFindRefresh: () => runSearch(),
        renderTabs,
        isSaving: isSavingDep,
        schedulePersist: () => deps?.schedulePersist?.(),
        flushPersist: () => deps?.flushPersist?.(),
        showShellErrorToast: (...args) => deps?.showShellErrorToast?.(...args),
      },
    }) || null;

    let boundHosts = [];
    // This view's own scroll offset; the host is shared with Explorer, so the
    // host's scrollTop is only ours while the search panel is what it shows.
    let ownScrollTop = 0;
    const isMountedIn = (host) => painted?.root?.parentNode === host;
    function handleHostScroll(event) {
      if (isMountedIn(event.currentTarget)) ownScrollTop = event.currentTarget.scrollTop;
    }
    let debounceTimer = null;
    // Coalesces Replace-field keystrokes into one preview repaint per frame.
    let previewFrame = null;
    let previewFrameWindow = null;
    let searchSeq = 0;
    // Set once dispose() runs: makes the "don't act after teardown" intent
    // explicit at the top of the async/render entry points, on top of the
    // searchSeq bump (which already invalidates any in-flight literal search).
    let disposed = false;
    const collapsedFiles = new Set();
    // ArrowUp/Down history browsing: index into ide.searchHistory (-1 = the user's draft).
    let historyCursor = -1;
    let historyDraft = '';
    // What this instance last painted in full: { root, scope, toolbar, tail }.
    let painted = null;

    // Runtime-only fields beyond the seeded { query, results, busy } slice. The
    // replace controller seeds the remaining replace fields (replacing,
    // replaceSummary, replaceError, lastReplace, canUndo) on first use.
    function getSearchState() {
      const ide = getIde();
      if (!ide.search || typeof ide.search !== 'object') {
        ide.search = { query: '', results: [], busy: false };
      }
      const search = ide.search;
      if (typeof search.replaceText !== 'string') search.replaceText = '';
      if (typeof search.caseSensitive !== 'boolean') search.caseSensitive = false;
      if (typeof search.useRegex !== 'boolean') search.useRegex = false;
      // Find-in-Folder scope: a workspace-root-relative folder path that narrows
      // the search; '' = whole workspace. Runtime-only (never persisted).
      if (typeof search.scope !== 'string') search.scope = '';
      if (typeof search.wholeWord !== 'boolean') search.wholeWord = false;
      if (typeof search.detailsOpen !== 'boolean') search.detailsOpen = false;
      if (typeof search.includeText !== 'string') search.includeText = '';
      if (typeof search.excludeText !== 'string') search.excludeText = '';
      return search;
    }

    function currentReplaceOpts() {
      const search = getSearchState();
      return {
        query: search.ranQuery || search.query,
        replaceText: search.replaceText,
        useRegex: search.useRegex,
        caseSensitive: search.caseSensitive,
        wholeWord: search.wholeWord,
      };
    }

    // Options sent with a find (both paths), set-only: { wholeWord?, include?, exclude? }.
    const searchOptionsOf = (search) => searchFilters.buildSearchOptions?.(search) || {};

    // Remember the current query (Enter / opening a result); persists only on a change.
    function commitHistory() {
      const ide = getIde();
      const before = Array.isArray(ide.searchHistory) ? ide.searchHistory : [];
      const next = searchFilters.pushSearchHistory?.(before, getSearchState().query);
      historyCursor = -1;
      if (!next || (next.length === before.length && next.every((entry, index) => entry === before[index]))) return;
      ide.searchHistory = next;
      deps?.schedulePersist?.();
    }

    function stepHistory(direction) {
      const search = getSearchState();
      if (historyCursor === -1) historyDraft = String(search.query || '');
      const step = searchFilters.stepSearchHistory?.(getIde().searchHistory, historyCursor, direction, historyDraft);
      if (!step) return false;
      historyCursor = step.cursor;
      search.query = step.value;
      search.replaceSummary = '';
      search.replaceError = '';
      runSearch();
      return true;
    }

    const { buildPanelParts, panelMarkupOf } = searchMarkup.createIdeSearchPanelMarkup({
      escapeHtml, textField, actionButton, replaceController, getSearchState, currentReplaceOpts, collapsedFiles,
      minQueryLength: MIN_QUERY_LENGTH,
    });
    const { patchPainted } = searchPaint.createIdeSearchPanelPaint({
      getPainted: () => painted,
      getComposingEl: () => searchEvents.getComposingEl(),
      clearComposingEl: () => searchEvents.clearComposingEl(),
    });

    function renderSearchPanel() {
      // Exported/called by the controller (not just internally) — a disposed
      // guard here is cheap insurance against a post-teardown render.
      if (disposed) return;
      const panel = getMountEl() || null;
      if (!panel || !isActivePanel()) {
        return;
      }
      if (replaceController?.isReplacing?.() !== true) replaceController?.checkRecovery?.();
      const parts = buildPanelParts();
      const markup = panelMarkupOf(parts);
      if (panel.__jennyIdeRailMarkup === markup) {
        return;
      }
      if (!patchPainted(panel, parts)) {
        // Full paint (first paint, or another panel painted this host). A focused
        // query/replace input (the panel moved hosts) takes focus + selection back.
        const activeEl = panel.ownerDocument?.activeElement || null;
        const activeKey = ['[data-ide-replace-input]', '[data-ide-search-input]', '[data-ide-search-include]', '[data-ide-search-exclude]'].find((sel) => activeEl?.closest?.(sel)) || null;
        const selection = activeKey ? [activeEl.selectionStart, activeEl.selectionEnd] : null;
        const previousScrollTop = isMountedIn(panel) ? panel.scrollTop : ownScrollTop;
        panel.innerHTML = markup;
        painted = { root: panel.firstElementChild };
        panel.scrollTop = previousScrollTop;
        ownScrollTop = previousScrollTop;
        // The composing input (if any) was just replaced; its compositionend never
        // arrives, so the flag must not keep blocking Enter/Escape and input events.
        searchEvents.clearComposingEl();
        const input = activeKey ? panel.querySelector(activeKey) : null;
        if (input) {
          input.focus();
          try {
            input.setSelectionRange(selection[0], selection[1]);
          } catch (_error) {
            /* selection restore is best-effort */
          }
        }
      }
      Object.assign(painted, { scope: parts.scopeChip, toolbar: parts.toolbar, status: parts.status, results: parts.results });
      panel.__jennyIdeRailMarkup = markup;
    }

    async function runSearch() {
      // Belt-and-suspenders: the searchSeq bump on dispose already invalidates
      // any in-flight await (see the seq !== searchSeq checks below), but a
      // fresh call after teardown should never even start a new request.
      if (disposed) return;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      // Invalidate any in-flight regex find (either mode) so a mode switch
      // mid-find can't let a stale scan write old results back to the slice.
      replaceController?.invalidateFind?.();
      const search = getSearchState();
      const query = String(search.query || '');
      if (query.trim().length < MIN_QUERY_LENGTH) {
        searchSeq += 1;
        search.results = [];
        search.busy = false;
        search.ranQuery = '';
        search.error = '';
        search.fileCount = 0;
        search.limitHit = false;
        collapsedFiles.clear();
        renderSearchPanel();
        return;
      }
      // Regex mode: the replace controller scans files client-side and fills the
      // same { results, fileCount, limitHit } shape. Literal mode keeps the
      // native, debounced searchInFiles (now case-aware via the toggle).
      if (search.useRegex && replaceController?.runRegexFind) {
        searchSeq += 1; // invalidate any in-flight literal search
        collapsedFiles.clear();
        // Regex scan is client-side, so scope is a path-prefix filter the controller applies.
        await replaceController.runRegexFind({ query, caseSensitive: search.caseSensitive, scope: search.scope || '', ...searchOptionsOf(search) });
        return;
      }
      const api = getApi();
      if (typeof api?.searchInFiles !== 'function') {
        search.busy = false;
      search.error = jt('ide.replace.searchUnavailable', 'Workspace search is unavailable in this shell mode.');
        renderSearchPanel();
        return;
      }
      searchSeq += 1;
      const seq = searchSeq;
      search.busy = true;
      search.error = '';
      renderSearchPanel();
      try {
        // Only thread caseSensitive / scope when set so the default payload stays
        // exactly { query } (case-insensitive, whole-workspace backend default) —
        // keeps callers/tests stable. Scope is added only for a Find-in-Folder.
        const payload = search.caseSensitive ? { query, caseSensitive: true } : { query };
        if (search.scope) payload.scope = search.scope;
        Object.assign(payload, searchOptionsOf(search));
        const result = await api.searchInFiles(payload);
        if (seq !== searchSeq) {
          return; // a newer query superseded this one
        }
        search.results = Array.isArray(result?.results) ? result.results : [];
        search.fileCount = Number(result?.fileCount) || 0;
        search.limitHit = result?.limitHit === true;
        search.ranQuery = query;
        collapsedFiles.clear();
      } catch (error) {
        if (seq !== searchSeq) {
          return;
        }
        search.results = [];
      search.error = jt('ide.replace.searchFailed', 'Search failed.');
        appendClientLog('WARN', 'ide.search_failed', {
          message: String(error?.message || error || ''),
        });
      } finally {
        if (seq === searchSeq) {
          search.busy = false;
          renderSearchPanel();
        }
      }
    }

    function scheduleSearch() {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
      }
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        runSearch();
      }, SEARCH_DEBOUNCE_MS);
    }

    // Never act on results while a find is in flight (they are stale until the
    // find resolves) — the controller separately guards against re-entrant
    // replaces and concurrent saves.
    function replaceBlocked() {
      const search = getSearchState();
      return search.busy === true || String(search.ranQuery || '') !== String(search.query || '');
    }

    function requestReplaceAll() {
      if (replaceBlocked()) return undefined;
      return replaceController?.replaceAll?.(currentReplaceOpts());
    }

    function requestReplaceFile(path) {
      if (replaceBlocked()) return undefined;
      return replaceController?.replaceInFile?.(path, currentReplaceOpts());
    }

    // The row's preview pins the occurrence: an edited buffer may hold another
    // match at the same disk-derived line/column.
    function requestReplaceMatch(path, line, column) {
      if (replaceBlocked()) return undefined;
      const match = getSearchState().results.find((result) => result.path === path
        && (Number(result.line) || 1) === line && (Number(result.column) || 1) === column);
      return replaceController?.replaceMatch?.(path, line, column, { ...currentReplaceOpts(), expectedPreview: match?.preview || null });
    }

    function cancelPreviewFrame() {
      if (previewFrame === null) return;
      if (typeof previewFrameWindow?.cancelAnimationFrame === 'function') previewFrameWindow.cancelAnimationFrame(previewFrame);
      else clearTimeout(previewFrame);
      previewFrame = null;
    }

    function schedulePreviewRender() {
      if (previewFrame !== null) return;
      const windowRef = getMountEl()?.ownerDocument?.defaultView || null;
      const run = () => {
        previewFrame = null;
        renderSearchPanel();
      };
      previewFrameWindow = windowRef;
      previewFrame = typeof windowRef?.requestAnimationFrame === 'function'
        ? windowRef.requestAnimationFrame(run) : setTimeout(run, 0);
    }

    function requestUndo() {
      return replaceController?.undoLastReplace?.();
    }

    const searchEvents = searchEventsUtils.createIdeSearchPanelEvents({
      getSearchState, schedulePreviewRender, scheduleSearch, runSearch, commitHistory, stepHistory,
      requestReplaceAll, requestUndo, requestReplaceMatch, requestReplaceFile, renderSearchPanel,
      collapsedFiles, onOpenResult, resetHistoryCursor: () => { historyCursor = -1; },
    });
    const {
      handleInput, handleKeydown, handleClick, handleCompositionStart, handleCompositionEnd,
    } = searchEvents;

    // Bind the panel's own persistent view host once (row 40 W3: the workbench
    // re-parents the host when the view moves, so delegation stays live with no
    // rebind and survives innerHTML swaps). Handlers self-filter (closest).
    function bindEvents() {
      const hosts = [getMountEl()].filter(Boolean);
      if (!hosts.length || boundHosts.length) {
        return;
      }
      boundHosts = hosts;
      for (const host of hosts) {
        host.addEventListener('input', handleInput);
        host.addEventListener('keydown', handleKeydown);
        host.addEventListener('click', handleClick);
        host.addEventListener('compositionstart', handleCompositionStart);
        host.addEventListener('compositionend', handleCompositionEnd);
        host.addEventListener('scroll', handleHostScroll);
      }
    }

    function resetForRoot() {
      searchSeq += 1;
      replaceController?.resetForRoot?.();
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      collapsedFiles.clear();
      historyCursor = -1;
      const search = getSearchState();
      search.query = '';
      search.ranQuery = '';
      search.scope = '';
      search.results = [];
      search.busy = false;
    }

    function dispose() {
      disposed = true;
      // Bump searchSeq so any in-flight literal search's post-await checks
      // (seq !== searchSeq) bail instead of writing stale results back.
      searchSeq += 1;
      // Invalidate any in-flight regex find the replace controller is running.
      replaceController?.invalidateFind?.();
      // Cancel any in-flight replace/undo loop so it stops writing further
      // files once this panel (and the controller that owns it) is torn down.
      replaceController?.dispose?.();
      cancelPreviewFrame();
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      for (const host of boundHosts) {
        host.removeEventListener('input', handleInput);
        host.removeEventListener('keydown', handleKeydown);
        host.removeEventListener('click', handleClick);
        host.removeEventListener('compositionstart', handleCompositionStart);
        host.removeEventListener('compositionend', handleCompositionEnd);
        host.removeEventListener('scroll', handleHostScroll);
      }
      boundHosts = [];
    }

    // Find-in-Folder entry point (called from the file-tree directory context
    // menu via the controller): scope the search to a folder, activate the search
    // rail, and re-run the current query within it. An empty query just shows the
    // scope chip and waits for the user to type, so focus lands in the query
    // input (like Ctrl+Shift+F): when Explorer and Search share a host, the
    // focused tree row was just replaced and focus would otherwise drop to body.
    function beginScopedSearch(folderPath) {
      const search = getSearchState();
      search.scope = String(folderPath || '');
      // Drop the previous (unscoped or other-folder) results so the transition
      // never flashes stale matches under the new scope chip; runSearch (or its
      // empty-query short-circuit) repaints with the scoped state. onActivateSearch
      // already triggers a renderIde, so no explicit render is needed here.
      search.results = [];
      search.ranQuery = '';
      search.busy = false;
      onActivateSearch();
      runSearch();
      getMountEl()?.querySelector?.('[data-ide-search-input]')?.focus?.();
    }

    return {
      bindEvents,
      dispose,
      resetForRoot,
      renderSearchPanel,
      runSearch,
      beginScopedSearch,
      isReplacing: () => replaceController?.isReplacing?.() === true,
    };
  }

  return { createIdeSearchPanel };
});
