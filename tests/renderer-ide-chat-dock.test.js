'use strict';

/* Workspace Chat Dock (ide_chat_dock): the chat transcript + composer subtree
 * relocated into a full-height IDE side column. This suite
 * covers the static host contract (index.html markup + stylesheet import) and
 * the dock module (reconcile / open-close through the workbench / focus / anchors).
 * Standalone JSDOM. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const { SHEET_ORDER } = require('../renderer/shared/stylesheet-manifest');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const ROOT = path.join(__dirname, '..');
const css = loadCascade();
// Rules whose selector or declarations mention the pattern.
const mentioning = (cascade, pattern, options) => cascade.rulesMatching((rule) => pattern.test(rule.selector)
  || rule.declarations.some(([prop, value]) => pattern.test(`${prop}: ${value}`)), options);
// The declarations of every rule for the selector that `test(prop, value)` picks out; the rule must exist.
const declared = (cascade, selector, test) => {
  const rules = cascade.rulesFor(selector);
  assert.ok(rules.length > 0, `missing ${selector}`);
  return rules.flatMap((rule) => rule.declarations).filter(([prop, value]) => test(prop, value));
};

test('index.html hosts the chat dock aside (hidden) inside #ideShell, outside the workbench tree', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const dom = new JSDOM(html);
  const doc = dom.window.document;

  const dock = doc.getElementById('ideChatDock');
  assert.ok(dock, '#ideChatDock exists');
  assert.equal(dock.tagName, 'ASIDE');
  assert.ok(dock.classList.contains('hidden'), 'dock starts hidden');
  assert.equal(dock.closest('#ideShell')?.id, 'ideShell', 'dock is an #ideShell column');

  // Row 40 W3: the workbench's own sashes resize the chat stack; the dock has no resizer.
  assert.equal(doc.getElementById('ideChatDockResizer'), null, 'the dock resizer is retired');

  assert.ok(doc.getElementById('ideChatDockHeader'), '#ideChatDockHeader exists');
  assert.ok(doc.getElementById('ideChatDockBody'), '#ideChatDockBody exists');
  const inspector = doc.getElementById('subagentInspector');
  assert.ok(inspector, '#subagentInspector exists');
  assert.equal(inspector.closest('#chatThreadStage')?.id, 'chatThreadStage');
  assert.equal(inspector.getAttribute('aria-hidden'), 'true');

  // The dock element sits directly under #ideShell, after the workbench root; the
  // workbench wiring moves it into the chat view's host (not a layout column itself).
  const shell = doc.getElementById('ideShell');
  assert.equal(dock.parentElement, shell, 'dock is a direct #ideShell child');
  const workbench = doc.getElementById('ideWorkbench');
  assert.ok(workbench, '#ideWorkbench exists');
  assert.ok(
    workbench.compareDocumentPosition(dock) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING,
    'dock follows the workbench root'
  );
});

// ---- Dock module (reconcile / open-close / focus / anchors) ----------------

const { createIdeChatDock } = require('../renderer/features/renderer-ide-chat-dock');

function setupDock(opts = {}) {
  const dom = new JSDOM(`<!doctype html><body>
    <section id="chatView">
      <div id="chatThreadStage"><div id="chatThreadScroll"><div id="chatTimeline">
        <article class="chat-entry" data-message-id="m1"></article>
        <article class="chat-entry" data-message-id="m2"></article>
      </div></div><aside id="subagentInspector" hidden></aside></div>
      <div id="composerWrap"><textarea id="chatInput"></textarea></div>
      <aside id="artifactReviewPanel"></aside>
    </section>
    <section id="ideView">
      <div id="ideShell">
        <div id="ideMain"><div id="ideEditorHost"></div><button id="editorFocusTarget" type="button"></button></div>
        <aside id="ideChatDock" class="hidden" data-dock-side="right">
          <header id="ideChatDockHeader"></header>
          <div id="ideChatDockBody"></div>
        </aside>
      </div>
    </section>
  </body>`);
  const doc = dom.window.document;
  opts.configureWindow?.(dom.window);
  const byId = (id) => doc.getElementById(id);
  const state = {
    ui: { activeView: 'view' in opts ? opts.view : 'ide' },
    features: { featureFlags: { ide_chat_dock: opts.flag !== false } },
    sessions: opts.sessions || [{ id: 'session-1', title: 'Session One', session_type: 'chat', updated_at: '2026-08-02T12:00:00.000Z' }],
    currentSessionId: 'currentSessionId' in opts ? opts.currentSessionId : 'session-1',
  };
  if (opts.pendingSessionDeletes) state.ui.pendingSessionDeletes = opts.pendingSessionDeletes;
  const ide = {
    chatDockOpen: 'open' in opts ? opts.open : true,
  };
  const calls = { render: 0, persist: 0, layout: 0, hostChanged: [], newChat: 0, selectSession: [], logs: [], toasts: [] };
  // The workbench owns open/close: its stub flips the derived mirror and reconciles.
  const workbench = {
    setOpen(open) { ide.chatDockOpen = open; calls.render += 1; dock.reconcile(); },
    isVisible: () => ide.chatDockOpen === true,
  };
  const dock = createIdeChatDock({
    state,
    workbench,
    getDom: () => ({
      ideShell: byId('ideShell'),
      ideChatDock: byId('ideChatDock'),
      ideChatDockHeader: opts.lateHeader && !opts.lateHeader.ready ? null : byId('ideChatDockHeader'),
      ideChatDockBody: byId('ideChatDockBody'),
    }),
    getIde: () => ide,
    requestRender: () => { calls.render += 1; dock.reconcile(); },
    schedulePersist: () => { calls.persist += 1; },
    layoutIdeEditor: () => { calls.layout += 1; },
    onHostChanged: (docked) => { calls.hostChanged.push(docked); },
    onNewChat: () => { calls.newChat += 1; },
    onSelectSession: async (sessionId) => {
      calls.selectSession.push(sessionId);
      if (opts.onSelectSession) return opts.onSelectSession(sessionId, state);
      state.currentSessionId = sessionId;
      return undefined;
    },
    showShellErrorToast: (...args) => { calls.toasts.push(args); },
    appendClientLog: (level, event, data) => { calls.logs.push({ level, event, data }); },
    focusEditor: 'focusEditor' in opts ? opts.focusEditor : () => byId('editorFocusTarget').focus(),
    windowRef: dom.window,
    noteProgrammaticWrite: opts.noteProgrammaticWrite,
  });
  return { dom, doc, byId, state, ide, calls, dock };
}

function openSessionPicker(fixture) {
  fixture.dock.reconcile();
  fixture.dock.bindEvents();
  const header = fixture.byId('ideChatDockHeader');
  header.querySelector('[data-ide-chatdock-session-trigger]').click();
  return header;
}

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const nextTimer = () => new Promise((resolve) => setTimeout(resolve, 0));

test('reconcile moves the 2 chat nodes into the dock body in order and is idempotent', () => {
  const { byId, dock, calls } = setupDock();
  assert.equal(dock.reconcile(), true, 'first reconcile moves');
  const body = byId('ideChatDockBody');
  assert.deepEqual(
    [...body.children].map((el) => el.id),
    ['chatThreadStage', 'composerWrap'],
    'fixed order: transcript | composer'
  );
  assert.equal(calls.layout, 1, 'Monaco relayout after the move');
  assert.deepEqual(calls.hostChanged, [true]);
  assert.equal(
    byId('subagentInspector').closest('#ideChatDockBody')?.id,
    'ideChatDockBody',
    'the single inspector rides inside the moved thread stage'
  );
  // Double-reconcile is a no-op: no re-append, no extra layout.
  assert.equal(dock.reconcile(), false, 'second reconcile no-ops');
  assert.equal(calls.layout, 1);
});

test('leaving Workspace restores the nodes into #chatView before #artifactReviewPanel', () => {
  const { byId, state, dock, calls } = setupDock();
  dock.reconcile();
  state.ui.activeView = 'chat';
  assert.equal(dock.reconcile(), true, 'restore moves');
  const chatView = byId('chatView');
  const ids = [...chatView.children].map((el) => el.id);
  assert.deepEqual(
    ids,
    ['chatThreadStage', 'composerWrap', 'artifactReviewPanel'],
    'original order restored, anchored before the side panel'
  );
  assert.deepEqual(calls.hostChanged, [true, false]);
  assert.equal(dock.reconcile(), false, 'restore is idempotent too');
});

// Row 206 C11: the pane's permission dock is made by script directly above the message box.
test('the permission dock moves with the thread and the message box, and comes back in order', () => {
  const { doc, byId, state, dock } = setupDock();
  const approvals = doc.createElement('div');
  approvals.id = 'approvalDock';
  approvals.setAttribute('data-approval-dock', '');
  byId('chatView').insertBefore(approvals, byId('composerWrap'));
  assert.equal(dock.reconcile(), true);
  assert.deepEqual([...byId('ideChatDockBody').children].map((el) => el.id), ['chatThreadStage', 'approvalDock', 'composerWrap']);
  assert.equal(dock.reconcile(), false, 'idempotent with three nodes');
  state.ui.activeView = 'chat';
  assert.equal(dock.reconcile(), true);
  assert.deepEqual([...byId('chatView').children].map((el) => el.id),
    ['chatThreadStage', 'approvalDock', 'composerWrap', 'artifactReviewPanel'], 'the dock is back directly above the message box');
});

test('with no chat surface on screen (Home) a docked transcript stays docked; Chat takes it back', () => {
  const { byId, state, dock, calls } = setupDock();
  dock.reconcile();
  state.ui.activeView = 'home';
  assert.equal(dock.reconcile(), false, 'nothing moves while Home is shown');
  assert.equal(byId('chatThreadStage').parentNode.id, 'ideChatDockBody');
  state.ui.activeView = 'ide';
  assert.equal(dock.reconcile(), false, 'back on the page: still in place, nothing re-laid');
  assert.equal(calls.layout, 1);
  state.ui.activeView = 'home';
  dock.reconcile();
  state.ui.activeView = 'chat';
  assert.equal(dock.reconcile(), true, 'Chat takes it back');
  assert.equal(byId('chatThreadStage').parentNode.id, 'chatView');
});

test('each real host move asks the subagent monitor to re-pick its host; no-op reconciles do not', () => {
  const { dom, state, dock } = setupDock();
  let rehosts = 0;
  const surfaces = [];
  dom.window.addEventListener('chat-surface:rehost', (event) => { surfaces.push(event.detail.surface); });
  dom.window.addEventListener('subagent-monitor:rehost', () => { rehosts += 1; });
  dock.reconcile();
  assert.equal(rehosts, 1, 'dock move');
  dock.reconcile();
  assert.equal(rehosts, 1, 'idempotent reconcile stays quiet');
  state.ui.activeView = 'chat';
  dock.reconcile();
  assert.equal(rehosts, 2, 'restore move');
  assert.deepEqual(surfaces, ['workspace', 'chat'], 'each move announces its surface exactly once');
});

test('first dock visit preserves the current logical reader anchor through reflow', async () => {
  const { byId, dock } = setupDock();
  const scroll = byId('chatThreadScroll');
  const row = byId('chatTimeline').children[0];
  Object.defineProperties(scroll, {
    scrollHeight: { configurable: true, value: 2000 },
    clientHeight: { configurable: true, value: 400 },
  });
  scroll.getBoundingClientRect = () => ({ top: 0, bottom: 400 });
  row.getBoundingClientRect = () => ({ top: -10, bottom: 30 });
  scroll.scrollTop = 300;

  dock.reconcile();
  row.getBoundingClientRect = () => ({ top: 50, bottom: 90 });
  await nextTimer();

  assert.equal(scroll.scrollTop, 360);
});

test('dock switches preserve logical anchors separately by session and surface', async () => {
  const { byId, state, dock } = setupDock();
  const scroll = byId('chatThreadScroll');
  const rows = [...byId('chatTimeline').children];
  Object.defineProperties(scroll, {
    scrollHeight: { configurable: true, value: 2000 },
    clientHeight: { configurable: true, value: 400 },
  });
  scroll.getBoundingClientRect = () => ({ top: 0, bottom: 400 });
  rows[0].getBoundingClientRect = () => ({ top: -10, bottom: 30 });
  rows[1].getBoundingClientRect = () => ({ top: 30, bottom: 70 });

  scroll.scrollTop = 300;
  dock.reconcile();
  await nextTimer();

  scroll.scrollTop = 600;
  rows[0].getBoundingClientRect = () => ({ top: -30, bottom: 10 });
  state.ui.activeView = 'chat';
  dock.reconcile();
  rows[0].getBoundingClientRect = () => ({ top: 50, bottom: 90 });
  await nextTimer();
  assert.equal(scroll.scrollTop, 660, 'Chat logical row returns to its original -10px offset after reflow');

  rows[0].getBoundingClientRect = () => ({ top: -10, bottom: 30 });
  state.currentSessionId = 'session-2';
  dock.reconcile();
  await nextTimer();
  scroll.scrollTop = 900;
  rows[0].getBoundingClientRect = () => ({ top: -20, bottom: 20 });
  state.currentSessionId = 'session-1';
  dock.reconcile();
  rows[0].getBoundingClientRect = () => ({ top: 20, bottom: 60 });
  await nextTimer();
  assert.equal(scroll.scrollTop, 930, 'returning to session-1 restores that session surface anchor');
});

test('session transition captures the outgoing transcript before incoming near-bottom markup can overwrite it', async () => {
  const { byId, state, dock } = setupDock({ view: 'chat' });
  const scroll = byId('chatThreadScroll');
  const rows = [...byId('chatTimeline').children];
  Object.defineProperties(scroll, {
    scrollHeight: { configurable: true, value: 2000 },
    clientHeight: { configurable: true, value: 400 },
  });
  scroll.getBoundingClientRect = () => ({ top: 0, bottom: 400 });
  rows[0].getBoundingClientRect = () => ({ top: -10, bottom: 30 });
  rows[1].getBoundingClientRect = () => ({ top: 30, bottom: 70 });

  scroll.scrollTop = 300;
  dock.reconcile();
  assert.equal(dock.prepareSessionTransition('session-1', 'session-2'), true);
  state.currentSessionId = 'session-2';
  scroll.scrollTop = 1600;
  dock.reconcile();
  await nextTimer();

  assert.equal(dock.prepareSessionTransition('session-2', 'session-1'), true);
  state.currentSessionId = 'session-1';
  rows[0].getBoundingClientRect = () => ({ top: 20, bottom: 60 });
  scroll.scrollTop = 1600;
  dock.reconcile();
  await nextTimer();

  assert.equal(scroll.scrollTop, 1630, 'session-1 restores its logical offset instead of session-2 near-bottom intent');
  assert.equal(state.ui.followLatest, false);
});

test('stale delayed anchor restore is fenced after the current session changes', () => {
  const frames = [];
  const { byId, state, dock } = setupDock({
    view: 'chat',
    configureWindow(windowRef) {
      windowRef.requestAnimationFrame = (callback) => { frames.push(callback); return frames.length; };
      windowRef.cancelAnimationFrame = () => {};
    },
  });
  const scroll = byId('chatThreadScroll');
  Object.defineProperties(scroll, {
    scrollHeight: { configurable: true, value: 2000 },
    clientHeight: { configurable: true, value: 400 },
  });
  scroll.scrollTop = 300;
  dock.reconcile();
  dock.prepareSessionTransition('session-1', 'session-2');
  state.currentSessionId = 'session-2';
  dock.reconcile();
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(frames.length, 1);
  state.currentSessionId = 'session-3';
  scroll.scrollTop = 900;
  frames.shift()();

  assert.equal(scroll.scrollTop, 900);
});

test('dock anchor restore carries near-bottom follow intent', async () => {
  const { byId, state, dock } = setupDock();
  const scroll = byId('chatThreadScroll');
  Object.defineProperties(scroll, {
    scrollHeight: { configurable: true, value: 2000 },
    clientHeight: { configurable: true, value: 400 },
  });
  scroll.scrollTop = 1600;
  dock.reconcile();
  await nextTimer();

  scroll.scrollTop = 200;
  state.ui.activeView = 'chat';
  dock.reconcile();
  await nextTimer();

  assert.equal(scroll.scrollTop, 1600);
  assert.equal(state.ui.followLatest, true);
});

test('dock disposal cancels a pending anchor restore timer', async () => {
  const { byId, dock } = setupDock();
  const scroll = byId('chatThreadScroll');
  Object.defineProperties(scroll, {
    scrollHeight: { configurable: true, value: 1000 },
    clientHeight: { configurable: true, value: 300 },
  });
  scroll.scrollTop = 240;
  dock.reconcile();
  dock.dispose();
  await nextTurn();
  assert.equal(scroll.scrollTop, 240);
});

test('dock disposal cancels both animation-frame stages and fences a stale callback', () => {
  const frames = [];
  const cancelled = [];
  const { dock } = setupDock({
    configureWindow(windowRef) {
      windowRef.requestAnimationFrame = (callback) => {
        frames.push(callback);
        return frames.length;
      };
      windowRef.cancelAnimationFrame = (id) => { cancelled.push(id); };
    },
  });
  dock.reconcile();
  assert.equal(frames.length, 1);
  dock.dispose();
  assert.deepEqual(cancelled, [1]);
  frames[0]();
  assert.equal(frames.length, 1, 'an already-delivered first-stage callback cannot queue post-dispose work');
  assert.equal(dock.reconcile(), false);
});

test('missing dock body leaves Chat mounted and does not record a false Workspace anchor', () => {
  const { byId, dock } = setupDock();
  byId('ideChatDockBody').remove();

  assert.equal(dock.reconcile(), false);
  assert.equal(byId('chatThreadStage').parentElement.id, 'chatView');
});

test('a header that joins the DOM map after bindEvents binds on its first render (row 40 gate)', () => {
  const late = { ready: false };
  const { byId, calls, dock } = setupDock({ lateHeader: late });
  dock.bindEvents(); // the controller's one pass, before the header is in the map
  late.ready = true;
  dock.reconcile();
  byId('ideChatDockHeader').querySelector('[data-ide-chatdock-new-chat]').click();
  assert.equal(calls.newChat, 1, 'New chat works');
  dock.reconcile();
  byId('ideChatDockHeader').querySelector('[data-ide-chatdock-new-chat]').click();
  assert.equal(calls.newChat, 2, 'bound once, not once per render');
});

test('flag-off reconcile never docks, never touches hosts, never writes chrome (byte-identical contract)', () => {
  const { byId, dock } = setupDock({ flag: false });
  assert.equal(dock.reconcile(), false);
  assert.equal(byId('ideChatDockBody').children.length, 0);
  assert.equal(byId('chatThreadStage').parentElement.id, 'chatView');
  assert.equal(byId('ideChatDockHeader').innerHTML, '', 'no header chrome renders flag-off');
  // Toggle entry points are inert flag-off: open() refuses even when bound
  // (bind is unconditional to dodge the flag-hydration race; behavior gates live).
  dock.bindEvents();
  dock.open();
  assert.equal(dock.reconcile(), false);
  assert.equal(byId('ideChatDockBody').children.length, 0);
});

test('toggle goes through the workbench, docks the chat, and flips the state.ui.ideChatDockOpen mirror', () => {
  const { byId, state, ide, dock } = setupDock({ open: false });
  dock.reconcile();
  assert.equal(state.ui.ideChatDockOpen, false);

  dock.toggle();
  assert.equal(ide.chatDockOpen, true);
  assert.equal(state.ui.ideChatDockOpen, true);
  assert.equal(byId('ideChatDock').classList.contains('hidden'), false);
  assert.equal(byId('chatThreadStage').parentElement.id, 'ideChatDockBody', 'open() docks via the workbench');
  // Opening focuses the composer (§11 #7).
  assert.equal(byId('chatInput').ownerDocument.activeElement?.id, 'chatInput');

  dock.toggle();
  assert.equal(ide.chatDockOpen, false);
  assert.equal(state.ui.ideChatDockOpen, false);
  assert.equal(byId('chatThreadStage').parentElement.id, 'chatView', 'close() restores');
});

test('the featherweight header renders the active session picker + new-chat (no collapse, no tabs)', () => {
  const { byId, dock, calls, dom } = setupDock();
  dock.reconcile();
  dock.bindEvents();
  const header = byId('ideChatDockHeader');
  assert.match(header.textContent, /Jenny · Session One/);
  const trigger = header.querySelector('[data-ide-chatdock-session-trigger]');
  assert.ok(trigger, 'session trigger present');
  assert.equal(trigger.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(trigger.getAttribute('title'), 'Switch chat session. Current: Session One');
  assert.ok(header.querySelector('#ideChatDockSessionPicker').hidden, 'picker starts closed');
  const newChat = header.querySelector('[data-ide-chatdock-new-chat]');
  assert.ok(newChat, 'new-chat action present');
  assert.equal(header.querySelector('[data-ide-chatdock-collapse]'), null, 'the workbench owns collapse');
  assert.equal(header.querySelector('[role="tablist"]'), null, 'the workbench owns the Chat | Changes tabs');
  newChat.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.equal(calls.newChat, 1, 'new-chat click invokes the new-session callback');
  trigger.click();
  assert.equal(header.querySelector('#ideChatDockSessionPicker').hidden, false);
  dock.close();
  assert.equal(header.querySelector('#ideChatDockSessionPicker').hidden, true, 'closing the dock also closes the picker');
});

test('session picker shows active + recent chats and filters plugin, archived, and pending-delete sessions', () => {
  const chats = Array.from({ length: 15 }, (_, index) => ({
    id: `chat-${index + 1}`,
    title: `Conversation ${index + 1}`,
    session_type: 'chat',
    updated_at: `2026-08-${String(15 - index).padStart(2, '0')}T12:00:00.000Z`,
  }));
  const sessions = chats.concat(
    { id: 'plugin-1', title: 'Image session', session_type: 'plugin', updated_at: '2026-08-20T12:00:00.000Z' },
    { id: 'archived-1', title: 'Archived chat', session_type: 'chat', archived_at: '2026-08-19T12:00:00.000Z' },
    { id: 'legacy-chat', title: '', updated_at: '2026-08-18T12:00:00.000Z' }
  );
  const fixture = setupDock({ sessions, currentSessionId: 'chat-15', pendingSessionDeletes: ['chat-2'] });
  const header = openSessionPicker(fixture);
  const options = [...header.querySelectorAll('[data-ide-chatdock-session-id]')];
  assert.equal(options.length, 12, 'active + eleven recent eligible sessions');
  assert.equal(options[0].dataset.ideChatdockSessionId, 'chat-15', 'active session is pinned first');
  assert.equal(options[0].getAttribute('aria-selected'), 'true');
  assert.ok(options.every((option) => option.getAttribute('title') === 'Switch chat session'));
  const ids = options.map((option) => option.dataset.ideChatdockSessionId);
  assert.equal(ids.includes('plugin-1'), false);
  assert.equal(ids.includes('archived-1'), false);
  assert.equal(ids.includes('chat-2'), false);
  assert.equal(ids.includes('legacy-chat'), true, 'missing session_type is treated as chat');
});

test('session picker searches all eligible titles, reports truncation, and resets after close', () => {
  const sessions = Array.from({ length: 55 }, (_, index) => ({
    id: `match-${index + 1}`,
    title: `Match session ${index + 1}`,
    session_type: 'chat',
    updated_at: `2026-08-01T12:${String(index).padStart(2, '0')}:00.000Z`,
  })).concat({ id: 'other', title: 'Different title', session_type: 'chat' });
  const fixture = setupDock({ sessions, currentSessionId: 'other' });
  const { dom } = fixture;
  const header = openSessionPicker(fixture);
  const trigger = header.querySelector('[data-ide-chatdock-session-trigger]');
  const input = header.querySelector('[data-ide-chatdock-session-search]');
  input.value = 'match session';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(header.querySelectorAll('[data-ide-chatdock-session-id]').length, 50);
  assert.equal(header.querySelector('.ide-chat-dock-session-status').textContent, 'Showing first 50 of 55 matches');
  input.value = 'not present';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.match(header.querySelector('.ide-chat-dock-session-list').textContent, /No chats found/);
  input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(input.value, '', 'closing resets the query');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
});

test('session picker keyboard navigation selects through the workspace callback', async () => {
  const sessions = [
    { id: 'session-1', title: 'First', session_type: 'chat', updated_at: '2026-08-03T00:00:00.000Z' },
    { id: 'session-2', title: 'Second', session_type: 'chat', updated_at: '2026-08-02T00:00:00.000Z' },
    { id: 'session-3', title: 'Third', session_type: 'chat', updated_at: '2026-08-01T00:00:00.000Z' },
  ];
  const fixture = setupDock({ sessions, currentSessionId: 'session-1' });
  const { dom, calls, state } = fixture;
  const header = openSessionPicker(fixture);
  const input = header.querySelector('[data-ide-chatdock-session-search]');
  input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  const first = dom.window.document.activeElement;
  assert.equal(first.dataset.ideChatdockSessionId, 'session-1');
  first.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  const second = dom.window.document.activeElement;
  assert.equal(second.dataset.ideChatdockSessionId, 'session-2');
  second.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await nextTurn();
  assert.deepEqual(calls.selectSession, ['session-2']);
  assert.equal(state.currentSessionId, 'session-2');
  assert.equal(header.querySelector('[data-ide-chatdock-session-title]').textContent, 'Jenny · Second');
  assert.equal(dom.window.document.activeElement, header.querySelector('[data-ide-chatdock-session-trigger]'));
});

test('session picker leaves Enter to an IME composition in the search field', async () => {
  const sessions = [
    { id: 'session-1', title: 'First', session_type: 'chat' },
    { id: 'session-2', title: 'Second', session_type: 'chat' },
  ];
  const fixture = setupDock({ sessions, currentSessionId: 'session-2' });
  const { dom, calls } = fixture;
  const header = openSessionPicker(fixture);
  const input = header.querySelector('[data-ide-chatdock-session-search]');
  const composing = new dom.window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true });
  input.dispatchEvent(composing);
  const legacy = new dom.window.KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true });
  input.dispatchEvent(legacy);
  await nextTurn();
  assert.equal(composing.defaultPrevented, false);
  assert.equal(legacy.defaultPrevented, false);
  assert.deepEqual(calls.selectSession || [], [], 'committing a composition picks nothing');
});

test('session picker no-ops the active choice, rejects duplicate switches, and reports failures', async () => {
  const sessions = [
    { id: 'session-1', title: 'First', session_type: 'chat' },
    { id: 'session-2', title: 'Second', session_type: 'chat' },
  ];
  let releaseSwitch;
  const switchPromise = new Promise((resolve) => { releaseSwitch = resolve; });
  const pending = setupDock({
    sessions,
    currentSessionId: 'session-1',
    onSelectSession: async (sessionId, state) => { await switchPromise; state.currentSessionId = sessionId; },
  });
  const pendingHeader = openSessionPicker(pending);
  pendingHeader.querySelector('[data-ide-chatdock-session-id="session-1"]').click();
  assert.deepEqual(pending.calls.selectSession, [], 'active selection is a no-op');
  pendingHeader.querySelector('[data-ide-chatdock-session-trigger]').click();
  pendingHeader.querySelector('[data-ide-chatdock-session-id="session-2"]').click();
  pendingHeader.querySelector('[data-ide-chatdock-session-trigger]').click();
  assert.ok(pendingHeader.querySelector('[data-ide-chatdock-session-id="session-1"]').disabled);
  pendingHeader.querySelector('[data-ide-chatdock-session-id="session-1"]').click();
  assert.deepEqual(pending.calls.selectSession, ['session-2']);
  releaseSwitch();
  await nextTurn();

  const failed = setupDock({ sessions, onSelectSession: async () => { throw new Error('switch exploded'); } });
  const failedHeader = openSessionPicker(failed);
  failedHeader.querySelector('[data-ide-chatdock-session-id="session-2"]').click();
  await nextTurn();
  assert.equal(failed.state.currentSessionId, 'session-1');
  assert.equal(failed.calls.toasts.length, 1);
  assert.equal(failed.calls.logs.some((entry) => entry.event === 'ide_chat_dock.session_switch_failed'), true);
});

test('session picker fences a late switch failure after disposal', async () => {
  let rejectSwitch;
  const switchPromise = new Promise((_resolve, reject) => { rejectSwitch = reject; });
  const setup = setupDock({
    sessions: [
      { id: 'session-1', title: 'First', session_type: 'chat' },
      { id: 'session-2', title: 'Second', session_type: 'chat' },
    ],
    onSelectSession: () => switchPromise,
  });
  const header = openSessionPicker(setup);
  header.querySelector('[data-ide-chatdock-session-id="session-2"]').click();
  setup.dock.dispose();
  rejectSwitch(new Error('late failure'));
  await nextTurn();
  assert.equal(setup.calls.toasts.length, 0);
  assert.equal(setup.calls.logs.some((entry) => entry.event === 'ide_chat_dock.session_switch_failed'), false);
});

test('styles.css imports the bounded chat-dock styles after the chat media queries', () => {
  const at = (name) => SHEET_ORDER.indexOf(`styles/${name}`); // the cascade order (row 236 W1.1)
  const mediaIdx = at('chat-media-queries.css');
  const monitorIdx = at('chat-subagent-monitor.css');
  const dockIdx = at('ide-chat-dock.css');
  const pickerIdx = at('ide-chat-session-picker.css');
  assert.ok(mediaIdx >= 0, 'chat-media-queries import present');
  assert.ok(monitorIdx > mediaIdx, 'subagent monitor styles follow main chat media rules');
  assert.ok(dockIdx > monitorIdx, 'dock overrides load after subagent monitor styles');
  assert.ok(pickerIdx > dockIdx, 'session-picker styles imported after the dock layout');
  assert.ok(fs.existsSync(path.join(ROOT, 'styles', 'ide-chat-dock.css')), 'styles/ide-chat-dock.css exists');
  assert.ok(fs.existsSync(path.join(ROOT, 'styles', 'chat-subagent-monitor.css')), 'styles/chat-subagent-monitor.css exists');
  assert.ok(fs.existsSync(path.join(ROOT, 'styles', 'ide-chat-session-picker.css')), 'styles/ide-chat-session-picker.css exists');
});

test('in the dock the subagent monitor aside covers the thread stage and the thread goes inert', () => {
  assertDeclares(css, '.subagent-monitor-inspector', { position: 'absolute', inset: '0' });
  assertDeclares(css, '.chat-thread-stage:has(> .subagent-monitor-inspector:not([hidden])) > .chat-thread-shell', { visibility: 'hidden' });
  assert.deepEqual(mentioning(css, /subagent-monitor-stage-(open|compact)/), [], 'the retired stage-grid layout is gone');
  // It replaces the stage, not a rail beside it: the dock's surface and inset, never the rail fill.
  assertDeclares(css, '.subagent-monitor-inspector', { background: 'var(--bg-base)', '--side-panel-gutter': 'var(--space-6)' });
  assert.deepEqual(declared(css, '.subagent-monitor-inspector', (prop, value) => /--side-panel-bg/.test(`${prop}: ${value}`)), []);
});

// ── Step 7: dock CSS contract pins (styles/ide-chat-dock.css) ──────────────
// jsdom does not compute grid layout from stylesheets, so the movable-matrix
// and suppression contracts are pinned at the source level; the attribute
// drivers ([data-chatdock-*], width var) are behavior-tested above.

// The guardrail scans below are about what this one sheet may hold, so they keep its file scope.
const dockSheet = loadCascade({ sheets: ['styles/ide-chat-dock.css'] });
const COMPACT = '@container chatdock (max-width: 700px)';

test('the dock composer uses the one-line fit toolbar and keeps its control sizes', () => {
  for (const selector of [
    '.ide-chat-dock-body .composer-toolbar',
    '.ide-chat-dock-body .composer-toolbar-left',
    '.ide-chat-dock-body .composer-toolbar-right',
    '.ide-chat-dock-body .composer-toolbar::after',
    '.ide-chat-dock-body #composerProjectPillSlot',
  ]) assert.deepEqual(css.rulesFor(selector), [], `no dock rule for ${selector}`);
  assert.ok(dockSheet.rules.length > 10, 'the dock sheet parsed');
  assert.deepEqual(dockSheet.rules.filter((rule) => /#composer/.test(rule.selector) && rule.declarations.some(([prop]) => /order$/.test(prop))), []);
  assert.deepEqual(dockSheet.rules.flatMap((rule) => rule.declarations).filter(([prop, value]) => prop === 'flex' && value === '1 1 0'), []);
  // The primary controls follow --composer-primary-control-size; the dock only sets the token.
  for (const control of ['send', 'stop-button', 'pause-button']) {
    assert.deepEqual(css.rulesFor(`.ide-chat-dock-body .composer-${control}`), [], `no dock rule for ${control}`);
  }
  assertDeclares(css, '.ide-chat-dock-body .composer', { '--composer-primary-control-size': '32px' });
  assertDeclares(css, '.ide-chat-dock-body .composer-input', { 'max-height': '120px' });
});

test('dock body is the chatdock @container and re-derives the chat width vars', () => {
  assertDeclares(css, '.ide-chat-dock-body', { 'container-type': 'inline-size', 'container-name': 'chatdock' }); // a named size container
  assert.ok(css.rulesMatching(() => true, { at: COMPACT }).length > 0, 'narrow port keys off dock width');
  // The workbench sizes the view; the column re-derives its margin from the dock body, not a saved width.
  assertDeclares(css, '.ide-chat-dock-body', {
    '--content-column-width': 'calc(100% - 24px)',
    '--composer-width': 'calc(100% - 32px)',
    '--chat-user-bubble-max-width': 'max(0px, calc(100% - var(--thread-dot-hit-size) - var(--space-5)))',
  });
  assert.deepEqual(mentioning(css, /--ide-chat-dock-width/), [], 'no saved-width var feeds the dock layout');
  assert.deepEqual(declared(css, '.ide-chat-dock-body', (prop, value) => prop === '--chat-user-bubble-max-width' && value === '100%'), []);
});

test('dock thread indentation spends no extra gutter at depth 1 and flattens after depth 2', () => {
  const children = '.ide-chat-dock-body .chat-thread-children';
  assertDeclares(css, `${children}[data-thread-depth="1"]`, { 'padding-inline-start': '0' });
  assertDeclares(css, `${children}[data-thread-depth="2"]`, { 'padding-inline-start': 'var(--space-3)' });
  assertDeclares(css, `${children}:not([data-thread-depth="1"]):not([data-thread-depth="2"])`, { 'padding-inline-start': '0' });
});

test('compact dock nodes keep primary semantic fills with a protected edge gutter', () => {
  const compactRules = dockSheet.rulesMatching(() => true, { at: COMPACT });
  assert.ok(compactRules.length > 0, 'compact dock container exists');
  assertDeclares(dockSheet, '.ide-chat-dock-body .chat-thread-column', { 'padding-inline-start': 'var(--space-3)', '--thread-dot-size': '7px' }, { at: COMPACT });
  assertDeclares(dockSheet, '.ide-chat-dock-body .chat-thread-toggle::before', { 'border-width': '1px' }, { at: COMPACT });
  assert.deepEqual(mentioning(dockSheet, /chat-row-node-dot/, { at: COMPACT }), [], 'rows no longer draw a gutter dot');
  assert.deepEqual(
    mentioning(dockSheet, /--thread-dot-size/).filter((rule) => !rule.at.includes(COMPACT)),
    [],
    'primary Chat and wide dock dot sizing remain untouched'
  );
});

test('chat-active mirror reveals the moved thread shell (transcript visibility, load-bearing)', () => {
  // base .chat-thread-shell is opacity:0 outside .chat-view.chat-active
  assertDeclares(css, '.ide-chat-dock-body.chat-active .chat-thread-shell', { opacity: '1', 'pointer-events': 'auto' });
});

test('simplified-dock suppression: sprite hidden (§7; row 63 folded the Commands button into the + menu)', () => {
  assertDeclares(css, '.ide-chat-dock-body .chat-sprite-layer', { display: 'none' });
  assertDeclares(css, '.ide-chat-dock-body', { '--chat-sprite-size': '0px' }); // sprite size zeroed
  assertDeclares(css, '.ide-chat-dock-body .chat-thread-column', { '--chat-sprite-rail-offset': '0px' }); // thread column rail offset zeroed
  assert.deepEqual(mentioning(css, /composerTerminalShortcut/), [], 'the retired Commands button has no dead CSS');
  assert.deepEqual(mentioning(css, /composer-mode-chip-research/), [], 'retired research chip has no dead CSS');
});

test('holo + palette guardrails: no composer holo suppression, no gradients, no raw hex, no bottom-panel coupling', () => {
  assert.deepEqual(mentioning(dockSheet, /box-shadow/), [], 'no box-shadow anywhere — the composer holo ring is untouched');
  assert.deepEqual(dockSheet.rulesFor('.ide-chat-dock-body .composer::after'), [], 'no rule targets the composer ::after holo ring');
  assert.deepEqual(mentioning(dockSheet, /data-composer-holo/), [], 'holo state attribute never keyed on');
  assert.deepEqual(mentioning(dockSheet, /gradient\(/), [], 'no gradients');
  assert.deepEqual(mentioning(dockSheet, /#[0-9a-fA-F]{3}\b|#[0-9a-fA-F]{6}\b/), [], 'no hardcoded hex colors (palette vars only)');
  assert.deepEqual(mentioning(dockSheet, /bottom-panel|data-bottom/i), [], 'fully independent of the shared bottom panel');
  assertDeclares(css, '.ide-chat-dock.hidden', { display: 'none' }); // flag-off/closed aside stays display:none via .hidden
});

test('dock open/close never touches bottom-panel or foreign shell state (independence)', () => {
  const { byId, dock } = setupDock({ open: false });
  const shell = byId('ideShell');
  const main = byId('ideMain');
  main.setAttribute('data-bottom-panel-open', 'true'); // stand-in for the bottom panel driver
  shell.setAttribute('data-secondary-open', 'true');
  dock.toggle(); // open
  dock.reconcile();
  dock.toggle(); // close
  dock.reconcile();
  assert.equal(main.getAttribute('data-bottom-panel-open'), 'true', 'bottom panel state untouched');
  assert.equal(shell.getAttribute('data-secondary-open'), 'true', 'secondary sidebar state untouched');
  const foreign = [...shell.attributes].map((a) => a.name).filter((n) => n.startsWith('data-'));
  assert.deepEqual(foreign, ['data-secondary-open'], 'the dock writes no attributes on the shell');
});

test('undocking keeps focus in the chat composer', () => {
  const { byId, dock } = setupDock();
  dock.reconcile();
  byId('chatInput').focus();

  dock.toggle();

  assert.equal(byId('chatInput').ownerDocument.activeElement?.id, 'chatInput');
});

test('plain re-docking keeps focus in the chat composer', () => {
  const { byId, ide, dock } = setupDock({ open: false });
  dock.reconcile();
  byId('chatInput').focus();

  ide.chatDockOpen = true;
  dock.reconcile();

  assert.equal(byId('chatInput').ownerDocument.activeElement?.id, 'chatInput');
});

test('open focuses the composer once without leaking intent into a later re-dock', () => {
  const { byId, ide, dock, dom } = setupDock({ open: false });
  dock.reconcile();
  const focusTarget = dom.window.document.createElement('button');
  focusTarget.id = 'composerFocusTarget';
  byId('composerWrap').appendChild(focusTarget);
  focusTarget.focus();

  dock.open();
  assert.equal(byId('chatInput').ownerDocument.activeElement?.id, 'chatInput');

  focusTarget.focus();
  ide.chatDockOpen = false;
  dock.reconcile();
  ide.chatDockOpen = true;
  dock.reconcile();
  assert.equal(byId('chatInput').ownerDocument.activeElement?.id, 'composerFocusTarget');
});

test('undocking dock chrome focus lands on the injected editor focus target', () => {
  const { byId, dock } = setupDock();
  dock.reconcile();
  const chrome = byId('ideChatDockHeader').querySelector('[data-ide-chatdock-new-chat]');
  chrome.focus();

  dock.toggle();

  assert.equal(byId('chatInput').ownerDocument.activeElement?.id, 'editorFocusTarget');
});

test('undocking falls back to the chat strip when the editor cannot take focus', () => {
  for (const focusEditor of [undefined, () => {}]) {
    const { byId, dock, doc } = setupDock({ focusEditor });
    const railToggle = doc.createElement('button');
    railToggle.setAttribute('data-wb-strip', 'chat');
    doc.body.appendChild(railToggle);
    dock.reconcile();
    byId('ideChatDockHeader').querySelector('[data-ide-chatdock-new-chat]').focus();

    dock.toggle();

    assert.equal(doc.activeElement, railToggle, 'focus does not drop to <body>');
  }
});

test('reparenting in either direction never steals unrelated focus', () => {
  const { byId, ide, dock, dom } = setupDock({ open: false });
  const unrelated = dom.window.document.createElement('button');
  unrelated.id = 'unrelatedFocusTarget';
  dom.window.document.body.appendChild(unrelated);
  dock.reconcile();
  unrelated.focus();

  ide.chatDockOpen = true;
  dock.reconcile();
  assert.equal(byId('chatInput').ownerDocument.activeElement?.id, 'unrelatedFocusTarget');

  ide.chatDockOpen = false;
  dock.reconcile();
  assert.equal(byId('chatInput').ownerDocument.activeElement?.id, 'unrelatedFocusTarget');
});

// Scroll-program W3: dock anchor restores write scrollTop on the SAME
// container the scroll coordinator watches. Unattributed, they would emit the
// chat.scroll_jump_unattributed flicker signature on every host move or
// dock session switch — so the dock reports its restores through an optional
// noteProgrammaticWrite dep (threaded from the coordinator).
test('dock anchor restores report a programmatic write before touching scrollTop', async () => {
  const writes = [];
  const { byId, state, dock } = setupDock({
    view: 'chat',
    noteProgrammaticWrite: (reason) => writes.push(reason),
  });
  const scroll = byId('chatThreadScroll');
  const rows = [...byId('chatTimeline').children];
  Object.defineProperties(scroll, {
    scrollHeight: { configurable: true, value: 2000 },
    clientHeight: { configurable: true, value: 400 },
  });
  scroll.getBoundingClientRect = () => ({ top: 0, bottom: 400 });
  rows[0].getBoundingClientRect = () => ({ top: -10, bottom: 30 });
  rows[1].getBoundingClientRect = () => ({ top: 30, bottom: 70 });

  scroll.scrollTop = 300;
  dock.reconcile();
  assert.equal(dock.prepareSessionTransition('session-1', 'session-2'), true);
  state.currentSessionId = 'session-2';
  scroll.scrollTop = 1600;
  dock.reconcile();
  await nextTimer();

  assert.equal(dock.prepareSessionTransition('session-2', 'session-1'), true);
  state.currentSessionId = 'session-1';
  rows[0].getBoundingClientRect = () => ({ top: 20, bottom: 60 });
  scroll.scrollTop = 1600;
  dock.reconcile();
  writes.length = 0;
  await nextTimer();

  assert.equal(scroll.scrollTop, 1630, 'the restore itself still lands');
  assert.ok(writes.length >= 1, 'the restore must be attributed before its scroll event is seen');
  assert.ok(writes.every((reason) => reason === 'anchor_restore'), JSON.stringify(writes));
});

// Pre-land fix (codex finding): a restore whose outcome is missing/unavailable
// wrote nothing — arming attribution anyway would label the reader's next
// genuine scroll as anchor_restore, hiding exactly the diagnostic the
// telemetry exists to surface. Attribution arms only for outcomes that wrote.
test('a missing anchor restore does not arm attribution', async () => {
  const writes = [];
  const { byId, state, dock } = setupDock({
    view: 'chat',
    noteProgrammaticWrite: (reason) => writes.push(reason),
  });
  const scroll = byId('chatThreadScroll');
  Object.defineProperties(scroll, {
    scrollHeight: { configurable: true, value: 2000 },
    clientHeight: { configurable: true, value: 400 },
  });
  scroll.getBoundingClientRect = () => ({ top: 0, bottom: 400 });

  scroll.scrollTop = 300;
  dock.reconcile();
  assert.equal(dock.prepareSessionTransition('session-1', 'session-fresh'), true);
  state.currentSessionId = 'session-fresh';
  writes.length = 0;
  dock.reconcile();
  await nextTimer();

  assert.equal(scroll.scrollTop, 300, 'a missing restore writes nothing');
  assert.deepEqual(writes, [], 'and must not attribute the reader\'s next frame');
});
