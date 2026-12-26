'use strict';

// Row 251 (spec docs/plans/SIDEBAR_NEW_PROJECT_SPEC_2026-12-15.md): "New project" from the
// Chats sidebar. Main picks the folder and finds or creates its project; the Workspace never
// changes. With chats it moves them there (one toast, Undo, Open as Workspace); without, a new
// chat opens in it. The move menu gains "New project from folder…" when main offers it.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createProjectSwitcher } = require('../renderer/features/renderer-project-switcher');
const actionButton = require('../renderer/inventory/action-button');

const PROJECTS = [
  { id: 'project_general', name: 'General', root_path: null, folder_exists: null, is_current: false },
  { id: 'project_ascend', name: 'Ascend', root_path: 'D:\\Projects\\Ascend', folder_exists: true, is_current: true, root_revision: 2 },
];
const KITCHEN = { id: 'project_kitchen', name: 'Kitchen renovation', root_path: 'D:\\Home\\Kitchen renovation', folder_exists: true, is_current: false, root_revision: 1 };

async function settle() {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function rig(t, { answer, sessions = [], workspace = 'D:\\Projects\\Ascend', withCreate = true, newChatFails = false, choose = null } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><button id="anchor">x</button></body></html>', { pretendToBeVisual: true, url: 'http://localhost/' });
  let listed = PROJECTS;
  const calls = { create: 0, assign: [], toasts: [], errors: [], newChats: [], switched: [], logs: [] };
  const api = {
    async list() { return { ok: true, projects: listed }; },
    async assignSession(payload) { calls.assign.push(payload); return { ok: true }; },
  };
  if (withCreate) {
    api.createFromFolder = async (payload) => {
      calls.create += 1;
      assert.deepEqual(payload, {}, 'the renderer never sends a path');
      const result = typeof answer === 'function' ? answer() : answer;
      if (result && result.ok) listed = PROJECTS.concat([KITCHEN]);
      return result;
    };
  }
  const state = { ui: {}, workspaceRoot: { path: workspace }, sessions, currentSessionId: '' };
  const switcher = createProjectSwitcher({
    state,
    windowRef: dom.window,
    documentRef: dom.window.document,
    actionButton,
    getProjectsApi: () => api,
    workspaceRootService: { async switchToProject(id) { calls.switched.push(id); return { committed: false }; }, ...(choose ? { choose } : {}) },
    showToast: (message, options) => calls.toasts.push({ message, options: options || {} }),
    showError: (message) => calls.errors.push(message),
    appendClientLog: (level, event, details) => calls.logs.push({ level, event, details }),
    refreshSessions: () => {},
    newChat: (options) => {
      if (newChatFails) throw new Error('create failed');
      const id = 's_new_' + (calls.newChats.length + 1);
      calls.newChats.push(options);
      state.sessions.push({ id, project_id: 'project_ascend' });
      return id;
    },
  });
  switcher.bind();
  t.after(() => switcher.dispose());
  return { dom, switcher, calls, state, anchor: dom.window.document.getElementById('anchor') };
}

const CREATED = { ok: true, created: true, project: { id: 'project_kitchen', name: 'Kitchen renovation', root_path: 'D:\\Home\\Kitchen renovation' } };

test('the row button path: a new project opens a new chat in it, says the Workspace stays, and offers Open as Workspace', async (t) => {
  const { switcher, calls } = rig(t, { answer: CREATED });
  await switcher.refreshProjects();
  const result = await switcher.createProjectFromFolder({ source: 'sidebar_row' });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.newChats, [{ projectId: 'project_kitchen', requireRecord: true }]);
  assert.deepEqual(calls.assign, [{ session_id: 's_new_1', project_id: 'project_kitchen' }]);
  const toast = calls.toasts.at(-1);
  assert.equal(toast.message, 'New project "Kitchen renovation" from D:\\Home\\Kitchen renovation, with a new chat in it. Your Workspace stays on Ascend.');
  assert.deepEqual(toast.options.actions.map((action) => action.label), ['Open as Workspace']);
  await toast.options.actions[0].onClick();
  assert.deepEqual(calls.switched, ['project_kitchen']);
  assert.ok(calls.logs.some((entry) => entry.event === 'projects.created_from_folder' && entry.details.created === true));
});

test('with no Workspace project the toast drops the Workspace sentence', async (t) => {
  const { switcher, calls } = rig(t, { answer: CREATED, workspace: '' });
  await switcher.createProjectFromFolder({});
  assert.equal(calls.toasts.at(-1).message, 'New project "Kitchen renovation" from D:\\Home\\Kitchen renovation, with a new chat in it.');
});

test('the move path: the chat moves, one toast leads with the new project and keeps Undo, plus Open as Workspace', async (t) => {
  const { switcher, calls } = rig(t, { answer: CREATED, sessions: [{ id: 's1' }] });
  await switcher.refreshProjects();
  const result = await switcher.createProjectFromFolder({ sessionIds: ['s1'], source: 'row_menu' });
  assert.deepEqual(result.moveOutcome.moved, ['s1']);
  assert.deepEqual(calls.newChats, [], 'moving a chat opens no new one');
  assert.deepEqual(calls.assign, [{ session_id: 's1', project_id: 'project_kitchen' }]);
  assert.equal(calls.toasts.length, 1, 'one toast, not two');
  const toast = calls.toasts[0];
  assert.equal(toast.message, 'New project "Kitchen renovation" from D:\\Home\\Kitchen renovation. Moved this chat there. Your Workspace stays on Ascend.');
  assert.deepEqual(toast.options.actions.map((action) => action.label), ['Undo', 'Open as Workspace']);
  calls.assign.length = 0;
  await toast.options.actions[0].onClick();
  assert.deepEqual(calls.assign, [{ session_id: 's1', project_id: 'project_general' }]);
});

test('a folder that is already a project: no duplicate, the chat moves into it with its own sentence', async (t) => {
  const { switcher, calls } = rig(t, { answer: { ...CREATED, created: false }, sessions: [{ id: 's1' }] });
  await switcher.createProjectFromFolder({ sessionIds: ['s1'] });
  assert.equal(calls.toasts.at(-1).message, 'That folder is already the project "Kitchen renovation". Moved this chat there.');
});

test('the Workspace project itself offers no Open as Workspace', async (t) => {
  const { switcher, calls } = rig(t, { answer: { ok: true, created: false, project: { id: 'project_ascend', name: 'Ascend', root_path: 'D:\\Projects\\Ascend' } } });
  await switcher.createProjectFromFolder({});
  const toast = calls.toasts.at(-1);
  assert.equal(toast.message, 'That folder is already the project "Ascend". Started a new chat in it.');
  assert.deepEqual(toast.options.actions, []);
});

test('cancel is silent; a failure says so; read-only says read-only; no API means nothing happens', async (t) => {
  const canceled = rig(t, { answer: { ok: false, reason: 'canceled' } });
  await canceled.switcher.createProjectFromFolder({});
  assert.deepEqual([canceled.calls.toasts, canceled.calls.errors, canceled.calls.newChats], [[], [], []]);

  const failed = rig(t, { answer: { ok: false, reason: 'root_unavailable', error: { reason: 'root_unavailable' } } });
  await failed.switcher.createProjectFromFolder({});
  assert.deepEqual(failed.calls.errors, ['Jenny couldn\'t create a project for this folder.']);

  const readOnly = rig(t, { answer: { ok: false, reason: 'project_store_read_only' } });
  await readOnly.switcher.createProjectFromFolder({});
  assert.deepEqual(readOnly.calls.errors, ['Projects are read-only in this window.']);

  const thrown = rig(t, { answer: () => { throw new Error('ipc gone'); } });
  await thrown.switcher.createProjectFromFolder({});
  assert.equal(thrown.calls.errors.length, 1);

  const none = rig(t, { withCreate: false });
  assert.equal(none.switcher.canCreateFromFolder(), false);
  assert.equal(await none.switcher.createProjectFromFolder({}), null);
});

test('the move menu offers "New project from folder…" above Manage projects, greyed for a busy chat, absent without the API', async (t) => {
  const { dom, switcher, calls, anchor, state } = rig(t, { answer: CREATED, sessions: [{ id: 's1' }] });
  await switcher.refreshProjects();
  const rows = switcher.moveRows(['s1']);
  assert.deepEqual(rows.slice(-2).map((row) => row.id), ['__create', '__manage']);
  assert.equal(rows.at(-2).label, 'New project from folder…');
  assert.equal(rows.at(-2).separatorBefore, true);
  assert.equal(rows.at(-1).separatorBefore, false);
  assert.equal(rows.at(-2).disabled, false);

  const moved = [];
  await switcher.openMoveMenu(anchor, ['s1'], { onMoved: (result) => moved.push(result), source: 'row_menu' });
  Array.from(dom.window.document.querySelectorAll('#projectMenu [data-project-menu-item]'))
    .find((row) => row.textContent.includes('New project from folder')).click();
  await settle();
  assert.equal(calls.create, 1);
  assert.deepEqual(calls.assign, [{ session_id: 's1', project_id: 'project_kitchen' }]);
  assert.equal(moved.length, 1);

  state.sessions[0].active_turn = { id: 't' };
  const busy = switcher.moveRows(['s1']).find((row) => row.id === '__create');
  assert.equal(busy.disabled, true);
  assert.equal(busy.reason, 'Wait for this chat to finish first.');

  const none = rig(t, { withCreate: false, sessions: [{ id: 's1' }] });
  const plain = none.switcher.moveRows(['s1']);
  assert.equal(plain.some((row) => row.id === '__create'), false);
  assert.equal(plain.at(-1).separatorBefore, true);
});

test('"New project" on the folder that is already open says so instead of nothing', async (t) => {
  const { switcher, calls } = rig(t, { answer: CREATED, choose: async () => ({ committed: false, changed: false, noop: true }) });
  await switcher.refreshProjects();
  await switcher.newProjectFromFolder();
  assert.equal(calls.toasts.at(-1).message, 'That folder is already the project "Ascend", and it is open.');
});

test('General says where a chat\'s files go: its own folder when it began there or has not begun, else file tools are off', async (t) => {
  const detail = async (session, withCreate) => {
    const { switcher } = rig(t, { withCreate, answer: CREATED, sessions: [{ id: 's1', project_id: 'project_ascend', ...session }] });
    await switcher.refreshProjects();
    return switcher.moveRows(['s1']).find((row) => row.id === 'project_general').detail;
  };
  assert.equal(await detail({ message_count: 0 }, true), 'no project folder · files stay with the chat');
  assert.equal(await detail({ message_count: 4, general_scratch_enabled: true }, true), 'no project folder · files stay with the chat');
  assert.equal(await detail({ message_count: 4 }, true), 'no folder · file tools off');
  assert.equal(await detail({ message_count: 0 }, false), 'no folder · file tools off', 'a browser host keeps no chat folders');
});

test('moving a chat to General says when its file tools go off, and not when it keeps a folder of its own', async (t) => {
  const message = async (session) => {
    const { switcher, calls } = rig(t, { answer: CREATED, sessions: [{ id: 's1', project_id: 'project_ascend', ...session }] });
    await switcher.refreshProjects();
    await switcher.moveSessionsToProject(['s1'], 'project_general');
    return calls.toasts.at(-1).message;
  };
  assert.equal(await message({ message_count: 4 }), 'Moved this chat to General. File tools are off there.');
  assert.equal(await message({ message_count: 0 }), 'Moved this chat to General.');
});

test('review fixes: no false "new chat" claim, a no-op pick still says something, an open picker is not an error', async (t) => {
  const failedChat = rig(t, { answer: CREATED, newChatFails: true });
  await failedChat.switcher.createProjectFromFolder({});
  assert.equal(failedChat.calls.toasts.at(-1).message, 'New project "Kitchen renovation" from D:\\Home\\Kitchen renovation. It shows in Chats once it has a chat.');

  const existingFailedChat = rig(t, { answer: { ...CREATED, created: false }, newChatFails: true });
  await existingFailedChat.switcher.createProjectFromFolder({});
  assert.equal(existingFailedChat.calls.toasts.at(-1).message, 'That folder is already the project "Kitchen renovation". Jenny couldn\'t open a new chat in it.');

  const already = rig(t, { answer: { ...CREATED, created: false }, sessions: [{ id: 's1', project_id: 'project_kitchen' }] });
  const result = await already.switcher.createProjectFromFolder({ sessionIds: ['s1'] });
  assert.deepEqual(result.moveOutcome.unchanged, ['s1']);
  assert.deepEqual(already.calls.assign, []);
  assert.equal(already.calls.toasts.at(-1).message, 'That folder is already the project "Kitchen renovation". Nothing to move.');

  const busyPicker = rig(t, { answer: { ok: false, reason: 'choose_in_progress' } });
  await busyPicker.switcher.createProjectFromFolder({});
  assert.deepEqual([busyPicker.calls.toasts, busyPicker.calls.errors], [[], []]);
});
