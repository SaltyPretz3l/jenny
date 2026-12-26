/* renderer/features/renderer-background-tasks-panel.js - the Background tasks panel (row 138, UMD).

   The `background_tasks` mode of the chat's right-hand panel, the Runs tab (row 195): this chat's background commands
   (window.jennyShell.backgroundJobs), helpers (read from the chat's messages through the monitor's own list), and
   linked chats and test runs (the chat workspace summary), one list with a filter, a Running group and a Finished fold.
   Between them the chat's long replies, each opening its timeline page (row 270: renderer-run-timeline-view.js).
   A command or server opens in its own row with its live output (row 206 wave 6); a linked chat opens a page (its
   markup, reads, message box and Stop: renderer-linked-chat-page.js); a helper opens in the subagent monitor (mode
   `subagents`) and comes back here. Loaded lazily on first open; the shell
   (renderer-shell-artifact-rails.js) builds one controller, lets renderSplitDetail PULL its markup through
   renderRailContent and publishes window.rendererBackgroundTasksPanel. Markup lives in -render.js, the open row's
   output (the 1500 ms re-read, follow, copy) in renderer-background-tasks-output.js. A push re-renders the list (focus and
   scroll kept) and refills the open box from the held output; a read patches only the open box. Nothing is persisted;
   dispose() releases everything. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-background-tasks-panel-render'), require('../chat/renderer-session-rail-jobs'), require('../chat/renderer-subagent-monitor-view'), require('./renderer-background-tasks-output'), require('./renderer-linked-chat-page'), require('./renderer-run-timeline-view'));
    return;
  }
  root.rendererBackgroundTasksPanelOwner = factory(root.rendererBackgroundTasksPanelRender, root.rendererSessionRailJobs, root.rendererSubagentMonitorView, root.rendererBackgroundTasksOutput, root.rendererLinkedChatPage, root.rendererRunTimelineView);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (renderModule, railJobsModule, monitorViewModule, outputModule, linkedModule, timelineModule) {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const MODE = 'background_tasks';
  const TICK_MS = 1000;
  const SUMMARY_DELAY_MS = 120;
  const FOCUS_KEYS = ['data-bgt-open', 'data-bgt-stop', 'data-bgt-start-again', 'data-bgt-fold', 'data-bgt-clear', 'data-bgt-undo', 'data-bgt-back', 'data-bgt-copy-command',
    'data-bgt-copy-output', 'data-bgt-open-address', 'data-bgt-copy-address', 'data-bgt-open-full', 'data-bgt-open-chat', 'data-bgt-jump', 'data-bgt-output', 'data-bgt-task-toggle', 'data-bgt-step', 'data-value'];
  function noop() {}

  /* Stops a linked chat's turn: the renderer's own Stop first, else the turn the main process knows. Truthy when stopped. */
  function createStopSession({ stopSessionStream, getChat } = {}) {
    return async function stopSession(sessionId) {
      const id = String(sessionId || '').trim();
      if (!id) return false;
      try { if (typeof stopSessionStream === 'function' && await stopSessionStream(id)) return true; } catch (_error) { /* try the turn below */ }
      try {
        const chat = typeof getChat === 'function' ? getChat() : null;
        const turn = await chat?.getActiveTurnState?.(id);
        const streamId = String(turn?.stream_id || '').trim();
        if (!streamId || typeof chat.cancelStream !== 'function') return false;
        const result = await chat.cancelStream(streamId);
        return !(result === false || (result && typeof result === 'object' && result.ok === false));
      } catch (_error) { return false; }
    };
  }

  function createBackgroundTasksPanel(deps) {
    const d = deps || {};
    const state = d.state;
    if (!state || typeof state !== 'object') throw new Error('renderer-background-tasks-panel: state dep is required');
    const rr = renderModule || globalThis.rendererBackgroundTasksPanelRender;
    const railJobs = railJobsModule || globalThis.rendererSessionRailJobs || {};
    const monitorView = monitorViewModule || globalThis.rendererSubagentMonitorView || {};
    const outputApi = outputModule || globalThis.rendererBackgroundTasksOutput;
    const linkedApi = linkedModule || globalThis.rendererLinkedChatPage;
    const timelineApi = timelineModule || globalThis.rendererRunTimelineView;
    const win = d.windowRef || globalThis.window || globalThis;
    const doc = win.document;
    const panelEl = d.dom?.artifactReviewPanel || null;
    const fn = (value, fallback = noop) => (typeof value === 'function' ? value : fallback);
    const [openArtifactRail, renderArtifactReviewPanel, closePanel, claimOwner, openSession, appendClientLog] = [d.openArtifactRail,
      d.renderArtifactReviewPanel, d.toggleArtifactReview, d.claimOwner, d.openSession, d.appendClientLog].map((value) => fn(value));
    const stopSession = fn(d.stopSession, async () => false);
    // Helpers come from the chat's messages (getMessages(sessionId)); openHelper({ sessionId, key, childKey, opener })
    // opens one in the monitor; onSignalsChanged() tells the Session tab and the strip that the running rows changed.
    const [getMessages, openHelper, onSignalsChanged] = [fn(d.getMessages, () => []), fn(d.openHelper, () => false), fn(d.onSignalsChanged)];
    const getPanelSessionId = fn(d.getPanelSessionId, () => state.currentSessionId);
    const setT = fn(d.setTimeoutImpl, (cb, ms) => win.setTimeout(cb, ms));
    const clearT = fn(d.clearTimeoutImpl, (id) => win.clearTimeout(id));
    const setI = fn(d.setIntervalImpl, (cb, ms) => win.setInterval(cb, ms));
    const clearI = fn(d.clearIntervalImpl, (id) => win.clearInterval(id));
    const now = fn(d.now, () => Date.now());
    const jobsApi = () => win.jennyShell?.backgroundJobs || null;
    const workspaceApi = () => win.jennyShell?.chatWorkspace || null;

    let disposed = false, bound = false;
    let sessionId = null; // the session last painted; null until the first paint
    let page = 'list', openTaskId = '', returnTaskId = '', returnScrollTop = 0; // a linked chat's page (id); returnTaskId/ScrollTop: Back restores row & scroll
    let replyId = '', helperReturn = null, allReplies = false; // row 270: the reply whose timeline page is open; the row a helper was opened from; Show more
    let openRowId = ''; // the command or server row open in place (one at a time)
    let foldKeptRowId = ''; // row 206 C38: the finished row the Finished fold closed, reopened when the fold opens again
    let filter = 'all', foldOpen = true, jobs = [], chatItems = [];
    let signalKey = '', runIds = new Set(); // what the last signal said; the running ids, to see a run finish
    let undoIds = []; // the ids the last Clear dismissed: the line under the list offers to bring them back
    let wasLive = false, opener = null, lastListHtml = '', lastTitle = '', hostRef = null;
    let ticker = 0, summaryTimer = null, fetching = null;
    const unsubscribers = [];

    const sid = () => String(getPanelSessionId() || '').trim();
    const rootEl = () => panelEl?.querySelector?.('.background-tasks-panel') || null;
    // The bound chat's rows. Linked chats and test runs belong to the chat last painted (they load when the panel opens).
    const tasks = () => {
      const bound = sid();
      if (!bound) return [];
      return rr.buildTasks({ jobs, items: sessionId === bound ? chatItems : [], sessionId: bound });
    };
    const kindOf = (task) => (task.kind === 'chat' ? 'linked' : task.kind === 'command' && task.serving ? 'server' : task.kind);
    const rowData = (task) => ({
      id: task.id, kind: kindOf(task), label: task.serving ? rr.addressOf(task) : task.text,
      detail: rr.detailOf(task), startedAt: task.serving?.sinceMs || task.startedAtMs, canStop: task.kind === 'command' && task.live && !task.stopping,
    });
    // The running rows in list order, for the Session tab and the strip: one source of truth with the list below.
    const runningRows = () => tasks().filter((task) => task.live).map(rowData);
    const runningCount = () => tasks().filter((task) => task.live).length;
    const finishedCount = () => tasks().filter((task) => !task.live).length; // the Session column's "{count} finished"
    // Tells the listener when the running rows changed; a run that finished takes the Undo line with it.
    function signalsChanged() {
      if (disposed) return;
      const rows = runningRows();
      const ids = new Set(rows.map((row) => row.id));
      if (undoIds.length && [...runIds].some((id) => !ids.has(id))) undoIds = [];
      runIds = ids;
      const key = `${sid()}\n${finishedCount()}\n${rows.map((row) => [row.id, row.label, row.detail, row.canStop].join('|')).join('\n')}`;
      if (key !== signalKey) { signalKey = key; onSignalsChanged(); }
    }
    const refreshHelpers = noop;
    const currentTask = () => (openTaskId ? tasks().find((task) => task.id === openTaskId) || null : null);
    const openRowTask = () => (openRowId ? tasks().find((task) => task.id === openRowId && task.kind === 'command') || null : null);
    const rowNode = (id) => Array.from(rootEl()?.querySelectorAll('[data-bgt-open]') || []).find((node) => node.getAttribute('data-bgt-open') === id) || null;
    const docHidden = () => doc?.visibilityState === 'hidden';
    const logWarn = (event, error) => appendClientLog('WARN', event, { message: String(error?.message || error || '').slice(0, 200) });

    function isOpen() {
      const prefs = state.ui?.artifactReview || {};
      return !disposed && prefs.mode === MODE && prefs.enabled === true && prefs.collapsed !== true && !panelEl?.classList?.contains('hidden');
    }

    // ── Data ──
    function applyJobs(snapshot) { if (!disposed) { jobs = Array.isArray(snapshot?.jobs) ? snapshot.jobs : []; signalsChanged(); refresh(); } }

    async function loadJobs() {
      try { const snapshot = await jobsApi()?.getState?.(); if (snapshot && !disposed) { jobs = Array.isArray(snapshot.jobs) ? snapshot.jobs : []; signalsChanged(); } } catch (error) { logWarn('background_tasks.jobs_read_failed', error); }
    }

    // The linked chats come from the chat workspace summary the session rail reads; one request at a time.
    function fetchSummary() {
      if (fetching) return fetching;
      const target = sid();
      const api = workspaceApi();
      if (!target || typeof api?.getSummary !== 'function') return Promise.resolve();
      fetching = Promise.resolve().then(() => api.getSummary({ schema_version: 1, session_id: target })).catch(() => null).then((response) => {
        fetching = null;
        if (!disposed && target !== sid()) return void fetchSummary(); // the chat changed meanwhile: ask for the new one
        if (disposed || response?.ok !== true || response.summary?.session_id !== target) return;
        const items = response.summary.background_tasks?.data?.items;
        chatItems = Array.isArray(items) ? items : [];
        signalsChanged();
        refresh();
      });
      return fetching;
    }

    function scheduleSummary(event) {
      if (disposed || event?.session_id !== sid() || !isOpen() || summaryTimer) return;
      summaryTimer = setT(() => { summaryTimer = null; void fetchSummary(); }, SUMMARY_DELAY_MS);
    }

    // ── Painting ──
    function prepareSurface(surface) {
      const helper = (globalThis.rendererChatRightStack || (typeof require === 'function' ? require('../chat/renderer-chat-right-stack') : null))?.prepareRailPreviewSurface;
      return helper ? helper(surface) : (surface?.previewContent || surface || null);
    }

    // The focused control, as an attribute and value a repaint can find again.
    function focusKey(scope) {
      const active = doc?.activeElement;
      if (!active || !scope?.contains?.(active)) return null;
      const attr = FOCUS_KEYS.find((name) => active.hasAttribute?.(name));
      return attr ? [attr, active.getAttribute(attr)] : null;
    }
    function restoreFocus(scope, key) {
      if (!key || scope?.contains?.(doc?.activeElement)) return;
      const target = Array.from(scope.querySelectorAll(`[${key[0]}]`)).find((node) => node.getAttribute(key[0]) === key[1]);
      target?.focus?.();
    }

    // Replaces one part of the open task (the status line, the foot) only when its markup changed.
    const painted = new WeakMap(); // a part -> the markup it was painted from
    function swap(selector, html) {
      const scope = rootEl();
      const node = scope?.querySelector(selector);
      if (!node || painted.get(node) === html) return;
      const key = focusKey(node);
      node.outerHTML = html;
      const next = scope.querySelector(selector);
      if (next) painted.set(next, html);
      restoreFocus(scope, key);
    }
    const mark = (selector, html) => { const node = rootEl()?.querySelector(selector); if (node) painted.set(node, html); }; // a part just painted
    const announce = (words) => { const region = rootEl()?.querySelector('[data-bgt-announce]'); if (region) region.textContent = words; };
    const visible = () => isOpen() && !docHidden();
    // The open row's output: held text, follow, the re-read and the foot actions (renderer-background-tasks-output.js).
    const output = outputApi.createBackgroundTasksOutput({ rr, win, rootEl, jobsApi, openTask: openRowTask, visible, setT, clearT, swap });
    // A linked chat's page: its detail, reads, message box and Stop (renderer-linked-chat-page.js).
    const linked = linkedApi.createLinkedChatPage({ rr, win, state, sid, rootEl, getTask: currentTask, swap, mark, tick, setT, clearT, visible, stopSession, announce });

    // Row 270: a long reply's timeline page (renderer-run-timeline-view.js). A reply is not a run: it is never counted, filtered or cleared.
    const timeline = timelineApi.createRunTimelinePage({ rootEl, win, getChatTarget: fn(d.getChatTarget, () => null),
      getHelpers: () => (typeof monitorView.helperRuns === 'function' ? monitorView.helperRuns(getMessages(sid())) : []),
      openHelper: async (helper, index) => {
        helperReturn = { replyId, index };
        try { return await openHelper({ sessionId: sid(), key: helper.delegationKey, childKey: helper.childKey, origin: 'runs', opener: panelEl }); } catch (error) { logWarn('background_tasks.helper_open_failed', error); return false; }
      } });
    const repliesOn = () => timelineApi.isOn(state);
    const replies = () => timelineApi.listRuns(state, sid());
    const currentReply = () => (replyId ? replies().find((run) => run.id === replyId) || null : null);
    const headerHtml = () => rr.headerHtml(runningCount(), repliesOn());

    // Paints a whole page unless it already shows this markup; the scroll and the focused control survive. False when nothing changed.
    function paintPage(host, name, body, scroller) {
      const html = `<div class="background-tasks-panel" data-bgt-page="${name}">${body}</div>`;
      if (html === lastListHtml && rootEl()?.dataset.bgtPage === name) return false;
      const key = focusKey(host);
      const scrollTop = rootEl()?.querySelector(scroller)?.scrollTop || 0;
      host.innerHTML = html;
      lastListHtml = html;
      const next = rootEl()?.querySelector(scroller);
      if (next && scrollTop) next.scrollTop = scrollTop;
      restoreFocus(host, key);
      return true;
    }

    const paintReply = (host, run) => { if (paintPage(host, 'reply', timeline.html(run), '.run-timeline-rows')) timeline.sync(); };

    function openReply(id, index) {
      const place = replies().findIndex((run) => run.id === id);
      if (place < 0) return false;
      if (page !== 'list' || !rowNode(id)) [filter, allReplies] = ['all', allReplies || place >= rr.REPLIES_SHOWN]; // Back finds its row
      if (page === 'list') returnScrollTop = Number(rootEl()?.querySelector('.background-tasks-list')?.scrollTop || 0);
      leaveDetail();
      [page, replyId, returnTaskId] = ['reply', id, id];
      renderArtifactReviewPanel();
      if (index >= 0) timeline.select(index, paint); else panelEl?.querySelector?.('[data-bgt-back]')?.focus?.();
      return true;
    }

    // The open row closes when its command left the list, the filter hides it or the fold holds it; a row the fold holds is kept.
    function syncRow(all) {
      const task = openRowId ? all.find((entry) => entry.id === openRowId) : null;
      if (!openRowId || (task && task.kind === 'command' && rr.matchesFilter(filter)(task) && (!task.live ? foldOpen !== false : true))) return;
      const kept = task && task.kind === 'command' && !task.live && foldOpen === false && rr.matchesFilter(filter)(task) ? openRowId : '';
      closeRow();
      foldKeptRowId = kept;
    }

    // Opening Finished again reopens the row it closed (and reads its output again) when that task is still listed and no row is open.
    function toggleFold() {
      foldOpen = !foldOpen;
      if (!foldOpen) return paint();
      const kept = openRowId ? '' : foldKeptRowId;
      foldKeptRowId = '';
      const task = kept ? tasks().find((entry) => entry.id === kept && entry.kind === 'command' && !entry.live) : null;
      return task && rr.matchesFilter(filter)(task) ? toggleRow(kept, false) : paint();
    }

    function paintList(host) {
      const all = tasks();
      syncRow(all);
      const boxTop = output.capture();
      const body = rr.listHtml({
        tasks: all, filter, foldOpen, openId: openRowId, allReplies,
        replies: repliesOn() ? replies().map((run) => ({ id: run.id, name: run.name, duration: timelineApi.formatDuration(run.total) })) : null,
        clearable: typeof jobsApi()?.clearFinished === 'function',
        undoCount: typeof jobsApi()?.restoreFinished === 'function' ? undoIds.length : 0 });
      if (paintPage(host, 'list', body, '.background-tasks-list') && openRowId) output.restore(boxTop); // the markup never holds output: refill the box from what is held
    }

    function paintDetail(host, task) {
      const existing = rootEl()?.querySelector('[data-bgt-detail]');
      if (existing && existing.getAttribute('data-bgt-detail') === task.id) return patchDetail(task);
      host.innerHTML = `<div class="background-tasks-panel" data-bgt-page="detail">${linked.html(task)}</div>`;
      lastListHtml = '';
      linked.start(task);
    }

    function patchDetail(task) {
      const detail = rootEl()?.querySelector('[data-bgt-detail]');
      if (!detail) return;
      linked.patch(task);
      if (wasLive && !task.live) announce(detail.querySelector('[data-bgt-status] > span')?.textContent || ''); // said once: running to finished
    }

    function paint() {
      const host = rootEl()?.parentElement || hostRef;
      if (disposed || !host) return;
      const task = page === 'detail' ? currentTask() : null;
      const reply = page === 'reply' ? currentReply() : null;
      if ((page === 'detail' && !task) || (page === 'reply' && !reply)) leaveDetail(); // cleared or evicted: back to the list
      if (task) paintDetail(host, task); else if (reply) paintReply(host, reply); else paintList(host);
      const shown = task || openRowTask();
      if (shown) wasLive = shown.live;
      syncTicker();
    }

    // Session switch: the panel stays open on the newly focused chat's list, filter back on All.
    function syncSession() {
      const next = sid();
      if (next === sessionId) return;
      const first = sessionId === null;
      sessionId = next;
      chatItems = [];
      undoIds = [];
      [helperReturn, allReplies] = [null, false];
      filter = 'all';
      if (!first) leaveDetail();
      lastListHtml = '';
      void fetchSummary();
    }

    function renderRailContent(surface) {
      const host = prepareSurface(surface);
      if (!host || disposed) return false;
      hostRef = host;
      syncSession();
      paint();
      output.syncPolling();
      return true;
    }

    function refresh() {
      if (disposed || !isOpen() || !rootEl()) return;
      const task = page === 'detail' ? currentTask() : null;
      if ((page === 'detail' && !task) || (page === 'reply' && !currentReply())) { leaveDetail(); renderArtifactReviewPanel(); return; } // the title leaves the task too
      const row = openRowTask();
      const settled = row && wasLive && !row.live;
      paint();
      if (settled && openRowId) { // a command that finished in its open row: the final tail, said once
        void output.readNow();
        announce(rootEl()?.querySelector('[data-bgt-open-area] [data-bgt-status]')?.textContent || '');
      }
      output.syncPolling();
      const header = page === 'list' ? headerHtml() : '';
      if (header && header !== lastTitle) { lastTitle = header; renderArtifactReviewPanel(); } // the running count in the pane's header
    }

    // ── Clocks ──
    function tick() {
      const at = now();
      for (const node of rootEl()?.querySelectorAll('[data-bgt-started-at]') || []) {
        const text = rr.formatClock(at - Number(node.getAttribute('data-bgt-started-at')));
        if (node.textContent !== text) node.textContent = text;
      }
    }
    function syncTicker() {
      const needed = visible() && Boolean(rootEl()?.querySelector('[data-bgt-started-at]'));
      if (needed) tick();
      if (needed && !ticker) ticker = setI(() => (isOpen() ? tick() : syncTicker()), TICK_MS);
      else if (!needed && ticker) { clearI(ticker); ticker = 0; }
    }

    // ── Pages ──
    function closeRow() {
      if (openRowId) output.reset();
      openRowId = '';
    }

    function leaveDetail() {
      closeRow();
      foldKeptRowId = ''; // Back, a session switch and Close forget a row the fold kept
      linked.leave();
      timeline.leave();
      if (page === 'detail') returnTaskId = openTaskId;
      [page, openTaskId, replyId] = ['list', '', ''];
    }

    // Opens a command or server row in place, or closes it when it is the open one: the list is rebuilt once, then the box is read.
    function toggleRow(id, focus) {
      const closing = openRowId === id;
      closeRow();
      foldKeptRowId = '';
      if (!closing) { openRowId = id; wasLive = openRowTask()?.live === true; }
      paint();
      if (focus || closing) rowNode(id)?.focus?.();
      if (!closing) { rowNode(id)?.scrollIntoView?.({ block: 'nearest' }); void output.readNow(); }
      output.syncPolling();
      return true;
    }

    function openTask(taskId, focus) {
      if (String(taskId).startsWith(timelineApi.REPLY_PREFIX)) return openReply(taskId);
      const task = tasks().find((entry) => entry.id === taskId);
      if (!task || task.kind === 'test') return false; // a test run's output is read in Workspace
      if (task.kind === 'live') { win.rendererLiveRunView?.open?.(); return true; } // the Live tab is the one place to act on it
      if (task.kind === 'helper') { // the monitor takes the tab over; its back control returns to this row
        returnTaskId = task.id;
        returnScrollTop = Number(rootEl()?.querySelector?.('.background-tasks-list')?.scrollTop || 0);
        Promise.resolve(openHelper({ sessionId: sid(), key: task.delegationKey, childKey: task.childKey, opener: panelEl }))
          .then((ok) => { if (ok !== true) announce(jt('chat.subagentMonitor.detailsUnavailable', 'Details unavailable.')); }, (error) => logWarn('background_tasks.helper_open_failed', error));
        return true;
      }
      if (task.kind === 'command') return toggleRow(task.id, focus);
      [page, openTaskId, returnTaskId, wasLive] = ['detail', task.id, task.id, task.live];
      renderArtifactReviewPanel();
      panelEl?.querySelector?.('[data-bgt-back]')?.focus?.();
      return true;
    }

    function back() {
      const target = openTaskId || returnTaskId;
      const scrollTop = page === 'reply' ? returnScrollTop : 0;
      leaveDetail();
      renderArtifactReviewPanel();
      const list = scrollTop ? rootEl()?.querySelector('.background-tasks-list') : null;
      if (list) [list.scrollTop, returnScrollTop] = [scrollTop, 0];
      const row = Array.from(panelEl?.querySelectorAll?.('[data-bgt-open]') || []).find((node) => node.getAttribute('data-bgt-open') === target);
      (row || panelEl?.querySelector?.('.background-tasks-toolbar [aria-checked="true"]'))?.focus?.();
    }

    async function open(options) {
      if (disposed) return false;
      const o = options || {};
      if (!isOpen() && !o.focusTaskId) undoIds = []; // a closed panel forgets its undo; back from a helper's page does not
      const owner = String(o.sessionId || '').trim();
      if (owner) claimOwner(owner);
      opener = o.opener && typeof o.opener.focus === 'function' ? o.opener : opener;
      syncSession();
      await Promise.all([loadJobs(), fetchSummary()]);
      if (disposed) return false;
      leaveDetail();
      const focusId = String(o.focusTaskId || '').trim();
      const cameFrom = focusId ? helperReturn : null; // Back from a helper a timeline opened: the timeline, on that row
      helperReturn = null;
      const taskId = String(o.taskId || '').trim();
      if (o.filter && rr.FILTERS.includes(o.filter)) filter = o.filter;
      const focusTask = focusId ? tasks().find((entry) => entry.id === focusId) : null;
      const target = focusTask || (taskId ? tasks().find((entry) => entry.id === taskId) : null);
      if (target && !rr.matchesFilter(filter)(target)) filter = 'all'; // the row must be there to take focus or to open
      if (target && !target.live) foldOpen = true;
      openArtifactRail(MODE, o.focus === false ? { focus: false, userAsked: true } : undefined);
      renderArtifactReviewPanel();
      if (focusId && returnScrollTop > 0) {
        const listEl = rootEl()?.querySelector?.('.background-tasks-list');
        if (listEl) listEl.scrollTop = returnScrollTop;
        returnScrollTop = 0;
      }
      if (cameFrom) openReply(cameFrom.replyId, cameFrom.index);
      if (focusTask) rowNode(focusId)?.focus?.();
      if (taskId) openTask(taskId, true); // an unknown id stays on the list
      return isOpen();
    }

    // The Session tab and the strip open the Runs tab on one run; a Live tab program opens the Live tab itself.
    const openRun = (id, options) => (String(id).startsWith('live:') && typeof win.rendererLiveRunView?.open === 'function'
      ? (win.rendererLiveRunView.open(), true) : open({ ...(options || {}), taskId: id }));

    function close() {
      if (!isOpen()) return false;
      undoIds = [];
      leaveDetail();
      closePanel();
      syncTicker();
      if (opener?.isConnected && typeof opener.focus === 'function') opener.focus();
      else doc?.querySelector?.('[data-chat-node="chatInput"], #chatInput')?.focus?.();
      return true;
    }

    // ── Actions ──
    // Stops a task as the page's Stop does (a chat through stopSession, a command through the jobs bridge): true when it stopped.
    const stopTask = (task) => (task.kind === 'chat' ? Promise.resolve(stopSession(task.sessionId)).then((ok) => Boolean(ok))
      : Promise.resolve(jobsApi()?.kill?.(task.jobId)).then((result) => result?.ok === true)).catch(() => false);
    const stopRun = (id) => { const task = tasks().find((entry) => entry.id === String(id || '')); return task && ['chat', 'command'].includes(task.kind) ? stopTask(task) : Promise.resolve(false); };
    function stop(button) {
      const task = tasks().find((entry) => entry.id === (button.getAttribute('data-bgt-stop') || ''));
      if (!task) return;
      button.disabled = true;
      stopTask(task).then((ok) => {
        if (!ok && button.isConnected) [button.disabled, button.title] = [false, jt('chat.backgroundJobs.stopFailed', 'Could not stop the background job.')]; // a list row's Stop is a command's
      });
    }

    // Start again is a normal message in the row's chat, so the command meets the usual approvals. When Jenny
    // starts it, the tracker puts the new run in this row's place.
    const starting = new Set();
    const asked = new Set(); // sent: a second ask waits until Jenny's reply is over
    async function startAgain(button) {
      const task = tasks().find((entry) => entry.id === (button.getAttribute('data-bgt-start-again') || ''));
      if (!task?.interrupted || task.commandCut || starting.has(task.id)) return;
      const host = win.rendererSuggestedChangesHost;
      if (asked.has(task.id) && host?.isSessionStreaming?.(sessionId)) return void host.showToastMessage?.(jt('runs.startAgainAsked', 'Jenny has already been asked to start it.'));
      starting.add(task.id);
      try {
        const started = await host?.startPromptSend?.(rr.startAgainMessage(task), { sessionIdOverride: sessionId, preserveComposerDraft: true, replayImageAttachments: [] });
        if (started && !started.rejected) asked.add(task.id);
        else host?.showToastMessage?.(jt('runs.startAgainFailed', 'Not sent. Try again when Jenny has finished replying.'));
      } catch (error) { logWarn('background_tasks.start_again_failed', error); } finally { starting.delete(task.id); }
    }

    async function clearFinished() {
      const api = jobsApi();
      if (typeof api?.clearFinished !== 'function') return;
      const target = sessionId;
      let result = null;
      try { result = await api.clearFinished(target); } catch (error) { logWarn('background_tasks.clear_failed', error); }
      await loadJobs();
      if (disposed) return;
      if (target === sessionId) undoIds = Array.isArray(result?.jobIds) ? result.jobIds.filter((id) => typeof id === 'string') : []; // a new Clear replaces the old line
      paint();
      (panelEl?.querySelector?.('[data-bgt-open]') || panelEl?.querySelector?.('.background-tasks-toolbar [aria-checked="true"]'))?.focus?.();
    }

    // Undo: bring back the rows the last Clear hid. A failed call leaves the line where it is.
    async function undoClear() {
      const api = jobsApi();
      const target = sessionId;
      if (typeof api?.restoreFinished !== 'function' || !undoIds.length) return;
      let result = null;
      try { result = await api.restoreFinished(target, undoIds); } catch (error) { logWarn('background_tasks.restore_failed', error); }
      if (disposed || target !== sessionId || result?.ok !== true) return;
      undoIds = [];
      await loadJobs();
      if (disposed || target !== sessionId) return;
      paint();
      (panelEl?.querySelector?.('[data-bgt-fold]') || panelEl?.querySelector?.('[data-bgt-open]'))?.focus?.();
    }

    function setFilter(value) { filter = rr.FILTERS.includes(value) ? value : 'all'; paint(); }

    const inPanel = (event) => !disposed && state.ui?.artifactReview?.mode === MODE && Boolean(rootEl() || event.target?.closest?.('[data-bgt-back]'));

    function handleClick(event) {
      if (!inPanel(event) || linked.click(event)) return;
      const target = event.target;
      const hit = (selector) => target?.closest?.(selector);
      let node;
      if (hit('[data-bgt-back]')) return back();
      if (page === 'reply' && timeline.click(event, paint)) return;
      if (hit('[data-bgt-more-replies]')) { const first = replies()[rr.REPLIES_SHOWN]?.id; allReplies = true; paint(); return void rowNode(first)?.focus(); }
      if ((node = hit('[data-action="bgt-filter"] [data-value]'))) return setFilter(node.getAttribute('data-value'));
      if (hit('[data-bgt-fold]')) return toggleFold();
      if (hit('[data-bgt-clear]')) return void clearFinished();
      if (hit('[data-bgt-undo]')) return void undoClear();
      if ((node = hit('[data-bgt-stop]'))) return stop(node);
      if ((node = hit('[data-bgt-start-again]'))) return void startAgain(node);
      if ((node = hit('[data-bgt-open]'))) return void openTask(node.getAttribute('data-bgt-open'));
      if ((node = hit('[data-bgt-copy-command]'))) return output.copy(node, openRowTask()?.text || '');
      if ((node = hit('[data-bgt-copy-output]'))) return output.copyOutput(node);
      if (hit('[data-bgt-open-address]')) return output.openAddress();
      if ((node = hit('[data-bgt-copy-address]'))) return output.copy(node, openRowTask()?.serving?.url || '');
      if (hit('[data-bgt-open-full]')) return output.openFull();
      if ((node = hit('[data-bgt-open-chat]'))) return void openSession(node.getAttribute('data-bgt-open-chat'));
      if (hit('[data-bgt-jump]')) return output.jumpToLatest();
    }

    function handleSegmentedChange(event) {
      if (inPanel(event) && event.detail?.id === 'bgt-filter') setFilter(event.detail.value);
    }

    // Capture phase: the panel's own Escape (close) listens on the same element.
    // Escape closes a chat's page, or the open row when it is pressed inside it (and the focus goes back to the row).
    function handleKeydown(event) {
      if (inPanel(event) && linked.keydown(event)) return;
      if (event.key !== 'Escape' || event.isComposing || !inPanel(event) || !rootEl()?.contains(event.target)) return;
      const id = openRowId;
      const inRow = id && event.target.closest?.('[data-bgt-task]')?.getAttribute('data-bgt-task') === id;
      if (page === 'list' && !inRow) return;
      event.preventDefault();
      event.stopPropagation();
      if (page !== 'list') back(); else toggleRow(id);
    }

    function handleContextMenu(event) {
      const control = inPanel(event) ? event.target?.closest?.('[data-bgt-open-full]') : null;
      if (!control || typeof railJobs.showOutputPathMenu !== 'function') return;
      let workspaceRoot = '';
      try { workspaceRoot = String(win.jennyWorkspacePathResolve?.getWorkspaceRoot?.() || ''); } catch (_error) { /* no root: browser default */ }
      railJobs.showOutputPathMenu({ jobId: control.getAttribute('data-bgt-open-full'), fullOutputPath: output.outputOf()?.fullOutputPath, event, control,
        rootEl: panelEl, win, pathMenu: d.pathMenu || win.rendererIdePathMenu, workspaceRoot });
    }

    function handleVisibility() { if (!disposed) { output.syncPolling(); linked.sync(); } }

    const listeners = [['click', handleClick, false], ['inv-segmented-change', handleSegmentedChange, false], ['keydown', handleKeydown, true],
      ['scroll', (event) => { if (inPanel(event)) output.handleScroll(event); }, true], ['contextmenu', handleContextMenu, false],
      ...['pointerover', 'focusin'].map((type) => [type, (event) => { if (page === 'reply' && inPanel(event)) timeline.point(event); }, false])];

    function bind() {
      if (bound || disposed) return;
      bound = true;
      for (const [type, listener, capture] of listeners) panelEl?.addEventListener?.(type, listener, capture);
      doc?.addEventListener?.('visibilitychange', handleVisibility);
      const jobsBridge = jobsApi();
      if (typeof jobsBridge?.onChanged === 'function') unsubscribers.push(jobsBridge.onChanged(applyJobs));
      const workspace = workspaceApi();
      if (typeof workspace?.onChanged === 'function') unsubscribers.push(workspace.onChanged(scheduleSummary));
      void loadJobs();
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      output.dispose();
      linked.dispose();
      timeline.dispose();
      if (ticker) clearI(ticker);
      if (summaryTimer) clearT(summaryTimer);
      [ticker, summaryTimer] = [0, null];
      if (bound) for (const [type, listener, capture] of listeners) panelEl?.removeEventListener?.(type, listener, capture);
      doc?.removeEventListener?.('visibilitychange', handleVisibility);
      while (unsubscribers.length) { const off = unsubscribers.pop(); try { if (typeof off === 'function') off(); } catch (_error) { /* best effort */ } }
    }

    // The pane's header on the list ("Runs", "N running"); a chat's or a reply's page keeps its Back control and name.
    const titleHtml = () => { const reply = page === 'reply' ? currentReply() : null; lastTitle = page === 'detail' && currentTask() ? rr.titleHtml(currentTask()) : reply ? rr.titleHtml({ text: reply.name }) : headerHtml(); return lastTitle; };

    return { bind, dispose, open, openRun, close, isOpen, renderRailContent, titleHtml, refresh, refreshHelpers, runningCount, runningRows, finishedCount, stopRun };
  }

  return { createBackgroundTasksPanel, createStopSession, MODE };
});
