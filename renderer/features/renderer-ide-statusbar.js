/* renderer/features/renderer-ide-statusbar.js - Workspace IDE editor chrome:
 * the bottom status bar (Ln/Col + selection count -> go-to-line, word-wrap
 * toggle, indentation, encoding, EOL and language pickers, dirty dot) and the breadcrumbs strip
 * above the editor (ancestor folder segments reveal in the explorer). Pure
 * render-from-callbacks module; the controller owns when to refresh. Row 224 A4 adds the
 * project-environment item after the branch (its words and card live in
 * renderer-ide-environment.js; the controller attaches it with attachEnvironment). Row 224
 * B5 adds the target item right after it ("Target: <name>", one list; its words and the
 * picker live in renderer-ide-targets.js, attached with attachTargets). Row 224 C2 adds the
 * language-server item right before the language name (its words, menu and question live in
 * renderer-ide-lsp-status.js, attached with attachLsp). Row 224 D4 puts the location item
 * ("This PC" or the dev container) first of all (renderer-ide-location.js, attachLocation). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeStatusBar = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  function noop() {}

  // Branch glyph copied from renderer-dashboard-widgets-git.js (CSP-safe inline
  // SVG, currentColor) and sized down for the statusbar chip.
  const BRANCH_ICON = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="4.5" cy="4" r="1.6"></circle><circle cx="4.5" cy="12" r="1.6"></circle><circle cx="11.5" cy="4.5" r="1.6"></circle><path d="M4.5 5.6v4.8"></path><path d="M11.5 6.1v1a3 3 0 0 1-3 3H6"></path></svg>';

  // Problems badge glyphs (same set the Problems panel uses; inline SVG keeps
  // them CSP-safe, currentColor tinted per data-diag-severity).
  const ERROR_ICON = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="6"></circle><path d="M10 6 6 10M6 6l4 4"></path></svg>';
  const WARNING_ICON = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.5 14 13H2L8 2.5Z"></path><path d="M8 6.4v3"></path><path d="M8 11.2v.1"></path></svg>';

  // Bottom-panel toggle glyph: a framed editor with a divider near the bottom
  // edge (the panel). Inline SVG keeps it CSP-safe and currentColor-tinted.
  const PANEL_ICON = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1"></rect><path d="M2 10h12"></path></svg>';

  // Run "Running…" indicator glyph: a play triangle in a ring (inline SVG,
  // CSP-safe, currentColor).
  const RUN_ICON = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"></circle><path d="M6.6 5.4 11 8l-4.4 2.6Z" fill="currentColor"></path></svg>';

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

  // What a bar that does not fit sheds, whole, least important first: an item's action, or 'note' for the
  // minimap note. The unsaved dot and the panel toggle always stay.
  const SHED_ORDER = ['note', 'encoding', 'eol', 'indentation', 'toggle-wrap', 'language', 'lsp', 'environment',
    'targets', 'location', 'setup', 'toggle-follow', 'go-to-line', 'switch-branch', 'open-run', 'debug', 'open-problems'];

  function fitStatusBar(bar) {
    const items = Array.from(bar.children);
    items.forEach((item) => { item.hidden = false; });
    if (!(bar.clientWidth > 0)) return; // not on screen: the observer fits it when it is
    for (const name of SHED_ORDER) {
      if (bar.scrollWidth <= bar.clientWidth) return;
      const item = items.find((el) => (el.dataset.ideStatusAction || el.dataset.ideStatusNote) === name);
      if (item) item.hidden = true;
    }
  }

  // Outside-Workspace documents (row 137): the folder crumbs come from the real path's folder.
  const outsideDocs = () => globalThis.rendererIdeOutsideFiles || (typeof require === 'function' ? require('./renderer-ide-outside-files') : null);

  const wrapRules = () => globalThis.rendererIdeStateNormalizers || require('./renderer-ide-state-normalizers');

  function createIdeStatusBar(deps) {
    const getDom = typeof deps?.getDom === 'function' ? deps.getDom : () => ({});
    const getIde = typeof deps?.getIde === 'function' ? deps.getIde : () => ({});
    const escapeHtml = typeof deps?.escapeHtml === 'function'
      ? deps.escapeHtml
      : (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
    const callbacks = deps?.callbacks || {};
    const {
      getCursorInfo = () => null,
      getStatusPath = () => '',
      getActiveLanguageId = () => '',
      getWrapLanguageId = getActiveLanguageId,
      getBranch = () => '',
      getDirtyCount = () => 0,
      getProblemCounts = () => null,
      getBottomPanelOpen = () => false,
      getRunning = () => false,
      getEol = () => 'lf',
      getTabSize = () => 2,
      getIndentInfo = () => null,
      getEncodingInfo = () => null,
      isDirty = () => false,
      isDiffTab = () => false,
      getDocumentKind = () => 'file',
      isLargeFile = () => false,
      onGoToLine = noop,
      onToggleWordWrap = noop,
      onPickTabSize = noop,
      onPickIndentation = null,
      onPickLanguage = noop,
      onPickEncoding = noop,
      onPickEol = noop,
      onSwitchBranch = noop,
      onOpenProblems = noop,
      onToggleBottomPanel = noop,
      onOpenRun = noop,
      getFollowJenny = () => null,
      onToggleFollowJenny = noop,
      getEnvironment = () => null,
      onOpenEnvironment = noop,
    } = callbacks;
    const actionButton = resolveModule('inventoryActionButton', '../inventory/action-button');

    let boundStatusBar = null;
    let watchedBar = null;
    let barObserver = null;
    // The project-environment item: { getStatus() -> view | null, onOpen(anchor) }.
    let environmentSource = { getStatus: getEnvironment, onOpen: onOpenEnvironment };
    // The target item: { getStatus() -> { text, tone, title, disabled } | null, onOpen(anchor) }.
    let targetsSource = { getStatus: () => null, onOpen: noop };
    // The language-server item: same shape; null while the active file has no server language.
    let lspSource = { getStatus: () => null, onOpen: noop };
    // Row 224 D4: where the project's processes run: { getStatus() -> { tone, text, title } | null, onOpen(anchor) }.
    let locationSource = { getStatus: () => null, onOpen: noop };
    // The "Setup: n missing" item (tools the project can use that are not on this PC): { getStatus() -> { text, title } | null, onOpen(anchor), dispose() }.
    let setupSource = { getStatus: () => null, onOpen: noop };
    // Row 224 C6: "Paused at <file>:<line>" while a debug session is paused: { text, title } | null.
    let debugSource = { getStatus: () => null, onOpen: noop };

    // A status dot and text; a switched-off feature stays visible, greyed, with its reason as the title.
    function buildEnvironmentSegment(view) {
      if (!view || typeof actionButton !== 'function') {
        return '';
      }
      return actionButton({
        plain: true,
        className: `ide-statusbar-item ide-statusbar-action ide-statusbar-env${view.disabled ? ' ide-statusbar-env--off' : ''}`,
        title: view.title,
        // Switched off, the item still opens its card; the reason is read out with it.
        ariaDescription: (view.disabled && view.title) || '',
        ariaHaspopup: 'dialog',
        trustedHtml: `<span class="status-dot status-dot--${escapeHtml(view.tone)}" aria-hidden="true"></span>`
          + `<span class="ide-statusbar-env-text">${escapeHtml(view.text)}</span>`,
        dataset: { 'ide-status-action': 'environment' },
      });
    }

    // Same shape as the environment item. Switched off, it stays and opens the list, which
    // says why; the reason is read out with the item.
    function buildTargetsSegment(view) {
      if (!view || typeof actionButton !== 'function') {
        return '';
      }
      const description = view.disabled ? String(view.title || '') : '';
      return actionButton({
        plain: true,
        className: `ide-statusbar-item ide-statusbar-action ide-statusbar-target${view.disabled ? ' ide-statusbar-target--off' : ''}`,
        title: view.title,
        ariaDescription: description,
        ariaHaspopup: 'dialog',
        trustedHtml: `<span class="status-dot status-dot--${escapeHtml(view.tone)}" aria-hidden="true"></span>`
          + `<span class="ide-statusbar-target-text">${escapeHtml(view.text)}</span>`,
        dataset: { 'ide-status-action': 'targets' },
      });
    }

    // The language-server item. Switched off, it stays, greyed, and its title says why.
    function buildLspSegment(view) {
      if (!view || typeof actionButton !== 'function') {
        return '';
      }
      return actionButton({
        plain: true,
        className: `ide-statusbar-item ide-statusbar-action ide-statusbar-lsp${view.disabled ? ' ide-statusbar-lsp--off' : ''}`,
        title: view.title,
        ariaDescription: (view.disabled && view.title) || '',
        ariaHaspopup: 'dialog',
        trustedHtml: `<span class="status-dot status-dot--${escapeHtml(view.tone)}" aria-hidden="true"></span>`
          + `<span class="ide-statusbar-lsp-text">${escapeHtml(view.text)}</span>`,
        dataset: { 'ide-status-action': 'lsp' },
      });
    }

    // "This PC", or a dot and the container's name: the first item of the bar. No dot while it is not open.
    function buildLocationSegment(view) {
      if (!view || typeof actionButton !== 'function') {
        return '';
      }
      return actionButton({
        plain: true,
        className: 'ide-statusbar-item ide-statusbar-action ide-statusbar-location',
        title: view.title,
        ariaHaspopup: 'menu',
        trustedHtml: (view.tone ? `<span class="status-dot status-dot--${escapeHtml(view.tone)}" aria-hidden="true"></span>` : '')
          + `<span class="ide-statusbar-location-text">${escapeHtml(view.text)}</span>`,
        dataset: { 'ide-status-action': 'location' },
      });
    }

    function buildSetupSegment(view) {
      if (!view || typeof actionButton !== 'function') return '';
      return actionButton({
        plain: true,
        className: 'ide-statusbar-item ide-statusbar-action ide-statusbar-setup',
        title: view.title,
        trustedHtml: `<span class="status-dot status-dot--warn" aria-hidden="true"></span><span class="ide-statusbar-setup-text">${escapeHtml(view.text)}</span>`,
        dataset: { 'ide-status-action': 'setup' },
      });
    }

    function buildDebugSegment(view) {
      if (!view || typeof actionButton !== 'function') return '';
      return actionButton({
        plain: true,
        className: 'ide-statusbar-item ide-statusbar-action ide-statusbar-debug',
        title: view.title,
        trustedHtml: `<span class="status-dot status-dot--warn" aria-hidden="true"></span><span class="ide-statusbar-debug-text">${escapeHtml(view.text)}</span>`,
        dataset: { 'ide-status-action': 'debug' },
      });
    }

    function buildStatusMarkup(path) {
      if (typeof actionButton !== 'function') {
        return '';
      }
      const ide = getIde();
      const cursor = getCursorInfo() || { lineNumber: 1, column: 1, selectedChars: 0 };
      const selectionSuffix = cursor.selectedChars > 0
        ? jt('ide.statusbar.selectedCountSuffix', ' ({count} selected)', { count: cursor.selectedChars })
        : '';
      const language = getActiveLanguageId() || 'plaintext';
      const eol = getEol(path) === 'crlf' ? 'CRLF' : 'LF';
      const indent = getIndentInfo(path) || { insertSpaces: true, tabSize: Number(getTabSize()) || 2 };
      const indentSize = Number(indent.tabSize) || 2;
      const indentLabel = indent.insertSpaces === false ? jt('ide.statusbar.tabSize', 'Tab Size: {n}', { n: indentSize }) : jt('ide.statusbar.spaces', 'Spaces: {size}', { size: indentSize });
      const encodingLabel = (getEncodingInfo(path) || {}).bom === true ? jt('ide.statusbar.encodingUtf8Bom', 'UTF-8 with BOM') : jt('ide.statusbar.encodingUtf8', 'UTF-8');
      const wrapLabel = wrapRules().effectiveWordWrap(ide.wordWrap, getWrapLanguageId()) === 'on' ? 'Wrap: On' : 'Wrap: Off';
      const dirty = isDirty(path);
      // Left-most: the git branch + live dirty count (●N). Clickable - opens the
      // branch switcher (Quick-pick of local branches + create / guarded switch).
      // Hidden outside a repo.
      const branch = String(getBranch() || '').trim();
      const dirtyCount = Number(getDirtyCount()) || 0;
      const countMarkup = dirtyCount > 0 ? `<span class="ide-statusbar-branch-count">${escapeHtml(`●${dirtyCount}`)}</span>` : '';
      const branchTitle = dirtyCount > 0
        ? jtn('ide.statusbar.gitDirtyBranch', dirtyCount, { branch, count: dirtyCount }, 'Git: {branch} — {count} change (switch branch)', 'Git: {branch} — {count} changes (switch branch)')
        : jt('ide.statusbar.gitBranch', 'Git branch: {branch} (switch branch)', { branch });
      const branchSegment = branch
        ? actionButton({
          plain: true,
          className: 'ide-statusbar-item ide-statusbar-action ide-statusbar-branch',
          title: branchTitle,
          ariaLabel: branchTitle,
          trustedHtml: `${BRANCH_ICON}<span class="ide-statusbar-branch-name">${escapeHtml(branch)}</span>${countMarkup}`,
          dataset: { 'ide-status-action': 'switch-branch' },
        })
        : '';
      // Error/warning counts (open files only) - clicking opens the Problems
      // panel. Shown only when there is at least one error or warning; kept
      // AFTER the branch so the branch stays the left-most segment.
      const problems = getProblemCounts() || null;
      const problemErrors = Number(problems && problems.error) || 0;
      const problemWarnings = Number(problems && problems.warning) || 0;
      const problemsTitle = problemErrors === 1 ? (problemWarnings === 1 ? jt('ide.statusbar.oneErrorOneWarning', '{errorCount} error, {warningCount} warning (open Problems)', { errorCount: problemErrors, warningCount: problemWarnings }) : jt('ide.statusbar.oneErrorWarnings', '{errorCount} error, {warningCount} warnings (open Problems)', { errorCount: problemErrors, warningCount: problemWarnings })) : (problemWarnings === 1 ? jt('ide.statusbar.errorsOneWarning', '{errorCount} errors, {warningCount} warning (open Problems)', { errorCount: problemErrors, warningCount: problemWarnings }) : jt('ide.statusbar.errorsWarnings', '{errorCount} errors, {warningCount} warnings (open Problems)', { errorCount: problemErrors, warningCount: problemWarnings }));
      const problemsSegment = problemErrors + problemWarnings > 0
        ? actionButton({
          plain: true,
          className: 'ide-statusbar-item ide-statusbar-action ide-statusbar-problems',
          title: problemsTitle,
          ariaLabel: problemsTitle,
          trustedHtml: `<span class="ide-statusbar-problems-part" data-diag-severity="error">${ERROR_ICON}${escapeHtml(String(problemErrors))}</span>`
            + `<span class="ide-statusbar-problems-part" data-diag-severity="warning">${WARNING_ICON}${escapeHtml(String(problemWarnings))}</span>`,
          dataset: { 'ide-status-action': 'open-problems' },
        })
        : '';
      // Run indicator: shown only while a task launched from "Run this file" /
      // "Run npm script…" is in flight. A non-interactive label span carries the
      // glyph + "Running…" and opens the Run view; the Run panel's own Stop is
      // the only Stop for the task.
      const runTitle = jt('ide.statusbar.showRunningTask', 'Show the running task');
      const runSegment = getRunning() === true
        ? actionButton({
          plain: true,
          className: 'ide-statusbar-item ide-statusbar-action ide-statusbar-run',
          title: runTitle,
          ariaLabel: runTitle,
          trustedHtml: `${RUN_ICON}<span class="ide-statusbar-run-label">${escapeHtml(jt('ide.statusbar.running', 'Running…'))}</span>`,
          dataset: { 'ide-status-action': 'open-run' },
        })
        : '';
      const minimapOverrideSegment = ide.minimap !== false && isLargeFile(path)
        ? '<span class="ide-statusbar-item ide-statusbar-effective-note" data-ide-status-note="note" '
          + 'title="' + escapeHtml(jt('ide.statusbar.minimapDisabledTitle', 'Minimap is disabled for this large file to protect editor performance')) + '">'
          + escapeHtml(jt('ide.statusbar.minimapDisabled', 'Minimap: Off (large file)')) + '</span>'
        : '';
      // Follow Jenny (row 121): shown while the feature is on; pressed while it follows.
      const following = getFollowJenny();
      const followSegment = typeof following === 'boolean'
        ? actionButton({
          plain: true,
          className: `ide-statusbar-item ide-statusbar-action${following ? ' ide-statusbar-action--active' : ''}`,
          title: jt('ide.follow.switchTitle', 'Open the file Jenny is writing and show it arriving'),
          ariaPressed: following,
          label: jt('ide.follow.switch', 'Follow Jenny'),
          dataset: { 'ide-status-action': 'toggle-follow' },
        })
        : '';
      return buildLocationSegment(locationSource.getStatus())
        + buildSetupSegment(setupSource.getStatus())
        + branchSegment
        + buildEnvironmentSegment(environmentSource.getStatus())
        + buildTargetsSegment(targetsSource.getStatus())
        + buildDebugSegment(debugSource.getStatus())
        + followSegment
        + problemsSegment
        + runSegment
        + minimapOverrideSegment
        + actionButton({
        plain: true,
        className: 'ide-statusbar-item ide-statusbar-action',
        title: jt('ide.statusbar.goToLineColumn', 'Go to Line/Column (Ctrl+G)'),
        trustedHtml: escapeHtml(jt('ide.statusbar.lineColumn', 'Ln {line}, Col {column}{selection}', { line: cursor.lineNumber, column: cursor.column, selection: selectionSuffix })),
        dataset: { 'ide-status-action': 'go-to-line' },
      })
        + '<span class="ide-statusbar-spacer"></span>'
        + (dirty ? '<span class="ide-statusbar-item ide-statusbar-dirty" title="' + escapeHtml(jt('ide.statusbar.unsavedChanges', 'Unsaved changes')) + '">●</span>' : '')
        + actionButton({
          plain: true,
          className: 'ide-statusbar-item ide-statusbar-action',
          title: jt('ide.statusbar.toggleWordWrap', 'Toggle Word Wrap (Alt+Z)'),
          trustedHtml: escapeHtml(wrapLabel),
          dataset: { 'ide-status-action': 'toggle-wrap' },
        })
        + actionButton({
          plain: true,
          className: 'ide-statusbar-item ide-statusbar-action',
          title: jt('ide.statusbar.selectIndentation', 'Select indentation'),
          ariaHaspopup: 'menu',
          trustedHtml: escapeHtml(indentLabel),
          dataset: { 'ide-status-action': 'indentation' },
        })
        + actionButton({
          plain: true,
          className: 'ide-statusbar-item ide-statusbar-action',
          title: jt('ide.statusbar.encodingInfo', 'File encoding'),
          ariaHaspopup: 'menu',
          trustedHtml: escapeHtml(encodingLabel),
          dataset: { 'ide-status-action': 'encoding' },
        })
        + actionButton({
          plain: true,
          className: 'ide-statusbar-item ide-statusbar-action',
          title: jt('ide.statusbar.selectLineEnding', 'Select line ending'),
          trustedHtml: escapeHtml(eol),
          dataset: { 'ide-status-action': 'eol' },
        })
        + buildLspSegment(lspSource.getStatus())
        + actionButton({
          plain: true,
          className: 'ide-statusbar-item ide-statusbar-action',
          title: jt('ide.statusbar.selectLanguageMode', 'Select Language Mode'),
          ariaHaspopup: 'dialog',
          trustedHtml: escapeHtml(language),
          dataset: { 'ide-status-action': 'language' },
        })
        // Far-right layout control: an always-present bottom-panel toggle so the
        // panel is discoverable without knowing the Ctrl+` shortcut. Pressed
        // state mirrors bottomPanelOpen.
        + actionButton({
          plain: true,
          className: `ide-statusbar-item ide-statusbar-action ide-statusbar-panel${getBottomPanelOpen() === true ? ' ide-statusbar-action--active' : ''}`,
          title: jt('ide.statusbar.toggleBottomPanelTitle', 'Toggle bottom panel (Ctrl+`)'),
          ariaLabel: jt('ide.statusbar.toggleBottomPanel', 'Toggle bottom panel'),
          ariaPressed: getBottomPanelOpen() === true,
          trustedHtml: PANEL_ICON,
          dataset: { 'ide-status-action': 'toggle-panel' },
        });
    }

    function buildBreadcrumbsMarkup(path) {
      if (typeof actionButton !== 'function') {
        return '';
      }
      const outside = outsideDocs()?.isOutsideKey(path) === true;
      const keyParts = String(path || '').split('/').filter(Boolean);
      const segments = outside
        ? [...String(outsideDocs().describe(path)?.dirLabel || '').split(/[\\/]/).filter(Boolean), keyParts[keyParts.length - 1]]
        : keyParts;
      const parts = [];
      let prefix = '';
      for (let index = 0; index < segments.length; index += 1) {
        const segment = segments[index];
        prefix = prefix ? `${prefix}/${segment}` : segment;
        const isLeaf = index === segments.length - 1;
        if (index > 0) {
          parts.push('<span class="ide-crumb-sep" aria-hidden="true">›</span>');
        }
        if (isLeaf) {
          // Leaf (filename) crumb: a button that opens the file's symbol outline
          // (renderer-ide-breadcrumbs.js handles the click via data-ide-crumb-leaf).
          parts.push(actionButton({
            plain: true,
            className: 'ide-crumb ide-crumb--leaf ide-crumb-action',
            // quickOutline opens a filterable listbox picker (role=listbox), not a
            // role=menu — advertise the matching popup so AT announces it correctly.
            ariaHaspopup: 'listbox',
            title: jt('ide.statusbar.outlineOf', 'Outline of {file}', { file: segment }),
            trustedHtml: escapeHtml(segment),
            dataset: { 'ide-crumb-leaf': prefix },
          }));
        } else if (outside) {
          // A folder outside the Workspace has no listing to browse: a crumb that does not act.
          parts.push(actionButton({
            plain: true,
            className: 'ide-crumb',
            disabled: true,
            title: prefix,
            trustedHtml: escapeHtml(segment),
          }));
        } else {
          // Folder crumb: opens a dropdown of that folder's contents (handled in
          // renderer-ide-breadcrumbs.js via data-ide-crumb-path).
          parts.push(actionButton({
            plain: true,
            className: 'ide-crumb ide-crumb-action',
            ariaHaspopup: 'menu',
            title: jt('ide.statusbar.browse', 'Browse {path}', { path: prefix }),
            trustedHtml: escapeHtml(segment),
            dataset: { 'ide-crumb-path': prefix },
          }));
        }
      }
      return parts.join('');
    }

    // Re-renders both chrome strips for the active tab. Diff tabs and the
    // empty state hide them; image previews keep the breadcrumbs but drop
    // the text-editing status strip (no cursor/EOL to report).
    function render() {
      const dom = getDom();
      const ide = getIde();
      const path = String(ide.activeTabPath || '');
      const visible = Boolean(path) && !isDiffTab(path);
      // The status strip follows a focused editor group (W7); breadcrumbs stay primary.
      const statusPath = getStatusPath() || (visible ? path : '');
      const statusVisible = Boolean(statusPath) && !['image', 'document'].includes(getDocumentKind(statusPath));
      if (dom.ideStatusBar) {
        const markup = statusVisible ? buildStatusMarkup(statusPath) : '';
        const changed = dom.ideStatusBar.__jennyIdeStatusMarkup !== markup;
        if (changed) {
          dom.ideStatusBar.innerHTML = markup;
          dom.ideStatusBar.__jennyIdeStatusMarkup = markup;
        }
        dom.ideStatusBar.classList.toggle('hidden', !statusVisible);
        if (changed) fitStatusBar(dom.ideStatusBar);
        watchWidth(dom.ideStatusBar);
      }
      if (dom.ideBreadcrumbs) {
        const markup = visible ? buildBreadcrumbsMarkup(path) : '';
        if (dom.ideBreadcrumbs.__jennyIdeCrumbMarkup !== markup) {
          dom.ideBreadcrumbs.innerHTML = markup;
          dom.ideBreadcrumbs.__jennyIdeCrumbMarkup = markup;
        }
        dom.ideBreadcrumbs.classList.toggle('hidden', !visible);
      }
    }

    // Refits when the bar's box changes: the window, a column, the text scale.
    function watchWidth(bar) {
      if (watchedBar === bar) return;
      barObserver?.disconnect();
      watchedBar = bar;
      const Observer = bar.ownerDocument?.defaultView?.ResizeObserver;
      barObserver = typeof Observer === 'function' ? new Observer(() => fitStatusBar(bar)) : null;
      barObserver?.observe(bar);
    }

    // data-ide-status-action -> handler (the picker chips anchor on the clicked chip).
    const STATUS_ACTIONS = new Map([
      ['go-to-line', () => onGoToLine()],
      ['toggle-wrap', () => onToggleWordWrap()],
      // An old wiring that only knows the tab-size picker keeps working.
      ['indentation', (chip) => (onPickIndentation || onPickTabSize)(chip)],
      ['language', (chip) => onPickLanguage(chip)],
      ['encoding', (chip) => onPickEncoding(chip)],
      ['eol', (chip) => onPickEol(chip)],
      ['switch-branch', () => onSwitchBranch()],
      ['open-problems', () => onOpenProblems()],
      ['toggle-panel', () => onToggleBottomPanel()],
      ['open-run', () => onOpenRun()],
      ['toggle-follow', () => onToggleFollowJenny()],
      ['environment', (chip) => environmentSource.onOpen(chip)],
      ['targets', (chip) => targetsSource.onOpen(chip)],
      ['lsp', (chip) => lspSource.onOpen(chip)],
      ['location', (chip) => locationSource.onOpen(chip)],
      ['setup', (chip) => setupSource.onOpen(chip)],
      ['debug', (chip) => debugSource.onOpen(chip)],
    ]);

    function handleStatusClick(event) {
      const action = event.target?.closest?.('[data-ide-status-action]');
      STATUS_ACTIONS.get(action?.dataset.ideStatusAction)?.(action);
    }

    function bindEvents() {
      const dom = getDom();
      if (dom.ideStatusBar && !boundStatusBar) {
        boundStatusBar = dom.ideStatusBar;
        boundStatusBar.addEventListener('click', handleStatusClick);
      }
    }

    function dispose() {
      boundStatusBar?.removeEventListener('click', handleStatusClick);
      boundStatusBar = null;
      barObserver?.disconnect();
      barObserver = null;
      watchedBar = null;
      setupSource.dispose?.();
    }

    // Wires the environment item after construction (the controller builds it later).
    function attachEnvironment(source) {
      environmentSource = {
        getStatus: typeof source?.getStatus === 'function' ? source.getStatus : getEnvironment,
        onOpen: typeof source?.onOpen === 'function' ? source.onOpen : onOpenEnvironment,
      };
      render();
    }

    // Wires the target item after construction (the controller builds it after the Run view).
    function attachTargets(source) {
      targetsSource = {
        getStatus: typeof source?.getStatus === 'function' ? source.getStatus : () => null,
        onOpen: typeof source?.onOpen === 'function' ? source.onOpen : noop,
      };
      render();
    }

    // Wires the language-server item after construction (the controller builds it later).
    function attachLsp(source) {
      lspSource = {
        getStatus: typeof source?.getStatus === 'function' ? source.getStatus : () => null,
        onOpen: typeof source?.onOpen === 'function' ? source.onOpen : noop,
      };
      render();
    }

    // Row 224 D4: the location item (the controller builds it after the dev container bridge).
    function attachLocation(source) {
      locationSource = {
        getStatus: typeof source?.getStatus === 'function' ? source.getStatus : () => null,
        onOpen: typeof source?.onOpen === 'function' ? source.onOpen : noop,
      };
      render();
    }

    // The "Setup: n missing" item, right after the location item (the controller wiring builds it with the bar).
    function attachSetup(source) {
      setupSource = {
        getStatus: typeof source?.getStatus === 'function' ? source.getStatus : () => null,
        onOpen: typeof source?.onOpen === 'function' ? source.onOpen : noop,
        dispose: typeof source?.dispose === 'function' ? source.dispose : noop,
      };
      render();
    }

    // Row 224 C6: the paused place of a debug session (the controller builds the debugger later).
    function attachDebug(source) {
      debugSource = {
        getStatus: typeof source?.getStatus === 'function' ? source.getStatus : () => null,
        onOpen: typeof source?.onOpen === 'function' ? source.onOpen : noop,
      };
      render();
    }

    return {
      attachDebug,
      attachEnvironment,
      attachLocation,
      attachLsp,
      attachSetup,
      attachTargets,
      bindEvents,
      dispose,
      render,
    };
  }

  return {
    createIdeStatusBar,
  };
});
