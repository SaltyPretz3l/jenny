'use strict';

// The Chats stop (row 229, phone C4): the Needs you tray while something waits, the chats (the main Jenny
// chat first, then by last activity) and the New chat button. A chat row opens route `chat`; the room itself
// is a later step.
const {
  el, clear, button, rowButton, sheet,
} = require('../remote-dom');
const { createInboxView, noticeText } = require('./inbox-view');

const GENERAL_PROJECT_ID = 'project_general';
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

function describeChat(row, now, jt) {
  const title = row.is_primary_jenny ? jt('remote.pwa.chats.jenny', 'Jenny') : (row.title || jt('remote.pwa.chats.untitled', 'Untitled chat'));
  if (row.is_running) return { title, fact: jt('remote.pwa.chats.working', 'Working'), tone: 'running' };
  if (row.waiting_count > 0) return { title, fact: jt('remote.pwa.chats.waiting', 'Waiting on you'), tone: 'waiting' };
  const when = whenText(row.updated_at, now, jt);
  const fact = row.is_primary_jenny ? jt('remote.pwa.chats.main', 'Your main chat') : when;
  return { title, fact, tone: '' };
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

  function renderList() {
    const doc = container.ownerDocument;
    const { sessions, notice, sessionsLoaded } = state.get();
    shown = { sessions, notice };
    clear(listHost);
    if (notice === 'gone') {
      listHost.appendChild(el(doc, 'p', { className: 'rp-note rp-notice', data: { role: 'notice' }, attrs: { role: 'status' }, text: noticeText('gone', jt) }));
    }
    if (sessions.length === 0 && sessionsLoaded) {
      listHost.appendChild(el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.chats.empty', 'No chats yet. Start one below.') }));
      return;
    }
    if (sessions.length === 0) return;
    listHost.appendChild(el(doc, 'p', { className: 'rp-heading', text: jt('remote.pwa.chats.heading', 'Chats') }));
    const at = now();
    listHost.appendChild(el(doc, 'ul', { className: 'rp-list', data: { role: 'chats' } }, [...sessions].sort(byActivity).map((row) => {
      const info = describeChat(row, at, jt);
      const rowNode = rowButton(doc, { ...info, data: { 'session-id': row.session_id } });
      rowNode.addEventListener('click', () => nav.go('chat', { session_id: row.session_id }));
      return el(doc, 'li', {}, [rowNode]);
    })));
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
      if (container && (next.sessions !== shown.sessions || next.notice !== shown.notice)) renderList();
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
