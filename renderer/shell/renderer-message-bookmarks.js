/* renderer/shell/renderer-message-bookmarks.js
 *
 * Bookmarks on a chat's messages (row 278): one change (mark, unmark, rename), and the Bookmarks tab of
 * the Chats sidebar. The tab also lists the member's private Team bookmarks (services/team/team-bookmarks.js,
 * marked from renderer/team/renderer-team-bookmarks.js). Loaded on the first use of either. The list lives on each chat's summary in
 * state.sessions, so the tab opens no transcript. The ribbon's own markup is boot code
 * (renderer-transcript-actions.js, renderer-chat-message-action-bindings.js).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererMessageBookmarks = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : String(d); };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const load = (name, path) => globalThis[name] || (typeof require === 'function' ? require(path) : null);
  const { escapeHtml, resolveDefaultTitle } = load('stringUtils', '../../shared/string-utils');
  const treeUi = load('rendererChatsPanelTree', './renderer-chats-panel-tree');
  const bindings = load('rendererChatMessageActionBindings', '../chat/renderer-chat-message-action-bindings');

  const MAX_NAME = 80;
  const MENU_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.25" cy="8" r="1.25" /><circle cx="8" cy="8" r="1.25" /><circle cx="12.75" cy="8" r="1.25" /></svg>';

  // ---- one change ----

  const listeners = new Set(); // the open tab's render

  /** Every drawn ribbon of one message (it may show in two panes), without waiting for a transcript render. */
  function paint(documentRef, messageId, on) {
    documentRef?.querySelectorAll('[data-message-action="bookmark"]').forEach((button) => {
      if (button.dataset.messageId !== messageId) return;
      const label = bindings.bookmarkLabel(on);
      button.setAttribute('aria-pressed', String(on));
      button.setAttribute('aria-label', label);
      button.title = label;
      button.closest('[data-hover-row]')?.toggleAttribute('data-bookmarked', on);
    });
  }

  function storeList(state, sessionId, bookmarks) {
    state.sessions = state.sessions.map((session) => (session?.id === sessionId ? { ...session, bookmarks } : session));
    state.sessionsRevision = (state.sessionsRevision || 0) + 1;
  }

  function refusal(reason) {
    if (reason === 'full') return jt('chat.bookmarks.full', 'This chat already has 100 bookmarks. Remove one first.');
    if (reason === 'message_not_found') return jt('chat.bookmarks.messageGone', 'That message is no longer in this chat.');
    return jt('chat.bookmarks.notSaved', 'Couldn\u2019t save the bookmark. Try again.');
  }

  // Team bookmarks as last read by the tab: kept by main on this PC, host text in them, never on a chat's summary.
  let teamRows = [];
  const teamListeners = new Set();
  /** A Team menu changed a bookmark in this window: the open tab reads them again. */
  function teamChanged() { teamListeners.forEach((listener) => { void listener(); }); }
  const isTeamRow = (row) => typeof row?.team_id === 'string' && typeof row.target?.message_id === 'string'
    && typeof (row.target.session_id || row.target.channel_id) === 'string' && typeof row.created_at === 'string';

  function teamItemsOf(rows) {
    return rows.map((row) => ({
      key: `team\u0000${row.team_id}\u0000${row.target.session_id || row.target.channel_id}\u0000${row.target.message_id}`,
      team: true, teamId: row.team_id, messageId: row.target.message_id, target: row.target, mark: row,
      name: row.name || row.excerpt || jt('chat.bookmarks.messageFrom', 'Message from {time}', { time: treeUi.formatSessionTime(row.message_at) }),
      at: row.message_at, where: String(row.place || ''),
    }));
  }

  function teamRefusal(reason) {
    return reason === 'full' ? jt('team.bookmarks.full', 'This team already has 200 bookmarks. Remove one first.') : refusal(reason);
  }

  let queue = Promise.resolve(); // one at a time, so two quick clicks end as the last one asked
  function inTurn(run) {
    const done = queue.then(run);
    queue = done.catch(() => {});
    return done;
  }
  /** `change` is what sessions.setBookmark takes. Rejects with words for the person, the ribbon put back. */
  function changeBookmark({ state, windowRef, sessionId, messageId, change }) {
    const documentRef = windowRef.document;
    paint(documentRef, messageId, change.on !== false);
    const run = async () => {
      let answer = null;
      try { answer = await windowRef.jennyShell.sessions.setBookmark(sessionId, messageId, change); } catch (_error) { /* refused below */ }
      if (answer?.ok === true) storeList(state, sessionId, answer.session?.bookmarks || []);
      else paint(documentRef, messageId, bindings.isBookmarked(state, messageId));
      listeners.forEach((listener) => listener());
      if (answer?.ok !== true) throw new Error(refusal(answer?.reason));
    };
    return inTurn(run);
  }

  // ---- the tab ----

  function itemsOf(sessions, options) {
    const items = [];
    for (const session of sessions) {
      if (!session?.id || !session.bookmarks?.length || options.pendingDeleteIds.has(session.id)) continue;
      if (options.projectId && treeUi.projectOf(session) !== options.projectId) continue;
      if (options.primaryHidden && treeUi.isPrimarySession(session)) continue;
      const title = resolveDefaultTitle(treeUi.normalizeInline(session.title));
      for (const mark of session.bookmarks) {
        items.push({
          key: `${session.id}\u0000${mark.message_id}`, sessionId: session.id, messageId: mark.message_id, mark,
          name: mark.name || mark.excerpt || jt('chat.bookmarks.messageFrom', 'Message from {time}', { time: treeUi.formatSessionTime(mark.message_at) }),
          at: mark.message_at,
          where: session.archived_at ? jt('chat.bookmarks.whereArchived', '{chat} \u00b7 Archived', { chat: title }) : title,
        });
      }
    }
    return items;
  }
  const newestFirst = (a, b) => b.mark.created_at.localeCompare(a.mark.created_at);

  /** The panel's model for this tab. `base` is the Recent model: its totals keep the tabs as they are. */
  function buildModel(base, options) {
    // A Team message is in no desktop project, so a project filter leaves them out.
    const chats = itemsOf(options.sessions, options);
    const items = (options.projectId ? chats : chats.concat(teamItemsOf(teamRows))).sort(newestFirst);
    const shown = items.slice(0, options.visibleLimit);
    const empty = options.projectId
      ? [jt('chat.bookmarks.emptyProjectTitle', 'No bookmarks in {project}.', { project: options.projectName }), jt('chat.bookmarks.emptyProjectDescription', 'Choose All projects to see the rest.')]
      : [jt('chat.bookmarks.emptyTitle', 'No bookmarks yet.'), jt('chat.bookmarks.emptyDescription', 'Point at a message and press the ribbon to keep it here.')];
    return {
      ...base,
      scope: 'bookmarks', grouping: 'bookmarks', groupByAvailable: base.groupByAvailable || base.grouping === 'project',
      visibleSessions: [], nodes: new Map(),
      groups: shown.length ? [{ key: 'bookmarks', kind: 'bookmarks', label: '', items: shown }] : [],
      matchedCount: items.length, visibleCount: shown.length, remaining: items.length - shown.length,
      hasMore: shown.length < items.length, capped: false, noHistory: false,
      emptyKind: items.length ? '' : 'bookmarks', emptyCopy: empty,
      spoken: jtn('chat.bookmarks.count', items.length, { count: items.length }, '{count} bookmark', '{count} bookmarks'),
    };
  }

  /* ctx: { state, windowRef, documentRef, actionButton, contextMenu, titleEditor, showToastMessage, render } */
  function createTab(ctx) {
    const { state, windowRef, documentRef } = ctx;
    const rowByKey = new Map();
    const itemByRow = new WeakMap();
    const signatures = new WeakMap();
    listeners.add(ctx.render);
    let disposed = false;
    teamRows = [];
    teamListeners.add(readTeam);

    function rowMarkup(item) {
      return ctx.actionButton({
        id: 'open-bookmark', plain: true, className: 'session-row__open chat-hit__open', title: item.where, tabIndex: -1,
        dataset: item.team ? { 'message-open': item.messageId, 'team-bookmark': item.teamId } : { 'message-open': item.messageId, 'message-session': item.sessionId },
        trustedHtml: `<span class="conversation-title session-row__title"><span class="session-row__title-text">${escapeHtml(item.name)}</span></span>`
          + `<time class="chat-hit__time" datetime="${escapeHtml(item.at)}">${escapeHtml(treeUi.formatSessionTime(item.at))}</time>`
          + `<span class="chat-hit__where">${escapeHtml(item.where)}</span>`,
      }) + ctx.actionButton({
        id: 'bookmark-menu', plain: true, className: 'conversation-action-button session-row__menu', ariaHaspopup: 'menu', tabIndex: -1,
        ariaLabel: jt('chat.bookmarks.actionsFor', 'Actions for bookmark {name}', { name: item.name }), title: jt('chat.bookmarks.actions', 'Bookmark actions'),
        dataset: { 'bookmark-menu': item.messageId }, trustedHtml: MENU_SVG,
      });
    }

    function ensureRow(item, tabStop, setRowMarkup) {
      let row = rowByKey.get(item.key);
      if (!row?.isConnected) {
        row = documentRef.createElement('li');
        row.className = 'session-row chat-hit chat-hit--mark';
        rowByKey.set(item.key, row);
      }
      itemByRow.set(row, item);
      const signature = JSON.stringify([item.name, item.where, item.at]);
      if (signatures.get(row) !== signature && !row.querySelector('.inv-inline-title-editor')) {
        const focused = row.contains(documentRef.activeElement);
        signatures.set(row, signature);
        setRowMarkup(row, rowMarkup(item));
        if (focused) openButton(row).focus({ preventScroll: true });
      }
      row.querySelectorAll('button').forEach((button) => { button.tabIndex = tabStop ? 0 : -1; });
      return row;
    }

    const openButton = (row) => row.querySelector('[data-message-open]');
    const rowOf = (event) => event.target?.closest?.('.chat-hit--mark') || null;

    // With the Team flag off they are not read; a failed or missing read leaves them out.
    let teamRead = 0;
    async function readTeam() {
      const read = teamRead += 1;
      const bridge = windowRef.jennyShell?.team;
      let rows = [];
      if (state.features?.featureFlags?.team === true && typeof bridge?.bookmarksList === 'function') {
        const answer = await bridge.bookmarksList({}).catch(() => null);
        if (answer?.ok === true && Array.isArray(answer.bookmarks)) rows = answer.bookmarks.filter(isTeamRow);
      }
      if (disposed || read !== teamRead) return; // an older read may answer last (JB-677)
      if (JSON.stringify(rows) === JSON.stringify(teamRows)) return;
      teamRows = rows;
      ctx.render();
    }

    function changeTeamBookmark(item, next) {
      const run = async () => {
        let answer = null;
        try { answer = await windowRef.jennyShell.team.bookmarkSet({ team_id: item.teamId, target: item.target, ...next }); } catch (_error) { /* refused below */ }
        await readTeam();
        void windowRef.rendererTeamBookmarks?.refresh(windowRef); // the Team menus say what is marked now
        if (answer?.ok !== true) throw new Error(teamRefusal(answer?.error?.reason));
      };
      return inTurn(run);
    }

    /** Shows the Team view and asks it for the message; a deleted one or a left team is said there. */
    async function openTeam({ teamId, target }) {
      const intent = target.session_id ? { kind: 'conversation', teamId, sessionId: target.session_id, messageId: target.message_id }
        : { kind: 'open', teamId, channelId: target.channel_id, messageId: target.message_id, seq: target.seq, threadRootId: target.root_id || '' };
      windowRef.rendererTopNavShellController?.openTeamView?.({ wait: true });
      // The Team scripts may still be loading for the view.
      for (let tries = 0; !windowRef.rendererTeamNotify && tries < 100; tries += 1) await new Promise((resolve) => windowRef.setTimeout(resolve, 100));
      if (windowRef.rendererTeamNotify?.request(intent) !== true) {
        ctx.showToastMessage?.(jt('team.bookmarks.openFailed', 'The Team view could not be opened. Try again.'), { tone: 'danger' });
      }
    }

    function change(item, next) {
      const done = item.team ? changeTeamBookmark(item, next)
        : changeBookmark({ state, windowRef, sessionId: item.sessionId, messageId: item.messageId, change: next });
      return done.then(() => true, (error) => { ctx.showToastMessage?.(error.message, { tone: 'danger' }); return false; });
    }

    function rename(row) {
      const item = itemByRow.get(row);
      ctx.titleEditor?.startInlineTitleEdit({
        titleEl: row.querySelector('.session-row__title-text'), initialValue: item.name, maxLength: MAX_NAME, allowEmpty: true,
        ariaLabel: jt('chat.bookmarks.renameLabel', 'Bookmark name'),
        onCommit: (value) => { void change(item, { on: true, name: value }); openButton(row)?.focus({ preventScroll: true }); },
        onCancel: () => { openButton(row)?.focus({ preventScroll: true }); ctx.render(); },
      });
    }

    async function remove(row) {
      const item = itemByRow.get(row);
      const neighbour = row.nextElementSibling || row.previousElementSibling;
      const hadFocus = row.contains(documentRef.activeElement);
      if (!await change(item, { on: false })) return;
      if (hadFocus && neighbour) openButton(neighbour)?.focus({ preventScroll: true });
      ctx.showToastMessage?.(jt('chat.bookmarks.removed', 'Bookmark removed.'), {
        actions: [{ id: 'bookmark-undo', label: jt('common.undo', 'Undo'), kind: 'primary',
          onClick: () => {
            const { name, excerpt, place, message_at: messageAt, created_at: createdAt } = item.mark;
            void change(item, { on: true, name, created_at: createdAt, ...(item.team ? { excerpt, place, message_at: messageAt } : {}) });
          } }],
      });
    }

    function openMenu(row, x, y) {
      ctx.contextMenu?.show({
        rootEl: documentRef.body, anchorX: x, anchorY: y, restoreFocusTo: openButton(row),
        items: [
          { label: jt('chat.bookmarks.rename', 'Rename'), action: () => rename(row) },
          { label: jt('chat.transcript.removeBookmark', 'Remove bookmark'), action: () => remove(row) },
        ],
      });
    }

    function menuBelow(row, element) {
      const rect = element.getBoundingClientRect();
      openMenu(row, rect.left, rect.bottom);
    }

    /** True when the event was one of this tab's. Opening a chat's row is the panel's own message click. */
    function handleEvent(event) {
      const row = rowOf(event);
      if (!row || event.target.closest('.inv-inline-title-editor')) return false;
      if (event.type === 'click') {
        const button = event.target.closest('[data-bookmark-menu]');
        if (button) menuBelow(row, button);
        else if (event.target.closest('[data-team-bookmark]')) void openTeam(itemByRow.get(row));
        else return false;
      } else if (event.type === 'contextmenu') openMenu(row, event.clientX, event.clientY);
      else if (event.altKey || event.ctrlKey || event.metaKey) return false;
      else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) menuBelow(row, row);
      else if (event.key === 'F2') rename(row);
      else if (event.key === 'Delete') void remove(row);
      else return false;
      event.preventDefault();
      return true;
    }

    // An edit or "Delete from here" drops bookmarks in the store without a new summary reaching this window.
    async function refresh() {
      await Promise.all([refreshChats(), readTeam()]);
    }

    async function refreshChats() {
      const rows = await windowRef.jennyShell?.sessions?.list?.().catch(() => null);
      if (!Array.isArray(rows)) return;
      const stored = new Map(rows.map((session) => [session?.id, session?.bookmarks || []]));
      const stale = (session) => stored.has(session?.id) && JSON.stringify(session.bookmarks || []) !== JSON.stringify(stored.get(session.id));
      if (!state.sessions.some(stale)) return;
      state.sessions = state.sessions.map((session) => (stale(session) ? { ...session, bookmarks: stored.get(session.id) } : session));
      state.sessionsRevision = (state.sessionsRevision || 0) + 1;
      ctx.render();
    }

    function dispose() {
      disposed = true;
      listeners.delete(ctx.render);
      teamListeners.delete(readTeam);
      teamRows = [];
      rowByKey.clear();
    }

    return { ensureRow, handleEvent, refresh, dispose };
  }

  return { buildModel, changeBookmark, createTab, teamChanged };
});
