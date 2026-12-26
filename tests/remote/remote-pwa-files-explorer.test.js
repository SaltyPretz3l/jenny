'use strict';

// The phone's file explorer with Full control (row 277, Wave 4): a project's files, Git and Terminal, marks, search
// inside files, adding and sending files, and what can be done with one item.
// new-test-file: remote-pwa-files.test.js holds what a phone without Full control sees and would pass 600 lines.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createRemoteState } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createFilesView } = require('../../renderer/remote/views/files-view');
const { createProjectFilesView } = require('../../renderer/remote/views/project-files-view');
const { openItemActions } = require('../../renderer/remote/views/files-actions');

const HOSTILE = '<img src=x onerror=alert(1)>';
const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const refusal = (reason, detail) => Object.assign(new Error(detail || reason), { reason, detail });
const refuse = (reason, detail) => () => { throw refusal(reason, detail); };

const FOLDERS = {
  '': [{ name: 'src', kind: 'dir' }, { name: 'docs', kind: 'dir' }, { name: '.env', kind: 'file', private: true }, { name: 'shortcut', kind: 'link' }, { name: 'notes.txt', kind: 'file' }, { name: 'logo.png', kind: 'file' }],
  src: [{ name: 'math.js', kind: 'file' }],
  docs: [],
};
const CHANGED = {
  files: [{ path: 'src/math.js', change: 'modified', in_chat: true }, { path: 'notes.txt', change: 'untracked', in_chat: false }],
  truncated: false,
};
const GIT = {
  available: true, branch: 'main', files: [{ path: 'src/math.js', state: 'modified' }, { path: 'notes.txt', state: 'untracked' }, { path: 'x', state: 'deleted' }],
};
const DEFAULTS = {
  'files.changes': () => CHANGED,
  'git.status': () => GIT,
  'files.list': ({ path = '' }) => ({ path, entries: FOLDERS[path] || [], truncated: false }),
};

function page(t, { full = true, on = true, answers = {}, upload } = {}) {
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div class="rp-shell"><div id="host"></div></div></div></body>', { pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  state.set({ bootstrap: { projects: [], capabilities: { files: on } }, full: { state: full ? 'on' : 'off' } });
  const calls = [];
  const opened = [];
  const headers = [];
  const uploads = [];
  const waiting = [];
  const env = { setTimer: (fn) => waiting.push(fn), clearTimer: (id) => { waiting[id - 1] = null; } };
  const transport = {
    async command(operation, params) {
      calls.push([operation, params]);
      const answer = answers[operation] || DEFAULTS[operation];
      return answer ? answer(params, calls.filter((call) => call[0] === operation).length) : {};
    },
    async upload(file) {
      uploads.push(file);
      return upload ? upload(file, uploads.length) : { asset_id: `a${uploads.length}` };
    },
    async asset() { return new dom.window.Blob(['x']); },
  };
  const nav = { go: (...args) => opened.push(args), back() {}, setHeader: (header) => headers.push(header), refresh: async () => {} };
  const host = doc.getElementById('host');
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const key = (name) => all('[data-key]').filter((node) => node.getAttribute('data-key') === name && !node.closest('[data-leaving]')).at(-1);
  const sheet = () => all('[data-role="sheet"]').filter((node) => !node.closest('[data-leaving]')).at(-1) || null;
  return {
    dom, doc, state, env, transport, nav, host, calls, opened, headers, uploads, all, key, sheet,
    q: (selector) => doc.querySelector(selector),
    asked: (operation) => calls.filter((call) => call[0] === operation).map((call) => call[1]),
    timers: async () => { for (const fn of waiting.splice(0)) if (fn) fn(); await settle(); },
    tap: async (name) => {
      const node = key(name);
      assert.ok(node, `a control ${name}`);
      node.click();
      await settle();
    },
    type: (value, input = sheet()?.querySelector('.inv-text-field-control')) => {
      input.value = value;
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      return input;
    },
    status: () => sheet().querySelector('[role="status"]').textContent,
    toast: () => doc.querySelector('[data-role="toast"]')?.textContent,
  };
}

async function files(t, { params = {}, project = false, ...options } = {}) {
  const w = page(t, options);
  const view = createFilesView({ state: w.state, transport: w.transport, nav: w.nav, jt, env: w.env });
  const target = project ? { project_id: 'p1' } : { session_id: 's1' };
  view.mount(w.host, { ...target, name: 'Bike shop', tab: 'all', own: [], backTo: { route: 'project-files', params: {} }, ...params });
  t.after(() => view.unmount());
  await settle();
  const add = () => w.headers[0].trailing;
  const find = (value) => w.type(value, w.host.querySelector('.rp-search .inv-text-field-control'));
  const row = (path) => w.q(`[data-file-path="${path}"]`);
  return { ...w, view, add, find, row };
}

// ---- the projects ----

test('Files lists the projects with a folder, greys the ones without with why, and opens one', async (t) => {
  const project = (over) => ({ project_id: 'p1', name: 'Garden', general: false, path: 'C:\\g', folder_exists: true, ...over });
  const w = page(t, {
    answers: {
      'projects.list': () => ({
        projects: [project({ project_id: 'project_general', name: 'General', general: true, path: '' }), project(),
          project({ project_id: 'p2', name: HOSTILE, path: '', folder_exists: null }), project({ project_id: 'p3', name: 'Old', folder_exists: false })],
      }),
    },
  });
  const view = createProjectFilesView({ state: w.state, transport: w.transport, nav: w.nav, jt, env: w.env });
  view.mount(w.host, {});
  t.after(() => view.unmount());
  await settle();
  assert.equal(w.headers[0].title, 'Files');
  assert.deepEqual(w.all('button.rp-set').map((row) => [row.getAttribute('data-key'), row.disabled]), [
    ['project:p1', false], ['project:p2', true], ['project:p3', true],
  ]);
  assert.match(w.key('project:p2').textContent, /No folder/);
  assert.match(w.key('project:p3').textContent, /Your PC cannot find its folder/);
  assert.equal(w.q('#host img'), null);
  assert.doesNotMatch(w.host.textContent, /No project has a folder yet/);
  await w.tap('project:p1');
  assert.deepEqual(w.opened, [['files', { project_id: 'p1', name: 'Garden', tab: 'all', backTo: { route: 'project-files', params: {} } }]]);
});

test('with no folder anywhere one quiet line says where to add one', async (t) => {
  const w = page(t, { answers: { 'projects.list': () => ({ projects: [] }) } });
  const view = createProjectFilesView({ state: w.state, transport: w.transport, nav: w.nav, jt, env: w.env });
  view.mount(w.host, {});
  t.after(() => view.unmount());
  await settle();
  assert.match(w.host.textContent, /No project has a folder yet\. Add one under Settings, Projects\./);
});

// ---- the screen ----

test('a project has only its folders: no tabs, no chat changes, Git and Terminal, and marks from Git', async (t) => {
  const w = await files(t, { project: true });
  assert.equal(w.headers[0].sub, 'Files on your PC');
  assert.equal(w.headers[0].trailing.getAttribute('aria-label'), 'Add');
  assert.equal(w.q('.rp-filetabs [data-value="changes"]'), null);
  assert.deepEqual(w.asked('files.changes'), []);
  assert.deepEqual(w.asked('files.list'), [{ project_id: 'p1' }]);
  assert.deepEqual(w.asked('git.status'), [{ project_id: 'p1' }]);
  assert.match(w.key('git').textContent, /main, 3 changed/);
  assert.equal(w.row('notes.txt').querySelector('.rp-mark').textContent, 'New');
  assert.equal(w.row('src').querySelector('.rp-mark-dot').getAttribute('aria-label'), 'Has changed files');
  assert.equal(w.row('docs').querySelector('.rp-mark-dot'), null);
  const back = { route: 'files', params: { project_id: 'p1', name: 'Bike shop', tab: 'all', own: [], backTo: { route: 'project-files', params: {} }, path: '', query: '' } };
  await w.tap('git');
  await w.tap('terminal');
  assert.deepEqual(w.opened, [['git', { project_id: 'p1', name: 'Bike shop', backTo: back }], ['terminal', { project_id: 'p1', name: 'Bike shop', backTo: back }]]);
  w.row('src').click();
  await settle();
  assert.equal(w.key('git'), undefined, 'the card stands at the root only');
  assert.equal(w.row('src/math.js').querySelector('.rp-mark').textContent, 'Changed');
  w.row('src/math.js').click();
  const [route, given] = w.opened.at(-1);
  assert.deepEqual([route, given.project_id, given.session_id, given.changed], ['file', 'p1', undefined, true]);
});

test('the folders do not wait for Git, marks join the rows that are there, and not a Git folder is greyed', async (t) => {
  let done;
  const w = await files(t, { project: true, answers: { 'git.status': () => new Promise((resolve) => { done = resolve; }) } });
  const row = w.row('notes.txt');
  assert.ok(row);
  assert.equal(row.querySelector('.rp-mark'), null);
  done(GIT);
  await settle();
  assert.equal(w.row('notes.txt'), row);
  assert.equal(row.querySelector('.rp-mark').textContent, 'New');
  const none = await files(t, { project: true, answers: { 'git.status': () => ({ available: false, reason: 'not_a_repository' }) } });
  assert.match(none.key('git').textContent, /Not a Git folder/);
  assert.equal(none.key('git').disabled, true);
});

test('a chat keeps its tabs, is marked from its changes, and offers to undo', async (t) => {
  const w = await files(t);
  assert.ok(w.q('[data-value="changes"]'));
  assert.equal(w.row('notes.txt').querySelector('.rp-mark').textContent, 'New');
  w.q('[data-value="changes"]').click();
  await settle();
  assert.equal(w.q('[data-role="files-undo"]'), null);
  await w.tap('undo-edits');
  const [route, given] = w.opened.at(-1);
  assert.deepEqual([route, given.session_id, given.name, given.backTo.params.tab], ['edits', 's1', 'Bike shop', 'changes']);
});

test('without Full control nothing new is shown and nothing new is asked', async (t) => {
  const w = await files(t, { full: false });
  assert.equal(w.headers[0].sub, 'Files on your PC, read only');
  assert.equal(w.headers[0].trailing, undefined);
  assert.deepEqual(w.asked('git.status'), []);
  assert.equal(w.key('git'), undefined);
  assert.equal(w.q('.rp-mark'), null);
  assert.equal(w.q('[data-action="more-item"]'), null);
  w.find('math');
  assert.equal(w.q('[data-value="inside"]'), null);
  w.row('notes.txt')?.dispatchEvent(new w.dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  assert.equal(w.sheet(), null);
});

test('private rows and links have no more button, and a long press or More opens the actions', async (t) => {
  const w = await files(t);
  assert.equal(w.key('more:.env'), undefined);
  assert.equal(w.key('more:shortcut'), undefined);
  assert.equal(w.row('notes.txt').contains(w.key('more:notes.txt')), false);
  w.row('src').dispatchEvent(new w.dom.window.MouseEvent('pointerdown', { bubbles: true }));
  await w.timers();
  assert.equal(w.sheet().querySelector('h2').textContent, 'src');
  w.row('src').click();
  await settle();
  assert.deepEqual(w.asked('files.list'), [{ session_id: 's1' }], 'the press that was held opens nothing');
  w.sheet().querySelector('[data-action="sheet-close"]').click();
  await w.tap('more:notes.txt');
  assert.equal(w.sheet().querySelector('.rp-path').textContent, 'notes.txt');
});

// ---- search inside files ----

test('Inside files groups hits by file, marks the words, drops leading space and opens the line', async (t) => {
  const w = await files(t, {
    project: true,
    answers: {
      'files.search': () => ({
        hits: [{ path: 'src/math.js', line: 4, text: `    return sum; ${HOSTILE}`, at: 11, end: 14 }, { path: 'src/math.js', line: 9, text: 'sum()', at: 0, end: 3 }],
        truncated: true,
      }),
    },
  });
  assert.equal(w.q('.rp-findmode').hidden, true);
  w.find('s');
  assert.equal(w.q('.rp-findmode').hidden, false);
  w.q('[data-value="inside"]').click();
  await settle();
  assert.match(w.host.textContent, /Type at least 2 characters\./);
  assert.deepEqual(w.asked('files.search'), []);
  w.find('sum');
  await w.timers();
  assert.deepEqual(w.asked('files.search'), [{ project_id: 'p1', query: 'sum' }]);
  assert.deepEqual(w.all('.rp-subhead').map((node) => node.textContent), ['math.jssrc']);
  assert.deepEqual(w.all('.rp-hitline__t').map((node) => node.textContent), [`return sum; ${HOSTILE}`, 'sum()']);
  assert.deepEqual(w.all('.rp-hitline mark').map((node) => node.textContent), ['sum', 'sum']);
  assert.equal(w.q('#host img'), null);
  assert.match(w.q('[data-role="files-capped"]').textContent, /Showing the first 2\./);
  w.q('.rp-hitline').click();
  const [route, given] = w.opened.at(-1);
  assert.deepEqual([route, given.path, given.line, given.project_id], ['file', 'src/math.js', 4, 'p1']);
  assert.deepEqual([given.backTo.params.query, given.backTo.params.mode], ['sum', 'inside']);
});

test('a busy search is asked again until it is through, then says so, and Back returns to the same search and place', async (t) => {
  const w = await files(t, { params: { query: 'sum', mode: 'inside', top: 40 }, answers: { 'files.search': refuse('rate_limited', 'search_busy') } });
  assert.equal(w.asked('files.search').length, 1);
  await w.timers();
  assert.equal(w.asked('files.search').length, 2);
  for (let n = 0; n < 10; n += 1) await w.timers();
  assert.equal(w.asked('files.search').length, 12);
  assert.match(w.host.textContent, /Another search is still running/);
  assert.equal(w.q('.rp-search .inv-text-field-control').value, 'sum');
  assert.equal(w.q('[data-value="inside"]').getAttribute('aria-checked'), 'true');
  assert.equal(w.q('.rp-body').scrollTop, 40);
});

// ---- adding ----

test('New folder and New file name the folder on screen, keep the sheet on a refusal and send once', async (t) => {
  for (const [project, target] of [[false, { session_id: 's1' }], [true, { project_id: 'p1' }]]) {
    let answer = refuse('invalid_request', 'name_taken');
    const w = await files(t, { project, params: { path: 'src' }, answers: { 'files.create': (params) => answer(params) } });
    w.add().click();
    await w.tap('new-folder');
    const create = w.key('save');
    assert.equal(create.textContent, 'Create');
    assert.equal(create.disabled, true);
    const input = w.type('parts');
    await w.tap('save');
    assert.deepEqual(w.asked('files.create'), [{ ...target, path: 'src/parts', kind: 'folder' }]);
    assert.equal(w.status(), 'Something with that name is already there.');
    assert.equal(input.value, 'parts');
    answer = (params) => ({ path: params.path });
    create.click();
    create.click();
    await settle();
    assert.equal(w.asked('files.create').length, 2);
    assert.equal(w.sheet(), null);
    assert.deepEqual(w.asked('files.list').at(-1), { ...target, path: 'src/parts' });
    w.add().click();
    await w.tap('new-file');
    w.type('a.js');
    await w.tap('save');
    assert.deepEqual(w.asked('files.create').at(-1), { ...target, path: 'src/parts/a.js', kind: 'file' });
    const [route, given] = w.opened.at(-1);
    assert.deepEqual([route, given.path, given.name, given.backTo.params.path], ['file-edit', 'src/parts/a.js', 'Bike shop', 'src/parts']);
  }
});

test('a name with a slash is refused in words before it is sent', async (t) => {
  const w = await files(t);
  w.add().click();
  await w.tap('new-file');
  w.type('a/b');
  await w.tap('save');
  assert.equal(w.status(), 'That name cannot be used on your PC.');
  assert.deepEqual(w.asked('files.create'), []);
});

test('sending files goes one at a time, refuses a big one unread, names a refusal and says how many arrived', async (t) => {
  const w = await files(t, {
    project: true,
    params: { path: 'docs' },
    answers: { 'files.put': ({ path }) => { if (path.endsWith('b.txt')) throw refusal('invalid_request', 'name_taken'); return { path }; } },
  });
  w.add().click();
  await w.tap('send-file');
  const input = w.sheet().querySelector('input[type="file"]');
  assert.equal(input.multiple, true);
  const chosen = [{ name: 'a.txt', size: 3 }, { name: 'huge.bin', size: 33 * 1024 * 1024 }, { name: 'b.txt', size: 4 }, { name: HOSTILE, size: 1 }];
  Object.defineProperty(input, 'files', { configurable: true, value: chosen });
  input.dispatchEvent(new w.dom.window.Event('change'));
  input.dispatchEvent(new w.dom.window.Event('change'));
  await settle();
  assert.deepEqual(w.uploads.map((file) => [file.kind, file.name, file.scope, file.targetId, file.bytes === chosen.find((f) => f.name === file.name)]), [
    ['raw', 'a.txt', 'project_file', '', true], ['raw', 'b.txt', 'project_file', '', true], ['raw', HOSTILE, 'project_file', '', true],
  ]);
  assert.deepEqual(w.asked('files.put')[0], { project_id: 'p1', path: 'docs/a.txt', asset_id: 'a1' });
  assert.match(w.sheet().textContent, /huge\.bin: This file is too big for that here\. Use your PC\./);
  assert.match(w.sheet().textContent, /b\.txt: Something with that name is already there\./);
  assert.equal(w.q('.rp-app img'), null);
  assert.equal(w.toast(), '2 files arrived.');
});

test('a sending that all arrives closes the sheet, and the status counts the files', async (t) => {
  let done;
  const w = await files(t, { upload: () => new Promise((resolve) => { done = resolve; }) });
  w.add().click();
  await w.tap('send-file');
  const input = w.sheet().querySelector('input[type="file"]');
  Object.defineProperty(input, 'files', { value: [{ name: 'a', size: 1 }] });
  input.dispatchEvent(new w.dom.window.Event('change'));
  await settle();
  assert.equal(w.status(), 'Sending 1 of 1');
  done({ asset_id: 'z' });
  await settle();
  assert.equal(w.sheet(), null);
  assert.equal(w.toast(), '1 file arrived.');
});

// ---- one item ----

async function actions(t, { path = 'src/math.js', kind = 'file', params = { session_id: 's1', name: 'Bike shop' }, extra, ...options } = {}) {
  const w = page(t, options);
  const moved = [];
  const deleted = [];
  openItemActions({ state: w.state, transport: w.transport, nav: w.nav, jt }, {
    host: w.host, params, path, kind, extra, onMoved: (next) => moved.push([next, w.sheet()]), onDeleted: () => deleted.push(w.sheet()),
  });
  await settle();
  return { ...w, moved, deleted };
}

test('the actions of a file and of a folder, with extra rows first', async (t) => {
  let picked = 0;
  const file = await actions(t, { extra: [{ key: 'x', iconName: 'pen', label: HOSTILE, onPick: () => { picked += 1; } }] });
  assert.equal(file.sheet().querySelector('h2').textContent, 'math.js');
  assert.deepEqual(file.all('.rp-set__t').map((node) => node.textContent), [HOSTILE, 'Ask Jenny about this file', 'Rename', 'Move to…', 'Save to this phone', 'Delete']);
  assert.equal(file.q('img'), null);
  await file.tap('x');
  assert.equal(picked, 1);
  assert.equal(file.sheet(), null);
  const folder = await actions(t, { path: 'src', kind: 'dir' });
  assert.deepEqual(folder.all('.rp-set__t').map((node) => node.textContent), ['Rename', 'Move to…', 'Delete']);
});

test('Rename selects the name before its ending, sends once and keeps its text on a refusal', async (t) => {
  let answer = refuse('invalid_request', 'name_taken');
  const w = await actions(t, { answers: { 'files.move': (params) => answer(params) } });
  await w.tap('rename');
  const input = w.sheet().querySelector('.inv-text-field-control');
  assert.deepEqual([input.value, input.selectionStart, input.selectionEnd], ['math.js', 0, 4]);
  assert.equal(w.key('save').disabled, true);
  w.type('sum.js');
  await w.tap('save');
  assert.equal(w.status(), 'Something with that name is already there.');
  assert.equal(input.value, 'sum.js');
  answer = ({ to }) => ({ path: to });
  w.key('save').click();
  w.key('save').click();
  await settle();
  assert.deepEqual(w.asked('files.move'), [{ session_id: 's1', from: 'src/math.js', to: 'src/sum.js' }, { session_id: 's1', from: 'src/math.js', to: 'src/sum.js' }]);
  assert.deepEqual(w.moved, [['src/sum.js', null]]);
});

test('Move to walks the folders, cannot pick the item itself and moves there once', async (t) => {
  const w = await actions(t, { path: 'src', kind: 'dir', params: { project_id: 'p1', name: 'Bike shop' }, answers: { 'files.move': ({ to }) => ({ path: to }) } });
  await w.tap('move');
  assert.equal(w.key('folder:src').disabled, true);
  assert.equal(w.key('move-here').disabled, true);
  assert.match(w.sheet().textContent, /It is already in this folder\./);
  await w.tap('folder:docs');
  assert.deepEqual(w.asked('files.list'), [{ project_id: 'p1' }, { project_id: 'p1', path: 'docs' }]);
  await w.tap('up');
  await w.tap('folder:docs');
  w.key('move-here').click();
  w.key('move-here').click();
  await settle();
  assert.deepEqual(w.asked('files.move'), [{ project_id: 'p1', from: 'src', to: 'docs/src' }]);
  assert.deepEqual(w.moved, [['docs/src', null]]);
});

test('Delete is asked once, sends once and says a refusal where it was asked', async (t) => {
  let answer = refuse('not_reachable', 'recycle_bin');
  const w = await actions(t, { answers: { 'files.trash': () => answer() } });
  await w.tap('delete');
  assert.equal(w.sheet().querySelector('h2').textContent, 'Delete math.js?');
  assert.match(w.sheet().textContent, /It goes to the Recycle Bin on your PC\./);
  assert.deepEqual(w.asked('files.trash'), []);
  await w.tap('confirm-delete');
  assert.match(w.status(), /could not move it to the Recycle Bin/);
  assert.deepEqual(w.deleted, []);
  answer = () => ({ deleted: true });
  w.key('confirm-delete').click();
  w.key('confirm-delete').click();
  await settle();
  assert.equal(w.asked('files.trash').length, 2);
  assert.deepEqual(w.asked('files.trash')[1], { session_id: 's1', path: 'src/math.js' });
  assert.deepEqual(w.deleted, [null]);
});

test('Save to this phone fetches the file, and Ask Jenny says a refusal in the sheet or opens the chat', async (t) => {
  const w = await actions(t, { answers: { 'files.get': () => ({ asset_id: 'z', name: 'math.js' }) } });
  await w.tap('save');
  assert.deepEqual(w.asked('files.get'), [{ session_id: 's1', path: 'src/math.js' }]);
  assert.ok(w.key('save-file'));
  const chat = await actions(t);
  await chat.tap('ask');
  assert.deepEqual(chat.opened, [['chat', { session_id: 's1' }]]);
  assert.equal(chat.sheet(), null);
  const refused = await actions(t, { params: { project_id: 'p1' }, answers: { 'sessions.create': refuse('network') } });
  await refused.tap('ask');
  assert.equal(refused.status(), 'Could not reach your PC.');
  assert.ok(refused.sheet());
});

test('closing the sheet or leaving Files stops the sending (JB-519)', async (t) => {
  for (const leave of [(w) => w.q('[data-action="sheet-close"]').click(), (w) => w.view.unmount()]) {
    const waits = [];
    const w = await files(t, { upload: () => new Promise((resolve) => { waits.push(resolve); }) });
    w.add().click();
    await w.tap('send-file');
    const input = w.sheet().querySelector('input[type="file"]');
    Object.defineProperty(input, 'files', { value: [{ name: 'a', size: 1 }, { name: 'b', size: 1 }] });
    input.dispatchEvent(new w.dom.window.Event('change'));
    await settle();
    leave(w);
    waits[0]({ asset_id: 'z' });
    await settle();
    assert.equal(waits.length, 1, 'the second is not uploaded');
    assert.deepEqual(w.asked('files.put'), [], 'and nothing is written');
  }
});
