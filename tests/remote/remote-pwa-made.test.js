'use strict';

// What Jenny made in a chat and undoing her edits, on a phone with Full control (row 277).
// new-test-file: views/made-view.js and views/edits-view.js are a new phone surface.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createRemoteState } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createMadeView, createMadeItemView } = require('../../renderer/remote/views/made-view');
const { createEditsView } = require('../../renderer/remote/views/edits-view');
const { createChatActions } = require('../../renderer/remote/views/chat-actions');

const BACK = { route: 'chat', params: { session_id: 's1' } };
const HOSTILE = '<img src=x onerror=alert(1)>';
const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => { setTimeout(resolve, 2); }); };
const refusal = (reason, detail = '') => Object.assign(new Error(reason), { reason, detail });
const refuse = (reason, detail) => () => { throw refusal(reason, detail); };
const gate = () => {
  let resolve;
  const promise = new Promise((yes) => { resolve = yes; });
  return { promise, resolve };
};

function page(t) {
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div class="rp-shell"><div id="host"></div></div></div></body>', { pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const urls = { made: [], revoked: [] };
  dom.window.URL.createObjectURL = (blob) => { urls.made.push(blob); return `blob:test/${urls.made.length}`; };
  dom.window.URL.revokeObjectURL = (url) => urls.revoked.push(url);
  return { dom, doc, urls };
}

// `answers[operation](params, nth)` is what the PC says.
function rig(t, createView, { params = {}, answers = {}, asset } = {}) {
  const { dom, doc, urls } = page(t);
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  const calls = [];
  const fetched = [];
  const opened = [];
  const headers = [];
  const transport = {
    async command(operation, given) {
      calls.push([operation, given]);
      return answers[operation] ? answers[operation](given, calls.filter((call) => call[0] === operation).length) : {};
    },
    assetUrl: (id) => `/api/remote/v1/assets/${id}`,
    async asset(id) {
      fetched.push(id);
      return asset ? asset(id) : new dom.window.Blob(['x'], { type: 'image/svg+xml' });
    },
  };
  const view = createView({
    state, jt, transport, env: {}, nav: { go: (...args) => opened.push(args), back() {}, setHeader: (header) => headers.push(header), refresh: async () => {} },
  });
  const host = doc.getElementById('host');
  view.mount(host, { session_id: 's1', backTo: BACK, ...params });
  t.after(() => view.unmount());
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const key = (name) => all('[data-key]').find((node) => node.getAttribute('data-key') === name);
  return {
    dom, doc, urls, view, host, calls, fetched, opened, headers, all, key,
    q: (selector) => doc.querySelector(selector),
    sheet: () => doc.querySelector('[data-role="sheet"]'),
    toast: () => doc.querySelector('[data-role="toast"]')?.textContent,
    asked: (operation) => calls.filter((call) => call[0] === operation).map((call) => call[1]),
    text: () => doc.body.textContent,
    button: (label) => all('button').find((node) => node.textContent === label),
  };
}

const words = (row) => [row.querySelector('.rp-set__t').firstChild.textContent, row.querySelector('.rp-set__note')?.textContent || ''];

// ---- Made in this chat ----

const MADE = {
  artifacts: [
    { artifact_id: 'a2', title: HOSTILE, file_name: 'b.html', kind: 'html' },
    { artifact_id: 'a1', title: '', file_name: 'plan.md', kind: 'markdown' },
  ],
};

test('made lists titles with file names as text, and a row opens its item with the way back', async (t) => {
  const w = rig(t, createMadeView, { answers: { 'artifacts.list': () => MADE } });
  await settle();
  assert.equal(w.headers[0].title, 'Made in this chat');
  assert.deepEqual(w.asked('artifacts.list'), [{ session_id: 's1' }]);
  assert.deepEqual(w.all('button.rp-set').map(words), [[HOSTILE, 'b.html'], ['plan.md', 'plan.md']]);
  assert.equal(w.q('#host img'), null);
  w.key('made:a2').click();
  assert.deepEqual(w.opened, [['made-item', { session_id: 's1', artifact_id: 'a2', title: HOSTILE, backTo: { route: 'made', params: { session_id: 's1', backTo: BACK } } }]]);
});

test('made says when there is nothing', async (t) => {
  const w = rig(t, createMadeView, { answers: { 'artifacts.list': () => ({ artifacts: [] }) } });
  await settle();
  assert.match(w.text(), /Jenny has not made anything in this chat yet\./);
});

const item = (t, answer, extra = {}) => rig(t, createMadeItemView, {
  params: { artifact_id: 'a1', title: 'Thing' },
  ...extra,
  answers: { 'artifacts.open': typeof answer === 'function' ? answer : () => ({ title: 'Thing', file_name: 'thing.txt', size: 10, ...answer }) },
});

test('text is shown as text, never as markup', async (t) => {
  const w = item(t, { kind: 'text', text: HOSTILE, language: 'html' });
  await settle();
  assert.deepEqual(w.asked('artifacts.open'), [{ session_id: 's1', artifact_id: 'a1' }]);
  assert.equal(w.q('[data-role="file-text"]').textContent, `${HOSTILE}\n`);
  assert.equal(w.q('#host img'), null);
});

test('Markdown is rendered without raw HTML or remote pictures', async (t) => {
  const w = item(t, { kind: 'markdown', text: `# Head\n\n${HOSTILE}\n\n![p](https://example.com/p.png)` });
  await settle();
  assert.equal(w.q('.rp-md h1').textContent, 'Head');
  assert.equal(w.q('#host img'), null);
});

test('a picture is only an img from an object URL that is let go on leaving', async (t) => {
  const w = item(t, { kind: 'image', asset_id: 'as1', mime: 'image/png' }, { asset: () => new w.dom.window.Blob(['png'], { type: 'application/octet-stream' }) });
  const types = [];
  const make = w.dom.window.URL.createObjectURL;
  w.dom.window.URL.createObjectURL = (blob) => { types.push(blob.type); return make(blob); };
  await settle();
  assert.deepEqual(types, ['image/png'], 'an img draws it only by its type');
  assert.deepEqual(w.fetched, ['as1']);
  const img = w.q('#host img');
  assert.equal(img.getAttribute('src'), 'blob:test/1');
  assert.equal(w.q('#host svg.rp-made__image, #host iframe'), null);
  w.view.unmount();
  assert.deepEqual(w.urls.revoked, ['blob:test/1']);
});

test('an SVG never gets an address of the page: opened on its own it could run script there (JB-560)', async (t) => {
  const w = item(t, { kind: 'image', asset_id: 'as1', mime: 'image/svg+xml' }, { asset: () => new w.dom.window.Blob(['<svg/>'], { type: 'application/octet-stream' }) });
  for (let turn = 0; turn < 50 && !w.q('#host img')?.src; turn += 1) await new Promise((resolve) => { setTimeout(resolve, 5); });
  assert.equal(w.q('#host img').getAttribute('src'), `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`);
  assert.deepEqual(w.urls.made, []);
  assert.equal(w.q('#host svg.rp-made__image, #host iframe'), null);
});

test('a picture that arrives after the screen was left makes no address', async (t) => {
  const held = gate();
  const w = item(t, { kind: 'image', asset_id: 'as1' }, { asset: () => held.promise });
  await settle();
  w.view.unmount();
  held.resolve(new w.dom.window.Blob(['x']));
  await settle();
  assert.deepEqual(w.urls.made, []);
});

test('a page Jenny made runs in a frame that may only run scripts, and is closed if it goes elsewhere', async (t) => {
  const w = item(t, (params, nth) => ({ title: 'Game', file_name: 'g.html', size: 5, kind: 'page', asset_id: `as${nth}` }));
  await settle();
  const frame = w.q('#host iframe');
  assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(frame.getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(frame.getAttribute('allow'), '');
  assert.equal(frame.getAttribute('title'), 'Game');
  assert.equal(frame.getAttribute('src'), '/api/remote/v1/assets/as1');
  const names = [...frame.attributes].map((attribute) => attribute.name);
  assert.ok(names.indexOf('sandbox') < names.indexOf('src'), 'the fence is up before the page is asked for');
  assert.equal(frame.hasAttribute('srcdoc'), false);
  assert.deepEqual(w.fetched, [], 'the page is never fetched into this page');
  assert.match(w.text(), /Runs apart from Jenny and without the internet\./);
  // The page's own load has happened by now (JSDOM fires it, as a browser does); one more is the page moving.
  assert.ok(w.q('#host iframe'));
  frame.dispatchEvent(new w.dom.window.Event('load'));
  assert.equal(w.q('#host iframe'), null);
  assert.match(w.text(), /This page tried to open something else, so it was closed\./);
  w.button('Open it again').click();
  await settle();
  assert.equal(w.q('#host iframe').getAttribute('src'), '/api/remote/v1/assets/as2');
});

test('another kind of file says its size and that it does not open', async (t) => {
  const w = item(t, { kind: 'other', size: 3 * 1024 * 1024 });
  await settle();
  assert.match(w.text(), /3\.0 MB/);
  assert.match(w.text(), /This kind of file does not open here\./);
});

test('refusals have their own words', async (t) => {
  for (const [reason, detail, said] of [
    ['not_found', 'artifact', 'It is not there any more.'],
    ['payload_too_large', 'file_too_big', 'It is too big to open here.'],
    ['stale_approval', 'file_changed', 'It changed while it was read. Try again.'],
  ]) {
    const w = item(t, refuse(reason, detail));
    await settle();
    assert.equal(w.q('[role="status"]').textContent, said);
    assert.ok(w.button('Try again'));
  }
});

test('Save to this phone asks for the same bytes as a file and hands them to the phone', async (t) => {
  const w = item(t, (params) => (params.as_file
    ? { asset_id: 'file1', file_name: 'thing.txt' }
    : { title: 'Thing', file_name: 'thing.txt', size: 1, kind: 'text', text: 'x' }));
  await settle();
  const shared = [];
  w.dom.window.navigator.canShare = () => true;
  w.dom.window.navigator.share = async (given) => { shared.push(given.files[0].name); };
  const save = w.headers.at(-1).trailing;
  assert.equal(save.getAttribute('aria-label'), 'Save to this phone');
  save.click();
  await settle();
  assert.deepEqual(w.asked('artifacts.open').at(-1), { session_id: 's1', artifact_id: 'a1', as_file: true });
  assert.deepEqual(w.fetched, ['file1']);
  w.button('Save the file').click();
  await settle();
  assert.deepEqual(shared, ['thing.txt']);
});

// ---- Undo Jenny's edits ----

const EDITS = {
  available: true,
  reason: '',
  edits: [
    { change_set_id: 'c2', at: '2026-12-20T10:30:00Z', files: [{ path: HOSTILE }], file_count: 3, undone: false },
    { change_set_id: 'c1', at: '2026-12-19T09:00:00Z', files: [{ path: 'src/old.js' }], file_count: 1, undone: true },
  ],
};
const PREVIEW = {
  files: [{ path: 'src/a.js', effect: 'put_back' }, { path: HOSTILE, effect: 'removed' }, { path: 'b.js', effect: 'put_back', changed_since: true }],
  file_count: 3,
  changed_since: 1,
};
const edits = (t, answers = {}) => rig(t, createEditsView, {
  params: { name: 'Bike shop' },
  answers: { 'edits.list': () => EDITS, 'edits.preview': () => PREVIEW, ...answers },
});
const openFirst = async (w) => { await settle(); w.key('edit:c2').click(); await settle(); };

test('edits lists each edit as text, greys an undone one and hints at commands', async (t) => {
  const w = edits(t);
  await settle();
  assert.equal(w.headers[0].title, "Undo Jenny's edits");
  assert.equal(w.headers[0].sub, 'Bike shop');
  assert.deepEqual(w.asked('edits.list'), [{ session_id: 's1' }]);
  const rows = w.all('button.rp-set');
  assert.equal(words(rows[0])[0], `${HOSTILE} and 2 more`);
  assert.ok(words(rows[0])[1].length > 0);
  assert.equal(rows[1].disabled, true);
  assert.equal(rows[1].querySelector('.rp-set__v').textContent, 'Undone');
  assert.match(w.text(), /Changes made by commands Jenny ran are not listed\./);
  assert.equal(w.q('#host img'), null);
});

test('edits says why it cannot undo, or that there is nothing', async (t) => {
  const closed = edits(t, { 'edits.list': () => ({ available: false, reason: 'project_not_open', edits: [] }) });
  await settle();
  assert.match(closed.text(), /Open this project in Jenny on your PC first\. Edits can be undone only in the project that is open there\./);
  const none = edits(t, { 'edits.list': () => ({ available: true, reason: '', edits: [] }) });
  await settle();
  assert.match(none.text(), /There is nothing of Jenny's to undo in this chat\./);
});

test('the sheet previews each file, then undoes once, leaving changed files, and reads the list again', async (t) => {
  const held = gate();
  const w = edits(t, { 'edits.undo': () => held.promise });
  await openFirst(w);
  assert.deepEqual(w.asked('edits.preview'), [{ session_id: 's1', change_set_id: 'c2' }]);
  assert.deepEqual([...w.sheet().querySelectorAll('.rp-set')].map(words), [
    ['src/a.js', 'Put back as it was'], [HOSTILE, 'Removed'], ['b.js', 'Changed since, so it stays as it is'],
  ]);
  assert.equal(w.sheet().querySelector('img'), null);
  const undo = w.key('undo-edit');
  undo.click();
  undo.click();
  await settle();
  assert.deepEqual(w.asked('edits.undo'), [{ session_id: 's1', change_set_id: 'c2', skip_changed: true }]);
  held.resolve({ complete: true, restored: 2, skipped: 1 });
  await settle();
  assert.equal(w.sheet(), null);
  assert.equal(w.toast(), 'Undone, except one file that changed since.');
  assert.equal(w.asked('edits.list').length, 2);
});

test('with nothing changed since, skip_changed is false and the toast is Undone', async (t) => {
  const w = edits(t, {
    'edits.preview': () => ({ files: [{ path: 'a', effect: 'put_back' }], file_count: 1, changed_since: 0 }),
    'edits.undo': () => ({ complete: true, restored: 1, skipped: 0 }),
  });
  await openFirst(w);
  w.key('undo-edit').click();
  await settle();
  assert.deepEqual(w.asked('edits.undo'), [{ session_id: 's1', change_set_id: 'c2', skip_changed: false }]);
  assert.equal(w.toast(), 'Undone.');
});

test('an undo that did not finish is said on the page', async (t) => {
  const w = edits(t, { 'edits.undo': () => ({ complete: false, restored: 1, skipped: 0 }) });
  await openFirst(w);
  w.key('undo-edit').click();
  await settle();
  assert.match(w.q('#host [role="status"]').textContent, /Some of it could not be undone\. Look on your PC\./);
});

test('when every file changed since, the button is off with the reason', async (t) => {
  const w = edits(t, { 'edits.preview': () => ({ files: [{ path: 'a', effect: 'put_back', changed_since: true }], file_count: 1, changed_since: 1 }) });
  await openFirst(w);
  assert.equal(w.key('undo-edit').disabled, true);
  assert.match(w.sheet().textContent, /Every file changed since, so there is nothing to undo\./);
});

test('files that changed meanwhile: the sheet previews again and says so', async (t) => {
  const w = edits(t, {
    'edits.preview': (params, nth) => (nth === 1 ? { files: [{ path: 'a', effect: 'put_back' }], file_count: 1, changed_since: 0 } : PREVIEW),
    'edits.undo': refuse('stale_approval', 'files_changed'),
  });
  await openFirst(w);
  w.key('undo-edit').click();
  await settle();
  assert.equal(w.asked('edits.preview').length, 2);
  assert.match(w.sheet().textContent, /Changed since, so it stays as it is/);
  assert.match(w.sheet().querySelector('[role="status"]').textContent, /Files changed since you opened this\. Check the list and try again\./);
  assert.equal(w.key('undo-edit').disabled, false);
});

test('a refusal keeps the sheet and says why; a closed check says nothing', async (t) => {
  let answer = refuse('desktop_only', 'project_not_open');
  const w = edits(t, { 'edits.undo': () => answer() });
  await openFirst(w);
  w.key('undo-edit').click();
  await settle();
  assert.match(w.sheet().querySelector('[role="status"]').textContent, /Open this project in Jenny on your PC first/);
  answer = refuse('check_needed', '');
  w.key('undo-edit').click();
  await settle();
  assert.equal(w.sheet().querySelector('[role="status"]').textContent, '');
  assert.equal(w.key('undo-edit').disabled, false);
});

// ---- The two rows of the chat's sheet ----

function chatSheet(t, full, files = true) {
  const { doc } = page(t);
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  const row = { session_id: 's1', project_id: 'p1', title: 'Chat', pinned: false };
  state.set({ sessions: [row], bootstrap: { projects: [{ project_id: 'p1', name: 'Bike shop' }], capabilities: { files } }, full: full ? { state: 'on' } : null });
  const opened = [];
  const actions = createChatActions({ state, jt, transport: {}, nav: { go: (...args) => opened.push(args) } });
  actions.open(doc, doc.getElementById('host'), row);
  return { doc, opened };
}

test('the chat sheet opens what Jenny made and undoing her edits, only with Full control', (t) => {
  for (const [name, route, params] of [
    ['made', 'made', { session_id: 's1' }],
    ['edits', 'edits', { session_id: 's1', name: 'Bike shop' }],
  ]) {
    const { doc, opened } = chatSheet(t, true);
    doc.querySelector(`[data-manage="${name}"]`).click();
    assert.deepEqual(opened, [[route, params]]);
    assert.equal(doc.querySelector('[data-role="sheet"]:not([data-leaving] *)'), null);
  }
  const { doc } = chatSheet(t, false);
  assert.equal(doc.querySelector('[data-manage="made"]'), null);
  assert.equal(doc.querySelector('[data-manage="edits"]'), null);
  // With project files off on the PC there is nothing to undo from here, and the row says why.
  const off = chatSheet(t, true, false).doc.querySelector('[data-manage="edits"]');
  assert.equal(off.disabled, true);
  assert.match(off.textContent, /Turned off on your PC\./);
});
