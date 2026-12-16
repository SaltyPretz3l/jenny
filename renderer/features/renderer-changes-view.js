/* renderer/features/renderer-changes-view.js
 * Changes view controller (row 34 S5; suggested changes row 35 W2; This chat
 * inline diffs spec 2026-12-11). One instance per host: the IDE chat dock's
 * "Changes" tab or the chat side panel's code_review mode. Builds the History
 * model from the change ledger and, while a Propose batch is waiting, the
 * suggested-changes state from the shared suggestions client; renders through
 * renderer-changes-view-render.js and owns inline expand/collapse, multi-edit
 * selection, filtering, keyboard navigation, and the finish summary.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./renderer-changes-view-render'),
      require('./renderer-changes-history-model'),
      require('./renderer-suggested-changes-model'),
      require('./renderer-changes-suggested-actions'),
      require('./renderer-changes-view-actions')
    );
    return;
  }
  root.rendererChangesView = factory(root.rendererChangesViewRender, root.rendererChangesHistoryModel, root.rendererSuggestedChangesModel, root.rendererChangesSuggestedActions, root.rendererChangesViewActions);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (viewRender, historyModel, suggestedModel, suggestedActions, viewActions) {
  'use strict';

  const SUGGESTION_PREFIX = 's:';
  const MAX_EXPAND_ALL = 40;

  function createChangesView(deps = {}) {
    const {
      host, getTurnViewModels, buildLedger, getSessionId, getWorkspaceId, getTurnTime, openChangeDiff,
      openSuggestionDiff, openInWorkspace, getGitState, subscribeGit, openInGit, onBackToChat, onHeaderStateChange,
      getUndo, getClient, createBar, appendClientLog, setIntervalFn, clearIntervalFn,
    } = viewActions.resolveChangesViewDeps(deps);
    const render = viewRender.createChangesViewRender({
      escapeHtml: deps.escapeHtml,
      formatTime: deps.formatTime,
      actionButton: deps.actionButton,
      renderDiffBody: deps.renderDiffBody,
      fileDiffView: deps.fileDiffView,
      codeHighlight: deps.codeHighlight,
    });

    let mountEl = null;
    let disposed = false;
    let sessionId = '';
    // history | suggested | suggestion (panel, one suggestion) | finish
    let mode = 'history';
    let showHistory = false;
    let selectedKey = '';
    let focusKey = '';
    let detail = null;
    let changesByKey = new Map();
    let filesByKey = new Map();
    let expandedKeys = new Set();
    let initializedExpand = false;
    let activeEditByKey = new Map();
    let filterOpen = false;
    let filter = '';
    let lastHistory = { turns: [] };
    let lastSuggested = null;
    let lastBatchIds = [];
    let finish = null;
    let lastHtml = '';
    let lastRenderMemo = null;
    let bar = null;
    let unsubscribe = null;
    let unsubscribeGit = null;
    let uiRev = 0;
    let rows = null;

    function activeChangeForKey(key) {
      const entry = filesByKey.get(key);
      if (entry && Array.isArray(entry.file.edits) && entry.file.edits.length) {
        const raw = activeEditByKey.get(key);
        const idx = Number.isInteger(raw) && raw >= 0 && raw < entry.file.edits.length ? raw : entry.file.edits.length - 1;
        return entry.file.edits[idx];
      }
      return changesByKey.get(key) || null;
    }

    const actions = suggestedActions.createSuggestedActions({
      getClient, getSessionId: () => sessionId,
      getRow: (id) => (lastSuggested ? lastSuggested.rows.find((row) => row.id === id) || null : null),
      contextMenu: deps.contextMenu, storage: deps.storage,
      getFilePath: (key) => filesByKey.get(key)?.file.path || '',
      getFileChange: host === 'panel' ? (key) => activeChangeForKey(key) : null,
      appendClientLog,
    });

    function resetForSession(nextSessionId) {
      sessionId = nextSessionId;
      mode = 'history';
      showHistory = false;
      selectedKey = '';
      focusKey = '';
      detail = null;
      finish = null;
      lastBatchIds = [];
      expandedKeys = new Set();
      initializedExpand = false;
      activeEditByKey = new Map();
      filterOpen = false;
      filter = '';
      lastRenderMemo = null;
      closePopover();
    }

    function buildHistory(turns) {
      const ledger = buildLedger
        ? buildLedger(turns, { sessionId, workspaceId: getWorkspaceId() })
        : { changes: [], notices: [] };
      changesByKey = new Map();
      for (const change of Array.isArray(ledger.changes) ? ledger.changes : []) {
        changesByKey.set(`${change.turnId}::${change.fileKey}`, change);
      }
      const history = historyModel.buildChangesHistory(ledger, turns, { getTurnTime });
      const applied = suggestedModel.buildAppliedHistory(suggestedList(), { workspaceId: getWorkspaceId() });
      for (const change of applied.changes) changesByKey.set(`${change.turnId}::${change.fileKey}`, change);
      if (applied.turns.length) history.turns = [...history.turns, ...applied.turns].sort((a, b) => (b.timeMs || 0) - (a.timeMs || 0));
      filesByKey = new Map();
      const undo = getUndo();
      for (const turn of history.turns) {
        turn.canUndo = undo && typeof undo.canUndoTurn === 'function' ? undo.canUndoTurn(turn, sessionId) : false;
        for (const file of turn.files) filesByKey.set(`${turn.turnId}::${file.fileKey}`, { turn, file });
      }
      if (host === 'panel' && !initializedExpand && history.turns.length && history.turns[0].files.length) {
        initializedExpand = true;
        expandedKeys.add(`${history.turns[0].turnId}::${history.turns[0].files[0].fileKey}`);
      }
      return history;
    }

    function suggestedList() {
      const client = getClient();
      return client && sessionId ? client.get(sessionId) : null;
    }

    function buildSuggested() {
      const client = getClient();
      if (!client || !sessionId || !suggestedModel) return null;
      const list = client.get(sessionId);
      const view = suggestedModel.buildSuggestedView(list, {
        currentId: client.getCurrent(sessionId),
        activity: client.activity(sessionId),
      });
      if (view) {
        lastBatchIds = view.rows.map((row) => row.id);
      } else if (lastBatchIds.length && list) {
        const ids = new Set(lastBatchIds);
        finish = suggestedModel.buildFinishSummary(list.entries.filter((entry) => ids.has(entry.id)));
        lastBatchIds = [];
      }
      return view;
    }

    function ensureBar() {
      if (bar || disposed) return bar;
      const client = getClient();
      if (!client) return null;
      bar = createBar({ client, onNavigate: (navSessionId, id) => { if (navSessionId === sessionId) openSuggestion(id); } });
      return bar;
    }

    function subscribe() {
      if (unsubscribe) return;
      const client = getClient();
      if (!client) return;
      unsubscribe = client.subscribe((changedSessionId) => {
        if (changedSessionId === sessionId) { uiRev += 1; renderView({ force: true }); }
      });
    }

    function visibleTurns() {
      return host === 'panel' && filter ? viewActions.filterHistoryTurns(lastHistory.turns, filter) : lastHistory.turns;
    }

    function visibleFileKeys() {
      const keys = [];
      for (const turn of visibleTurns()) {
        for (const file of turn.files) keys.push(`${turn.turnId}::${file.fileKey}`);
      }
      return keys;
    }

    function itemKeys() {
      if (mode === 'suggested' && lastSuggested) return lastSuggested.rows.map((row) => SUGGESTION_PREFIX + row.id);
      return visibleFileKeys();
    }

    function resolveMode() {
      if (mode === 'suggestion') {
        const id = detail && detail.suggestionId;
        if (id && lastSuggested && lastSuggested.rows.some((row) => row.id === id)) return 'suggestion';
      }
      if (lastSuggested && !showHistory) return 'suggested';
      if (finish && !showHistory) return 'finish';
      return 'history';
    }

    function getHeaderState() {
      const totals = historyModel.summarizeHistoryTotals(lastHistory.turns);
      const cap = visibleFileKeys().slice(0, MAX_EXPAND_ALL);
      const allExpanded = cap.length > 0 && cap.every((key) => expandedKeys.has(key));
      return { ...totals, filterOpen, allExpanded };
    }

    function viewModel(undoStates) {
      const keys = itemKeys();
      if (mode === 'suggested' && lastSuggested && !keys.includes(focusKey)) {
        focusKey = SUGGESTION_PREFIX + lastSuggested.currentId;
      }
      if (!keys.includes(focusKey)) focusKey = keys.includes(selectedKey) ? selectedKey : (keys[0] || '');
      const footer = !lastSuggested ? null : (mode === 'suggested' ? lastSuggested.footer : (mode === 'history' ? { suggestedLink: true } : null));
      return {
        host,
        mode,
        history: lastHistory,
        visibleTurns: visibleTurns(),
        suggested: lastSuggested,
        finish,
        selectedKey,
        focusKey,
        detail,
        expandedKeys,
        activeEditByKey,
        filterOpen,
        filter,
        getChange: activeChangeForKey,
        canOpenInWorkspace: Boolean(openInWorkspace),
        getGitState,
        canOpenInGit: Boolean(openInGit),
        undoStates,
        footer,
      };
    }

    function inputsUnchanged(turns, list, undoSig) {
      if (!lastRenderMemo) return false;
      const m = lastRenderMemo;
      return m.sessionId === sessionId && m.uiRev === uiRev && m.list === list && m.undoSig === undoSig
        && m.turns.length === turns.length && turns.every((vm, idx) => vm === m.turns[idx]);
    }

    function renderView({ force = false, contentOnly = false, target = null } = {}) {
      if (disposed || !mountEl) return;
      const nextSessionId = String(getSessionId() || '');
      if (nextSessionId !== sessionId) resetForSession(nextSessionId);
      const turns = getTurnViewModels() || [];
      const list = suggestedList();
      const undo = getUndo();
      const undoStates = undo && typeof undo.getUndoStates === 'function' ? undo.getUndoStates(sessionId) : {};
      const undoSig = JSON.stringify(undoStates);
      if (!force && !contentOnly && mountEl.querySelector('.changes-view') && inputsUnchanged(turns, list, undoSig)) {
        renderBar();
        return;
      }
      lastRenderMemo = { sessionId, uiRev, list, undoSig, turns: turns.slice() };
      if (target && host === 'panel') initializedExpand = true;
      lastHistory = buildHistory(turns);
      if (target) selectTarget(target);
      lastSuggested = buildSuggested();
      mode = resolveMode();
      if (mode === 'suggestion') syncSuggestionDetail();
      if (mode !== 'suggestion') detail = null;
      const vm = viewModel(undoStates);
      const progressive = target || rows?.pending;
      rows?.cancel();
      rows = null;
      if (progressive && !contentOnly && mode === 'history' && host === 'panel' && filesByKey.size >= 12 && mountEl.ownerDocument.defaultView?.requestAnimationFrame) {
        vm.pendingRows = [];
      }
      syncElapsedTimer();
      onHeaderStateChange(getHeaderState());

      // Typing in the inline filter input updates only the list region so caret/IME never reset.
      const contentRegion = contentOnly && host === 'panel' && mode === 'history'
        ? mountEl.querySelector('[data-changes-tc-region="content"]')
        : null;
      if (contentRegion) {
        contentRegion.innerHTML = render.buildHistoryContentHtml(vm);
        lastHtml = '';
        return;
      }

      const html = render.buildViewHtml(vm);
      if (!vm.pendingRows && html === lastHtml && mountEl.querySelector('.changes-view')) {
        renderBar();
        return;
      }
      lastHtml = vm.pendingRows ? '' : html;
      const doc = mountEl.ownerDocument;
      const hadFocus = Boolean(doc && mountEl.contains(doc.activeElement));
      const savedFocus = hadFocus ? viewActions.captureFocusKey(doc.activeElement) : null;
      const scroller = mountEl.querySelector('.changes-view-scroll');
      const scrollTop = scroller ? scroller.scrollTop : 0;
      closePopover();
      mountEl.innerHTML = html;
      if (vm.pendingRows) rows = viewActions.fillRows(mountEl, vm.pendingRows);
      const nextScroller = mountEl.querySelector('.changes-view-scroll');
      if (nextScroller) nextScroller.scrollTop = scrollTop;
      renderBar();
      if (hadFocus && !viewActions.restoreFocusKey(mountEl, savedFocus)) focusCurrent();
    }

    const suggestionDetail = (id) => suggestedModel.buildSuggestionDetail(suggestedList(), lastSuggested, id);

    function syncSuggestionDetail() {
      const next = suggestionDetail(detail.suggestionId);
      if (next.revision !== detail.revision || next.index !== detail.index || next.total !== detail.total) detail = next;
    }

    function renderBar() {
      if (mode !== 'suggestion' || !mountEl || !detail) return;
      const barHost = mountEl.querySelector('[data-changes-bar-host]');
      const controller = ensureBar();
      if (!barHost || !controller) return;
      controller.render(barHost, { sessionId, id: detail.suggestionId, revision: detail.revision });
    }

    const elapsedTimerCtrl = viewActions.createElapsedTimer({
      getMountEl: () => mountEl,
      formatElapsed: (ms) => render.formatElapsed(ms),
      setIntervalFn,
      clearIntervalFn,
    });
    const syncElapsedTimer = () => elapsedTimerCtrl.sync(Boolean(mode === 'suggested' && lastSuggested && lastSuggested.footer && lastSuggested.footer.activity));

    const listFocus = viewActions.createListFocusHelper({
      host,
      getMountEl: () => mountEl,
      getMode: () => mode,
      getFocusKey: () => focusKey,
      setFocusKey: (nextKey) => { focusKey = nextKey; },
      closePopover: () => closePopover(),
    });
    const { itemElements, elementKey, focusCurrent, moveFocus, focusTurnAction } = listFocus;

    function openSuggestion(id) {
      const client = getClient();
      if (!client || !id) return;
      client.setCurrent(sessionId, id);
      selectedKey = SUGGESTION_PREFIX + id;
      focusKey = selectedKey;
      uiRev += 1;
      if (host === 'panel') {
        detail = suggestionDetail(id);
        mode = 'suggestion';
        renderView({ force: true });
        return;
      }
      renderView({ force: true });
      if (openSuggestionDiff) {
        Promise.resolve(openSuggestionDiff(sessionId, id)).catch((error) => {
          appendClientLog('WARN', 'changes_view.open_suggestion_failed', { message: String(error && error.message || error) });
        });
      }
    }

    function toggleFile(key) {
      if (!filesByKey.has(key)) return;
      selectedKey = key;
      focusKey = key;
      if (expandedKeys.has(key)) expandedKeys.delete(key);
      else expandedKeys.add(key);
      uiRev += 1;
      renderView({ force: true });
    }

    function selectEdit(key, index) {
      const entry = filesByKey.get(key);
      if (!entry || !Array.isArray(entry.file.edits) || index < 0 || index >= entry.file.edits.length) return;
      activeEditByKey.set(key, index);
      uiRev += 1;
      renderView({ force: true });
    }

    function toggleFilter() {
      if (host !== 'panel') return;
      filterOpen = !filterOpen;
      if (!filterOpen) filter = '';
      uiRev += 1;
      renderView({ force: true });
      if (filterOpen) {
        const input = mountEl && mountEl.querySelector('[data-changes-tc-filter-input]');
        if (input && typeof input.focus === 'function') input.focus();
      } else {
        const btn = mountEl && mountEl.closest && mountEl.closest('.changes-detail-page')?.querySelector?.('[data-changes-wt-filter-toggle]');
        if (btn && typeof btn.focus === 'function') btn.focus();
      }
    }

    function toggleExpandAll() {
      if (host !== 'panel') return;
      const keys = visibleFileKeys();
      const cap = keys.slice(0, MAX_EXPAND_ALL);
      if (cap.length > 0 && cap.every((key) => expandedKeys.has(key))) {
        for (const key of keys) expandedKeys.delete(key);
      } else {
        for (const key of cap) expandedKeys.add(key);
      }
      uiRev += 1;
      renderView({ force: true });
    }

    function openItem(key) {
      if (String(key).startsWith(SUGGESTION_PREFIX)) { openSuggestion(String(key).slice(SUGGESTION_PREFIX.length)); return; }
      if (host === 'panel') { toggleFile(key); return; }
      const change = activeChangeForKey(key);
      if (!change) return;
      selectedKey = key;
      focusKey = key;
      uiRev += 1;
      renderView({ force: true });
      Promise.resolve(openChangeDiff(change)).catch((error) => {
        appendClientLog('WARN', 'changes_view.open_diff_failed', { message: String(error && error.message || error) });
      });
    }

    function showList() {
      mode = 'history';
      detail = null;
      uiRev += 1;
      renderView({ force: true });
      focusCurrent();
    }

    const popoverCtrl = viewActions.createTooltipPopover({
      getMountEl: () => mountEl,
      getItemElements: itemElements,
      getElementKey: elementKey,
      getText: popoverText,
    });
    const closePopover = () => popoverCtrl.close();

    function popoverText(key) {
      if (String(key).startsWith(SUGGESTION_PREFIX)) {
        const id = String(key).slice(SUGGESTION_PREFIX.length);
        const entry = (suggestedList()?.entries || []).find((item) => item.id === id);
        return entry ? viewRender.explainText(entry) : '';
      }
      const entry = filesByKey.get(key);
      return entry ? viewRender.writtenByText(entry.file) : '';
    }

    function undoOptions(turn) {
      return {
        sessionId,
        history: lastHistory,
        getChange: (turnId, fileKey) => activeChangeForKey(`${turnId}::${fileKey}`),
        restoreFocus: () => focusTurnAction(turn.turnId),
      };
    }

    const { handleClick, handleInput, handleKeydown } = viewActions.createChangesViewEvents({
      host,
      suggestionPrefix: SUGGESTION_PREFIX,
      actions,
      popover: popoverCtrl,
      getMountEl: () => mountEl,
      getBar: () => bar,
      getUndo,
      getTurns: () => lastHistory.turns,
      getMode: () => mode,
      getSessionId: () => sessionId,
      isFilterOpen: () => filterOpen,
      getFilter: () => filter,
      onFilterInput: (next) => { filter = next; uiRev += 1; renderView({ contentOnly: true }); },
      onShowHistory: () => { showHistory = true; mode = 'history'; uiRev += 1; renderView({ force: true }); focusCurrent(); },
      onShowSuggested: () => { showHistory = false; uiRev += 1; renderView({ force: true }); focusCurrent(); },
      onBackToChatClick: () => { finish = null; uiRev += 1; renderView({ force: true }); onBackToChat(); },
      togglePopover: (key) => { if (popoverCtrl.isOpen()) popoverCtrl.close(); else popoverCtrl.open(key); },
      undoOptions,
      showList,
      selectEdit,
      openInGit,
      openInWorkspace,
      toggleFile,
      openItem,
      toggleFilter,
      itemElements,
      elementKey,
      moveFocus,
    });
    const handleFocusOut = popoverCtrl.handleFocusOut;

    const listeners = { click: handleClick, keydown: handleKeydown, focusout: handleFocusOut, input: handleInput, contextmenu: actions.handleContextMenu };
    function mount(element, target) {
      if (disposed || !element) return;
      if (mountEl === element) return target ? reveal(target) : renderView();
      unmount();
      mountEl = element;
      for (const [name, fn] of Object.entries(listeners)) mountEl.addEventListener(name, fn);
      subscribe();
      if (subscribeGit && !unsubscribeGit) unsubscribeGit = subscribeGit(() => { uiRev += 1; renderView({ force: true }); }) || null;
      if (target) reveal(target);
      else renderView({ force: true });
    }

    function unmount() {
      if (!mountEl) return;
      rows?.cancel();
      rows = null;
      closePopover();
      for (const [name, fn] of Object.entries(listeners)) mountEl.removeEventListener(name, fn);
      if (host === 'panel') mountEl.replaceChildren();
      mountEl = null;
      finish = null;
      lastHtml = '';
      lastRenderMemo = null;
      elapsedTimerCtrl.stop();
      if (typeof unsubscribe === 'function') unsubscribe();
      unsubscribe = null;
      if (unsubscribeGit) unsubscribeGit();
      unsubscribeGit = null;
    }

    function selectTarget(target) {
      showHistory = true;
      mode = 'history';
      const turn = lastHistory.turns.find((item) => item.turnId === target.turnId) || lastHistory.turns[0];
      const file = turn?.files.find((item) => item.fileKey === target.fileKey) || turn?.files[0];
      if (!file) return;
      target.resolvedTurn = turn;
      const key = `${turn.turnId}::${file.fileKey}`;
      selectedKey = key;
      focusKey = key;
      if (host === 'panel') expandedKeys.add(key);
    }

    function reveal({ turnId = '', fileKey = '' } = {}) {
      if (!mountEl) return false;
      const target = { turnId, fileKey };
      uiRev += 1;
      renderView({ force: true, target });
      if (!target.resolvedTurn) return false;
      viewActions.scrollTurnIntoView(mountEl, target.resolvedTurn.turnId);
      focusCurrent();
      return true;
    }

    function revealSuggested({ id: wantedId = '', toolCallId = '' } = {}, retried = false) {
      if (!mountEl) return false;
      showHistory = false;
      uiRev += 1;
      renderView({ force: true });
      const client = getClient();
      if (!suggestedList() && client && sessionId && !retried) {
        const revealSession = sessionId;
        Promise.resolve(client.refresh(sessionId)).then(() => {
          if (!disposed && sessionId === revealSession) revealSuggested({ id: wantedId, toolCallId }, true);
        });
        return true;
      }
      if (!lastSuggested) return false;
      const byCall = toolCallId ? (suggestedList()?.entries || []).find((entry) => entry.tool_call_id === toolCallId) : null;
      const id = wantedId || (byCall ? byCall.id : '');
      const target = id && lastSuggested.rows.some((row) => row.id === id) ? id : lastSuggested.currentId;
      if (id && target === id) { openSuggestion(target); focusCurrent(); return true; }
      focusKey = SUGGESTION_PREFIX + target;
      uiRev += 1;
      renderView({ force: true });
      focusCurrent();
      return true;
    }

    function getFileInfo(key) {
      const entry = filesByKey.get(key);
      if (!entry) return null;
      const change = activeChangeForKey(key);
      return { path: entry.file.path, changeId: (change && change.changeId) || '', change };
    }

    function dispose() {
      unmount();
      disposed = true;
      if (bar && typeof bar.dispose === 'function') bar.dispose();
      bar = null;
    }

    return {
      dispose,
      focus: focusCurrent,
      getDetail: () => detail,
      getFileInfo,
      getHeaderState,
      getHistory: () => lastHistory,
      getMode: () => mode,
      mount,
      refreshDiff: change => viewActions.refreshDiff(mountEl, change, activeChangeForKey, deps.renderDiffBody),
      render: () => { uiRev += 1; renderView({ force: true }); },
      reveal,
      revealSuggested,
      toggleExpandAll,
      toggleFilter,
      unmount,
    };
  }

  return { createChangesView, createTurnTimeLookup: historyModel.createTurnTimeLookup };
});
