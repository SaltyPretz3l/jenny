'use strict';

// Projects on the phone (row 277, G12): the list, a project's sheet and the folder chooser.
// new-test-file: a new screen with its own fake transport; no earlier test file covers it.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { jt } = require('../../renderer/remote/remote-i18n');
const { createProjectsView } = require('../../renderer/remote/views/projects-view');

const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const refusal = (reason, detail) => Object.assign(new Error(reason), { reason, detail });
const refuse = (reason, detail) => () => { throw refusal(reason, detail); };

const project = (over) => ({
  project_id: 'p1', name: 'Garden', general: false, path: 'C:\\Users\\ann\\Code\\garden', folder_exists: true, open_on_pc: false, root_revision: 3, ...over,
});
const GENERAL = project({ project_id: 'project_general', name: 'General', general: true, path: '', folder_exists: null, root_revision: 0 });

const folder = (name, path, home = false) => ({ name, path, home });
const DISK = {
  '': { path: '', parent: null, can_use: false, truncated: false, folders: [folder('ann', 'C:\\Users\\ann', true), folder('C:\\', 'C:\\')] },
  'C:\\Users\\ann': { path: 'C:\\Users\\ann', parent: 'C:\\Users', can_use: false, truncated: false, folders: [folder('Code', 'C:\\Users\\ann\\Code'), folder('Music', 'C:\\Users\\ann\\Music')] },
  'C:\\Users\\ann\\Code': { path: 'C:\\Users\\ann\\Code', parent: 'C:\\Users\\ann', can_use: true, truncated: true, folders: [folder('<b>x</b>', 'C:\\Users\\ann\\Code\\x')] },
  'C:\\': { path: 'C:\\', parent: '', can_use: false, truncated: false, folders: [] },
};

async function open(t, { projects = [GENERAL, project()], readOnly = false, handlers = {} } = {}) {
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div class="rp-shell"><div id="host"></div></div></div></body>', { pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const calls = [];
  const listed = { projects, read_only: readOnly };
  const transport = {
    async command(operation, params) {
      calls.push({ operation, params });
      if (handlers[operation]) return handlers[operation](params, listed);
      if (operation === 'projects.list') return JSON.parse(JSON.stringify(listed));
      if (operation === 'folders.list') return DISK[params.path || ''];
      return {};
    },
  };
  const view = createProjectsView({ transport, nav: {}, jt, state: {} });
  view.mount(doc.getElementById('host'));
  t.after(() => view.unmount());
  await settle();
  const q = (selector) => doc.querySelector(selector);
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const key = (name) => all('[data-key]').find((node) => node.getAttribute('data-key') === name);
  const tap = async (name) => {
    const node = key(name);
    assert.ok(node, `a control ${name}`);
    node.click();
    await settle();
  };
  const sheet = () => q('[data-role="sheet"]');
  const toast = () => q('[data-role="toast"]')?.textContent;
  const sent = (operation) => calls.filter((call) => call.operation === operation).map((call) => call.params);
  const type = (value) => {
    const input = sheet().querySelector('.inv-text-field-control');
    input.value = value;
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    return input;
  };
  return { doc, dom, q, all, key, tap, sheet, toast, sent, type, listed };
}

const rowWords = (row) => [row.querySelector('.rp-set__t').textContent, row.querySelector('.rp-set__v')?.textContent || ''];

test('each project is a row with its folder’s last name, General is “No project” and opens nothing, names stay text', async (t) => {
  const page = await open(t, {
    projects: [GENERAL, project(), project({ project_id: 'p2', name: '<img src=x onerror=1>', path: '', folder_exists: null }),
      project({ project_id: 'p3', name: 'Old', path: '/home/ann/old/', folder_exists: false })],
  });
  assert.deepEqual(page.all('.rp-set').map(rowWords), [
    ['No project', ''], ['Garden', 'garden'], ['<img src=x onerror=1>', 'No folder'], ['Old', 'Folder is missing'], ['New project', ''],
  ]);
  assert.equal(page.q('.rp-set').tagName, 'DIV');
  assert.equal(page.q('.rp-set img'), null);
  assert.equal(page.sheet(), null);
  assert.deepEqual(page.sent('projects.list'), [{}]);
});

test('read only: every row is greyed and one hint says why', async (t) => {
  const page = await open(t, { readOnly: true });
  const rows = page.all('button.rp-set');
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.disabled));
  assert.deepEqual(page.all('.rp-hint').map((hint) => hint.textContent), ['Projects cannot be changed right now.']);
});

test('a project’s sheet shows the full path; open on the PC greys Change folder and Delete with the reason', async (t) => {
  const page = await open(t, { projects: [project({ open_on_pc: true }), project({ project_id: 'p2', name: 'Bare', path: '', folder_exists: null })] });
  await page.tap('project:p1');
  assert.equal(page.sheet().querySelector('h2').textContent, 'Garden');
  assert.equal(page.sheet().querySelector('.rp-path').textContent, 'C:\\Users\\ann\\Code\\garden');
  assert.deepEqual(['rename', 'folder', 'delete'].map((name) => [rowWords(page.key(name))[0], page.key(name).disabled]), [
    ['Rename', false], ['Change folder', true], ['Delete', true],
  ]);
  assert.match(page.sheet().textContent, /Your PC has this project open\. Change it there\./);
  page.q('[data-action="sheet-close"]').click();
  await page.tap('project:p2');
  assert.equal(page.sheet().querySelector('.rp-path'), null);
  assert.deepEqual([rowWords(page.key('folder'))[0], page.key('folder').disabled, page.key('delete').disabled], ['Choose a folder', false, false]);
  assert.doesNotMatch(page.sheet().textContent, /Your PC has this project open/);
});

test('Rename sends once, keeps the sheet and its text on a refusal, and closes after success', async (t) => {
  let answer = refuse('invalid_request', 'invalid_name');
  const page = await open(t, { handlers: { 'projects.rename': (params) => answer(params) } });
  await page.tap('project:p1');
  await page.tap('rename');
  const save = page.key('save');
  assert.equal(page.all('[data-role="sheet"]').length, 1);
  assert.equal(save.disabled, true, 'nothing has changed yet');
  page.type('   ');
  assert.equal(save.disabled, true);
  const input = page.type(' Allotment ');
  assert.equal(input.getAttribute('maxlength'), '80');
  await page.tap('save');
  assert.deepEqual(page.sent('projects.rename'), [{ project_id: 'p1', name: 'Allotment' }]);
  assert.equal(page.sheet().querySelector('[role="status"]').textContent, 'That name cannot be used.');
  assert.equal(input.value, ' Allotment ');

  let done;
  answer = () => new Promise((resolve) => { done = resolve; });
  save.click();
  save.click();
  input.dispatchEvent(new page.dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  assert.equal(page.sent('projects.rename').length, 2);
  assert.equal(page.sheet().querySelector('[role="status"]').textContent, '');
  page.listed.projects[1].name = 'Allotment';
  done({ project: project({ name: 'Allotment' }) });
  await settle();
  assert.equal(page.sheet(), null);
  assert.equal(rowWords(page.key('project:p1'))[0], 'Allotment');
});

test('Delete asks first, says why it is refused, and Keep it sends nothing', async (t) => {
  let answer = refuse('session_busy', 'project_busy');
  const page = await open(t, { handlers: { 'projects.delete': () => answer() } });
  await page.tap('project:p1');
  await page.tap('delete');
  assert.equal(page.sheet().querySelector('h2').textContent, 'Delete Garden?');
  assert.match(page.sheet().textContent, /Its chats move to No project\. The folder and its files stay on your PC\./);
  await page.tap('keep');
  assert.equal(page.sheet(), null);
  assert.deepEqual(page.sent('projects.delete'), []);

  await page.tap('project:p1');
  await page.tap('delete');
  await page.tap('confirm-delete');
  assert.equal(page.sheet().querySelector('[role="status"]').textContent, 'Jenny is working in one of its chats.');
  answer = () => { page.listed.projects.splice(1, 1); return { deleted: true }; };
  const remove = page.key('confirm-delete');
  remove.click();
  remove.click();
  await settle();
  assert.deepEqual(page.sent('projects.delete'), [{ project_id: 'p1' }, { project_id: 'p1' }]);
  assert.equal(page.sheet(), null);
  assert.equal(page.key('project:p1'), undefined);
});

test('a new project without a folder: a name, Save once, then a toast', async (t) => {
  let done;
  let answer = refuse('invalid_request', 'too_many_projects');
  const page = await open(t, { handlers: { 'projects.create': () => answer() } });
  await page.tap('new-project');
  assert.match(page.key('new-folder').textContent, /Use a folder on your PC.*Jenny can read and change the files in it, and your phones can read them\./);
  await page.tap('new-name');
  const save = page.key('save');
  assert.equal(save.disabled, true);
  page.type('Taxes');
  await page.tap('save');
  assert.equal(page.sheet().querySelector('[role="status"]').textContent, 'There are too many projects. Delete one first.');
  assert.equal(page.sheet().querySelector('.inv-text-field-control').value, 'Taxes');
  answer = () => new Promise((resolve) => { done = resolve; });
  save.click();
  save.click();
  await settle();
  assert.deepEqual(page.sent('projects.create'), [{ name: 'Taxes' }, { name: 'Taxes' }]);
  done({ project: project({ project_id: 'p9', name: 'Taxes', path: '' }), created: true });
  await settle();
  assert.equal(page.sheet(), null);
  assert.equal(page.toast(), 'Project Taxes is ready.');
});

test('the folder chooser walks in and up, greys what cannot be used, and makes a project of a folder', async (t) => {
  let done;
  let answer = refuse('invalid_request', 'folder_taken');
  const page = await open(t, { handlers: { 'projects.create': () => answer() } });
  await page.tap('new-project');
  await page.tap('new-folder');
  const names = () => page.all('[data-role="sheet"] .rp-card .rp-set__t').map((node) => node.textContent);
  const use = () => page.key('use');
  const words = () => page.sheet().textContent;
  const reason = () => page.all('.rp-picker__foot p').find((node) => node.textContent === 'Pick a folder inside this one.');
  assert.equal(page.all('[data-role="sheet"]').length, 1);
  assert.deepEqual(names(), ['Home folder', 'C:\\']);
  assert.equal(use().textContent, 'Use this folder');
  assert.equal(use().disabled, true);
  assert.equal(reason().hidden, false);
  assert.doesNotMatch(words(), /Only the first folders are shown\./);

  page.sheet().scrollTop = 120;
  await page.tap('folder:C:\\Users\\ann');
  assert.deepEqual(names(), ['Up', 'Code', 'Music']);
  assert.equal(page.sheet().scrollTop, 0, 'a new folder starts at its top');
  await page.tap('folder:C:\\Users\\ann\\Code');
  assert.deepEqual(names(), ['Up', '<b>x</b>']);
  assert.equal(page.sheet().querySelector('b'), null);
  assert.equal(page.sheet().querySelector('.rp-path').textContent, 'C:\\Users\\ann\\Code');
  assert.equal(use().disabled, false);
  assert.equal(reason().hidden, true);
  assert.match(words(), /Only the first folders are shown\./);

  await page.tap('up');
  assert.deepEqual(names(), ['Up', 'Code', 'Music']);
  assert.deepEqual(page.sent('folders.list'), [{}, { path: 'C:\\Users\\ann' }, { path: 'C:\\Users\\ann\\Code' }, { path: 'C:\\Users\\ann' }]);
  await page.tap('folder:C:\\Users\\ann\\Code');
  await page.tap('use');
  assert.equal(page.sheet().querySelector('[role="status"]').textContent, 'Another project already has that folder.');
  assert.deepEqual(names(), ['Up', '<b>x</b>']);

  answer = () => new Promise((resolve) => { done = resolve; });
  const button = use();
  button.click();
  button.click();
  await settle();
  assert.deepEqual(page.sent('projects.create'), [{ path: 'C:\\Users\\ann\\Code' }, { path: 'C:\\Users\\ann\\Code' }]);
  done({ project: project({ name: 'Code' }), created: false });
  await settle();
  assert.equal(page.sheet(), null);
  assert.equal(page.toast(), 'That folder already has the project Code.');
});

test('from a drive, Up asks for the first list again, which has no Up', async (t) => {
  const page = await open(t);
  await page.tap('new-project');
  await page.tap('new-folder');
  await page.tap('folder:C:\\');
  await page.tap('up');
  assert.deepEqual(page.sent('folders.list'), [{}, { path: 'C:\\' }, {}]);
  assert.equal(page.key('up'), undefined);
});

test('a refused folder stays where you were and says why; a slow older answer never replaces a newer one', async (t) => {
  const waiting = [];
  let answer = (params) => DISK[params.path || ''];
  const page = await open(t, { handlers: { 'folders.list': (params) => answer(params) } });
  await page.tap('new-project');
  await page.tap('new-folder');
  await page.tap('folder:C:\\Users\\ann');
  const status = () => page.sheet().querySelector('[role="status"]').textContent;
  const cases = [
    ['folder_not_allowed', 'Jenny cannot use that folder.'],
    ['folder_is_link', 'That is a shortcut to another place.'],
    ['folder_unavailable', 'That folder cannot be opened right now.'],
  ];
  for (const [detail, words] of cases) {
    answer = refuse('invalid_request', detail);
    await page.tap('folder:C:\\Users\\ann\\Music');
    assert.equal(status(), words, detail);
    assert.equal(page.sheet().querySelector('.rp-path').textContent, 'C:\\Users\\ann');
    assert.ok(page.key('folder:C:\\Users\\ann\\Code'));
  }

  answer = () => new Promise((resolve, reject) => { waiting.push({ resolve, reject }); });
  await page.tap('folder:C:\\Users\\ann\\Code');
  await page.tap('up');
  assert.equal(status(), '');
  waiting[1].resolve(DISK['']);
  await settle();
  waiting[0].resolve(DISK['C:\\Users\\ann\\Code']);
  await settle();
  assert.ok(page.key('folder:C:\\'));
  assert.equal(page.key('up'), undefined);
});

test('a chooser that cannot read at first offers Try again', async (t) => {
  let answer = refuse('network');
  const page = await open(t, { handlers: { 'folders.list': () => answer() } });
  await page.tap('new-project');
  await page.tap('new-folder');
  assert.match(page.sheet().textContent, /Could not reach your PC\./);
  assert.equal(page.key('use').disabled, true);
  answer = () => DISK[''];
  await page.tap('retry-folders');
  assert.ok(page.key('folder:C:\\'));
  assert.equal(page.key('retry-folders'), undefined);
  assert.equal(page.sheet().querySelector('[role="status"]').textContent, '');
});

test('Change folder carries the revision the PC last gave, and reads again after a refusal', async (t) => {
  let answer = (_params, listed) => { listed.projects[1].root_revision = 4; throw refusal('stale_approval', 'revision'); };
  const page = await open(t, { handlers: { 'projects.set_folder': (params, listed) => answer(params, listed) } });
  await page.tap('project:p1');
  await page.tap('folder');
  await page.tap('folder:C:\\Users\\ann');
  await page.tap('folder:C:\\Users\\ann\\Code');
  await page.tap('use');
  assert.equal(page.sheet().querySelector('[role="status"]').textContent, 'It changed since you opened it. Look again and try once more.');
  answer = refuse('invalid_request', 'project_open_on_pc');
  await page.tap('use');
  assert.equal(page.sheet().querySelector('[role="status"]').textContent, 'Your PC has this project open. Change it there.');
  answer = () => ({ project: project({ path: 'C:\\Users\\ann\\Code', root_revision: 5 }) });
  await page.tap('use');
  assert.deepEqual(page.sent('projects.set_folder'), [3, 4, 4].map((revision) => ({
    project_id: 'p1', path: 'C:\\Users\\ann\\Code', expected_root_revision: revision,
  })));
  assert.equal(page.sheet(), null);
  assert.equal(page.toast(), undefined);
});
