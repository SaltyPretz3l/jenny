/* renderer/features/renderer-ide-welcome.js
 *
 * Welcome / Start surface for the empty editor state (#ideEmptyState). Owns the
 * empty-state copy, "Choose Folder" action, recent-files list, and keyboard
 * cheat-sheet.
 *
 * Recent files are a bounded, in-session MRU seeded from the hydrated open-tabs
 * snapshot and updated as files open. The cheat-sheet shares
 * renderer-ide-shortcuts so it never drifts from the "?" overlay.
 *
 * All buttons render through the inventory action-button primitive (no raw
 * button tags); the cheat-sheet markup is sanitized HTML built by
 * renderer-ide-shortcuts. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../shared/async-fence'));
    return;
  }
  root.rendererIdeWelcome = factory(root.rendererAsyncFence);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (asyncFence) {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const RECENT_LIMIT = 8;
  const COPY_HAS_ROOT =
    jt('ide.welcome.openFilePrompt', 'Open a file from the explorer to start editing, search across the workspace, or review Jenny’s changes.');
  // Projects v2: the Workspace folder is the project, so the empty state says so.
  const COPY_NO_ROOT = jt('ide.welcome.pickFolderPrompt', 'Pick a folder and Jenny makes it a project: file tools work inside it and new chats start there.');
  const COPY_NO_BRIDGE = jt('ide.welcome.fileAccessUnavailable', 'Workspace file access is unavailable in this shell mode.');

  const defaultEscape = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  function basename(path) {
    const str = String(path || '');
    const slash = str.lastIndexOf('/');
    return slash === -1 ? str : str.slice(slash + 1);
  }

  function dirname(path) {
    const str = String(path || '');
    const slash = str.lastIndexOf('/');
    return slash === -1 ? '' : str.slice(0, slash);
  }

  function createIdeWelcome(deps) {
    const options = deps || {};
    const getDom = typeof options.getDom === 'function' ? options.getDom : () => ({});
    const escapeHtml = typeof options.escapeHtml === 'function' ? options.escapeHtml : defaultEscape;
    const actionButton = typeof options.actionButton === 'function' ? options.actionButton : null;
    // Returns the workspaceFs bridge API (or null in restricted shell modes) so
    // the no-bridge / no-root / has-root copy matches the prior controller code.
    const getFsApi = typeof options.getFsApi === 'function' ? options.getFsApi : () => null;
    const buildShortcutsHtml = typeof options.buildShortcutsHtml === 'function'
      ? options.buildShortcutsHtml
      : () => '';
    const onOpenFile = typeof options.onOpenFile === 'function' ? options.onOpenFile : () => {};
    const onChooseFolder = typeof options.onChooseFolder === 'function' ? options.onChooseFolder : () => {};
    // Projects v2 (both optional): cached project rows for "Your projects" and
    // the lazily loaded switcher behind "Switch project…" / a project row.
    const getProjects = typeof options.getProjects === 'function' ? options.getProjects : () => [];
    const getProjectSwitcher = typeof options.getProjectSwitcher === 'function' ? options.getProjectSwitcher : null;
    let switcherLoadKicked = false;
    const disposalFence = asyncFence.createDisposalFence();
    const renderGate = asyncFence.createGenerationGate();

    const recent = [];
    let bound = false;

    function noteOpened(path) {
      const normalized = String(path || '');
      // An outside-Workspace document (row 137) never becomes a "recent file" of this Workspace.
      if (!normalized.trim() || normalized.startsWith('outside://')) {
        return;
      }
      const existing = recent.indexOf(normalized);
      if (existing !== -1) {
        recent.splice(existing, 1);
      }
      recent.unshift(normalized);
      if (recent.length > RECENT_LIMIT) {
        recent.length = RECENT_LIMIT;
      }
    }

    // Seed in reverse so the first path ends up most-recent (front of the MRU).
    function seedRecent(paths) {
      if (!Array.isArray(paths)) {
        return;
      }
      for (let i = paths.length - 1; i >= 0; i -= 1) {
        noteOpened(paths[i]);
      }
    }

    // A workspace root change: the old root's paths mean nothing in the new one.
    function clearRecent() {
      recent.length = 0;
    }

    function drop(path) {
      const index = recent.indexOf(String(path || ''));
      if (index !== -1) {
        recent.splice(index, 1);
      }
    }

    // The "Choose Folder" button only renders while no workspace root is
    // configured; it shares the chooser dialog with the explorer tree. Behavior
    // mirrors the controller's prior renderEmptyStateAction verbatim so the
    // a11y contract (data-ide-choose-root + hidden toggle) is preserved.
    function renderAction(showChoose) {
      const container = getDom().ideEmptyStateAction || null;
      if (!container) {
        return;
      }
      const markup = showChoose && actionButton
        ? actionButton({
          label: jt('ide.welcome.chooseAFolder', 'Choose a folder…'),
          variant: 'primary',
          dataset: { 'ide-choose-root': '1' },
        })
        : '';
      if (container.innerHTML !== markup) {
        container.innerHTML = markup;
      }
      container.classList.toggle('hidden', !markup);
    }

    // One titled list section (recent files, your projects).
    function section(heading, rows) {
      return '<section class="ide-welcome-section">'
        + '<h3 class="ide-welcome-heading">' + escapeHtml(heading) + '</h3>'
        + '<div class="ide-welcome-recent-list">' + rows + '</div>'
        + '</section>';
    }

    function buildRecentHtml() {
      if (!recent.length || !actionButton) {
        return '';
      }
      const rows = recent
        .map((path) => {
          const dir = dirname(path);
          const name = basename(path);
          return actionButton({
            plain: true,
            className: 'ide-welcome-recent-item',
            dataset: { 'ide-welcome-file': path },
            title: path,
            trustedHtml: '<span class="ide-welcome-recent-name">' + escapeHtml(name) + '</span>'
              + (dir ? '<span class="ide-welcome-recent-dir">' + escapeHtml(dir) + '</span>' : ''),
          });
        })
        .join('');
      return section(jt('ide.welcome.recentFiles', 'Recent files'), rows);
    }

    // Progressive disclosure (GUI finding 2026-07-20): the full four-section
    // catalog pushed the only actionable control below the fold and diluted
    // the primary next step. Collapsed <details> keeps it one keypress away;
    // the `?` overlay still shows the identical catalog expanded.
    function buildShortcutsSection() {
      const body = buildShortcutsHtml();
      if (!body) {
        return '';
      }
      return '<details class="ide-welcome-section ide-welcome-shortcuts inv-disclosure">'
        + '<summary class="ide-welcome-heading">' + escapeHtml(jt('ide.welcome.keyboardShortcuts', 'Keyboard shortcuts')) + '</summary>'
        + '<div class="ide-welcome-shortcuts-body">' + body + '</div>'
        + '</details>';
    }

    // When a root is configured the primary #ideEmptyStateAction button is
    // hidden (its slot is the no-root call-to-action), so the welcome surface
    // carries a secondary affordance: "Switch project…" (the shared project
    // menu) when a switcher is wired, else "Open a different folder…".
    function buildSwitchFolderHtml(hasRoot) {
      if (!hasRoot || !actionButton) {
        return '';
      }
      return '<div class="ide-welcome-actions">'
        + (getProjectSwitcher
          ? actionButton({
            label: jt('ide.welcome.switchProject', 'Switch project…'),
            variant: 'ghost',
            size: 'sm',
            ariaHaspopup: 'menu',
            dataset: { 'ide-welcome-project-menu': '1' },
          })
          : actionButton({
            label: jt('ide.welcome.openDifferentFolder', 'Open a different folder…'),
            variant: 'ghost',
            size: 'sm',
            dataset: { 'ide-welcome-choose-root': '1' },
          }))
        + '</div>';
    }

    // No folder open: existing projects are one click away, so "switch" never
    // needs the dialog. Rows share the recent-files row styling and keep the
    // switcher's one order (current first, most recently used, D18). A
    // missing folder reads "Locate…" in the danger text; its row locates it.
    function buildProjectsHtml(hasRoot) {
      if (hasRoot || !actionButton || !getProjectSwitcher) {
        return '';
      }
      const projects = (getProjects() || []).filter((project) => project && project.rootPath && project.id !== 'project_general');
      if (!projects.length) {
        return '';
      }
      const rows = projects.map((project) => actionButton({
        plain: true,
        className: 'ide-welcome-recent-item',
        dataset: project.folderMissing
          ? { 'ide-welcome-project': project.id, 'ide-welcome-project-missing': '1' }
          : { 'ide-welcome-project': project.id },
        title: project.rootPath,
        trustedHtml: '<span class="ide-welcome-recent-name">' + escapeHtml(project.name) + '</span>'
          + (project.folderMissing
            ? '<span class="ide-welcome-recent-dir project-menu-detail--danger">' + escapeHtml(jt('projects.menu.locate', 'Locate…')) + '</span>'
            : '<span class="ide-welcome-recent-dir">' + escapeHtml(project.rootPath) + '</span>'),
      })).join('');
      return section(jt('ide.welcome.yourProjects', 'Your projects'), rows);
    }

    function kickSwitcherLoad() {
      if (switcherLoadKicked || !getProjectSwitcher) return;
      switcherLoadKicked = true;
      Promise.resolve(getProjectSwitcher()).then((switcher) => {
        if (!switcher || disposalFence.isDisposed()) return;
        return Promise.resolve(switcher.refresh()).then(() => { if (!disposalFence.isDisposed()) render(); });
      }).catch(() => {});
    }

    function ensureExtra() {
      const host = getDom().ideEmptyState || null;
      if (!host || typeof host.querySelector !== 'function') {
        return null;
      }
      let extra = host.querySelector('[data-ide-welcome-extra]');
      if (!extra) {
        const docRef = host.ownerDocument || (typeof document !== 'undefined' ? document : null);
        if (!docRef) {
          return null;
        }
        extra = docRef.createElement('div');
        extra.className = 'ide-welcome';
        extra.setAttribute('data-ide-welcome-extra', '1');
        host.appendChild(extra);
      }
      return extra;
    }

    async function render(options = {}) {
      if (disposalFence.isDisposed()) return;
      renderGate.bump();
      const token = renderGate.capture();
      const dom = getDom();
      const hasRootOverride = typeof options.hasRoot === 'boolean';
      let hasRoot = options.hasRoot === true;
      const api = getFsApi();
      if (hasRootOverride) {
        if (dom.ideEmptyStateCopy) {
          dom.ideEmptyStateCopy.textContent = hasRoot ? COPY_HAS_ROOT : COPY_NO_ROOT;
        }
        renderAction(!hasRoot);
      } else if (!api || typeof api.getRootState !== 'function') {
        if (dom.ideEmptyStateCopy) {
          dom.ideEmptyStateCopy.textContent = COPY_NO_BRIDGE;
        }
        renderAction(false);
      } else {
        try {
          const rootState = await api.getRootState();
          if (disposalFence.isDisposed() || !renderGate.isCurrent(token)) return;
          hasRoot = Boolean(rootState && rootState.workspaceRoot);
          if (dom.ideEmptyStateCopy) {
            dom.ideEmptyStateCopy.textContent = hasRoot ? COPY_HAS_ROOT : COPY_NO_ROOT;
          }
          renderAction(!hasRoot);
        } catch (_error) {
          /* keep the static copy + last action state */
        }
      }
      if (disposalFence.isDisposed() || !renderGate.isCurrent(token)) return;
      const extra = ensureExtra();
      if (extra) {
        // Order: recent files, then the actionable "open a folder" CTA, then
        // the collapsed shortcut catalog — the primary action stays above the
        // fold (GUI finding 2026-07-20).
        const markup = buildRecentHtml() + buildSwitchFolderHtml(hasRoot) + buildProjectsHtml(hasRoot) + buildShortcutsSection();
        if (extra.__jennyWelcomeMarkup !== markup) {
          extra.innerHTML = markup;
          extra.__jennyWelcomeMarkup = markup;
        }
      }
      if (!hasRoot) kickSwitcherLoad();
    }

    function withSwitcher(fn) {
      if (!getProjectSwitcher) return;
      Promise.resolve(getProjectSwitcher()).then((switcher) => { if (switcher && !disposalFence.isDisposed()) return fn(switcher); }).catch(() => {});
    }

    function handleClick(event) {
      const target = event.target;
      if (!target || typeof target.closest !== 'function') {
        return;
      }
      if (target.closest('[data-ide-choose-root]') || target.closest('[data-ide-welcome-choose-root]')) {
        event.preventDefault();
        onChooseFolder();
        return;
      }
      const menuEl = target.closest('[data-ide-welcome-project-menu]');
      if (menuEl) {
        event.preventDefault();
        withSwitcher((switcher) => switcher.openSwitcher(menuEl));
        return;
      }
      const projectEl = target.closest('[data-ide-welcome-project]');
      if (projectEl) {
        event.preventDefault();
        const projectId = projectEl.getAttribute('data-ide-welcome-project') || '';
        const missing = projectEl.hasAttribute('data-ide-welcome-project-missing');
        withSwitcher((switcher) => (missing && typeof switcher.locateProjectFolder === 'function'
          ? switcher.locateProjectFolder(projectId, { openAfter: true })
          : switcher.switchToProject(projectId)));
        return;
      }
      const fileEl = target.closest('[data-ide-welcome-file]');
      if (fileEl) {
        event.preventDefault();
        onOpenFile(fileEl.getAttribute('data-ide-welcome-file') || '');
      }
    }

    function bindEvents() {
      if (bound) {
        return;
      }
      const host = getDom().ideEmptyState || null;
      if (!host) {
        return;
      }
      bound = true;
      host.addEventListener('click', handleClick);
      const view = host.ownerDocument?.defaultView || null;
      if (getProjectSwitcher && view && typeof view.addEventListener === 'function') {
        projectsChangedView = view;
        view.addEventListener('jenny:projects-changed', handleProjectsChanged);
      }
    }

    function handleProjectsChanged() {
      if (!disposalFence.isDisposed()) render();
    }
    let projectsChangedView = null;

    function dispose() {
      renderGate.bump();
      disposalFence.dispose();
      if (bound) {
        getDom().ideEmptyState?.removeEventListener('click', handleClick);
      }
      projectsChangedView?.removeEventListener?.('jenny:projects-changed', handleProjectsChanged);
      projectsChangedView = null;
      bound = false;
      clearRecent();
    }

    return {
      render,
      bindEvents,
      dispose,
      noteOpened,
      seedRecent,
      clearRecent,
      drop,
    };
  }

  // Shared by the welcome surface and explorer no-root row. The injected API is
  // the shell transaction facade; it owns preflight, commit, and all refreshes.
  function createChooseWorkspaceRoot(deps) {
    const options = deps || {};
    const getWorkspaceRootApi = typeof options.getWorkspaceRootApi === 'function'
      ? options.getWorkspaceRootApi
      : () => null;
    const showShellErrorToast = typeof options.showShellErrorToast === 'function'
      ? options.showShellErrorToast
      : () => {};
    const toErrorMessage = typeof options.toErrorMessage === 'function'
      ? options.toErrorMessage
      : (error, fallback) => String(error?.message || error || fallback || '');
    const appendClientLog = typeof options.appendClientLog === 'function'
      ? options.appendClientLog
      : () => {};
    return async function chooseWorkspaceRoot() {
      const api = getWorkspaceRootApi();
      if (typeof api?.choose !== 'function') {
        showShellErrorToast(jt('ide.welcome.selectionUnavailable', 'Workspace folder selection is unavailable in this shell mode.'), {
          title: jt('ide.welcome.workspaceTitle', 'Workspace'),
          dedupeKey: 'ide:root:no-bridge',
        });
        return false;
      }
      let result;
      try {
        result = await api.choose();
      } catch (error) {
        showShellErrorToast(toErrorMessage(error, jt('ide.welcome.chooseFolderFailed', 'Could not choose a workspace folder.')), {
          title: jt('ide.welcome.workspaceTitle', 'Workspace'),
          dedupeKey: 'ide:root:choose',
        });
        appendClientLog('WARN', 'ide.choose_root_failed', {
          message: String(error?.message || error || ''),
        });
        return false;
      }
      if (result?.blocked === true) {
        // The shared service normally owns this feedback. Keep the return value
        // truthful for restricted/test shells without duplicating a toast.
        return false;
      }
      return result?.committed === true;
    };
  }

  return { createIdeWelcome, createChooseWorkspaceRoot };
});
