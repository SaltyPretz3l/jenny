'use strict';

// new-test-file: Settings > Permissions > File access (row 252) is a new renderer module with its own IPC contract.
// Behaviour of the group: list, add (picker + confirm strip), remove with Undo, per-project rules.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const fileAccess = require('../renderer/shell/renderer-settings-file-access');
const actionButton = require('../renderer/inventory/action-button');
const selectField = require('../renderer/inventory/select-field');
const { escapeHtml } = require('../shared/string-utils');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => { for (let i = 0; i < 6; i += 1) await flush(); };

const PROJECTS = [
  { id: 'p1', name: 'Tax returns 2026', root_path: 'D:\\Work\\tax' },
  { id: 'p2', name: 'Garden', root_path: 'D:\\Work\\garden' },
  { id: 'p3', name: 'Unbound', root_path: '' },
];
const rule = (id, name, over = {}) => ({ id, kind: 'file', path: `D:\\Docs\\${name}`, name, status: 'ok', ...over });

function fakeApi(options = {}) {
  const calls = [];
  const store = { revision: 7, rules: options.rules || { p1: [], p2: [] }, serial: 0 };
  const api = {
    calls,
    store,
    async listFileAccessRules(args) {
      calls.push(['list', args]);
      if (options.listFails) return { ok: false, error: { code: 'x', message: 'no' } };
      return { ok: true, revision: store.revision, read_only_reason: options.readOnly || null, rules: (store.rules[args.projectId] || []).slice() };
    },
    async pickFileAccessTarget(args) {
      calls.push(['pick', args]);
      return options.pick || { ok: true, path: 'D:\\Docs\\tax <1>.pdf', name: 'tax <1>.pdf' };
    },
    async saveFileAccessRule(args) {
      calls.push(['save', args]);
      if (options.saveResult) return options.saveResult(args, store);
      store.revision += 1;
      store.serial += 1;
      const added = rule(`r${store.serial}`, args.path.split('\\').pop());
      added.path = args.path;
      (store.rules[args.projectId] = store.rules[args.projectId] || []).push(added);
      return { ok: true, revision: store.revision, rule: added };
    },
    async removeFileAccessRule(args) {
      calls.push(['remove', args]);
      if (options.removeResult) return options.removeResult(args, store);
      for (const list of Object.values(store.rules)) {
        const index = list.findIndex((entry) => entry.id === args.id);
        if (index >= 0) { store.revision += 1; return { ok: true, revision: store.revision, removed: true, rule: list.splice(index, 1)[0] }; }
      }
      return { ok: false, error: { code: 'not_found', message: 'gone' } };
    },
  };
  return api;
}

function mount(options = {}) {
  const dom = new JSDOM('<section class="settings-card" data-settings-section="permissions">'
    + '<div class="settings-group"><h4 id="permissionsRulesHeading">Saved rules</h4></div></section>');
  const doc = dom.window.document;
  const card = doc.querySelector('.settings-card');
  const api = options.api || fakeApi(options);
  const toasts = [];
  let projectsCalls = 0;
  const projectsApi = { list: async () => { projectsCalls += 1; return { projects: options.projects || PROJECTS }; } };
  // Add… opens a menu; by default the fake picks its first item (File…) at once.
  const menus = [];
  const contextMenu = { show: (menuOptions) => {
    menus.push(menuOptions);
    const choice = options.menuChoice === undefined ? 0 : options.menuChoice;
    if (choice !== null) menuOptions.items[choice].action();
  } };
  const render = async (extra = {}) => {
    const pending = fileAccess.renderFileAccess({
      card, api, projectsApi, activeProjectId: options.activeProjectId || '', escapeHtml, active: true, contextMenu,
      actionButton, selectField, showToast: (message, toastOptions) => { toasts.push({ message, ...toastOptions }); },
      ...extra,
    });
    await pending;
    await settle();
  };
  const q = (selector) => doc.querySelector(selector);
  const group = () => q('#permissionsFileAccessGroup');
  const click = (target) => target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  const keydown = (target, key) => target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  return { dom, doc, card, api, toasts, menus, render, q, group, click, keydown, projectsCalls: () => projectsCalls, active: () => doc.activeElement };
}

test.beforeEach(() => fileAccess.resetFileAccessCache());

test('inactive neither fetches nor paints; no card renders nothing', async () => {
  const h = mount();
  await h.render({ active: false });
  assert.equal(h.group(), null);
  assert.equal(h.api.calls.length, 0);
  assert.equal(h.projectsCalls(), 0);
  assert.equal(fileAccess.renderFileAccess({ card: null, api: h.api, active: true }), null);
});

test('the group sits before Saved rules and lists only projects with a folder, preselecting the active one', async () => {
  const h = mount({ activeProjectId: 'p2' });
  await h.render();
  const group = h.group();
  assert.ok(group.nextElementSibling.querySelector('#permissionsRulesHeading'), 'inserted immediately before the Saved rules group');
  assert.equal(group.getAttribute('role'), 'group');
  assert.equal(group.getAttribute('aria-labelledby'), 'permissionsFileAccessHeading');
  const shared = h.q('#permissionsProjectRulesGroup');
  assert.equal(shared.nextElementSibling, group, 'the shared project group is directly above File access');
  assert.equal(shared.querySelector('h4').textContent, 'Rules for one project');
  assert.match(shared.textContent, /The three lists below apply only in this project's chats\./);
  assert.equal(group.querySelector('select'), null, 'one Project select for all the lists');
  const options = [...shared.querySelectorAll('#file-access-project option')];
  assert.deepEqual(options.map((o) => o.textContent), ['Tax returns 2026 · D:\\Work\\tax', 'Garden · D:\\Work\\garden']);
  assert.equal(shared.querySelector('#file-access-project').value, 'p2');
  assert.deepEqual(h.api.calls.filter((c) => c[0] === 'list').map((c) => c[1].projectId), ['p2']);
  const scope = shared.querySelector('.file-access-scope');
  assert.equal(scope.textContent, 'This computer');
  assert.ok(scope.compareDocumentPosition(shared.querySelector('#file-access-project')) & 4, 'the scope line is above the select');
  const heading = group.querySelector('.file-access-heading-row');
  assert.ok(heading.querySelector('#permissionsFileAccessHeading') && heading.querySelector('[data-action="file-access-add"]'));
});

test('without an active project the first listed project is chosen, and the choice survives a repaint without a new fetch', async () => {
  const h = mount();
  await h.render();
  assert.equal(h.q('#file-access-project').value, 'p1');
  h.q('#file-access-project').value = 'p2';
  h.q('#file-access-project').dispatchEvent(new h.dom.window.Event('change', { bubbles: true }));
  await settle();
  const before = h.api.calls.length;
  await h.render({ activeProjectId: 'p1' });
  assert.equal(h.q('#file-access-project').value, 'p2', 'the owner\'s choice wins over the active chat');
  assert.equal(h.api.calls.length, before, 'a repaint inside the cache window is not an IPC round trip');
  assert.equal(h.projectsCalls(), 1);
});

test('loading, empty, load-failed, read-only and no-project states', async () => {
  const loading = mount({ api: Object.assign(fakeApi(), { listFileAccessRules: () => new Promise(() => {}) }) });
  loading.render();
  await settle();
  assert.match(loading.q('.file-access-list').textContent, /Checking this project's file access/);

  fileAccess.resetFileAccessCache();
  const empty = mount();
  await empty.render();
  assert.match(empty.q('.file-access-list .settings-note').textContent, /No files or folders outside the project folder yet\. Jenny reads only inside D:\\Work\\tax\./);

  fileAccess.resetFileAccessCache();
  const failed = mount({ listFails: true });
  await failed.render();
  assert.match(failed.q('.file-access-list .settings-note').textContent, /File access rules could not be loaded/);

  fileAccess.resetFileAccessCache();
  const readOnly = mount({ readOnly: 'busy', rules: { p1: [rule('r1', 'a.txt')], p2: [] } });
  await readOnly.render();
  assert.match(readOnly.group().textContent, /File access rules are read-only right now/);
  assert.equal(readOnly.q('[data-action="file-access-add"]').disabled, true);
  assert.equal(readOnly.q('[data-action="file-access-remove"]').disabled, true);

  fileAccess.resetFileAccessCache();
  const none = mount({ projects: [PROJECTS[2]] });
  await none.render();
  assert.equal(none.q('#file-access-project').disabled, true);
  assert.equal(none.q('#file-access-project option').textContent, 'No project has a folder yet');
  assert.equal(none.q('[data-action="file-access-add"]').disabled, true);
  assert.match(none.q('#permissionsProjectRulesGroup').textContent, /A rule belongs to one project\. Create a project with a folder in Settings › Projects first\./);
  assert.equal(none.api.calls.length, 0, 'rules are not fetched without a project');
});

test('a rule row names the file, carries the full path as title and escapes untrusted text; needs_review reads its reason', async () => {
  const h = mount({ rules: { p1: [rule('r1', 'a<b>.txt'), rule('r2', 'old.pdf', { status: 'needs_review' }),
    rule('r3', 'moved.md', { status: 'folder_changed' })], p2: [] } });
  await h.render();
  const [ok, stale, moved] = [...h.group().querySelectorAll('.file-access-rule')];
  assert.equal(moved.hasAttribute('data-stale'), true);
  assert.match(moved.querySelector('.tools-approval-rule-detail').textContent, /folder changed since this was allowed\. Jenny does not read it/);
  assert.equal(ok.dataset.ruleId, 'r1');
  assert.equal(ok.getAttribute('title'), 'D:\\Docs\\a<b>.txt');
  assert.equal(ok.querySelector('.tools-approval-rule-label').textContent, 'Read this file only: a<b>.txt');
  assert.equal(ok.querySelector('.tools-approval-rule-detail').textContent, 'D:\\Docs\\a<b>.txt');
  assert.equal(ok.querySelector('b'), null, 'a file name is text, never markup');
  assert.equal(ok.querySelector('[data-action="file-access-remove"]').getAttribute('aria-label'), 'Remove: read a<b>.txt');
  assert.equal(stale.hasAttribute('data-stale'), true);
  assert.ok(stale.querySelector('.status-dot--warn'));
  assert.match(stale.textContent, /Needs review/);
  assert.match(stale.querySelector('.tools-approval-rule-detail').textContent, /No longer a plain file\. Jenny stops reading it/);
});

test('Add… opens a File…/Folder… menu under the button; Folder… picks a folder and the strip says so', async () => {
  const h = mount({ menuChoice: 1, pick: { ok: true, kind: 'folder', path: 'D:\\Reference', name: 'Reference' } });
  await h.render();
  const add = h.q('[data-action="file-access-add"]');
  assert.equal(add.textContent.trim(), 'Add…');
  assert.equal(add.getAttribute('aria-haspopup'), 'menu');
  h.click(add);
  await settle();
  assert.deepEqual(h.menus[0].items.map((item) => item.label), ['File…', 'Folder…']);
  assert.equal(h.menus[0].anchorEl, add);
  assert.equal(h.menus[0].restoreFocusTo, add);
  assert.equal(h.api.calls.find((c) => c[0] === 'pick')[1].kind, 'folder');
  assert.equal(h.q('.file-access-rule--pending .tools-approval-rule-label').textContent,
    'Read this folder and everything in it: Reference');
  const strip = h.q('.file-access-confirm');
  assert.equal(strip.getAttribute('aria-label'), 'Allow reading this folder?');
  assert.match(strip.textContent, /^Jenny can read this folder and everything in it in Tax returns 2026 chats, but not edit anything\./);
  h.click(strip.querySelector('[data-action="file-access-save"]'));
  await settle();
  assert.equal(h.api.calls.find((c) => c[0] === 'save')[1].kind, 'folder');
});

test('a menu left closed picks nothing; a whole drive is refused with a plain note', async () => {
  const closed = mount({ menuChoice: null });
  await closed.render();
  closed.click(closed.q('[data-action="file-access-add"]'));
  await settle();
  assert.equal(closed.api.calls.some((c) => c[0] === 'pick'), false);

  fileAccess.resetFileAccessCache();
  const drive = mount({ menuChoice: 1, pick: { ok: true, kind: 'folder', path: 'D:\\', name: 'D:\\' },
    saveResult: () => ({ ok: false, error: { code: 'too_broad', message: 'The folder cannot be allowed (too_broad).' } }) });
  await drive.render();
  drive.click(drive.q('[data-action="file-access-add"]'));
  await settle();
  drive.click(drive.q('[data-action="file-access-save"]'));
  await settle();
  assert.equal(drive.q('.file-access-note').textContent, 'Choose a narrower location outside protected profile and credential paths.');
});

test('a folder rule row reads as a folder, and as a plain folder when it needs review', async () => {
  const h = mount({ rules: { p1: [rule('r1', 'Reference', { kind: 'folder' }),
    rule('r2', 'Old', { kind: 'folder', status: 'needs_review' })], p2: [] } });
  await h.render();
  const [ok, stale] = [...h.group().querySelectorAll('.file-access-rule')];
  assert.equal(ok.querySelector('.tools-approval-rule-label').textContent, 'Read this folder and everything in it: Reference');
  assert.match(stale.querySelector('.tools-approval-rule-detail').textContent, /No longer a plain folder\./);
  h.click(ok.querySelector('[data-action="file-access-remove"]'));
  await settle();
  h.toasts[0].actions[0].onClick();
  await settle();
  assert.equal(h.api.calls.find((c) => c[0] === 'save')[1].kind, 'folder', 'Undo restores a folder rule as a folder');
});

test('Add with the picker cancelled changes nothing and returns focus to Add', async () => {
  const h = mount({ pick: { ok: false, cancelled: true } });
  await h.render();
  h.click(h.q('[data-action="file-access-add"]'));
  await settle();
  assert.equal(h.api.calls.filter((c) => c[0] === 'pick')[0][1].kind, 'file');
  assert.equal(h.q('.file-access-rule--pending'), null);
  assert.equal(h.q('.file-access-confirm'), null);
  assert.equal(h.active(), h.q('[data-action="file-access-add"]'));
});

test('Add shows a pending row and the confirm strip naming the project; Allow saves with the revision and focuses the new Remove', async () => {
  const h = mount();
  await h.render();
  h.click(h.q('[data-action="file-access-add"]'));
  await settle();
  const pending = h.q('.file-access-rule--pending');
  assert.equal(pending.querySelector('.tools-approval-rule-label').textContent, 'Read this file only: tax <1>.pdf');
  const strip = h.q('.projects-confirm.file-access-confirm');
  assert.equal(strip.getAttribute('role'), 'group');
  assert.equal(strip.getAttribute('aria-label'), 'Allow reading this file?');
  assert.match(strip.textContent, /^Jenny can read this one file in Tax returns 2026 chats\. Not its folder, and no editing\./);
  assert.match(strip.textContent, /it cannot take back earlier replies\./);
  assert.equal(h.api.calls.some((c) => c[0] === 'save'), false, 'nothing is saved before Allow reading');
  h.click(strip.querySelector('[data-action="file-access-save"]'));
  await settle();
  assert.deepEqual(h.api.calls.find((c) => c[0] === 'save')[1], { projectId: 'p1', path: 'D:\\Docs\\tax <1>.pdf', kind: 'file', expectedRevision: 7 });
  assert.equal(h.q('.file-access-confirm'), null);
  assert.equal(h.q('.file-access-rule--pending'), null);
  const saved = h.q('.file-access-rule[data-rule-id="r1"]');
  assert.ok(saved, 'the new rule is a row');
  assert.equal(h.active(), saved.querySelector('[data-action="file-access-remove"]'));
});

test('Cancel and Escape drop the pending row and return focus to Add', async () => {
  const h = mount();
  await h.render();
  for (const how of ['cancel', 'escape']) {
    h.click(h.q('[data-action="file-access-add"]'));
    await settle();
    assert.ok(h.q('.file-access-confirm'), `${how}: the strip is open`);
    if (how === 'cancel') h.click(h.q('[data-action="file-access-cancel"]'));
    else h.keydown(h.q('.file-access-confirm [data-action="file-access-cancel"]'), 'Escape');
    await settle();
    assert.equal(h.q('.file-access-confirm'), null, how);
    assert.equal(h.q('.file-access-rule--pending'), null, how);
    assert.equal(h.active(), h.q('[data-action="file-access-add"]'), how);
  }
  assert.equal(h.api.calls.some((c) => c[0] === 'save'), false);
});

test('already_allowed drops the pending row and says so; the existing row stays', async () => {
  const existing = rule('r9', 'tax.pdf');
  const h = mount({ rules: { p1: [existing], p2: [] }, saveResult: () => ({ ok: false, error: { code: 'already_allowed', message: 'x' }, rule: existing }) });
  await h.render();
  h.click(h.q('[data-action="file-access-add"]'));
  await settle();
  h.click(h.q('[data-action="file-access-save"]'));
  await settle();
  assert.equal(h.q('.file-access-rule--pending'), null);
  assert.equal(h.q('.file-access-confirm'), null);
  assert.equal(h.group().querySelectorAll('.file-access-rule').length, 1);
  assert.match(h.group().textContent, /Already allowed\./);
});

test('stale_revision refetches the list and says the list changed, keeping the strip for a retry', async () => {
  let first = true;
  const h = mount({ saveResult: (args, store) => {
    if (first) { first = false; store.revision = 12; store.rules.p1.push(rule('r5', 'other.txt')); return { ok: false, error: { code: 'stale_revision', message: 'old' } }; }
    return { ok: true, revision: 13, rule: rule('r6', 'tax <1>.pdf') };
  } });
  await h.render();
  h.click(h.q('[data-action="file-access-add"]'));
  await settle();
  h.click(h.q('[data-action="file-access-save"]'));
  await settle();
  assert.ok(h.q('.file-access-rule[data-rule-id="r5"]'), 'the list was refetched and repainted');
  assert.match(h.group().textContent, /The list changed\. Try again\./);
  assert.ok(h.q('.file-access-confirm'), 'the strip stays so the owner can try again');
  h.click(h.q('[data-action="file-access-save"]'));
  await settle();
  assert.equal(h.api.calls.filter((c) => c[0] === 'save')[1][1].expectedRevision, 12, 'the retry carries the refetched revision');
});

test('another save error keeps the strip and shows the message under it', async () => {
  const h = mount({ saveResult: () => ({ ok: false, error: { code: 'inside_project', message: 'That file is inside the project.' } }) });
  await h.render();
  h.click(h.q('[data-action="file-access-add"]'));
  await settle();
  h.click(h.q('[data-action="file-access-save"]'));
  await settle();
  assert.ok(h.q('.file-access-confirm'));
  assert.match(h.group().textContent, /Couldn't save: That file is inside the project\./);
});

test('Remove acts at once, raises an Undo toast and moves focus; Undo saves the same path again', async () => {
  const h = mount({ rules: { p1: [rule('r1', 'a.txt'), rule('r2', 'b.txt')], p2: [] } });
  await h.render();
  h.click(h.q('[data-rule-id="r1"] [data-action="file-access-remove"]'));
  await settle();
  assert.deepEqual(h.api.calls.find((c) => c[0] === 'remove')[1], { id: 'r1', expectedRevision: 7 });
  assert.equal(h.q('[data-rule-id="r1"]'), null);
  assert.equal(h.active(), h.q('[data-rule-id="r2"] [data-action="file-access-remove"]'), 'focus moves to the next row');
  assert.equal(h.toasts.length, 1);
  assert.equal(h.toasts[0].message, 'Removed. Jenny can no longer read a.txt. What she already read stays in earlier replies.');
  assert.equal(h.toasts[0].tone, 'info');
  assert.equal(h.toasts[0].actions.length, 1);
  assert.equal(h.toasts[0].actions[0].label, 'Undo');
  assert.equal(h.toasts[0].actions[0].kind, 'primary');
  h.toasts[0].actions[0].onClick();
  await settle();
  const saved = h.api.calls.find((c) => c[0] === 'save')[1];
  assert.deepEqual(saved, { projectId: 'p1', path: 'D:\\Docs\\a.txt', kind: 'file', expectedRevision: 8 });
  assert.ok(h.group().textContent.includes('a.txt'), 'the row comes back');
  h.toasts[0].actions[0].onClick();
  await settle();
  assert.equal(h.api.calls.filter((c) => c[0] === 'save').length, 1, 'Undo runs once');
});

test('Undo after a project switch restores in its own project with its revision, and a refusal is said in a toast (JB-541)', async () => {
  const undoFromOtherProject = async (options) => {
    const h = mount({ rules: { p1: [rule('r1', 'a.txt')], p2: [] }, ...options });
    await h.render();
    h.click(h.q('[data-action="file-access-remove"]'));
    await settle();
    h.q('#file-access-project').value = 'p2';
    h.q('#file-access-project').dispatchEvent(new h.dom.window.Event('change', { bubbles: true }));
    await settle();
    h.api.store.revision = 20; // changed elsewhere since p2 was read
    h.toasts[0].actions[0].onClick();
    await settle();
    return h;
  };
  const h = await undoFromOtherProject();
  assert.deepEqual(h.api.calls.find((c) => c[0] === 'save')[1], { projectId: 'p1', path: 'D:\\Docs\\a.txt', kind: 'file', expectedRevision: 20 });

  fileAccess.resetFileAccessCache();
  const failing = await undoFromOtherProject({ saveResult: () => ({ ok: false, error: { code: 'x', message: 'That file is gone.' } }) });
  assert.match(failing.toasts[1].message, /That file is gone\./);
  assert.doesNotMatch(failing.group().textContent, /That file is gone/);
});

test('removing the last rule moves focus to Add; a failed remove leaves the row and says why', async () => {
  const h = mount({ rules: { p1: [rule('r1', 'a.txt')], p2: [] } });
  await h.render();
  h.click(h.q('[data-action="file-access-remove"]'));
  await settle();
  assert.equal(h.active(), h.q('[data-action="file-access-add"]'));
  assert.match(h.group().textContent, /No files or folders outside the project folder yet/);

  fileAccess.resetFileAccessCache();
  const failing = mount({ rules: { p1: [rule('r1', 'a.txt')], p2: [] }, removeResult: () => ({ ok: false, error: { code: 'read_only', message: 'Not now.' } }) });
  await failing.render();
  failing.click(failing.q('[data-action="file-access-remove"]'));
  await settle();
  assert.ok(failing.q('[data-rule-id="r1"]'));
  assert.equal(failing.toasts.length, 0);
  assert.match(failing.group().textContent, /Couldn't remove: Not now\./);
});

test('changing the project fetches that project\'s rules and drops a pending add', async () => {
  const h = mount({ rules: { p1: [rule('r1', 'a.txt')], p2: [rule('r2', 'garden.txt')] } });
  await h.render();
  h.click(h.q('[data-action="file-access-add"]'));
  await settle();
  assert.ok(h.q('.file-access-confirm'));
  h.q('#file-access-project').focus();
  h.q('#file-access-project').value = 'p2';
  h.q('#file-access-project').dispatchEvent(new h.dom.window.Event('change', { bubbles: true }));
  await settle();
  assert.deepEqual(h.api.calls.filter((c) => c[0] === 'list').map((c) => c[1].projectId), ['p1', 'p2']);
  assert.equal(h.q('.file-access-confirm'), null);
  assert.ok(h.q('[data-rule-id="r2"]'));
  assert.equal(h.q('[data-rule-id="r1"]'), null);
  assert.equal(h.active(), h.q('#file-access-project'), 'the select keeps focus through the repaints');
});

test('the group is created once and its listener is attached once across renders', async () => {
  const h = mount({ rules: { p1: [rule('r1', 'a.txt')], p2: [] } });
  await h.render();
  await h.render({ activeProjectId: 'p1' });
  assert.equal(h.doc.querySelectorAll('#permissionsFileAccessGroup').length, 1);
  h.click(h.q('[data-action="file-access-remove"]'));
  await settle();
  assert.equal(h.api.calls.filter((c) => c[0] === 'remove').length, 1, 'one click is one remove');
});

// The chat side: a refused read of a file outside the project offers Manage file access.
test('a refused outside read offers Manage file access; other failures do not', async () => {
  const toolCallUtils = require('../renderer/chat/tool-call-utils');
  const { createTurnRowToolRenderUtils } = require('../renderer/chat/renderer-turn-row-tool-render-utils');
  const { createShellRuntimeController } = require('../renderer/shell/renderer-shell-runtime-utils.js');
  const renderer = createTurnRowToolRenderUtils({ escapeHtml, toolCallUtils });
  const rowFor = (toolName, errorCode, outputText) => renderer.buildToolCallRowMarkup({
    row_id: 'row-1', turn_id: 'turn-1', tool_call_id: 'call-1',
    payload: { tool_call_id: 'call-1', tool_name: toolName, state: 'completed', input: { path: 'D:\\Reference\\guide.md' } },
  }, [], { pairedToolResultRow: { primary_message_id: 'result-1', payload: {
    tool_call_id: 'call-1', tool_name: toolName, output_text: outputText, result_is_error: true, is_error: true, error_code: errorCode,
  } } });
  const refusal = "Tool 'read_file' failed: Outside the project folder.\nThis path is outside the project's folder.";
  const linkIn = (markup) => {
    const dom = new JSDOM(`<!doctype html><body>${markup}</body>`);
    const link = dom.window.document.querySelector('[data-inv-error-action="open_file_access_settings"]');
    const result = link ? { text: link.textContent, inToggle: Boolean(link.closest('.tool-call-row-toggle')),
      summary: dom.window.document.querySelector('.tool-call-row-toggle').textContent } : null;
    dom.window.close();
    return result;
  };
  const shown = linkIn(rowFor('read_file', 'CMP-TOOL-0054', refusal));
  assert.equal(shown.text, 'Manage file access');
  assert.equal(shown.inToggle, false);
  assert.match(shown.summary, /Outside the project folder/);
  assert.equal(linkIn(rowFor('read_file', 'CMP-TOOL-0003', 'resolved path escapes tools workspace root')), null);
  assert.equal(linkIn(rowFor('write_file', 'CMP-TOOL-0054', refusal)), null);
  // Checkpoint 2: a refused listing or search outside the project offers it too.
  for (const toolName of ['list_dir', 'glob_files', 'grep_search']) {
    assert.equal(linkIn(rowFor(toolName, 'CMP-TOOL-0054', refusal))?.text, 'Manage file access', toolName);
  }

  const opened = [];
  const dom = new JSDOM('<!doctype html>');
  const controller = createShellRuntimeController({
    state: { ui: {}, sessions: [] }, windowRef: dom.window,
    callbacks: { openSettingsSection: (...args) => opened.push(args) },
  });
  await controller.handleErrorRecoveryAction({ action: 'open_file_access_settings' });
  assert.deepEqual(opened, [['permissions', { source: 'file_access_tool_row', focusId: 'permissionsFileAccessGroup' }]]);
  dom.window.close();
});

// --- leave out (row 252) ------------------------------------------------------

const except = (id, name, over = {}) => ({ id, kind: 'folder', path: `D:\\Reference\\${name}`, name, status: 'ok', ...over });
const folderRule = (exclusions = []) => rule('r1', 'Reference', { kind: 'folder', path: 'D:\\Reference', exclusions });

function leaveOutApi(options = {}) {
  const api = fakeApi({ rules: { p1: [folderRule(options.exclusions), rule('r2', 'a.txt')], p2: [] },
    pick: options.pick || { ok: true, path: 'D:\\Reference\\<img src=x>', name: '<img src=x>' }, removeResult: options.removeResult });
  const find = (id) => Object.values(api.store.rules).flat().find((entry) => entry.id === id);
  api.saveFileAccessExclusion = async (args) => {
    api.calls.push(['leaveOut', args]);
    if (options.saveError) return { ok: false, error: { code: options.saveError, message: 'x' } };
    api.store.revision += 1;
    const target = find(args.ruleId);
    target.exclusions = [...target.exclusions, except(`e${api.store.revision}`, args.path.split('\\').pop(), { kind: args.kind, path: args.path })];
    return { ok: true, revision: api.store.revision, rule: { ...target } };
  };
  api.removeFileAccessExclusion = async (args) => {
    api.calls.push(['takeBack', args]);
    api.store.revision += 1;
    const target = find(args.ruleId);
    const exclusion = target.exclusions.find((entry) => entry.id === args.id);
    target.exclusions = target.exclusions.filter((entry) => entry.id !== args.id);
    return { ok: true, revision: api.store.revision, exclusion };
  };
  return api;
}

const leaveOut = (h) => h.q('[data-rule-id="r1"] [data-action="file-access-leave-out"]');

test('Leave out… is on folder rows only; the confirm names the real folder and project, and saving lists it as text', async () => {
  let release;
  const api = leaveOutApi();
  const answer = api.pickFileAccessTarget.bind(api);
  api.pickFileAccessTarget = (args) => new Promise((resolve) => { release = () => resolve(answer(args)); });
  const h = mount({ api, menuChoice: 1 });
  await h.render();
  assert.equal(h.q('[data-rule-id="r2"] [data-action="file-access-leave-out"]'), null);
  h.click(leaveOut(h));
  await settle();
  assert.deepEqual(h.menus[0].items.map((item) => item.label), ['File…', 'Folder…']);
  assert.equal(leaveOut(h).disabled, true, 'disabled while the picker is open');
  release();
  await settle();
  assert.deepEqual(api.calls.find((c) => c[0] === 'pick')[1], { projectId: 'p1', kind: 'folder', ruleId: 'r1' });
  assert.equal(leaveOut(h).disabled, true, 'disabled while the confirm is open');
  assert.equal(h.q('.file-access-confirm p').textContent, 'Jenny will not open, list or search <img src=x> in Tax returns 2026 chats, even though Reference is allowed. It does not cover commands Jenny runs or MCP servers, which have their own access. Earlier replies stay as they are.');
  assert.equal(h.group().querySelector('img'), null);
  h.click(h.q('[data-action="file-access-save"]'));
  await settle();
  assert.deepEqual(api.calls.find((c) => c[0] === 'leaveOut')[1], { projectId: 'p1', ruleId: 'r1', kind: 'folder', path: 'D:\\Reference\\<img src=x>', expectedRevision: 7 });
  const row = h.q('.file-access-except-text');
  assert.equal(row.textContent, 'Except folder <img src=x>');
  assert.equal(row.getAttribute('title'), 'D:\\Reference\\<img src=x>');
  assert.equal(h.q('img'), null);
  assert.equal(h.active(), leaveOut(h));
});

test('Cancel returns focus to Leave out…; a pick outside the folder or already left out is said plainly', async () => {
  const cancel = mount({ api: leaveOutApi() });
  await cancel.render();
  cancel.click(leaveOut(cancel));
  await settle();
  cancel.keydown(cancel.q('[data-action="file-access-cancel"]'), 'Escape');
  assert.equal(cancel.q('.file-access-confirm'), null);
  assert.equal(cancel.active(), leaveOut(cancel));
  for (const [saveError, text] of [['not_in_folder', /is not inside this folder/], ['already_left_out', /Already left out\./]]) {
    fileAccess.resetFileAccessCache();
    const h = mount({ api: leaveOutApi({ saveError }) });
    await h.render();
    h.click(leaveOut(h));
    await settle();
    h.click(h.q('[data-action="file-access-save"]'));
    await settle();
    assert.match(h.group().textContent, text);
  }
});

test('a missing exclusion warns; Remove is at once, focuses Add, and Undo leaves it out again', async () => {
  const api = leaveOutApi({ exclusions: [except('e1', 'payslips', { status: 'missing' })] });
  const h = mount({ api });
  await h.render();
  const item = h.q('.file-access-except');
  assert.ok(item.querySelector('.status-dot--warn'));
  assert.match(item.textContent, /Not found\. If you moved it, leave it out again\./);
  h.click(item.querySelector('[data-action="file-access-exclusion-remove"]'));
  await settle();
  assert.deepEqual(api.calls.find((c) => c[0] === 'takeBack')[1], { ruleId: 'r1', id: 'e1', expectedRevision: 7 });
  assert.equal(h.q('.file-access-except'), null);
  assert.equal(h.active(), h.q('[data-action="file-access-add"]'));
  h.toasts[0].actions[0].onClick();
  await settle();
  assert.deepEqual(api.calls.find((c) => c[0] === 'leaveOut')[1], { projectId: 'p1', ruleId: 'r1', kind: 'folder', path: 'D:\\Reference\\payslips', expectedRevision: 8 });
  assert.ok(h.q('.file-access-except'));
});

test('removing a folder with something left out says Undo brings both back', async () => {
  const h = mount({ api: leaveOutApi({ exclusions: [except('e1', 'payslips')] }) });
  await h.render();
  h.click(h.q('[data-rule-id="r1"] [data-action="file-access-remove"]'));
  await settle();
  assert.equal(h.toasts[0].message, 'Removed. Jenny can no longer read Reference. What she already read stays in earlier replies. Undo brings back the folder and what you left out.');
});

test('a list answer for a project no longer selected is dropped', async () => {
  const api = fakeApi({ rules: { p1: [rule('r1', 'a.txt')], p2: [rule('r2', 'garden.txt')] } });
  const list = api.listFileAccessRules.bind(api);
  let release;
  api.listFileAccessRules = (args) => (args.projectId === 'p1' ? new Promise((resolve) => { release = () => resolve(list(args)); }) : list(args));
  const h = mount({ api });
  void h.render();
  await settle();
  h.q('#file-access-project').value = 'p2';
  h.q('#file-access-project').dispatchEvent(new h.dom.window.Event('change', { bubbles: true }));
  await settle();
  release();
  await settle();
  assert.ok(h.q('[data-rule-id="r2"]'));
  assert.equal(h.q('[data-rule-id="r1"]'), null);
});
