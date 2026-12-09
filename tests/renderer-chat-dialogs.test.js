// new-test-file: renderer-chat-dialogs.js is a new surface (the Session column's opener for the Memory and Instructions dialogs)
'use strict';

/* The opener behind the Session column's Memory and Instructions rows (row 206, C20, C35, C36): it builds each
   dialog once from the modules the workbench loads, opens it on the chat at once and reads the chat's folder alongside, closes the
   other kind first, and keeps a per-chat count that is read again when the Session column asks for a fresh one or when its dialog closes. */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createChatDialogs } = require('../renderer/chat/renderer-chat-dialogs');

function harness({ summary = { display_path: 'G:\\Work\\app', project_id: 'project_app', project_name: 'app' }, counts = { memory: 3, instructions: 5 } } = {}) {
  const events = [];
  const made = { memory: [], instructions: [] };
  const opened = [];
  function fakeDialog(kind, deps) {
    const dialog = {
      deps,
      open: (options) => { opened.push([kind, deps.getChat(), options]); dialog.isOpen = () => true; },
      close: () => { dialog.closed = (dialog.closed || 0) + 1; },
      destroy: () => { dialog.destroyed = true; },
      count: async (chat) => { dialog.countedFor = chat; return counts[kind]; },
      isOpen: () => false,
    };
    made[kind].push(dialog);
    return dialog;
  }
  class FakeEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; this.cancelable = init?.cancelable; this.defaultPrevented = false; } preventDefault() { this.defaultPrevented = true; } }
  const win = {
    document: {},
    CustomEvent: FakeEvent,
    dispatchEvent: (event) => { events.push(event); if (event.type === 'ide:open-file-at-line') event.preventDefault(); return !event.defaultPrevented; },
    jennyShell: {
      chatWorkspace: { getSummary: async ({ session_id: sid }) => ({ ok: true, summary: { session_id: sid, environment: { data: summary } } }) },
      memory: { listApproved: async () => ({ memories: [] }) },
    },
    inventoryMasterDetailDialog: { createMasterDetailDialog: (options) => ({ primitive: true, options }) },
    rendererMemoryDialog: { createMemoryDialog: (deps) => fakeDialog('memory', deps) },
    rendererInstructionsDialog: { createInstructionsDialog: (deps) => fakeDialog('instructions', deps) },
    rendererInstructionsSources: { loadInstructionSources: async () => ({ rows: [], count: 0 }) },
    rendererContextPreview: { formatTokens: (n) => `${n}t` },
  };
  const settingsCalls = [];
  const dialogs = createChatDialogs({ windowRef: win, openMemoryInSettings: (memory) => settingsCalls.push(['memory', memory.id]) });
  dialogs.configure({ state: { sessions: [{ id: 'sess_a', project_id: 'project_app' }], features: { memory: { askBeforeSaving: true } }, backend: { mode: 'local' } }, openSettings: (...args) => settingsCalls.push(args) });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  return { win, dialogs, made, opened, events, settingsCalls, flush };
}

test('a dialog opens at once on the chat, its folder and project arrive alongside, it is built once, and the other kind closes first', async () => {
  const h = harness();
  const opener = { id: 'row' };
  assert.equal(h.dialogs.open('memory', { sessionId: 'sess_a', opener, fallbackFocusTo: null }), true);
  assert.equal(h.opened.length, 1, 'open does not wait for the folder read');
  const [kind, chat, options] = h.opened[0];
  assert.equal(kind, 'memory');
  assert.deepEqual(chat, { sessionId: 'sess_a', projectId: 'project_app', projectName: '', displayPath: '' }, 'what the sessions list knows');
  await options.whenChat;
  assert.deepEqual(h.made.memory[0].deps.getChat(), { sessionId: 'sess_a', projectId: 'project_app', projectName: 'app', displayPath: 'G:\\Work\\app' });
  assert.equal(options.opener, opener);
  assert.equal(h.made.memory[0].deps.isMemoryOn(), null, 'not known until the Session column hands its reader over');
  h.dialogs.configure({ getMemoryOn: (id) => id !== 'sess_a' });
  assert.equal(h.made.memory[0].deps.isMemoryOn(), false);
  assert.equal(h.made.memory[0].deps.getFeatures().memory.askBeforeSaving, true);
  assert.equal(h.made.memory[0].deps.isAvailable(), true);

  h.dialogs.open('instructions', { sessionId: 'sess_a' });
  await h.flush();
  assert.equal(h.made.memory[0].closed, 1, 'the Memory dialog closes before Instructions opens');
  h.dialogs.open('memory', { sessionId: 'sess_a' });
  await h.flush();
  assert.equal(h.made.memory.length, 1, 'one Memory dialog for the life of the page');
});

test('an unknown kind, no session, or modules that are not loaded do not open (the row falls back to Settings)', async () => {
  const h = harness();
  assert.equal(h.dialogs.open('notes', { sessionId: 'sess_a' }), false);
  assert.equal(h.dialogs.open('memory', { sessionId: '' }), false);
  delete h.win.inventoryMasterDetailDialog;
  const bare = createChatDialogs({ windowRef: h.win });
  assert.equal(bare.open('memory', { sessionId: 'sess_a' }), false);
});

test('of two quick opens the first is closed, and its late folder read does not overwrite the second chat', async () => {
  const h = harness();
  h.dialogs.open('memory', { sessionId: 'sess_a' });
  h.dialogs.open('instructions', { sessionId: 'sess_b' });
  assert.equal(h.made.memory[0].closed, 1);
  await Promise.all(h.opened.map(([, , options]) => options.whenChat));
  assert.equal(h.made.instructions[0].deps.getChat().sessionId, 'sess_b');
});

test('each dialog carries the switcher; switching opens the other on the same chat, at once, with the first opener kept (row 211 D4)', async () => {
  const h = harness();
  const opener = { id: 'row' };
  let reads = 0;
  const getSummary = h.win.jennyShell.chatWorkspace.getSummary;
  h.win.jennyShell.chatWorkspace.getSummary = (request) => { reads += 1; return getSummary(request); };
  h.dialogs.open('instructions', { sessionId: 'sess_a', opener });
  const first = h.opened.at(-1)[2];
  assert.deepEqual([first.switcher.label, first.switcher.options.map((option) => [option.value, option.label]), first.instant, first.initialFocus],
    ['Show', [['instructions', 'Instructions'], ['memory', 'Memory']], undefined, undefined], 'a first open is an ordinary open');
  first.switcher.onSwitch('instructions');
  assert.equal(h.opened.length, 1, 'the kind already shown is not opened again');
  first.switcher.onSwitch('memory');
  const second = h.opened.at(-1)[2];
  assert.deepEqual([h.opened.length, h.made.instructions[0].closed, second.instant, second.initialFocus, second.opener], [2, 1, true, 'switcher', opener]);
  await Promise.all(h.opened.map(([, , options]) => options.whenChat));
  assert.equal(h.made.memory[0].deps.getChat().sessionId, 'sess_a');
  assert.equal(reads, 1, 'a switch reuses the folder read it already has');
  first.switcher.onSwitch('memory');
  assert.equal(h.opened.length, 2, 'a switcher of a dialog that is no longer the open one does nothing');
});

test('a count is null until read, then cached; it is read again when asked for a fresh one and when its dialog closes', async () => {
  const h = harness();
  assert.equal(h.dialogs.count('memory', 'sess_a'), null);
  await h.flush();
  const announced = h.events.filter((event) => event.type === 'jenny:chat-dialog-counts');
  assert.deepEqual(announced.map((event) => event.detail), [{ sessionId: 'sess_a' }]);
  assert.equal(h.dialogs.count('memory', 'sess_a'), 3);
  assert.equal(h.made.memory[0].countedFor.projectId, 'project_app');
  await h.flush();
  assert.equal(h.events.filter((event) => event.type === 'jenny:chat-dialog-counts').length, 1, 'an unchanged count is not announced again');

  h.made.memory[0].count = async () => 4;
  assert.equal(h.dialogs.count('memory', 'sess_a'), 3, 'a cached number is not read again on its own');
  await h.flush();
  assert.equal(h.dialogs.count('memory', 'sess_a'), 3);
  assert.equal(h.dialogs.count('memory', 'sess_a', { fresh: true }), 3, 'the old number stands while the new read runs');
  await h.flush();
  assert.equal(h.dialogs.count('memory', 'sess_a'), 4);

  h.dialogs.open('memory', { sessionId: 'sess_a' });
  await h.flush();
  h.made.memory[0].count = async () => 2;
  h.opened[0][2].onClose();
  await h.flush();
  assert.equal(h.dialogs.count('memory', 'sess_a'), 2);
  assert.equal(h.dialogs.count('instructions', 'sess_a'), null);
  await h.flush();
  assert.equal(h.dialogs.count('instructions', 'sess_a'), 5);
});

test('Open file names the chat’s project, Settings goes through the configured opener, and dispose destroys the dialogs', async () => {
  const h = harness();
  h.dialogs.open('instructions', { sessionId: 'sess_a' });
  await h.flush();
  const deps = h.made.instructions[0].deps;
  assert.equal(deps.openFileInWorkspace('agentj.md'), true);
  const openEvent = h.events.find((event) => event.type === 'ide:open-file-at-line');
  assert.deepEqual(openEvent.detail, { path: 'agentj.md', line: 1, column: 1, preferIde: true, projectId: 'project_app' });
  deps.openSettings('skills');
  assert.deepEqual(h.settingsCalls.at(-1), ['skills', undefined]);
  assert.equal(deps.formatTokens(1100), '1100t');
  h.dialogs.open('memory', { sessionId: 'sess_a' });
  await h.flush();
  h.made.memory[0].deps.openMemoryInSettings({ id: 7 });
  assert.deepEqual(h.settingsCalls.at(-1), ['memory', 7]);
  h.dialogs.dispose();
  assert.equal(h.made.memory[0].destroyed, true);
  assert.equal(h.made.instructions[0].destroyed, true);
});

test('in external backend mode the Memory dialog reads as unavailable', async () => {
  const h = harness();
  h.dialogs.configure({ state: { sessions: [], backend: { mode: 'external' } } });
  h.dialogs.open('memory', { sessionId: 'sess_b' });
  await h.flush();
  assert.equal(h.made.memory[0].deps.isAvailable(), false);
  assert.equal(h.made.memory[0].deps.getChat().projectId, 'project_app', 'the summary names the project when the sessions list does not');
});
