'use strict';
// new-test-file: row 223 L73/L74.2. renderer-team-project-attachments.js is a new module (the files of a sent ask and of a side-thread reply, drawn
// and fetched lazily); its rows, thread and reply-box wiring is tested here beside it, because the existing test files for those surfaces are at the line cap.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const action = require('../renderer/inventory/action-button');
const att = require('../renderer/team/renderer-team-project-attachments');
const attach = require('../renderer/team/renderer-team-attach');
const projectRows = require('../renderer/team/renderer-team-project-rows');
const messageRow = require('../renderer/team/renderer-team-message-row');
const tl = require('../renderer/team/renderer-team-project-timeline');
const thread = require('../renderer/team/renderer-team-project-thread');

globalThis.inventory = { actionButton: action.actionButton || action };

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const flush = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const rec = (id, over = {}) => ({ id, kind: 'image', display_name: id + '.png', mime_type: 'image/png', size_bytes: 1000, ...over });
const textRec = (id, over = {}) => ({ id, kind: 'text', display_name: id + '.txt', mime_type: 'text/plain', size_bytes: 500, ...over });

// What the host answers a read: a picture or three lines, unless the test says otherwise (`answers`: id -> answer or function).
function fakeNet() {
  const net = { calls: [], pending: [], answers: new Map(), hold: false, inflight: 0, peak: 0 };
  const defaults = (method) => (method === 'conversationAttachmentText' ? { ok: true, lines: ['one', 'two', 'three'] } : { ok: true, data_url: PNG });
  net.call = (method, payload) => {
    net.calls.push([method, payload]);
    net.inflight += 1;
    net.peak = Math.max(net.peak, net.inflight);
    return new Promise((resolve) => {
      const finish = () => {
        net.inflight -= 1;
        const own = net.answers.get(payload.attachment_id);
        resolve(typeof own === 'function' ? own() : own || defaults(method));
      };
      if (net.hold) net.pending.push(finish); else setImmediate(finish);
    });
  };
  net.idsOf = (method) => net.calls.filter(([m]) => m === method).map(([, p]) => p.attachment_id);
  return net;
}

// A jsdom page with a scroll container 600 px tall; a frame's top comes from `tops[id]` (everything else is at 0).
function mount(over = {}) {
  const dom = new JSDOM('<!doctype html><body><div class="team-conv__scroll"><div id="root"></div></div></body>', { pretendToBeVisual: true });
  const win = dom.window;
  const tops = {};
  win.Element.prototype.getBoundingClientRect = function rect() {
    if (this.classList.contains('team-conv__scroll')) return { top: 0, bottom: 600, height: 600 };
    const id = this.dataset.attFrame || this.dataset.attPeek || this.dataset.attFile;
    const top = id && tops[id] !== undefined ? tops[id] : 0;
    return { top, bottom: top + 100, height: 100 };
  };
  const root = win.document.getElementById('root');
  const net = fakeNet();
  const state = { online: true, changed: 0 };
  const files = att.createAttachments({ teamId: 'team_t', projectId: 'project_p', sessionId: 'sess_s', call: net.call, online: () => state.online,
    changed: () => { state.changed += 1; }, ...over });
  // Draws each owner's block into the root as a row would, and returns the root.
  const put = (blocks) => { root.innerHTML = Object.entries(blocks).map(([owner, list]) => '<div class="team-msg">' + files.html(owner, list) + '</div>').join(''); return root; };
  return { win, root, net, state, tops, files, put };
}
const frame = (root, id) => root.querySelector('[data-att-frame="' + id + '"]');

// ------------------------------------------------------------ markup

test('markup: one picture is a fixed frame, several are a wrapping row, a text file is a line with its peek; no bytes in the markup', () => {
  const m = mount();
  const one = m.put({ 'msg:m1': [rec('p1')] });
  assert.equal(one.querySelector('.team-files .team-imgs').dataset.many, 'false');
  assert.equal(one.querySelectorAll('[data-att-frame]').length, 1);
  assert.equal(one.querySelector('.team-file'), null);
  const many = m.put({ 'msg:m1': [rec('p1'), rec('p2'), rec('p3'), textRec('t1')] });
  assert.equal(many.querySelector('.team-imgs').dataset.many, 'true');
  assert.equal(many.querySelectorAll('[data-att-frame]').length, 3);
  const line = many.querySelector('.team-file[data-att-file="t1"]');
  assert.equal(line.querySelector('.team-file__name').textContent, 't1.txt');
  assert.equal(line.querySelector('.team-file__meta').textContent, 'Text · 500 B');
  assert.ok(many.querySelector('.team-peek[data-att-peek="t1"]'));
  assert.ok(many.querySelector('.team-imgs').compareDocumentPosition(line) & 4, 'pictures first, then the file lines');
  const html = m.files.html('msg:m1', [rec('p1')]);
  assert.doesNotMatch(html, /data:|src=/);
  assert.equal(m.files.html('msg:m1', []), '');
  assert.equal(m.files.html('msg:m1', undefined), '');
});

test('markup: a text file over 64 KiB has no peek; a hostile name is one escaped line; a bad id or shape is skipped; at most 4 per row', () => {
  const m = mount();
  assert.equal(m.put({ a: [textRec('big', { size_bytes: 65537 })] }).querySelector('[data-att-peek]'), null);
  assert.ok(m.put({ a: [textRec('edge', { size_bytes: 65536 })] }).querySelector('[data-att-peek]'));
  const hostile = 'dir/..\\<img src=x onerror=alert(1)>\n' + String.fromCharCode(0x202e) + 'evil' + String.fromCharCode(0x2028) + '"\'&.txt';
  const root = m.put({ a: [textRec('h1', { display_name: hostile })] });
  assert.equal(root.querySelector('img'), null, 'the name is text');
  const name = root.querySelector('.team-file__name');
  assert.equal(name.getAttribute('dir'), 'auto');
  assert.ok(![...name.textContent].some((ch) => ch === '\n' || ch === '\r' || ch === String.fromCharCode(0x2028) || ch === String.fromCharCode(0x202e)), 'one line, no bidi');
  assert.ok(!name.textContent.includes('/') && !name.textContent.includes('\\'), 'no path separators');
  const long = m.put({ a: [textRec('h2', { display_name: 'x'.repeat(500) + '.txt' })] }).querySelector('.team-file__name').textContent;
  assert.ok([...long].length <= 90, 'a name is cut');
  const bad = [rec('a b'), rec('../x'), rec(''), rec('x'.repeat(129)), rec(5), { ...rec('k1'), kind: 'video' }, { ...rec('k2'), display_name: 7 }, { ...rec('k3'), size_bytes: -1 }, null, 'str', rec('good')];
  const shown = m.put({ a: bad });
  assert.deepEqual([...shown.querySelectorAll('[data-att-frame]')].map((el) => el.dataset.attFrame), ['good']);
  assert.equal(m.files.html('a', [rec('a b'), rec('../x')]), '');
  const six = m.put({ a: [rec('s1'), rec('s2'), rec('s3'), rec('s4'), rec('s5'), textRec('s6')] });
  assert.deepEqual([...six.querySelectorAll('[data-att-frame]')].map((el) => el.dataset.attFrame), ['s1', 's2', 's3', 's4']);
  assert.equal(m.put({ a: [rec('d1'), rec('d1')] }).querySelectorAll('[data-att-frame]').length, 1, 'a repeated id is drawn once');
});

// ------------------------------------------------------------ fetching

test('nothing is fetched until hydrate asks; the picture\'s bytes arrive after the patch, never in the markup', async () => {
  const m = mount();
  const root = m.put({ a: [rec('p1'), textRec('t1')] });
  await flush();
  assert.equal(m.net.calls.length, 0);
  m.files.hydrate(root);
  await flush();
  assert.deepEqual(m.net.calls, [
    ['conversationAttachmentImage', { team_id: 'team_t', project_id: 'project_p', session_id: 'sess_s', attachment_id: 'p1' }],
    ['conversationAttachmentText', { team_id: 'team_t', project_id: 'project_p', session_id: 'sess_s', attachment_id: 't1', peek: true, name: 't1.txt' }],
  ]);
  assert.equal(root.querySelector('[data-att-frame="p1"] img').src, PNG);
  assert.equal(root.querySelector('.team-peek').textContent, 'one\ntwo\nthree');
  assert.equal(root.querySelector('img').getAttribute('alt'), 'p1.png', 'no viewer here: a plain picture named by its alt');
});

test('only what is within the viewport and one screen more is fetched; scrolling asks for the rest, once per animation frame', async () => {
  const m = mount();
  m.tops.a = 0; m.tops.b = 1100; m.tops.c = 1300;
  const root = m.put({ x: [rec('a'), rec('b'), rec('c')] });
  m.files.hydrate(root);
  await flush();
  assert.deepEqual(m.net.idsOf('conversationAttachmentImage'), ['a', 'b']);
  m.tops.c = 900;
  const scroll = m.win.document.querySelector('.team-conv__scroll');
  scroll.dispatchEvent(new m.win.Event('scroll'));
  scroll.dispatchEvent(new m.win.Event('scroll'));
  await new Promise((resolve) => setTimeout(resolve, 60));
  await flush();
  assert.deepEqual(m.net.idsOf('conversationAttachmentImage'), ['a', 'b', 'c']);
});

test('at most 3 reads are out at once, and each id is asked for once', async () => {
  const m = mount();
  m.net.hold = true;
  const root = m.put({ a: [rec('p1'), rec('p2'), rec('p3'), rec('p4')], b: [rec('p5'), rec('p6')] });
  m.files.hydrate(root);
  await flush();
  assert.equal(m.net.calls.length, 3);
  m.net.pending.shift()();
  await flush();
  assert.equal(m.net.calls.length, 4);
  assert.ok(m.net.peak <= 3, 'never more than 3 in flight');
  m.net.hold = false;
  while (m.net.pending.length) m.net.pending.shift()();
  await flush();
  m.files.hydrate(root);
  m.files.hydrate(root);
  await flush();
  assert.deepEqual(m.net.idsOf('conversationAttachmentImage').sort(), ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
  assert.ok(m.net.peak <= 3);
});

test('the cache is bounded; the picture longest out of view goes first and comes back when it is near again', async () => {
  const m = mount();
  const big = 'data:image/png;base64,' + 'A'.repeat(9 * 1024 * 1024);
  m.net.answers.set('A', { ok: true, data_url: big });
  m.net.answers.set('B', { ok: true, data_url: big });
  m.net.answers.set('C', { ok: true, data_url: big });
  const root = m.put({ x: [rec('A'), rec('B'), rec('C')] });
  const view = async (tops) => { Object.assign(m.tops, tops); m.files.hydrate(root); await flush(); };
  await view({ A: 0, B: 3000, C: 4000 });
  await view({ A: -2000, B: 0, C: 4000 });
  assert.deepEqual(m.files._state().cached, ['A', 'B']);
  await view({ A: -2000, B: -2000, C: 0 });
  assert.deepEqual(m.files._state().cached, ['B', 'C'], 'A, the one longest out of view, was dropped');
  assert.ok(m.files._state().total <= att.CACHE_MAX);
  assert.equal(frame(root, 'A').querySelector('img'), null, 'bytes that are gone are not drawn');
  await view({ A: 0, B: -2000, C: -2000 });
  assert.deepEqual(m.net.idsOf('conversationAttachmentImage').filter((id) => id === 'A'), ['A', 'A']);
  assert.ok(m.files._state().total <= att.CACHE_MAX);
});

test('the peeks are bounded at 64: the one longest out of view goes', async () => {
  const m = mount();
  const list = Array.from({ length: 70 }, (_, i) => textRec('t' + i));
  for (let i = 0; i < 70; i += 1) {
    Object.assign(m.tops, Object.fromEntries(list.map((r) => [r.id, -5000])));
    m.tops['t' + i] = 0;
    const root = m.put({ ['o' + i]: [list[i]] });
    m.files.hydrate(root);
    await flush();
  }
  assert.equal(m.files._state().peeks, att.PEEKS_MAX);
});

// ------------------------------------------------------------ states in words

test('a failed read says so in the frame with Try again; Try again asks once more and shows the picture', async () => {
  const m = mount();
  m.net.answers.set('p1', { ok: false, error: { code: '', reason: 'team_request_timeout' } });
  const root = m.put({ a: [rec('p1')] });
  m.files.hydrate(root);
  await flush();
  assert.match(frame(root, 'p1').textContent, /Could not show this picture\./);
  const retry = frame(root, 'p1').querySelector('button');
  assert.equal(retry.textContent.trim(), 'Try again');
  assert.ok(retry.title && retry.getAttribute('aria-label'), 'labelled for keyboard and screen reader');
  m.files.hydrate(root);
  await flush();
  assert.equal(m.net.calls.length, 1, 'a failed id is not asked again on its own');
  m.net.answers.delete('p1');
  retry.click();
  await flush();
  assert.equal(m.net.calls.length, 2);
  assert.equal(frame(root, 'p1').querySelector('img').src, PNG);
});

test('a file the host no longer has says so and is not asked again', async () => {
  const m = mount();
  m.net.answers.set('p1', { ok: false, error: { code: '', reason: 'attachment_reference_not_found' } });
  const root = m.put({ a: [rec('p1')] });
  m.files.hydrate(root);
  await flush();
  assert.match(frame(root, 'p1').textContent, /This file is no longer available\./);
  assert.equal(frame(root, 'p1').querySelector('button'), null);
  m.files.hydrate(root);
  await flush();
  assert.equal(m.net.calls.length, 1);
});

test('offline nothing is asked and the frame says it will show when back online; the next hydrate after reconnect fetches', async () => {
  const m = mount();
  m.state.online = false;
  const root = m.put({ a: [rec('p1'), textRec('t1')] });
  m.files.hydrate(root);
  await flush();
  assert.equal(m.net.calls.length, 0);
  assert.match(frame(root, 'p1').textContent, /Offline\. It will show when you are back online\./);
  assert.ok(root.querySelector('.team-peek').hidden, 'a peek never read is not drawn offline');
  m.state.online = true;
  m.files.hydrate();
  await flush();
  assert.deepEqual(m.net.idsOf('conversationAttachmentImage'), ['p1']);
  assert.equal(frame(root, 'p1').querySelector('img').src, PNG);
  assert.equal(root.querySelector('.team-peek').hidden, false);
});

test('a picture main refuses as not an image becomes a file line', async () => {
  const m = mount();
  m.net.answers.set('p1', { ok: false, error: { code: '', reason: 'team_attachment_not_image' } });
  const root = m.put({ a: [rec('p1'), rec('p2')] });
  m.files.hydrate(root);
  await flush();
  assert.equal(frame(root, 'p1'), null);
  assert.equal(root.querySelector('.team-file[data-att-file="p1"] .team-file__name').textContent, 'p1.png');
  assert.ok(frame(root, 'p2'));
  assert.equal(m.state.changed, 1, 'the owner is told, so its row is drawn again with the file line');
  assert.equal(m.files.html('a', [rec('p1')]).includes('data-att-frame'), false, 'and the markup now draws it as a file');
});

test('a peek main refuses as not text, or too large, goes away and leaves the name', async () => {
  const m = mount();
  m.net.answers.set('t1', { ok: false, error: { code: '', reason: 'team_attachment_not_text' } });
  const root = m.put({ a: [textRec('t1')] });
  m.files.hydrate(root);
  await flush();
  assert.ok(root.querySelector('.team-peek').hidden);
  assert.equal(root.querySelector('.team-file__name').textContent, 't1.txt');
});

test('a peek is text: markup in it is not markup', async () => {
  const m = mount();
  m.net.answers.set('t1', { ok: true, lines: ['<b>x</b>', 'a\u0007b', 'three'] });
  const root = m.put({ a: [textRec('t1')] });
  m.files.hydrate(root);
  await flush();
  assert.equal(root.querySelector('.team-peek b'), null);
  assert.equal(root.querySelector('.team-peek').textContent, '<b>x</b>\nab\nthree');
});

test('a late answer after dispose is ignored; dispose drops the cache and the listeners', async () => {
  const m = mount();
  m.net.hold = true;
  const root = m.put({ a: [rec('p1'), textRec('t1')] });
  m.files.hydrate(root);
  await flush();
  assert.equal(m.net.calls.length, 2);
  m.files.dispose();
  m.net.pending.splice(0).forEach((finish) => finish());
  await flush();
  assert.equal(root.querySelector('img'), null);
  assert.equal(m.state.changed, 0);
  assert.deepEqual(m.files._state(), { cached: [], total: 0, running: 0, queued: 0, peeks: 0, views: 0 });
  assert.equal(m.files.html('a', [rec('p1')]), '');
  m.files.hydrate(root);
  await flush();
  assert.equal(m.net.calls.length, 2, 'a disposed instance asks for nothing');
});

// ------------------------------------------------------------ the viewer

test('a picture opens the image viewer with Save as and non-GIF Copy actions (C4)', async (t) => {
  const opened = [], saved = [], clip = [];
  globalThis.rendererImageViewerController = { open: (arg) => { opened.push(arg); return Promise.resolve(true); } };
  t.after(() => { delete globalThis.rendererImageViewerController; });
  const m = mount();
  m.win.jennyShell = { dialog: { saveFile: async (p) => { saved.push(p); return { canceled: false, path: 'C:/out.png' }; } } };
  m.win.ClipboardItem = function ClipboardItem(map) { this.map = map; };
  Object.defineProperty(m.win.navigator, 'clipboard', { configurable: true, value: { write: async (items) => { clip.push(items); } } });
  const root = m.put({ a: [rec('p1'), rec('p2', { mime_type: 'image/gif', display_name: 'p2.gif' })] });
  m.files.hydrate(root);
  await flush();
  const buttons = [...root.querySelectorAll('button[data-att-act="open"]')];
  assert.equal(buttons.length, 2);
  buttons[0].click();
  assert.deepEqual([opened.length, opened[0].index, typeof opened[0].items[0].actions['save-as'], typeof opened[0].items[0].actions.copy, opened[0].items[1].actions.copy], [1, 0, 'function', 'function', undefined]);
  assert.deepEqual([(await opened[0].items[0].actions['save-as']()).ok, saved[0].encoding, (await opened[0].items[0].actions.copy()).ok, clip.length], [true, 'base64', true, 1]);
});

test('C4: text attachment preview, Copy, Download, and right-click context menu on images and text', async (t) => {
  const shownMenus = [], saved = [], copied = [];
  globalThis.inventoryContextMenu = { show: (opts) => shownMenus.push(opts), hide: () => {} };
  t.after(() => { delete globalThis.inventoryContextMenu; });
  const m = mount();
  m.win.jennyShell = { clipboard: { writeText: async (v) => { copied.push(v); } }, dialog: { saveFile: async (p) => { saved.push(p); return { canceled: false, path: 'C:/t1.txt' }; } } };
  m.net.answers.set('t1', () => ({ ok: true, lines: ['one', 'two'], text: 'full <b>body</b>\nline 2', truncated: true, total_bytes: 500 }));
  const root = m.put({ a: [rec('p1'), textRec('t1')] });
  m.files.hydrate(root);
  await flush();
  root.querySelector('.team-file__open').click();
  await flush();
  const full = root.querySelector('[data-att-full="t1"]');
  assert.deepEqual([full.hidden, full.querySelector('pre').textContent, full.querySelector('b')], [false, 'full <b>body</b>\nline 2', null]);
  root.querySelector('[data-att-act="copy-text"]').click();
  root.querySelector('[data-att-act="download-text"]').click();
  await flush();
  assert.deepEqual([copied, saved[0].content], [['full <b>body</b>\nline 2'], 'full <b>body</b>\nline 2']);
  root.querySelector('.team-file[data-att-file="t1"]').dispatchEvent(new m.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  frame(root, 'p1').dispatchEvent(new m.win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  assert.deepEqual(shownMenus.map((o) => o.items.map((i) => i.value)), [['preview', 'copy', 'download'], ['view', 'copy', 'download']]);
});

// ------------------------------------------------------------ the rows

function rowsFixture(files) {
  return projectRows.createRows({ nameOf: () => 'Maya', markdown: (text) => '<p>' + text.replace(/</g, '&lt;') + '</p>', timeText: messageRow.timeText, dayLabel: () => 'Day', files });
}
const prompt = (attachments) => tl.groupTurns([{ id: 'u1', role: 'user', kind: 'message', content: 'Look at these', status: 'complete', timestamp: '2026-12-07T10:00:00.000Z',
  author: { kind: 'member', member_id: 'member_maya' }, ...(attachments ? { attachments } : {}) }]);

test('a prompt row draws its files under the text, and its cached markup changes with them', () => {
  const m = mount();
  const rows = rowsFixture(m.files);
  const first = rows.html(prompt([rec('p1')]));
  assert.match(first, /data-att-frame="p1"/);
  assert.match(first, /data-att-owner="msg:u1"/);
  assert.equal(rows.html(prompt([rec('p1')])), first, 'the same files: the same cached row');
  const second = rows.html(prompt([rec('p1'), textRec('t1')]));
  assert.notEqual(second, first);
  assert.match(second, /data-att-file="t1"/);
  const none = rows.html(prompt(null));
  assert.doesNotMatch(none, /team-files/);
  const body = new JSDOM('<body></body>').window.document.body;
  body.innerHTML = second;
  const text = body.querySelector('.team-msg__text');
  assert.ok(text.compareDocumentPosition(body.querySelector('.team-files')) & 4, 'the files come after the text');
  assert.doesNotMatch(rowsFixture(null).html(prompt([rec('p1')])), /team-files/, 'no module, no files');
});

// ------------------------------------------------------------ the thread

const ROOT = 'm_root';
const DOT = 'member_dot';
const MAYA = 'member_maya';
const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const reply = (id, member_id, text, over = {}) => ({ id, author: { kind: 'member', member_id }, text, created_at: '2026-12-07T10:0' + id.slice(-1) + ':00.000Z', edited_at: null, edits: [], reactions: {}, deleted: null, ...over });
const threadAnswer = (replies, rev = 5) => ({ ok: true, rev, thread: { root_id: ROOT, root_kind: 'message', created_at: '2026-12-07T10:00:00.000Z', reply_count: replies.length, last_reply_at: '2026-12-07T10:09:00.000Z', replies } });
let stages = 0;

function fakeStage() {
  const s = { teamId: 'team_t', key: 'sess_att' + (stages += 1), picks: [], uploads: [], cancels: [], pickAnswer: { ok: true, files: [] } };
  s.pick = async (room) => { s.picks.push(room); return s.pickAnswer; };
  s.upload = async (file) => { s.uploads.push(file); return { ok: true, attachment: { id: 'att_' + s.key + '_' + s.uploads.length } }; };
  s.cancel = async (id) => { s.cancels.push(id); return { ok: true }; };
  return s;
}
const shot = (name = 'a.png') => ({ name, type: 'image/png', size: 3, bytes: [1, 2, 3] });

async function openThread(t, { replies = [reply('r1', MAYA, 'Hello')], write = true, withStage = true, files = true } = {}) {
  const net = fakeNet();
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>', { pretendToBeVisual: true });
  const doc = dom.window.document;
  const host = doc.getElementById('host');
  const calls = [];
  const answers = { conversationThreadRead: threadAnswer(replies), conversationThreadPost: { ok: true, rev: 6 } };
  const call = async (method, payload) => { calls.push([method, payload]); const a = answers[method]; return typeof a === 'function' ? a(payload) : a; };
  const filesApi = att.createAttachments({ teamId: 'team_t', projectId: 'project_p', sessionId: 'sess_s', call: net.call, online: () => true });
  const stage = fakeStage();
  const state = { write, online: true };
  const panel = thread.createThreadPanel({ host, doc, call, counts: thread.createThreadCounts(), me: () => DOT, mayWrite: () => state.write, online: () => state.online,
    nameOf: (id) => ({ [DOT]: 'Dot', [MAYA]: 'Maya' })[id] || '', roleOf: () => '', timeText: () => '10:05', markdown: (text) => '<p>' + esc(text) + '</p>',
    errorText: (e) => 'Refused: ' + (e && e.reason), rootInfo: () => ({ what: 'Maya’s message', text: 'Root' }), onBring: () => {}, createReactions: null,
    ...(files ? { files: filesApi } : {}), ...(withStage ? { stage } : {}) });
  t.after(() => { panel.dispose(); filesApi.dispose(); attach.disposeAll(); });
  panel.open(ROOT, 'message');
  await flush();
  calls.length = 0;
  const q = (selector) => host.querySelector(selector);
  const type = (text) => { const box = q('.team-composer__input'); box.value = text; box.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
  return { dom, host, calls, answers, panel, net, stage, state, q, type, window: dom.window, filesApi,
    posts: () => calls.filter(([method]) => method === 'conversationThreadPost').map(([, payload]) => payload) };
}

test('a reply with files draws them under its text through the shared module, and fetches them only when hydrated near', async (t) => {
  const r = await openThread(t, { replies: [reply('r1', MAYA, 'See these', { attachments: [rec('f1'), textRec('f2')] }), reply('r2', DOT, 'No files'),
    reply('r3', MAYA, '', { deleted: { by: MAYA, at: '2026-12-07T10:04:00.000Z' }, attachments: [rec('gone')] })] });
  const rowOne = r.q('.team-msg[data-message-id="r1"]');
  assert.ok(rowOne.querySelector('.team-files [data-att-frame="f1"]'));
  assert.ok(rowOne.querySelector('.team-files [data-att-file="f2"]'));
  assert.ok(rowOne.querySelector('.team-msg__text').compareDocumentPosition(rowOne.querySelector('.team-files')) & 4, 'under the text');
  assert.equal(r.q('.team-msg[data-message-id="r2"] .team-files'), null);
  assert.equal(r.q('.team-msg[data-message-id="r3"] .team-files'), null, 'a deleted reply has none');
  await flush();
  assert.ok(r.net.idsOf('conversationAttachmentImage').includes('f1'), 'drawn, then hydrated');
  assert.equal(r.net.idsOf('conversationAttachmentImage').includes('gone'), false);
});

test('the reply box stages files, sends their ids with the text, clears the chips on ok, and sends no ids when it has none', async (t) => {
  const r = await openThread(t);
  const attachButton = r.q('[data-thread-action="attach"]');
  assert.ok(attachButton, 'an Attach control');
  assert.ok(attachButton.title && attachButton.getAttribute('aria-label') === 'Attach files', 'the box\'s words');
  r.stage.pickAnswer = { ok: true, files: [shot()] };
  attachButton.click();
  await flush();
  assert.deepEqual(r.stage.picks, [4]);
  assert.equal(r.stage.uploads.length, 1);
  const chips = r.host.querySelectorAll('.attachment-chip');
  assert.equal(chips.length, 1);
  assert.equal(chips[0].querySelector('.attachment-chip-name').textContent, 'a.png');
  assert.equal(r.q('.team-staged').getAttribute('aria-label'), 'Files for this reply');
  r.type('see this');
  r.q('[data-thread-action="reply"]').click();
  await flush();
  assert.deepEqual(r.posts(), [{ root_id: ROOT, root_kind: 'message', text: 'see this', attachment_ids: [r.stage.uploads.length ? 'att_' + r.stage.key + '_1' : ''] }]);
  assert.equal(r.host.querySelectorAll('.attachment-chip').length, 0, 'sent: the chips go');
  r.calls.length = 0;
  r.type('plain words');
  r.q('[data-thread-action="reply"]').click();
  await flush();
  assert.equal(Object.hasOwn(r.posts()[0], 'attachment_ids'), false);
});

test('a refused reply keeps its chips and says the reason; a reason with no table sentence still has words', async (t) => {
  const r = await openThread(t);
  r.stage.pickAnswer = { ok: true, files: [shot()] };
  r.q('[data-thread-action="attach"]').click();
  await flush();
  r.answers.conversationThreadPost = { ok: false, error: { code: '', reason: 'attachment_not_owned' } };
  r.type('x');
  r.q('[data-thread-action="reply"]').click();
  await flush();
  assert.equal(r.host.querySelectorAll('.attachment-chip').length, 1);
  assert.equal(r.q('.team-composer__hint').textContent, 'Refused: attachment_not_owned');
  for (const reason of ['attachment_file_invalid', 'image_selection_limit', 'text_selection_limit', 'attachment_selection_limit']) {
    r.answers.conversationThreadPost = { ok: false, error: { code: '', reason } };
    r.q('[data-thread-action="reply"]').click();
    await flush();
    assert.equal(r.host.querySelectorAll('.attachment-chip').length, 1, reason);
    const said = r.q('.team-composer__hint').textContent;
    assert.ok(said && !said.startsWith('Refused:'), reason + ': ' + said);
  }
});

test('the fifth file is refused with a sentence; files alone do not send; a chip\'s remove is labelled and gives the focus back to the box', async (t) => {
  const r = await openThread(t);
  r.stage.pickAnswer = { ok: true, files: ['a', 'b', 'c', 'd', 'e'].map((n) => shot(n + '.png')) };
  r.q('[data-thread-action="attach"]').click();
  await flush();
  assert.equal(r.host.querySelectorAll('.attachment-chip').length, thread.REPLY_FILES_MAX);
  assert.equal(thread.REPLY_FILES_MAX, 4);
  assert.match(r.host.querySelector('.team-staged__note').textContent, /up to 4 files\. 1 was not added\./);
  assert.equal(r.q('[data-thread-action="attach"]').disabled, true, 'full: greyed with its reason');
  assert.match(r.q('[data-thread-action="attach"]').title, /4 files/);
  r.q('[data-thread-action="reply"]').click();
  await flush();
  assert.deepEqual(r.posts(), [], 'a reply still needs words');
  const remove = r.q('[data-thread-action="attach-remove"]');
  assert.match(remove.getAttribute('aria-label'), /^Remove a\.png/);
  assert.ok(remove.title);
  remove.focus();
  remove.click();
  await flush();
  assert.equal(r.host.querySelectorAll('.attachment-chip').length, 3);
  assert.equal(r.dom.window.document.activeElement, r.q('.team-composer__input'), 'focus returns to the box');
  assert.equal(r.q('[data-thread-action="attach"]').disabled, false);
});

test('files wait in memory per thread and are not part of the draft; the post waits while they upload', async (t) => {
  const r = await openThread(t);
  let release;
  r.stage.upload = (file) => { r.stage.uploads.push(file); return new Promise((resolve) => { release = () => resolve({ ok: true, attachment: { id: 'att_slow' } }); }); };
  r.stage.pickAnswer = { ok: true, files: [shot()] };
  r.q('[data-thread-action="attach"]').click();
  await flush();
  r.type('words');
  r.q('[data-thread-action="reply"]').click();
  await flush();
  assert.deepEqual(r.posts(), []);
  assert.match(r.q('.team-composer__hint').textContent, /Waiting for 1 file to finish uploading/);
  release();
  await flush();
  r.q('[data-thread-action="reply"]').click();
  await flush();
  assert.deepEqual(r.posts().map((p) => p.attachment_ids), [['att_slow']]);
});

test('a reader sees the files but has no attach control; so has the edit box of a reply', async (t) => {
  const reader = await openThread(t, { write: false, replies: [reply('r1', MAYA, 'See', { attachments: [rec('f1')] })] });
  assert.ok(reader.q('[data-att-frame="f1"]'));
  assert.equal(reader.q('[data-thread-action="attach"]'), null);
  assert.ok(reader.q('.team-col-thread__locked'));

  const writer = await openThread(t, { replies: [reply('r1', DOT, 'Mine', { attachments: [rec('f1')] })] });
  assert.ok(writer.q('[data-thread-action="attach"]'));
  const more = writer.q('.team-msg[data-message-id="r1"] [data-team-msg-action="more"]');
  const shown = [];
  globalThis.inventoryContextMenu = { show: (opts) => shown.push(opts), hide: () => {} };
  t.after(() => { delete globalThis.inventoryContextMenu; });
  more.click();
  shown[0].onHide();
  shown[0].items.find((i) => i.value === 'edit').action();
  assert.ok(writer.q('.team-edit'));
  assert.equal(writer.q('.team-edit [data-thread-action="attach"]'), null, 'editing never changes a reply\'s files');
  assert.ok(writer.q('.team-msg[data-message-id="r1"] [data-att-frame="f1"]'), 'its files still show');
});

test('the thread panel without a stage draws no attach control and still shows files', async (t) => {
  const r = await openThread(t, { withStage: false, replies: [reply('r1', MAYA, 'See', { attachments: [rec('f1')] })] });
  assert.equal(r.q('[data-thread-action="attach"]'), null);
  assert.ok(r.q('[data-att-frame="f1"]'));
});

// ------------------------------------------------------------ in a conversation (every call must pass main's own payload check)

const host = require('./helpers/team-project-renderer-host');
const { mount: mountConversation } = require('./helpers/team-conversation-mount');

const R1 = 'thr_' + '0'.repeat(25) + '1';
const T = '2026-11-12T10:40:00.000Z';
const sentAsk = (attachments) => host.message('u1', 'user', 'Look at these', { author: { kind: 'member', member_id: host.DOT }, turn_id: 'turn_1', timestamp: '2026-11-12T10:31:00.000Z', attachments });
const answerTo = host.message('a1', 'assistant', 'Seen.', { kind: undefined, turn_id: 'turn_1', timestamp: '2026-11-12T10:31:05.000Z' });
const click = (m, el) => el.dispatchEvent(new m.window.MouseEvent('click', { bubbles: true, cancelable: true }));
const threadOf = (rec2, files) => ({ ok: true, rev: 3, thread: { root_id: 'u1', root_kind: 'message', created_at: T, reply_count: 1, last_reply_at: T,
  replies: [{ id: R1, author: { kind: 'member', member_id: host.MAYA }, text: 'Nice', created_at: T, edited_at: null, edits: [], reactions: {}, deleted: null, attachments: files, ...rec2 }] } });

test('a conversation draws a sent ask\'s files under its prompt and fetches them with its own ids', async (t) => {
  const m = mountConversation(t, { open: { ok: true, snapshot: host.snapshot({ messages: [sentAsk([rec('p1'), textRec('t1')]), answerTo] }) },
    answers: { conversationAttachmentImage: { ok: true, data_url: PNG }, conversationAttachmentText: { ok: true, lines: ['x = 1', 'y = 2', 'z = 3'] } } });
  await host.flush();
  await flush();
  const prompt = m.q('[data-conv-region="log"] .team-msg[data-message-id="u1"]');
  assert.ok(prompt.querySelector('.team-msg__text').compareDocumentPosition(prompt.querySelector('.team-files')) & 4, 'under the text');
  assert.equal(prompt.querySelector('[data-att-frame="p1"] img').src, PNG);
  assert.equal(prompt.querySelector('.team-file__name').textContent, 't1.txt');
  assert.equal(prompt.querySelector('.team-peek').textContent, 'x = 1\ny = 2\nz = 3');
  assert.deepEqual(m.sent('conversationAttachmentImage'), [{ team_id: host.OTHER, project_id: host.P1, session_id: host.S1, attachment_id: 'p1' }]);
  assert.deepEqual(m.sent('conversationAttachmentText'), [{ team_id: host.OTHER, project_id: host.P1, session_id: host.S1, attachment_id: 't1', peek: true, name: 't1.txt' }]);
  assert.equal(m.q('[data-conv-region="log"] .team-msg[data-turn-id="turn_1"] .team-files'), null, 'Jenny\'s row has none');
});

test('a thread opened in a conversation shows a reply\'s files, and its box stages, uploads and posts files with the conversation\'s ids', async (t) => {
  const m = mountConversation(t, { open: { ok: true, snapshot: host.snapshot({ messages: [sentAsk(undefined), answerTo], threads: [{ root_id: 'u1', root_kind: 'message', reply_count: 1, last_reply_at: T }] }) },
    answers: { conversationThreadRead: threadOf({}, [rec('f1')]), conversationAttachmentImage: { ok: true, data_url: PNG },
      chatAttachPick: { ok: true, files: [shot()] }, conversationAttach: { ok: true, attachment: { id: 'att_one' } }, conversationThreadPost: { ok: true, root_id: 'u1', reply_id: R1, reply_count: 2, rev: 4 } } });
  await host.flush();
  click(m, m.q('[data-conv-region="log"] .team-msg[data-message-id="u1"] .team-thread-link'));
  await host.flush();
  await flush();
  const pane = m.q('[data-col-pane="thread"]');
  assert.equal(pane.querySelector('[data-att-frame="f1"] img').src, PNG);
  assert.deepEqual(m.sent('conversationAttachmentImage'), [{ team_id: host.OTHER, project_id: host.P1, session_id: host.S1, attachment_id: 'f1' }]);
  click(m, pane.querySelector('[data-thread-action="attach"]'));
  await host.flush();
  await flush();
  assert.deepEqual(m.sent('chatAttachPick'), [{ team_id: host.OTHER, room: 4 }]);
  assert.deepEqual(m.sent('conversationAttach').map((p) => [p.team_id, p.session_id, p.name, p.type, p.bytes.length]), [[host.OTHER, host.S1, 'a.png', 'image/png', 3]]);
  assert.equal(pane.querySelector('.attachment-chip-name').textContent, 'a.png');
  const box = pane.querySelector('.team-composer__input');
  box.value = 'Here it is';
  box.dispatchEvent(new m.window.Event('input', { bubbles: true }));
  box.dispatchEvent(new m.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await host.flush();
  assert.deepEqual(m.sent('conversationThreadPost'), [{ team_id: host.OTHER, session_id: host.S1, project_id: host.P1, root_id: 'u1', root_kind: 'message', text: 'Here it is', attachment_ids: ['att_one'] }]);
  assert.equal(pane.querySelectorAll('.attachment-chip').length, 0);
});
