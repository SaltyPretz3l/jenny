/* renderer/shell/renderer-chats-panel-chrome.js
 * The Chats panel's list chrome: the scope and project-filter controls, the empty state and the
 * pagination footer. Split out of renderer-chats-panel.js (row 236 W2.3); the controller decides when
 * each is drawn and what a click on it does.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererChatsPanelChrome = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const { escapeHtml } = (typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null);
  var scrollUi = globalThis.rendererChatsPanelScroll || require('./renderer-chats-panel-scroll');
  var focusQuiet = scrollUi.focusQuiet;
  var PAGE_SIZE = (globalThis.rendererChatsPanelModel || require('./renderer-chats-panel-model')).PAGE_SIZE;
  var NEW_PROJECT_SVG = '<svg class="chats-project-filter-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.5h4.5A1.5 1.5 0 0 1 14 6v5.5A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5z"/><path d="M8 6.75v4M6 8.75h4"/></svg>';

  // ctx: { documentRef, dom, callbacks, actionButton, segmentedControl, projectsCtl, projectFilterName,
  //   isCurrentWorkspaceProject, getRow, setRovingSession, canCreateProject }
  function createChrome(ctx) {
    var documentRef = ctx.documentRef;
    var dom = ctx.dom;
    var callbacks = ctx.callbacks;
    var actionButton = ctx.actionButton;
    var segmentedControl = ctx.segmentedControl;
    var projectsCtl = ctx.projectsCtl;
    var projectFilterName = ctx.projectFilterName;
    var isCurrentWorkspaceProject = ctx.isCurrentWorkspaceProject;
    var setRovingSession = ctx.setRovingSession;
    var lastScopeSignature = '';

    // Row 251 (D2 A): "New project" sits with the project controls, icon only (a label squeezes the filter
    // name to "All…" in the default panel); its name is the tooltip and the accessible name.
    function newProjectMarkup() {
      if (typeof callbacks.getProjectSwitcher !== 'function' || typeof ctx.canCreateProject !== 'function' || !ctx.canCreateProject()) return '';
      return actionButton({
        plain: true,
        className: 'chats-project-filter chats-new-project',
        ariaLabel: jt('sidebar.chats.projects.newProject', 'New project'),
        title: jt('sidebar.chats.projects.newProjectTitle', 'New project from a folder'),
        dataset: { 'chats-new-project': '1' },
        trustedHtml: NEW_PROJECT_SVG,
      });
    }

    function renderScopeControl(model) {
      if (!dom.scopeSlot) return;
      var filterLabel = projectFilterName(model.projectId);
      var signature = JSON.stringify([model.scope, model.recentTotal, model.archivedTotal, model.projectId, model.grouping,
        model.groupByAvailable, projectsCtl.groupMode(), filterLabel]);
      if (signature === lastScopeSignature) return;
      var focusedScope = documentRef.activeElement && dom.scopeSlot.contains(documentRef.activeElement)
        ? documentRef.activeElement.dataset && documentRef.activeElement.dataset.value
        : '';
      var filterHost = dom.projectRow || dom.scopeSlot;
      var focusedFilter = scrollUi.focusedSelector(filterHost, ['[data-chats-project-filter]', '[data-chats-new-project]', '[data-chats-group-by]']);
      lastScopeSignature = signature;
      var filterMarkup = typeof callbacks.getProjectSwitcher === 'function'
        ? actionButton({
          plain: true,
          className: 'chats-project-filter' + (model.projectId ? ' chats-project-filter--set' : ''),
          ariaHaspopup: 'menu',
          ariaLabel: jt('sidebar.chats.projectFilterLabel', 'Filter chats by project: {name}', { name: filterLabel }),
          title: jt('sidebar.chats.projectFilterTitle', 'Filter by project'),
          dataset: { 'chats-project-filter': model.projectId || 'all' },
          trustedHtml: '<svg class="chats-project-filter-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.5h4.5A1.5 1.5 0 0 1 14 6v5.5A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5z"/></svg>'
            + '<span class="chats-project-filter-name">' + escapeHtml(filterLabel) + '</span>'
            + '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4.5 6.5 3.5 3.5 3.5-3.5"/></svg>',
        })
        : '';
      // The filter lives on its own row above the tabs (index.html #chatsProjectRow);
      // a host without that row (the unit harnesses) keeps it in the scope slot.
      var groupByMarkup = projectsCtl.groupByMarkup(model);
      var rowMarkup = filterMarkup + newProjectMarkup() + groupByMarkup;
      if (dom.projectRow) dom.projectRow.innerHTML = rowMarkup;
      dom.scopeSlot.innerHTML = (dom.projectRow ? '' : rowMarkup) + segmentedControl({
        id: 'chats-scope',
        className: 'chats-scope-control',
        ariaLabel: jt('sidebar.chats.historyScope', 'Chat history scope'),
        value: model.scope,
        options: [
          { value: 'recent', label: jt('sidebar.chats.recent', 'Recent') },
          { value: 'archived', label: model.archivedTotal === 0 ? jt('sidebar.chats.archived', 'Archived') : jt('sidebar.chats.archivedCount', 'Archived {count}', { count: model.archivedTotal }) },
        ],
      });
      if (focusedScope) {
        focusQuiet(dom.scopeSlot.querySelector('[data-value="' + model.scope + '"]')
          || dom.scopeSlot.querySelector('[data-value="' + focusedScope + '"]'));
      } else if (focusedFilter) {
        focusQuiet(filterHost.querySelector(focusedFilter));
      }
    }

    // The filtered project is empty. Offer a new chat there only when that is
    // where a new chat would truthfully land (the current Workspace project);
    // otherwise offer the way back to every project.
    function projectEmptyAction(model) {
      var name = projectFilterName(model.projectId);
      return isCurrentWorkspaceProject(model.projectId)
        ? { label: jt('sidebar.chats.newChatIn', 'New chat in {name}', { name: name }), action: 'project-new' }
        : { label: jt('sidebar.chats.showAllProjects', 'Show all projects'), action: 'project-all' };
    }

    function emptyCopy(model) {
      if (model.emptyKind === 'search') {
        return [jt('sidebar.chats.searchEmptyTitle', 'No chats match your search.'), jt('sidebar.chats.searchEmptyDescription', 'Try a different title or preview term.')];
      }
      if (model.emptyKind === 'archived') {
        return [jt('sidebar.chats.archivedEmptyTitle', 'No archived chats.'), jt('sidebar.chats.archivedEmptyDescription', 'Archive a chat from its row menu and it will appear here.')];
      }
      if (model.emptyKind === 'project') {
        var name = projectFilterName(model.projectId);
        return [
          jt('sidebar.chats.projectEmptyTitle', 'No chats in {name} yet.', { name: name }),
          isCurrentWorkspaceProject(model.projectId)
            ? jt('sidebar.chats.projectEmptyDescription', 'Start one and it will appear here.')
            : jt('sidebar.chats.projectEmptyElsewhere', 'New chats start in the current Workspace project.'),
        ];
      }
      return [jt('sidebar.chats.emptyTitle', 'No chats yet.'), model.noHistory ? '' : jt('sidebar.chats.emptyDescription', 'Start a conversation and it will appear here.')];
    }

    /** A marked direct child of the list (empty state, pagination): no scan of every row. */
    function listChild(attribute) {
      var children = dom.conversationGroups.children;
      for (var index = children.length - 1; index >= 0; index -= 1) {
        if (children[index].hasAttribute(attribute)) return children[index];
      }
      return null;
    }

    /** What the empty state and pagination currently say: a change there shifts the list's bottom. */
    function tailKey() {
      var empty = listChild('data-chats-empty');
      var pagination = listChild('data-chats-pagination');
      return (empty ? empty.textContent : '') + '\u0000' + (pagination ? pagination.textContent : '');
    }

    function renderEmpty(model) {
      var empty = listChild('data-chats-empty');
      if (!model.emptyKind) {
        empty && empty.remove();
        return;
      }
      if (!empty) {
        empty = documentRef.createElement('div');
        empty.className = 'empty-state sidebar-empty-state';
        empty.dataset.chatsEmpty = 'true';
        empty.innerHTML = '<div class="sidebar-empty-title"></div><div class="sidebar-empty-copy"></div>'
          + '<div class="sidebar-empty-action-slot"></div>';
        dom.conversationGroups.appendChild(empty);
      }
      var copy = emptyCopy(model);
      empty.dataset.emptyKind = model.emptyKind;
      empty.querySelector('.sidebar-empty-title').textContent = copy[0];
      empty.querySelector('.sidebar-empty-copy').textContent = copy[1];
      var projectAction = model.emptyKind === 'project' ? projectEmptyAction(model) : null;
      empty.querySelector('.sidebar-empty-action-slot').innerHTML = model.noHistory && empty.closest('.view-panel')?.querySelector('.new-chat-button:not([hidden]):not(.hidden)') ? '' : actionButton({
        id: 'chats-empty-action',
        label: projectAction ? projectAction.label : (model.emptyKind === 'search'
          ? jt('sidebar.chats.clearSearch', 'Clear search') : (model.emptyKind === 'archived' ? jt('sidebar.chats.viewRecentChats', 'View recent chats') : jt('sidebar.chats.newChat', 'New chat'))),
        variant: 'ghost', size: 'sm', className: 'sidebar-empty-action',
        dataset: { 'chats-empty-action': projectAction ? projectAction.action : model.emptyKind },
      });
      dom.conversationGroups.appendChild(empty);
    }

    function focusFirstNewSession(model, previousVisibleCount) {
      if (!model.visibleSessions.length) return;
      var targetIndex = Math.min(
        Math.max(Number.isFinite(previousVisibleCount) ? previousVisibleCount : 0, 0),
        model.visibleSessions.length - 1
      );
      var targetId = model.visibleSessions[targetIndex] && model.visibleSessions[targetIndex].id;
      var targetRow = targetId && ctx.getRow(targetId);
      var target = targetRow && targetRow.querySelector('[data-session-open]');
      if (!target) return;
      setRovingSession(targetId);
      focusQuiet(target);
    }

    function renderPagination(model) {
      var pagination = listChild('data-chats-pagination');
      var paginationHadFocus = Boolean(
        pagination && documentRef.activeElement && pagination.contains(documentRef.activeElement)
      );
      var previousVisibleCount = pagination
        ? Number(pagination.dataset.visibleCount)
        : model.visibleCount;
      var focusTarget = null;
      if (!model.hasMore && !model.capped) {
        pagination && pagination.remove();
        if (paginationHadFocus) focusFirstNewSession(model, previousVisibleCount);
        return;
      }
      if (!pagination) {
        pagination = documentRef.createElement('div');
        pagination.className = 'chats-panel-pagination';
        pagination.dataset.chatsPagination = 'true';
        dom.conversationGroups.appendChild(pagination);
      }
      if (model.hasMore) {
        var label = jt('sidebar.chats.loadMore', 'Load {count} more', { count: Math.min(PAGE_SIZE, model.remaining) });
        var loadMoreButton = pagination.querySelector('[data-chats-load-more]');
        if (!loadMoreButton) {
          pagination.innerHTML = actionButton({
            id: 'chats-load-more',
            label: label,
            variant: 'ghost',
            size: 'sm',
            className: 'chats-panel-load-more',
            dataset: { 'chats-load-more': 'true' },
          });
          loadMoreButton = pagination.querySelector('[data-chats-load-more]');
        } else {
          loadMoreButton.textContent = label;
        }
        if (paginationHadFocus) focusTarget = loadMoreButton;
        pagination.removeAttribute('tabindex');
      } else {
        pagination.textContent = model.query
          ? jt('sidebar.chats.searchLimitNotice', 'Showing the first 200 matches. Refine your search to narrow the list.')
          : jt('sidebar.chats.historyLimitNotice', 'Showing the newest 500 chats. Search to find older chats.');
        pagination.tabIndex = -1;
        if (paginationHadFocus) focusTarget = pagination;
      }
      pagination.dataset.visibleCount = String(model.visibleCount);
      if (pagination !== dom.conversationGroups.lastElementChild) {
        dom.conversationGroups.appendChild(pagination);
      }
      if (focusTarget && documentRef.activeElement !== focusTarget) focusQuiet(focusTarget);
    }

    return {
      renderScopeControl: renderScopeControl,
      renderEmpty: renderEmpty,
      renderPagination: renderPagination,
      tailKey: tailKey,
    };
  }

  return { createChrome: createChrome };
});
