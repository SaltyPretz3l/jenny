'use strict';

/* Chat dock inside the workbench (row 40 W3): with deps.workbench the chat stack owns
 * open/close, the Chat | Changes tabs and collapse; the dock keeps the session row and
 * the transcript relocation, and Changes mounts into its own view host. The legacy
 * (no-workbench) behaviour stays covered by renderer-ide-chat-dock*.test.js. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createIdeChatDock, getSharedChatDock } = require('../renderer/features/renderer-ide-chat-dock');
const changesViewModule = require('../renderer/features/renderer-changes-view');

const settle = () => new Promise((resolve) => setImmediate(resolve));

function setup(t, opts = {}) {
  const dom = new JSDOM(`<!doctype html><body>
    <section id="chatView">
      <div id="chatThreadStage"><div id="chatThreadScroll"><div id="chatTimeline"></div></div></div>
      <div id="composerWrap"><textarea id="chatInput"></textarea></div>
      <aside id="artifactReviewPanel"></aside>
    </section>
    <div id="ideShell">
      <div id="ideMain"><div id="ideEditorHost" tabindex="0"></div></div>
      <div id="wbView-changes"></div>
      <aside id="ideChatDock" class="hidden">
        <header id="ideChatDockHeader"></header>
        <div id="ideChatDockBody"></div>
      </aside>
    </div>
  </body>`);
  const doc = dom.window.document;
  const byId = (id) => doc.getElementById(id);
  const state = {
    ui: { activeView: 'ide' },
    features: { featureFlags: { ide_chat_dock: true } },
    sessions: [{ id: 's1', title: 'One', session_type: 'chat' }],
    currentSessionId: 's1',
  };

  // ide.chatDockOpen is the DERIVED mirror in workbench mode: reads follow the stub's
  // chat stack, and any write by the dock is recorded as a failure.
  const mirror = { open: opts.open === true };
  const writes = [];
  const ide = { chatDockSide: 'right', chatDockWidth: 380 };
  Object.defineProperty(ide, 'chatDockOpen', {
    get: () => mirror.open,
    set: (value) => { writes.push(value); },
    enumerable: true,
  });

  const wb = {
    setOpenCalls: [],
    revealCalls: [],
    countChanges: 0,
    visible: { chat: opts.open === true, changes: false },
    setOpen(open) {
      this.setOpenCalls.push(open);
      mirror.open = open;
      this.visible.chat = open;
      dock.reconcile();
    },
    reveal(id) {
      this.revealCalls.push(id);
      mirror.open = true;
      this.visible.chat = id === 'chat';
      this.visible.changes = id === 'changes';
      dock.reconcile();
      return true;
    },
    isVisible(id) {
      return this.visible[id] === true;
    },
    getChangesHost: () => byId('wbView-changes'),
    onCountChange() {
      this.countChanges += 1;
    },
  };

  const turns = [{ turnId: 't1', rootMessageIds: { user: 'u1', assistant: 'a1' }, user: { content: 'Fix it' }, toolCalls: [] }];
  const changes = [{ changeId: 'c1', turnId: 't1', path: 'a.js', fileKey: 'ws:a.js', toolName: 'edit_file', status: 'modified', hunks: [] }];
  const opened = [];
  let pending = 3;
  const listeners = [];
  const client = {
    get: () => ({ pending_count: pending, entries: [] }),
    getCurrent: () => '',
    activity: () => ({ generating: false }),
    subscribe: (cb) => { listeners.push(cb); return () => {}; },
  };

  const dock = createIdeChatDock({
    state,
    getDom: () => ({
      ideShell: byId('ideShell'),
      ideChatDock: byId('ideChatDock'),
      ideChatDockHeader: byId('ideChatDockHeader'),
      ideChatDockBody: byId('ideChatDockBody'),
      // jsdom lays nothing out; a test that needs a laid-out workbench gives its width.
      ideWorkbench: opts.width === undefined ? null : { getBoundingClientRect: () => ({ width: opts.width }) },
    }),
    getIde: () => ide,
    requestRender: () => dock.reconcile(),
    schedulePersist: () => { writes.push('persist'); },
    windowRef: dom.window,
    workbench: wb,
    onNewChat: opts.onNewChat,
    changesView: opts.noChanges ? undefined : {
      loadChangesView: async () => changesViewModule,
      getSuggestedClient: () => client,
      viewDeps: {
        getTurnViewModels: () => turns,
        buildLedger: () => ({ changes, notices: [] }),
        getSessionId: () => state.currentSessionId,
        openChangeDiff: (change) => opened.push(change.changeId),
      },
    },
  });
  dock.bindEvents();
  t.after(() => {
    dock.dispose?.();
    dom.window.close();
  });
  return {
    dom, doc, byId, state, dock, wb, writes, ide, listeners, mirror, opened, turns,
    setPending: (n) => { pending = n; },
    header: () => byId('ideChatDockHeader'),
    changesHost: () => byId('wbView-changes'),
  };
}

test('open() and close() go through workbench.setOpen and never write ide.chatDockOpen', (t) => {
  const f = setup(t);
  f.dock.open();
  assert.deepEqual(f.wb.setOpenCalls, [true]);
  assert.equal(f.byId('composerWrap').parentNode, f.byId('ideChatDockBody'), 'the chat nodes dock once the chat stack is open');
  assert.equal(f.byId('ideChatDock').classList.contains('hidden'), false);

  f.dock.close();
  assert.deepEqual(f.wb.setOpenCalls, [true, false]);
  assert.equal(f.byId('composerWrap').parentNode, f.byId('chatView'), 'the chat nodes return home when the stack closes');
  assert.deepEqual(f.writes, [], 'the dock wrote neither ide.chatDockOpen nor scheduled its own persist');
});

test('toggle() flips the chat stack through setOpen', (t) => {
  const f = setup(t);
  f.dock.toggle();
  assert.deepEqual(f.wb.setOpenCalls, [true]);
  f.dock.toggle();
  assert.deepEqual(f.wb.setOpenCalls, [true, false]);
  assert.deepEqual(f.writes, []);
});

test('open() is a no-op while the dock flag is off', (t) => {
  const f = setup(t);
  f.state.features.featureFlags.ide_chat_dock = false;
  f.dock.open();
  assert.deepEqual(f.wb.setOpenCalls, []);
});

test('the header holds the session picker (New chat is its last row): no Chat | Changes tabs and no collapse chevron', (t) => {
  const f = setup(t, { open: true });
  f.dock.reconcile();
  const header = f.header();
  assert.ok(header.querySelector('[data-ide-chatdock-session-trigger]'), 'session picker present');
  assert.ok(header.querySelector('[data-ide-chatdock-new-chat]'), 'New chat present');
  assert.equal(header.querySelector('[role="tablist"]'), null);
  assert.equal(header.querySelector('[data-ide-chatdock-tab]'), null);
  assert.equal(header.querySelector('[data-ide-chatdock-collapse]'), null);
});

test('Changes mounts into getChangesHost only while isVisible(changes), and unmounts when hidden', async (t) => {
  const f = setup(t, { open: true });
  f.dock.reconcile();
  assert.equal(f.changesHost().querySelector('.changes-view'), null, 'nothing mounts while the view is hidden');

  f.wb.visible.changes = true;
  f.dock.reconcile();
  await settle();
  const view = f.changesHost().querySelector('.changes-view');
  assert.ok(view, 'the Changes view mounts into the workbench host');
  assert.equal(view.getAttribute('data-changes-view'), 'dock');
  assert.equal(f.byId('ideChatDockBody').querySelector('.changes-view'), null, 'and not into the dock body');
  assert.equal(f.byId('ideChatDockChangesPanel'), null, 'the legacy overlay panel is not created');

  f.changesHost().querySelector('[data-changes-item]').click();
  assert.deepEqual(f.opened, ['c1'], 'while mounted the host is live');

  f.wb.visible.changes = false;
  f.dock.reconcile();
  f.changesHost().querySelector('[data-changes-item]').click();
  assert.deepEqual(f.opened, ['c1'], 'hiding the view unmounts it: its handlers are detached from the host');

  f.wb.visible.changes = true;
  f.dock.reconcile();
  await settle();
  f.changesHost().querySelector('[data-changes-item]').click();
  assert.deepEqual(f.opened, ['c1', 'c1'], 'showing it again remounts');
});

test('Changes can be visible while the chat stack is collapsed (they may sit in another stack)', async (t) => {
  const f = setup(t, { open: false });
  f.wb.visible.changes = true;
  f.dock.reconcile();
  await settle();
  assert.ok(f.changesHost().querySelector('.changes-view'), 'mount follows the view visibility, not the chat dock open state');
});

test('toggleChangesTab reveals the other view', async (t) => {
  const f = setup(t, { open: true });
  f.dock.reconcile();
  assert.equal(f.dock.toggleChangesTab(), true);
  assert.deepEqual(f.wb.revealCalls, ['changes']);
  await settle();
  assert.ok(f.changesHost().querySelector('.changes-view'));

  assert.equal(f.dock.toggleChangesTab(), true);
  assert.deepEqual(f.wb.revealCalls, ['changes', 'chat'], 'toggling again goes back to Chat');
  assert.equal(f.wb.isVisible('changes'), false);
  f.changesHost().querySelector('[data-changes-item]').click();
  assert.deepEqual(f.opened, [], 'the Changes view unmounted when Chat came back');
  assert.deepEqual(f.writes, []);
});

test('revealChanges reveals the changes view while docked; openChanges reveals it without opening the chat', async (t) => {
  const f = setup(t);
  assert.equal(f.dock.revealChanges({}), false, 'closed dock: the review shows in the side panel instead');
  assert.deepEqual(f.wb.revealCalls, []);

  assert.equal(f.dock.openChanges({}), true);
  assert.deepEqual(f.wb.setOpenCalls, [], 'the chat stack stays as it is (Changes may sit in another stack)');
  assert.deepEqual(f.wb.revealCalls, ['changes']);
  await settle();
  assert.ok(f.changesHost().querySelector('.changes-view'));

  assert.equal(f.dock.revealChanges({ turnId: 't1' }), true);
  assert.equal(f.wb.revealCalls.at(-1), 'changes');
});

test('row 190 Wave 4: the shown Chat tab names the chat and opens the picker; New chat closes it', (t) => {
  let newChats = 0;
  const f = setup(t, { open: true, onNewChat: () => { newChats += 1; } });
  f.dock.reconcile();
  assert.equal(f.dock.chatTabLabel(true), 'One', 'shown: the chat title');
  assert.equal(f.dock.chatTabLabel(false), 'Chat', 'behind another tab: "Chat"');
  const tab = f.doc.createElement('button');
  f.doc.body.appendChild(tab);
  const picker = () => f.byId('ideChatDockSessionPicker');
  f.dock.openSwitcher(tab);
  assert.equal(picker().hidden, false, 'the tab opens the picker');
  assert.ok(picker().querySelector('[data-ide-chatdock-new-chat]'), 'New chat is inside the picker');
  tab.click();
  assert.equal(picker().hidden, false, 'a click on the opener is not a click away');
  picker().querySelector('[data-ide-chatdock-new-chat]').click();
  assert.equal(newChats, 1);
  assert.equal(picker().hidden, true, 'New chat closes the picker');
  f.dock.openSwitcher(tab);
  f.dock.openSwitcher(tab);
  assert.equal(picker().hidden, true, 'a second click on the tab closes it');
});

test('getChangesWaitingCount reports pending suggestions and onCountChange fires when the client changes', (t) => {
  const f = setup(t, { open: true });
  assert.equal(f.dock.getChangesWaitingCount(), 3);
  assert.equal(f.listeners.length, 1, 'the dock subscribed to the suggested-changes client');
  assert.equal(f.wb.countChanges, 0);

  f.setPending(1);
  f.listeners.forEach((listener) => listener('s1'));
  assert.equal(f.wb.countChanges, 1, 'a suggested-client change tells the workbench to repaint its badges');
  assert.equal(f.dock.getChangesWaitingCount(), 1);

  f.setPending(0);
  f.listeners.forEach((listener) => listener('s1'));
  assert.equal(f.wb.countChanges, 2);
  assert.equal(f.dock.getChangesWaitingCount(), 0);
  assert.equal(f.listeners.length, 1, 'one subscription only');
});

test('without a changes view the waiting count is zero and reveal paths report false', (t) => {
  const f = setup(t, { open: true, noChanges: true });
  assert.equal(f.dock.getChangesWaitingCount(), 0);
  assert.equal(f.dock.toggleChangesTab(), false);
  assert.equal(f.dock.revealChanges({}), false);
  assert.deepEqual(f.wb.revealCalls, []);
});

test('after dispose the changes view no longer mounts and a count change is ignored', async (t) => {
  const f = setup(t, { open: true });
  f.dock.getChangesWaitingCount();
  f.dock.dispose();
  f.wb.visible.changes = true;
  f.dock.reconcile();
  await settle();
  assert.equal(f.changesHost().querySelector('.changes-view'), null);
  f.listeners.forEach((listener) => listener('s1'));
  assert.equal(f.wb.countChanges, 0);
});

const addTurn = (f, id) => f.turns.push({ turnId: id, rootMessageIds: { user: `u-${id}`, assistant: `a-${id}` }, user: { content: 'More' }, toolCalls: [] });

test('activity while the chat view is hidden sets hasUnread and tells the workbench once', (t) => {
  const f = setup(t, { open: false });
  f.dock.reconcile();
  assert.equal(f.dock.hasUnread(), false, 'nothing is unread before any activity');
  assert.equal(f.wb.countChanges, 0);

  addTurn(f, 't2');
  f.dock.reconcile();
  assert.equal(f.dock.hasUnread(), true);
  assert.equal(f.wb.countChanges, 1, 'the workbench chrome is told to repaint');

  addTurn(f, 't3');
  f.dock.reconcile();
  f.dock.reconcile();
  assert.equal(f.dock.hasUnread(), true, 'more activity keeps it set');
  assert.equal(f.wb.countChanges, 1, 'the flag did not flip again, so no repaint');
});

test('the chat view becoming visible clears hasUnread and repaints the chrome', (t) => {
  const f = setup(t, { open: false });
  f.dock.reconcile();
  addTurn(f, 't2');
  f.dock.reconcile();
  assert.equal(f.dock.hasUnread(), true);

  f.wb.visible.chat = true;
  f.dock.reconcile();
  assert.equal(f.dock.hasUnread(), false, 'cleared on the next pass while visible');
  assert.equal(f.wb.countChanges, 2, 'one repaint for the set, one for the clear');

  f.dock.reconcile();
  assert.equal(f.wb.countChanges, 2, 'a settled flag does not repaint again');
});

test('activity while the chat view is visible never sets hasUnread', (t) => {
  const f = setup(t, { open: true });
  f.dock.reconcile();
  addTurn(f, 't2');
  f.dock.reconcile();
  addTurn(f, 't3');
  f.dock.reconcile();
  assert.equal(f.dock.hasUnread(), false);
  assert.equal(f.wb.countChanges, 0);
});

test('the first observation and a session switch are not unread', (t) => {
  const f = setup(t, { open: false });
  f.dock.reconcile();
  assert.equal(f.dock.hasUnread(), false, 'the first look at a hidden chat is not news');

  f.state.currentSessionId = 's2';
  addTurn(f, 't9');
  f.dock.reconcile();
  assert.equal(f.dock.hasUnread(), false, 'a session switch resets the key without marking unread');
  assert.equal(f.wb.countChanges, 0);

  addTurn(f, 't10');
  f.dock.reconcile();
  assert.equal(f.dock.hasUnread(), true, 'new activity in the switched-to session still counts');
});

test('without a changes view hasUnread stays false and never repaints', (t) => {
  const f = setup(t, { open: false, noChanges: true });
  f.dock.reconcile();
  addTurn(f, 't2');
  f.dock.reconcile();
  assert.equal(f.dock.hasUnread(), false);
  assert.equal(f.wb.countChanges, 0);
});

/* ---------- Hosts (row 150): a second page docks the same chat ---------- */

function boardHost(f, board, reconcile) {
  return {
    id: 'board',
    isActive: () => f.state.ui.activeView === 'board',
    isOpen: () => board.open,
    mirrorOpen: (open) => { board.mirror = open; },
    workbench: {
      setOpen: (open) => { board.open = open; reconcile(); },
      isVisible: (id) => id === 'chat' && board.open,
      reveal: () => true,
      getChangesHost: () => null,
      onCountChange() {},
    },
    layout: () => { board.layouts += 1; },
  };
}

test('a second page docks the same transcript while it is the page on screen', (t) => {
  const f = setup(t, { open: false });
  const board = { open: true, mirror: null, layouts: 0 };
  const page = f.dock.registerHost(boardHost(f, board, () => f.dock.reconcile()));
  const body = f.byId('ideChatDockBody');
  const docked = () => f.byId('composerWrap').parentNode === body && f.byId('chatThreadStage').parentNode === body;

  f.dock.reconcile();
  assert.equal(docked(), false, 'the Workspace is on screen and its chat is closed');
  assert.equal(board.mirror, true, 'each page is told its own open state');
  assert.equal(f.state.ui.ideChatDockOpen, false, 'the Workspace mirror follows the Workspace alone');

  f.state.ui.activeView = 'board';
  assert.equal(f.dock.reconcile(), true);
  assert.equal(docked(), true);
  assert.equal(board.layouts, 1, 'the page that gains the transcript lays out');
  assert.equal(f.byId('ideChatDock').classList.contains('hidden'), false);
  assert.equal(f.state.ui.ideChatDockOpen, false);

  // Both pages open: the aside goes with the page, the transcript stays inside it.
  f.mirror.open = true;
  f.wb.visible.chat = true;
  f.state.ui.activeView = 'ide';
  assert.equal(f.dock.reconcile(), true, 'a change of page is reported');
  assert.equal(docked(), true);
  assert.equal(f.dock.reconcile(), false, 'and only once');
  assert.equal(board.layouts, 1);

  // The Board's own controls act on the Board's chat stack.
  f.state.ui.activeView = 'board';
  f.dock.reconcile();
  page.close();
  assert.equal(board.open, false);
  assert.equal(f.byId('composerWrap').parentNode, f.byId('chatView'), 'closing the Board chat sends the transcript home');
  assert.deepEqual(f.wb.setOpenCalls, [], 'the Workspace chat stack is not touched');
  page.toggle();
  assert.equal(docked(), true);

  f.state.ui.activeView = 'chat';
  f.dock.reconcile();
  assert.equal(f.byId('chatThreadStage').parentNode, f.byId('chatView'));

  page.unregister();
  f.state.ui.activeView = 'board';
  f.dock.reconcile();
  assert.equal(docked(), false, 'a page that left no longer docks the chat');
});

test('shared: one controller per app state, alive until its last page leaves', (t) => {
  const f = setup(t, { open: false });
  assert.equal(getSharedChatDock(f.state), null, 'a controller of its own is not shared');
  f.dock.dispose();
  const common = {
    state: f.state,
    shared: true,
    windowRef: f.dom.window,
    getDom: () => ({
      ideShell: f.byId('ideShell'),
      ideChatDock: f.byId('ideChatDock'),
      ideChatDockHeader: f.byId('ideChatDockHeader'),
      ideChatDockBody: f.byId('ideChatDockBody'),
    }),
  };
  const workspace = createIdeChatDock({ ...common, getIde: () => f.ide, workbench: f.wb });
  const core = getSharedChatDock(f.state);
  assert.ok(core, 'the first page creates the shared controller');
  const board = { open: true, mirror: null, layouts: 0 };
  const boardDock = createIdeChatDock({ ...common, host: boardHost(f, board, () => core.reconcile()) });
  t.after(() => { workspace.dispose(); boardDock.dispose(); });
  assert.equal(getSharedChatDock(f.state), core, 'the second page joins it');
  assert.equal(core.hostCount(), 2);
  assert.equal(getSharedChatDock({}), null);

  f.state.ui.activeView = 'board';
  assert.equal(core.reconcile(), true, 'the shell drives one reconcile for every page');
  assert.equal(f.byId('composerWrap').parentNode, f.byId('ideChatDockBody'));

  workspace.dispose();
  assert.equal(getSharedChatDock(f.state), core, 'the controller outlives the Workspace page');
  assert.equal(core.hostCount(), 1);
  boardDock.close();
  assert.equal(f.byId('composerWrap').parentNode, f.byId('chatView'));

  boardDock.dispose();
  assert.equal(getSharedChatDock(f.state), null);
  assert.equal(core.reconcile(), false, 'a disposed controller does nothing');
});

test('row 261: a new profile\'s first Workspace visit keeps Chat only when Chat and Explorer both fit', (t) => {
  const run = ({ folded = '', fresh = true, first = true, width = 1400 }) => {
    const f = setup(t, { open: true, width });
    f.state.freshProfile = fresh;
    f.ide.chatDockFirstVisit = first;
    Object.assign(f.wb.visible, { explorer: folded !== 'explorer', chat: folded !== 'chat' });
    f.dock.render();
    f.dock.render();
    return f.wb.setOpenCalls;
  };
  assert.deepEqual(run({}), []);
  assert.deepEqual(run({ folded: 'chat' }), [false], 'no room: Chat stays closed');
  assert.deepEqual(run({ folded: 'explorer' }), [false], 'nothing is folded to make room for Chat');
  assert.deepEqual(run({ folded: 'chat', fresh: false }), [], 'an existing profile is unchanged');
  assert.deepEqual(run({ folded: 'chat', first: false }), [], 'a stored layout is the owner\'s');
  assert.deepEqual(run({ folded: 'chat', width: 0 }), [], 'a page with no size yet decides nothing');
});
