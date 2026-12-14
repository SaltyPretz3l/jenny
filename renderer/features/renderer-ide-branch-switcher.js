/* renderer/features/renderer-ide-branch-switcher.js - beginner-friendly branch
 * switcher + gentle git guardrails for the Workspace IDE. A Quick-pick overlay
 * (cloned from renderer-ide-quick-open: same .ide-quick-open chrome, fuzzy
 * scorer, keyboard nav) lists local branches; selecting one checks it out, with
 * a static "shelve / switch anyway / cancel" guard first when the working tree
 * is dirty. A "+ Create new branch..." entry drops into a name-input phase, and
 * the command palette surfaces de-jargoned safe actions (Undo Last Commit,
 * Shelve / Restore Shelved Changes), each behind a one-line confirm.
 *
 * EVERYTHING here is deterministic: all guardrail copy is static templates with
 * computed counts. No model calls, no narration, no consequence-prediction. The
 * git operations go through the standalone workspace-git client (never throws;
 * structured shapes), and after any op we poke the existing git feature's
 * refresh so the chip / decorations / open buffers reconcile through the path
 * they already use. Lives behind the workspace_git flag: if git is unavailable
 * the statusbar chip is hidden and the palette items return []. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeBranchSwitcher = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  function noop() {}

  // Mirrors services/worktree-service.js branchNameIsSafe so we can reject a
  // bad name early with a friendly message. The backend re-validates regardless
  // (this is UX, not the security boundary).
  const MAX_BRANCH_NAME_CHARS = 200;
  const SAFE_BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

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

  // --- Pure decision helpers (exported for unit tests) -------------------------

  // A dirty working tree (>=1 uncommitted change) needs the shelve/switch guard.
  function needsDirtyGuard(dirtyCount) {
    return (Number(dirtyCount) || 0) > 0;
  }

  // Static guard headline with a computed, pluralized count.
  function formatDirtyGuardMessage(count) {
    const n = Math.max(0, Number(count) || 0);
    return jtn('ide.branches.uncommittedChanges', n, { count: n }, 'You have {count} uncommitted change.', 'You have {count} uncommitted changes.');
  }

  // Calm ahead/behind hint, or '' when level with the remote / unknown. Only
  // ever surfaced when the status store already exposes the counts cheaply.
  function formatAheadBehindHint(ahead, behind) {
    const a = Math.max(0, Number(ahead) || 0);
    const b = Math.max(0, Number(behind) || 0);
    if (a && b) {
      return jt('ide.branches.aheadBehindRemote', '{ahead} ahead, {behind} behind the remote.', { ahead: a, behind: b });
    }
    if (a) {
      return jtn('ide.branches.commitsAheadRemote', a, { count: a }, '{count} commit ahead of the remote.', '{count} commits ahead of the remote.');
    }
    if (b) {
      return jtn('ide.branches.commitsBehindRemote', b, { count: b }, '{count} commit behind the remote.', '{count} commits behind the remote.');
    }
    return '';
  }

  // Validate a candidate new-branch name. Returns { ok, value, error }. value is
  // the trimmed name; error is a plain-English message (null when ok).
  function validateNewBranchName(rawName, existingBranches) {
    const value = String(rawName == null ? '' : rawName).trim();
    const existing = Array.isArray(existingBranches) ? existingBranches : [];
    if (!value) {
      return { ok: false, value, error: jt('ide.branches.typeNewBranchName', 'Type a name for the new branch.') };
    }
    if (/\s/.test(value)) {
      return { ok: false, value, error: jt('ide.branches.nameNoSpaces', 'Branch names can’t contain spaces — try dashes instead.') };
    }
    if (value.length > MAX_BRANCH_NAME_CHARS) {
      return { ok: false, value, error: jt('ide.branches.nameTooLong', 'That name is too long.') };
    }
    if (existing.indexOf(value) !== -1) {
      return { ok: false, value, error: jt('ide.branches.nameAlreadyExists', 'A branch named “{name}” already exists.', { name: value }) };
    }
    const shapeOk = !value.includes('\0')
      && !value.startsWith('-')
      && !value.startsWith('/')
      && !value.endsWith('/')
      && !value.includes('\\')
      && !value.includes('..')
      && !value.includes('//')
      && !value.includes('@{')
      && !value.endsWith('.')
      && !value.endsWith('.lock')
      && SAFE_BRANCH_PATTERN.test(value)
      && value.split('/').every((part) => part && part !== '.' && part !== '..' && !part.endsWith('.lock'));
    if (!shapeOk) {
      return { ok: false, value, error: jt('ide.branches.nameCharacters', 'Use letters, numbers, and - _ . / only (no spaces).') };
    }
    return { ok: true, value, error: null };
  }

  // Order the branch rows for the picker. The current branch is flagged (and
  // shown but not filtered out); a query fuzzy-filters/sorts via the shared
  // command-palette scorer, falling back to a substring match.
  function buildBranchRows(branches, current, query, scorer) {
    const names = Array.isArray(branches)
      ? branches.filter((name) => typeof name === 'string' && name)
      : [];
    const q = String(query || '').trim();
    if (!q || typeof scorer !== 'function') {
      const needle = q.toLowerCase();
      return names
        .filter((name) => !needle || name.toLowerCase().includes(needle))
        .map((name) => ({ name, isCurrent: name === current, ranges: [] }));
    }
    const scored = [];
    for (const name of names) {
      const match = scorer(name, q);
      if (match) {
        scored.push({ name, isCurrent: name === current, score: match.score, ranges: match.ranges });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    return scored;
  }

  // Map a never-throws git client result into a plain-English failure line.
  function describeGitError(result, fallback) {
    if (!result || result.available === false) {
      return jt('ide.branches.gitUnavailable', 'Git isn’t available in this workspace.');
    }
    const message = String(result.message || '').trim();
    if (/would be overwritten|conflict|local changes|overwritten by checkout/i.test(message)) {
      return jt('ide.branches.conflictingChanges', 'You have changes that conflict with that branch — shelve or commit them first.');
    }
    return message || fallback;
  }

  // --- Stateful controller -----------------------------------------------------

  function createIdeBranchSwitcher(deps) {
    const getDom = typeof deps?.getDom === 'function' ? deps.getDom : () => ({});
    const escapeHtml = typeof deps?.escapeHtml === 'function'
      ? deps.escapeHtml
      : (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
    const windowRef = deps?.windowRef || globalRef.window || globalRef;
    const confirmDialog = deps?.confirmDialog || null;
    const appendClientLog = typeof deps?.appendClientLog === 'function' ? deps.appendClientLog : noop;
    const showToastMessage = typeof deps?.showToastMessage === 'function' ? deps.showToastMessage : noop;
    const showShellErrorToast = typeof deps?.showShellErrorToast === 'function' ? deps.showShellErrorToast : noop;
    const callbacks = deps?.callbacks || {};
    const {
      getCurrentBranch = () => '',
      getDirtyCount = () => 0,
      // Unsaved editor buffers count toward the guard too: a checkout would
      // otherwise leave them describing the previous branch's files.
      getUnsavedCount = () => 0,
      getAheadBehind = () => ({ ahead: 0, behind: 0 }),
      isRepo = () => false,
      isAvailable = () => false,
      refreshGit = () => Promise.resolve(),
      onClosed = noop,
    } = callbacks;

    const textField = resolveModule('inventoryTextField', '../inventory/text-field');
    const paletteUtils = resolveModule('rendererCommandPaletteUtils', '../shell/renderer-command-palette');
    const gitClientUtils = resolveModule('rendererWorkspaceGitClient', './renderer-workspace-git-client');
    const gitClient = deps?.gitClient
      || gitClientUtils.createWorkspaceGitClient?.({ windowRef })
      || null;

    let overlayEl = null;
    let inputEl = null;
    let resultsEl = null;
    let visible = false;
    let mode = 'list'; // 'list' | 'create'
    let branches = [];
    let current = '';
    let entries = []; // [{ type:'branch', name, isCurrent, ranges } | { type:'create' }]
    let selectedIndex = 0;
    let loading = false;
    let busy = false; // an op is in flight (guards against double-submit)
    let fetchGen = 0; // bumped per branch-list fetch so a stale one can't clobber

    function showToast(message) {
      showToastMessage(message, { dedupeKey: 'ide-branch-switcher' });
    }
    function showError(message) {
      showShellErrorToast(message, { dedupeKey: 'ide-branch-switcher' });
    }
    // A git op is already running: tell the user rather than silently dropping
    // the click (this feature's audience is beginners). Deduped so it can't spam.
    function rejectIfBusy() {
      if (busy) {
        showToast(jt('ide.branches.actionBusy', 'Hang on — finishing the last git action…'));
        return true;
      }
      return false;
    }

    function highlight(text, ranges) {
      return typeof paletteUtils.highlightRanges === 'function'
        ? paletteUtils.highlightRanges(text, ranges || [], escapeHtml)
        : escapeHtml(text);
    }

    // Combobox pattern (same as the shared picker overlay): DOM focus stays in
    // the text control, so the selected row reaches assistive technology
    // through aria-activedescendant rather than focus.
    function syncActiveOption(control, list) {
      if (!control || !list) {
        return;
      }
      let activeId = '';
      list.querySelectorAll('[role="option"]').forEach((row, index) => {
        row.id = `${list.id}-option-${index}`;
        if (row.getAttribute('aria-selected') === 'true') {
          activeId = row.id;
        }
      });
      if (activeId) {
        control.setAttribute('aria-activedescendant', activeId);
      } else {
        control.removeAttribute('aria-activedescendant');
      }
    }

    function markCombobox(control, list) {
      if (!control || !list) {
        return;
      }
      control.setAttribute('role', 'combobox');
      control.setAttribute('aria-autocomplete', 'list');
      control.setAttribute('aria-haspopup', 'listbox');
      control.setAttribute('aria-controls', list.id);
      control.setAttribute('aria-expanded', 'false');
    }

    // Shared row container (class/role/selected state + the branch-row marker);
    // callers supply the extra attributes and the inner markup.
    function rowShell(index, attrs, inner) {
      const selected = index === selectedIndex;
      return `<div class="ide-picker-row ide-quick-open-row${selected ? ' ide-picker-row--selected ide-quick-open-row--selected' : ''}"`
        + ` role="option" aria-selected="${selected ? 'true' : 'false'}" data-ide-branch-row="1"${attrs}>`
        + inner
        + '</div>';
    }

    function buildBranchRowMarkup(row, index) {
      const badge = row.isCurrent ? '<span class="ide-picker-path ide-quick-open-path">current</span>' : '';
      return rowShell(
        index,
        ` data-branch-name="${escapeHtml(row.name)}" title="${escapeHtml(row.name)}"`,
        `<span class="ide-picker-name ide-quick-open-name">${highlight(row.name, row.ranges)}</span>${badge}`
      );
    }

    function buildCreateRowMarkup(index) {
      return rowShell(
        index,
        ' data-ide-branch-create="1" title="' + escapeHtml(jt('ide.branches.createNewTitle', 'Create a new branch')) + '"',
        '<span class="ide-picker-name ide-quick-open-name">' + escapeHtml(jt('ide.branches.createNew', '+ Create new branch…')) + '</span>'
      );
    }

    function refreshResults() {
      if (!resultsEl) {
        return;
      }
      if (mode === 'create') {
        entries = [];
        const typed = String(inputEl?.value || '').trim();
        const validation = validateNewBranchName(typed, branches);
        let status;
        if (!typed) {
          status = jt('ide.branches.typeNewBranchName', 'Type a name for the new branch.');
        } else if (!validation.ok) {
          status = validation.error;
        } else {
          status = jt('ide.branches.pressEnterCreate', 'Press Enter to create “{name}”.', { name: validation.value });
        }
        resultsEl.innerHTML = `<div class="ide-picker-status ide-quick-open-status">${escapeHtml(status)}</div>`;
        syncActiveOption(inputEl, resultsEl);
        return;
      }
      const query = String(inputEl?.value || '').trim();
      const rows = buildBranchRows(branches, current, query, paletteUtils.scoreMatch);
      entries = rows.map((row) => ({ type: 'branch', name: row.name, isCurrent: row.isCurrent, ranges: row.ranges }));
      entries.push({ type: 'create' });
      selectedIndex = Math.max(0, Math.min(selectedIndex, entries.length - 1));
      const parts = [];
      // Calm ahead/behind hint for the current branch, shown only on the
      // unfiltered list when the status store already has the counts. Escaped
      // because it lands in innerHTML.
      const aheadBehind = getAheadBehind() || {};
      const hint = query ? '' : formatAheadBehindHint(aheadBehind.ahead, aheadBehind.behind);
      if (hint) {
        parts.push(`<div class="ide-picker-status ide-quick-open-status">${escapeHtml(hint)}</div>`);
      }
      if (loading) {
        parts.push('<div class="ide-picker-status ide-quick-open-status">' + escapeHtml(jt('ide.branches.loading', 'Loading branches…')) + '</div>');
      } else if (!rows.length && query) {
        parts.push('<div class="ide-picker-status ide-quick-open-status">' + escapeHtml(jt('ide.branches.noMatches', 'No branches match.')) + '</div>');
      }
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        parts.push(entry.type === 'create'
          ? buildCreateRowMarkup(index)
          : buildBranchRowMarkup(entry, index));
      }
      resultsEl.innerHTML = parts.join('');
      syncActiveOption(inputEl, resultsEl);
      const selected = resultsEl.querySelector('.ide-quick-open-row--selected');
      selected?.scrollIntoView?.({ block: 'nearest' });
    }

    function moveSelection(delta) {
      if (!entries.length) {
        return;
      }
      selectedIndex = (selectedIndex + delta + entries.length) % entries.length;
      refreshResults();
    }

    function enterCreateMode(seed) {
      mode = 'create';
      if (inputEl) {
        inputEl.value = String(seed || '');
        inputEl.placeholder = jt('ide.branches.newBranchPlaceholder', 'New branch name…');
      }
      refreshResults();
      inputEl?.focus?.();
    }

    function exitCreateMode() {
      mode = 'list';
      if (inputEl) {
        inputEl.value = '';
        inputEl.placeholder = jt('ide.branches.switchPlaceholder', 'Switch branch…');
      }
      selectedIndex = 0;
      refreshResults();
      inputEl?.focus?.();
    }

    function activateSelected() {
      const entry = entries[selectedIndex];
      if (!entry) {
        return;
      }
      if (entry.type === 'create') {
        enterCreateMode(String(inputEl?.value || '').trim());
        return;
      }
      chooseBranch(entry.name);
    }

    function attemptCreate() {
      // The duplicate-name check needs the branch list; while it is still
      // loading, ask the user to wait rather than validate against an empty list
      // (which would let a dup name through to a raw backend error).
      if (loading) {
        if (resultsEl) {
          resultsEl.innerHTML = '<div class="ide-picker-status ide-quick-open-status">'
            + jt('ide.branches.stillLoading', 'Still loading branches — try again in a moment.') + '</div>';
        }
        return;
      }
      const validation = validateNewBranchName(inputEl ? inputEl.value : '', branches);
      if (!validation.ok) {
        refreshResults();
        return;
      }
      close();
      runCreate(validation.value);
    }

    function handleInputKeydown(event) {
      if (mode === 'create') {
        if (event.key === 'Enter') {
          event.preventDefault();
          attemptCreate();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          exitCreateMode();
        }
        return;
      }
      switch (event.key) {
        case 'ArrowDown':
          event.preventDefault();
          moveSelection(1);
          break;
        case 'ArrowUp':
          event.preventDefault();
          moveSelection(-1);
          break;
        case 'Enter':
          event.preventDefault();
          activateSelected();
          break;
        case 'Escape':
          event.preventDefault();
          event.stopPropagation();
          close();
          break;
        default:
          break;
      }
    }

    function handleInput() {
      if (mode === 'list') {
        selectedIndex = 0;
      }
      refreshResults();
    }

    function handleOverlayClick(event) {
      const row = event.target?.closest?.('[data-ide-branch-row]');
      if (row) {
        if (row.getAttribute('data-ide-branch-create')) {
          enterCreateMode(String(inputEl?.value || '').trim());
        } else {
          chooseBranch(row.getAttribute('data-branch-name') || '');
        }
        return;
      }
      if (!event.target?.closest?.('.ide-quick-open-panel')) {
        close();
      }
    }

    function ensureOverlay() {
      if (overlayEl) {
        return overlayEl;
      }
      const stage = getDom().ideEditorStage || getDom().ideView || null;
      const documentRef = stage?.ownerDocument || null;
      if (!stage || !documentRef || typeof textField !== 'function') {
        return null;
      }
      overlayEl = documentRef.createElement('div');
      overlayEl.className = 'ide-picker-overlay ide-quick-open hidden';
      overlayEl.setAttribute('data-ide-branch-picker', '1');
      overlayEl.innerHTML = '<div class="ide-picker-panel ide-quick-open-panel">'
        + textField({
          className: 'ide-picker-field ide-quick-open-field',
          placeholder: jt('ide.branches.switchPlaceholder', 'Switch branch…'),
          ariaLabel: jt('ide.branches.switchLabel', 'Switch branch'),
          dataset: { 'ide-branch-input': '1' },
        })
        + '<div class="ide-picker-results ide-quick-open-results" id="ideBranchPickerListbox" role="listbox" aria-label="' + escapeHtml(jt('ide.branches.resultsLabel', 'Branches')) + '"></div>'
        + '</div>';
      stage.appendChild(overlayEl);
      inputEl = overlayEl.querySelector('[data-ide-branch-input]')
        || overlayEl.querySelector('.inv-text-field-control')
        || null;
      resultsEl = overlayEl.querySelector('.ide-quick-open-results');
      markCombobox(inputEl, resultsEl);
      overlayEl.addEventListener('click', handleOverlayClick);
      inputEl?.addEventListener('keydown', handleInputKeydown);
      inputEl?.addEventListener('input', handleInput);
      return overlayEl;
    }

    async function ensureBranches() {
      const gen = (fetchGen += 1);
      loading = true;
      refreshResults();
      let result;
      try {
        result = gitClient ? await gitClient.getBranches({}) : null;
      } catch (error) {
        appendClientLog('WARN', 'ide.branch_switcher_list_failed', {
          message: String(error?.message || error || ''),
        });
        result = null;
      }
      // A newer open()/ensureBranches() superseded this fetch — drop the stale
      // result so it can't clobber the current branch list.
      if (gen !== fetchGen) {
        return;
      }
      loading = false;
      if (result && result.ok && Array.isArray(result.branches)) {
        branches = result.branches.slice();
        current = String(result.current || getCurrentBranch() || '');
      } else {
        branches = [];
        current = String(getCurrentBranch() || '');
      }
      if (visible) {
        refreshResults();
      }
    }

    // --- Git operations (each refreshes the existing git feature after) --------

    // Run a git op behind the busy lock (one in flight at a time). `fn` does the
    // op and owns its own toasts; this owns the no-client / busy guard + flag.
    async function withBusy(fn) {
      if (!gitClient || rejectIfBusy()) {
        return;
      }
      busy = true;
      try {
        await fn();
      } finally {
        busy = false;
      }
    }

    // Confirm, then run a structured git op whose `successField` flags whether
    // it did anything: ok+flag -> success, ok+!flag -> nothing-to-do, else ->
    // de-jargoned error. All copy is static.
    async function confirmThenRun(spec) {
      if (!confirmDialog || rejectIfBusy()) {
        return;
      }
      busy = true;
      try {
        const confirmed = await confirmDialog.confirm(spec.confirm);
        if (!confirmed) {
          return;
        }
        const result = gitClient ? await spec.run(gitClient) : null;
        if (result && result.ok && result[spec.successField]) {
          await refreshGit();
          showToast(spec.successMsg);
        } else if (result && result.ok) {
          showToast(spec.emptyMsg);
        } else {
          showError(describeGitError(result, spec.errorFallback));
        }
      } finally {
        busy = false;
      }
    }

    function doSwitch(name) {
      return withBusy(async () => {
        const result = await gitClient.checkout({ ref: name });
        if (result && result.ok) {
          await refreshGit();
          showToast(jt('ide.branches.switched', 'Switched to “{branch}”.', { branch: name }));
        } else {
          showError(describeGitError(result, jt('ide.branches.switchFailed', 'Couldn’t switch to “{branch}”.', { branch: name })));
        }
      });
    }

    function doShelveAndSwitch(name) {
      return withBusy(async () => {
        const stashed = await gitClient.stash({ op: 'push', message: jt('ide.branches.shelvedBeforeSwitch', 'Shelved before switching to {branch}', { branch: name }) });
        if (!stashed || !stashed.ok) {
          showError(describeGitError(stashed, jt('ide.branches.shelveFailed', 'Couldn’t shelve your changes.')));
          return;
        }
        // ok + stashed:false is a successful no-op (nothing_to_stash): the switch
        // still runs, but nothing was shelved so no recovery is promised.
        const didShelve = stashed.stashed === true;
        const result = await gitClient.checkout({ ref: name });
        await refreshGit();
        if (result && result.ok) {
          showToast(didShelve
            ? jt('ide.branches.switchedWithShelvedChanges', 'Switched to “{branch}”. Your changes are shelved — restore them anytime.', { branch: name })
            : jt('ide.branches.switched', 'Switched to “{branch}”.', { branch: name }));
        } else {
          const switchFailed = describeGitError(result, jt('ide.branches.switchFailed', 'Couldn’t switch to “{branch}”.', { branch: name }));
          showError(didShelve
            ? `${switchFailed} ${jt('ide.branches.switchFailedShelvedHint', 'Your changes are safely shelved — restore them with “Restore shelved changes”.')}`
            : switchFailed);
        }
      });
    }

    // Switch to a branch, with the dirty-tree guard. Public + the picker's click
    // path both route here. Closing the picker first hands focus to the guard.
    async function chooseBranch(name) {
      close();
      const target = String(name || '');
      if (!target || target === (current || String(getCurrentBranch() || ''))) {
        return;
      }
      const dirty = (Number(getDirtyCount()) || 0) + (Number(getUnsavedCount()) || 0);
      if (!needsDirtyGuard(dirty)) {
        await doSwitch(target);
        return;
      }
      const choice = confirmDialog && typeof confirmDialog.confirmBranchSwitch === 'function'
        ? await confirmDialog.confirmBranchSwitch({ count: dirty, branch: target, message: formatDirtyGuardMessage(dirty) })
        : 'cancel';
      if (choice === 'shelve') {
        await doShelveAndSwitch(target);
      } else if (choice === 'switch') {
        await doSwitch(target);
      }
      // 'cancel' (or a missing dialog) is the safe no-op.
    }

    function runCreate(name) {
      return withBusy(async () => {
        const result = await gitClient.checkout({ ref: name, createBranch: true });
        if (result && result.ok) {
          await refreshGit();
          showToast(jt('ide.branches.createdAndSwitched', 'Created and switched to “{branch}”.', { branch: name }));
        } else {
          showError(describeGitError(result, jt('ide.branches.createFailed', 'Couldn’t create “{branch}”.', { branch: name })));
        }
      });
    }

    function undoLastCommit() {
      return confirmThenRun({
        confirm: {
          title: jt('ide.branches.undoLastCommitTitle', 'Undo your last commit?'),
          message: jt('ide.branches.undoLastCommitMessage', 'Your most recent commit will be undone. The changes from it stay in your working files, ready to commit again — nothing is lost.'),
          confirmLabel: jt('ide.branches.undoCommit', 'Undo commit'),
          cancelLabel: jt('ide.branches.keepIt', 'Keep it'),
          variant: 'danger',
        },
        run: (client) => client.undoLastCommit({}),
        successField: 'undone',
        successMsg: jt('ide.branches.lastCommitUndone', 'Last commit undone — its changes are back in your working files.'),
        emptyMsg: jt('ide.branches.noCommitToUndo', 'There’s no commit to undo yet.'),
        errorFallback: jt('ide.branches.undoCommitFailed', 'Couldn’t undo the last commit.'),
      });
    }

    function shelveChanges() {
      return confirmThenRun({
        confirm: {
          title: jt('ide.branches.shelveChangesTitle', 'Shelve your changes?'),
          message: jt('ide.branches.shelveChangesMessage', 'Your uncommitted changes will be set aside so your files go back to the last commit. You can bring them back anytime with “Restore shelved changes”.'),
          confirmLabel: jt('ide.branches.shelveChanges', 'Shelve changes'),
          cancelLabel: jt('common.cancel', 'Cancel'),
          variant: 'primary',
        },
        run: (client) => client.stash({ op: 'push' }),
        successField: 'stashed',
        successMsg: jt('ide.branches.changesShelved', 'Changes shelved.'),
        emptyMsg: jt('ide.branches.noChangesToShelve', 'You have no changes to shelve.'),
        errorFallback: jt('ide.branches.shelveFailed', 'Couldn’t shelve your changes.'),
      });
    }

    function restoreShelved() {
      return confirmThenRun({
        confirm: {
          title: jt('ide.branches.restoreShelvedTitle', 'Restore shelved changes?'),
          message: jt('ide.branches.restoreShelvedMessage', 'The changes you most recently shelved will be brought back into your working files.'),
          confirmLabel: jt('ide.branches.restoreChanges', 'Restore changes'),
          cancelLabel: jt('common.cancel', 'Cancel'),
          variant: 'primary',
        },
        run: (client) => client.stash({ op: 'pop' }),
        successField: 'stashed',
        successMsg: jt('ide.branches.shelvedChangesRestored', 'Shelved changes restored.'),
        emptyMsg: jt('ide.branches.noShelvedChanges', 'There are no shelved changes to restore.'),
        errorFallback: jt('ide.branches.restoreShelvedFailed', 'Couldn’t restore your shelved changes.'),
      });
    }

    // --- Overlay lifecycle -----------------------------------------------------

    function open() {
      if (!ensureOverlay()) {
        return false;
      }
      mode = 'list';
      visible = true;
      overlayEl.classList.remove('hidden');
      inputEl?.setAttribute('aria-expanded', 'true');
      if (inputEl) {
        inputEl.value = '';
        inputEl.placeholder = jt('ide.branches.switchPlaceholder', 'Switch branch…');
      }
      selectedIndex = 0;
      branches = [];
      current = String(getCurrentBranch() || '');
      refreshResults();
      ensureBranches();
      inputEl?.focus?.();
      return true;
    }

    // Open straight into the create-branch name prompt (the palette entry).
    function openForCreate() {
      if (!open()) {
        return false;
      }
      enterCreateMode('');
      return true;
    }

    function close() {
      if (!visible) {
        return;
      }
      visible = false;
      mode = 'list';
      overlayEl?.classList.add('hidden');
      inputEl?.setAttribute('aria-expanded', 'false');
      inputEl?.removeAttribute('aria-activedescendant');
      onClosed();
    }

    function toggle() {
      if (visible) {
        close();
        return;
      }
      open();
    }

    function isOpen() {
      return visible;
    }

    // One Workspace palette row; the run() is wrapped best-effort like the other
    // IDE command items so a throw can't break the palette.
    function paletteItem(id, label, description, run) {
      return {
        id,
        group: 'Workspace',
        label,
        description,
        hint: null,
        run: () => { try { run(); } catch (_error) { /* noop */ } },
      };
    }

    // Palette rows. Empty when there is no repo so the palette stays uncluttered.
    function getCommandItems() {
      if (!isRepo() || !isAvailable()) {
        return [];
      }
      return [
        paletteItem('ide:git-switch-branch', jt('ide.branches.switchCommand', 'Git: Switch Branch'),
          jt('ide.branches.switchDescription', 'Check out another branch — with a gentle guard if you have unsaved work'), open),
        paletteItem('ide:git-create-branch', jt('ide.branches.createCommand', 'Git: Create Branch'),
          jt('ide.branches.createDescription', 'Start a new branch from where you are'), openForCreate),
        paletteItem('ide:git-undo-last-commit', jt('ide.branches.undoLastCommitCommand', 'Git: Undo Last Commit (keeps your changes)'),
          jt('ide.branches.undoLastCommitDescription', 'Move your branch back one commit; your changes stay ready to edit'), undoLastCommit),
        paletteItem('ide:git-shelve-changes', jt('ide.branches.shelveChangesCommand', 'Git: Shelve Changes'),
          jt('ide.branches.shelveDescription', 'Set your uncommitted changes aside to restore later'), shelveChanges),
        paletteItem('ide:git-restore-shelved', jt('ide.branches.restoreShelvedCommand', 'Git: Restore Shelved Changes'),
          jt('ide.branches.restoreDescription', 'Bring back the changes you last shelved'), restoreShelved),
      ];
    }

    function dispose() {
      inputEl?.removeEventListener('keydown', handleInputKeydown);
      inputEl?.removeEventListener('input', handleInput);
      overlayEl?.removeEventListener('click', handleOverlayClick);
      overlayEl?.remove?.();
      overlayEl = null;
      inputEl = null;
      resultsEl = null;
      visible = false;
      mode = 'list';
      entries = [];
    }

    return {
      open,
      openForCreate,
      close,
      toggle,
      isOpen,
      dispose,
      getCommandItems,
      // Programmatic actions (also driven by the picker UI / palette); exposed
      // for unit tests and potential external callers.
      switchToBranch: chooseBranch,
      undoLastCommit,
      shelveChanges,
      restoreShelved,
      isAvailable: () => isAvailable(),
    };
  }

  return {
    createIdeBranchSwitcher,
    needsDirtyGuard,
    formatDirtyGuardMessage,
    formatAheadBehindHint,
    validateNewBranchName,
    buildBranchRows,
    describeGitError,
  };
});
