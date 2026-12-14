'use strict';
// new-test-file: the Instructions dialog's detail polish (path row, Copy path, prose, header switcher) would push renderer-instructions-dialog.test.js past its 600-line cap

/* Row 211 Wave B3 on the Instructions dialog: a file's path has its own row with Copy path, Personality reads as prose, and
   the header switcher leaves through the same unsaved bar as every other way out. jsdom, a fake two-pane dialog that records
   what it was opened with, the real sources module and fake bridges. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const sources = require('../renderer/features/renderer-instructions-sources.js');
const { createInstructionsDialog } = require('../renderer/features/renderer-instructions-dialog.js');

const NOW = Date.parse('2026-12-05T10:00:00.000Z');
const FINGERPRINT = 'a'.repeat(64);
const NAMES = { agentj: 'agentj.md', agents_md: 'AGENTS.md', bootstrap_soul: 'BOOTSTRAP/SOUL.md' };
const flush = async (n = 6) => { for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const okRead = (file, text) => ({
  schema_version: 1, ok: true, session_id: 's1', file, name: NAMES[file], text, truncated: false, size_bytes: Buffer.byteLength(text),
  max_bytes: file === 'agentj' || file === 'agents_md' ? 8192 : 24576, modified_at: '2026-12-01T10:00:00.000Z', fingerprint: FINGERPRINT,
});
const formatTokens = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(n));

/* The primitive's API; it keeps the options it was opened with (switcher, instant, initialFocus included). */
function fakeFactory(doc) {
  const detail = doc.createElement('div');
  const footer = doc.createElement('div');
  doc.body.append(detail, footer);
  const state = { opts: null, selected: null, open: false };
  const dialog = {
    open(opts) { state.opts = opts; state.open = true; return true; },
    setList(model) { state.lastList = model; if (model.selectedId && model.selectedId !== state.selected) dialog.select(model.selectedId); },
    select(id) { state.selected = id; state.opts.onSelect(id, detail); return true; },
    detailEl: () => detail,
    footerEl: () => footer,
    isOpen: () => state.open,
    close() { if (!state.open) return; state.open = false; state.opts.onClose?.(); },
    destroy() { state.open = false; },
  };
  const tryClose = (reason) => {
    if (state.opts.beforeClose && state.opts.beforeClose(reason) === false) return false;
    dialog.close();
    return true;
  };
  return { dialog, state, detail, tryClose };
}

function harness({ displayPath = 'D:\\Work\\jenny', copyText, files } = {}) {
  const dom = new JSDOM('<body></body>', { pretendToBeVisual: true });
  const doc = dom.window.document;
  const fake = fakeFactory(doc);
  const chat = { sessionId: 's1', projectId: 'p1', displayPath };
  const fileMap = files || { agentj: okRead('agentj', 'Be kind.'), bootstrap_soul: okRead('bootstrap_soul', 'I am the soul.') };
  const log = { writes: [], copied: [] };
  const sourceDeps = {
    chatWorkspaceApi: {
      getInstructionFile: async (request) => fileMap[request.file] || { ok: false, reason: 'file_missing' },
      writeInstructionFile: async (request) => { log.writes.push(request); return { ok: true, file: 'agentj', name: 'agentj.md', size_bytes: 1, max_bytes: 8192, modified_at: '2026-12-05T09:59:00.000Z', fingerprint: 'b'.repeat(64), created: false }; },
    },
    personalityApi: { getState: async () => ({ files: { personality: { body: 'Warm and direct.', chars: 16 } } }) },
    skillsApi: { getState: async () => ({ entries: [] }) },
    contextPreview: { latest: () => ({ data: {} }), project: () => ({ detail: { categories: [{ key: 'instructions', tokens: 1100, items: [{ id: 'workspace_instructions', name: 'agentj.md', tokens: 1100 }, { id: 'workspace_instructions_fallback', name: 'AGENTS.md', tokens: 320 }] }], notLoaded: { tokens: 0, items: [] } } }) },
  };
  const instructions = createInstructionsDialog({
    document: doc, dialogFactory: () => fake.dialog, sources, sourceDeps, now: () => NOW, formatTokens,
    getChat: () => chat,
    openSettings: () => {},
    openFileInWorkspace: () => true,
    copyText: copyText || (async (text) => { log.copied.push(text); }),
  });
  const q = (selector) => fake.detail.querySelector(selector);
  const action = (name) => fake.detail.querySelector(`[data-instr-action="${name}"]`);
  const words = (node) => node.textContent.replace(/\s+/g, ' ').trim();
  const type = (field, value) => { field.value = value; field.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
  const select = async (id) => { fake.dialog.select(id); await flush(); };
  return { chat, fake, instructions, log, q, action, words, type, select };
}

async function opened(options, openOptions) {
  const h = harness(options);
  h.instructions.open({ opener: null, ...openOptions });
  await flush();
  return h;
}

test('a file path has its own row: out of the facts line, in mono, with the full path as its tooltip', async () => {
  const h = await opened();
  assert.equal(h.words(h.q('.instr-detail-meta')), 'Workspace instructions · about 1.1k tokens · edited 4 days ago');
  const path = h.q('.instr-path-row .instr-path');
  assert.equal(path.tagName, 'CODE');
  assert.equal(path.textContent, 'D:\\Work\\jenny\\agentj.md');
  assert.equal(path.title, 'D:\\Work\\jenny\\agentj.md');
  assert.ok(h.q('.instr-detail-meta').compareDocumentPosition(h.q('.instr-path-row')) & 4, 'the row sits under the facts line');
  const copy = h.action('copy-path');
  assert.equal(copy.textContent.trim(), 'Copy path');
  assert.ok(copy.classList.contains('inv-md-dialog__link'));
  assert.equal(copy.classList.contains('btn'), false, 'the accent text link, not a new action style');
  await h.select('file:bootstrap_soul');
  assert.equal(h.q('.instr-path').textContent, 'D:\\Work\\jenny\\BOOTSTRAP\\SOUL.md');
  assert.match(h.words(h.q('.instr-detail-meta')), /^Workspace bootstrap · about /);
  assert.equal(h.action('edit'), null);
});

test('the path row stays in the editing view, and a path with markup is drawn as text', async () => {
  const h = await opened({ displayPath: '/home/me/<b>x</b>' });
  assert.equal(h.q('.instr-path').textContent, '/home/me/<b>x</b>/agentj.md');
  assert.equal(h.q('.instr-path-row b'), null);
  h.action('edit').click();
  assert.ok(h.q('textarea'));
  assert.equal(h.q('.instr-path').textContent, '/home/me/<b>x</b>/agentj.md');
  assert.ok(h.action('copy-path'));
  assert.doesNotMatch(h.words(h.q('.instr-detail-meta')), /agentj\.md ·|\//);
});

test('with no path to show there is no row, and personality, manifest and skill rows never have one', async () => {
  const h = await opened({ displayPath: '' });
  assert.equal(h.q('.instr-path-row'), null);
  assert.equal(h.action('copy-path'), null);
  const full = await opened();
  await full.select('personality');
  assert.equal(full.q('.instr-path-row'), null);
});

test('a path that arrives after the dialog is up appears without touching a field in use', async () => {
  let arrive;
  const h = harness({ displayPath: '' });
  h.instructions.open({ opener: null, whenChat: new Promise((resolve) => { arrive = resolve; }) });
  await flush();
  assert.equal(h.q('.instr-path-row'), null);
  h.action('edit').click();
  const field = h.q('textarea');
  h.type(field, 'half done');
  h.chat.displayPath = 'G:\\Work\\app';
  arrive();
  await flush();
  assert.equal(h.q('.instr-path').textContent, 'G:\\Work\\app\\agentj.md');
  assert.equal(h.q('.instr-detail-meta').textContent.includes('G:'), false);
  assert.equal(h.q('textarea'), field, 'the editor is not drawn again');
  assert.equal(field.value, 'half done');
  assert.equal(h.q('.instr-path-row').parentNode.querySelectorAll('.instr-path-row').length, 1);
  h.chat.displayPath = 'G:\\Other';
  h.instructions.close();
});

test('Copy path writes the full path, reads Copied for 1.4 seconds with a polite announcement, then Copy path again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await opened();
  h.action('copy-path').click();
  await flush();
  assert.deepEqual(h.log.copied, ['D:\\Work\\jenny\\agentj.md']);
  assert.equal(h.action('copy-path').textContent.trim(), 'Copied');
  const status = h.q('[data-instr-copy-status]');
  assert.equal(status.getAttribute('aria-live'), 'polite');
  assert.equal(status.textContent, 'Copied');
  t.mock.timers.tick(1300);
  assert.equal(h.action('copy-path').textContent.trim(), 'Copied');
  t.mock.timers.tick(200);
  assert.equal(h.action('copy-path').textContent.trim(), 'Copy path');
  assert.equal(status.textContent, '');
});

test('a failed copy changes nothing, and a second click restarts the 1.4 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let fail = true;
  const h = await opened({ copyText: async () => { if (fail) throw new Error('denied'); } });
  h.action('copy-path').click();
  await flush();
  assert.equal(h.action('copy-path').textContent.trim(), 'Copy path');
  assert.equal(h.q('[data-instr-copy-status]').textContent, '');
  fail = false;
  h.action('copy-path').click();
  await flush();
  t.mock.timers.tick(1000);
  h.action('copy-path').click();
  await flush();
  t.mock.timers.tick(1000);
  assert.equal(h.action('copy-path').textContent.trim(), 'Copied', 'the second click restarted the timer');
  t.mock.timers.tick(400);
  assert.equal(h.action('copy-path').textContent.trim(), 'Copy path');
});

test('the Copied timer is cleared by a re-render and by close', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await opened();
  h.action('copy-path').click();
  await flush();
  await h.select('file:bootstrap_soul');
  assert.equal(h.action('copy-path').textContent.trim(), 'Copy path', 'a new draw starts clean');
  h.action('copy-path').click();
  await flush();
  const link = h.action('copy-path');
  h.fake.dialog.close();
  t.mock.timers.tick(2000);
  assert.equal(link.textContent.trim(), 'Copied', 'nothing runs after close');
});

test('Personality reads as prose, set as text; a file keeps the mono box', async () => {
  const h = await opened();
  assert.equal(h.q('.instr-detail-text').classList.contains('instr-detail-text--prose'), false);
  await h.select('personality');
  const block = h.q('.instr-detail-text--prose');
  assert.ok(block.classList.contains('instr-detail-text'));
  assert.equal(block.textContent, 'Warm and direct.');
  assert.equal(block.getAttribute('tabindex'), '0');
  assert.equal(block.getAttribute('role'), 'region');
  assert.equal(block.getAttribute('dir'), 'auto');
  assert.ok(block.hasAttribute('data-instr-text'));
  assert.equal(block.getAttribute('aria-label'), "Jenny's personality");
  await h.select('file:bootstrap_soul');
  assert.equal(h.q('.instr-detail-text--prose'), null);
});

test('open passes the switcher, instant and initialFocus to the frame, and leaves the header alone without them', async () => {
  const plain = await opened();
  assert.equal('switcher' in plain.fake.state.opts, false);
  assert.equal('instant' in plain.fake.state.opts, false);
  assert.equal('initialFocus' in plain.fake.state.opts, false);
  const options = [{ value: 'instructions', label: 'Instructions' }, { value: 'memory', label: 'Memory' }];
  const h = await opened({}, { switcher: { label: 'Show', options, onSwitch: () => {} }, instant: true, initialFocus: 'switcher' });
  const { switcher, instant, initialFocus } = h.fake.state.opts;
  assert.deepEqual([switcher.label, switcher.value, switcher.options, typeof switcher.onChange], ['Show', 'instructions', options, 'function']);
  assert.equal(instant, true);
  assert.equal(initialFocus, 'switcher');
});

test('with no changed draft the switcher switches at once, and the close it causes is not asked again', async () => {
  const seen = [];
  let h;
  h = await opened({}, { switcher: { label: 'Show', options: [], onSwitch: (value) => { seen.push(value); assert.equal(h.fake.tryClose('close'), true); } } });
  h.fake.state.opts.switcher.onChange('memory');
  assert.deepEqual(seen, ['memory']);
  assert.equal(h.instructions.isOpen(), false);
  h = await opened({}, { switcher: { label: 'Show', options: [], onSwitch: (value) => { seen.push(value); h.fake.dialog.close(); } } });
  h.action('edit').click();
  h.fake.state.opts.switcher.onChange('memory');
  assert.deepEqual(seen, ['memory', 'memory'], 'an editor with no change does not hold the switch back');
});

test('with a changed draft the switcher shows the unsaved bar first: Keep editing stays, Discard and Save switch', async () => {
  const seen = [];
  let h;
  const start = async () => {
    h = await opened({}, { switcher: { label: 'Show', options: [], onSwitch: (value) => { seen.push(value); assert.equal(h.fake.tryClose('close'), true, 'no second prompt'); } } });
    h.action('edit').click();
    h.type(h.q('textarea'), 'Be kind and brief.');
    h.fake.state.opts.switcher.onChange('memory');
  };
  await start();
  assert.deepEqual(seen, []);
  assert.match(h.words(h.q('.instr-unsaved')), /Unsaved changes in agentj\.md/);
  h.action('keep').click();
  assert.deepEqual(seen, []);
  assert.equal(h.q('textarea').value, 'Be kind and brief.', 'the draft is kept');
  h.fake.state.opts.switcher.onChange('memory');
  h.action('discard').click();
  assert.deepEqual(seen, ['memory']);
  assert.equal(h.instructions.isOpen(), false);
  await start();
  h.action('save').click();
  await flush();
  assert.deepEqual(h.log.writes.map((write) => write.text), ['Be kind and brief.']);
  assert.deepEqual(seen, ['memory', 'memory']);
  assert.equal(h.instructions.isOpen(), false);
});

test('with no agentj.md, the AGENTS.md row says why Jenny reads it, offers Open in Workspace and never Edit', async () => {
  const h = await opened({ files: { agents_md: okRead('agents_md', 'Run the tests.') } });
  assert.equal(h.action('edit').textContent.trim(), 'Create agentj.md', 'the missing agentj.md row still offers its Create action');
  await h.select('file:agents_md');
  assert.equal(h.q('.instr-detail-heading').textContent, 'AGENTS.md');
  assert.equal(h.words(h.q('.instr-detail-meta')), 'Workspace instructions · about 320 tokens · edited 4 days ago');
  assert.equal(h.q('.instr-path').textContent, 'D:\\Work\\jenny\\AGENTS.md');
  assert.equal(h.words(h.q('.instr-detail-note:not([data-instr-note])')), 'Jenny reads this file because this folder has no agentj.md. Create agentj.md to replace it.');
  assert.equal(h.q('[data-instr-text]').textContent, 'Run the tests.');
  assert.equal(h.action('edit'), null, 'AGENTS.md is read-only here');
  assert.ok(h.action('open'));
});

test('creating agentj.md takes the AGENTS.md row out of the list, because Jenny no longer reads it', async () => {
  const h = await opened({ files: { agents_md: okRead('agents_md', 'Run the tests.') } });
  const listed = () => h.fake.state.lastList.groups.flatMap((group) => group.items.map((item) => item.id));
  assert.deepEqual(listed().filter((id) => id.startsWith('file:')), ['file:agentj', 'file:agents_md']);
  h.action('edit').click();
  h.type(h.q('textarea'), 'Be kind.');
  h.action('save').click();
  await flush();
  assert.deepEqual(listed().filter((id) => id.startsWith('file:')), ['file:agentj']);
});
