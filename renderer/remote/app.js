'use strict';

// The phone page's shell (row 229, phone C3 and C4): boot, the pairing fragment, routing, the reconnect state, the
// opening-stop rule and the event stream. The frame it draws in is remote-shell.js, moving between screens is
// remote-screens.js, and the phone's own Back is remote-history.js. Views plug in through one shape:
// createXView({ state, transport, nav, jt, env }) returns { mount(container, params), unmount() }, and may answer
// onEvent(event). Leaving a screen unmounts it only once it is out of sight.
const { createHttpTransport } = require('./remote-transport-http');
const { createRemoteState, joinSessions, openingStop, applyAppearance, STOPS } = require('./remote-state');
const { jt } = require('./remote-i18n');
const { el, clear, button } = require('./remote-dom');
const { icon } = require('./remote-icons');
const { bindViewport, bindWake } = require('./remote-viewport');
const { createFullKeys, createFullControl } = require('./remote-full');
const { openPlaces } = require('./remote-places');
const { createShell } = require('./remote-shell');
const { createScreens } = require('./remote-screens');
const { createBackGuard } = require('./remote-history');
const { showToast } = require('./remote-toast');
const {
  takeAlert, createAlertRoute, listenForAlerts, createIconCount,
} = require('./remote-alert-route');
const {
  overlayOpen, closeTopOverlay, closeAllOverlays, onOverlayChange,
} = require('./remote-overlay');
const { createPairView, deviceLabelFor } = require('./views/pair-view');
const { createChatsView } = require('./views/chats-view');
const { removedChats } = require('./views/chat-actions');
const { describeItem } = require('./views/inbox-view');
const { createSettingsView } = require('./views/settings-view');
const { createApprovalView, createPlanView, createQuestionView } = require('./views/approval-view');
const { createChatRoomView } = require('./views/chat-room-view');
const { forgetChatDraft, clearChatDrafts } = require('./views/chat-drafts');
const { createFilesView } = require('./views/files-view');
const { createFileView, createChangeView } = require('./views/file-view');
const { createFullSetupView, openCheck } = require('./views/full-view');
const { createCheckedTransport } = require('./remote-check');
const { createTeamView } = require('./views/team-view');
const { createTeamRoomView, clearScrollMemory } = require('./views/team-room-view');
const { createTeamThreadView } = require('./views/team-thread-view');
const { PLACE_VIEWS, workPlaces } = require('./views/place-views');

const PAIR_PREFIX = '#pair=';
const REFRESH_DELAY_MS = 150;
const SESSIONS_LIMIT = 50;
// The first read of the chat list is tried again until it lands; later ones follow the event stream.
const FIRST_LIST_RETRY_MS = 4000;
// Events that change what the lists show; token deltas and tool changes belong to the chat room.
const REFRESH_EVENTS = new Set(['pending_changed', 'sessions_changed', 'turn_started', 'turn_finished', 'message_changed']);
// Team events that can change a team's unread count on the switcher.
const TEAM_COUNT_EVENTS = new Set(['team_channels', 'team_messages', 'team_activity', 'team_posted']);

const VIEWS = Object.freeze({
  chats: createChatsView,
  settings: createSettingsView,
  approval: createApprovalView,
  question: createQuestionView,
  plan: createPlanView,
  chat: createChatRoomView,
  files: createFilesView,
  file: createFileView,
  change: createChangeView,
  team: createTeamView,
  'team-room': createTeamRoomView,
  'team-thread': createTeamThreadView,
  'full-setup': createFullSetupView,
  ...PLACE_VIEWS,
});

// A short name for the pill: the first part of the PC's name, or none for a plain address.
function pcNameOf(hostname) {
  const name = String(hostname || '');
  return /^[\d.]+$|:|^localhost$/.test(name) ? '' : name.split('.')[0];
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
  const fullKeys = createFullKeys({ storage });
  const views = { ...VIEWS, ...extraViews };
  const root = doc.getElementById('app');
  // Every screen sends through this one, so a command that needs the check asks for it wherever it was tapped.
  const transport = createCheckedTransport(givenTransport || createHttpTransport({
    fetchImpl, EventSourceImpl, setTimer, clearTimer, secretHeaders: fullKeys.headers,
  }), { jt, ask: (why) => openCheck(doc, root.querySelector('.rp-shell') || root, { full: env.full, jt, why }) });
  const env = {
    userAgent: browser.userAgent,
    serviceWorker: browser.serviceWorker,
    Notification: typeof globalThis.Notification === 'function' ? globalThis.Notification : undefined,
    hostname: location.hostname,
    pcName: pcNameOf(location.hostname),
    full: createFullControl({
      transport, state, keys: fullKeys, credentials: browser.credentials,
    }),
    ...extraEnv,
  };

  let generation = 0;
  let shell = null;
  let events = null;
  let stop = 'chats';
  let listView = null;
  let detail = null;
  let screens = null;
  let backGuard = null;
  let pairView = null;
  let refreshTimer = null;
  let teamTimer = null;
  let unsubscribeShell = null;
  let unbindViewport = null;
  let unbindScheme = null;
  let unbindWake = null;
  // A tapped alert that opened the page: where it leads is found once the page is signed in.
  let openingAlert = null;
  let unbindAlerts = null;
  const iconCount = createIconCount({ navigator: browser, serviceWorker: env.serviceWorker });
  // What the Team stop's header says, set by the Team view (a title that opens a picker when it has an onTitle).
  let listHeader = null;
  // The chat list's own header buttons, with the way to Settings.
  let homeActions = null;

  function syncAppearance() {
    applyAppearance(doc, { theme: state.theme(), textSize: state.textSize(), pc: state.pcAppearance() });
  }

  function bindGlobalChrome() {
    syncAppearance();
    const win = doc && doc.defaultView;
    unbindViewport = bindViewport(win, root);
    if (win && typeof win.matchMedia === 'function') {
      const mq = win.matchMedia('(prefers-color-scheme: light)');
      if (mq && typeof mq.addEventListener === 'function') {
        const onScheme = () => syncAppearance();
        mq.addEventListener('change', onScheme);
        unbindScheme = () => { mq.removeEventListener('change', onScheme); };
      }
    }
  }

  // ---- data ----

  async function refresh(what = ['bootstrap', 'sessions', 'inbox'], { fresh = false } = {}) {
    const tasks = [];
    if (what.includes('bootstrap')) {
      tasks.push(transport.command('remote.bootstrap', {}).then((bootstrap) => state.set({ bootstrap })));
    }
    if (what.includes('sessions')) {
      tasks.push(transport.command('sessions.list', { limit: SESSIONS_LIMIT })
        .then((data) => state.set({ ...joinSessions(state.get(), data, fresh), sessionsLoaded: true })));
    }
    if (what.includes('inbox')) tasks.push(readWaiting());
    // A failed read leaves what the page already shows; an unauthorized one signs the page out through the transport.
    await Promise.allSettled(tasks);
  }

  function scheduleRefresh(delay = REFRESH_DELAY_MS) {
    if (refreshTimer !== null) return;
    refreshTimer = setTimer(() => { refreshTimer = null; void refresh(['inbox', 'sessions']).then(retryFirstList); }, delay);
  }

  function retryFirstList() {
    if (shell && !state.get().sessionsLoaded) scheduleRefresh(FIRST_LIST_RETRY_MS);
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

  function renderHeaders() {
    if (!shell) return;
    const reconnecting = state.get().connection === 'reconnecting';
    const home = stop === 'chats';
    const connected = jt('remote.pwa.shell.connectedTo', 'Connected to {name}', { name: env.hostname || jt('remote.pwa.shell.thisPc', 'your PC') });
    const line = reconnecting ? jt('remote.pwa.shell.reconnecting', 'Reconnecting…') : '';
    const own = stop === 'team' ? listHeader : null;
    shell.setPlace({
      home, name: line || pcTitle(), connected: !reconnecting, unread: teamUnread(), waiting: state.get().inbox.length,
    });
    shell.setHeader(shell.list, {
      title: own ? own.title : titleFor(stop),
      sub: line || (own ? own.sub : (home ? connected : '')),
      onTitle: own && typeof own.onTitle === 'function' ? own.onTitle : null,
      trailing: home ? homeActions : null,
      busy: reconnecting,
    });
    if (detail) {
      shell.setHeader(shell.detail, {
        ...detail.header, sub: line || detail.header.sub || '', busy: reconnecting,
      });
    }
  }

  const pcTitle = () => env.pcName || jt('remote.pwa.shell.yourPc', 'Your PC');

  function showPlaces() {
    const count = (n) => (n > 0 ? String(n) : '');
    const values = { chats: count(state.get().inbox.length), team: count(teamUnread()) };
    const places = availableStops().map((name) => ({ name, label: name === 'chats' ? jt('remote.pwa.shell.chats', 'Chats') : titleFor(name), value: values[name] || '' }));
    places.splice(-1, 0, ...workPlaces(state, jt));
    openPlaces(doc, shell.root, {
      title: pcTitle(), places, current: stop, onGo: go,
    });
  }

  // ---- routing ----

  function navFor(column) {
    return {
      go,
      back: () => back(),
      refresh,
      // What is open now: another answer later means the person went on.
      place: () => detail || stop,
      paired: (session) => { void enterReady(session); },
      retry: () => { void start(); },
      signedOut: () => signedOut(),
      setHeader: (header) => {
        if (column === 'detail' && detail) {
          detail.header = {
            title: header.title || '',
            sub: header.sub || '',
            trailing: header.trailing || null,
          };
          renderHeaders();
        } else if (column === 'list') {
          listHeader = { title: header.title || '', sub: header.sub || '', onTitle: header.onTitle };
          if (stop === 'chats' && header.trailing) homeActions.prepend(header.trailing);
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

  function closeDetail(options) {
    if (!detail) return;
    detail = null;
    if (screens) screens.closeDetail(options);
    if (backGuard) backGuard.sync();
  }

  function openDetail(route, params) {
    closeAllOverlays(doc);
    const chat = route === 'chat' ? state.get().sessions.find((row) => row.session_id === (params || {}).session_id) : null;
    const named = params && typeof params.name === 'string' ? params.name : '';
    const open = { route, params: params || {}, view: null, header: { title: route === 'chat' ? ((chat && chat.title) || jt('remote.pwa.shell.chat', 'Chat')) : named, sub: '' } };
    detail = open;
    open.view = views[route](context('detail'));
    renderHeaders();
    screens.openDetail(open.view, open.params);
    if (backGuard) backGuard.sync();
  }

  function showStop(name) {
    const stops = availableStops();
    const step = listView ? Math.sign(stops.indexOf(name) - stops.indexOf(stop)) : 0;
    stop = name;
    listHeader = null;
    state.setLastStop(name);
    closeAllOverlays(doc);
    closeDetail({ animated: false });
    while (homeActions.childNodes.length > 1) homeActions.firstChild.remove();
    listView = views[name](context('list'));
    screens.showList(listView, step);
    renderHeaders();
    if (backGuard) backGuard.sync();
  }

  function go(route, params) {
    if (!shell) return;
    state.set({ notice: '' });
    if (STOPS.includes(route)) showStop(route); else if (views[route]) openDetail(route, params);
  }

  // The phone's own Back closes a sheet first, then the screen under it.
  function phoneBack(options) {
    if (!closeTopOverlay(doc)) back(options);
  }

  // From an open screen to what it was opened from, and from Team or Settings to the chat list.
  function back(options) {
    if (!shell) return;
    closeAllOverlays(doc);
    const open = detail;
    if (!open) { if (stop !== 'chats') go('chats'); return; }
    // A screen opened from another (a side thread from its conversation) goes back to that screen.
    const to = open && open.params && open.params.backTo;
    if (to && typeof to.route === 'string') { openDetail(to.route, to.params); return; }
    closeDetail(options);
    renderHeaders();
    if (open && String(open.route).startsWith('team')) {
      // What was read in the room is read now: the list and the switcher count follow.
      scheduleTeamRefresh();
      if (listView && typeof listView.onEvent === 'function') listView.onEvent({ type: 'team_channels', session_id: '', data: {} });
    }
  }

  // ---- alerts ----

  // Needs you as the PC has it now, or null when it did not answer.
  async function readWaiting() {
    try {
      const data = await transport.command('inbox.list', {});
      const items = data.items || [];
      state.set({ inbox: items, inboxLoaded: true });
      return items;
    } catch { return null; }
  }

  // What an alert opens lies over Chats, so Back goes there.
  function overChats(route, params) {
    if (stop !== 'chats') showStop('chats');
    go(route, params);
  }

  const alertRoute = createAlertRoute({
    transport,
    jt,
    readWaiting,
    openItem: (item) => {
      const info = describeItem(item, jt);
      overChats(info.route, info.params || { key: info.key });
    },
    openChat: (sessionId) => overChats('chat', { session_id: sessionId }),
    showStop: (name) => go(name),
    hasTeam: () => teamAvailable(),
    isChatOpen: (sessionId) => {
      const open = Boolean(detail && detail.route === 'chat' && detail.params.session_id === sessionId);
      if (open) closeAllOverlays(doc);
      return open;
    },
    toast: (text) => showToast(doc, text, { setTimer, clearTimer }),
  });

  function countOnIcon(options) {
    const { inbox, inboxLoaded } = state.get();
    if (inboxLoaded) iconCount.set(inbox.length, options);
  }

  // ---- shell ----

  function buildShell() {
    const session = state.get().session;
    shell = createShell({
      doc, root, jt, encrypted: !(session && session.transport === 'lan_http'), onPlaces: showPlaces,
      onBack: (column) => { if (column === 'list') go('chats'); else back(); },
    });
    const gear = button(doc, {
      id: 'open-settings', plain: true, className: 'rp-roundbtn', ariaLabel: titleFor('settings'), children: [icon(doc, 'gear')],
    });
    gear.addEventListener('click', () => go('settings'));
    homeActions = el(doc, 'div', { className: 'rp-pair' }, [gear]);
    screens = createScreens({ doc, shell });
    const guard = createBackGuard({
      win: doc.defaultView, history, isOpen: () => detail !== null || stop !== 'chats' || overlayOpen(doc), onBack: phoneBack, setTimer, clearTimer,
    });
    const unwatch = onOverlayChange(doc, guard.sync);
    backGuard = { sync: guard.sync, dispose: () => { unwatch(); guard.dispose(); } };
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
    if (unbindWake) unbindWake();
    unbindWake = null;
    if (unbindAlerts) unbindAlerts();
    unbindAlerts = null;
    alertRoute.cancel();
    clearScrollMemory();
    closeAllOverlays(doc);
    if (backGuard) backGuard.dispose();
    backGuard = null;
    if (screens) screens.dispose();
    screens = null;
    // After the screens: a chat keeps its unsent text as it closes.
    clearChatDrafts();
    detail = null;
    listView = null;
    if (pairView) pairView.unmount();
    pairView = null;
    shell = null;
    clear(root);
  }

  // ---- events ----

  // Asks what this phone's Full control is. A set-up the owner just opened on the PC opens its screen here.
  async function followFull() {
    const mine = generation;
    const full = await env.full.refresh();
    if (mine !== generation || !shell || !full) return;
    if (full.setup !== 'none' && (!detail || detail.route !== 'full-setup')) openDetail('full-setup');
  }

  function handleGone(sessionId) {
    forgetChatDraft(sessionId);
    const { sessions, inbox, sessionsNextCursor } = state.get();
    const left = sessions.filter((row) => row.session_id !== sessionId);
    state.set({
      sessions: left,
      // The next page is asked for from a chat that is still there.
      sessionsNextCursor: sessionsNextCursor === sessionId && left.length ? left.at(-1).session_id : sessionsNextCursor,
      inbox: inbox.filter((item) => item.session_id !== sessionId),
    });
    if (detail && detail.route === 'chat' && detail.params.session_id === sessionId) {
      closeDetail();
      if (stop !== 'chats') showStop('chats');
      if (!removedChats(state).has(sessionId)) state.set({ notice: 'gone' });
    }
  }

  function tellViews(event) {
    for (const view of [listView, detail && detail.view]) {
      if (view && typeof view.onEvent === 'function') view.onEvent(event);
    }
  }

  function onEvent(event) {
    if (event.type === 'session_gone') {
      // The open chat hears it before it is closed, so it keeps nothing of itself.
      tellViews(event);
      handleGone(event.session_id);
      return;
    }
    if (event.type === 'resync_required') { void refresh(undefined, { fresh: true }); scheduleTeamRefresh(); void followFull(); }
    else if (REFRESH_EVENTS.has(event.type)) scheduleRefresh();
    else if (event.type === 'team_state') {
      if (event.data && Array.isArray(event.data.teams)) state.set({ teams: event.data.teams });
    } else if (event.type === 'appearance_changed') {
      const { bootstrap } = state.get();
      if (bootstrap) state.set({ bootstrap: { ...bootstrap, appearance: event.data || null } });
    } else if (event.type === 'full_control_changed') void followFull();
    else if (TEAM_COUNT_EVENTS.has(event.type)) scheduleTeamRefresh();
    tellViews(event);
  }

  // ---- boot ----

  function showPair(error) {
    teardown();
    state.reset();
    state.set({ phase: 'pair' });
    // The alert was for a phone that is signed in, and so was the number.
    openingAlert = null;
    iconCount.set(0);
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
      countOnIcon();
    });
    showStop(first);
    unbindAlerts = listenForAlerts({
      serviceWorker: env.serviceWorker, win: doc.defaultView, location, history, onAlert: (alert) => { void alertRoute.open(alert); },
    });
    if (openingAlert) void alertRoute.open(openingAlert);
    openingAlert = null;
    events = transport.openEvents({
      onEvent,
      onState: (value) => { if (mine === generation) state.set({ connection: value === 'open' ? 'open' : 'reconnecting' }); },
    });
    unbindWake = bindWake(doc, (stale) => {
      countOnIcon({ again: true });
      if (events && typeof events.wake === 'function') events.wake({ stale });
    });
    void followFull();
    // The shell is already showing; the lists fill in as they arrive.
    await loading;
    if (mine === generation) retryFirstList();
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
    openingAlert = takeAlert(location, history) || openingAlert;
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

  // Signed out here, or removed on the PC: this page's Full control key is worth nothing now, also when the pairing
  // screen is already up.
  function signedOut() {
    fullKeys.clear();
    showPair(null);
  }

  transport.onSignedOut(() => { if (state.get().phase !== 'pair') signedOut(); else fullKeys.clear(); });

  return Object.freeze({
    start, state, transport, go, refresh, full: env.full,
  });
}

module.exports = { createApp };

if (typeof document !== 'undefined' && document.getElementById && document.getElementById('app')) {
  void createApp({
    document, location, history, navigator,
  }).start();
}
