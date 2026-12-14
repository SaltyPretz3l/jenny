'use strict';

// The Chats stop (row 229, phone C4 + v1.1 hub polish): Needs you tray, in-memory Project filter pills,
// Active now section for running chats, richer rows (Project · preview + right-aligned timestamp),
// Load earlier chats pagination, and the New chat button.
const {
  el, clear, button, rowButton, sheet,
} = require('../remote-dom');
const { createInboxView, noticeText } = require('./inbox-view');

const GENERAL_PROJECT_ID = 'project_general';
const PAGE = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

function byActivity(left, right) {
  if (left.is_primary_jenny !== right.is_primary_jenny) return left.is_primary_jenny ? -1 : 1;
  return (Date.parse(right.updated_at) || 0) - (Date.parse(left.updated_at) || 0);
}

// "2:14 PM" today, Yesterday, the weekday inside a week, else a short date.
function whenText(iso, now, jt) {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '';
  const startOfToday = new Date(now).setHours(0, 0, 0, 0);
  try {
    if (at >= startOfToday) return new Date(at).toLocaleTimeString(globalThis.jennyI18n?.tag?.(), { hour: 'numeric', minute: '2-digit' });
    if (at >= startOfToday - DAY_MS) return jt('remote.pwa.chats.yesterday', 'Yesterday');
    if (at >= startOfToday - 6 * DAY_MS) return new Date(at).toLocaleDateString(globalThis.jennyI18n?.tag?.(), { weekday: 'long' });
    return new Date(at).toLocaleDateString(globalThis.jennyI18n?.tag?.(), { month: 'short', day: 'numeric' });
  } catch {
    return '';
  }
}

function projectNameOf(row, projects) {
  const pid = row && row.project_id ? String(row.project_id) : '';
  if (!pid || pid === GENERAL_PROJECT_ID) return '';
  const list = Array.isArray(projects) ? projects : [];
  const match = list.find((p) => p && p.project_id === pid);
  return match && match.name ? String(match.name) : '';
}

function describeChat(row, now, jt, projects = []) {
  const title = row.is_primary_jenny ? jt('remote.pwa.chats.jenny', 'Jenny') : (row.title || jt('remote.pwa.chats.untitled', 'Untitled chat'));
  const when = whenText(row.updated_at, now, jt);
  const project = projectNameOf(row, projects);
  const preview = typeof row.last_message_preview === 'string' ? row.last_message_preview.trim() : '';
  if (row.is_running) return { title, project, when, fact: jt('remote.pwa.chats.working', 'Working'), tone: 'running' };
  if (row.waiting_count > 0) return { title, project, when, fact: jt('remote.pwa.chats.waiting', 'Waiting on you'), tone: 'waiting' };
  const baseFact = preview || (row.is_primary_jenny ? jt('remote.pwa.chats.main', 'Your main chat') : when);
  return { title, project, when, fact: baseFact, tone: '' };
}

function chatRowNode(doc, row, info, onOpen) {
  const top = el(doc, 'span', { className: 'rp-row__top' }, [
    el(doc, 'span', { className: 'rp-row__title', text: info.title }),
    info.when ? el(doc, 'span', { className: 'rp-row__when', text: info.when }) : null,
  ]);
  const factChildren = [];
  if (info.project) {
    factChildren.push(el(doc, 'span', { className: 'rp-row__proj', text: info.project }));
    if (info.fact && info.fact !== info.when) factChildren.push(` · ${info.fact}`);
  } else if (info.fact) {
    factChildren.push(info.fact);
  }
  const text = el(doc, 'span', { className: 'rp-row__text' }, [
    top,
    factChildren.length ? el(doc, 'span', { className: 'rp-row__fact' }, factChildren) : null,
  ]);
  const node = button(doc, {
    plain: true,
    className: 'rp-row',
    dataset: { 'session-id': row.session_id },
    children: [info.tone ? el(doc, 'span', { className: 'rp-dot', data: { tone: info.tone } }) : null, text],
  });
  node.addEventListener('click', onOpen);
  return el(doc, 'li', {}, [node]);
}

function createChatsView({
  state, transport, nav, jt, now = Date.now,
}) {
  let container = null;
  let unsubscribe = null;
  let tray = null;
  let listHost = null;
  let sheetNode = null;
  let shown = null;
  let selectedProject = 'all';
  let loadingMore = false;

  function closeSheet() {
    if (sheetNode && sheetNode.parentNode) sheetNode.parentNode.removeChild(sheetNode);
    sheetNode = null;
  }

  async function create(projectId, problem) {
    try {
      const data = await transport.command('sessions.create', { project_id: projectId });
      const session = data && data.session;
      if (!session || typeof session.session_id !== 'string') throw new Error('no session');
      state.set({ sessions: [session, ...state.get().sessions.filter((row) => row.session_id !== session.session_id)] });
      closeSheet();
      nav.go('chat', { session_id: session.session_id });
    } catch {
      problem.textContent = jt('remote.pwa.chats.createFailed', 'Could not start a chat. Try again.');
    }
  }

  async function loadMoreChats() {
    const cursor = state.get().sessionsNextCursor;
    if (loadingMore || !cursor) return;
    loadingMore = true;
    renderList();
    try {
      const data = await transport.command('sessions.list', { limit: PAGE, cursor });
      if (!container) return;
      const incoming = Array.isArray(data && data.sessions) ? data.sessions : [];
      const current = state.get().sessions || [];
      const seen = new Set(current.map((row) => row.session_id));
      const merged = current.concat(incoming.filter((row) => row && !seen.has(row.session_id)));
      const nextCursor = data && typeof data.next_cursor === 'string' && data.next_cursor ? data.next_cursor : null;
      state.set({ sessions: merged, sessionsNextCursor: nextCursor });
    } catch {
      /* keep existing list on transient error */
    } finally {
      loadingMore = false;
      if (container) renderList();
    }
  }

  function openNewChat() {
    const doc = container.ownerDocument;
    closeSheet();
    const projects = (state.get().bootstrap && state.get().bootstrap.projects) || [];
    const choices = [{ project_id: GENERAL_PROJECT_ID, name: jt('remote.pwa.chats.general', 'General') }]
      .concat(projects.filter((project) => project.project_id !== GENERAL_PROJECT_ID));
    const problem = el(doc, 'p', { className: 'rp-note rp-notice', data: { role: 'notice' }, attrs: { role: 'status' } });
    const list = el(doc, 'ul', { className: 'rp-list' }, choices.map((project) => {
      const row = rowButton(doc, { title: project.name || jt('remote.pwa.chats.untitledProject', 'Untitled project'), data: { 'project-id': project.project_id } });
      row.addEventListener('click', () => { void create(project.project_id, problem); });
      return el(doc, 'li', {}, [row]);
    }));
    sheetNode = sheet(doc, { title: jt('remote.pwa.chats.newIn', 'New chat in'), children: [list, problem], onDismiss: closeSheet });
    container.appendChild(sheetNode);
  }

  function filterOptions(projects) {
    const named = (Array.isArray(projects) ? projects : []).filter((p) => p && p.project_id && p.project_id !== GENERAL_PROJECT_ID);
    if (!named.length) return [];
    return [
      { id: 'all', label: jt('remote.pwa.chats.filterAll', 'All') },
      { id: GENERAL_PROJECT_ID, label: jt('remote.pwa.chats.general', 'General') },
      ...named.map((p) => ({ id: p.project_id, label: p.name || jt('remote.pwa.chats.untitledProject', 'Untitled project') })),
    ];
  }

  function matchesFilter(row) {
    if (selectedProject === 'all') return true;
    const pid = row.project_id || GENERAL_PROJECT_ID;
    return pid === selectedProject;
  }

  function renderList() {
    const doc = container.ownerDocument;
    const {
      sessions, notice, sessionsLoaded, sessionsNextCursor, bootstrap,
    } = state.get();
    const projects = (bootstrap && bootstrap.projects) || [];
    shown = { sessions, notice, sessionsNextCursor, bootstrap };
    clear(listHost);
    if (notice === 'gone') {
      listHost.appendChild(el(doc, 'p', { className: 'rp-note rp-notice', data: { role: 'notice' }, attrs: { role: 'status' }, text: noticeText('gone', jt) }));
    }
    if (sessions.length === 0 && sessionsLoaded) {
      listHost.appendChild(el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.chats.empty', 'No chats yet. Start one below.') }));
      return;
    }
    if (sessions.length === 0) return;

    const filters = filterOptions(projects);
    if (filters.length && !filters.some((f) => f.id === selectedProject)) selectedProject = 'all';
    if (filters.length) {
      const bar = el(doc, 'div', { className: 'rp-filters', data: { role: 'project-filters' } }, filters.map((item) => {
        const pill = button(doc, {
          id: 'filter-project',
          plain: true,
          className: 'rp-filter',
          label: item.label,
          ariaPressed: selectedProject === item.id,
          dataset: { 'filter-project': item.id },
        });
        pill.addEventListener('click', () => {
          if (selectedProject === item.id) return;
          selectedProject = item.id;
          renderList();
        });
        return pill;
      }));
      listHost.appendChild(bar);
    }

    const at = now();
    const visible = [...sessions].filter(matchesFilter).sort(byActivity);
    if (visible.length === 0) {
      listHost.appendChild(el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.chats.emptyFilter', 'No chats in this project yet.') }));
      return;
    }

    const active = visible.filter((row) => row.is_running);
    const rest = visible.filter((row) => !row.is_running);

    if (active.length) {
      listHost.appendChild(el(doc, 'p', { className: 'rp-heading', text: jt('remote.pwa.chats.activeHeading', 'Active now') }));
      listHost.appendChild(el(doc, 'ul', { className: 'rp-list', data: { role: 'active-chats' } }, active.map((row) => chatRowNode(
        doc,
        row,
        describeChat(row, at, jt, projects),
        () => nav.go('chat', { session_id: row.session_id }),
      ))));
    }

    if (rest.length) {
      listHost.appendChild(el(doc, 'p', { className: 'rp-heading', text: jt('remote.pwa.chats.heading', 'Chats') }));
      listHost.appendChild(el(doc, 'ul', { className: 'rp-list', data: { role: 'chats' } }, rest.map((row) => chatRowNode(
        doc,
        row,
        describeChat(row, at, jt, projects),
        () => nav.go('chat', { session_id: row.session_id }),
      ))));
    }

    if (sessionsNextCursor) {
      const more = button(doc, {
        id: 'load-more-chats',
        variant: 'ghost',
        size: 'sm',
        className: 'rp-morebtn',
        label: loadingMore ? jt('remote.pwa.chats.loadingMore', 'Loading…') : jt('remote.pwa.chats.loadMore', 'Load earlier chats'),
        disabled: loadingMore,
      });
      more.addEventListener('click', () => { void loadMoreChats(); });
      listHost.appendChild(more);
    }
  }

  function mount(host) {
    container = host;
    const doc = host.ownerDocument;
    clear(host);
    const trayHost = el(doc, 'div', { data: { role: 'tray-host' } });
    listHost = el(doc, 'div', { data: { role: 'chat-list' } });
    host.appendChild(el(doc, 'div', { className: 'rp-body rp-body--flush' }, [trayHost, listHost]));
    const newChat = button(doc, { id: 'new-chat', label: jt('remote.pwa.chats.newChat', 'New chat'), variant: 'primary' });
    newChat.addEventListener('click', openNewChat);
    host.appendChild(el(doc, 'div', { className: 'rp-foot' }, [newChat]));
    tray = createInboxView({ state, transport, nav, jt });
    tray.mount(trayHost, {});
    renderList();
    unsubscribe = state.subscribe((next) => {
      if (container && (
        next.sessions !== shown.sessions
        || next.notice !== shown.notice
        || next.sessionsNextCursor !== shown.sessionsNextCursor
        || next.bootstrap !== shown.bootstrap
      )) renderList();
    });
  }

  function unmount() {
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    if (tray) tray.unmount();
    tray = null;
    closeSheet();
    container = null;
  }

  return Object.freeze({ mount, unmount });
}

module.exports = { createChatsView, describeChat, whenText };
