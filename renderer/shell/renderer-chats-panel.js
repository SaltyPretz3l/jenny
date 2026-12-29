/* renderer/shell/renderer-chats-panel.js
 *
 * Compact, bounded chats-history controller. It owns the request-local
 * Recent/Archived scope, full-history search, progressive mounting, keyed DOM
 * reconciliation, and structural-render diagnostics. Runtime badges remain a
 * separate patch pass so streaming chrome updates never rebuild the list.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererChatsPanel = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  // 50 ms is the browser long-task line; boot contention alone put renders at
  // 32-56 ms (2026-09-22 diagnostics), so only a clear stall warns.
  var SLOW_RENDER_MS = 50;
  var STALLED_RENDER_MS = 100;
  var SLOW_LOG_INTERVAL_MS = 30000;
  var SCROLL_PRESERVE = 'preserve';
  var SCROLL_RESET = 'reset';

  var treeUi = globalThis.rendererChatsPanelTree || require('./renderer-chats-panel-tree');
  var scrollUi = globalThis.rendererChatsPanelScroll || require('./renderer-chats-panel-scroll');
  var focusQuiet = scrollUi.focusQuiet;
  var rowsUi = globalThis.rendererChatsPanelRows || require('./renderer-chats-panel-rows');
  var chromeUi = globalThis.rendererChatsPanelChrome || require('./renderer-chats-panel-chrome');

  var soundUi = globalThis.rendererAppSound || require('./renderer-app-sound');
  var modelUi = globalThis.rendererChatsPanelModel || require('./renderer-chats-panel-model');
  var PAGE_SIZE = modelUi.PAGE_SIZE;
  var MAX_VISIBLE = modelUi.MAX_VISIBLE;
  var SEARCH_QUERY_MIN = 2;
  var SEARCH_QUERY_MAX = 200; // what sessions.searchMessages takes
  var SEARCH_MODULE_SRC = 'renderer/shell/renderer-chats-panel-search.js';
  var RESULT_BUTTONS = '[data-session-open], [data-message-open]';
  var buildChatsViewModel = modelUi.buildChatsViewModel;
  var projectsUi = globalThis.rendererChatsPanelProjects || require('./renderer-chats-panel-projects');

  var GENERAL_PROJECT_ID = treeUi.GENERAL_PROJECT_ID;

  function createChatsPanelController(deps) {
    var state = deps.state;
    // Rows/sections are built with createElement and inserted into
    // dom.conversationGroups, a host this module receives rather than owns --
    // so they must be created in the document that OWNS that host. An ambient
    // global that points at a DIFFERENT document (or none) yields nodes that
    // never render, with no error. Ambient/injected is only the fallback for
    // callers that pass no groups container.
    var documentRef = (deps.dom && deps.dom.conversationGroups && deps.dom.conversationGroups.ownerDocument)
      || deps.documentRef
      || (typeof document !== 'undefined' ? document : null);
    var windowRef = deps.windowRef || documentRef && documentRef.defaultView || globalThis;
    var dom = deps.dom || {};
    var callbacks = deps.callbacks || {};
    var actionButton = deps.inventory && deps.inventory.actionButton || globalThis.inventoryActionButton;
    var segmentedControl = deps.inventory && deps.inventory.segmentedControl || globalThis.inventorySegmentedControl;
    var visibleLimit = PAGE_SIZE;
    var scheduledFrame = 0;
    var pendingScrollPolicy = SCROLL_PRESERVE;
    var disposed = false;
    var lastSlowLogAt = 0;
    // The active chat last brought into view: a project the user collapses afterwards stays collapsed.
    var revealedActiveId = '';
    // A render while the list is not displayed (collapsed panel, other view) only marks it stale;
    // the list catches up once it has a size again. Without ResizeObserver every render runs.
    var listShown = true;
    var staleWhileHidden = false;
    var sizeObserver = null;
    var lastNodes = new Map();
    // Row 278: matches inside messages come from a module loaded on the first search. `wideKey` names the
    // view whose outside matches were asked for; `beforeSearch` is the list to go back to afterwards.
    var messageSearch = null;
    var messageSearchLoad = null;
    var wideKey = '';
    var beforeSearch = null;
    var restoreTop = null;
    // Row 278: the Bookmarks tab, loaded when it is first chosen.
    var bookmarkUi = windowRef.rendererChatMessageActionBindings;
    var bookmarks = null;
    var bookmarksTab = null;
    var bookmarksLoad = null;
    // Mounted rows whose linked children are folded: the only rows a runtime pass repaints.
    var collapsedParentIds = [];
    var treeChains = new Map();
    // Projects v2 filter: the shared project switcher (lazy) names projects
    // and opens the one project menu; cached once it resolves.
    var projectSwitcher = null;
    var projectSwitcherPromise = null;
    // Chats grouped by project (row 74): project sections, their menus, the group-by control and the saved view.
    var projectsCtl = projectsUi.createProjectGroupsController({
      state: state,
      documentRef: documentRef,
      windowRef: windowRef,
      actionButton: actionButton,
      contextMenu: deps.inventory && deps.inventory.contextMenu || windowRef.inventoryContextMenu,
      getSwitcher: function () { return projectSwitcher; },
      sectionOf: function (key) { return rows.getSection(key); },
      requestSwitcher: requestProjectSwitcher,
      scheduleRender: scheduleRender,
      setProjectFilter: setProjectFilter,
      appendClientLog: callbacks.appendClientLog,
      showToastMessage: callbacks.showToastMessage,
    });
    var rows = rowsUi.createRows({
      state: state, documentRef: documentRef, windowRef: windowRef, actionButton: actionButton, dom: dom, projectsCtl: projectsCtl, projectName: projectFilterName,
      bookmarkRow: function (item, tabStop, setRowMarkup) { return bookmarksTab.ensureRow(item, tabStop, setRowMarkup); },
    });
    var rowById = rows.rowById;
    var getVisibleSessionElements = rows.getVisibleSessionElements;
    var setRovingSession = rows.setRovingSession;
    var reconcileGroups = rows.reconcileGroups;
    var chrome = chromeUi.createChrome({
      documentRef: documentRef,
      dom: dom,
      callbacks: callbacks,
      actionButton: actionButton,
      segmentedControl: segmentedControl,
      projectsCtl: projectsCtl,
      projectFilterName: projectFilterName,
      isCurrentWorkspaceProject: isCurrentWorkspaceProject,
      getRow: function getRow(sessionId) { return rowById.get(sessionId); },
      setRovingSession: setRovingSession,
      bookmarksOn: bookmarksOn,
      // Row 251: main offers "New project from a folder" (desktop only; not the hosted browser or Remote Control).
      canCreateProject: function () {
        var projects = windowRef.jennyShell && windowRef.jennyShell.projects;
        return Boolean(projects && typeof projects.createFromFolder === 'function');
      },
    });
    var renderScopeControl = chrome.renderScopeControl;
    var renderTail = chrome.renderTail;
    var tailKey = chrome.tailKey;

    function nowMs() {
      return windowRef.performance && typeof windowRef.performance.now === 'function'
        ? windowRef.performance.now()
        : Date.now();
    }

    function bookmarksOn() { return Boolean(bookmarkUi && bookmarkUi.bookmarksEnabled(state)); }

    // The Bookmarks tab (row 278) gives way to a search, and is back when the box is cleared.
    function bookmarksOpen() { return Boolean(state.ui && state.ui.sidebarBookmarks === true && !currentQuery() && bookmarksOn()); }

    function loadBookmarksTab() {
      loadSearchStyles(); // a bookmark is drawn as a search result
      bookmarksLoad = bookmarksLoad || bookmarkUi.loadBookmarks(windowRef).then(function (module) {
        if (disposed) return;
        bookmarks = module;
        bookmarksTab = module.createTab({
          state: state, windowRef: windowRef, documentRef: documentRef, actionButton: actionButton,
          contextMenu: deps.inventory && deps.inventory.contextMenu || windowRef.inventoryContextMenu,
          titleEditor: windowRef.inventoryInlineTitleEditor, showToastMessage: callbacks.showToastMessage, render: function () { scheduleRender(); },
        });
        bookmarksTab.refresh();
        scheduleRender();
      }).catch(function (error) {
        bookmarksLoad = null;
        callbacks.appendClientLog && callbacks.appendClientLog('WARN', 'sessions.bookmarks_load_failed', { message: String(error && error.message || error).slice(0, 120) });
      });
    }

    function handleBookmarkEvent(event) {
      if (bookmarksTab) bookmarksTab.handleEvent(event);
    }

    function currentScope() {
      if (bookmarksOpen()) return 'bookmarks';
      return state.ui && state.ui.sidebarArchivedView === true ? 'archived' : 'recent';
    }

    function currentProjectFilter() {
      return String(state.ui && state.ui.chatsProjectFilter || '').trim();
    }

    // One request in flight; a failed or empty load clears it so a later render asks again.
    function requestProjectSwitcher() {
      if (projectSwitcher) return Promise.resolve(projectSwitcher);
      if (typeof callbacks.getProjectSwitcher !== 'function') return Promise.resolve(null);
      if (projectSwitcherPromise) return projectSwitcherPromise;
      projectSwitcherPromise = Promise.resolve().then(callbacks.getProjectSwitcher).then(function (switcher) {
        projectSwitcherPromise = null;
        if (disposed || !switcher) return null;
        projectSwitcher = switcher;
        // An already-loaded list paints now; the refresh (and its jenny:projects-changed) paints the rest.
        if (typeof switcher.getProjects === 'function' && switcher.getProjects().length) scheduleRender();
        if (typeof switcher.refresh === 'function') Promise.resolve(switcher.refresh()).then(function () { scheduleRender(); }).catch(function () {});
        return switcher;
      }, function () {
        projectSwitcherPromise = null;
        return null;
      });
      return projectSwitcherPromise;
    }

    // The label a group header shows, so a filter and a header never name one project differently.
    function projectFilterName(projectId) {
      if (!projectId) return jt('projects.filter.all', 'All projects');
      if (!projectSwitcher) requestProjectSwitcher();
      var project = projectSwitcher && typeof projectSwitcher.projectById === 'function' ? projectSwitcher.projectById(projectId) : null;
      return projectsCtl.labelOf(projectId) || (project && project.name) || modelUi.defaultProjectName(projectId);
    }

    // The filtered project can vanish (deleted in Settings): fall back to all.
    function reconcileProjectFilter() {
      var projectId = currentProjectFilter();
      if (!projectId || projectId === GENERAL_PROJECT_ID || !projectSwitcher) return projectId;
      if (projectSwitcher.getProjects().length && !projectSwitcher.projectById(projectId)) {
        state.ui.chatsProjectFilter = '';
        return '';
      }
      return projectId;
    }

    function isCurrentWorkspaceProject(projectId) {
      if (!projectSwitcher) return false;
      var current = projectSwitcher.currentProject();
      return current ? current.id === projectId : projectId === GENERAL_PROJECT_ID;
    }

    function pendingDeleteIds() {
      return new Set(Array.isArray(state.ui && state.ui.pendingSessionDeletes)
        ? state.ui.pendingSessionDeletes
        : []);
    }

    // Streaming or waiting-for-approval chats: a collapsed parent signals them on its chip, a collapsed project on its dot.
    function runtimeStates() {
      var streams = windowRef.rendererMultiStreamController;
      function read(name) {
        var ids = new Set();
        try { (streams && typeof streams[name] === 'function' ? streams[name]() : []).forEach(function (id) { ids.add(String(id)); }); } catch (_error) { /* best effort */ }
        return ids;
      }
      var streaming = read('getStreamingSessionIds');
      var approval = read('getApprovalPendingSessionIds');
      return {
        active: new Set(Array.from(streaming).concat(Array.from(approval))),
        stateOf: function (id) { return approval.has(id) ? 'approval' : (streaming.has(id) ? 'streaming' : ''); },
      };
    }

    function toggleChildren(sessionId) {
      var node = lastNodes.get(sessionId);
      if (!node || !node.hasChildren) return;
      treeUi.writeChildrenExpanded({ state: state, bridge: windowRef.jennyShell && windowRef.jennyShell.chatWorkspace, chains: treeChains, onChange: scheduleRender }, sessionId, !node.expanded);
    }

    function captureScrollAnchor() {
      return scrollUi.captureScrollAnchor(dom.conversationGroups, getVisibleSessionElements(), documentRef.activeElement);
    }

    function restoreScrollAnchor(snapshot, scrollPolicy) {
      if (scrollPolicy === SCROLL_RESET) dom.conversationGroups.scrollTop = 0;
      else scrollUi.restoreScrollAnchor(dom.conversationGroups, snapshot, getVisibleSessionElements(), rowById);
    }

    function restoreRemovedRowFocus(snapshot) {
      if (!snapshot.focusedSessionId || rowById.has(snapshot.focusedSessionId)) return;
      var rovingSessionId = rows.getRovingSessionId();
      var targetRow = rovingSessionId && rowById.get(rovingSessionId);
      if (!targetRow) return;
      focusQuiet(snapshot.focusedControl === 'menu'
        ? targetRow.querySelector('[data-session-action="menu"]')
        : targetRow.querySelector('[data-session-open]'));
    }
    function cancelFrame(id) {
      if (typeof windowRef.cancelAnimationFrame === 'function') windowRef.cancelAnimationFrame(id);
      else windowRef.clearTimeout && windowRef.clearTimeout(id);
    }

    function currentQuery() {
      return treeUi.normalizeInline(dom.searchInput && dom.searchInput.value).slice(0, SEARCH_QUERY_MAX);
    }

    function viewKey() { return JSON.stringify([currentQuery(), currentProjectFilter(), currentScope()]); }

    // On the box's first focus, so the results are styled by the time there are any.
    function loadSearchStyles() { windowRef.stylesheetLoaderUtils?.ensureGroup('chats-search'); }

    function loadMessageSearch(bridge) {
      var ready = function () { return Boolean(windowRef.rendererChatsPanelSearch); };
      messageSearchLoad = messageSearchLoad || Promise.resolve(ready() || windowRef.scriptLoaderUtils?.ensureScript?.({ src: SEARCH_MODULE_SRC, isReady: ready }))
        .catch(function () { return false; })
        .then(function (loaded) {
          if (disposed) return;
          messageSearch = loaded ? windowRef.rendererChatsPanelSearch.createMessageSearch({
            search: function (query) { return bridge.searchMessages(query); },
            onAnswer: function () { scheduleRender(); },
            setTimer: function (fn, ms) { return windowRef.setTimeout(fn, ms); },
            clearTimer: function (id) { windowRef.clearTimeout(id); },
          }) : { ask: function () { return { status: 'not_ready' }; }, clear: function () { messageSearch = messageSearchLoad = null; } };
          scheduleRender();
        });
    }

    /** What the view model needs to know about messages for the query on screen; null when there is none. */
    function askMessages(projectId) {
      var query = currentQuery();
      if (wideKey !== viewKey()) wideKey = ''; // asked for this view only, not for the next time it comes round
      if (query.length < SEARCH_QUERY_MIN) {
        if (messageSearch) messageSearch.clear();
        return query ? { status: 'names', wide: Boolean(wideKey) } : null;
      }
      var bridge = windowRef.jennyShell && windowRef.jennyShell.sessions;
      var answer = { status: 'pending' };
      if (!bridge || typeof bridge.searchMessages !== 'function') answer = { status: 'off' };
      else if (messageSearch) answer = messageSearch.ask(query, projectId);
      else loadMessageSearch(bridge);
      return Object.assign({ wide: Boolean(wideKey) }, answer);
    }

    function buildModel(runtime) {
      var projectId = reconcileProjectFilter();
      var model = buildChatsModel(runtime, projectId);
      if (!bookmarksOpen()) return model;
      if (!bookmarks) {
        loadBookmarksTab();
        return Object.assign(model, { scope: 'bookmarks', groups: [], visibleSessions: [], nodes: new Map(), hasMore: false, capped: false, emptyKind: '', spoken: '' });
      }
      return bookmarks.buildModel(model, {
        sessions: state.sessions, pendingDeleteIds: pendingDeleteIds(), projectId: projectId, projectName: projectFilterName(projectId),
        primaryHidden: state.features?.featureFlags?.primary_chat === false, visibleLimit: visibleLimit,
      });
    }

    function buildChatsModel(runtime, projectId) {
      return buildChatsViewModel({
        ...projectsCtl.modelOptions(),
        runtimeState: runtime.stateOf,
        isActive: function (id) { return runtime.active.has(id); },
        sessions: state.sessions,
        pendingDeleteIds: pendingDeleteIds(),
        scope: currentScope(),
        projectId: projectId,
        query: currentQuery(),
        messages: askMessages(projectId),
        visibleLimit: visibleLimit,
        primaryChatEnabled: state.features?.featureFlags?.primary_chat !== false,
      });
    }

    // The active chat must have a row: when it changes to one inside a collapsed project, or past
    // its project's shown page, open the project that far once (a later collapse is respected).
    function revealActive(model, runtime) {
      var activeId = String(state.currentSessionId || '');
      if (!activeId || activeId === revealedActiveId || model.query || model.scope === 'bookmarks') return model;
      if (model.visibleSessions.some(function (session) { return session.id === activeId; })) {
        revealedActiveId = activeId;
        return model;
      }
      // Not in this model at all (sessions still loading, other scope, filtered out, date grouping):
      // try again on a later render rather than spending the reveal.
      var placement = modelUi.projectPlacement(model, activeId);
      if (!placement) return model;
      revealedActiveId = activeId;
      return projectsCtl.reveal(placement.projectId, placement.roots) ? buildModel(runtime) : model;
    }

    /** Said once per settled query: nothing while messages have not answered. */
    function searchStatus(model) {
      if (model.messageStatus === 'pending') return '';
      return model.messageStatus === 'ok'
        ? jt('sidebar.chats.search.status', '{names} chat names, {messages} messages', { names: model.visibleCount, messages: model.hitCount })
        : jt('sidebar.chats.showingMatches', 'Showing {visible} of {total} matching chats.', { visible: model.visibleCount, total: model.matchedCount });
    }

    function renderNow() {
      // Clear the latch before any early return: a frame that fired while the
      // groups node was gone left scheduleRender wedged on its stale id. A
      // direct call also cancels the pending frame so nothing paints twice.
      if (scheduledFrame) cancelFrame(scheduledFrame);
      scheduledFrame = 0;
      if (disposed || !dom.conversationGroups) return null;
      staleWhileHidden = false;
      var scrollPolicy = pendingScrollPolicy;
      pendingScrollPolicy = SCROLL_PRESERVE;
      var startedAt = nowMs();
      var scrollAnchor = captureScrollAnchor();
      var runtime = runtimeStates();
      var model = revealActive(buildModel(runtime), runtime);
      var panelRoot = dom.conversationGroups.closest('.view-panel');
      if (panelRoot && model.noHistory) panelRoot.dataset.chatsHistory = 'none';
      else if (panelRoot) delete panelRoot.dataset.chatsHistory;
      renderScopeControl(model);
      if (dom.conversationCount) {
        var totalChats = model.recentTotal + model.archivedTotal;
        dom.conversationCount.textContent = String(totalChats);
        dom.conversationCount.setAttribute('aria-label', jt('sidebar.chats.totalChats', '{count} total chats', { count: totalChats }));
        // The rail holds at most 8 tabs; say how the two numbers relate.
        var openTabs = state.workspace && Array.isArray(state.workspace.openSessionIds) ? state.workspace.openSessionIds.length : 0;
        dom.conversationCount.setAttribute('title', openTabs > 0
          ? jt('sidebar.chats.countOpenAsTabs', '{count} chats · {open} open as tabs', { count: totalChats, open: openTabs })
          : jt('sidebar.chats.countChats', '{count} chats', { count: totalChats }));
      }
      lastNodes = model.nodes;
      var tailBefore = tailKey();
      var moved = reconcileGroups(model, scrollAnchor);
      if (projectsCtl.takeLayoutChange()) moved = true;
      collapsedParentIds = model.visibleSessions.filter(function (session) {
        var node = model.nodes.get(session.id);
        return node && node.hasChildren && !node.expanded;
      }).map(function (session) { return session.id; });
      projectsCtl.afterModel(model);
      renderTail(model);
      if (tailKey() !== tailBefore) moved = true;
      // Nothing moved or changed height: leave scrollTop alone and skip the forced layout of a re-measure.
      if (restoreTop !== null) dom.conversationGroups.scrollTop = restoreTop;
      else if (moved || scrollPolicy === SCROLL_RESET) {
        if (model.query) scrollAnchor.atBottom = false; // results grow downwards: stay with the rows being read
        restoreScrollAnchor(scrollAnchor, scrollPolicy);
      }
      restoreTop = null;
      if (dom.status) {
        var spoken = typeof model.spoken === 'string' ? model.spoken : model.query
          ? searchStatus(model)
          : (model.scope === 'archived' ? jt('sidebar.chats.showingArchived', 'Showing {visible} of {total} archived chats.', { visible: model.visibleCount, total: model.scopeTotal }) : jt('sidebar.chats.showingRecent', 'Showing {visible} of {total} recent chats.', { visible: model.visibleCount, total: model.scopeTotal }));
        // The region is polite: the same words written again would be spoken again.
        if (dom.status.textContent !== spoken) dom.status.textContent = spoken;
      }
      callbacks.afterRenderSessions && callbacks.afterRenderSessions(
        model.visibleSessions.map(function (session) { return rowById.get(session.id); }),
        model.visibleSessions
      );
      restoreRemovedRowFocus(scrollAnchor);
      announceRendered();
      var durationMs = nowMs() - startedAt;
      if (durationMs > SLOW_RENDER_MS && Date.now() - lastSlowLogAt >= SLOW_LOG_INTERVAL_MS) {
        lastSlowLogAt = Date.now();
        callbacks.appendClientLog && callbacks.appendClientLog(durationMs > STALLED_RENDER_MS ? 'WARN' : 'INFO', 'sidebar.render_slow', {
          durationMs: Math.round(durationMs * 10) / 10,
          sessionCount: Array.isArray(state.sessions) ? state.sessions.length : 0,
          visibleCount: model.visibleCount,
        });
      }
      return model;
    }

    function requestFrame(callback) {
      return typeof windowRef.requestAnimationFrame === 'function'
        ? windowRef.requestAnimationFrame(callback)
        : windowRef.setTimeout(callback, 0);
    }

    function scheduleRender(options) {
      if (disposed) return;
      if (options && options.resetLimit === true) {
        if (!currentQuery() && beforeSearch) {
          visibleLimit = beforeSearch.limit;
          restoreTop = beforeSearch.top;
          beforeSearch = null;
        } else {
          if (currentQuery() && !beforeSearch) beforeSearch = { limit: visibleLimit, top: dom.conversationGroups ? dom.conversationGroups.scrollTop : 0 };
          visibleLimit = PAGE_SIZE;
          restoreTop = null;
        }
      }
      if (options && (options.scrollPolicy === SCROLL_RESET || options.resetLimit === true)) {
        pendingScrollPolicy = SCROLL_RESET;
      }
      if (scheduledFrame) return;
      scheduledFrame = requestFrame(renderWhenShown);
    }

    // Listeners (the composer's project pill) read state, so a render deferred while hidden announces too.
    function announceRendered() {
      if (typeof windowRef.Event === 'function') dom.conversationGroups.dispatchEvent(new windowRef.Event('sidebar-rendered'));
    }

    // A scheduled render of a list that is not displayed only marks it stale; the badge and
    // inbox pass still runs on the rows that are there.
    function renderWhenShown() {
      if (listShown || disposed || !dom.conversationGroups) return renderNow();
      scheduledFrame = 0;
      staleWhileHidden = true;
      callbacks.afterRenderSessions && callbacks.afterRenderSessions(getVisibleSessionElements());
      announceRendered();
      return null;
    }

    function observeListSize() {
      if (!dom.conversationGroups || typeof windowRef.ResizeObserver !== 'function') return;
      sizeObserver = new windowRef.ResizeObserver(function (entries) {
        var box = entries[entries.length - 1].contentRect;
        listShown = box.width > 0 || box.height > 0;
        if (listShown && staleWhileHidden) scheduleRender();
      });
      sizeObserver.observe(dom.conversationGroups);
    }

    /** Back to the first page everywhere (date list and every project), list scrolled to the top. */
    function resetPaging() {
      beforeSearch = beforeSearch && currentQuery() ? { limit: PAGE_SIZE, top: 0 } : null;
      restoreTop = null;
      visibleLimit = PAGE_SIZE;
      projectsCtl.resetLimits();
      scheduleRender({ scrollPolicy: SCROLL_RESET });
    }

    function setScope(scope) {
      var archived = scope === 'archived';
      if (state.ui) {
        state.ui.sidebarArchivedView = archived;
        state.ui.sidebarBookmarks = scope === 'bookmarks';
      }
      if (scope === 'bookmarks') {
        if (dom.searchInput) dom.searchInput.value = '';
        if (bookmarksTab) bookmarksTab.refresh();
      }
      resetPaging();
      callbacks.appendClientLog && callbacks.appendClientLog('INFO', 'sessions.archived_view_toggled', { visible: archived });
    }

    function toggleScope() {
      setScope(currentScope() === 'archived' ? 'recent' : 'archived');
    }

    function handleScopeChange(event) {
      if (event && event.detail && event.detail.id === 'chats-scope') {
        setScope(event.detail.value);
      }
    }

    // Window-scoped, not persisted: the filter follows a Workspace switch (the
    // switcher sets state.ui.chatsProjectFilter) and can go back to all any time.
    function setProjectFilter(projectId) {
      if (!state.ui) state.ui = {};
      var next = String(projectId || '').trim();
      if (next === currentProjectFilter()) return;
      state.ui.chatsProjectFilter = next;
      resetPaging();
      callbacks.appendClientLog && callbacks.appendClientLog('INFO', 'sessions.project_filter_set', { projectId: next });
    }

    // Clicks on the filter row and the scope slot (the listener sits on each, so a match is inside it).
    function handleFilterControlsClick(event) {
      var newProject = event.target && event.target.closest && event.target.closest('[data-chats-new-project]');
      if (newProject) {
        event.preventDefault();
        requestProjectSwitcher().then(function (switcher) {
          if (!switcher || disposed) return;
          return switcher.createProjectFromFolder({ source: 'sidebar_row' });
        }).catch(function (error) {
          callbacks.appendClientLog && callbacks.appendClientLog('WARN', 'sessions.new_project_failed', { message: String(error && error.message || error).slice(0, 120) });
        });
        return;
      }
      var groupBy = event.target && event.target.closest && event.target.closest('[data-chats-group-by]');
      if (groupBy) {
        event.preventDefault();
        projectsCtl.openGroupByMenu(groupBy);
        return;
      }
      var button = event.target && event.target.closest && event.target.closest('[data-chats-project-filter]');
      if (!button) return;
      event.preventDefault();
      requestProjectSwitcher().then(function (switcher) {
        if (!switcher || disposed) return;
        return switcher.openFilterMenu({ anchor: button, selectedId: currentProjectFilter(), onPick: setProjectFilter });
      }).catch(function () {});
    }

    function handleProjectsChanged() {
      if (!disposed) scheduleRender();
    }

    function loadMore() {
      visibleLimit = bookmarksOpen() ? visibleLimit + PAGE_SIZE : Math.min(visibleLimit + PAGE_SIZE, MAX_VISIBLE);
      scheduleRender();
    }

    /** No search, no project filter, the given scope, first page; the list counts as shown. */
    function clearFilters(archived) {
      if (state.ui) {
        state.ui.sidebarArchivedView = archived;
        state.ui.sidebarBookmarks = false;
        state.ui.chatsProjectFilter = '';
      }
      if (dom.searchInput) dom.searchInput.value = '';
      listShown = true; // the frame renders before the size observer reports the expanded list
      resetPaging();
    }

    /**
     * Brings one chat's row into the list ("Show in Chats"): no search, its own scope, every project,
     * then its project opened far enough (grouped) or the date list paged far enough. Renders
     * synchronously; true when the row is mounted.
     */
    function revealSession(sessionId) {
      var id = String(sessionId || '');
      var session = (state.sessions || []).find(function (item) { return item && item.id === id; });
      if (!session || disposed) return false;
      clearFilters(Boolean(session.archived_at));
      var model = renderNow();
      if (!model || rowById.has(id)) return rowById.has(id);
      var placement = modelUi.projectPlacement(model, id);
      if (placement) {
        projectsCtl.reveal(placement.projectId, placement.roots);
        renderNow();
      }
      while (!placement && !rowById.has(id) && visibleLimit < MAX_VISIBLE) {
        visibleLimit = Math.min(visibleLimit + PAGE_SIZE, MAX_VISIBLE);
        renderNow();
      }
      return rowById.has(id);
    }

    // Runtime-only chrome pass (streaming/approval ticks): collapsed parents' chips and collapsed
    // projects' dots. Row badges have their own pass, so this never calls afterRenderSessions.
    function patchRuntimeState() {
      if (disposed) return;
      var runtime = runtimeStates();
      var parents = collapsedParentIds.map(function (id) { return rowById.get(id); }).filter(Boolean);
      if (parents.length) treeUi.patchCollapsedChips(parents, lastNodes, function (id) { return runtime.active.has(id); });
      projectsCtl.patchTones(runtime.stateOf);
    }

    /** Adds what matches outside the filter to the two groups; focus goes to the first row that brings. */
    function showElsewhere() {
      var known = new Set(dom.conversationGroups.querySelectorAll(RESULT_BUTTONS));
      wideKey = viewKey();
      renderNow();
      focusQuiet(Array.from(dom.conversationGroups.querySelectorAll(RESULT_BUTTONS)).find(function (button) { return !known.has(button); }));
    }

    function handlePanelClick(event) {
      if (bookmarksTab && bookmarksTab.handleEvent(event)) return;
      var message = event.target && event.target.closest && event.target.closest('[data-message-open]');
      if (message) {
        callbacks.openSessionAtMessage && callbacks.openSessionAtMessage(message.dataset.messageSession, message.dataset.messageOpen);
        return;
      }
      if (event.target && event.target.closest && event.target.closest('[data-chats-elsewhere] button')) {
        showElsewhere();
        return;
      }
      if (projectsCtl.handleClick(event)) return;
      var toggle = event.target && event.target.closest && event.target.closest('[data-session-toggle]');
      if (toggle && dom.conversationGroups.contains(toggle)) {
        event.preventDefault();
        toggleChildren(toggle.dataset.sessionToggle);
        return;
      }
      if (event.target && event.target.closest && event.target.closest('[data-chats-load-more]')) {
        loadMore();
        return;
      }
      var action = event.target && event.target.closest && event.target.closest('[data-chats-empty-action]');
      if (!action || !dom.conversationGroups.contains(action)) return;
      if (action.dataset.chatsEmptyAction === 'search') {
        if (dom.searchInput) dom.searchInput.value = '';
        resetPaging();
        dom.searchInput && dom.searchInput.focus();
      } else if (action.dataset.chatsEmptyAction === 'archived') {
        setScope('recent');
      } else if (action.dataset.chatsEmptyAction === 'project-all') {
        setProjectFilter('');
      } else {
        callbacks.newChat && callbacks.newChat();
      }
    }

    function dispose() {
      disposed = true;
      if (messageSearch) messageSearch.clear();
      if (bookmarksTab) bookmarksTab.dispose();
      if (stopFirstChat) stopFirstChat();
      if (scheduledFrame) cancelFrame(scheduledFrame);
      scheduledFrame = 0;
      if (sizeObserver) sizeObserver.disconnect();
      sizeObserver = null;
      dom.searchInput && dom.searchInput.removeEventListener('focus', loadSearchStyles);
      dom.scopeSlot && dom.scopeSlot.removeEventListener('inv-segmented-change', handleScopeChange);
      dom.scopeSlot && dom.scopeSlot.removeEventListener('click', handleFilterControlsClick);
      dom.projectRow && dom.projectRow.removeEventListener('click', handleFilterControlsClick);
      if (typeof callbacks.getProjectSwitcher === 'function') windowRef.removeEventListener('jenny:projects-changed', handleProjectsChanged);
      dom.conversationGroups && dom.conversationGroups.removeEventListener('click', handlePanelClick);
      dom.conversationGroups && dom.conversationGroups.removeEventListener('contextmenu', projectsCtl.handleContextMenu);
      ['contextmenu', 'keydown'].forEach(function (type) { dom.conversationGroups && dom.conversationGroups.removeEventListener(type, handleBookmarkEvent); });
      if (dom.scopeSlot) dom.scopeSlot.replaceChildren();
      if (dom.projectRow) dom.projectRow.replaceChildren();
      if (dom.conversationGroups) dom.conversationGroups.replaceChildren();
      if (dom.status) dom.status.textContent = '';
      rows.clear();
      projectsCtl.dispose();
    }

    dom.searchInput && dom.searchInput.addEventListener('focus', loadSearchStyles);
    dom.scopeSlot && dom.scopeSlot.addEventListener('inv-segmented-change', handleScopeChange);
    dom.scopeSlot && dom.scopeSlot.addEventListener('click', handleFilterControlsClick);
    dom.projectRow && dom.projectRow.addEventListener('click', handleFilterControlsClick);
    if (typeof callbacks.getProjectSwitcher === 'function') windowRef.addEventListener('jenny:projects-changed', handleProjectsChanged);
    soundUi.onChatsChanged(scheduleRender);
    var stopFirstChat = windowRef.rendererStreamWaitingLine ? windowRef.rendererStreamWaitingLine.firstChat.subscribe(scheduleRender) : null;
    dom.conversationGroups && dom.conversationGroups.addEventListener('click', handlePanelClick);
    dom.conversationGroups && dom.conversationGroups.addEventListener('contextmenu', projectsCtl.handleContextMenu);
    ['contextmenu', 'keydown'].forEach(function (type) { dom.conversationGroups && dom.conversationGroups.addEventListener(type, handleBookmarkEvent); });
    observeListSize();

    return {
      renderSessions: scheduleRender,
      renderNow: renderNow,
      revealSession: revealSession,
      setScope: setScope,
      toggleScope: toggleScope,
      setProjectFilter: setProjectFilter,
      loadMore: loadMore,
      setRovingSession: setRovingSession,
      getVisibleSessionElements: getVisibleSessionElements,
      patchRuntimeState: patchRuntimeState,
      dispose: dispose,
    };
  }

  return {
    buildChatsViewModel: buildChatsViewModel,
    createChatsPanelController: createChatsPanelController,
  };
});
