/**
 * renderer/features/renderer-subagent-rail.js
 *
 * The Helper monitor (once the Subagent Monitor) as the `subagents` mode of the artifact review panel
 * (Subagent monitor v2 plan, section 3). Row 195: it is reached from a row of the Runs tab and shows with one back
 * control, "Runs", in place of its own header and Close; the back control (and Escape) return to the Runs list. Built like the `tasks` rail:
 * the shell artifact bridge creates one, wires it to the surface controller and
 * lets `renderSplitDetail` PULL its markup through `renderSubagentsSurface`.
 *
 * This module owns:
 *  - the ONE record `state.ui.subagentMonitor = { sessionId, key, page, prior }`
 *    (opening from any pane replaces it; `prior` is the four artifact-review
 *    prefs the open displaced, restored on an explicit close);
 *  - the pull surface (`renderSubagentsSurface`): the owning pane's monitor
 *    controller hands over `{ header, body, footer }` and nothing else ever
 *    writes into the panel, and only while the mode is `subagents` and the
 *    record's session is the controller's own;
 *  - the mode-change clearing (`handleLayoutSync`): any other mode or a
 *    session switch ends the record, so the inline card resets (a hidden
 *    panel keeps it, like the other rails);
 *  - the collapse-button routing and the panel-level click/keydown forwarding.
 *
 * The pane monitor controller (renderer/chat/renderer-subagent-monitor-controller.js)
 * is the "handle": { isBoundTo(record), panelMarkup(), handleClick(event),
 * handleKeydown(event), close(), released(reason) }.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSubagentRail = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const MODE = 'subagents';
  const RUNS_MODE = 'background_tasks';
  const HELPERS_BACK = '[data-subagent-helpers-back]';
  const RUNS_BACK = '[data-subagent-runs-back]';
  const PANEL_BACK = '[data-subagent-panel-back]';
  const ORIGINS = ['helpers', 'runs', 'chat', 'session'];
  const PANEL_ID = 'artifactReviewPanel';
  const OPEN_FILE_EVENT = 'ide:open-file-at-line';
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const monitorViewOf = (win) => win?.rendererSubagentMonitorView || globalRef.rendererSubagentMonitorView
    || (typeof require === 'function' ? require('../chat/renderer-subagent-monitor-view') : null);

  function noop() {}

  function normalizePage(value) {
    return value === 'detail' ? 'detail' : 'tree';
  }

  function normalizeOrigin(value) {
    return ORIGINS.includes(value) ? value : 'chat';
  }


  function createSubagentRail(deps) {
    const d = deps || {};
    const state = d.state;
    if (!state || typeof state !== 'object') throw new Error('renderer-subagent-rail: state dep is required');
    const windowRef = d.windowRef || globalRef.window || globalRef;
    // Injected by the artifact bridge, which owns the panel lookup (no document fallback: the pane-DOM ledger).
    const panelEl = d.dom?.artifactReviewPanel || null;
    const openArtifactRail = typeof d.openArtifactRail === 'function' ? d.openArtifactRail : noop;
    const renderArtifactReviewPanel = typeof d.renderArtifactReviewPanel === 'function' ? d.renderArtifactReviewPanel : noop;
    const restoreArtifactReviewPrefs = typeof d.restoreArtifactReviewPrefs === 'function' ? d.restoreArtifactReviewPrefs : noop;
    const getPrefs = typeof d.getPrefs === 'function' ? d.getPrefs : () => state.ui?.artifactReview || {};
    const getPanelSessionId = typeof d.getPanelSessionId === 'function'
      ? () => String(d.getPanelSessionId() || '').trim()
      : () => String(state.currentSessionId || '').trim();
    const getMessages = typeof d.getMessages === 'function'
      ? d.getMessages
      : (sessionId) => state.messagesBySession?.get?.(sessionId) || [];
    const openHelper = typeof d.openHelper === 'function'
      ? d.openHelper
      : (target) => openHelperRun({ ...target, doc: windowRef?.document, panes: state.panes?.panes });
    const claimOwner = typeof d.claimOwner === 'function' ? d.claimOwner : noop;
    const onSignalsChanged = typeof d.onSignalsChanged === 'function' ? d.onSignalsChanged : noop;
    const listenerToken = `subagent-rail-${Math.random().toString(36).slice(2)}`;
    let activeHandle = null, lastSurface = null, lastMarkup = '', originalLabel = null;
    let foldOpen = true, listSessionId = '', returnScrollTop = 0, signalKey = '';
    let bound = false, disposed = false, generation = 0;

    function readHelpers(targetSessionId) {
      const sid = String(targetSessionId != null ? targetSessionId : getPanelSessionId()).trim();
      const view = sid ? monitorViewOf(windowRef) : null;
      return typeof view?.readHelperRuns === 'function' ? view.readHelperRuns(getMessages(sid), sid, windowRef?.rendererSubagentControls) : [];
    }
    const runningRows = (sid) => {
      const view = monitorViewOf(windowRef);
      return readHelpers(sid).filter((row) => row.live).map((row) => view?.helperRowData?.(row) || { id: row.id, kind: 'helper', label: row.label, detail: row.statusLabel, startedAt: row.startedAtMs || 0, canStop: false });
    };
    const runningCount = (sid) => readHelpers(sid).filter((row) => row.live).length;
    const finishedCount = (sid) => readHelpers(sid).filter((row) => !row.live).length;
    function checkSignals() {
      if (disposed) return;
      const rows = runningRows();
      const key = `${getPanelSessionId()}\n${finishedCount()}\n${rows.map((r) => `${r.id}|${r.label}|${r.detail}`).join('\n')}`;
      if (key !== signalKey) { signalKey = key; onSignalsChanged(); }
    }
    function paintList(surface) {
      const view = monitorViewOf(windowRef);
      if (typeof view?.renderHelpersList !== 'function') return false;
      prepareSurface(surface);
      const host = surface.previewContent;
      if (!host) return false;
      const sid = getPanelSessionId();
      if (sid !== listSessionId) { listSessionId = sid; returnScrollTop = 0; }
      const html = view.renderHelpersList(readHelpers(sid), { foldOpen });
      const shell = host.querySelector(':scope > .subagent-monitor-shell');
      if (html === lastMarkup && shell && shell.getAttribute('data-subagent-page') === 'list') return true;
      const prevBody = host.querySelector('.subagent-monitor-body');
      const prevScroll = prevBody && prevBody.getAttribute('data-subagent-page') === 'list' ? prevBody.scrollTop : returnScrollTop;
      const active = windowRef?.document?.activeElement;
      const focusAttr = active && host.contains(active) ? (['data-subagent-list-open', 'data-subagent-list-fold'].find((name) => active.hasAttribute?.(name)) || '') : '';
      const focusVal = focusAttr ? active.getAttribute(focusAttr) : null;
      host.innerHTML = html;
      lastMarkup = html;
      const nextBody = host.querySelector('.subagent-monitor-body');
      if (nextBody && prevScroll) nextBody.scrollTop = prevScroll;
      if (focusAttr) [...host.querySelectorAll(`[${focusAttr}]`)].find((node) => node.getAttribute(focusAttr) === focusVal)?.focus?.({ preventScroll: true });
      applyLabel(jt('chat.workbench.view.helpers', 'Helpers'));
      return true;
    }
    function refreshHelpers() {
      if (disposed) return;
      checkSignals();
      if (lastSurface && !getRecord() && isSubagentsMode() && state.ui?.artifactReview?.enabled === true) paintList(lastSurface);
    }
    function openList(options = {}) {
      if (disposed) return false;
      const owner = String(options.sessionId || '').trim();
      if (owner) claimOwner(owner);
      if (getRecord()) { generation += 1; clearRecord()?.released?.('list'); }
      lastMarkup = '';
      if (openArtifactRail(MODE, options.focus === false ? { focus: false, userAsked: true } : { userAsked: true }) !== MODE) return false;
      renderArtifactReviewPanel();
      const focusId = String(options.focusTaskId || '').trim();
      if (focusId) [...(panelEl?.querySelectorAll?.('[data-subagent-list-open]') || [])].find((node) => node.getAttribute('data-subagent-list-open') === focusId)?.focus?.({ preventScroll: true });
      return isSubagentsMode();
    }
    function openRun(id, options = {}) {
      if (disposed) return false;
      const owner = String(options.sessionId || '').trim();
      if (owner) claimOwner(owner);
      const sid = owner || getPanelSessionId();
      const targetId = String(id || options.taskId || '').trim();
      const hit = targetId ? readHelpers(sid).find((row) => row.id === targetId) : null;
      return hit ? openHelper({ sessionId: sid, key: hit.delegationKey, childKey: hit.childKey, origin: options.origin || 'helpers' }) === true : openList({ ...options, sessionId: sid });
    }
    function handleListClick(event) {
      if (event.target.closest?.('[data-subagent-list-fold]')) { event.preventDefault(); foldOpen = !foldOpen; if (lastSurface) paintList(lastSurface); return; }
      const openBtn = event.target.closest?.('[data-subagent-list-open]');
      if (!openBtn) return;
      event.preventDefault();
      returnScrollTop = Number(panelEl?.querySelector?.('.subagent-monitor-body[data-subagent-page="list"]')?.scrollTop || 0);
      const sid = getPanelSessionId();
      const hit = readHelpers(sid).find((row) => row.id === (openBtn.getAttribute('data-subagent-list-open') || ''));
      if (hit && openHelper({ sessionId: sid, key: hit.delegationKey, childKey: hit.childKey, origin: 'helpers', opener: panelEl }) !== true) {
        const region = panelEl?.querySelector?.('[data-subagent-list-announce]');
        if (region) region.textContent = jt('chat.subagentMonitor.detailsUnavailable', 'Details unavailable.');
      }
    }

    function getRecord() {
      const record = state.ui?.subagentMonitor;
      return record && typeof record === 'object' ? record : null;
    }

    function isSubagentsMode() {
      return state.ui?.artifactReview?.mode === MODE;
    }

    function setRecord(record) {
      if (!state.ui || typeof state.ui !== 'object') state.ui = {};
      state.ui.subagentMonitor = record;
    }

    // The rail mode and open state openArtifactRail displaces, read before the
    // open, and the chat the panel showed then (a takeover changes the record's
    // session, not this one).
    function snapshotPrior() {
      const review = getPrefs() || {};
      return {
        mode: review.mode && review.mode !== MODE ? String(review.mode) : 'artifact',
        enabled: review.enabled === true,
        sessionId: getPanelSessionId(),
      };
    }

    function applyLabel(label) {
      if (!panelEl?.setAttribute) return;
      if (originalLabel === null) originalLabel = panelEl.getAttribute('aria-label') || '';
      panelEl.setAttribute('aria-label', label || jt('chat.subagentMonitor.panelLabel', 'Helper monitor'));
    }

    function restoreLabel() {
      if (originalLabel === null || !panelEl?.setAttribute) return;
      if (originalLabel) panelEl.setAttribute('aria-label', originalLabel);
      else panelEl.removeAttribute('aria-label');
      originalLabel = null;
    }

    function emptySurface() {
      const host = lastSurface?.previewContent;
      if (host?.querySelector?.(':scope > .subagent-monitor-shell')) host.innerHTML = '';
    }

    // Ends the record without touching the prefs; returns the controller that held it.
    function clearRecord() {
      const handle = activeHandle;
      activeHandle = null;
      setRecord(null);
      lastMarkup = '';
      emptySurface();
      restoreLabel();
      return handle;
    }

    function drop(reason) {
      const handle = clearRecord();
      handle?.released?.(reason);
    }

    // Puts back what the open displaced. A file preview belongs to its chat:
    // if the panel now shows another session, fall back to the artifact list.
    function restore(record) {
      const prior = record.prior || {};
      let mode = !prior.mode || prior.mode === MODE ? 'artifact' : prior.mode;
      const priorSession = typeof prior.sessionId === 'string' ? prior.sessionId : record.sessionId;
      if (mode === 'file_preview' && getPanelSessionId() !== priorSession) mode = 'artifact';
      restoreArtifactReviewPrefs({ mode, enabled: prior.enabled === true });
    }

    function open(args) {
      const handle = args?.handle;
      if (disposed || !handle) return false;
      generation += 1;
      const existing = getRecord();
      const live = Boolean(existing) && isSubagentsMode();
      // A second open while the monitor shows keeps the ORIGINAL prior: the
      // snapshot of the monitor's own mode would restore into itself.
      const prior = live && existing.prior ? existing.prior : snapshotPrior();
      if (live && activeHandle && activeHandle !== handle) {
        const previous = activeHandle;
        activeHandle = null;
        previous.released?.('replaced');
      }
      activeHandle = handle;
      lastMarkup = '';
      setRecord({
        sessionId: String(args.sessionId || '').trim(),
        key: String(args.key || '').trim(),
        page: normalizePage(args.page),
        origin: normalizeOrigin(args.origin), // 'runs' keeps the Runs back header; any other origin gets Back
        prior,
      });
      const mode = openArtifactRail(MODE);
      if (mode !== MODE) {
        clearRecord();
        return false;
      }
      renderArtifactReviewPanel();
      return getRecord() !== null && activeHandle === handle;
    }

    function setPage(page) {
      const record = getRecord();
      if (record) record.page = normalizePage(page);
    }

    // Explicit close (the X, Escape, the collapse button, a disposed pane).
    function close(args) {
      const record = getRecord();
      if (!record) return false;
      if (args?.handle && activeHandle && args.handle !== activeHandle) return false;
      generation += 1;
      clearRecord();
      restore(record);
      return true;
    }

    function repaint(options = {}) {
      if (options.force) lastMarkup = '';
      if (!lastSurface || !getRecord() || !isSubagentsMode()) return false;
      return renderSubagentsSurface(lastSurface) === true;
    }

    function prepareSurface(surface) {
      const helper = (globalThis.rendererChatRightStack || (typeof require === 'function' ? require('../chat/renderer-chat-right-stack') : null))?.prepareRailPreviewSurface;
      return helper ? helper(surface) : (surface?.previewContent || surface || null);
    }

    function paint(surface, parts, record) {
      prepareSurface(surface);
      const host = surface.previewContent;
      if (!host) return;
      const page = normalizePage(record.page);
      const header = record.origin === 'helpers' ? parts.helpersHeader
        : record.origin === 'runs' ? parts.runsHeader : parts.backHeader;
      const html = `<div class="subagent-monitor-shell" data-subagent-page="${page}">${header || parts.header || ''}${parts.body || ''}${parts.footer || ''}</div>`;
      const shell = host.querySelector(':scope > .subagent-monitor-shell');
      if (html === lastMarkup && shell) return;
      const enteredDetail = page === 'detail' && shell?.getAttribute('data-subagent-page') !== 'detail';
      if (activeHandle?.preserveLiveState) activeHandle.preserveLiveState(host, () => {
        if (activeHandle.updateMarkup) activeHandle.updateMarkup(host, html);
        else host.innerHTML = html;
      });
      else host.innerHTML = html;
      lastMarkup = html;
      if (enteredDetail) host.querySelector(`${HELPERS_BACK}, ${RUNS_BACK}, ${PANEL_BACK}`)?.focus?.({ preventScroll: true }); // the row that was clicked is gone: land on Back

    }

    // The pull: called by renderSplitDetail for mode `subagents`. With a live
    // record it paints that helper's monitor; without one it paints the Helpers list.
    function renderSubagentsSurface(surface) {
      if (disposed || !surface || !isSubagentsMode()) return false;
      const record = getRecord();
      if (!record) { lastSurface = surface; return paintList(surface); }
      const handle = activeHandle;
      if (!handle || handle.isBoundTo?.(record) !== true) return false;
      const parts = handle.panelMarkup?.();
      if (!parts) return false;
      lastSurface = surface;
      paint(surface, parts, record);
      return true;
    }

    // Called by the bridge on every artifact-panel layout sync (`syncOwnerLine`).
    function handleLayoutSync(mode, visible) {
      const record = getRecord();
      if (!record) {
        if (mode === MODE && visible === true) applyLabel(jt('chat.workbench.view.helpers', 'Helpers'));
        else restoreLabel();
        return;
      }
      if (mode !== MODE) {
        drop('mode');
        return;
      }
      if (getPanelSessionId() !== record.sessionId) {
        // Helpers-list drill-in stays on the Helpers rail and switches to the new chat's list.
        if (record.origin === 'helpers') {
          drop('session');
          lastMarkup = '';
          return;
        }
        // A session switch closes like an explicit close, deferred: the
        // restore re-enters the layout sync this call is part of.
        // It stands down if anything opened or closed since, or another rail
        // mode took the panel (the safety net's own reset to artifact is fine).
        drop('session');
        const dropGeneration = ++generation;
        Promise.resolve().then(() => {
          if (disposed || generation !== dropGeneration || getRecord()) return;
          const current = state.ui?.artifactReview?.mode;
          if (current && current !== MODE && current !== 'artifact') return;
          restore(record);
        });
        return;
      }
      // A hidden panel (another view is up, or the panel is closed) keeps
      // the record, like the tasks and file-preview rails keep theirs: the
      // pull repaints when the panel shows again, and an explicit close
      // still restores the prior prefs.
      if (visible === true) applyLabel();
    }

    function openPath(link) {
      const path = String(link.getAttribute('data-chat-path-open') || '').trim();
      if (!path || typeof windowRef.CustomEvent !== 'function') return;
      const line = Number.parseInt(link.getAttribute('data-chat-path-line') || '', 10);
      windowRef.dispatchEvent?.(new windowRef.CustomEvent(OPEN_FILE_EVENT, {
        detail: { path, line: Number.isSafeInteger(line) && line > 0 ? line : null, column: null },
        bubbles: true,
        cancelable: true,
      }));
    }

    function isActive() {
      return !disposed && Boolean(getRecord()) && isSubagentsMode() && Boolean(activeHandle);
    }

    // The artifact collapse button is the sticky-dismiss collapse; in this mode
    // it closes the monitor (and restores the panel) instead.
    function handleCollapseCapture(event) {
      if (!isActive() || !event.target?.closest?.('#artifactReviewCollapseButton')) return;
      event.preventDefault();
      event.stopPropagation();
      activeHandle.close();
    }

    // Back to the Helpers list inside the Helpers rail, focused on the helper's row.
    function backToHelpers(helperId) {
      const record = getRecord();
      if (!record) return;
      const id = helperId || panelEl?.querySelector?.(HELPERS_BACK)?.getAttribute?.('data-subagent-helpers-back') || '';
      generation += 1;
      const handle = clearRecord();
      handle?.released?.('back');
      lastMarkup = '';
      renderArtifactReviewPanel();
      if (id) {
        const row = [...(panelEl?.querySelectorAll?.('[data-subagent-list-open]') || [])]
          .find((node) => node.getAttribute('data-subagent-list-open') === id);
        row?.focus?.({ preventScroll: true });
      }
    }

    // Back to the Runs list, focused on the helper's row. The list owner closes this record through the layout sync.
    function backToRuns(helperId) {
      const record = getRecord();
      if (!record) return;
      const id = helperId || panelEl?.querySelector?.(RUNS_BACK)?.getAttribute?.('data-subagent-runs-back') || '';
      const runs = windowRef.rendererBackgroundTasksPanel;
      if (typeof runs?.open === 'function') { void runs.open({ sessionId: record.sessionId, focusTaskId: id }); return; }
      if (openArtifactRail(RUNS_MODE) === RUNS_MODE) renderArtifactReviewPanel();
    }

    function handlePanelClick(event) {
      if (disposed || !isSubagentsMode() || !panelEl?.querySelector?.('.subagent-monitor-shell')?.contains?.(event.target)) return;
      if (!isActive()) {
        handleListClick(event);
        return;
      }
      const helpersBack = event.target.closest?.(HELPERS_BACK);
      if (helpersBack) {
        event.preventDefault();
        backToHelpers(helpersBack.getAttribute('data-subagent-helpers-back'));
        return;
      }
      const back = event.target.closest?.(RUNS_BACK);
      if (back) {
        event.preventDefault();
        backToRuns(back.getAttribute('data-subagent-runs-back'));
        return;
      }
      if (event.target.closest?.(PANEL_BACK)) { // Back: the view the panel showed before, or closed when there was none
        event.preventDefault();
        activeHandle.close();
        return;
      }
      const link = event.target.closest?.('[data-chat-path-open]');
      if (link) {
        event.preventDefault();
        openPath(link);
        return;
      }
      activeHandle.handleClick?.(event);
    }

    // Capture phase: the monitor answers (and preventDefaults) before the
    // artifact panel's own Escape handler could collapse or un-maximize.
    function handlePanelKeydown(event) {
      if (!isActive()) return;
      if (event.key === 'Escape' && !event.isComposing && getRecord()?.origin === 'helpers') {
        event.preventDefault();
        event.stopPropagation();
        backToHelpers();
        return;
      }
      if (event.key === 'Escape' && !event.isComposing && getRecord()?.origin === 'runs') {
        event.preventDefault();
        event.stopPropagation();
        backToRuns();
        return;
      }
      const link = event.target?.closest?.('[data-chat-path-open]');
      if (link && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault();
        openPath(link);
        return;
      }
      activeHandle.handleKeydown?.(event);
    }

    function bind() {
      if (disposed || !panelEl?.addEventListener) return;
      if (panelEl.dataset && !panelEl.dataset.subagentRailBound) {
        panelEl.dataset.subagentRailBound = listenerToken;
        panelEl.addEventListener('click', handleCollapseCapture, true);
        panelEl.addEventListener('click', handlePanelClick);
        panelEl.addEventListener('keydown', handlePanelKeydown, true);
        bound = true;
      }
      windowRef.rendererSubagentRailHost = api;
    }

    function dispose() {
      if (disposed) return;
      const handle = clearRecord();
      handle?.released?.('dispose');
      disposed = true;
      if (bound) {
        panelEl.removeEventListener('click', handleCollapseCapture, true);
        panelEl.removeEventListener('click', handlePanelClick);
        panelEl.removeEventListener('keydown', handlePanelKeydown, true);
        if (panelEl.dataset.subagentRailBound === listenerToken) delete panelEl.dataset.subagentRailBound;
        bound = false;
      }
      if (windowRef.rendererSubagentRailHost === api) delete windowRef.rendererSubagentRailHost;
    }

    const api = {
      PANEL_ID, backToHelpers, backToRuns, bind, close, dispose, finishedCount, getRecord,
      handleLayoutSync, open, openList, openRun, refreshHelpers, renderSubagentsSurface,
      repaint, runningCount, runningRows, setPage,
    };
    return api;
  }

  // Row 195 / 206 C32: a helper's row in Helpers (or Runs) opens that helper's page by id, through the monitor of the
  // pane that shows the chat (the pane's own controller builds the page from its messages), whether or not the helper's
  // card is drawn in the chat. Only the panes showing that chat are asked (pane 0 when none does, as before); false when
  // none of their monitors has that delegation.
  function openHelperRun({ doc, panes, sessionId, key, childKey, origin = 'helpers' }) {
    const monitors = doc?.defaultView?.rendererSubagentMonitors;
    if (typeof monitors?.get !== 'function') return false;
    const showing = (Array.isArray(panes) ? panes : []).map((entry, index) => (entry?.sessionId === sessionId ? index : -1)).filter((index) => index >= 0);
    const ordered = (showing.length ? showing : [0]).map((paneId) => monitors.get(paneId));
    const controller = ordered.find((entry) => entry?.open?.(String(key || ''), null, { origin }) === true);
    if (!controller) return false;
    if (childKey) controller.select(String(childKey));
    return true;
  }

  function mountHelpersSignals({ state, windowRef, sidePanel, getController, ensureController, loadScripts, signalsChanged, registerCleanup }) {
    const helpersApi = {
      open: (options) => ensureController()?.openList?.(options) === true,
      openRun: (id, options) => ensureController()?.openRun?.(id, options) === true,
      runningCount: (sessionId) => {
        const rail = getController();
        if (rail) return rail.runningCount?.(sessionId) || 0;
        const sid = String(sessionId != null ? sessionId : sidePanel.getSessionId() || '').trim();
        const msgs = sid ? state.messagesBySession?.get?.(sid) || [] : [];
        return (monitorViewOf(windowRef)?.helperRuns?.(msgs) || []).filter((row) => row.live).length;
      },
      runningRows: (sessionId) => {
        const sid = String(sessionId != null ? sessionId : sidePanel.getSessionId() || '').trim();
        return sid && sid === String(sidePanel.getSessionId() || '').trim() ? ensureController()?.runningRows?.(sid) || [] : null;
      },
      finishedCount: (sessionId) => ensureController()?.finishedCount?.(sessionId) ?? 0,
      refresh: () => getController()?.refreshHelpers?.(),
    };
    windowRef.rendererSubagentHelpers = helpersApi;
    let helperTimer = 0;
    const readHelpersSoon = () => {
      if (helperTimer) return;
      helperTimer = windowRef.setTimeout(() => {
        helperTimer = 0;
        const ctrl = windowRef.rendererSubagentControls;
        if (ctrl) { ctrl.bind?.({ windowRef, state }); ctrl.syncComposerPills?.({ documentRef: windowRef.document, state }); }
        const messages = state.messagesBySession?.get?.(sidePanel.getSessionId()) || [];
        const hasHelpers = messages.length && (monitorViewOf(windowRef)?.helperRuns?.(messages) || []).length > 0;
        if (hasHelpers && !ctrl && windowRef.jennyShell?.subagentControl) {
          void loadScripts([['renderer/chat/renderer-subagent-controls.js', 'rendererSubagentControls']]).then((ok) => {
            if (!ok) return;
            windowRef.rendererSubagentControls?.bind?.({ windowRef, state });
            windowRef.rendererSubagentControls?.syncComposerPills?.({ documentRef: windowRef.document, state });
            getController()?.refreshHelpers?.();
            signalsChanged();
          });
        }
        if (getController()) getController().refreshHelpers?.();
        else if (hasHelpers) signalsChanged();
      }, 500);
    };
    windowRef.document?.addEventListener?.('transcript-view-rendered', readHelpersSoon, true);
    registerCleanup(() => {
      windowRef.document?.removeEventListener?.('transcript-view-rendered', readHelpersSoon, true);
      if (helperTimer) windowRef.clearTimeout(helperTimer);
      windowRef.rendererSubagentControls?.dispose?.();
      if (windowRef.rendererSubagentHelpers === helpersApi) delete windowRef.rendererSubagentHelpers;
    });
  }

  return { MODE, PANEL_ID, createSubagentRail, openHelperRun, mountHelpersSignals };
});
