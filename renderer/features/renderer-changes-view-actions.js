/* renderer/features/renderer-changes-view-actions.js
 * Text actions of the chat side panel's Changes page (row 99, S3): the shared
 * panel code actions (clean copy, Ask Jenny, body menu) and find in file attached
 * to the page element that holds both the Working tree and the "This chat"
 * ledger, `[` / `]` to move between files, and the file-row menu extras.
 * The page serves many files, so each hook resolves the file of the row it is
 * given: a Working tree row by its `.file-diff[data-diff-id="wt:<path>"]`, a
 * ledger row by the detail page's current change. Also holds the small pure
 * helpers the Changes view shares (isTyping, nextItemKey).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererChangesViewActions = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const defaultJt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const TYPING_SELECTOR = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';
  const WORKING_TREE_FILE = '.file-diff[data-diff-id^="wt:"]';
  const THIS_CHAT_FILE = '.file-diff[data-diff-id^="tc:"]';
  // The focusable header of a file on either page.
  const FILE_HEADERS = '[data-file-diff-toggle], .changes-history-file[data-changes-item]';
  const OPEN_FILE_EVENT = 'ide:open-file-at-line';

  function filterHistoryTurns(turns, filter) {
    const needle = String(filter || '').trim().toLowerCase();
    const list = Array.isArray(turns) ? turns : [];
    if (!needle) return list;
    const out = [];
    for (const turn of list) {
      const files = Array.isArray(turn && turn.files)
        ? turn.files.filter((file) => String((file && file.path) || '').toLowerCase().includes(needle))
        : [];
      if (files.length) out.push({ ...turn, files });
    }
    return out;
  }

  function captureFocusKey(element) {
    if (!element || typeof element.closest !== 'function') return null;
    const gap = element.closest('[data-changes-gap-at]');
    if (gap) return { attr: 'data-changes-gap-at', value: gap.getAttribute('data-changes-gap-at'), diffId: gap.closest('.file-diff')?.getAttribute('data-diff-id') || '' };
    const edit = element.closest('[data-changes-edit-step]');
    if (edit) return { attr: 'data-changes-edit-step', value: edit.getAttribute('data-changes-edit-step'), editIndex: edit.getAttribute('data-changes-edit-index') || '' };
    const toggle = element.closest('[data-file-diff-toggle]');
    if (toggle) return { attr: 'data-diff-id', value: toggle.getAttribute('data-diff-id'), within: '[data-file-diff-toggle]' };
    const open = element.closest('[data-changes-open-workspace]');
    if (open) return { attr: 'data-changes-file-path', value: open.getAttribute('data-changes-file-path') || '', within: '[data-changes-open-workspace]' };
    const undo = element.closest('[data-changes-undo], [data-changes-redo]');
    if (undo) return { turnAction: undo.getAttribute('data-changes-undo') || undo.getAttribute('data-changes-redo') || '' };
    const item = element.closest('[data-changes-item]');
    if (item) return { attr: 'data-changes-item', value: item.getAttribute('data-changes-item') };
    return null;
  }

  function restoreFocusKey(container, key) {
    if (!key || !container) return false;
    if (key.turnAction) {
      const target = findTurnAction(container, key.turnAction);
      if (target && typeof target.focus === 'function') { target.focus({ preventScroll: true }); return true; }
      return false;
    }
    const candidates = container.querySelectorAll(key.within || `[${key.attr}]`);
    for (const candidate of candidates) {
      if (candidate.getAttribute(key.attr) !== key.value || candidate.disabled) continue; // a gap that is loading cannot hold focus: its file does
      if (key.diffId && candidate.closest('.file-diff')?.getAttribute('data-diff-id') !== key.diffId) continue;
      if (key.editIndex !== undefined && (candidate.getAttribute('data-changes-edit-index') || '') !== key.editIndex) continue;
      if (typeof candidate.focus === 'function') { candidate.focus({ preventScroll: true }); return true; }
    }
    if (key.diffId) {
      const fallback = Array.from(container.querySelectorAll('[data-file-diff-toggle]'))
        .find((el) => el.getAttribute('data-diff-id') === key.diffId);
      if (fallback && typeof fallback.focus === 'function') { fallback.focus({ preventScroll: true }); return true; }
    }
    return false;
  }

  function isTyping(target) {
    return Boolean(target && typeof target.closest === 'function' && target.closest(TYPING_SELECTOR));
  }

  // The key an arrow, Home or End press moves the list focus to ('' for any other key).
  function nextItemKey(keys, index, key) {
    if (key === 'ArrowDown') return keys[Math.min(keys.length - 1, index + 1)];
    if (key === 'ArrowUp') return keys[Math.max(0, index - 1)];
    if (key === 'Home') return keys[0];
    if (key === 'End') return keys[keys.length - 1];
    return '';
  }

  // The turn's current Undo / Redo button, if it has one.
  function findTurnAction(mountEl, turnId) {
    return Array.from(mountEl.querySelectorAll('[data-changes-undo], [data-changes-redo]')).find((el) => (
      el.getAttribute('data-changes-undo') === turnId || el.getAttribute('data-changes-redo') === turnId)) || null;
  }

  function scrollTurnIntoView(mountEl, turnId) {
    const block = Array.from(mountEl.querySelectorAll('[data-changes-turn-block]'))
      .find((el) => el.getAttribute('data-changes-turn-block') === turnId);
    if (block && typeof block.scrollIntoView === 'function') block.scrollIntoView({ block: 'nearest' });
  }

  // One file's hunks as unified patch text; '' when there is nothing to show.
  function buildUnifiedPatch(path, hunks) {
    const list = Array.isArray(hunks) ? hunks : [];
    if (!path || !list.length) return '';
    const parts = [`--- a/${path}`, `+++ b/${path}`];
    for (const hunk of list) {
      parts.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
      for (const line of Array.isArray(hunk.lines) ? hunk.lines : []) parts.push(String(line));
    }
    return parts.join('\n') + '\n';
  }

  // The window-bound services the actions need; deps override them (tests).
  function resolveServices(win, deps) {
    return {
      writeClipboard: deps.writeClipboard || ((text) => win.jennyShell.clipboard.writeText(text)),
      insertIntoComposer: deps.insertIntoComposer || ((payload) => win.rendererComposerInsert.insertIntoComposer(payload)),
      showToast: deps.showToast || ((message) => win.rendererSuggestedChangesHost?.showToastMessage?.(message)),
    };
  }

  // "Copy diff" and "Ask Jenny about this file" for a file row's path menu.
  function buildFileMenuItems({ path, hunks, windowRef, panelCodeActions, ...deps }) {
    const services = resolveServices(windowRef, deps);
    const jt = deps.jt || defaultJt;
    const patch = buildUnifiedPatch(path, hunks);
    return [
      { separator: true },
      {
        label: jt('panelCode.copyDiff', 'Copy diff'),
        disabled: !patch,
        action: () => Promise.resolve().then(() => services.writeClipboard(patch))
          .catch(() => services.showToast(jt('panelCode.copyFailed', 'Couldn’t copy'))),
      },
      {
        label: jt('panelCode.askAboutFile', 'Ask Jenny about this file'),
        action: () => {
          const text = (panelCodeActions || windowRef.rendererPanelCodeActions).formatAskReference({ path });
          if (services.insertIntoComposer({ text }) === false) services.showToast(jt('panelCode.noComposer', 'Open a chat to ask Jenny'));
        },
      },
    ];
  }

  /**
   * @param {object} deps
   * @param {() => (object|null)} deps.getLedgerDetail the ledger detail page's { path, changeId, change } or null
   * @param {(path: string) => (Array|null)} deps.getWorkingTreeHunks parsed hunks of a Working tree file
   * @param {(path: string) => void} deps.openWorkingTreeFile
   * @param {(changeId: string) => void} [deps.openLedgerChange]
   * @param {object} [deps.panelCodeActions] defaults to the window's rendererPanelCodeActions
   * @param {object} [deps.panelCodeFind] defaults to the window's rendererPanelCodeFind
   * @param {object} [deps.contextMenu] @param {Function} [deps.log] @param {Function} [deps.jt]
   */
  function createChangesPageActions(deps = {}) {
    const jt = typeof deps.jt === 'function' ? deps.jt : defaultJt;
    let current = null;

    function dispose() {
      if (!current) return;
      const { pageEl, listeners, codeActions, find } = current;
      current = null;
      for (const [name, handler] of listeners) pageEl.removeEventListener(name, handler);
      codeActions.dispose();
      find.dispose();
    }

    // Each page element is attached once; a new element replaces the old attachment.
    function attach(pageEl) {
      if (current && current.pageEl === pageEl) return;
      dispose();
      const doc = pageEl.ownerDocument;
      const win = doc.defaultView;
      const services = resolveServices(win, deps);
      const codeActions = (deps.panelCodeActions || win.rendererPanelCodeActions).createPanelCodeActions({
        documentRef: doc, jt, log: deps.log, contextMenu: deps.contextMenu, ...services,
      });
      const find = (deps.panelCodeFind || win.rendererPanelCodeFind).createPanelCodeFind({
        documentRef: doc, windowRef: win, jt, textField: win.inventoryTextField, actionButton: win.inventoryActionButton,
      });

      function resolveFile(rowEl) {
        const active = doc.activeElement;
        const anchor = rowEl || (active && pageEl.contains(active) ? active : null);
        // Working tree and Whole branch rows are `wt:` rows; This chat inline rows are `tc:` rows.
        const working = pageEl.dataset.changesScope === 'working_tree' || pageEl.dataset.changesScope === 'branch';
        let fileEl = anchor ? anchor.closest(WORKING_TREE_FILE) : null;
        if (!fileEl && !rowEl && working) fileEl = pageEl.querySelector(WORKING_TREE_FILE);
        if (fileEl) return { source: 'working_tree', path: fileEl.getAttribute('data-diff-id').slice(3) };
        if (!working) {
          let tcEl = anchor ? anchor.closest(THIS_CHAT_FILE) : null;
          if (!tcEl && !rowEl) tcEl = pageEl.querySelector(THIS_CHAT_FILE);
          if (tcEl && typeof deps.getLedgerFile === 'function') {
            const info = deps.getLedgerFile(tcEl.getAttribute('data-diff-id').slice(3));
            if (info && info.path) return { source: 'ledger', path: info.path, detail: info };
          }
        }
        // Fallback for suggestion detail page or legacy ledger detail.
        const detail = working ? null : deps.getLedgerDetail?.();
        return detail && detail.path ? { source: 'ledger', path: detail.path, detail } : { source: '', path: '' };
      }

      const adapter = {
        kind: 'diff',
        getPath: (rowEl) => resolveFile(rowEl).path,
        getLanguageId: (rowEl) => rowEl?.querySelector('.diff-content[data-language-id]')?.getAttribute('data-language-id') || '',
        copyDiff: (rowEl) => {
          const file = resolveFile(rowEl);
          return buildUnifiedPatch(file.path, file.source === 'working_tree' ? deps.getWorkingTreeHunks(file.path) : file.detail?.change?.hunks);
        },
        // Neither open path takes a line, so the file opens at its top.
        openInIde: (_line, rowEl) => {
          const file = resolveFile(rowEl);
          if (file.source === 'working_tree') deps.openWorkingTreeFile(file.path);
          else if (file.detail?.changeId || file.path) deps.openLedgerChange?.(file.detail?.changeId || '', { path: file.path });
        },
        openFileAtLine: (line, rowEl) => {
          win.dispatchEvent(new win.CustomEvent(OPEN_FILE_EVENT, {
            detail: { path: resolveFile(rowEl).path, line }, bubbles: true, cancelable: true,
          }));
        },
      };

      // Runs before the shared handlers (registered after it on the same element) and
      // withholds the events that are not theirs: a text field's own Ctrl+A / Ctrl+F,
      // a menu a row or the view already opened, and the menu where there is no file.
      const onGuard = (event) => {
        if (event.type === 'contextmenu') {
          if (event.defaultPrevented || !event.target.closest('.diff-hunk')) event.stopImmediatePropagation();
          return;
        }
        const key = String(event.key || '');
        const menuKey = key === 'ContextMenu' || (key === 'F10' && event.shiftKey);
        const textKey = (event.ctrlKey || event.metaKey) && (key.toLowerCase() === 'a' || key.toLowerCase() === 'f');
        if (!menuKey && !textKey) return;
        if (isTyping(event.target) || (menuKey && (event.defaultPrevented || !resolveFile(null).path))) event.stopImmediatePropagation();
      };

      function stepFile(direction) {
        const headers = Array.from(pageEl.querySelectorAll(FILE_HEADERS));
        if (!headers.length) {
          // The ledger's detail page has no list: its Previous / Next buttons step.
          pageEl.querySelector(`[data-changes-step="${direction}"]`)?.click();
          return;
        }
        const active = doc.activeElement;
        const own = active && pageEl.contains(active)
          ? (active.closest(FILE_HEADERS) || active.closest('.file-diff')?.querySelector('[data-file-diff-toggle]'))
          : null;
        const index = headers.indexOf(own);
        const next = index < 0
          ? headers[direction > 0 ? 0 : headers.length - 1]
          : headers[Math.min(headers.length - 1, Math.max(0, index + direction))];
        next.focus();
        next.scrollIntoView({ block: 'nearest' });
      }

      const onBracket = (event) => {
        const key = event.key;
        if ((key !== '[' && key !== ']') || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented || isTyping(event.target)) return;
        event.preventDefault();
        stepFile(key === ']' ? 1 : -1);
      };

      const listeners = [['contextmenu', onGuard], ['keydown', onGuard], ['keydown', onBracket]];
      for (const [name, handler] of listeners) pageEl.addEventListener(name, handler);
      codeActions.attach(pageEl, adapter);
      // Collapsed Working tree files have no rows until they are expanded, so find skips them.
      find.attach(pageEl, { rowSelector: '.diff-line', textSelector: '.diff-content' });
      current = { pageEl, listeners, codeActions, find };
    }

    return { attach, dispose };
  }

  // "?" tooltip popover mounted outside <ul role="listbox"> for valid ARIA.
  function createTooltipPopover({ getMountEl, getItemElements, getElementKey, getText }) {
    let popover = null;
    let anchor = null;

    function close() {
      if (anchor) anchor.removeAttribute('aria-describedby');
      anchor = null;
      if (popover && popover.parentNode) popover.parentNode.removeChild(popover);
      popover = null;
    }

    function open(key) {
      close();
      const mountEl = getMountEl();
      const text = getText(key);
      const target = getItemElements().find((el) => getElementKey(el) === key);
      const container = mountEl && mountEl.querySelector('.changes-view');
      if (!text || !target || !container) return;
      const doc = mountEl.ownerDocument;
      popover = doc.createElement('div');
      popover.className = 'changes-popover';
      popover.setAttribute('role', 'tooltip');
      popover.id = 'changes-popover';
      popover.textContent = text;
      target.setAttribute('aria-describedby', popover.id);
      anchor = target;
      container.appendChild(popover);
    }

    function handleFocusOut(event) {
      const mountEl = getMountEl();
      if (popover && mountEl && !mountEl.contains(event.relatedTarget)) close();
    }

    return { close, open, isOpen: () => Boolean(popover), handleFocusOut };
  }

  function createChangesViewEvents(ctx) {
    const SUGGESTION_PREFIX = ctx.suggestionPrefix || 's:';

    function handleSuggestedClick(target) {
      if (ctx.actions.handleClick(target)) return true;
      if (target.closest('[data-changes-show-history]')) { ctx.onShowHistory(); return true; }
      if (target.closest('[data-changes-show-suggested]')) { ctx.onShowSuggested(); return true; }
      if (target.closest('[data-changes-back-to-chat]')) { ctx.onBackToChatClick(); return true; }
      const explain = target.closest('[data-changes-explain]');
      if (explain) {
        ctx.togglePopover(SUGGESTION_PREFIX + explain.getAttribute('data-changes-explain'));
        return true;
      }
      return false;
    }

    function handleClick(event) {
      const mountEl = ctx.getMountEl();
      const target = event.target;
      if (!target || typeof target.closest !== 'function' || !mountEl || !mountEl.contains(target)) return;
      const barHost = target.closest('[data-changes-bar-host]');
      if (barHost) { const bar = ctx.getBar(); if (bar) bar.handleClick(event, barHost); return; }
      if (handleSuggestedClick(target)) return;
      const undo = ctx.getUndo();
      for (const [attr, method] of [['data-changes-undo', 'openUndo'], ['data-changes-redo', 'redo']]) {
        const control = target.closest(`[${attr}]`);
        if (!control || control.disabled || !undo || typeof undo[method] !== 'function') continue;
        const turn = ctx.getTurns().find((item) => item.turnId === control.getAttribute(attr));
        if (turn) undo[method](turn, ctx.undoOptions(turn));
        return;
      }
      if (target.closest('[data-changes-back]')) { ctx.showList(); return; }
      const editStep = target.closest('[data-changes-edit-step]');
      if (editStep) {
        ctx.selectEdit(editStep.getAttribute('data-changes-edit-step'), Number(editStep.getAttribute('data-changes-edit-index')));
        return;
      }
      const gitLink = target.closest('[data-changes-open-git]');
      if (gitLink) { if (ctx.openInGit) ctx.openInGit(gitLink.getAttribute('data-changes-open-git')); return; }
      const workspaceLink = target.closest('[data-changes-open-workspace]');
      if (workspaceLink && ctx.openInWorkspace) {
        ctx.openInWorkspace(workspaceLink.getAttribute('data-changes-open-workspace'), {
          path: workspaceLink.getAttribute('data-changes-file-path') || '',
          sessionId: ctx.getSessionId(),
        });
        return;
      }
      const diffToggle = target.closest('[data-file-diff-toggle]');
      if (diffToggle) {
        const diffId = String(diffToggle.getAttribute('data-diff-id') || '');
        if (diffId.startsWith('tc:')) ctx.toggleFile(diffId.slice(3));
        return;
      }
      const item = target.closest('[data-changes-item]');
      if (item) ctx.openItem(item.getAttribute('data-changes-item'));
    }

    function handleInput(event) {
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      if (target.closest('[data-changes-tc-filter-input]')) {
        ctx.onFilterInput(String(target.value || '').slice(0, 200));
        return;
      }
      const barHost = target.closest('[data-changes-bar-host]');
      const bar = ctx.getBar();
      if (barHost && bar) bar.handleInput(event, barHost);
    }

    function handleKeydown(event) {
      const mountEl = ctx.getMountEl();
      if (!mountEl || !mountEl.contains(event.target)) return;
      if (event.key === 'Escape' && ctx.isFilterOpen() && event.target.closest?.('[data-changes-tc-filter-input]')) {
        event.preventDefault();
        if (typeof event.stopPropagation === 'function') event.stopPropagation();
        if (ctx.getFilter()) {
          const input = mountEl.querySelector('[data-changes-tc-filter-input]');
          if (input) input.value = '';
          ctx.onFilterInput('');
          return;
        }
        ctx.toggleFilter();
        return;
      }
      const bar = ctx.getBar();
      if (ctx.getMode() === 'suggestion' && bar) {
        const barHost = mountEl.querySelector('[data-changes-bar-host]');
        if (barHost && bar.handleKeydown(event, barHost)) return;
      }
      if (isTyping(event.target) || ctx.actions.handleKeydown(event)) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === 'Escape') {
        if (ctx.popover.isOpen()) { ctx.popover.close(); event.preventDefault(); return; }
        if (ctx.getMode() === 'suggestion') { ctx.showList(); event.preventDefault(); }
        return;
      }
      const item = event.target.closest && (
        event.target.closest('[data-changes-item]')
        || (ctx.host === 'panel' && ctx.getMode() === 'history' ? event.target.closest('[data-file-diff-toggle]') : null)
      );
      if (!item) return;
      const els = ctx.itemElements();
      const keys = els.map(ctx.elementKey);
      const index = keys.indexOf(ctx.elementKey(item));
      const next = nextItemKey(keys, index, event.key);
      if ((event.key === 'Enter' || event.key === ' ') && item.hasAttribute('data-changes-item')) {
        event.preventDefault();
        ctx.openItem(keys[index]);
        return;
      } else if (event.key === '?') {
        event.preventDefault();
        ctx.togglePopover(keys[index]);
        return;
      }
      if (next) {
        event.preventDefault();
        ctx.moveFocus(next);
      }
    }

    return { handleClick, handleInput, handleKeydown };
  }

  function createListFocusHelper({ host, getMountEl, getMode, getFocusKey, setFocusKey, closePopover }) {
    function itemElements() {
      const mountEl = getMountEl();
      if (!mountEl) return [];
      const selector = host === 'panel' && getMode() === 'history' ? '[data-file-diff-toggle]' : '[data-changes-item]';
      return Array.from(mountEl.querySelectorAll(selector));
    }

    function elementKey(el) {
      if (!el) return '';
      if (el.hasAttribute('data-changes-item')) return el.getAttribute('data-changes-item') || '';
      const diffId = el.getAttribute('data-diff-id') || '';
      return diffId.startsWith('tc:') ? diffId.slice(3) : diffId;
    }

    function focusCurrent() {
      const mountEl = getMountEl();
      if (!mountEl) return;
      const key = getFocusKey();
      const target = itemElements().find((el) => elementKey(el) === key)
        || itemElements()[0]
        || mountEl.querySelector('[data-changes-back]')
        || mountEl.querySelector('.changes-view');
      if (target && typeof target.focus === 'function') target.focus();
    }

    function moveFocus(nextKey) {
      if (!nextKey) return;
      const listMode = getMode() !== 'history' || host !== 'panel';
      for (const el of itemElements()) {
        const isTarget = elementKey(el) === nextKey;
        if (listMode) el.setAttribute('tabindex', isTarget ? '0' : '-1');
        if (isTarget) el.focus();
      }
      setFocusKey(nextKey);
      closePopover();
    }

    function focusTurnAction(turnId) {
      const mountEl = getMountEl();
      const target = mountEl && (findTurnAction(mountEl, turnId) || mountEl.querySelector('.changes-view'));
      if (target && typeof target.focus === 'function') target.focus();
    }

    return { itemElements, elementKey, focusCurrent, moveFocus, focusTurnAction };
  }

  function createElapsedTimer({ getMountEl, formatElapsed, setIntervalFn, clearIntervalFn }) {
    let timer = null;
    function sync(active) {
      if (active && !timer && typeof setIntervalFn === 'function') {
        timer = setIntervalFn(() => {
          const mountEl = getMountEl();
          const el = mountEl && mountEl.querySelector('[data-changes-elapsed-start]');
          const start = el ? Number(el.getAttribute('data-changes-elapsed-start')) : 0;
          if (el && start) el.textContent = formatElapsed(Date.now() - start);
        }, 1000);
      } else if (!active && timer) {
        clearIntervalFn(timer);
        timer = null;
      }
    }
    function stop() { sync(false); }
    return { sync, stop };
  }

  function frameBatch(win) {
    return { pending: true, cancel() { win.cancelAnimationFrame(this.frame); this.pending = false; } };
  }

  function fillRows(root, jobs) {
    const win = root.ownerDocument.defaultView;
    const batch = frameBatch(win);
    const slots = Array.from(root.querySelectorAll('.changes-row-loading, .changes-diff-loading'));
    const priority = slots.findIndex(slot => slot.classList.contains('changes-diff-loading'));
    let index = 0;
    function fill() {
      if (!root.isConnected) { batch.pending = false; return; }
      const deadline = win.performance.now() + 6;
      while (index < jobs.length) {
        const i = index++;
        if (i !== priority) slots[i].outerHTML = jobs[i]();
        if (win.performance.now() >= deadline) break;
      }
      batch.pending = index < jobs.length;
      if (batch.pending) batch.frame = win.requestAnimationFrame(fill);
    }
    // Give the drawer a paint before highlighting even the first diff.
    batch.frame = win.requestAnimationFrame(() => {
      batch.frame = win.requestAnimationFrame(() => {
        if (!root.isConnected) { batch.pending = false; return; }
        if (priority >= 0) slots[priority].outerHTML = jobs[priority]();
        batch.frame = win.requestAnimationFrame(fill);
      });
    });
    return batch;
  }

  // A line probe may finish while the rest of the turn is still being painted.
  function refreshDiff(root, change, getChange, renderBody) {
    if (!root || !renderBody) return;
    const key = `${change.turnId}::${change.fileKey}`;
    const current = getChange(key);
    if (!current || current.afterHash !== change.afterHash || current.changeId !== change.changeId) return;
    const row = Array.from(root.querySelectorAll('.file-diff[data-expanded="true"]'))
      .find(el => el.dataset.diffId === `tc:${key}`);
    const body = row?.querySelector('.file-diff-body');
    if (!body || body.querySelector('.changes-diff-loading')) return;
    const html = renderBody(current);
    if (!html) return;
    const bar = body.querySelector('.changes-edit-bar');
    body.innerHTML = html;
    if (bar) body.prepend(bar);
  }

  function resolveChangesViewDeps(deps = {}) {
    const noop = function () {};
    const fn = (value, fallback = null) => (typeof value === 'function' ? value : fallback);
    return {
      host: deps.host === 'panel' ? 'panel' : 'dock',
      getTurnViewModels: fn(deps.getTurnViewModels, () => []),
      buildLedger: fn(deps.buildLedger),
      getSessionId: fn(deps.getSessionId, () => ''),
      getWorkspaceId: fn(deps.getWorkspaceId, () => ''),
      getTurnTime: fn(deps.getTurnTime),
      openChangeDiff: fn(deps.openChangeDiff, noop),
      openSuggestionDiff: fn(deps.openSuggestionDiff),
      openInWorkspace: fn(deps.openInWorkspace),
      getGitState: fn(deps.getGitState),
      subscribeGit: fn(deps.subscribeGit),
      openInGit: fn(deps.openInGit),
      onBackToChat: fn(deps.onBackToChat, noop),
      onHeaderStateChange: fn(deps.onHeaderStateChange, noop),
      getUndo: fn(deps.getUndoController, () => deps.undoController || null),
      getClient: fn(deps.getSuggestedClient, () => globalThis.rendererSuggestedChangesClient?.getSharedClient?.() || null),
      createBar: fn(deps.createBarController, (options) => globalThis.rendererSuggestionBarController?.createSuggestionBarController?.(options) || null),
      appendClientLog: fn(deps.appendClientLog, noop),
      setIntervalFn: fn(deps.setInterval, globalThis.setInterval),
      clearIntervalFn: fn(deps.clearInterval, globalThis.clearInterval),
    };
  }

  return {
    buildFileMenuItems, buildUnifiedPatch, captureFocusKey, createChangesPageActions, createChangesViewEvents,
    createElapsedTimer, createListFocusHelper, createTooltipPopover, filterHistoryTurns, findTurnAction, isTyping,
    fillRows, refreshDiff, nextItemKey, resolveChangesViewDeps, restoreFocusKey, scrollTurnIntoView,
  };
});
