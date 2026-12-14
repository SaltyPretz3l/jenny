/* renderer/features/renderer-ide-tree-listing.js - Workspace IDE explorer directory listings: lazy
 * listDirectory loads, the root error/epoch state, refresh and watcher-batch reconciliation.
 * Split from renderer-ide-tree.js; the tree forwards render and selection to it. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeTreeListing = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  function createIdeTreeListing(deps) {
    const {
      getIde, getApi, selection, childrenByDir, errorByDir, loadingDirs, refreshQueuedDirs, truncatedDirs,
      treeBadges, render, renderExplorer, schedulePersist, appendClientLog, parentDirOf,
    } = deps;
    let rootError = '';
    let rootNeedsChoose = false;
    let rootEpoch = 1;

    // `deferRender`: a batch caller renders once after all its listings land.
    async function loadDirectory(dirPath, { deferRender = false } = {}) {
      const epoch = rootEpoch;
      if (loadingDirs.has(dirPath)) {
        return;
      }
      const api = getApi();
      if (typeof api?.listDirectory !== 'function') {
        rootError = jt('ide.tree.fileAccessUnavailable', 'Workspace file access is unavailable in this shell mode.');
        render();
        return;
      }
      loadingDirs.add(dirPath);
      try {
        // A child listing implies a root was listed; only the root asks first.
        if (dirPath === '' && typeof api.getRootState === 'function') {
          const rootState = await api.getRootState();
          if (epoch !== rootEpoch) return;
          if (!rootState?.workspaceRoot) {
            showRootless();
            return;
          }
        }
        const result = await api.listDirectory({
          path: dirPath,
          showGenerated: getIde().showGenerated === true,
        });
        if (epoch !== rootEpoch) return;
        childrenByDir.set(dirPath, Array.isArray(result?.entries) ? result.entries : []);
        treeBadges?.noteListedDirectory(dirPath, childrenByDir.get(dirPath));
        if (result?.truncated) {
          truncatedDirs.add(dirPath);
        } else {
          truncatedDirs.delete(dirPath);
        }
        errorByDir.delete(dirPath);
        if (dirPath === '') {
          rootError = '';
          rootNeedsChoose = false;
        }
      } catch (error) {
        if (epoch !== rootEpoch) return;
        const noRoot = String(error?.code || '') === 'CMP-WORKSPACEFS-0001'
          || String(error?.message || error || '').includes('CMP-WORKSPACEFS-0001');
        if (noRoot) {
          showRootless();
          return;
        }
        const message = jt('ide.tree.listFolderFailed', 'Could not list this folder.');
        if (dirPath === '') {
          rootError = message;
          rootNeedsChoose = noRoot;
        } else {
          // A failed re-list drops the old listing so the error row shows.
          childrenByDir.delete(dirPath);
          errorByDir.set(dirPath, message);
        }
        appendClientLog('WARN', 'ide.tree_list_failed', {
          message: String(error?.message || error || ''),
        });
      } finally {
        if (epoch === rootEpoch) {
          loadingDirs.delete(dirPath);
          if (!deferRender) render();
          if (!rootNeedsChoose && refreshQueuedDirs.delete(dirPath)) refreshDirectory(dirPath);
        }
      }
    }

    function showRootless() {
      rootNeedsChoose = true;
      rootError = jt('ide.tree.noFolderOpen', 'No folder open');
      childrenByDir.clear();
      errorByDir.clear();
      truncatedDirs.clear();
      refreshQueuedDirs.clear();
    }

    // The old listing stays painted until the new one replaces it (no
    // "Loading…" flash; loadDirectory updates the truncated flag on success).
    async function refreshDirectory(dirPath, options) {
      // A load for this dir is already in flight: queue instead of dropping.
      if (loadingDirs.has(dirPath)) { refreshQueuedDirs.add(dirPath); return; }
      errorByDir.delete(dirPath);
      await loadDirectory(dirPath, options);
    }

    // Re-lists the root and the expanded cached directories, then renders once.
    // Collapsed cached listings are dropped and re-list on their next expand,
    // so a refresh never walks lazily-loaded depth.
    async function refreshLoadedDirectories() {
      treeBadges?.invalidateIgnored();
      if (!childrenByDir.size) {
        await loadDirectory('');
        return;
      }
      const epoch = rootEpoch;
      const expandedDirs = getIde().expandedDirs;
      const dirs = [];
      for (const dir of [...childrenByDir.keys()]) {
        if (dir === '' || expandedDirs?.has(dir)) {
          dirs.push(dir);
        } else {
          childrenByDir.delete(dir);
          truncatedDirs.delete(dir);
        }
      }
      await Promise.all(dirs.map((dir) => refreshDirectory(dir, { deferRender: true })));
      if (epoch === rootEpoch) render();
    }

    // Drops cached listings + persisted expansion for a deleted/renamed dir
    // subtree so stale paths never resurrect on the next render.
    function pruneStaleDirState(path, { dropSelection = true } = {}) {
      if (dropSelection) selection.dropPath(path);
      const prefix = `${path}/`;
      for (const key of [...childrenByDir.keys()]) {
        if (key === path || key.startsWith(prefix)) {
          childrenByDir.delete(key);
        }
      }
      const ide = getIde();
      let removed = false;
      for (const dir of [...(ide.expandedDirs || [])]) {
        if (dir === path || dir.startsWith(prefix)) {
          ide.expandedDirs.delete(dir);
          removed = true;
        }
      }
      if (removed) {
        schedulePersist();
      }
    }

    // Watcher batch reconciliation: refresh every cached directory that
    // gained/lost/changed an entry, and prune state under externally deleted
    // directories. A truncated batch means "too much changed" - drop every
    // cached listing and let expanded dirs lazily re-list on render.
    async function handleExternalChanges(changes, { truncated = false } = {}) {
      treeBadges?.noteExternalChanges(changes);
      if (truncated) {
        childrenByDir.clear();
        truncatedDirs.clear();
        errorByDir.clear();
        selection.clear();
        renderExplorer();
        return;
      }
      const dirsToRefresh = new Set();
      for (const change of Array.isArray(changes) ? changes : []) {
        const relPath = String(change?.relPath || '');
        if (!relPath) {
          continue;
        }
        if (change.kind === 'deleted' && childrenByDir.has(relPath)) {
          pruneStaleDirState(relPath);
        }
        const parent = parentDirOf(relPath);
        // loadingDirs: a first listing still in flight has no cache entry yet,
        // so a batch mid-load must still see the dir as refresh-worthy
        // (refreshDirectory queues it - see UIUX-012).
        if (childrenByDir.has(parent) || loadingDirs.has(parent) || parent === '') {
          dirsToRefresh.add(parent);
        }
      }
      const epoch = rootEpoch;
      await Promise.all([...dirsToRefresh].map((dir) => refreshDirectory(dir, { deferRender: true })));
      if (epoch !== rootEpoch) return;
      for (const dir of dirsToRefresh) {
        const entries = childrenByDir.get(dir);
        if (!entries) continue;
        const presentPaths = new Set(entries.map((entry) => entry.relPath));
        for (const selectedPath of selection.getPaths()) {
          if (parentDirOf(selectedPath) === dir && !presentPaths.has(selectedPath)) {
            selection.dropPath(selectedPath);
          }
        }
      }
      render();
    }

    return {
      loadDirectory,
      refreshDirectory,
      refreshLoadedDirectories,
      pruneStaleDirState,
      handleExternalChanges,
      getRootEpoch: () => rootEpoch,
      getRootError: () => rootError,
      getRootNeedsChoose: () => rootNeedsChoose,
      bumpRootEpoch() { rootEpoch += 1; },
      clearRootState() {
        rootError = '';
        rootNeedsChoose = false;
      },
    };
  }

  return { createIdeTreeListing };
});
