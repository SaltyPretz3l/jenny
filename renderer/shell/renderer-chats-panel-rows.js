/* renderer/shell/renderer-chats-panel-rows.js
 * The Chats panel's keyed row and section reconcile: the markup and signature each chat row is built
 * from, the section a group renders into, the roving Tab stop and the list's row lookups. Split out of
 * renderer-chats-panel.js (row 236 W2.3); the controller keeps the model, the frame scheduling and
 * the events.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererChatsPanelRows = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  var jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };

  var PHOTO_ICON_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3.5" width="11" height="9" rx="1.5" /><circle cx="6" cy="7" r="1" /><path d="M13 10.5 10.25 7.75 5.5 12.5" /></svg>';
  // Four-point spark: the mark of the primary "Jenny" chat (row 69).
  var PRIMARY_MARK_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5c.6 3.6 2.9 5.9 6.5 6.5-3.6.6-5.9 2.9-6.5 6.5-.6-3.6-2.9-5.9-6.5-6.5C5.1 7.4 7.4 5.1 8 1.5z" /></svg>';

  const { escapeHtml, resolveDefaultTitle } = (typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null);
  var treeUi = globalThis.rendererChatsPanelTree || require('./renderer-chats-panel-tree');
  var scrollUi = globalThis.rendererChatsPanelScroll || require('./renderer-chats-panel-scroll');
  var normalizeInlineText = treeUi.normalizeInline;
  var focusQuiet = scrollUi.focusQuiet;
  var unreadUi = globalThis.rendererSessionUnread || (typeof require === 'function' ? require('./renderer-session-unread') : { count: function () { return 0; }, titleClass: function () { return ''; }, markup: function () { return ''; } });
  var soundUi = globalThis.rendererAppSound || require('./renderer-app-sound');
  var formatSessionTime = treeUi.formatSessionTime;
  var nearestSurvivingSessionId = scrollUi.nearestSurvivingSessionId;
  var ROW_FOCUS_SELECTORS = ['[data-session-action="menu"]', '[data-session-toggle]', '[data-session-open]'];

  // ctx: { state, documentRef, windowRef, actionButton, dom, projectsCtl }
  function createRows(ctx) {
    var state = ctx.state;
    var documentRef = ctx.documentRef;
    var windowRef = ctx.windowRef;
    var actionButton = ctx.actionButton;
    var dom = ctx.dom;
    var projectsCtl = ctx.projectsCtl;
    var rowById = new Map();
    // Per row: the markup signature it was built from, and the signature plus key its attributes were last written for.
    var rowKeys = new WeakMap();
    var groupByKey = new Map();
    var rovingSessionId = '';

    // The same model the canonical display state reports (last used, else preferred), read off the row's own summary.
    function modelLabel(session) {
      var model = normalizeInlineText(session.last_model_used || session.preferred_model || jt('sidebar.chats.modelPending', 'pending'));
      return model.length <= 26 ? model : model.slice(0, 23).trim() + '...';
    }

    function previewLabel(session) {
      var preview = normalizeInlineText(session.last_message_preview || jt('sidebar.chats.noMessagesYet', 'No messages yet.'));
      return preview.length <= 180 ? preview : preview.slice(0, 177).trim() + '...';
    }

    function isOfflineLockdownVisible(session) {
      return state.features?.featureFlags?.session_offline_lockdown === true
        && session?.lockdown === true;
    }

    function prefersReducedMotion() {
      return windowRef.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
    }

    function outcomeFor(id) {
      var outcome = state.awayDigest?.digest?.outcomeBySession?.[id];
      return outcome ? [outcome, state.awayDigest?.digest?.latestTerminalBySession?.[id]] : null;
    }

    function firstTag(sessionId) { return windowRef.rendererStreamWaitingLine ? windowRef.rendererStreamWaitingLine.firstChatRowTag(sessionId) : null; }

    function rowSignature(session, active, node) {
      var outbox = state.sendOutboxBySession instanceof Map ? state.sendOutboxBySession.get(session.id) || [] : [];
      return JSON.stringify({
        first: (firstTag(session.id) || {}).title || '',
        unread: unreadUi.count(session), sound: soundUi.rowMarkup(session),
        title: resolveDefaultTitle(session.title),
        updatedAt: session.updated_at || session.created_at || '',
        preview: session.last_message_preview || '',
        model: session.last_model_used || session.preferred_model || '',
        pinned: session.pinned === true,
        role: session.session_role || '',
        archived: Boolean(session.archived_at),
        active: active,
        type: session.session_type || '',
        provider: session.plugin_session && session.plugin_session.provider_name || '',
        icon: session.plugin_session && session.plugin_session.icon_token || '',
        lockdown: isOfflineLockdownVisible(session),
        outcome: outcomeFor(session.id),
        outbox: outbox.map(function (item) { return [item && item.id, item && item.revision, item && item.status]; }),
        paused: treeUi.isPrimarySession(session) && state.ui && state.ui.primaryChat && state.ui.primaryChat.paused === true ? 1 : 0,
        tree: treeUi.nodeSignature(node),
      });
    }

    function buildRowContents(session, active, tabStop, node) {
      var title = resolveDefaultTitle(normalizeInlineText(session.title));
      var accessibleTitle = title.length <= 120 ? title : title.slice(0, 117).trim() + '...';
      var isPlugin = session.session_type === 'plugin';
      var provider = normalizeInlineText(session.plugin_session && session.plugin_session.provider_name).slice(0, 40);
      var usesPhoto = isPlugin && session.plugin_session && session.plugin_session.icon_token === 'image';
      var lockdown = isOfflineLockdownVisible(session);
      var primary = treeUi.isPrimarySession(session);
      var sessionNoun = primary ? jt('sidebar.chats.primarySession', 'your Jenny chat') : isPlugin ? jt('sidebar.chats.pluginSession', '{provider} session', { provider: provider || jt('sidebar.chats.pluginFallback', 'plugin') }) : jt('sidebar.chats.session', 'session');
      var timestamp = session.updated_at || session.created_at || '';
      var outcome = outcomeFor(session.id);
      var when = outcome && formatSessionTime(outcome[1]);
      var outcomeLine = outcome ? '\n' + (outcome[0] === 'failed' ? jt('sidebar.chats.lastRunFailed', 'Last run failed · {when}', { when: when }) : outcome[0] === 'cancelled' ? jt('sidebar.chats.lastRunStopped', 'Stopped · {when}', { when: when }) : jt('sidebar.chats.lastRunFinished', 'Finished · {when}', { when: when })) : '';
      var outbox = state.sendOutboxBySession instanceof Map ? state.sendOutboxBySession.get(session.id) || [] : [];
      var failed = outbox.filter(function (item) { return item && (item.status === 'failed' || item.status === 'needs_review'); }).length;
      var outboxMarkup = outbox.length
        ? '<span class="send-outbox-badge' + (failed ? ' send-outbox-badge--failed' : '') + '" aria-label="'
          + escapeHtml(failed ? jtn('sidebar.chats.queuedSendFailedCount', failed, { count: failed }, '{count} queued send failed', '{count} queued send failed') : jtn('sidebar.chats.queuedSendCount', outbox.length, { count: outbox.length }, '{count} queued send', '{count} queued sends')) + '">'
          + escapeHtml(failed ? jt('sidebar.chats.outboxFailedShort', '{count} failed', { count: failed }) : jt('sidebar.chats.outboxQueuedShort', '{count} queued', { count: outbox.length })) + '</span>'
        : '';
      var pausedMarkup = primary && state.ui && state.ui.primaryChat && state.ui.primaryChat.paused === true
        ? '<span class="session-row__paused">' + escapeHtml(jt('sidebar.chats.paused', 'Paused')) + '</span>' : '';
      var pinMarkup = primary
        ? '<span class="session-row__primary-mark" aria-hidden="true">' + PRIMARY_MARK_SVG + '</span>'
        : session.pinned === true
        ? '<span class="session-row__pin" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M9.5 2 14 6.5l-3 .75-2.25 3.5L8 12 4 8l1.25-.75 3.5-2.25z" /><path d="M5.5 10.5 2.5 13.5" /></svg></span>'
        : '';
      var typeMarkup = usesPhoto
        ? '<span class="session-row__type-icon" aria-hidden="true">' + PHOTO_ICON_SVG + '</span>'
        : '';
      var lockdownMarkup = lockdown
        ? '<span class="session-offline-lockdown-badge session-row__lockdown-badge'
          + (prefersReducedMotion() ? '' : ' session-offline-lockdown-badge--fade')
          + '" title="' + escapeHtml(jt('sidebar.chats.offlineLockdown', 'Offline lockdown')) + '" aria-hidden="true">'
          + '<svg viewBox="0 0 16 16"><rect x="3.5" y="7" width="9" height="7" rx="1.5"></rect><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"></path></svg>'
          + '</span>'
        : '';
      var first = firstTag(session.id);
      var firstMarkup = first ? '<span class="session-row__first" title="' + escapeHtml(first.title) + '">' + escapeHtml(first.label) + '</span>' : '';
      var openMarkup = actionButton({
        id: 'open-session',
        plain: true,
        className: 'session-row__open',
        ariaLabel: lockdown ? jt('sidebar.chats.openSessionLockdown', 'Open {session} {title}, Offline lockdown', { session: sessionNoun, title: accessibleTitle }) : jt('sidebar.chats.openSession', 'Open {session} {title}', { session: sessionNoun, title: accessibleTitle }),
        title: (primary ? jt('sidebar.chats.primaryChatTitle', 'Your Jenny chat: ask what you were working on, what remains and what is next in any project.\nModel: {model}', { model: modelLabel(session) })
          : lockdown ? jt('sidebar.chats.sessionTitleLockdown', '{preview}\nModel: {model}\nOffline lockdown', { preview: previewLabel(session), model: modelLabel(session) }) : jt('sidebar.chats.sessionTitle', '{preview}\nModel: {model}', { preview: previewLabel(session), model: modelLabel(session) })) + outcomeLine,
        tabIndex: tabStop ? 0 : -1,
        dataset: { 'session-open': session.id, 'session-id': session.id },
        trustedHtml: '<span class="session-row__dot" aria-hidden="true"></span>'
          + '<span class="conversation-title session-row__title' + unreadUi.titleClass(session) + '">' + pinMarkup + typeMarkup + lockdownMarkup
          + '<span class="session-row__title-text">' + escapeHtml(title) + '</span>' + pausedMarkup + outboxMarkup + '</span>'
          + unreadUi.markup(session) + firstMarkup + '<time class="session-row__time" datetime="' + escapeHtml(timestamp) + '">' + escapeHtml(formatSessionTime(timestamp)) + '</time>'
          + treeUi.relationMarkup(session, node),
      });
      var menuMarkup = actionButton({
        id: 'session-menu',
        plain: true,
        className: 'conversation-action-button session-row__menu',
        ariaLabel: jt('sidebar.chats.actionsFor', 'Actions for {title}', { title: accessibleTitle }),
        ariaHaspopup: 'menu',
        title: jt('sidebar.chats.chatActions', 'Chat actions'),
        tabIndex: tabStop ? 0 : -1,
        dataset: { 'session-action': 'menu', 'session-id': session.id },
        trustedHtml: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.25" cy="8" r="1.25" /><circle cx="8" cy="8" r="1.25" /><circle cx="12.75" cy="8" r="1.25" /></svg>',
      });
      return openMarkup + soundUi.rowMarkup(session) + treeUi.branchMarkup(node, accessibleTitle, actionButton) + menuMarkup;
    }

    function ensureRow(session, active, tabStop, node) {
      var row = rowById.get(session.id);
      if (!row) {
        row = documentRef.createElement('li');
        row.className = 'conversation-item session-row';
        row.dataset.sessionId = session.id;
        rowById.set(session.id, row);
      }
      var signature = rowSignature(session, active, node);
      var keys = rowKeys.get(row);
      if (!keys) rowKeys.set(row, keys = { signature: '', attrsSignature: '', attrs: '' });
      if (keys.signature !== signature && !row.querySelector('.inv-inline-title-editor')) {
        var focusedControl = scrollUi.focusedSelector(row, ROW_FOCUS_SELECTORS);
        keys.signature = signature;
        row.innerHTML = buildRowContents(session, active, tabStop, node);
        var relation = row.querySelector('[id^="' + treeUi.RELATION_ID_PREFIX + '"]');
        if (relation) row.querySelector('[data-session-open]').setAttribute('aria-describedby', relation.id);
        if (focusedControl) focusQuiet(row.querySelector(focusedControl));
      }
      // The attributes below read the signature plus the Tab stop and the thread lines; an unchanged
      // row (the common case on every refresh) skips the writes and the style invalidation they cause.
      // A row kept by an open title editor stays stale, so it never records a key.
      var current = keys.signature === signature;
      var attrKey = tabStop + '|' + (node ? node.last + ':' + node.through.join(',') + ':' + node.parentId : '');
      if (current && keys.attrsSignature === signature && keys.attrs === attrKey) return row;
      keys.attrsSignature = current ? signature : '';
      keys.attrs = attrKey;
      row.dataset.sessionPinned = session.pinned === true ? 'true' : 'false';
      if (treeUi.isPrimarySession(session)) row.dataset.sessionRole = 'primary';
      else delete row.dataset.sessionRole;
      row.classList.toggle('session-row--primary', treeUi.isPrimarySession(session));
      row.dataset.sessionArchived = session.archived_at ? 'true' : 'false';
      row.dataset.sessionType = session.session_type === 'plugin' ? 'plugin' : 'chat';
      row.dataset.sessionLockdown = isOfflineLockdownVisible(session) ? 'true' : 'false';
      row.dataset.sessionProviderName = session.session_type === 'plugin'
        ? normalizeInlineText(session.plugin_session && session.plugin_session.provider_name)
        : '';
      row.classList.toggle('active', active);
      treeUi.applyNodeToRow(row, node);
      var openButton = row.querySelector('[data-session-open]');
      var menuButton = row.querySelector('[data-session-action="menu"]');
      openButton && openButton.setAttribute('tabindex', tabStop ? '0' : '-1');
      menuButton && menuButton.setAttribute('tabindex', tabStop ? '0' : '-1');
      if (openButton) {
        if (active) openButton.setAttribute('aria-current', 'page');
        else openButton.removeAttribute('aria-current');
      }
      return row;
    }

    function ensureGroup(group) {
      var section = groupByKey.get(group.key);
      if (group.kind === 'project') {
        section = projectsCtl.ensureSection(section, group);
        groupByKey.set(group.key, section);
        return section;
      }
      if (!section) {
        section = documentRef.createElement('section');
        section.className = 'conversation-group';
        section.dataset.chatsGroup = group.key;
        var heading = documentRef.createElement('h3');
        heading.className = 'group-label';
        var list = documentRef.createElement('ul');
        list.className = 'group-items';
        section.append(heading, list);
        groupByKey.set(group.key, section);
      }
      section.querySelector('.group-label').textContent = group.label;
      return section;
    }

    function chooseRovingSession(model, snapshot) {
      var ids = new Set(model.visibleSessions.map(function (session) { return session.id; }));
      if (snapshot && snapshot.focusedSessionId) {
        if (ids.has(snapshot.focusedSessionId)) return snapshot.focusedSessionId;
        var focusedFallback = nearestSurvivingSessionId(snapshot, snapshot.focusedIndex, ids);
        if (focusedFallback) return focusedFallback;
      }
      if (ids.has(rovingSessionId)) return rovingSessionId;
      var priorIndex = snapshot && snapshot.anchorIndex;
      var nearest = nearestSurvivingSessionId(snapshot, priorIndex, ids);
      if (nearest) return nearest;
      if (ids.has(state.currentSessionId)) return state.currentSessionId;
      return model.visibleSessions[0] && model.visibleSessions[0].id || '';
    }


    /** Keyed reconcile; true when it moved, added, removed or rebuilt anything (heights may have changed). */
    function reconcileGroups(model, snapshot) {
      var usedGroups = new Set();
      var usedRows = new Set();
      var sectionCursor = dom.conversationGroups.firstElementChild;
      var moved = false;
      rovingSessionId = chooseRovingSession(model, snapshot);
      model.groups.forEach(function (group) {
        var section = ensureGroup(group);
        var list = section.querySelector('.group-items');
        var rowCursor = list.firstElementChild;
        usedGroups.add(group.key);
        if (section !== sectionCursor) {
          dom.conversationGroups.insertBefore(section, sectionCursor);
          moved = true;
        } else sectionCursor = section.nextElementSibling;
        group.items.forEach(function (session) {
          var before = rowById.get(session.id);
          var signature = before && rowKeys.get(before) && rowKeys.get(before).signature;
          var row = ensureRow(session, session.id === state.currentSessionId, session.id === rovingSessionId, model.nodes.get(session.id));
          if (row !== before || rowKeys.get(row).signature !== signature) moved = true;
          usedRows.add(session.id);
          if (row !== rowCursor) {
            list.insertBefore(row, rowCursor);
            moved = true;
          } else rowCursor = row.nextElementSibling;
        });
      });
      groupByKey.forEach(function (section, key) {
        if (!usedGroups.has(key)) {
          section.remove();
          groupByKey.delete(key);
          moved = true;
        }
      });
      rowById.forEach(function (row, id) {
        if (!usedRows.has(id)) {
          row.remove();
          rowById.delete(id);
          moved = true;
        }
      });
      return moved;
    }

    function setRovingSession(sessionId) {
      rovingSessionId = String(sessionId || '');
      getVisibleSessionElements().forEach(function (row) {
        var selected = row.dataset.sessionId === rovingSessionId;
        var open = row.querySelector('[data-session-open]');
        // The Tab stop moved outside a render: the row's recorded attribute key no longer matches its DOM.
        var keys = rowKeys.get(row);
        if (keys && open && open.getAttribute('tabindex') !== (selected ? '0' : '-1')) keys.attrs = '';
        open?.setAttribute('tabindex', selected ? '0' : '-1');
        row.querySelector('[data-session-action="menu"]')?.setAttribute('tabindex', selected ? '0' : '-1');
      });
    }

    function getVisibleSessionElements() {
      return dom.conversationGroups
        ? dom.conversationGroups.querySelectorAll('.conversation-item[data-session-id]')
        : [];
    }

    return {
      rowById: rowById,
      reconcileGroups: reconcileGroups,
      setRovingSession: setRovingSession,
      getRovingSessionId: function getRovingSessionId() { return rovingSessionId; },
      getSection: function getSection(key) { return groupByKey.get(key) || null; },
      getVisibleSessionElements: getVisibleSessionElements,
      clear: function clear() { rowById.clear(); groupByKey.clear(); },
    };
  }

  return { createRows: createRows };
});
