/* renderer/features/renderer-ide-map-controller-watchers.js - the File Map
 * controller's change watchers: the workspace-fs and git subscriptions and the
 * visibility gate that defers their work while the map stage is hidden (marked
 * dirty; one catch-up pass when it is shown). Split out of
 * renderer-ide-map-controller.js (row 236 W3.4).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeMapControllerWatchers = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const RESCAN_DEBOUNCE_MS = 400;

  // env: timers, windowRef, subscribeGitChange (or null), isDisposed(),
  // acceptFsChange(payload) -> boolean (classifies the invalidation and notes the mutation),
  // applyGitDecorations(), refreshScan(), refreshActivity().
  function createMapWatchers(env) {
    const {
      timers, windowRef, subscribeGitChange, isDisposed, acceptFsChange, applyGitDecorations, refreshScan, refreshActivity,
    } = env;
    let unsubscribeWorkspaceFs = null;
    let unsubscribeGit = null;
    let rescanDebounceId = null;
    // Visibility gating: watcher/git work arriving while hidden is deferred.
    let mapVisible = false;
    let rescanWhileHidden = false;
    let gitWhileHidden = false;

    function subscribeGitDecorations() {
      if (unsubscribeGit || typeof subscribeGitChange !== 'function') {
        return;
      }
      unsubscribeGit = subscribeGitChange(() => {
        if (!mapVisible) {
          gitWhileHidden = true;
          return;
        }
        applyGitDecorations();
      }) || null;
    }

    function subscribeWorkspaceFsChange() {
      if (unsubscribeWorkspaceFs) {
        return;
      }
      const api = (windowRef && windowRef.jennyShell && windowRef.jennyShell.workspaceFs) || null;
      if (!api || typeof api.onChange !== 'function') {
        return;
      }
      unsubscribeWorkspaceFs = api.onChange((payload) => {
        if (!acceptFsChange(payload)) return;
        scheduleDebouncedRescan();
      }) || null;
    }

    function scheduleDebouncedRescan() {
      if (isDisposed()) return;
      if (rescanDebounceId != null) {
        timers.clearTimeout(rescanDebounceId);
        rescanDebounceId = null;
      }
      if (!mapVisible) {
        rescanWhileHidden = true;
        return;
      }
      rescanDebounceId = timers.setTimeout(() => {
        rescanDebounceId = null;
        if (!mapVisible) {
          rescanWhileHidden = true;
          return;
        }
        refreshScan();
      }, RESCAN_DEBOUNCE_MS);
    }

    // One catch-up pass for work deferred while the map was hidden.
    function catchUpAfterHidden() {
      if (rescanWhileHidden) {
        rescanWhileHidden = false;
        refreshScan();
      }
      if (gitWhileHidden) {
        gitWhileHidden = false;
        applyGitDecorations();
      }
      refreshActivity();
    }

    // Cancels the pending rescan, drops both subscriptions and forgets deferred
    // work (moot after a teardown). Visibility is the shell's and survives.
    function stop() {
      if (rescanDebounceId != null) {
        timers.clearTimeout(rescanDebounceId);
        rescanDebounceId = null;
      }
      for (const unsubscribe of [unsubscribeWorkspaceFs, unsubscribeGit]) {
        if (unsubscribe) {
          try { unsubscribe(); } catch (_error) { /* already gone */ }
        }
      }
      unsubscribeWorkspaceFs = null;
      unsubscribeGit = null;
      rescanWhileHidden = false;
      gitWhileHidden = false;
    }

    return {
      isVisible: () => mapVisible,
      setVisible(visible) { mapVisible = visible; },
      start() {
        subscribeWorkspaceFsChange();
        subscribeGitDecorations();
      },
      catchUp: catchUpAfterHidden,
      stop,
    };
  }

  return { createMapWatchers };
});
