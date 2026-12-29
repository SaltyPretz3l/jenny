'use strict';

// The Chats stop (row 229, phone C4; the list redesigned for row 277): Needs you tray, Jenny's chat and the projects
// that fold (chats-groups.js), a Show sheet that asks the PC for one project's chats, Load earlier chats pagination, and
// New chat and Search (chats-search.js) floating over the end of the list. With Full control a long press on a row opens
// the chat's sheet (chat-actions.js) and the list ends with Archived chats. The list is keyed: a live update changes only
// what differs.
const { el, clear, button } = require('../remote-dom');
const { icon } = require('../remote-icons');
const { openSheet } = require('../remote-overlay');
const { card, optionRow } = require('../remote-places');
const { reconcileList } = require('../remote-list');
const { enter } = require('../remote-motion');
const { skeleton } = require('../remote-skeleton');
const { showToast } = require('../remote-toast');
const { createInboxView, noticeText, refusalText, holdFocus } = require('./inbox-view');
const { retryButton } = require('./files-parts');
const { createChatsSearch } = require('./chats-search');
const { createChatsBookmarks } = require('./chats-bookmarks');
const { createChatGroups, projectChoices, GENERAL_PROJECT_ID } = require('./chats-groups');
const { createChatActions, removedChats } = require('./chat-actions');
const { openArchived } = require('./archived-sheet');

const PAGE = 30;
const PROJECT_PAGE = 50;

const listOf = (data) => (Array.isArray(data && data.sessions) ? data.sessions.filter(Boolean) : []);
const cursorOf = (data) => (data && typeof data.next_cursor === 'string' && data.next_cursor ? data.next_cursor : null);
const hasFull = (snapshot) => snapshot.full?.state === 'on';

function createChatsView({
  state, transport, nav, jt, now = Date.now, setTimer, clearTimer,
}) {
  let container = null;
  let unsubscribe = null;
  let tray = null;
  let listHost = null;
  let openedSheet = null;
  let shown = null;
  let selectedProject = 'all';
  let loadingMore = false;
  let moreButton = null;
  let loadingShown = false;
  let search = null;
  let bookmarks = null;
  let groups = null;
  let filterButton = null;
  let newChat = null;
  let creating = false;
  let actions = null;
  let closeArchived = null;
  // What has been asked about each project: its next page, and its rows, which a refresh of the newest page drops.
  const asked = new Map();

  function closeSheet() {
    if (openedSheet) openedSheet.close();
    openedSheet = null;
  }

  const choices = () => projectChoices(state.get().bootstrap && state.get().bootstrap.projects, jt);

  async function create(projectId, failed) {
    if (creating) return;
    creating = true;
    newChat.setAttribute('aria-busy', 'true');
    const place = nav.place();
    try {
      const data = await transport.command('sessions.create', { project_id: projectId });
      const session = data && data.session;
      if (!session || typeof session.session_id !== 'string') throw new Error('no session');
      state.set({ sessions: [session, ...state.get().sessions.filter((row) => row.session_id !== session.session_id)] });
      closeSheet();
      // The chat is in the list either way: it opens only for someone who waited for it.
      if (container && nav.place() === place) nav.go('chat', { session_id: session.session_id });
    } catch {
      failed(jt('remote.pwa.chats.createFailed', 'Could not start a chat. Try again.'));
    } finally {
      creating = false;
      newChat.removeAttribute('aria-busy');
    }
  }

  function projectEntry(id) {
    if (!asked.has(id)) {
      asked.set(id, {
        cursor: null, loaded: false, loading: false, failed: '', wantMore: false, rows: new Map(),
      });
    }
    return asked.get(id);
  }

  // Asks for a project's first page, or its next one. The caller draws what is now on its way.
  async function loadProject(id, { more = false } = {}) {
    const entry = projectEntry(id);
    if (entry.loading) return;
    const cursor = more ? entry.cursor : null;
    entry.loading = true;
    entry.failed = '';
    let incoming = [];
    let again = false;
    try {
      const data = await transport.command('sessions.list', { project_id: id, limit: PROJECT_PAGE, ...(cursor ? { cursor } : {}) });
      incoming = listOf(data);
      entry.loaded = true;
      entry.cursor = cursorOf(data);
    } catch (error) {
      // The chat the next page starts from is gone: start this project over from its newest.
      again = Boolean(cursor) && error && error.reason === 'invalid_request';
      if (again) Object.assign(entry, { cursor: null, loaded: false });
      else entry.failed = refusalText(error && error.reason, jt);
    }
    entry.loading = false;
    if (!container || asked.get(id) !== entry) return;
    for (const row of incoming) entry.rows.set(row.session_id, row);
    const current = state.get().sessions;
    const known = new Set(current.map((row) => row.session_id));
    // Joined at the front, never past the row the unfiltered paging starts from; a row already there wins.
    const added = incoming.filter((row) => !known.has(row.session_id));
    if (added.length) state.set({ sessions: added.concat(current) });
    const next = again || (entry.wantMore && entry.cursor && !entry.failed);
    entry.wantMore = false;
    if (next) void loadProject(id, { more: !again });
    renderList();
  }

  async function loadMoreChats() {
    if (selectedProject !== 'all') {
      const entry = projectEntry(selectedProject);
      // Tapped while the first page is still coming: the next one follows it.
      if (entry.loading) entry.wantMore = true;
      else void loadProject(selectedProject, { more: true });
      renderList();
      return;
    }
    const cursor = state.get().sessionsNextCursor;
    if (loadingMore || !cursor) return;
    loadingMore = true;
    renderList();
    try {
      const data = await transport.command('sessions.list', { limit: PAGE, cursor });
      if (!container) return;
      const incoming = listOf(data);
      const current = state.get().sessions || [];
      const known = new Map(current.map((row) => [row.session_id, row]));
      const paged = new Set(incoming.map((row) => row.session_id));
      // In page order at the end, also a row a project had brought in already: the next page starts after the last.
      const merged = current.filter((row) => !paged.has(row.session_id)).concat(incoming.map((row) => known.get(row.session_id) || row));
      state.set({ sessions: merged, sessionsNextCursor: cursorOf(data) });
    } catch (error) {
      // The chat the next page starts from is gone: start over from the newest. Anything else keeps the list there is.
      if (error && error.reason === 'invalid_request') await nav.refresh(['sessions'], { fresh: true });
    } finally {
      loadingMore = false;
      if (container) renderList();
    }
  }

  // A sheet of choices in one card. `pressed` marks the chosen one, where one is.
  function openChoices(title, options, extra = []) {
    const doc = container.ownerDocument;
    closeSheet();
    openedSheet = openSheet(doc, container, { title, children: [card(doc, options.map((option) => optionRow(doc, option))), ...extra] });
  }

  function openNewChat() {
    const doc = container.ownerDocument;
    const projects = choices();
    // With only General there is nothing to ask.
    if (projects.length === 1) {
      void create(GENERAL_PROJECT_ID, (text) => showToast(doc, text, { setTimer, clearTimer }));
      return;
    }
    const problem = el(doc, 'p', { className: 'rp-note rp-notice', data: { role: 'notice' }, attrs: { role: 'status' } });
    openChoices(jt('remote.pwa.chats.workIn', 'Work in'), projects.map(({ id, name }) => ({
      label: name, data: { 'project-id': id }, onPick: () => { void create(id, (text) => { problem.textContent = text; }); },
    })), [problem]);
  }

  function chooseProject(id) {
    closeSheet();
    if (selectedProject === id) return;
    selectedProject = id;
    if (id !== 'all') {
      groups.unfold(id);
      if (!projectEntry(id).loaded) void loadProject(id);
    }
    renderList({ picked: true });
  }

  function openFilter() {
    const all = { id: 'all', name: jt('remote.pwa.chats.allProjects', 'All projects') };
    openChoices(jt('remote.pwa.chats.showTitle', 'Show'), [all, ...choices()].map(({ id, name }) => ({
      label: name, data: { 'filter-project': id }, pressed: selectedProject === id, onPick: () => chooseProject(id),
    })));
  }

  // The header's Show button, only while there is a named project to show.
  function syncFilterButton(doc) {
    const projects = choices();
    const named = projects.length > 1;
    if (!named || !projects.some((choice) => choice.id === selectedProject)) selectedProject = 'all';
    if (!named) {
      if (filterButton) filterButton.remove();
      filterButton = null;
      return;
    }
    if (!filterButton) {
      filterButton = button(doc, {
        id: 'filter', plain: true, className: 'rp-roundbtn', ariaLabel: jt('remote.pwa.chats.showTitle', 'Show'), ariaHaspopup: 'dialog', children: [icon(doc, 'filter')],
      });
      filterButton.addEventListener('click', openFilter);
      nav.setHeader({ trailing: filterButton });
    }
    if (selectedProject === 'all') filterButton.removeAttribute('aria-pressed');
    else filterButton.setAttribute('aria-pressed', 'true');
  }

  // Says which project is all that is shown, with the way back.
  function onlyProjectPart(doc) {
    const { name } = choices().find((choice) => choice.id === selectedProject);
    return {
      id: 'only-project',
      sig: `${selectedProject}:${name}`,
      build: () => {
        const showAll = button(doc, {
          id: 'show-all', variant: 'ghost', size: 'sm', className: 'rp-morebtn', label: jt('remote.pwa.chats.showAll', 'Show all'),
        });
        // The line goes with the choice, so the keyboard lands on the button that brings it back.
        showAll.addEventListener('click', () => { chooseProject('all'); filterButton?.focus({ preventScroll: true }); });
        return el(doc, 'div', { className: 'rp-only', data: { role: 'only-project' } }, [
          el(doc, 'span', { text: jt('remote.pwa.chats.onlyProject', 'Showing {name} only', { name }) }),
          showAll,
        ]);
      },
    };
  }

  function matchesFilter(row) {
    if (selectedProject === 'all') return true;
    const pid = row.project_id || GENERAL_PROJECT_ID;
    return pid === selectedProject;
  }

  // The chosen project's chats: the shared list's, which are live, and the older ones only that project asked for.
  function shownRows(sessions) {
    if (selectedProject === 'all') return [...sessions];
    const mine = sessions.filter(matchesFilter);
    const entry = asked.get(selectedProject);
    if (!entry) return mine;
    const known = new Set();
    for (const row of sessions) {
      known.add(row.session_id);
      if (!entry.rows.has(row.session_id)) continue;
      if (matchesFilter(row)) entry.rows.set(row.session_id, row);
      else entry.rows.delete(row.session_id);
    }
    const removed = removedChats(state);
    return mine.concat([...entry.rows.values()].filter((row) => !known.has(row.session_id) && !removed.has(row.session_id) && matchesFilter(row)));
  }

  function failedParts(doc, entry) {
    const id = selectedProject;
    // Signed by project and words, so another project's failure never keeps this one's button or line.
    return [
      {
        ...note(doc, 'project-problem', {
          className: 'rp-note rp-notice', data: { role: 'project-problem' }, attrs: { role: 'status' }, text: entry.failed,
        }),
        sig: `${id}:${entry.failed}`,
      },
      {
        id: 'project-retry',
        sig: id,
        build: () => retryButton(doc, 'retry-project', jt, () => {
          void loadProject(id, { more: projectEntry(id).loaded });
          renderList();
        }),
      },
    ];
  }

  function loadMoreNode(doc) {
    moreButton = button(doc, { id: 'load-more-chats', variant: 'ghost', size: 'sm', className: 'rp-morebtn' });
    moreButton.addEventListener('click', () => { void loadMoreChats(); });
    return moreButton;
  }

  function syncLoadMore() {
    if (!moreButton) return;
    const entry = selectedProject === 'all' ? null : projectEntry(selectedProject);
    const busy = entry ? entry.wantMore || (entry.loading && entry.loaded) : loadingMore;
    const label = busy ? jt('remote.pwa.chats.loadingMore', 'Loading…') : jt('remote.pwa.chats.loadMore', 'Load earlier chats');
    if (moreButton.textContent !== label) moreButton.textContent = label;
    moreButton.disabled = busy;
    if (busy) moreButton.setAttribute('aria-busy', 'true'); else moreButton.removeAttribute('aria-busy');
  }

  function openSheetFor(sessionId) {
    const row = shownRows(state.get().sessions).find((other) => other.session_id === sessionId);
    if (row) actions.open(container.ownerDocument, container, row);
  }

  function archivedNode(doc) {
    const node = button(doc, {
      id: 'archived', variant: 'ghost', size: 'sm', className: 'rp-morebtn', label: jt('remote.pwa.manage.archivedTitle', 'Archived chats'),
    });
    node.addEventListener('click', () => {
      closeArchived = openArchived(doc, container, {
        state, transport, nav, jt, actions, now,
      });
    });
    return node;
  }

  function note(doc, id, props) {
    return { id, build: () => el(doc, 'p', props) };
  }

  function chatParts(doc, { sessions, sessionsNextCursor, bootstrap }, motion) {
    const visible = shownRows(sessions);
    const entry = selectedProject === 'all' ? null : asked.get(selectedProject);
    const parts = groups.parts(doc, visible, bootstrap && bootstrap.projects, motion);
    // Under Jenny's row, which is always first, and above the group.
    if (selectedProject !== 'all') parts.splice(parts[0] && parts[0].id === 'jenny' ? 1 : 0, 0, onlyProjectPart(doc));
    if (entry && entry.failed) parts.push(...failedParts(doc, entry));
    if (visible.length === 0) {
      if (entry && entry.loading) {
        parts.push({ id: 'project-loading', build: () => skeleton(doc, 'rows', jt('remote.pwa.chats.loading', 'Loading…')) });
      } else if (entry && entry.loaded && !entry.failed) {
        // Said only when the PC has answered with none.
        parts.push(note(doc, 'empty-filter', { className: 'rp-note rp-empty', text: jt('remote.pwa.chats.emptyFilter', 'No chats in this project yet.') }));
      }
    }
    const firstComing = entry && entry.loading && !entry.loaded && sessionsNextCursor;
    const further = entry ? entry.cursor || firstComing : sessionsNextCursor;
    if (further && visible.length) parts.push({ id: 'more', build: () => loadMoreNode(doc) });
    return parts;
  }

  // The column is told its parts again on every change: what is already there keeps its node, so the scroll place,
  // focus and a finger on a row survive a refresh. `picked` is a chosen project, which fades to the new set, and
  // `folding` a group that was tapped: neither moves a row.
  function renderList({ picked = false, folding = false } = {}) {
    const doc = container.ownerDocument;
    syncFilterButton(doc);
    const snapshot = state.get();
    const {
      sessions, notice, sessionsLoaded, sessionsNextCursor, bootstrap,
    } = snapshot;
    shown = {
      sessions, notice, sessionsLoaded, sessionsNextCursor, bootstrap, full: hasFull(snapshot),
    };
    const arrived = loadingShown;
    const waiting = sessions.length === 0 && !sessionsLoaded;
    const entry = asked.get(selectedProject);
    loadingShown = waiting || Boolean(entry && entry.loading && shownRows(sessions).length === 0);
    const motion = !picked && !folding && !arrived;
    const parts = notice === 'gone'
      ? [note(doc, 'notice', {
        className: 'rp-note rp-notice', data: { role: 'notice' }, attrs: { role: 'status' }, text: noticeText('gone', jt),
      })] : [];
    const active = doc.activeElement;
    const giveFocusBack = holdFocus(listHost);
    if (waiting) {
      parts.push({ id: 'loading', build: () => skeleton(doc, 'rows', jt('remote.pwa.chats.loading', 'Loading…')) });
    } else if (sessions.length === 0) {
      groups.clear();
      parts.push(note(doc, 'empty', { className: 'rp-note rp-empty', text: jt('remote.pwa.chats.empty', 'No chats yet. Start one below.') }));
    } else {
      parts.push(...chatParts(doc, snapshot, motion));
    }
    if (!waiting && shown.full) parts.push({ id: 'archived', build: () => archivedNode(doc) });
    reconcileList(listHost, parts, {
      key: (part) => part.id, signature: (part) => part.sig || '', build: (part) => part.build(), motion,
    });
    if (!parts.some((part) => part.id === 'more')) moreButton = null;
    syncLoadMore();
    // A group that changes place takes its header with it, which holdFocus cannot tell from another: same node, same focus.
    if (listHost.contains(active) && !active.closest('[data-leaving]')) active.focus({ preventScroll: true });
    else giveFocusBack();
    if (picked || (arrived && !loadingShown)) {
      for (const node of listHost.children) enter(node, 'fade', { duration: 'fast', ease: 'standard' });
    }
  }

  function mount(host) {
    container = host;
    const doc = host.ownerDocument;
    clear(host);
    const trayHost = el(doc, 'div', { data: { role: 'tray-host' } });
    listHost = el(doc, 'div', { data: { role: 'chat-list' } });
    newChat = button(doc, {
      id: 'new-chat', plain: true, className: 'rp-newbtn', children: [icon(doc, 'plus'), jt('remote.pwa.chats.newChat', 'New chat')],
    });
    newChat.addEventListener('click', openNewChat);
    const openSearch = button(doc, {
      id: 'open-search', plain: true, className: 'rp-roundbtn', ariaLabel: jt('remote.pwa.search.placeholder', 'Search chats'), children: [icon(doc, 'search')],
    });
    // Shown and focused inside the tap, so the phone opens its keyboard.
    openSearch.addEventListener('click', () => search.show());
    const openBookmarks = button(doc, {
      id: 'open-bookmarks', plain: true, className: 'rp-roundbtn rp-marksbtn', ariaLabel: jt('remote.pwa.bookmarks.title', 'Bookmarks'), children: [icon(doc, 'ribbon')],
    });
    openBookmarks.addEventListener('click', () => bookmarks.show());
    const stage = el(doc, 'div', { className: 'rp-stage' }, [
      el(doc, 'div', { className: 'rp-body rp-body--flush rp-body--float' }, [trayHost, listHost]),
      el(doc, 'div', { className: 'rp-float' }, [newChat, openBookmarks, openSearch]),
    ]);
    search = createChatsSearch({
      state, transport, nav, jt, setTimer, clearTimer,
    });
    search.mount(host, stage, openSearch);
    bookmarks = createChatsBookmarks({ state, transport, nav, jt, now });
    bookmarks.mount(stage, openBookmarks);
    tray = createInboxView({ state, transport, nav, jt });
    tray.mount(trayHost, {});
    actions = createChatActions({
      state, transport, nav, jt, setTimer, clearTimer,
    });
    groups = createChatGroups({
      state, nav, jt, now, setTimer, clearTimer, redraw: () => renderList({ folding: true }), canHold: () => hasFull(state.get()), onHold: openSheetFor,
    });
    renderList();
    unsubscribe = state.subscribe((next) => {
      if (container && (
        next.sessions !== shown.sessions
        || next.notice !== shown.notice
        || next.sessionsLoaded !== shown.sessionsLoaded
        || next.sessionsNextCursor !== shown.sessionsNextCursor
        || next.bootstrap !== shown.bootstrap
        || hasFull(next) !== shown.full
      )) renderList();
    });
  }

  function unmount() {
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    if (tray) tray.unmount();
    tray = null;
    if (search) search.unmount();
    search = null;
    if (bookmarks) bookmarks.unmount();
    bookmarks = null;
    closeSheet();
    if (actions) actions.close();
    actions = null;
    if (closeArchived) closeArchived();
    closeArchived = null;
    if (filterButton) filterButton.remove();
    filterButton = null;
    if (groups) groups.clear();
    groups = null;
    moreButton = null;
    loadingShown = false;
    container = null;
  }

  function onEvent(event) {
    if (event.type === 'session_gone') {
      for (const entry of asked.values()) entry.rows.delete(event.session_id);
    } else if (event.type === 'resync_required') {
      // A chat may have gone unheard: what was asked about projects is asked again.
      asked.clear();
      if (container && selectedProject !== 'all') {
        void loadProject(selectedProject);
        renderList();
      }
    }
  }

  return Object.freeze({ mount, unmount, onEvent });
}

module.exports = { createChatsView };
