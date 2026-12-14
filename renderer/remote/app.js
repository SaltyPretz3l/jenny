'use strict';

// The phone page's shell (row 229, phone C3 and C4): boot, the pairing fragment, the header, the floating
// bottom switcher, routing, the reconnect state, the opening-stop rule and the event stream. Views plug in
// through one shape: createXView({ state, transport, nav, jt, env }) returns { mount(container, params),
// unmount() }, and may answer onEvent(event). The page boot call below registers the chat room as route `chat` and
// the Team views as routes `team` (the stop), `team-room` and `team-thread` through the `views` option.
const { createHttpTransport } = require('./remote-transport-http');
const { createRemoteState, openingStop, applyAppearance, STOPS } = require('./remote-state');
const { jt } = require('./remote-i18n');
const {
  el, clear, button,
} = require('./remote-dom');
const { icon } = require('./remote-icons');
const { createPairView, deviceLabelFor } = require('./views/pair-view');
const { createChatsView } = require('./views/chats-view');
const { createSettingsView } = require('./views/settings-view');
const { createApprovalView, createPlanView, createQuestionView } = require('./views/approval-view');
const { createChatRoomView } = require('./views/chat-room-view');
const { createTeamView } = require('./views/team-view');
const { createTeamRoomView, clearScrollMemory } = require('./views/team-room-view');
const { createTeamThreadView } = require('./views/team-thread-view');

const PAIR_PREFIX = '#pair=';
const REFRESH_DELAY_MS = 150;
const SESSIONS_LIMIT = 50;
const COUNT_CAP = 99;
// Events that change what the lists show; token deltas and tool changes belong to the chat room.
const REFRESH_EVENTS = new Set(['pending_changed', 'sessions_changed', 'turn_started', 'turn_finished', 'message_changed']);
// Team events that can change a team's unread count on the switcher.
const TEAM_COUNT_EVENTS = new Set(['team_channels', 'team_messages', 'team_activity', 'team_posted']);

function defaultViews() {
  return {
    chats: createChatsView,
    settings: createSettingsView,
    approval: createApprovalView,
    question: createQuestionView,
    plan: createPlanView,
  };
}

function createApp({
  document: doc,
  location,
  history,
  fetchImpl,
  EventSourceImpl,
  storage,
  navigator: browser = {},
  env: extraEnv = {},
  views: extraViews = {},
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  transport: givenTransport = null,
} = {}) {
  const state = createRemoteState({ storage });
  const transport = givenTransport || createHttpTransport({
    fetchImpl, EventSourceImpl, setTimer, clearTimer,
  });
  const views = { ...defaultViews(), ...extraViews };
  const root = doc.getElementById('app');
  const env = {
    userAgent: browser.userAgent,
    serviceWorker: browser.serviceWorker,
    Notification: typeof globalThis.Notification === 'function' ? globalThis.Notification : undefined,
    hostname: location.hostname,
    ...extraEnv,
  };

  let generation = 0;
  let shell = null;
  let events = null;
  let stop = 'chats';
  let listView = null;
  let detail = null;
  let pairView = null;
  let refreshTimer = null;
  let teamTimer = null;
  let unsubscribeShell = null;
  let unbindViewport = null;
  let unbindScheme = null;
  // What the Team stop's header says, set by the Team view (a title that opens a picker when it has an onTitle).
  let listHeader = null;

  function syncAppearance() {
    applyAppearance(doc, { theme: state.theme(), textSize: state.textSize() });
  }

  function bindGlobalChrome() {
    syncAppearance();
    const win = doc && doc.defaultView;
    if (win && win.visualViewport && typeof win.visualViewport.addEventListener === 'function') {
      const vv = win.visualViewport;
      const syncVh = () => {
        if (!root) return;
        if (vv.height > 0) root.style.setProperty('--rp-vh', `${Math.round(vv.height)}px`);
        const top = Number.isFinite(vv.offsetTop) ? Math.max(0, Math.round(vv.offsetTop)) : 0;
        root.style.setProperty('--rp-vtop', `${top}px`);
        const kbOpen = win.innerHeight > 0 && vv.height > 0 && (win.innerHeight - vv.height) > 120;
        if (kbOpen) root.setAttribute('data-rp-kb', 'open');
        else root.removeAttribute('data-rp-kb');
        if (!kbOpen && top === 0 && (win.scrollY > 0 || win.scrollX > 0) && typeof win.scrollTo === 'function') {
          win.scrollTo(0, 0);
        }
      };
      syncVh();
      vv.addEventListener('resize', syncVh);
      vv.addEventListener('scroll', syncVh);
      unbindViewport = () => {
        vv.removeEventListener('resize', syncVh);
        vv.removeEventListener('scroll', syncVh);
      };
    }
    if (win && typeof win.matchMedia === 'function') {
      const mq = win.matchMedia('(prefers-color-scheme: light)');
      if (mq && typeof mq.addEventListener === 'function') {
        const onScheme = () => { if (state.theme() === 'system') syncAppearance(); };
        mq.addEventListener('change', onScheme);
        unbindScheme = () => { mq.removeEventListener('change', onScheme); };
      }
    }
  }

  // ---- data ----

  async function refresh(what = ['bootstrap', 'sessions', 'inbox']) {
    const tasks = [];
    if (what.includes('bootstrap')) {
      tasks.push(transport.command('remote.bootstrap', {}).then((bootstrap) => state.set({ bootstrap })));
    }
    if (what.includes('sessions')) {
      tasks.push(transport.command('sessions.list', { limit: SESSIONS_LIMIT }).then((data) => state.set({
        sessions: data.sessions || [],
        sessionsNextCursor: typeof data.next_cursor === 'string' && data.next_cursor ? data.next_cursor : null,
        sessionsLoaded: true,
      })));
    }
    if (what.includes('inbox')) {
      tasks.push(transport.command('inbox.list', {}).then((data) => state.set({ inbox: data.items || [], inboxLoaded: true })));
    }
    // A failed read leaves what the page already shows; an unauthorized one signs the page out through the transport.
    await Promise.allSettled(tasks);
  }

  function scheduleRefresh() {
    if (refreshTimer !== null) return;
    refreshTimer = setTimer(() => { refreshTimer = null; void refresh(['inbox', 'sessions']); }, REFRESH_DELAY_MS);
  }

  // The joined teams as the page last heard them: the team list or a team_state push, else the bootstrap's summary.
  function teamRows() {
    const now = state.get();
    if (Array.isArray(now.teams)) return now.teams;
    return now.bootstrap && Array.isArray(now.bootstrap.teams_summary) ? now.bootstrap.teams_summary : [];
  }

  function teamUnread() {
    return teamRows().reduce((sum, row) => sum + (Number.isSafeInteger(row.unread_count) && row.unread_count > 0 ? row.unread_count : 0), 0);
  }

  async function refreshTeams() {
    try {
      const data = await transport.command('team.list', {});
      if (Array.isArray(data.teams)) state.set({ teams: data.teams });
    } catch { /* the switcher keeps the count it has */ }
  }

  function scheduleTeamRefresh() {
    if (teamTimer !== null || !teamAvailable()) return;
    teamTimer = setTimer(() => { teamTimer = null; void refreshTeams(); }, REFRESH_DELAY_MS);
  }

  // Follows the team list as the page last heard it, so a team Desktop joins later brings the tab.
  function teamAvailable() {
    return teamRows().length > 0;
  }

  function availableStops() {
    return STOPS.filter((name) => name !== 'team' || teamAvailable());
  }

  // ---- header and switcher ----

  function titleFor(name) {
    if (name === 'settings') return jt('remote.pwa.shell.settings', 'Settings');
    if (name === 'team') return jt('remote.pwa.shell.team', 'Team');
    return jt('remote.pwa.shell.jenny', 'Jenny');
  }

  // The list header's title is plain text, or (with more than one team) a button that opens the team picker.
  function setListTitle(text, onTitle) {
    const node = shell.list.title;
    if (!onTitle) {
      if (node.firstElementChild) clear(node);
      node.textContent = text;
      return;
    }
    clear(node);
    const picker = button(doc, {
      id: 'team-picker', plain: true, className: 'rp-titlebtn', ariaHaspopup: 'dialog', children: [el(doc, 'span', { text }), el(doc, 'span', { className: 'rp-titlebtn__caret', text: '▾' })],
    });
    picker.addEventListener('click', onTitle);
    node.appendChild(picker);
  }

  function renderDetailSub(text, onSub) {
    const slot = shell.detail.sub;
    clear(slot);
    if (!text) return;
    if (typeof onSub === 'function') {
      const btn = button(doc, {
        id: 'header-sub',
        plain: true,
        className: 'rp-subbtn',
        ariaHaspopup: 'dialog',
        children: [el(doc, 'span', { className: 'rp-subbtn__text', text }), icon(doc, 'chevDown')],
      });
      btn.addEventListener('click', onSub);
      slot.appendChild(btn);
    } else {
      slot.textContent = text;
    }
  }

  function renderHeaders() {
    if (!shell) return;
    const reconnecting = state.get().connection === 'reconnecting';
    const connected = jt('remote.pwa.shell.connectedTo', 'Connected to {name}', { name: env.hostname || jt('remote.pwa.shell.thisPc', 'your PC') });
    const lines = reconnecting ? jt('remote.pwa.shell.reconnecting', 'Reconnecting…') : null;
    const own = stop === 'team' ? listHeader : null;
    setListTitle(own ? own.title : titleFor(stop), own && typeof own.onTitle === 'function' ? own.onTitle : null);
    shell.list.sub.textContent = lines || (own ? own.sub : (stop === 'chats' ? connected : ''));
    if (detail) {
      shell.detail.title.textContent = detail.header.title;
      renderDetailSub(lines || detail.header.sub || '', lines ? null : detail.header.onSub);
      clear(shell.detail.trailing);
      if (detail.header.trailing) shell.detail.trailing.appendChild(detail.header.trailing);
    }
  }

  function makeTab(name) {
    const labels = { chats: jt('remote.pwa.shell.chats', 'Chats'), team: jt('remote.pwa.shell.team', 'Team'), settings: jt('remote.pwa.shell.settings', 'Settings') };
    const tab = button(doc, { plain: true, className: 'rp-tab', dataset: { stop: name }, children: [el(doc, 'span', { text: labels[name] })] });
    tab.addEventListener('click', () => go(name));
    return tab;
  }

  function renderTabs() {
    if (!shell) return;
    const counts = { chats: Math.min(state.get().inbox.length, COUNT_CAP), team: Math.min(teamUnread(), COUNT_CAP) };
    const stops = availableStops();
    if (stops.join() !== shell.tabs.map((tab) => tab.getAttribute('data-stop')).join()) {
      for (const tab of shell.tabs) tab.remove();
      shell.tabs = stops.map(makeTab);
      for (const tab of shell.tabs) shell.bar.appendChild(tab);
      shell.bar.style.setProperty('--rp-tab-count', String(stops.length));
    }
    for (const tab of shell.tabs) {
      const name = tab.getAttribute('data-stop');
      if (name === stop) tab.setAttribute('aria-current', 'page'); else tab.removeAttribute('aria-current');
      const count = tab.querySelector('.rp-count');
      const waiting = counts[name] || 0;
      if (waiting > 0) {
        if (count) count.textContent = String(waiting);
        else tab.appendChild(el(doc, 'span', { className: 'rp-count', text: String(waiting) }));
      } else if (count) {
        count.remove();
      }
    }
    shell.bar.style.setProperty('--rp-tab-index', String(Math.max(0, stops.indexOf(stop))));
  }

  // ---- routing ----

  function navFor(column) {
    return {
      go,
      back,
      refresh,
      paired: (session) => { void enterReady(session); },
      retry: () => { void start(); },
      signedOut: () => showPair(null),
      setHeader: (header) => {
        if (column === 'detail' && detail) {
          detail.header = {
            title: header.title || '',
            sub: header.sub || '',
            onSub: typeof header.onSub === 'function' ? header.onSub : null,
            trailing: header.trailing || null,
          };
          renderHeaders();
        } else if (column === 'list') {
          listHeader = { title: header.title || '', sub: header.sub || '', onTitle: header.onTitle };
          renderHeaders();
        }
      },
    };
  }

  function context(column) {
    return {
      state, transport, nav: navFor(column), jt, env,
    };
  }

  function placeholderFor(route) {
    return {
      mount(host) {
        clear(host);
        const text = route === 'team'
          ? jt('remote.pwa.shell.teamSoon', 'Team is coming to the phone soon.')
          : jt('remote.pwa.shell.comingNext', 'Opening chats on the phone comes next.');
        host.appendChild(el(host.ownerDocument, 'div', { className: 'rp-body' }, [el(host.ownerDocument, 'p', { className: 'rp-note', text })]));
      },
      unmount() {},
    };
  }

  function closeDetail() {
    if (!detail) return;
    const open = detail;
    detail = null;
    if (open.view) open.view.unmount();
    if (shell) {
      clear(shell.detail.stage);
      shell.root.setAttribute('data-detail', 'closed');
    }
  }

  function openDetail(route, params) {
    closeDetail();
    const chat = route === 'chat' ? state.get().sessions.find((row) => row.session_id === (params || {}).session_id) : null;
    const named = params && typeof params.name === 'string' ? params.name : '';
    const open = { route, params: params || {}, view: null, header: { title: route === 'chat' ? ((chat && chat.title) || jt('remote.pwa.shell.chat', 'Chat')) : named, sub: '' } };
    detail = open;
    shell.root.setAttribute('data-detail', 'open');
    const factory = views[route];
    open.view = factory ? factory(context('detail')) : placeholderFor(route);
    renderHeaders();
    open.view.mount(shell.detail.stage, open.params);
  }

  function showStop(name) {
    stop = name;
    listHeader = null;
    state.setLastStop(name);
    closeDetail();
    if (listView) listView.unmount();
    clear(shell.list.stage);
    const factory = views[name];
    listView = factory ? factory(context('list')) : placeholderFor(name);
    listView.mount(shell.list.stage, {});
    renderHeaders();
    renderTabs();
  }

  function go(route, params) {
    if (!shell) return;
    state.set({ notice: '' });
    if (STOPS.includes(route)) showStop(route); else openDetail(route, params);
  }

  function back() {
    if (!shell) return;
    const open = detail;
    // A screen opened from another (a side thread from its conversation) goes back to that screen.
    const to = open && open.params && open.params.backTo;
    if (to && typeof to.route === 'string') { openDetail(to.route, to.params); return; }
    closeDetail();
    renderHeaders();
    if (open && String(open.route).startsWith('team')) {
      // What was read in the room is read now: the list and the switcher count follow.
      scheduleTeamRefresh();
      if (listView && typeof listView.onEvent === 'function') listView.onEvent({ type: 'team_channels', session_id: '', data: {} });
    }
  }

  // ---- shell ----

  function column(kind, withBack) {
    const title = el(doc, 'span', { data: { role: 'title' } });
    const sub = el(doc, 'span', { className: 'rp-sub', data: { role: 'sub' } });
    const trailing = el(doc, 'div', { className: 'rp-head__trailing', data: { role: 'trailing' } });
    const parts = [];
    if (withBack) {
      const backButton = button(doc, {
        id: 'back', variant: 'ghost', className: 'rp-back', ariaLabel: jt('remote.pwa.shell.back', 'Back'), children: [icon(doc, 'back')],
      });
      backButton.addEventListener('click', back);
      parts.push(backButton);
    }
    parts.push(el(doc, 'div', { className: 'rp-head__main' }, [el(doc, 'h1', {}, [title]), sub]));
    parts.push(trailing);
    if (state.get().session && state.get().session.transport === 'lan_http') {
      parts.push(el(doc, 'span', { className: 'rp-open', data: { role: 'open-badge' }, text: jt('remote.pwa.shell.notEncrypted', 'Not encrypted') }));
    }
    const stage = el(doc, 'div', { className: 'rp-stage' });
    const node = el(doc, 'section', { className: `rp-col rp-col--${kind}` }, [el(doc, 'header', { className: 'rp-head' }, parts), stage]);
    return { node, title, sub, trailing, stage };
  }

  function buildShell() {
    const list = column('list', false);
    const detailColumn = column('detail', true);
    const stops = availableStops();
    const tabs = stops.map(makeTab);
    const thumb = el(doc, 'span', { className: 'rp-tabs__thumb' });
    const bar = el(doc, 'div', { className: 'rp-tabs__bar' }, [thumb, ...tabs]);
    bar.style.setProperty('--rp-tab-count', String(stops.length));
    list.node.appendChild(el(doc, 'nav', { className: 'rp-tabs', aria: { label: jt('remote.pwa.shell.sections', 'Sections') } }, [bar]));
    const shellRoot = el(doc, 'div', { className: 'rp-shell', attrs: { 'data-detail': 'closed' } }, [list.node, detailColumn.node]);
    clear(root);
    root.className = 'rp-app';
    root.appendChild(shellRoot);
    shell = { root: shellRoot, list, detail: detailColumn, tabs, bar };
  }

  function teardown() {
    generation += 1;
    if (refreshTimer !== null) clearTimer(refreshTimer);
    refreshTimer = null;
    if (teamTimer !== null) clearTimer(teamTimer);
    teamTimer = null;
    if (events) events.close();
    events = null;
    if (unsubscribeShell) unsubscribeShell();
    unsubscribeShell = null;
    if (unbindViewport) unbindViewport();
    unbindViewport = null;
    if (unbindScheme) unbindScheme();
    unbindScheme = null;
    clearScrollMemory();
    closeDetail();
    if (listView) listView.unmount();
    listView = null;
    if (pairView) pairView.unmount();
    pairView = null;
    shell = null;
    clear(root);
  }

  // ---- events ----

  function handleGone(sessionId) {
    const { sessions, inbox } = state.get();
    state.set({
      sessions: sessions.filter((row) => row.session_id !== sessionId),
      inbox: inbox.filter((item) => item.session_id !== sessionId),
    });
    if (detail && detail.route === 'chat' && detail.params.session_id === sessionId) {
      closeDetail();
      if (stop !== 'chats') showStop('chats');
      state.set({ notice: 'gone' });
    }
  }

  function onEvent(event) {
    if (event.type === 'session_gone') handleGone(event.session_id);
    else if (event.type === 'resync_required') { void refresh(); scheduleTeamRefresh(); }
    else if (REFRESH_EVENTS.has(event.type)) scheduleRefresh();
    else if (event.type === 'team_state') {
      if (event.data && Array.isArray(event.data.teams)) state.set({ teams: event.data.teams });
    } else if (TEAM_COUNT_EVENTS.has(event.type)) scheduleTeamRefresh();
    for (const view of [listView, detail && detail.view]) {
      if (view && typeof view.onEvent === 'function') view.onEvent(event);
    }
  }

  // ---- boot ----

  function showPair(error) {
    teardown();
    state.reset();
    state.set({ phase: 'pair' });
    root.className = 'rp-app';
    bindGlobalChrome();
    pairView = createPairView(context('list'));
    pairView.mount(root, { error });
  }

  async function enterReady(session) {
    teardown();
    const mine = generation;
    state.reset();
    state.set({ phase: 'ready', session });
    try { await refresh(['bootstrap']); } catch { /* shown without it */ }
    if (mine !== generation) return;
    buildShell();
    bindGlobalChrome();
    const first = openingStop({ openOn: state.openOn(), lastStop: state.lastStop(), available: availableStops() });
    const loading = refresh(['sessions', 'inbox']);
    unsubscribeShell = state.subscribe(() => {
      if (mine !== generation) return;
      syncAppearance();
      // The last team left while the Team stop was open: there is no tab for it any more, so go to Chats.
      if (!availableStops().includes(stop)) { showStop('chats'); return; }
      renderHeaders();
      renderTabs();
    });
    showStop(first);
    events = transport.openEvents({
      onEvent,
      onState: (value) => { if (mine === generation) state.set({ connection: value === 'open' ? 'open' : 'reconnecting' }); },
    });
    // The shell is already showing; the lists fill in as they arrive.
    await loading;
  }

  function takeFragmentToken() {
    const hash = String(location.hash || '');
    if (!hash.startsWith(PAIR_PREFIX)) return '';
    const token = hash.slice(PAIR_PREFIX.length);
    // Gone from the address bar and the history before anything is sent.
    history.replaceState(null, '', location.pathname + location.search);
    return token;
  }

  async function start() {
    const token = takeFragmentToken();
    let session;
    try {
      session = token
        ? await transport.pair({ token, device_label: deviceLabelFor(env.userAgent, jt) })
        : await transport.session();
    } catch (error) {
      showPair(error && error.reason === 'unauthorized' ? null : error);
      return;
    }
    await enterReady(session);
  }

  transport.onSignedOut(() => { if (state.get().phase !== 'pair') showPair(null); });

  return Object.freeze({ start, state, transport, go, refresh });
}

module.exports = { createApp };

if (typeof document !== 'undefined' && document.getElementById && document.getElementById('app')) {
  // The page registers the chat room and the Team views here; createApp itself keeps the placeholder until a caller supplies them.
  void createApp({
    document,
    location,
    history,
    navigator,
    views: {
      chat: createChatRoomView, team: createTeamView, 'team-room': createTeamRoomView, 'team-thread': createTeamThreadView,
    },
  }).start();
}
