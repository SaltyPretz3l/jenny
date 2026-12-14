/* renderer/features/renderer-ide-tree.js - Workspace IDE explorer tree.
 * Renders the lazy file tree into the IDE rail panel: one workspaceFs
 * listDirectory call per expanded directory, persisted expansion, preview file
 * browsing, and context-menu file operations with inline name editing. All
 * interactive markup goes through inventory primitives; tree rows themselves
 * are plain div/span. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeTree = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const EXPLORER_SORT_MODES = ['name', 'type', 'modified'];
  function noop() {}
  // Outside-Workspace documents (row 137) are not in the tree: revealing one would persist fake folders.
  const isOutsideKey = (key) => typeof key === 'string' && key.startsWith('outside://');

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

  function createIdeTree(deps) {
    const getIde = typeof deps?.getIde === 'function' ? deps.getIde : () => ({});
    const getApi = typeof deps?.getWorkspaceFsApi === 'function' ? deps.getWorkspaceFsApi : () => null;
    // Host + active-gate are injectable so the single explorer instance can
    // render into the secondary sidebar when moved there (the "Move View"
    // model); both default to the primary rail for standalone use.
    const getMountEl = typeof deps?.getMountEl === 'function' ? deps.getMountEl : () => null;
    const isActivePanel = typeof deps?.isActivePanel === 'function'
      ? deps.isActivePanel
      : () => getIde().railPanel === 'explorer';
    const escapeHtml = typeof deps?.escapeHtml === 'function'
      ? deps.escapeHtml
      : (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
    const onOpenFile = typeof deps?.onOpenFile === 'function' ? deps.onOpenFile : noop;
    const onEntryDeleted = typeof deps?.onEntryDeleted === 'function' ? deps.onEntryDeleted : noop;
    const onEntryRenamed = typeof deps?.onEntryRenamed === 'function' ? deps.onEntryRenamed : noop;
    const onChooseWorkspaceRoot = typeof deps?.onChooseWorkspaceRoot === 'function'
      ? deps.onChooseWorkspaceRoot
      : null;
    // Projects v2 header switcher (both optional; absent = static "Explorer").
    const getProjectTitle = typeof deps?.getProjectTitle === 'function' ? deps.getProjectTitle : null;
    const onOpenProjectMenu = typeof deps?.onOpenProjectMenu === 'function' ? deps.onOpenProjectMenu : noop;
    // Split view W3-4 Explorer nudge (both optional; absent = no nudge line).
    const getProjectNudge = typeof deps?.getProjectNudge === 'function' ? deps.getProjectNudge : null;
    const onOpenProjectNudge = typeof deps?.onOpenProjectNudge === 'function' ? deps.onOpenProjectNudge : noop;
    // Controller-owned extras appended to file rows' menus (Open Preview,
    // path/OS utilities, Send to Jenny).
    const buildFileContextMenuItems = typeof deps?.buildFileContextMenuItems === 'function'
      ? deps.buildFileContextMenuItems
      : () => [];
    // Controller-owned extras for directory rows (path/OS utilities only).
    const buildDirectoryContextMenuItems = typeof deps?.buildDirectoryContextMenuItems === 'function'
      ? deps.buildDirectoryContextMenuItems
      : () => [];
    const buildRootContextMenuItems = typeof deps?.buildRootContextMenuItems === 'function'
      ? deps.buildRootContextMenuItems
      : () => [];
    const schedulePersist = typeof deps?.schedulePersist === 'function' ? deps.schedulePersist : noop;
    const showError = typeof deps?.showError === 'function' ? deps.showError : noop;
    const appendClientLog = typeof deps?.appendClientLog === 'function' ? deps.appendClientLog : noop;
    const contextMenu = resolveModule('inventoryContextMenu', '../inventory/context-menu');
    const selectionUtils = resolveModule('rendererIdeTreeSelection', './renderer-ide-tree-selection');
    const treeMarkup = resolveModule('rendererIdeTreeMarkup', './renderer-ide-tree-markup');
    const treeEdit = resolveModule('rendererIdeTreeEdit', './renderer-ide-tree-edit');
    const treeMutations = resolveModule('rendererIdeTreeMutations', './renderer-ide-tree-mutations');
    const treeKeyboard = resolveModule('rendererIdeTreeKeyboard', './renderer-ide-tree-keyboard');
    const treeClipboard = resolveModule('rendererIdeTreeClipboard', './renderer-ide-tree-clipboard');
    const treeFilterMod = resolveModule('rendererIdeTreeFilter', './renderer-ide-tree-filter');
    const treeBadgesMod = resolveModule('rendererIdeTreeBadges', './renderer-ide-tree-badges');
    const treeListingUtils = resolveModule('rendererIdeTreeListing', './renderer-ide-tree-listing');
    const treeContextMenuUtils = resolveModule('rendererIdeTreeContextMenu', './renderer-ide-tree-context-menu');
    const treeEventsUtils = resolveModule('rendererIdeTreeEvents', './renderer-ide-tree-events');
    const { findRow } = resolveModule('rendererIdeTreeDnd', './renderer-ide-tree-dnd');
    const confirmDeleteMany = typeof deps?.confirmDeleteMany === 'function' ? deps.confirmDeleteMany : null;
    const selection = selectionUtils.createIdeTreeSelection();
    const childrenByDir = new Map(); // dirPath ('' = root) -> entries[]
    const errorByDir = new Map();
    const loadingDirs = new Set();
    const refreshQueuedDirs = new Set(); // UIUX-012: refresh-while-loading queue, not drop
    const truncatedDirs = new Set();
    let pendingEdit = null; // { mode, dirPath, targetPath?, kind?, originalName }
    let committingEdit = null;
    let boundHosts = [];
    // This view's own scroll offset. The host is shared with Search, so the host's
    // scrollTop is only ours while the tree is what the host currently shows.
    let ownScrollTop = 0;
    const isMountedIn = (host) => Boolean(host?.querySelector?.(':scope > .ide-tree'));
    function handleHostScroll(event) {
      if (isMountedIn(event.currentTarget)) ownScrollTop = event.currentTarget.scrollTop;
    }
    // Roving-tabindex bookkeeping: one tree row carries tabindex 0; the
    // focused row survives re-renders by path (innerHTML swaps detach nodes).
    let focusedPath = '';
    let focusAfterRender = false;
    let clipboard = null;
    // Filter + problem/ignored badges live in their own modules; the tree only
    // forwards render, listing, root and watcher signals to them.
    const treeBadges = treeBadgesMod.createIdeTreeBadges?.({
      getEditorHost: deps?.getEditorHost, getRootEpoch: () => treeListing.getRootEpoch(), requestRepaint: () => render(), checkIgnored: deps?.checkIgnored,
      getMarkers: deps?.getMarkers, getTaskProblems: deps?.getTaskProblems, subscribeGitStatus: deps?.subscribeGitStatus, isDirectoryExpanded: deps?.isDirectoryExpanded,
    });
    const treeFilter = treeFilterMod.createIdeTreeFilter?.({
      getIde, escapeHtml, childrenByDir, getMountEl, selection, render,
      getFocusedPath: () => focusedPath, setFocusedPath: (value) => { focusedPath = value; },
    });
    const treeListing = treeListingUtils.createIdeTreeListing({
      getIde, getApi, selection, childrenByDir, errorByDir, loadingDirs, refreshQueuedDirs, truncatedDirs,
      treeBadges, render, renderExplorer, schedulePersist, appendClientLog, parentDirOf: treeMarkup.parentDirOf,
    });
    const {
      loadDirectory, refreshDirectory, refreshLoadedDirectories, pruneStaleDirState, handleExternalChanges,
      getRootEpoch, getRootError, getRootNeedsChoose, bumpRootEpoch, clearRootState,
    } = treeListing;
    const { parentDirOf, nameOf } = treeMarkup; const { buildTreeMarkup, buildProjectNudge } = treeMarkup.createIdeTreeMarkup({
      // Tier-2 git slice: (relPath, kind) -> git state string | null. Defaults to
      // no decoration so the tree renders exactly as before when git is off.
      getIde, escapeHtml, getGitDecoration: typeof deps?.getGitDecoration === 'function' ? deps.getGitDecoration : () => null,
      childrenByDir, errorByDir, truncatedDirs, loadingDirs,
      getPendingEdit: () => pendingEdit, getRootError, getRootNeedsChoose,
      hasChooseRoot: () => Boolean(onChooseWorkspaceRoot), onLazyLoad: loadDirectory,
      isSelected: (path) => selection.has(path),
      isCut: (path) => clipboard?.isCut(path) === true,
      getProjectTitle, getProjectNudge, filter: treeFilter, badges: treeBadges,
    });
    const editSession = treeEdit.createIdeTreeEditSession({
      getPendingEdit: () => pendingEdit,
      getMountEl,
      childrenByDir,
      isWin32: globalRef.process?.platform === 'win32'
        || /^Win/i.test(String(globalRef.navigator?.platform || '')),
    });
    const { commitEdit, copyEntry, deleteEntry, moveEntry, toMessage } = treeMutations.createIdeTreeMutations({
      getApi, getMutationContext: deps?.getMutationContext, preflightMutation: deps?.preflightMutation, commitMutationPreflight: deps?.commitMutationPreflight,
      cancelMutationPreflight: deps?.cancelMutationPreflight, confirmDelete: deps?.confirmDelete, showError, appendClientLog, onOpenFile,
      onEntryRenamed: (fromPath, toPath, kind, meta) => {
        selection.remapPath(fromPath, toPath);
        return onEntryRenamed(fromPath, toPath, kind, meta);
      },
      onRenameCommitted: deps?.onRenameCommitted,
      onEntryDeleted: (path, kind, meta) => {
        selection.dropPath(path);
        return onEntryDeleted(path, kind, meta);
      },
      getRootEpoch, getPendingEdit: () => pendingEdit, setPendingEdit: (value) => { pendingEdit = value; },
      getCommittingEdit: () => committingEdit, setCommittingEdit: (value) => { committingEdit = value; },
      // Directory renames prune their old cache before the callback can remap
      // selection; successful rename/delete wrappers settle membership below.
      cancelEdit, pruneStaleDirState: (path) => pruneStaleDirState(path, { dropSelection: false }),
      refreshDirectory, render, editSession });
    clipboard = treeClipboard.createIdeTreeClipboard({
      selection, getFocusedPath: () => focusedPath, getRootEpoch,
      getRenderedRows: renderedRows, moveEntry, deleteEntry, copyEntry, getApi,
      refreshDirectory, render, showError,
      onNotify: (message) => showError(message, {
        title: jt('ide.explorer.workspace', 'Workspace'), dedupeKey: 'ide:tree:paste',
      }),
      parentDirOf, nameOf, showUndoToast: deps?.showUndoToast,
    });
    const { syncRovingFocus, handleKeydown } = treeKeyboard.createIdeTreeKeyboard({
      getMountEl, getIde,
      getFocusedPath: () => focusedPath,
      setFocusedPath: (value) => { focusedPath = value; },
      setFocusAfterRender: (value) => { focusAfterRender = value; },
      toggleDir, onOpenFile, selection, render,
      onOpenFilter: () => treeFilter?.open(), onOpenToSide: deps?.onOpenToSide,
      onBeginRename: beginRename,
      onDeleteSelection: deleteSelection,
      onNotify: (message) => showError(message, {
        title: jt('ide.explorer.workspace', 'Workspace'), dedupeKey: 'ide:tree:kbd',
      }),
      onClipboardCopy: clipboard.copy,
      onClipboardCut: clipboard.cut,
      onClipboardPaste: clipboard.paste,
      onClipboardDuplicate: clipboard.duplicate,
      commitEdit, cancelEdit, editSession,
    });

    function collapseAllDirs() {
      const ide = getIde();
      if (!ide.expandedDirs?.size) {
        return;
      }
      ide.expandedDirs.clear();
      schedulePersist();
      render();
    }


    function toggleGeneratedDirectories() {
      getIde().showGenerated = getIde().showGenerated !== true;
      schedulePersist(); refreshRoot();
    }

    function cycleSortMode() {
      const ide = getIde();
      const currentIndex = EXPLORER_SORT_MODES.indexOf(ide.explorerSortMode);
      ide.explorerSortMode = EXPLORER_SORT_MODES[(currentIndex + 1) % EXPLORER_SORT_MODES.length];
      schedulePersist();
      render();
    }

    function repaintHeader() {
      const panel = getMountEl() || null;
      const label = panel && getProjectTitle ? panel.querySelector('.ide-tree-header-project-name') : null;
      if (label) {
        const title = getProjectTitle();
        let changed = label.textContent !== title;
        if (changed) label.textContent = title;
        const trigger = label.closest('[data-ide-tree-action="project-menu"]');
        const ariaLabel = jt('projects.switcher.switchCurrentAria', 'Switch project, current: {name}', { name: title });
        if (trigger && trigger.getAttribute('aria-label') !== ariaLabel) trigger.setAttribute('aria-label', ariaLabel);
        changed = syncProjectNudge(panel) || changed;
        // The host no longer matches its markup key: the next render repaints.
        if (changed) panel.__jennyIdeRailMarkup = null;
        return;
      }
      render();
    }

    // Split view W3-4: the nudge line swapped in place under the header (the
    // title button the project menu may be anchored to stays attached). An
    // unchanged line writes nothing. Returns whether the DOM changed.
    function syncProjectNudge(panel) {
      const header = panel.querySelector('.ide-tree-header');
      if (!header || typeof buildProjectNudge !== 'function') return false;
      const next = buildProjectNudge();
      const sibling = header.nextElementSibling;
      const current = sibling?.classList?.contains('ide-explorer-project-nudge') ? sibling : null;
      if (treeMarkup.readProjectNudgeKey(current) === next.key) return false;
      current?.remove();
      if (next.markup) header.insertAdjacentHTML('afterend', next.markup);
      return true;
    }

    // Returns true after a markup swap, false when the markup was already
    // current, and undefined when the explorer is not on screen.
    function render({ restorePanelFocus = true } = {}) {
      const panel = getMountEl() || null;
      if (!panel || !isActivePanel()) {
        return undefined;
      }
      const markup = buildTreeMarkup();
      // __jennyIdeRailMarkup marks what is CURRENTLY rendered in this host (an
      // IDE-wide convention shared by every panel). It is deliberately a shared
      // per-HOST key, not per-panel: a panel can be moved between the rail and
      // secondary hosts, so comparing against the host's current content makes a
      // cross-panel handoff always repaint. A per-panel key would wrongly skip
      // the repaint when a panel returns to a host another panel used in between.
      if (panel.__jennyIdeRailMarkup !== markup) {
        // Captured BEFORE the swap detaches nodes: a swap that displaces
        // in-panel focus must hand it back (lazy loads re-render the same
        // expansion twice - Loading row, then children).
        const doc = panel.ownerDocument;
        treeFilter?.beforeSwap();
        const hadFocus = focusAfterRender
          || Boolean(restorePanelFocus && doc && !treeFilter?.ownsFocus() && panel.contains(doc.activeElement));
        const editHadFocus = Boolean(doc?.activeElement?.matches?.('[data-ide-tree-edit-control]'));
        const previousScrollTop = isMountedIn(panel) ? panel.scrollTop : ownScrollTop;
        focusAfterRender = false;
        panel.innerHTML = markup;
        panel.__jennyIdeRailMarkup = markup;
        syncRovingFocus(panel, hadFocus);
        treeFilter?.afterSwap(panel);
        const editControl = panel.querySelector('[data-ide-tree-edit-control]');
        if (editControl) {
          // A blur-held invalid edit row stays open UNFOCUSED; only a fresh
          // edit (first paint) or a swap that displaced focus from the edit
          // control itself may focus the input - background refreshes and
          // renders serving another focused row must not steal focus.
          if (pendingEdit?.selectionApplied !== true || editHadFocus) {
            editControl.focus();
          }
          editSession.repaint(panel);
        }
        panel.scrollTop = previousScrollTop;
        ownScrollTop = previousScrollTop;
        return true;
      }
      return false;
    }

    // Adds `path` to the expansion set and starts its listing when uncached.
    // `changed` says whether the set grew; `load` is the listing promise.
    function expandDir(path) {
      const ide = getIde();
      const changed = !ide.expandedDirs.has(path);
      ide.expandedDirs.add(path);
      return { changed, load: childrenByDir.has(path) ? null : loadDirectory(path) };
    }

    function toggleDir(path) {
      const ide = getIde();
      if (ide.expandedDirs.has(path)) {
        ide.expandedDirs.delete(path);
      } else {
        expandDir(path);
      }
      schedulePersist();
      render();
    }

    function beginCreate(dirPath, mode) {
      if (dirPath && expandDir(dirPath).changed) {
        schedulePersist();
      }
      pendingEdit = { mode, dirPath, originalName: '' };
      render();
    }

    function resolveTargetDir() {
      const row = renderedRows().find((candidate) => candidate.path === focusedPath);
      if (!row) {
        return '';
      }
      return row.kind === 'directory' ? focusedPath : parentDirOf(focusedPath);
    }

    function beginRename(path, kind) {
      pendingEdit = {
        mode: 'rename',
        dirPath: parentDirOf(path),
        targetPath: path,
        kind,
        originalName: nameOf(path),
      };
      render();
    }

    function renderedRows() {
      const panel = getMountEl() || null;
      const rows = panel ? [...panel.querySelectorAll('[data-ide-tree-path]')] : [];
      return rows.map((row) => ({
        path: row.dataset.ideTreePath,
        kind: row.dataset.ideTreeKind,
      }));
    }

    function renderedTargets() {
      const rowByPath = new Map(renderedRows().map((row) => [row.path, row]));
      return selection.resolveTargets(focusedPath)
        .map((path) => ({ path, kind: rowByPath.get(path)?.kind || '' }))
        .filter((target) => target.kind)
        .sort((left, right) => right.path.split('/').length - left.path.split('/').length);
    }

    async function deleteSelection() {
      const rootEpochAtEntry = getRootEpoch();
      const targets = renderedTargets();
      if (!targets.length && selection.size() > 0) {
        showError(jt('ide.tree.selectedItemsNotVisible', 'The selected items are no longer visible in the tree.'), {
          title: jt('ide.explorer.workspace', 'Workspace'), dedupeKey: 'ide:tree:kbd',
        });
        selection.replace(focusedPath ? [focusedPath] : [], focusedPath);
        render();
        return;
      }
      if (targets.length === 1) {
        await deleteEntry(targets[0].path, targets[0].kind);
        return;
      }
      if (targets.length < 2) {
        return;
      }
      // One confirmation for the batch when the host offers it, else per item.
      const skipConfirm = Boolean(confirmDeleteMany);
      if (skipConfirm) {
        const confirmed = await confirmDeleteMany(targets.length);
        if (!confirmed || rootEpochAtEntry !== getRootEpoch()) return;
      }
      for (const target of targets) {
        if (rootEpochAtEntry !== getRootEpoch()) return;
        await deleteEntry(target.path, target.kind, { skipConfirm });
      }
    }

    function cancelEdit() {
      if (!pendingEdit) {
        return;
      }
      if (editSession.clear()) {
        committingEdit = null;
      }
      pendingEdit = null;
      render();
    }


    const { handleContextMenu } = treeContextMenuUtils.createIdeTreeContextMenu({
      contextMenu, getMountEl, isActivePanel, getRootNeedsChoose, getRootError, selection, clipboard, render,
      showError, toMessage, deleteEntry, beginRename, beginCreate, parentDirOf, buildFileContextMenuItems,
      buildDirectoryContextMenuItems, buildRootContextMenuItems, refreshLoadedDirectories, collapseAllDirs,
    });
    const { handleClick, handleFocusOut, handleInput } = treeEventsUtils.createIdeTreeEvents({
      selection, treeFilter, editSession, render, onOpenFile, onChooseWorkspaceRoot, onOpenProjectMenu,
      onOpenProjectNudge, beginCreate, resolveTargetDir, collapseAllDirs, refreshLoadedDirectories,
      toggleGeneratedDirectories, cycleSortMode, toggleDir, renderedRows,
      setFocusedPath: (value) => { focusedPath = value; },
      setFocusAfterRender: (value) => { focusAfterRender = value; },
      getPendingEdit: () => pendingEdit,
      getCommittingEdit: () => committingEdit,
      setCommittingEdit: (value) => { committingEdit = value; },
      cancelEdit, commitEdit,
    });

    // Bind the panel's own persistent view host once (row 40 W3: the workbench
    // re-parents the host when the view moves, so delegation stays live with no
    // rebind and survives innerHTML swaps). Handlers self-filter (closest).
    function bindEvents() {
      const hosts = [getMountEl()].filter(Boolean);
      if (!hosts.length || boundHosts.length) {
        return;
      }
      boundHosts = hosts;
      treeBadges?.bind();
      clipboard?.bindEvents?.();
      for (const host of hosts) {
        host.addEventListener('click', handleClick);
        host.addEventListener('contextmenu', handleContextMenu);
        host.addEventListener('keydown', handleKeydown);
        host.addEventListener('focusout', handleFocusOut);
        host.addEventListener('input', handleInput);
        host.addEventListener('scroll', handleHostScroll);
      }
    }

    function dispose() {
      for (const host of boundHosts) {
        host.removeEventListener('click', handleClick);
        host.removeEventListener('contextmenu', handleContextMenu);
        host.removeEventListener('keydown', handleKeydown);
        host.removeEventListener('focusout', handleFocusOut);
        host.removeEventListener('input', handleInput);
        host.removeEventListener('scroll', handleHostScroll);
      }
      boundHosts = [];
      treeBadges?.dispose();
      treeFilter?.dispose();
      editSession.clear();
      clipboard?.dispose?.();
      contextMenu?.hide?.();
    }

    // Spring expansion is intentionally transient until a drop lands inside
    // it; the DnD owner decides when that expansion becomes persisted state.
    function expandDirForDrag(path) {
      if (getIde().expandedDirs.has(path)) return;
      expandDir(path);
      render();
    }

    function renderExplorer() {
      if (!childrenByDir.has('') && !loadingDirs.has('') && !getRootError()) {
        loadDirectory('');
      }
      render();
    }

    // Expands every ancestor of `path` (and optionally the path itself for
    // directories) so its row becomes visible, then routes the roving tabindex
    // to it. Focused reveals use focus(); focus-safe reveals only scroll the row.
    // Lazy ancestor listings load asynchronously; the remembered focusedPath
    // survives those re-renders.
    async function revealPath(path, { expandSelf = false, focus = true } = {}) {
      if (isOutsideKey(path)) return;
      const epoch = getRootEpoch();
      const segments = String(path || '').split('/').filter(Boolean);
      if (!segments.length) {
        return;
      }
      const expandCount = expandSelf ? segments.length : segments.length - 1;
      let prefix = '';
      let changed = false;
      const pendingLoads = [];
      for (const segment of segments.slice(0, expandCount)) {
        prefix = prefix ? `${prefix}/${segment}` : segment;
        const expanded = expandDir(prefix);
        changed = expanded.changed || changed;
        if (expanded.load) pendingLoads.push(expanded.load);
      }
      if (changed) {
        schedulePersist();
      }
      if (pendingLoads.length) {
        // Focus routing waits for the listings - syncRovingFocus falls back
        // (and overwrites focusedPath) when the target row isn't rendered.
        await Promise.all(pendingLoads);
      }
      if (epoch !== getRootEpoch()) return;
      focusedPath = segments.join('/');
      focusAfterRender = focus;
      const panel = getMountEl() || null;
      // Unchanged markup (nothing expanded or loaded): retarget the roving
      // tabindex on the rows already painted instead of swapping them all.
      if (render({ restorePanelFocus: focus }) === false) {
        focusAfterRender = false;
        syncRovingFocus(panel, focus);
      }
      if (!focus && panel) {
        findRow(panel, focusedPath)?.scrollIntoView?.({ block: 'nearest' });
      }
    }

    // After the workspace root changes (Choose Folder): every cached listing
    // belongs to the old root, so drop the lot and re-list from scratch.
    function refreshRoot() {
      selection.clear();
      clipboard.clear();
      bumpRootEpoch();
      treeBadges?.reset();
      treeFilter?.reset();
      childrenByDir.clear();
      loadingDirs.clear();
      refreshQueuedDirs.clear();
      truncatedDirs.clear();
      errorByDir.clear();
      clearRootState();
      editSession.clear();
      pendingEdit = null;
      committingEdit = null;
      focusedPath = '';
      ownScrollTop = 0;
      for (const host of boundHosts.length ? boundHosts : [getMountEl()]) if (host) host.scrollTop = 0;
      renderExplorer();
    }


    return {
      applyGitDecorations: render,
      bindEvents,
      cancelPendingEdit: cancelEdit,
      clipboard,
      copyEntry,
      deleteEntry,
      dispose,
      expandDirForDrag,
      getRootEpoch,
      handleExternalChanges,
      refreshDirectory,
      refreshRoot,
      resetForRoot: refreshRoot,
      renderExplorer,
      revealPath,
      moveEntry,
      schedulePersistExpansion: schedulePersist,
      selection,
      syncSelection: render,
      // Projects v2: repaint the header title after the project list changes.
      // In place when possible: a full render would detach the title button
      // while the project menu may be anchored to it.
      repaintHeader: repaintHeader,
    };
  }

  return {
    createIdeTree,
  };
});
