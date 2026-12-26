/* renderer/features/renderer-ide-diff-controller.js - diff review-tab flows
 * for the Workspace IDE, extracted from renderer-ide-controller for the
 * 1015-line file ceiling: ledger-row change diffs (pre-change snapshot vs disk)
 * and "Compare with Saved" (disk vs live unsaved buffer).
 *
 * It also owns the diff-tab SAFETY TOOLBAR (the safety substrate): a one-click
 * "Revert this change" (read the pre-change snapshot -> write it back; the file
 * watcher reconciles) and, when the change carries a full structured diff,
 * per-hunk Accept/Reject. Per-hunk math is delegated to the pure
 * renderer-ide-hunk-apply-utils; decisions always apply against the immutable
 * captured "Jenny's version" so rejecting one hunk never shifts the others.
 * When hunks are not 'full' (summarized / oversized / failed diffs), per-hunk
 * controls are withheld and whole-file revert is the always-available floor. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeDiffController = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  function noop() {}

  function resolveModule(globalName, requirePath) {
    if (globalRef[globalName]) {
      return globalRef[globalName];
    }
    if (typeof require === 'function') {
      try {
        return require(requirePath);
      } catch (_error) {
        /* unavailable */
      }
    }
    return {};
  }

  const defaultEscape = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  // EOL handling is owned by the find/replace util (SCRIPT_ORDER loads it
  // first). Ledger hashes are computed over EOL-normalized text (hash_kind
  // diff_input_text); both diff sides normalize the same way so a CRLF file
  // never shows every line as changed.
  const { toLf: normalizeDiffText } = resolveModule('rendererIdeReplaceTextUtils', './renderer-ide-replace-text-utils');
  const {
    buildHunksSummaryText, safeReadFailure, isLegacyWorkspaceId,
  } = resolveModule('rendererIdeDiffText', './renderer-ide-diff-text');
  const toolbarMarkupUtils = resolveModule('rendererIdeDiffToolbarMarkup', './renderer-ide-diff-toolbar-markup');
  const safeWriteUtils = resolveModule('rendererIdeDiffSafeWrite', './renderer-ide-diff-safe-write');
  const reviewWritesUtils = resolveModule('rendererIdeDiffReviewWrites', './renderer-ide-diff-review-writes');

  function createIdeDiffController(deps) {
    const getIde = typeof deps?.getIde === 'function' ? deps.getIde : () => ({});
    const getDom = typeof deps?.getDom === 'function' ? deps.getDom : () => ({});
    const getWorkspaceFsApi = typeof deps?.getWorkspaceFsApi === 'function'
      ? deps.getWorkspaceFsApi
      : () => null;
    const editorHost = deps?.editorHost || null;
    const showDiffTab = deps?.showDiffTab || ((id) => editorHost.activateDocument(id));
    const getFileOperations = typeof deps?.getFileOperations === 'function'
      ? deps.getFileOperations : () => null;
    const workspaceIdentityEnforced = typeof deps?.getWorkspaceId === 'function';
    const getWorkspaceId = workspaceIdentityEnforced ? deps.getWorkspaceId : () => '';
    const confirmDialog = deps?.confirmDialog || null;
    const escapeHtml = typeof deps?.escapeHtml === 'function' ? deps.escapeHtml : defaultEscape;
    const callbacks = deps?.callbacks || {};
    const {
      renderTabs = noop,
      showShellErrorToast = noop,
      appendClientLog = noop,
    } = callbacks;
    const ideStateUtils = resolveModule('rendererIdeState', './renderer-ide-state');
    const hunkUtils = resolveModule('rendererIdeHunkApplyUtils', './renderer-ide-hunk-apply-utils');
    const actionButtonResolved = resolveModule('inventoryActionButton', '../inventory/action-button');
    const actionButton = typeof deps?.actionButton === 'function'
      ? deps.actionButton
      : (typeof actionButtonResolved === 'function' ? actionButtonResolved : null);

    const fileNameOf = (path) => ideStateUtils.fileNameOf?.(path) || String(path || '');
    // Outside-Workspace documents (row 137) are read through the registry, never by path.
    const outsideDocs = () => globalThis.rendererIdeOutsideFiles || (typeof require === 'function' ? require('./renderer-ide-outside-files') : null);
    const diffPrefix = () => ideStateUtils.DIFF_TAB_PREFIX || 'diff://';
    const changeDiffId = (change) => `${diffPrefix()}change/${change.changeId}`;

    // Per diff-tab review context, keyed by the diff:// tab id. Holds the
    // immutable "Jenny's version" base used for hunk math + the live decisions.
    const contexts = new Map();
    let toolbarBound = false;
    const toolbarElements = new WeakSet();
    // Serializes safety writes while letting a root reset invalidate an old
    // operation without allowing its finally block to release a newer write.
    let activeWriteToken = null;
    let rootEpoch = 1;
    let disposed = false;

    const isCurrent = (epoch) => !disposed && epoch === rootEpoch;

    // The current on-disk copy: the versioned file-operations read when wired
    // (its payload doubles as the write snapshot), else the plain fs read.
    function readCurrent(path) {
      const operations = getFileOperations();
      return operations ? operations.readForMutation(path) : getWorkspaceFsApi().readFile({ path });
    }

    // Suggested changes (row 35) get their own diff tabs and decision bar.
    const suggestionDiff = resolveModule('rendererIdeSuggestionDiff', './renderer-ide-suggestion-diff').createIdeSuggestionDiff?.({
      getIde, getDom, editorHost, readCurrent, ideStateUtils, renderTabs, appendClientLog, showDiffTab,
    }) || null;
    function beginWrite() {
      if (activeWriteToken) return null;
      const token = { epoch: rootEpoch };
      activeWriteToken = token;
      return token;
    }
    const isCurrentWrite = (token) => isCurrent(token?.epoch) && activeWriteToken === token;
    function endWrite(token) {
      if (activeWriteToken === token) activeWriteToken = null;
    }

    const { perHunkAvailable, buildToolbarMarkup } = toolbarMarkupUtils.createIdeDiffToolbarMarkup({
      actionButton, escapeHtml, fileNameOf, hunkUtils,
    });
    const safeWrite = safeWriteUtils.createIdeDiffSafeWrite({
      editorHost, getFileOperations, readCurrent, getIde, renderTabs, showShellErrorToast, appendClientLog,
      changesToast,
    });
    const { revertChange, toggleHunk } = reviewWritesUtils.createIdeDiffReviewWrites({
      editorHost, workspaceIdentityEnforced, getWorkspaceId, getWorkspaceFsApi, getFileOperations, getIde,
      ideStateUtils, confirmDialog, contexts, changeDiffId, beginWrite, endWrite, isCurrentWrite,
      isDisposed: () => disposed, changesToast, appendClientLog, renderTabs, showDiffTab, renderToolbar,
      fileNameOf, hunkUtils, perHunkAvailable, safeWrite,
    });

    // Every safety-write toast carries the "Jenny's Changes" title + a
    // path-scoped dedupeKey; collapse that repeated option object into one site.
    function changesToast(message, dedupeKey) {
      showShellErrorToast(message, { title: jt('ide.diff.changesTitle', "Jenny's Changes"), dedupeKey });
    }

    /* ---------------------------------------------------------------- */
    /* Read-only diff tabs                                               */
    /* ---------------------------------------------------------------- */

    // Ledger row click: original from the pre-change snapshot store (empty
    // for created files), modified from disk now. A missing snapshot falls
    // back to the read-only hunks-summary placeholder, never a fake diff.
    async function openChangeDiff(change) {
      if (disposed || !change?.path || !change.changeId || !editorHost) {
        return false;
      }
      const originWorkspaceId = String(change.workspaceId || '');
      const currentWorkspaceId = String(getWorkspaceId() || '');
      const legacyOrigin = isLegacyWorkspaceId(originWorkspaceId);
      if (workspaceIdentityEnforced
        && (!currentWorkspaceId || (!legacyOrigin && originWorkspaceId !== currentWorkspaceId))) {
        changesToast(
          jt('ide.diff.workspaceUnavailable', 'This change belongs to a workspace that is not currently available.'),
          `ide:diff-workspace:${String(change.changeId).slice(0, 80)}`
        );
        appendClientLog('WARN', 'ide.change_diff_workspace_unavailable', {
          change_id: String(change.changeId).slice(0, 80),
        });
        return 'workspace_unavailable';
      }
      if (legacyOrigin) {
        appendClientLog('INFO', 'ide.change_diff_legacy_workspace', {
          change_id: String(change.changeId).slice(0, 80),
        });
      }
      const epoch = rootEpoch;
      const api = getWorkspaceFsApi();
      if (!getFileOperations() && !api?.readFile) {
        return false;
      }
      let modified;
      try {
        const payload = await readCurrent(change.path);
        if (!isCurrent(epoch)) {
          return false;
        }
        modified = normalizeDiffText(payload?.content);
      } catch (error) {
        if (!isCurrent(epoch)) return false;
        const safeFailure = safeReadFailure(error);
        changesToast(safeFailure.message, `ide:diff:${String(change.changeId).slice(0, 80)}`);
        appendClientLog('WARN', 'ide.change_diff_read_failed', {
          code: safeFailure.code,
        });
        // Distinct from plain `false`: this failure was already surfaced via
        // the toast above, so callers must not stack a second generic toast.
        return 'read_failed';
      }
      // A hash-less non-created change has no recoverable original: it keeps
      // original === null and renders the honest hunks summary, never an
      // empty-original diff pretending the file was new.
      let original = null;
      if (change.status === 'created') {
        original = '';
      } else if (change.beforeHash && typeof api.readPreChange === 'function') {
        try {
          const result = await api.readPreChange({
            path: change.path,
            beforeHash: change.beforeHash,
          });
          if (!isCurrent(epoch)) {
            return false;
          }
          if (result?.found) {
            original = normalizeDiffText(result.content);
          }
        } catch (error) {
          if (!isCurrent(epoch)) return false;
          appendClientLog('WARN', 'ide.pre_change_read_failed', {
            code: String(error?.code || error?.error_code || 'workspace_read_failed').slice(0, 64),
          });
        }
      }
      const placeholderText = original === null
        ? (buildHunksSummaryText(change)
          || jt('ide.diff.originalVersionUnavailable', 'The original version of this change is no longer available.'))
        : '';
      const id = changeDiffId(change);
      const label = jt('ide.diff.jennyChangeLabel', "{file} (Jenny's change)", { file: fileNameOf(change.path) });
      if (!isCurrent(epoch)) {
        return false;
      }
      await editorHost.openDiffDocument({
        id,
        label,
        languagePath: change.path,
        original: original === null ? '' : original,
        modified,
        placeholderText,
        shouldApply: () => isCurrent(epoch),
      });
      // openDiffDocument awaits Monaco's lazy script-load on first use; a dispose
      // during that gap must not resurrect tab/context state after teardown.
      if (!isCurrent(epoch)) {
        return false;
      }
      ideStateUtils.openDiffTab?.(getIde(), { id, label });
      showDiffTab(id);
      pruneClosedContexts(id);
      // Capture the review context for the safety toolbar. baseModifiedText is
      // "Jenny's version" (the immutable base for hunk decisions); originalText
      // is null only in the placeholder case (snapshot gone), which withholds
      // both revert and per-hunk gracefully.
      const ctxHunks = Array.isArray(change.hunks) ? change.hunks : [];
      // Per-hunk is only safe when the disk content IS Jenny's version (every
      // hunk lines up). A reopened diff whose file diverged since the edit (a
      // prior partial reject, or an external edit) fails this and degrades to
      // whole-file revert rather than showing controls that conflict on use.
      const baseConsistent = ctxHunks.length > 0
        && typeof hunkUtils.hunksMatchBase === 'function'
        && hunkUtils.hunksMatchBase(modified, ctxHunks);
      contexts.set(id, {
        id,
        change,
        label,
        path: change.path,
        originalText: original,
        baseModifiedText: modified,
        hunks: ctxHunks,
        reviewState: String(change.reviewState || ''),
        baseConsistent,
        rejected: new Set(),
        conflicts: [],
        reverted: false,
      });
      renderTabs();
      return true;
    }

    // "Compare with Saved": original = the copy on disk right now, modified =
    // the live (unsaved) buffer. Entry points: tab context menu + the
    // unsaved-files section of the changes panel.
    async function openUnsavedCompare(path) {
      const outside = outsideDocs()?.isOutsideKey(path) === true;
      const normalized = outside ? path : ideStateUtils.normalizeIdeRelativePath?.(path) || '';
      if (disposed || !normalized || !editorHost?.hasDocument(normalized)) {
        return false;
      }
      const epoch = rootEpoch;
      const api = getWorkspaceFsApi();
      if (!outside && !getFileOperations() && !api?.readFile) {
        return false;
      }
      let diskContent;
      try {
        const payload = outside ? await outsideDocs().readDisk(normalized) : await readCurrent(normalized);
        if (!isCurrent(epoch)) {
          return false;
        }
        if (outside && payload?.ok === false) throw new Error('outside_read_failed');
        diskContent = normalizeDiffText(payload?.content);
      } catch (error) {
        if (!isCurrent(epoch)) return false;
        showShellErrorToast(jt('ide.diff.savedCopyReadFailed', 'Could not read the saved copy of {path}.', { path: outside ? outsideDocs().displayPathFor(normalized) : normalized }), {
          title: jt('ide.diff.compareWithSaved', 'Compare with Saved'),
          dedupeKey: `ide:diff:${normalized}`,
        });
        appendClientLog('WARN', 'ide.unsaved_compare_read_failed', {
          message: String(error?.message || error || ''),
        });
        return false;
      }
      const id = `${diffPrefix()}unsaved/${normalized}`;
      const label = jt('ide.diff.unsavedVsSavedLabel', '{file} (unsaved vs saved)', { file: fileNameOf(normalized) });
      await editorHost.openDiffDocument({
        id,
        label,
        languagePath: normalized,
        original: diskContent,
        modified: normalizeDiffText(editorHost.getValue(normalized)),
        shouldApply: () => isCurrent(epoch),
      });
      // Same teardown guard as openChangeDiff: openDiffDocument's Monaco lazy-load
      // is an await, so a dispose while it resolved must not open a tab post-teardown.
      if (!isCurrent(epoch)) {
        return false;
      }
      ideStateUtils.openDiffTab?.(getIde(), { id, label });
      showDiffTab(id);
      renderTabs();
      return true;
    }

    /* ---------------------------------------------------------------- */
    /* Toolbar render + events                                           */
    /* ---------------------------------------------------------------- */

    // Drop contexts whose diff tab is no longer open so the Map stays bounded
    // to live diff tabs (closing a diff tab has no dedicated callback here);
    // keepId is a context whose tab is about to be opened.
    function pruneClosedContexts(keepId) {
      const openIds = new Set((getIde().openTabs || []).map((tab) => tab && tab.path));
      for (const key of [...contexts.keys()]) {
        if (key !== keepId && !openIds.has(key)) {
          contexts.delete(key);
        }
      }
    }

    // Self-gating render called from the controller's renderTabs(): shows the
    // toolbar only when the active tab is a Jenny-change diff we captured.
    function renderToolbar() { return renderToolbarFor(getDom().ideDiffToolbar, getIde().activeTabPath); }

    function renderToolbarFor(el, activeId) {
      if (disposed) {
        return;
      }
      pruneClosedContexts();
      if (!el) {
        return;
      }
      el.setAttribute('data-ide-diff-id', activeId || '');
      const ctx = activeId && contexts.has(activeId) ? contexts.get(activeId) : null;
      if (!ctx) {
        if (suggestionDiff?.renderToolbarFor(el, activeId)) return true;
        if (el.__diffToolbarMarkup || el.__suggestionBarMarkup) {
          el.replaceChildren();
          el.__diffToolbarMarkup = '';
          el.__suggestionBarMarkup = '';
        }
        el.classList.add('hidden');
        return false;
      }
      const markup = buildToolbarMarkup(ctx);
      if (el.__diffToolbarMarkup !== markup) {
        el.innerHTML = markup;
        el.__diffToolbarMarkup = markup;
      }
      el.classList.remove('hidden');
      if (!toolbarElements.has(el)) { el.addEventListener('click', handleToolbarClick); toolbarElements.add(el); }
      return true;
    }

    function handleToolbarClick(event) {
      if (disposed) {
        return;
      }
      const target = event.target;
      if (!target || typeof target.closest !== 'function') {
        return;
      }
      const activeId = event.currentTarget?.getAttribute('data-ide-diff-id') || getIde().activeTabPath;
      const ctx = activeId ? contexts.get(activeId) : null;
      if (!ctx) {
        return;
      }
      const revertBtn = target.closest('[data-ide-diff-revert]');
      if (revertBtn) {
        if (revertBtn.disabled) {
          return;
        }
        event.preventDefault();
        revertChange(ctx.change);
        return;
      }
      const toggleBtn = target.closest('[data-ide-diff-hunk-toggle]');
      if (toggleBtn && !toggleBtn.disabled) {
        const index = Number(toggleBtn.getAttribute('data-ide-diff-hunk-toggle'));
        if (Number.isInteger(index)) {
          event.preventDefault();
          toggleHunk(activeId, index);
        }
      }
    }

    function bindEvents() {
      if (disposed) {
        return;
      }
      const el = getDom().ideDiffToolbar;
      if (!el || toolbarBound) {
        return;
      }
      toolbarBound = true;
      if (!toolbarElements.has(el)) { el.addEventListener('click', handleToolbarClick); toolbarElements.add(el); }
    }

    function resetForRoot() {
      rootEpoch += 1;
      suggestionDiff?.resetForRoot();
      activeWriteToken = null;
      contexts.clear();
      const el = getDom().ideDiffToolbar;
      if (el) {
        el.replaceChildren();
        el.__diffToolbarMarkup = '';
        el.classList.add('hidden');
      }
    }

    function dispose() {
      disposed = true;
      suggestionDiff?.dispose();
      const el = getDom().ideDiffToolbar;
      if (el && toolbarBound) {
        el.removeEventListener('click', handleToolbarClick);
      }
      toolbarBound = false;
      resetForRoot();
    }

    return {
      openChangeDiff,
      openSuggestionDiff: (sessionId, id) => (suggestionDiff ? suggestionDiff.openSuggestion(sessionId, id) : false),
      // The tab ids these opens use (W7c routes a bound chat's diff by id).
      changeDiffId,
      suggestionDiffId: (sessionId) => suggestionDiff?.tabIdFor(sessionId) || '',
      openUnsavedCompare,
      revertChange,
      renderToolbar,
      renderToolbarFor,
      bindEvents,
      resetForRoot,
      dispose,
    };
  }

  return {
    createIdeDiffController,
    normalizeDiffText,
  };
});
