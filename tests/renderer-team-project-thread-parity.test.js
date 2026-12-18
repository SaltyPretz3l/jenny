'use strict';

// Row 259 C9: Team Project Side-Threads full parity tests — all-member right-click & More, Copy/Markdown/Source/Bring/Save as decision,
// D2 A selection/link/code menu, D3 B inline Markdown edit history, composer spellcheck/dictation/paste/drag-drop, persisted drafts,
// and Thread-list row right-click menu.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const action = require('../renderer/inventory/action-button');
const thread = require('../renderer/team/renderer-team-project-thread');
const attach = require('../renderer/team/renderer-team-attach');

globalThis.inventory = { actionButton: action.actionButton || action };

const DOT = 'member_dot';
const MAYA = 'member_maya';
const NAMES = { [DOT]: 'Dot', [MAYA]: 'Maya' };
const ROLES = { [DOT]: 'Writer', [MAYA]: 'Admin' };
const ROOT = 'm_root';
const flush = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const reply = (id, member_id, text, over = {}) => ({
  id, author: { kind: 'member', member_id }, text,
  created_at: '2026-12-07T10:05:00.000Z', edited_at: null, edits: [], reactions: {}, deleted: null, ...over,
});
const threadAnswer = (replies, rev = 5) => ({
  ok: true, rev,
  thread: { root_id: ROOT, root_kind: 'message', created_at: '2026-12-07T10:00:00.000Z', reply_count: replies.length, last_reply_at: '2026-12-07T10:09:00.000Z', replies },
});

function fakeMenu(t) {
  const shown = [];
  const saved = globalThis.inventoryContextMenu;
  globalThis.inventoryContextMenu = {
    show: (opts) => shown.push(opts),
    hide: () => { const last = shown[shown.length - 1]; if (last && last.onHide) last.onHide(); },
  };
  t.after(() => { if (saved === undefined) delete globalThis.inventoryContextMenu; else globalThis.inventoryContextMenu = saved; });
  return shown;
}

function mount(t, over = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>', { url: 'https://jenny.invalid/' });
  const doc = dom.window.document;
  const host = doc.getElementById('host');
  const copied = [];
  dom.window.jennyShell = { clipboard: { writeText: async (text) => { copied.push(text); } } };
  const calls = [];
  const answers = {};
  const state = { write: true, online: true, shown: [], brought: [] };
  const call = async (method, payload) => {
    calls.push([method, payload]);
    const a = answers[method];
    return typeof a === 'function' ? a(payload) : a;
  };
  const counts = thread.createThreadCounts();
  const roots = { [ROOT]: { what: 'Maya’s message', text: 'Should the footer move?\nMore words' } };
  const panel = thread.createThreadPanel({
    host, doc, call, counts, me: () => DOT, mayWrite: () => state.write, online: () => state.online,
    nameOf: (id) => NAMES[id] || '', roleOf: (id) => ROLES[id] || '', timeText: () => '10:05',
    markdown: (text) => '<p>' + esc(text).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>') + '</p>',
    errorText: (e) => 'Refused: ' + (e && e.reason), rootInfo: (id) => roots[id] || null,
    onShow: (id, kind) => state.shown.push([id, kind]), onBring: (text) => state.brought.push(text),
    createReactions: null, ...over,
  });
  t.after(() => { panel.dispose(); attach.disposeAll(); });
  return { dom, doc, host, calls, answers, state, counts, panel, roots, copied, window: dom.window };
}

test('C9: readers and teammates get hover More and full right-click menu (Copy, Copy as Markdown, Copy with source, Bring into chat, Save as decision)', async (t) => {
  const shown = fakeMenu(t);
  const savedDecisions = [];
  const m = mount(t, { saveDecision: (r, info) => savedDecisions.push([r.id, info && info.what]) });
  m.state.write = false;
  m.answers.conversationThreadRead = threadAnswer([reply('r1', MAYA, 'Ship **now** <@member_dot>')]);
  m.panel.open(ROOT, 'message');
  await flush();

  const row = m.host.querySelector('.team-msg[data-message-id="r1"]');
  const more = row.querySelector('[data-team-msg-action="more"]');
  assert.ok(more, 'reader sees hover More on teammate reply');
  row.dispatchEvent(new m.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 14 }));
  assert.equal(shown.length, 1);
  const items = shown[0].items;
  assert.deepEqual(items.map((i) => i.value), ['copy', 'copy-markdown', 'copy-source', 'bring', 'save-decision']);
  assert.equal(items.find((i) => i.value === 'bring').disabled, true, 'Bring into chat is disabled with reason for readers');
  assert.ok(items.find((i) => i.value === 'bring').description);
  assert.equal(items.find((i) => i.value === 'save-decision').disabled, true, 'Save as decision is disabled with reason for readers');

  await items.find((i) => i.value === 'copy').action();
  await items.find((i) => i.value === 'copy-markdown').action();
  await items.find((i) => i.value === 'copy-source').action();
  assert.equal(m.copied[0], 'Ship now <@member_dot>');
  assert.equal(m.copied[1], 'Ship **now** @Dot');
  assert.match(m.copied[2], /^> \*\*Maya\*\*, Thread on Maya’s message, 2026-12-07\n> Ship \*\*now\*\* @Dot$/);

  // Writer gets enabled Bring into chat (quoting single reply) and Save as decision.
  m.state.write = true;
  m.panel.refresh();
  m.host.querySelector('.team-msg[data-message-id="r1"] [data-team-msg-action="more"]').click();
  const writerItems = shown[1].items;
  assert.equal(writerItems.find((i) => i.value === 'bring').disabled, undefined);
  assert.equal(writerItems.find((i) => i.value === 'save-decision').disabled, undefined);
  writerItems.find((i) => i.value === 'bring').action();
  writerItems.find((i) => i.value === 'save-decision').action();
  assert.match(m.state.brought[0], /^From the thread on Maya’s message "Should the footer move\?":\n> Maya: Ship \*\*now\*\* <@member_dot>\n\n$/);
  assert.deepEqual(savedDecisions, [['r1', 'Maya’s message']]);
});

test('C9 / D2 A: right-clicking selected text, a link, or a code block opens selection/link/code menu with Message actions submenu', async (t) => {
  const shown = fakeMenu(t);
  const m = mount(t, {
    markdown: () => '<p>See <a id="lnk" href="https://example.com/spec">spec</a></p><pre><code id="cd">const ok = 1;\n</code></pre>',
  });
  m.answers.conversationThreadRead = threadAnswer([reply('r1', MAYA, 'See spec')]);
  m.panel.open(ROOT, 'message');
  await flush();

  // 1. Highlighted text selection inside reply -> Copy, Copy with source, ---, Message actions submenu
  m.doc.getSelection = () => ({ isCollapsed: false, toString: () => 'highlighted phrase' });
  const row = m.host.querySelector('.team-msg[data-message-id="r1"]');
  const selEv = new m.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 6 });
  row.dispatchEvent(selEv);
  assert.equal(selEv.defaultPrevented, true);
  assert.deepEqual(shown[0].items.map((i) => (i.separator ? '---' : i.value)), ['copy', 'copy-with-source', '---', 'row-actions']);
  await shown[0].items[0].action();
  await shown[0].items[1].action();
  assert.equal(m.copied[0], 'highlighted phrase');
  assert.match(m.copied[1], /> \*\*Maya\*\*, Thread on Maya’s message, 2026-12-07\n> highlighted phrase$/);
  assert.ok(shown[0].items[3].items.some((i) => i.value === 'copy-markdown'), 'row actions live in 1-level submenu');

  // 2. Right-clicking code element (no selection) -> Copy code + Message actions submenu (code removed from KEEP_BROWSER_MENU)
  m.doc.getSelection = () => ({ isCollapsed: true, toString: () => '' });
  const codeEv = new m.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  m.host.querySelector('#cd').dispatchEvent(codeEv);
  assert.equal(codeEv.defaultPrevented, true);
  assert.deepEqual(shown[1].items.map((i) => (i.separator ? '---' : i.value)), ['copy-code', '---', 'row-actions']);
  await shown[1].items[0].action();
  assert.equal(m.copied[2], 'const ok = 1;\n');

  // 3. Right-clicking link (no selection) -> Copy link, Open link + Message actions submenu
  const linkEv = new m.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  m.host.querySelector('#lnk').dispatchEvent(linkEv);
  assert.equal(linkEv.defaultPrevented, true);
  assert.deepEqual(shown[2].items.map((i) => (i.separator ? '---' : i.value)), ['copy-link', 'open-link', '---', 'row-actions']);
  await shown[2].items[0].action();
  assert.equal(m.copied[3], 'https://example.com/spec');
});

test('C9 / D3 B: inline Markdown edit history renders formatted Markdown inside .team-inline-hist / .team-ver__text', async (t) => {
  const m = mount(t);
  m.answers.conversationThreadRead = threadAnswer([reply('r1', MAYA, 'Current', {
    edited_at: '2026-12-07T10:05:00.000Z',
    edits: [{ text: 'Earlier **bold** <script>x</script>', edited_at: '2026-12-07T10:02:00.000Z' }],
  })]);
  m.panel.open(ROOT, 'message');
  await flush();
  m.host.querySelector('[data-team-msg-action="versions"]').click();
  const hist = m.host.querySelector('.team-inline-hist');
  assert.ok(hist, 'uses unified .team-inline-hist container');
  assert.equal(hist.querySelector('.team-inline-hist__head').textContent, 'Earlier versions (1)');
  assert.equal(hist.querySelector('.team-ver__text strong').textContent, 'bold', 'Markdown rendered inside .team-ver__text');
  assert.equal(hist.querySelector('script'), null, 'raw HTML stays escaped');
});

test('C9: composer has spellcheck, image-paste attribute, dictation target + mic button, and inline edit has spellcheck', async (t) => {
  const shown = fakeMenu(t);
  const m = mount(t);
  m.answers.conversationThreadRead = threadAnswer([reply('r1', DOT, 'Mine')]);
  m.panel.open(ROOT, 'message');
  await flush();

  const box = m.host.querySelector('.team-composer__input');
  assert.equal(box.getAttribute('spellcheck'), 'true');
  assert.equal(box.getAttribute('data-composer-image-paste'), 'true');
  assert.equal(box.getAttribute('data-dictation-target'), 'team-project-thread');
  const mic = m.host.querySelector('.team-composer [data-dictation-button="true"]');
  assert.ok(mic, 'mic button rendered inside .team-composer');
  assert.equal(mic.disabled, true, 'disabled with reason while dictation is off');

  m.host.querySelector('.team-msg[data-message-id="r1"] [data-team-msg-action="more"]').click();
  shown[0].onHide();
  shown[0].items.find((i) => i.value === 'edit').action();
  assert.equal(m.host.querySelector('.team-edit__input').getAttribute('spellcheck'), 'true');
});

test('C9: paste image (when text/plain is empty) and drag-drop files attach through replyFiles and clean up on dispose', async (t) => {
  const uploads = [];
  const stage = {
    teamId: 'team_t', key: 'sess_s',
    pick: async () => ({ ok: true, files: [] }),
    upload: async (file) => { uploads.push(file); return { ok: true, attachment: { id: 'att_' + uploads.length } }; },
    cancel: async () => ({ ok: true }),
  };
  const m = mount(t, { stage });
  m.answers.conversationThreadRead = threadAnswer([reply('r1', MAYA, 'Attach here')]);
  m.panel.open(ROOT, 'message');
  await flush();

  const box = m.host.querySelector('.team-composer__input');
  // 1. Paste image with empty text/plain -> attaches and uploads
  const imgFile = { name: 'clip.png', type: 'image/png', size: 3, bytes: new Uint8Array([1, 2, 3]) };
  const pasteEv = new m.window.Event('paste', { bubbles: true, cancelable: true });
  pasteEv.clipboardData = { files: [imgFile], getData: () => '' };
  box.dispatchEvent(pasteEv);
  await flush();
  assert.equal(pasteEv.defaultPrevented, true);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].name, 'clip.png');

  // 2. Paste image when text/plain is non-empty -> ignored (keeps text paste)
  const textPaste = new m.window.Event('paste', { bubbles: true, cancelable: true });
  textPaste.clipboardData = { files: [imgFile], getData: () => 'spreadsheet text' };
  box.dispatchEvent(textPaste);
  await flush();
  assert.equal(textPaste.defaultPrevented, false);
  assert.equal(uploads.length, 1);

  // 3. Drag-drop file onto side-thread panel -> attaches through same upload helper
  const dropFile = { name: 'notes.txt', type: 'text/plain', size: 4, bytes: new Uint8Array([65, 66, 67, 68]) };
  const overEv = new m.window.Event('dragover', { bubbles: true, cancelable: true });
  overEv.dataTransfer = { types: ['Files'], files: [dropFile], dropEffect: '' };
  m.host.dispatchEvent(overEv);
  assert.equal(overEv.defaultPrevented, true);
  assert.equal(overEv.dataTransfer.dropEffect, 'copy');
  const dropEv = new m.window.Event('drop', { bubbles: true, cancelable: true });
  dropEv.dataTransfer = { types: ['Files'], files: [dropFile] };
  m.host.dispatchEvent(dropEv);
  await flush();
  assert.equal(uploads.length, 2);
  assert.equal(uploads[1].name, 'notes.txt');
  assert.equal(m.host.querySelectorAll('.attachment-chip').length, 2);
});

test('C9: persisted side-thread drafts use bounded localStorage without invalid IPC session_id keys and clear on send', async (t) => {
  const draftCalls = [];
  const draftCall = async (method, payload) => { draftCalls.push([method, payload]); return { ok: true }; };
  const m = mount(t, { teamId: 'team_a', sessionId: 'sess_abc', draftCall });
  const key = 'team_a|sess_abc:thread:' + ROOT;
  m.window.localStorage.setItem('jenny.teamThreadDrafts.v1', JSON.stringify({ v: 1, drafts: { [key]: 'Saved draft text' } }));
  m.answers.conversationThreadRead = threadAnswer([reply('r1', MAYA, 'Hi')]);
  m.panel.open(ROOT, 'message');
  await flush();

  const box = () => m.host.querySelector('.team-composer__input');
  assert.equal(box().value, 'Saved draft text', 'restores persisted draft on open');
  assert.equal(draftCalls.length, 0, 'never sends invalid colon session_id over IPC');

  box().value = 'Updated draft';
  box().dispatchEvent(new m.window.Event('input', { bubbles: true }));
  await flush();
  const saved = JSON.parse(m.window.localStorage.getItem('jenny.teamThreadDrafts.v1') || '{}');
  assert.equal(saved.drafts[key], 'Updated draft', 'persists edited draft');

  m.answers.conversationThreadPost = { ok: true, root_id: ROOT, reply_id: 'r2', reply_count: 2, rev: 6 };
  m.host.querySelector('[data-thread-action="reply"]').click();
  await flush();
  const cleared = JSON.parse(m.window.localStorage.getItem('jenny.teamThreadDrafts.v1') || '{}');
  assert.equal(Object.prototype.hasOwnProperty.call(cleared.drafts || {}, key), false, 'clears persisted draft on successful post');
});

test('C9: Thread-list row right-click menu offers Open thread, Jump to message, and Copy preview', async (t) => {
  const shown = fakeMenu(t);
  const m = mount(t);
  m.counts.set([{ root_id: ROOT, root_kind: 'message', reply_count: 2, last_reply_at: '2026-12-07T10:09:00.000Z' }]);
  m.answers.conversationThreadRead = threadAnswer([reply('r1', MAYA, 'Hi')]);
  m.panel.list();

  const entry = m.host.querySelector('[data-thread-action="open"][data-root-id="' + ROOT + '"]');
  const ev = new m.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 25 });
  entry.dispatchEvent(ev);
  assert.equal(ev.defaultPrevented, true);
  assert.equal(shown.length, 1);
  assert.deepEqual(shown[0].items.map((i) => i.value), ['open', 'jump', 'copy-preview']);

  await shown[0].items.find((i) => i.value === 'copy-preview').action();
  assert.equal(m.copied[0], 'Should the footer move?');
  shown[0].items.find((i) => i.value === 'jump').action();
  assert.deepEqual(m.state.shown, [[ROOT, 'message']]);
  shown[0].items.find((i) => i.value === 'open').action();
  assert.deepEqual(m.panel.current(), { rootId: ROOT, rootKind: 'message' });
});
