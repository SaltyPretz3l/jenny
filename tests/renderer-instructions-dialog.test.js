'use strict';
// new-test-file: the Instructions dialog (renderer-instructions-dialog.js) is a new renderer surface (row 206 wave 7, C36)

/* The Instructions dialog of the Chat page's Session column: what shapes Jenny's answers in this chat, with agentj.md
   edited in place. jsdom, a fake two-pane dialog that implements the primitive's API, the real sources module and fake
   bridges. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const sources = require('../renderer/features/renderer-instructions-sources.js');
const { createInstructionsDialog } = require('../renderer/features/renderer-instructions-dialog.js');

const NOW = Date.parse('2026-12-05T10:00:00.000Z');
const FINGERPRINT = 'a'.repeat(64);
const NEW_FINGERPRINT = 'b'.repeat(64);
const NAMES = { agentj: 'agentj.md', bootstrap_identity: 'BOOTSTRAP/IDENTITY.md', bootstrap_soul: 'BOOTSTRAP/SOUL.md', bootstrap_user: 'BOOTSTRAP/USER.md' };
const flush = async (n = 6) => { for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const okRead = (file, text, extra = {}) => ({
  schema_version: 1, ok: true, session_id: 's1', file, name: NAMES[file], text, truncated: false, size_bytes: Buffer.byteLength(text),
  max_bytes: file === 'agentj' ? 8192 : 24576, modified_at: '2026-12-01T10:00:00.000Z', fingerprint: FINGERPRINT, ...extra,
});
const formatTokens = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(n));

/* A stand-in for renderer/inventory/master-detail-dialog.js: the same API, a detail and a footer element, and a
   tryClose(reason) that asks beforeClose the way Esc and an outside click do. */
function fakeFactory(doc) {
  const detail = doc.createElement('div');
  const footer = doc.createElement('div');
  doc.body.append(detail, footer);
  const state = { opts: null, lists: [], listNote: undefined, selected: null, open: false, opened: 0, destroyed: 0 };
  const dialog = {
    open(opts) { state.opts = opts; state.open = true; state.opened += 1; return true; },
    setList(model) { state.lists.push(model); state.listNote = model.listNote; if (model.selectedId && model.selectedId !== state.selected) dialog.select(model.selectedId); }, // a kept selection does not fire onSelect, as in the primitive
    select(id) { state.selected = id; state.opts.onSelect(id, detail); return true; },
    selectedId: () => state.selected,
    detailEl: () => detail,
    footerEl: () => footer,
    isOpen: () => state.open,
    close() { if (!state.open) return; state.open = false; state.opts.onClose?.(); },
    destroy() { state.destroyed += 1; state.open = false; },
  };
  const tryClose = (reason) => {
    if (state.opts.beforeClose && state.opts.beforeClose(reason) === false) return false;
    dialog.close();
    return true;
  };
  return { dialog, state, detail, footer, tryClose };
}

function harness({ files, write = true, writeResult, displayPath = 'D:\\Work\\jenny', opens = true, items, delayRead, personality = true } = {}) {
  const dom = new JSDOM('<body></body>', { pretendToBeVisual: true });
  const doc = dom.window.document;
  const fake = fakeFactory(doc);
  const fileMap = files || { agentj: okRead('agentj', 'Be kind.', { size_bytes: 4400 }), bootstrap_soul: okRead('bootstrap_soul', 'I am the soul.') };
  const log = { reads: [], writes: [], opened: [], settings: [] };
  const api = { getInstructionFile: async (request) => { log.reads.push(request); if (delayRead) await delayRead; return fileMap[request.file] || { ok: false, reason: 'file_missing' }; } };
  if (write) {
    api.writeInstructionFile = async (request) => {
      log.writes.push(request);
      return writeResult ? writeResult(request) : { ok: true, file: 'agentj', name: 'agentj.md', size_bytes: Buffer.byteLength(request.text), max_bytes: 8192, modified_at: '2026-12-05T09:59:00.000Z', fingerprint: NEW_FINGERPRINT, created: request.fingerprint === null };
    };
  }
  const detailItems = items || [
    { key: 'instructions', tokens: 1340, items: [{ id: 'workspace_instructions', name: 'agentj.md', tokens: 1100 }, { id: 'workspace_manifest', name: 'Workspace manifest', tokens: 240 }] },
    { key: 'skills', tokens: 60, items: [{ id: 'bundled/pdf', name: 'pdf', tokens: 60 }] },
  ];
  const sourceDeps = {
    chatWorkspaceApi: api,
    personalityApi: { getState: async () => (personality ? { files: { personality: { body: 'Warm and direct.', chars: 16 } } } : {}) },
    skillsApi: { getState: async () => ({ entries: [] }) },
    contextPreview: { latest: () => ({ data: {} }), project: () => ({ detail: { categories: detailItems, notLoaded: { tokens: 0, items: [] } } }) },
  };
  const instructions = createInstructionsDialog({
    document: doc, dialogFactory: () => fake.dialog, sources, sourceDeps, now: () => NOW, formatTokens,
    getChat: () => ({ sessionId: 's1', projectId: 'p1', displayPath }),
    openSettings: (id) => log.settings.push(id),
    openFileInWorkspace: (rel) => { log.opened.push(rel); return opens; },
  });
  const q = (selector) => fake.detail.querySelector(selector);
  const action = (name) => fake.detail.querySelector(`[data-instr-action="${name}"]`);
  const words = (node) => node.textContent.replace(/\s+/g, ' ').trim();
  const type = (field, value) => { field.value = value; field.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
  const select = async (id) => { fake.dialog.select(id); await flush(); };
  const press = (field, init) => { const event = new dom.window.KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true, ...init }); field.dispatchEvent(event); return event; };
  return { dom, doc, fake, instructions, log, q, action, words, type, select, press, api };
}

async function opened(options) {
  const h = harness(options);
  h.instructions.open({ opener: null });
  await flush();
  return h;
}

test('open lists every source in its group with its size, and shows agentj.md first', async () => {
  const h = await opened();
  assert.equal(h.fake.state.opts.title, 'Instructions');
  assert.equal(h.fake.state.opts.subtitle, "What shapes Jenny's answers in this chat");
  const list = h.fake.state.lists.at(-1);
  assert.deepEqual(list.groups.map((group) => [group.label, group.items.map((item) => [item.label, item.meta])]), [
    ['Folder', [['agentj.md', 'about 1.1k tokens'], ['BOOTSTRAP/SOUL.md', 'about 4 tokens']]],
    ['Jenny', [["Jenny's personality", 'about 4 tokens']]],
    ['Context and skills', [['Workspace manifest', 'about 240 tokens'], ['pdf', 'about 60 tokens']]],
  ]);
  assert.equal(h.fake.state.listNote, '');
  assert.equal(h.fake.state.selected, 'file:agentj');
  assert.equal(h.q('.instr-detail-heading').textContent, 'agentj.md');
  assert.equal(await h.instructions.count({ sessionId: 's1', projectId: 'p1', displayPath: 'x' }), 5);
});

test('a file shows its meta line, its text as text, and the filter sentence', async () => {
  const text = 'Be kind.\n<script>window.pwned = 1</script>';
  const h = await opened({ files: { agentj: okRead('agentj', text, { size_bytes: 4400 }) } });
  assert.equal(h.words(h.q('.instr-detail-meta')), 'Workspace instructions · about 1.1k tokens · edited 4 days ago');
  assert.equal(h.q('.instr-path').textContent, 'D:\\Work\\jenny\\agentj.md');
  assert.equal(h.q('.instr-detail-text').textContent, text);
  assert.equal(h.fake.detail.querySelector('script'), null);
  assert.equal(h.dom.window.pwned, undefined);
  assert.match(h.words(h.fake.detail), /Jenny reads a filtered copy: hidden characters, secrets and text that tries to give her orders are removed\./);
  assert.doesNotMatch(h.words(h.fake.detail), /reads only the first/);
  assert.equal(h.action('edit').disabled, false);
  assert.equal(h.words(h.action('open')), 'Open in Workspace');
  assert.equal(h.action('save'), null);
});

test('the full path uses the separator of the folder, and a BOOTSTRAP file joins its segment the same way', async () => {
  const h = await opened({ displayPath: '/home/me/jenny' });
  assert.equal(h.q('.instr-path').textContent, '/home/me/jenny/agentj.md');
  await h.select('file:bootstrap_soul');
  assert.equal(h.q('.instr-path').textContent, '/home/me/jenny/BOOTSTRAP/SOUL.md');
  const win = await opened({ displayPath: 'D:\\Work\\jenny' });
  await win.select('file:bootstrap_soul');
  assert.equal(win.q('.instr-path').textContent, 'D:\\Work\\jenny\\BOOTSTRAP\\SOUL.md');
  const none = await opened({ displayPath: '' });
  assert.equal(none.q('.instr-path'), null);
  assert.match(none.words(none.q('.instr-detail-meta')), /^Workspace instructions · about /);
});

test('a file longer than Jenny reads says so and greys Edit with its reason', async () => {
  const h = await opened({ files: { agentj: okRead('agentj', 'cut', { truncated: true, fingerprint: null, size_bytes: 9000 }), bootstrap_soul: okRead('bootstrap_soul', 'cut', { truncated: true, fingerprint: null }) } });
  assert.match(h.words(h.fake.detail), /Jenny reads only the first 8 KB of this file\./);
  assert.equal(h.action('edit').disabled, true);
  assert.equal(h.action('edit').title, 'This file is longer than Jenny reads. Edit it in the Workspace editor.');
  await h.select('file:bootstrap_soul');
  assert.match(h.words(h.fake.detail), /Jenny reads only the first 24 KB of this file\./);
});

test('without a write method Edit is greyed with its reason, and Open in Workspace still works', async () => {
  const h = await opened({ write: false });
  assert.equal(h.action('edit').disabled, true);
  assert.equal(h.action('edit').title, 'Editing this file is not available here.');
  h.action('open').click();
  assert.deepEqual(h.log.opened, ['agentj.md']);
});

test('Open in Workspace that cannot open says so, in the failure colour class', async () => {
  const h = await opened({ opens: false });
  h.action('open').click();
  assert.match(h.words(h.q('[data-instr-note]')), /^Could not open this file in the Workspace\.$/);
  assert.ok(h.q('[data-instr-note]').classList.contains('instr-detail-note--error'));
});

test('a BOOTSTRAP file has one action, Open in Workspace, and the full filter sentence', async () => {
  const h = await opened();
  await h.select('file:bootstrap_soul');
  assert.equal(h.q('.instr-detail-text').textContent, 'I am the soul.');
  assert.deepEqual([...h.fake.detail.querySelectorAll('[data-instr-action]:not([data-instr-action="copy-path"])')].map((el) => el.dataset.instrAction), ['open']);
  assert.match(h.words(h.fake.detail), /text that tries to give her orders/);
  h.action('open').click();
  assert.deepEqual(h.log.opened, ['BOOTSTRAP/SOUL.md']);
  assert.equal(h.q('textarea'), null, 'a BOOTSTRAP file is never edited in the dialog');
});

test('the personality shows its text and sends Edit in Settings to Personality', async () => {
  const h = await opened();
  await h.select('personality');
  assert.equal(h.q('.instr-detail-heading').textContent, "Jenny's personality");
  assert.equal(h.words(h.q('.instr-detail-meta')), 'Personality · about 4 tokens');
  assert.equal(h.q('.instr-detail-text').textContent, 'Warm and direct.');
  assert.equal(h.q('.instr-detail-text').getAttribute('aria-label'), "Jenny's personality");
  assert.match(h.words(h.fake.detail), /Jenny reads a filtered copy of this text\./);
  assert.doesNotMatch(h.words(h.fake.detail), /tries to give her orders/);
  h.action('settings-personality').click();
  assert.deepEqual(h.log.settings, ['personality']);
  assert.equal(h.action('edit'), null);
});

test('the manifest and a skill show name, source and size, with no text', async () => {
  const h = await opened();
  await h.select('manifest');
  assert.equal(h.words(h.q('.instr-detail-meta')), 'Built by Jenny from this folder · about 240 tokens');
  assert.equal(h.q('.instr-detail-text'), null);
  assert.equal(h.fake.detail.querySelector('[data-instr-action]'), null);
  assert.equal(h.words(h.q('.instr-detail-fine')), 'A short map of this folder that Jenny builds, so she knows what is here.');
  assert.doesNotMatch(h.words(h.fake.detail), /filtered copy/);
  await h.select('skill:bundled/pdf');
  assert.equal(h.words(h.q('.instr-detail-fine')), 'A skill this chat is using. Its instructions are part of what Jenny reads.');
  assert.ok(h.q('.instr-detail-fine').compareDocumentPosition(h.action('settings-skills')) & 4, 'the sentence is above the action');
  assert.equal(h.q('.instr-detail-heading').textContent, 'pdf');
  assert.equal(h.words(h.q('.instr-detail-meta')), 'Bundled · about 60 tokens');
  assert.equal(h.q('.instr-detail-text'), null);
  h.action('settings-skills').click();
  assert.deepEqual(h.log.settings, ['skills']);
  assert.equal(h.words(h.action('settings-skills')), 'Open Settings › Skills');
});

test('Edit turns the text into a field; Save waits for a change and for the size to fit', async () => {
  const h = await opened();
  h.action('edit').click();
  const field = h.q('textarea');
  assert.ok(field);
  assert.equal(field.value, 'Be kind.');
  assert.equal(field.getAttribute('aria-label'), 'agentj.md');
  assert.equal(h.dom.window.document.activeElement, field);
  assert.equal(h.q('.instr-detail-text'), null);
  assert.equal(h.action('save').disabled, true);
  h.type(field, 'Be kind and brief.');
  assert.equal(h.action('save').disabled, false);
  h.type(field, 'Be kind.');
  assert.equal(h.action('save').disabled, true, 'back to the loaded text');
  const reason = () => h.q('[data-instr-too-large]');
  const meter = () => h.q('[data-instr-meter]');
  assert.equal(meter().textContent, '0.1 KB / 8 KB');
  assert.equal(meter().getAttribute('aria-live'), 'off');
  assert.equal(reason().hidden, true);
  h.type(field, 'x'.repeat(1434));
  assert.equal(meter().textContent, '1.4 KB / 8 KB');
  h.type(field, 'x'.repeat(8192));
  assert.equal(h.action('save').disabled, false, '8192 bytes is the limit and fits');
  assert.equal(meter().textContent, '8 KB / 8 KB');
  assert.equal(meter().classList.contains('instr-meter--over'), false);
  h.type(field, 'x'.repeat(8193));
  assert.equal(h.action('save').disabled, true);
  assert.equal(h.action('save').title, 'This is longer than Jenny reads (8 KB).');
  assert.equal(reason().hidden, false);
  assert.equal(reason().textContent, 'This is longer than Jenny reads (8 KB).');
  assert.equal(h.action('save').getAttribute('aria-describedby'), reason().id);
  assert.equal(meter().textContent, '8.1 KB / 8 KB');
  assert.ok(meter().classList.contains('instr-meter--over'));
  assert.equal(h.q('textarea'), field, 'typing never re-renders the field');
  h.type(field, 'é'.repeat(4096));
  assert.equal(h.action('save').disabled, false, '4096 two-byte characters are exactly 8192 bytes');
  assert.equal(reason().hidden, true);
  assert.equal(h.action('save').hasAttribute('aria-describedby'), false);
  assert.equal(meter().classList.contains('instr-meter--over'), false);
  h.type(field, 'é'.repeat(4097));
  assert.equal(h.action('save').disabled, true, 'the limit counts UTF-8 bytes');
});

test('Ctrl+S and Cmd+S save like the button, and are always taken from the shell', async () => {
  let land;
  const h = await opened({ writeResult: (request) => new Promise((resolve) => { land = () => resolve({ ok: true, file: 'agentj', name: 'agentj.md', size_bytes: request.text.length, max_bytes: 8192, modified_at: '2026-12-05T09:59:00.000Z', fingerprint: NEW_FINGERPRINT, created: false }); }) });
  h.action('edit').click();
  const field = h.q('textarea');
  assert.equal(h.press(field, { ctrlKey: true }).defaultPrevented, true, 'prevented even when Save is off');
  assert.equal(h.log.writes.length, 0, 'no change, nothing written');
  assert.equal(h.press(field, { ctrlKey: true, altKey: true }).defaultPrevented, false);
  assert.equal(h.press(field, {}).defaultPrevented, false, 'a plain s is typing');
  h.type(field, 'Be kind and brief.');
  assert.equal(h.press(field, { metaKey: true, key: 'S' }).defaultPrevented, true);
  h.press(field, { ctrlKey: true });
  await flush();
  assert.equal(h.log.writes.length, 1, 'a second press during the save writes nothing');
  land();
  await flush();
  assert.equal(h.q('.instr-detail-text').textContent, 'Be kind and brief.');
  h.action('edit').click();
  h.type(h.q('textarea'), 'x'.repeat(8193));
  assert.equal(h.press(h.q('textarea'), { ctrlKey: true }).defaultPrevented, true);
  assert.equal(h.log.writes.length, 1, 'too long: nothing written');
});

test('Cancel returns to the text and drops the draft', async () => {
  const h = await opened();
  h.action('edit').click();
  h.type(h.q('textarea'), 'draft');
  h.action('cancel').click();
  assert.equal(h.q('textarea'), null);
  assert.equal(h.q('.instr-detail-text').textContent, 'Be kind.');
  h.action('edit').click();
  assert.equal(h.q('textarea').value, 'Be kind.');
});

test('Esc with no change returns to the text; with a change it keeps the draft and the dialog', async () => {
  const h = await opened();
  h.action('edit').click();
  assert.equal(h.fake.tryClose('escape'), false);
  assert.equal(h.q('textarea'), null);
  assert.equal(h.fake.dialog.isOpen(), true);
  h.action('edit').click();
  h.type(h.q('textarea'), 'unsaved words');
  assert.equal(h.fake.tryClose('escape'), false);
  assert.equal(h.q('textarea').value, 'unsaved words');
  assert.equal(h.fake.tryClose('outside'), false);
  assert.equal(h.fake.dialog.isOpen(), true);
  h.action('keep').click();
  h.action('cancel').click();
  assert.equal(h.fake.tryClose('escape'), true, 'not editing: Esc closes');
});

test('another row keeps the draft in memory and agentj.md restores it', async () => {
  const h = await opened();
  h.action('edit').click();
  h.type(h.q('textarea'), 'half done');
  await h.select('personality');
  assert.equal(h.q('textarea'), null);
  await h.select('file:agentj');
  assert.equal(h.q('textarea').value, 'half done');
  assert.equal(h.action('save').disabled, false);
  // Esc or an outside click while another row shows the draft keeps the dialog and brings the draft back.
  await h.select('personality');
  assert.equal(h.fake.tryClose('escape'), false);
  assert.equal(h.fake.tryClose('outside'), false);
  assert.equal(h.fake.dialog.isOpen(), true);
  assert.equal(h.fake.state.selected, 'file:agentj');
  assert.equal(h.q('textarea').value, 'half done');
});

test('Cancel is off while a save writes, so a save that lands is shown', async () => {
  let land;
  const h = await opened({ writeResult: (request) => new Promise((resolve) => { land = () => resolve({ ok: true, file: 'agentj', name: 'agentj.md', size_bytes: request.text.length, max_bytes: 8192, modified_at: '2026-12-05T09:59:00.000Z', fingerprint: NEW_FINGERPRINT, created: false }); }) });
  h.action('edit').click();
  h.type(h.q('textarea'), 'Saved words.');
  h.action('save').click();
  assert.equal(h.action('cancel').disabled, true);
  h.action('cancel').click();
  assert.equal(h.q('textarea').value, 'Saved words.', 'Cancel does nothing while the save runs');
  land();
  await flush();
  assert.equal(h.q('.instr-detail-text').textContent, 'Saved words.');
  h.action('edit').click();
  h.type(h.q('textarea'), 'more');
  h.action('save').click();
  await flush();
  land();
  await flush();
  assert.equal(h.log.writes.at(-1).fingerprint, NEW_FINGERPRINT);
});

test('Save sends the text with the fingerprint it read, then shows the new text, size and time', async () => {
  const h = await opened();
  h.action('edit').click();
  h.type(h.q('textarea'), 'Be kind and brief.');
  h.action('save').click();
  assert.equal(h.action('save').disabled, true, 'Save is off while it writes');
  await flush();
  assert.deepEqual(h.log.writes, [{ schema_version: 1, session_id: 's1', file: 'agentj', text: 'Be kind and brief.', fingerprint: FINGERPRINT }]);
  assert.equal(h.q('textarea'), null);
  assert.equal(h.q('.instr-detail-text').textContent, 'Be kind and brief.');
  assert.equal(h.words(h.q('.instr-detail-meta')), 'Workspace instructions · about 5 tokens · edited 1 minute ago');
  assert.equal(h.fake.state.lists.at(-1).groups[0].items[0].meta, 'about 5 tokens');
  h.action('edit').click();
  h.type(h.q('textarea'), 'again');
  h.action('save').click();
  await flush();
  assert.equal(h.log.writes[1].fingerprint, NEW_FINGERPRINT, 'the next save carries the fingerprint of the last one');
});

test('a file that changed keeps the draft, offers Reload, and Reload replaces the field with the file', async () => {
  const h = await opened({ writeResult: () => ({ ok: false, reason: 'file_changed' }) });
  h.action('edit').click();
  h.type(h.q('textarea'), 'my draft');
  h.action('save').click();
  await flush();
  assert.equal(h.q('textarea').value, 'my draft');
  assert.match(h.words(h.q('[data-instr-note]')), /agentj\.md changed since you opened it\./);
  assert.ok(h.q('[data-instr-note]').classList.contains('instr-detail-note--error'));
  assert.equal(h.q('.instr-note-row').hidden, false);
  assert.ok(h.action('reload'));
  h.api.getInstructionFile = async (request) => okRead(request.file, 'edited elsewhere', { fingerprint: 'c'.repeat(64) });
  h.action('reload').click();
  await flush();
  assert.equal(h.q('textarea').value, 'edited elsewhere');
  assert.equal(h.action('reload'), null);
  assert.equal(h.q('.instr-note-row').hidden, true, 'no note and no Reload: the row takes no space');
  assert.equal(h.action('save').disabled, true, 'the field holds the file again, so there is nothing to save');
  h.type(h.q('textarea'), 'edited elsewhere!');
  h.action('save').click();
  await flush();
  assert.equal(h.log.writes.at(-1).fingerprint, 'c'.repeat(64));
});

test('a text that is too large and any other failure keep the draft and say why', async () => {
  const h = await opened({ writeResult: () => ({ ok: false, reason: 'text_too_large' }) });
  h.action('edit').click();
  h.type(h.q('textarea'), 'draft');
  h.action('save').click();
  await flush();
  assert.match(h.words(h.q('[data-instr-note]')), /This is longer than Jenny reads \(8 KB\)\./);
  assert.equal(h.q('textarea').value, 'draft');
  const other = await opened({ writeResult: () => ({ ok: false, reason: 'io_failed' }) });
  other.action('edit').click();
  other.type(other.q('textarea'), 'draft');
  other.action('save').click();
  await flush();
  assert.match(other.words(other.q('[data-instr-note]')), /Could not save agentj\.md\./);
  assert.equal(other.action('save').disabled, false, 'the owner can try again');
});

test('a missing agentj.md is a row that can create it with a null fingerprint', async () => {
  const h = await opened({ files: {} });
  const item = h.fake.state.lists.at(-1).groups[0].items[0];
  assert.equal(h.fake.state.lists.at(-1).groups[0].label, 'Folder');
  assert.equal(item.label, 'No agentj.md in this folder');
  assert.equal(item.meta, '');
  assert.equal(item.disabled, false);
  assert.match(item.className || '', /instr-row-missing/);
  assert.match(h.words(h.fake.detail), /No agentj\.md in this folder\./);
  assert.deepEqual([...h.fake.detail.querySelectorAll('[data-instr-action]:not([data-instr-action="copy-path"])')].map((el) => h.words(el)), ['Create agentj.md']);
  assert.equal(h.fake.detail.querySelector('.instr-detail-fine'), null, 'no filter note on a file that is not there');
  h.action('edit').click();
  assert.equal(h.q('textarea').value, '');
  h.type(h.q('textarea'), '# Notes');
  h.action('save').click();
  await flush();
  assert.equal(h.log.writes[0].fingerprint, null);
  assert.equal(h.q('.instr-detail-text').textContent, '# Notes');
  assert.equal(h.fake.state.lists.at(-1).groups[0].items[0].label, 'agentj.md');
  assert.equal(h.fake.state.lists.at(-1).groups[0].label, 'Folder');
  assert.deepEqual([...h.fake.detail.querySelectorAll('[data-instr-action]:not([data-instr-action="copy-path"])')].map((el) => h.words(el)), ['Edit', 'Open in Workspace']);
  const ro = await opened({ files: {}, write: false });
  assert.equal(ro.action('edit').disabled, true);
  assert.equal(ro.action('edit').title, 'Editing this file is not available here.');
});

test('a chat with no folder gives the frame a note and nothing else, or the note above the Jenny group', async () => {
  const h = await opened({ files: { agentj: { ok: false, reason: 'no_workspace' } }, personality: false, items: [] });
  const list = h.fake.state.lists.at(-1);
  assert.deepEqual(list.groups, []);
  assert.equal(list.listNote, 'This chat has no folder, so it has no instruction files.');
  assert.equal(list.emptyText, '', 'one message for the empty list: the note alone');
  assert.equal(h.fake.detail.textContent, '', 'the note is not repeated in the detail pane');
  assert.equal(await h.instructions.count({ sessionId: 's1', projectId: 'p1', displayPath: '' }), 0);
  const some = await opened({ files: { agentj: { ok: false, reason: 'no_workspace' } }, items: [] });
  const groups = some.fake.state.lists.at(-1).groups;
  assert.deepEqual(groups.map((group) => group.label), ['Jenny']);
  assert.equal(some.fake.state.listNote, 'This chat has no folder, so it has no instruction files.');
  assert.equal(some.fake.state.selected, 'personality');
});

test('a refused file stays in the Folder group, disabled', async () => {
  const h = await opened({ files: { agentj: okRead('agentj', 'Be kind.'), bootstrap_user: { ok: false, reason: 'file_refused' } } });
  const folder = h.fake.state.lists.at(-1).groups[0];
  assert.equal(folder.label, 'Folder');
  assert.deepEqual(folder.items.map((item) => [item.label, item.disabled]), [['agentj.md', false], ['BOOTSTRAP/USER.md', true]]);
});

test('the footer fills the frame slots and Context settings closes the dialog and opens Context', async () => {
  const h = await opened();
  assert.deepEqual([...h.fake.footer.children].map((el) => el.className), ['inv-md-dialog__footer-status', 'inv-md-dialog__footer-actions']);
  assert.equal(h.words(h.fake.footer.children[0]), 'Jenny reads these before every reply.');
  const link = h.fake.footer.children[1].querySelector('[data-instr-action="change-settings"]');
  assert.equal(h.words(link), 'Context settings');
  assert.equal(link.className, 'inv-md-dialog__link');
  link.click();
  assert.equal(h.fake.dialog.isOpen(), false);
  assert.deepEqual(h.log.settings, ['context']);
});

test('a load that resolves after the dialog closed changes nothing', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const h = harness({ delayRead: gate });
  h.instructions.open({ opener: null });
  await flush();
  assert.equal(h.fake.state.lists.length, 1, 'only the loading state so far');
  h.fake.dialog.close();
  release();
  await flush();
  assert.equal(h.fake.state.lists.length, 1);
  assert.equal(h.fake.detail.textContent, '');
  assert.equal(h.instructions.isOpen(), false);
});

test('a second open supersedes the first load', async () => {
  const h = harness();
  h.instructions.open({ opener: null });
  h.fake.dialog.close();
  h.instructions.open({ opener: null });
  await flush();
  assert.equal(h.fake.state.lists.filter((list) => list.groups.length && list.groups[0].items.length).length, 1);
  h.instructions.destroy();
  assert.equal(h.fake.state.destroyed, 1);
});

/* The unsaved-draft bar (plan CHAT_DIALOGS_AUDIT_FIXES_2026-12-06, S2 A): every way out with a changed draft asks once. */
async function drafting(options, text = 'unsaved words') {
  const h = await opened(options);
  h.action('edit').click();
  h.type(h.q('textarea'), text);
  return h;
}
const bar = (h) => h.q('.instr-unsaved');

test('the close button, Esc and an outside click with a changed draft show the unsaved bar; Keep editing and Esc return to the field; Discard goes ahead', async () => {
  const h = await drafting();
  for (const reason of ['close', 'outside', 'escape']) {
    assert.equal(h.fake.tryClose(reason), false, reason);
    assert.equal(h.words(bar(h)), 'Unsaved changes in agentj.mdSaveDiscardKeep editing');
    assert.equal(h.action('cancel'), null, 'the bar stands in for Save and Cancel');
    assert.equal(h.doc.activeElement, h.action('save'));
    if (reason === 'escape') assert.equal(h.fake.tryClose('escape'), false, 'Esc on the bar is Keep editing');
    else h.action('keep').click();
    assert.equal(bar(h), null);
    assert.equal(h.q('textarea').value, 'unsaved words');
    assert.equal(h.doc.activeElement, h.q('textarea'));
  }
  h.fake.tryClose('close');
  h.action('discard').click();
  assert.equal(h.fake.dialog.isOpen(), false);
  assert.deepEqual(h.log.writes, []);
});

test('Save in the bar writes, then the way out goes ahead: the links to Settings and Open in Workspace on another row', async () => {
  const exits = [
    ['personality', 'settings-personality', (h) => assert.deepEqual(h.log.settings, ['personality'])],
    ['skill:bundled/pdf', 'settings-skills', (h) => assert.deepEqual(h.log.settings, ['skills'])],
    ['file:bootstrap_soul', 'open', (h) => assert.deepEqual(h.log.opened, ['BOOTSTRAP/SOUL.md'])],
    [null, 'change-settings', (h) => assert.deepEqual(h.log.settings, ['context'])],
  ];
  for (const [rowId, name, went] of exits) {
    const h = await drafting();
    if (rowId) await h.select(rowId);
    (rowId ? h.action(name) : h.fake.footer.querySelector(`[data-instr-action="${name}"]`)).click();
    assert.equal(h.fake.dialog.isOpen(), true, `${name} waits`);
    assert.equal(h.fake.state.selected, 'file:agentj', 'the bar shows with the field');
    assert.ok(bar(h));
    assert.deepEqual([h.log.settings, h.log.opened], [[], []]);
    h.action('save').click();
    await flush();
    assert.equal(h.log.writes.at(-1).text, 'unsaved words');
    assert.equal(h.fake.dialog.isOpen(), false, `${name} goes ahead after the save`);
    went(h);
  }
  // With no change the same exits go straight through, and a discarded draft is not written.
  const h = await opened();
  h.action('edit').click();
  await h.select('personality');
  h.action('settings-personality').click();
  assert.equal(h.fake.dialog.isOpen(), false);
  assert.deepEqual(h.log.writes, []);
});

test('a save that fails, or finds the file changed, stays in the bar with the reason; Reload ends the wait', async () => {
  let result = { ok: false, reason: 'io_failed' };
  const h = await drafting({ writeResult: () => result });
  await h.select('personality');
  assert.equal(h.fake.tryClose('close'), false);
  h.action('save').click();
  await flush();
  assert.equal(h.fake.dialog.isOpen(), true);
  assert.ok(bar(h), 'the bar stays');
  assert.equal(h.words(h.q('[data-instr-note]')), 'Could not save agentj.md.');
  assert.equal(h.q('textarea').value, 'unsaved words');
  result = { ok: false, reason: 'file_changed' };
  h.action('save').click();
  await flush();
  assert.ok(bar(h));
  assert.equal(h.words(h.q('[data-instr-note]')), 'agentj.md changed since you opened it.');
  h.action('reload').click();
  await flush();
  assert.equal(bar(h), null, 'the draft is the file again: nothing waits');
  assert.equal(h.q('textarea').value, 'Be kind.');
  assert.equal(h.fake.dialog.isOpen(), true);
  assert.equal(h.fake.tryClose('close'), true);
});

test('the agentj.md row reads Unsaved while its draft differs, and the folder path arrives without touching the field', async () => {
  let arrive;
  const h = harness();
  h.instructions.open({ opener: null, whenChat: new Promise((resolve) => { arrive = resolve; }) });
  await flush();
  const metaOfRow = () => h.fake.state.lists.at(-1).groups[0].items[0].meta;
  assert.equal(metaOfRow(), 'about 1.1k tokens');
  h.action('edit').click();
  const field = h.q('textarea');
  h.type(field, 'half done');
  assert.equal(metaOfRow(), 'Unsaved');
  assert.equal(h.q('textarea'), field, 'marking the row does not redraw the field');
  h.type(field, 'Be kind.');
  assert.equal(metaOfRow(), 'about 1.1k tokens');
  h.type(field, 'half done');
  const path = h.q('.instr-detail-meta').textContent;
  arrive();
  await flush();
  assert.equal(h.q('.instr-detail-meta').textContent, path, 'the meta line is drawn again from the chat');
  assert.equal(h.q('textarea'), field);
  await h.select('personality');
  assert.equal(metaOfRow(), 'Unsaved', 'another row keeps the mark');
  await h.select('file:agentj');
  h.action('cancel').click();
  assert.equal(metaOfRow(), 'about 1.1k tokens', 'Cancel drops the mark with the draft');
});
