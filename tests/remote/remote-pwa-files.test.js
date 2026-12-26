'use strict';

// The phone's read-only project files (row 229): the Changes and All files tabs, folders and find, one file and one
// change, and what each says when something does not open.
// new-test-file: views/files-view.js, views/file-view.js and views/files-parts.js are a new phone surface.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createRemoteState } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createFilesView } = require('../../renderer/remote/views/files-view');
const { createFileView, createChangeView } = require('../../renderer/remote/views/file-view');

const BACK = { route: 'chat', params: { session_id: 's1' } };
const HOSTILE = '<img src=x onerror=alert(1)>';
const diff = (label, line = 'new') => ({ path_label: label, unified: `--- a\n+++ b\n@@ -1 +1 @@\n-old\n+${line}`, added: 1, removed: 1, truncated: false });
const OWN = [{ path_label: 'src/math.js', added: 2, removed: 1, edits: 2, diff: diff('src/math.js', 'ownLine()') }];
const settle = () => new Promise((resolve) => { setTimeout(resolve, 10); });
const refusal = (reason, detail) => Object.assign(new Error(detail), { reason, detail });

function gate() {
  let resolve;
  const promise = new Promise((yes) => { resolve = yes; });
  return { promise, resolve };
}

// `answers[operation](params, nth)` is what the PC says; the timers run only when the test says.
function rig(createView, {
  params = {}, answers = {}, on = true,
} = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
  const doc = dom.window.document;
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  state.set({ bootstrap: { projects: [], capabilities: { files: on } } });
  const calls = [];
  const opened = [];
  const headers = [];
  const waiting = [];
  const view = createView({
    state,
    jt,
    env: { setTimer: (fn) => waiting.push(fn), clearTimer: (id) => { waiting[id - 1] = null; } },
    transport: {
      async command(operation, given) {
        calls.push([operation, given]);
        return answers[operation] ? answers[operation](given, calls.filter((call) => call[0] === operation).length) : {};
      },
    },
    nav: { go: (...args) => opened.push(args), back() {}, setHeader: (header) => headers.push(header), refresh: async () => {} },
  });
  const host = doc.getElementById('host');
  const all = (selector) => [...host.querySelectorAll(selector)];
  const w = {
    dom, doc, state, view, host, calls, opened, headers, all,
    q: (selector) => host.querySelector(selector),
    texts: (selector) => all(selector).map((node) => node.textContent),
    asked: (operation) => calls.filter((call) => call[0] === operation).map((call) => call[1]),
    runTimers: () => { for (const fn of waiting.splice(0)) if (fn) fn(); },
    button: (label) => all('button').find((node) => node.textContent === label),
  };
  view.mount(host, { session_id: 's1', own: [], backTo: BACK, ...params });
  return w;
}

const CHANGED = {
  files: [
    { path: 'src/math.js', added: 2, removed: 1, change: 'modified', in_chat: true },
    { path: 'notes.txt', added: 4, removed: 0, change: 'untracked', in_chat: false },
    { path: 'logo.png', added: null, removed: null, change: 'added', in_chat: false },
  ],
  truncated: false,
  git: true,
};

const changes = (options = {}) => rig(createFilesView, {
  params: { tab: 'changes', name: 'Bike shop', ...options.params },
  answers: { 'files.changes': () => CHANGED, ...options.answers },
  on: options.on,
});

// ---- the Changes tab ----

test('Changes lists the chat\'s own files apart from the rest, and a row opens its change with the way back', async () => {
  const w = changes({ params: { own: OWN } });
  assert.ok(w.q('.rp-skel'));
  await settle();
  assert.deepEqual(w.headers[0], { title: 'Bike shop', sub: 'Files on your PC, read only' });
  assert.deepEqual(w.texts('h2'), ['Edited in this chat', 'Also changed in the project']);
  assert.deepEqual(w.all('[data-role="changes-list"] [data-change-path]').map((node) => node.getAttribute('data-change-path')), ['src/math.js']);
  assert.deepEqual(w.all('[data-role="outside-list"] [data-change-path]').map((node) => node.getAttribute('data-change-path')), ['notes.txt', 'logo.png']);
  assert.match(w.q('[data-change-path="notes.txt"]').textContent, /New/);
  assert.match(w.q('[data-change-path="logo.png"]').textContent, /New/);
  assert.doesNotMatch(w.q('[data-change-path="src/math.js"]').textContent, /New/);
  assert.match(w.q('[data-value="changes"]').textContent, /Changes 3/);
  assert.match(w.q('[data-role="files-undo"]').textContent, /To undo a change, use your PC\./);
  w.q('[data-change-path="src/math.js"]').click();
  assert.deepEqual(w.opened, [['change', {
    session_id: 's1',
    path: 'src/math.js',
    own: OWN,
    backTo: {
      route: 'files', params: { session_id: 's1', tab: 'changes', name: 'Bike shop', own: OWN, backTo: BACK, path: '', query: '' },
    },
  }]]);
});

test('no changes, more than 200, and a failure with Try again each say so', async () => {
  const none = changes({ answers: { 'files.changes': () => ({ files: [], truncated: false }) } });
  await settle();
  assert.equal(none.q('[data-role="no-changes"]').textContent, 'Nothing has changed.');
  const many = Array.from({ length: 201 }, (_, i) => ({ path: `f${i}`, added: 1, removed: 0, change: 'modified', in_chat: false }));
  const capped = changes({ answers: { 'files.changes': () => ({ files: many, truncated: true }) } });
  await settle();
  assert.equal(capped.all('[data-change-path]').length, 200);
  assert.equal(capped.q('[data-role="files-capped"]').textContent, 'Showing the first 200.');
  const failing = changes({ answers: { 'files.changes': (_, nth) => { if (nth === 1) throw refusal('not_reachable', 'folder'); return CHANGED; } } });
  await settle();
  assert.equal(failing.q('[data-role="files-problem"]').textContent, 'Your PC cannot open this project\'s folder right now.');
  failing.q('[data-action="retry-files"]').click();
  await settle();
  assert.equal(failing.all('[data-change-path]').length, 3);
});

test('a finished turn in this chat reads the changes again without redrawing what did not change', async () => {
  let answer = CHANGED;
  const w = changes({ answers: { 'files.changes': () => answer } });
  await settle();
  const row = w.q('[data-change-path="notes.txt"]');
  w.view.onEvent({ type: 'turn_finished', session_id: 'other' });
  w.view.onEvent({ type: 'turn_finished', session_id: 's1' });
  await settle();
  assert.equal(w.asked('files.changes').length, 2);
  assert.equal(w.q('[data-change-path="notes.txt"]'), row);
  answer = { files: CHANGED.files.slice(0, 1), truncated: false };
  w.view.onEvent({ type: 'turn_finished', session_id: 's1' });
  assert.ok(row.isConnected, 'what is there stays while it reads');
  await settle();
  assert.equal(w.all('[data-change-path]').length, 1);
  assert.match(w.q('[data-value="changes"]').textContent, /Changes 1/);
});

test('with the switch off only the chat\'s own edits are listed and All files is greyed out with why', async () => {
  const w = changes({ on: false, params: { own: OWN, tab: 'all' } });
  await settle();
  assert.deepEqual(w.calls, []);
  assert.equal(w.q('[data-value="all"]').disabled, true);
  assert.equal(w.q('[data-role="files-off"]').textContent, 'Turned off on your PC.');
  assert.equal(w.q('[data-role="outside-list"]'), null);
  assert.equal(w.all('[data-change-path]').length, 1);
  // The PC can also say so while the screen is open.
  const later = changes({ params: { own: OWN, tab: 'all' }, answers: { 'files.list': () => { throw refusal('desktop_only', 'files_off'); } } });
  await settle();
  assert.equal(later.q('[data-value="all"]').disabled, true);
  assert.equal(later.q('[data-value="changes"]').getAttribute('aria-checked'), 'true');
  assert.equal(later.q('[data-role="files-off"]').hidden, false);
  assert.equal(later.all('[data-change-path]').length, 1);
});

// ---- folders and find ----

const FOLDERS = {
  '': [{ name: 'src', kind: 'dir' }, { name: '.ssh', kind: 'dir', private: true }, { name: 'shortcut', kind: 'link' }, { name: '.env', kind: 'file', private: true }, { name: 'logo.png', kind: 'file' }],
  src: [{ name: 'cart', kind: 'dir' }, { name: 'math.js', kind: 'file' }],
  'src/cart': [],
};

const folders = (options = {}) => rig(createFilesView, {
  params: { tab: 'all', name: 'Bike shop', ...options.params },
  answers: {
    'files.changes': () => CHANGED,
    'files.list': ({ path = '' }) => ({ path, entries: FOLDERS[path], truncated: false }),
    ...options.answers,
  },
});

test('folders open in place, the steps go back up, and rows that do not open say why', async () => {
  const w = folders();
  await settle();
  const row = (path) => w.q(`[data-file-path="${path}"]`);
  assert.match(row('.env').textContent, /Private\. Opens only on your PC\./);
  assert.match(row('.ssh').textContent, /Private\. Opens only on your PC\./);
  assert.match(row('shortcut').textContent, /A link\. Opens only on your PC\./);
  for (const path of ['.env', '.ssh', 'shortcut']) {
    assert.equal(row(path).getAttribute('aria-disabled'), 'true');
    row(path).click();
  }
  await settle();
  assert.deepEqual(w.opened, []);
  assert.deepEqual(w.asked('files.list'), [{ session_id: 's1' }]);
  row('src').click();
  await settle();
  row('src/cart').click();
  await settle();
  assert.equal(w.q('[data-role="no-files"]').textContent, 'This folder is empty.');
  assert.equal(w.q('nav').getAttribute('aria-label'), 'Folders');
  assert.deepEqual(w.texts('nav button'), ['Bike shop', 'src', 'cart']);
  assert.equal(w.q('nav [aria-current]').textContent, 'cart');
  w.all('nav button')[1].click();
  await settle();
  assert.deepEqual(w.asked('files.list').at(-1), { session_id: 's1', path: 'src' });
  row('src/math.js').click();
  const [route, given] = w.opened[0];
  assert.equal(route, 'file');
  assert.equal(given.path, 'src/math.js');
  assert.equal(given.changed, true);
  assert.deepEqual([given.backTo.route, given.backTo.params.tab, given.backTo.params.path], ['files', 'all', 'src']);
  // Back from the file builds the screen again from those params: the same folder.
  const back = folders({ params: given.backTo.params });
  await settle();
  assert.deepEqual(back.asked('files.list'), [{ session_id: 's1', path: 'src' }]);
  assert.ok(back.q('[data-file-path="src/math.js"]'));
});

test('find shows the folder under each name, says when nothing matches, and Back returns to the same find', async () => {
  const w = folders({ answers: { 'files.find': ({ query }) => ({ results: query === 'math' ? [{ path: 'src/math.js' }] : [], truncated: false }) } });
  await settle();
  const control = w.q('.inv-text-field-control');
  const type = async (value) => {
    control.value = value;
    control.dispatchEvent(new w.dom.window.Event('input', { bubbles: true }));
    w.runTimers();
    await settle();
  };
  await type('math');
  assert.match(w.q('[data-file-path="src/math.js"]').textContent, /math\.js.*src/);
  assert.equal(w.q('nav'), null);
  w.q('[data-file-path="src/math.js"]').click();
  assert.equal(w.opened[0][1].backTo.params.query, 'math');
  await type('zzz');
  assert.equal(w.q('[data-role="no-files"]').textContent, 'No file called “zzz”.');
  await type('');
  assert.ok(w.q('nav'));
});

test('a folder answer that arrives after the person moved on is dropped', async () => {
  const slow = gate();
  const w = folders({ answers: { 'files.list': ({ path = '' }) => (path === 'src' ? slow.promise : { path, entries: FOLDERS[path], truncated: false }) } });
  await settle();
  w.q('[data-file-path="src"]').click();
  w.all('nav button')[0].click();
  await settle();
  slow.resolve({ path: 'src', entries: FOLDERS.src, truncated: false });
  await settle();
  assert.ok(w.q('[data-file-path="logo.png"]'));
  assert.equal(w.q('[data-file-path="src/math.js"]'), null);
});

// ---- one file ----

const file = (answer, params = {}, on = true) => rig(createFileView, {
  params: { path: 'src/math.js', name: 'Bike shop', ...params },
  answers: { 'files.read': typeof answer === 'function' ? answer : () => answer },
  on,
});

test('a text file is read only, numbered line by line, with its count, Wrap lines and the cut said', async () => {
  const w = file({ kind: 'text', text: `const a = "${HOSTILE}";\nexport default a;\n`, line_count: 2, truncated: true }, { changed: true, own: OWN });
  await settle();
  assert.deepEqual(w.headers[0], { title: 'math.js', sub: 'src' });
  assert.equal(w.all('.rp-line').length, 2);
  assert.equal(w.q('.rp-diffmeta').textContent, '2 lines');
  assert.equal(w.host.querySelector('img'), null);
  assert.match(w.q('[data-role="file-text"]').textContent, /onerror=alert/);
  assert.equal(w.q('[data-role="file-cut"]').textContent, 'Only the first part is shown. Open it on your PC to see the rest.');
  w.q('[data-action="toggle-wrap"]').click();
  assert.equal(w.q('[data-role="file-text"]').getAttribute('data-wrap'), 'true');
  w.button('See what changed').click();
  assert.deepEqual(w.opened, [['change', { session_id: 's1', path: 'src/math.js', own: OWN, backTo: BACK }]]);
});

test('a file opened before the changes were known asks once, and offers its change only when it has one', async () => {
  const answers = { 'files.read': () => ({ path: 'src/math.js', kind: 'text', text: 'a', line_count: 1, truncated: false }), 'files.changes': () => CHANGED };
  const w = rig(createFileView, { params: { path: 'src/math.js', changed: null }, answers });
  await settle();
  assert.ok(w.button('See what changed'));
  assert.equal(w.asked('files.changes').length, 1);
  const same = rig(createFileView, { params: { path: 'src/other.js', changed: null }, answers });
  await settle();
  assert.equal(same.button('See what changed'), undefined);
  const known = rig(createFileView, { params: { path: 'src/math.js', changed: false }, answers });
  await settle();
  assert.equal(known.asked('files.changes').length, 0);
});

test('a long file is built a piece per frame and stops when the screen is left', async () => {
  const text = Array.from({ length: 1200 }, (_, i) => `line ${i}`).join('\n');
  const frames = [];
  const answer = gate();
  const w = file(() => answer.promise);
  w.dom.window.requestAnimationFrame = (fn) => frames.push(fn);
  w.dom.window.cancelAnimationFrame = () => { frames.length = 0; };
  answer.resolve({ kind: 'text', text, line_count: 1200 });
  await settle();
  assert.equal(w.all('.rp-line').length, 500);
  frames.shift()();
  assert.equal(w.all('.rp-line').length, 1000);
  w.view.unmount();
  assert.equal(frames.length, 0);
  assert.equal(w.all('.rp-line').length, 1000);
});

test('a file that is not text, a private one and a switch turned off each say why', async () => {
  const picture = file({ kind: 'other' }, { path: 'logo.png' });
  await settle();
  assert.equal(picture.q('[data-role="not-text"]').textContent, 'This is not a text file. Open it on your PC.');
  const secret = file(() => { throw refusal('desktop_only', 'private_file'); });
  await settle();
  assert.equal(secret.q('[data-role="files-problem"]').textContent, 'Private. Opens only on your PC.');
  const off = file({ kind: 'text', text: 'x' }, {}, false);
  await settle();
  assert.deepEqual(off.calls, []);
  assert.equal(off.q('[data-role="files-off"]').textContent, 'Turned off on your PC.');
});

// ---- one change ----

const change = (answer, params = {}, on = true) => rig(createChangeView, {
  params: { path: 'src/math.js', ...params },
  answers: { 'files.change': typeof answer === 'function' ? answer : () => answer },
  on,
});
const whole = (w) => w.button('Open the whole file');

test('an uncommitted change is shown since the last commit, and the whole file opens from it', async () => {
  const files = { route: 'files', params: { name: 'Bike shop', tab: 'changes' } };
  const w = change({ path: 'src/math.js', exists: true, since: 'commit', diff: diff('src/math.js', HOSTILE) }, { backTo: files });
  await settle();
  assert.equal(w.q('[data-role="change-since"]').textContent, 'Since the last commit');
  assert.match(w.q('[data-role="diff"]').textContent, /onerror=alert/);
  assert.equal(w.host.querySelector('img'), null);
  whole(w).click();
  assert.deepEqual(w.opened, [['file', {
    session_id: 's1', path: 'src/math.js', changed: true, name: 'Bike shop', own: [], backTo: files,
  }]]);
});

test('stored edits are shown in order, and the whole file is greyed out when it cannot open', async () => {
  const diffs = ['one', 'two', 'three'].map((line) => diff('src/math.js', line));
  const w = change({ path: 'src/math.js', exists: false, since: 'edits', diffs });
  await settle();
  assert.deepEqual(w.texts('[data-role="change-since"]'), ['Edit 1 of 3', 'Edit 2 of 3', 'Edit 3 of 3']);
  assert.equal(w.all('[data-role="diff"]').length, 3);
  assert.equal(whole(w).disabled, true);
  assert.equal(w.q('[data-role="foot-reason"]').textContent, 'This file was deleted.');
  const picture = change({ path: 'logo.png', exists: true, kind: 'other' }, { path: 'logo.png' });
  await settle();
  assert.equal(picture.q('[data-role="not-text"]').textContent, 'This is not a text file. Open it on your PC.');
  assert.equal(picture.q('[data-role="diff"]'), null);
});

test('with the switch off a change shows the chat\'s own stored diff and the whole file is greyed out', async () => {
  for (const [on, answer] of [[false, {}], [true, () => { throw refusal('desktop_only', 'files_off'); }]]) {
    const w = change(answer, { own: OWN }, on);
    await settle();
    assert.match(w.q('[data-role="diff"]').textContent, /ownLine\(\)/);
    assert.equal(whole(w).disabled, true);
    assert.equal(w.q('[data-role="foot-reason"]').textContent, 'Turned off on your PC.');
  }
});

test('hostile file and folder names stay text', async () => {
  const w = folders({
    params: { name: HOSTILE },
    answers: { 'files.list': () => ({ entries: [{ name: HOSTILE, kind: 'dir' }, { name: `${HOSTILE}.js`, kind: 'file' }] }) },
  });
  await settle();
  assert.equal(w.host.querySelector('img'), null);
  assert.match(w.q('[data-role="tree"]').textContent, /onerror=alert/);
  w.all('[data-role="tree"] button')[0].click();
  await settle();
  assert.equal(w.host.querySelector('img'), null);
  assert.deepEqual(w.texts('nav button'), [HOSTILE, HOSTILE]);
});
