// new-test-file: the Memory dialog is a new renderer surface
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createMemoryDialog, memoriesForChat, shownTitle } = require('../renderer/features/renderer-memory-dialog');

const CHAT = { sessionId: 'chat-1', projectId: 'project_garden', projectName: 'Garden' };

function memory(id, overrides = {}) {
  return {
    id, title: `Title ${id}`, lesson_text: `Text ${id}`, lesson_kind: 'preference', project_id: 'project_general',
    created_at: `2026-03-${String(10 + id).padStart(2, '0')}T12:00:00.000Z`, updated_at: `2026-03-${String(10 + id).padStart(2, '0')}T12:00:00.000Z`,
    revision: id, origin: 'user', always_on: false, status: 'active', scope_session_id: '', ...overrides,
  };
}

const norm = (row) => ({ status: 'active', scope_session_id: '', project_id: '', origin: 'user', always_on: false, ...row });

// A stand-in for the master-detail dialog primitive: the documented API only.
function fakeDialogFactory(document) {
  const state = { options: null, open: false, groups: [], emptyText: '', emptyTexts: [], listNote: undefined, selected: '', setLists: 0 };
  const frame = document.createElement('div'); // the frame's dialog container: focusable, holds both panes
  frame.setAttribute('role', 'dialog');
  frame.setAttribute('tabindex', '-1');
  const detail = document.createElement('div');
  const footer = document.createElement('div');
  frame.append(detail, footer);
  document.body.appendChild(frame);
  const flat = () => state.groups.flatMap((group) => group.items);
  const dialog = {
    open(options) { state.options = options; state.open = true; return true; },
    setList({ groups, emptyText, selectedId, listNote }) {
      state.setLists += 1;
      state.emptyTexts.push(emptyText);
      state.listNote = listNote;
      state.groups = (groups || []).filter((group) => group.items.length);
      state.emptyText = emptyText;
      const enabled = flat().filter((item) => !item.disabled);
      const wanted = enabled.find((item) => item.id === selectedId) || enabled.find((item) => item.id === state.selected) || enabled[0];
      const next = wanted ? wanted.id : '';
      const changed = next !== state.selected;
      state.selected = next;
      if (!next) detail.innerHTML = '';
      else if (changed) state.options.onSelect(next, detail);
    },
    select(id) { state.selected = id; state.options.onSelect(id, detail); return true; },
    selectedId: () => state.selected,
    detailEl: () => detail,
    footerEl: () => footer,
    isOpen: () => state.open,
    close() { if (!state.open) return; state.open = false; state.options.onClose?.(); },
    destroy() { state.open = false; },
  };
  return { state, dialog, detail, footer, frame };
}

function build({ memories = [], features = {}, api = {}, chat = CHAT, available = true, extra = {} } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body><button id="opener" type="button">Memory</button></body></html>');
  const { document } = dom.window;
  const fake = fakeDialogFactory(document);
  const calls = { settings: [], edit: [], delete: [], undo: [] };
  const memoryApi = {
    async listApproved() { return { memories: memoryApi.rows }; },
    async delete(...args) { calls.delete.push(args); return { deleted: true, undoable: true, operation_id: 'op-1' }; },
    async undoChange(...args) { calls.undo.push(args); return { status: 'saved' }; },
    rows: memories.map((row) => ({ ...row })),
    ...api,
  };
  const dialog = createMemoryDialog({
    document, dialogFactory: () => fake.dialog, memoryApi, getFeatures: () => features, getChat: () => chat,
    openSettings: (...args) => calls.settings.push(args), openMemoryInSettings: (row) => calls.edit.push(row), isAvailable: () => available,
    now: () => Date.UTC(2026, 5, 1), ...extra,
  });
  return { dom, document, fake, dialog, memoryApi, calls };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const ids = (fake) => fake.state.groups.map((group) => [group.id, group.items.map((item) => item.id)]);
const click = (el, selector) => { const target = el.querySelector(selector); assert.ok(target, `${selector} is drawn`); target.click(); };

test('memoriesForChat keeps only this chat\'s rows, grouped and newest first', () => {
  const rows = [
    norm({ id: 1, project_id: 'project_general', updated_at: '2026-03-01T00:00:00Z' }),
    norm({ id: 2, project_id: '', updated_at: '2026-03-05T00:00:00Z' }),
    norm({ id: 3, project_id: 'project_garden', updated_at: '2026-03-02T00:00:00Z' }),
    norm({ id: 4, project_id: 'project_garden', updated_at: '2026-03-04T00:00:00Z' }),
    norm({ id: 5, project_id: 'project_other' }),
    norm({ id: 6, project_id: 'project_garden', scope_session_id: 'chat-1' }),
    norm({ id: 7, project_id: 'project_general', scope_session_id: 'chat-2' }),
    norm({ id: 8, project_id: 'project_general', status: 'archived' }),
  ];
  const result = memoriesForChat(rows, CHAT);
  assert.deepEqual(result.groups.map((group) => [group.id, group.label, group.items.map((row) => row.id)]), [
    ['everywhere', 'Everywhere', [2, 1]],
    ['project', 'Project: Garden', [4, 3]],
    ['chat', 'This chat only', [6]],
  ]);
  assert.equal(result.count, 5);

  const general = memoriesForChat(rows, { sessionId: 'chat-2', projectId: 'project_general', projectName: 'General' });
  assert.deepEqual(general.groups.map((group) => group.id), ['everywhere', 'chat'], 'a General chat has no project group');
  assert.equal(general.count, 3);
  assert.deepEqual(memoriesForChat([], CHAT), { groups: [], count: 0 });
  assert.equal(memoriesForChat(rows, { sessionId: '', projectId: '', projectName: '' }).groups.map((group) => group.id).join(), 'everywhere', 'no chat id lists no chat-only rows');
});

test('the dialog lists the groups, and says so when nothing is saved or memory is not available', async () => {
  const rows = [memory(1), memory(2, { project_id: 'project_garden' }), memory(3, { project_id: 'project_other' }), memory(4, { scope_session_id: 'chat-1' })];
  const { fake, dialog, document } = build({ memories: rows });
  assert.equal(dialog.open({ opener: document.getElementById('opener') }), true);
  await settle();
  assert.equal(fake.state.options.title, 'Memory');
  assert.equal(fake.state.options.subtitle, 'What Jenny has saved and can use in this chat');
  assert.equal(fake.state.options.listLabel, 'Saved memories');
  assert.deepEqual(ids(fake), [['everywhere', ['1']], ['project', ['2']], ['chat', ['4']]]);
  assert.deepEqual(fake.state.groups.map((group) => group.label), ['Everywhere', 'Project: Garden', 'This chat only']);
  assert.equal(fake.state.groups[0].items[0].label, 'Title 1');
  assert.equal(fake.state.groups[0].items[0].meta, 'Preference · Mar 11');
  assert.equal(await dialog.count(CHAT), 3);

  const empty = build({ memories: [] });
  empty.dialog.open({});
  await settle();
  assert.equal(empty.fake.state.emptyText, 'Nothing saved yet.');

  for (const variant of [
    build({ memories: rows, available: false }),
    build({ api: { async listApproved() { throw new Error('down'); } } }),
    build({ api: { async listApproved() { return { memories: 'nope' }; } } }),
  ]) {
    variant.dialog.open({});
    await settle();
    assert.equal(variant.fake.state.emptyText, 'Memory is not available here.');
    assert.equal(variant.fake.state.groups.length, 0);
    assert.equal(variant.fake.detail.querySelector('[data-memory-dialog-action]'), null, 'no Forget or Edit');
    assert.equal(await variant.dialog.count(CHAT), null);
  }
});

test('the detail shows one facts line and two quiet tags, then the text, then the actions, and draws the text as text', async () => {
  const rows = [
    memory(1, { always_on: true, lesson_kind: 'fact', lesson_text: 'Likes <b>bold</b> tea\nsecond line' }),
    memory(2, { scope_session_id: 'chat-1', always_on: true, origin: 'jenny', lesson_kind: 'decision' }),
  ];
  const { fake, dialog } = build({ memories: rows });
  dialog.open({});
  await settle();
  const facts = () => fake.detail.querySelector('p.memory-dialog-meta.memory-dialog-facts');
  const line = () => facts().querySelector('.memory-dialog-facts-line').textContent;
  const tags = () => [...facts().querySelectorAll('.inv-badge')].map((el) => el.textContent);
  assert.equal(fake.state.selected, '1');
  assert.equal(fake.detail.querySelector('h3').textContent, 'Title 1');
  assert.equal(line(), 'Fact · Everywhere · Saved Mar 11', 'the origin word is not in the line');
  assert.deepEqual(tags(), ['Always on', 'Saved by you']);
  assert.ok([...facts().querySelectorAll('.inv-badge')].every((el) => el.classList.contains('inv-badge--muted') && el.classList.contains('inv-badge--sm')));
  assert.deepEqual([...fake.detail.children].map((el) => el.className.split(' ')[0]), ['memory-dialog-heading', 'memory-dialog-meta', 'memory-dialog-text', 'memory-dialog-actions']);
  const text = fake.detail.querySelector('.memory-dialog-text');
  assert.equal(text.textContent, 'Likes <b>bold</b> tea\nsecond line');
  assert.equal(text.querySelector('b'), null, 'markup in a memory stays text');
  assert.deepEqual([...fake.detail.querySelectorAll('[data-memory-dialog-action]')].map((el) => el.textContent.trim()), ['Edit in Settings', 'Forget']);

  fake.dialog.select('2');
  assert.equal(line(), 'Decision · This chat only · Saved Mar 12');
  assert.deepEqual(tags(), [], 'a chat-only row is never Always on, and Jenny\'s own note has no origin tag');
});

test('Forget is a ghost button in the danger colour at the end of the actions; Edit in Settings leads; the failure note follows the actions', async () => {
  const { fake, dialog } = build({ memories: [memory(1), memory(2)], api: { async delete() { return { status: 'conflict' }; } } });
  dialog.open({});
  await settle();
  const actions = fake.detail.querySelector('.memory-dialog-actions');
  const buttons = [...actions.querySelectorAll('button')];
  assert.deepEqual(buttons.map((el) => el.textContent.trim()), ['Edit in Settings', 'Forget']);
  assert.equal(buttons[0].classList.contains('btn--ghost'), false);
  assert.ok(buttons[1].classList.contains('btn--ghost') && buttons[1].classList.contains('memory-dialog-forget'));
  assert.equal(actions.querySelector('svg'), null, 'no icon');
  click(fake.detail, '[data-memory-dialog-action="forget"]');
  await settle();
  const note = fake.detail.querySelector('.memory-dialog-note');
  assert.equal(note.getAttribute('role'), 'status');
  assert.equal(note.previousElementSibling, fake.detail.querySelector('.memory-dialog-actions'), 'the note sits after the actions');
  assert.equal(fake.detail.lastElementChild, note);
});

test('the tag reads Edited by you for a memory the person edited and Saved by you for their own note; other origins and a missing day draw no tag and no empty day', async () => {
  const rows = [
    memory(1, { created_at: '2026-03-10T12:00:00.000Z', updated_at: '2026-03-12T12:00:00.000Z' }),
    memory(2, { origin: 'jenny', always_on: true }),
    memory(5, { origin: 'jenny', protected: true }),
    memory(3, { origin: 'reflection' }),
    memory(4, { created_at: '', updated_at: '' }),
  ];
  const { fake, dialog } = build({ memories: rows });
  dialog.open({});
  await settle();
  const read = (id) => { fake.dialog.select(id); const facts = fake.detail.querySelector('.memory-dialog-facts'); return [facts.querySelector('.memory-dialog-facts-line').textContent, [...facts.querySelectorAll('.inv-badge')].map((el) => el.textContent)]; };
  const day = (iso) => new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(new Date(iso));
  assert.deepEqual(read('1'), [`Preference · Everywhere · Updated ${day('2026-03-12T12:00:00.000Z')}`, ['Saved by you']], 'a later update by Jenny is not an edit by the person');
  assert.deepEqual(read('5')[1], ['Edited by you'], 'a memory Jenny wrote, edited by the person');
  assert.deepEqual(read('2'), ['Preference · Everywhere · Saved Mar 12', ['Always on']]);
  assert.deepEqual(read('3')[1], []);
  assert.deepEqual(read('4'), ['Preference · Everywhere', ['Saved by you']], 'no day: no "Saved" with nothing after it');
});

test('Forget deletes with the revision, the row leaves, and Undo restores and selects it', async () => {
  const rows = [memory(1, { project_id: 'project_garden' }), memory(2)];
  const { fake, dialog, calls, memoryApi, document } = build({ memories: rows });
  dialog.open({});
  await settle();
  fake.dialog.select('1');
  click(fake.detail, '[data-memory-dialog-action="forget"]');
  await settle();
  assert.deepEqual(calls.delete, [[1, 'project_garden', { expectedRevision: 1 }]]);
  assert.deepEqual(ids(fake), [['everywhere', ['2']]], 'the forgotten row left the list');
  assert.equal(fake.state.selected, '2');
  assert.equal(fake.footer.querySelector('[role="status"]').textContent, 'Forgotten.');
  assert.equal(fake.footer.querySelector('[data-memory-dialog-footer="undo"]').textContent.trim(), 'Undo');

  memoryApi.rows = rows;
  click(fake.footer, '[data-memory-dialog-footer="undo"]');
  await settle();
  assert.deepEqual(calls.undo, [['op-1', 'project_garden']]);
  assert.equal(fake.state.selected, '1', 'the restored memory is selected');
  assert.deepEqual(ids(fake), [['everywhere', ['2']], ['project', ['1']]]);
  assert.equal(fake.footer.querySelector('[data-memory-dialog-footer="undo"]'), null);
  assert.equal(fake.footer.querySelector('.inv-md-dialog__footer-status').textContent, 'Jenny saves notes as you talk.');
  assert.ok(fake.frame.contains(document.activeElement), 'focus stays inside the dialog after Undo');
});

test('Forget without an operation offers no Undo; a failed Undo and a conflict say so', async () => {
  const noOp = build({ memories: [memory(1), memory(2)], api: { async delete() { return { deleted: true }; } } });
  noOp.dialog.open({});
  await settle();
  click(noOp.fake.detail, '[data-memory-dialog-action="forget"]');
  await settle();
  assert.equal(noOp.fake.footer.querySelector('[role="status"]').textContent, 'Forgotten.');
  assert.equal(noOp.fake.footer.querySelector('[data-memory-dialog-footer="undo"]'), null);

  const failing = build({ memories: [memory(1), memory(2)], api: { async undoChange() { return { status: 'refused' }; } } });
  failing.dialog.open({});
  await settle();
  click(failing.fake.detail, '[data-memory-dialog-action="forget"]');
  await settle();
  click(failing.fake.footer, '[data-memory-dialog-footer="undo"]');
  await settle();
  assert.equal(failing.fake.footer.querySelector('[role="status"]').textContent, 'Could not undo.');

  let reads = 0;
  const conflict = build({
    memories: [memory(1), memory(2)],
    api: { async delete() { return { status: 'conflict' }; }, async listApproved() { reads += 1; return { memories: [memory(1), memory(2)] }; } },
  });
  conflict.dialog.open({});
  await settle();
  click(conflict.fake.detail, '[data-memory-dialog-action="forget"]');
  await settle();
  assert.equal(reads, 2, 'the list is read again');
  assert.equal(conflict.fake.detail.querySelector('.memory-dialog-note').textContent, 'Could not forget this memory.');
  assert.deepEqual(ids(conflict.fake), [['everywhere', ['2', '1']]]);
  assert.equal(conflict.fake.footer.querySelector('[data-memory-dialog-footer="undo"]'), null);
  assert.equal(conflict.fake.detail.querySelector('[data-memory-dialog-action="forget"]').disabled, false);
});

test('Edit closes the dialog and hands the memory over; the footer follows the setting and opens Settings', async () => {
  const rows = [memory(1), memory(2)];
  const { fake, dialog, calls } = build({ memories: rows });
  dialog.open({});
  await settle();
  fake.dialog.select('2');
  click(fake.detail, '[data-memory-dialog-action="edit"]');
  assert.equal(fake.state.open, false);
  assert.equal(calls.edit.length, 1);
  assert.equal(calls.edit[0].id, 2);

  const again = build({ memories: rows, features: { memory: { askBeforeSaving: true } } });
  again.dialog.open({});
  await settle();
  assert.equal(again.fake.footer.querySelector('.inv-md-dialog__footer-status').textContent, 'Jenny asks before saving a note.');
  assert.equal(again.fake.footer.querySelector('[data-memory-dialog-footer="settings"]').textContent.trim(), 'Memory settings');
  click(again.fake.footer, '[data-memory-dialog-footer="settings"]');
  assert.equal(again.fake.state.open, false);
  assert.deepEqual(again.calls.settings, [['memories', { refresh: true }]]);
});

test('a list answer that arrives after close, or after a newer read, changes nothing', async () => {
  const pending = [];
  const api = { listApproved: () => new Promise((resolve) => pending.push(resolve)) };
  const { fake, dialog } = build({ api });
  dialog.open({});
  assert.equal(dialog.isOpen(), true);
  await settle();
  dialog.close();
  assert.equal(dialog.isOpen(), false);
  pending[0]({ memories: [memory(1)] });
  await settle();
  assert.deepEqual(fake.state.emptyTexts, ['Loading…'], 'only the loading line was drawn; the late answer draws nothing after close');

  dialog.open({});
  await settle();
  dialog.close();
  dialog.open({});
  await settle();
  pending[2]({ memories: [memory(3)] });
  pending[1]({ memories: [memory(2)] });
  await settle();
  assert.deepEqual(ids(fake), [['everywhere', ['3']]], 'only the newest read counts');

  dialog.destroy();
  assert.equal(dialog.open({}), false, 'a destroyed dialog does not open');
});

test('shownTitle hides a title that only restates the text, and keeps one that says something else', () => {
  assert.equal(shownTitle({ title: 'Use metric', lesson_text: 'Use metric units.' }), '', 'a leading cut of the text');
  assert.equal(shownTitle({ title: 'Use metric units.', lesson_text: 'Use metric units.' }), '', 'the whole text');
  assert.equal(shownTitle({ title: 'Use metric…', lesson_text: 'Use metric units.' }), '', 'a trailing ellipsis character is ignored');
  assert.equal(shownTitle({ title: 'Use metric...', lesson_text: 'Use metric units.' }), '', 'three dots are ignored');
  assert.equal(shownTitle({ title: '  Use metric  ', lesson_text: '\n Use metric units.' }), '', 'both sides are trimmed');
  assert.equal(shownTitle({ title: 'Units', lesson_text: 'Use metric units.' }), 'Units', 'a different title is shown');
  assert.equal(shownTitle({ title: 'use metric', lesson_text: 'Use metric units.' }), 'use metric', 'case is kept');
  assert.equal(shownTitle({ title: '', lesson_text: 'Use metric units.' }), '', 'an empty title is not shown');
  assert.equal(shownTitle({ title: '   ', lesson_text: 'x' }), '');
});

test('the detail and the rail show one text: a restating title is not printed twice', async () => {
  const long = `${'Prefer short answers. '.repeat(10)}And then more words after the cut.`;
  const rows = [
    memory(1, { title: 'Same words', lesson_text: 'Same words' }),
    memory(2, { title: long.slice(0, 120), lesson_text: long }),
    memory(3, { title: 'Reply style', lesson_text: 'Keep replies short.' }),
    memory(4, { title: 'Line one', lesson_text: 'Line one\n  line   two\n\nline three' }),
  ];
  const { fake, dialog } = build({ memories: rows });
  dialog.open({});
  await settle();
  const labels = Object.fromEntries(fake.state.groups[0].items.map((item) => [item.id, item.label]));
  assert.equal(labels['1'], 'Same words');
  assert.equal(labels['2'], long.replace(/\s+/g, ' '), 'the rail names the text, collapsed; the frame cuts it');
  assert.equal(labels['3'], 'Reply style', 'a real title names the row');
  assert.equal(labels['4'], 'Line one line two line three', 'newlines in the text collapse to single spaces');

  fake.dialog.select('1');
  assert.equal(fake.detail.querySelector('h3'), null, 'no heading when the title is the text');
  assert.equal(fake.detail.querySelector('.memory-dialog-text').textContent, 'Same words');
  fake.dialog.select('2');
  assert.equal(fake.detail.querySelector('h3'), null, 'no chopped heading above the full text');
  assert.equal(fake.detail.querySelector('.memory-dialog-text').textContent, long);
  assert.equal(fake.detail.textContent.split('Prefer short answers.').length - 1, 10, 'the text shows once');
  fake.dialog.select('3');
  assert.equal(fake.detail.querySelector('h3.memory-dialog-heading').textContent, 'Reply style');
  assert.equal(fake.detail.querySelector('.memory-dialog-text').textContent, 'Keep replies short.');
  fake.dialog.select('4');
  assert.equal(fake.detail.querySelector('.memory-dialog-text').textContent, 'Line one\n  line   two\n\nline three', 'the detail keeps the text as written');
});

test('the dialog is never blank while the first read is out', async () => {
  const pending = [];
  const { fake, dialog } = build({ api: { listApproved: () => new Promise((resolve) => pending.push(resolve)) } });
  dialog.open({});
  assert.deepEqual(fake.state.emptyTexts, ['Loading…'], 'the loading line is drawn before the read answers');
  assert.equal(fake.state.groups.length, 0);
  await settle();
  assert.deepEqual(fake.state.emptyTexts, ['Loading…'], 'still loading while the read is out');
  pending[0]({ memories: [memory(1)] });
  await settle();
  assert.deepEqual(ids(fake), [['everywhere', ['1']]]);
});

test('Memory off for the chat says so in the subtitle and the footer; unknown reads as on', async () => {
  const cases = [
    { name: 'false', extra: { isMemoryOn: () => false }, off: true },
    { name: 'true', extra: { isMemoryOn: () => true }, off: false },
    { name: 'null', extra: { isMemoryOn: () => null }, off: false },
    { name: 'undefined', extra: { isMemoryOn: () => undefined }, off: false },
    { name: 'absent', extra: {}, off: false },
    { name: 'a falsy non-false', extra: { isMemoryOn: () => 0 }, off: false },
  ];
  for (const variant of cases) {
    const { fake, dialog } = build({ memories: [memory(1)], extra: variant.extra });
    dialog.open({});
    await settle();
    const status = fake.footer.querySelector('.inv-md-dialog__footer-status').textContent;
    if (variant.off) {
      assert.equal(fake.state.options.subtitle, 'Memory is off for this chat', variant.name);
      assert.equal(status, 'Memory is off for this chat. Saved notes are not used until you turn it on.', variant.name);
    } else {
      assert.equal(fake.state.options.subtitle, 'What Jenny has saved and can use in this chat', variant.name);
      assert.equal(status, 'Jenny saves notes as you talk.', variant.name);
    }
  }
  const asking = build({ memories: [memory(1)], features: { memory: { askBeforeSaving: true } }, extra: { isMemoryOn: () => false } });
  asking.dialog.open({});
  await settle();
  assert.match(asking.fake.footer.querySelector('.inv-md-dialog__footer-status').textContent, /^Memory is off/, 'off wins over the ask-before-saving line');
});

test('Forgotten and Could-not-undo win over the off line, and the footer reads the setting each time it is drawn', async () => {
  let on = true;
  const { fake, dialog, memoryApi } = build({ memories: [memory(1), memory(2)], extra: { isMemoryOn: () => on } });
  dialog.open({});
  await settle();
  assert.equal(fake.footer.querySelector('.inv-md-dialog__footer-status').textContent, 'Jenny saves notes as you talk.');
  on = false;
  click(fake.detail, '[data-memory-dialog-action="forget"]');
  await settle();
  assert.equal(fake.footer.querySelector('[role="status"]').textContent, 'Forgotten.', 'Forgotten wins over the off line');
  assert.equal(fake.footer.textContent.includes('Memory is off'), false);
  memoryApi.rows = [memory(1), memory(2)];
  click(fake.footer, '[data-memory-dialog-footer="undo"]');
  await settle();
  assert.equal(fake.footer.querySelector('.inv-md-dialog__footer-status').textContent, 'Memory is off for this chat. Saved notes are not used until you turn it on.', 'read again when the usual footer is drawn');

  const failing = build({ memories: [memory(1), memory(2)], api: { async undoChange() { return { status: 'refused' }; } }, extra: { isMemoryOn: () => false } });
  failing.dialog.open({});
  await settle();
  click(failing.fake.detail, '[data-memory-dialog-action="forget"]');
  await settle();
  click(failing.fake.footer, '[data-memory-dialog-footer="undo"]');
  await settle();
  assert.equal(failing.fake.footer.querySelector('[role="status"]').textContent, 'Could not undo.');
  assert.equal(failing.fake.footer.textContent.includes('Memory is off'), false);
});

test('the day is the edit day when the memory was edited, with the year only when it is not this year', async () => {
  const day = (iso, withYear) => new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}) }).format(new Date(iso));
  const rows = [
    memory(1, { created_at: '2026-03-10T12:00:00.000Z', updated_at: '2026-03-10T12:00:30.000Z' }), // 30 seconds: not an edit
    memory(2, { created_at: '2025-12-01T12:00:00.000Z', updated_at: '2025-12-20T12:00:00.000Z' }), // edited, last year
    memory(3, { created_at: '2026-01-05T12:00:00.000Z', updated_at: '2026-02-03T12:00:00.000Z' }), // edited, this year
    memory(4, { created_at: '2025-11-02T12:00:00.000Z', updated_at: '' }), // no update time, last year
    memory(5, { created_at: '2026-04-02T12:00:00.000Z', updated_at: 'not a date' }), // unparseable
    memory(6, { created_at: '2026-05-05T12:00:00.000Z', updated_at: '2026-05-05T12:01:00.000Z' }), // exactly 60 seconds: not an edit
  ];
  const { fake, dialog } = build({ memories: rows });
  dialog.open({});
  await settle();
  const meta = Object.fromEntries(fake.state.groups[0].items.map((item) => [item.id, item.meta]));
  assert.equal(meta['1'], `Preference · ${day('2026-03-10T12:00:00.000Z')}`);
  assert.equal(meta['2'], `Preference · ${day('2025-12-20T12:00:00.000Z', true)}`);
  assert.ok(meta['2'].includes('2025'));
  assert.equal(meta['3'], `Preference · ${day('2026-02-03T12:00:00.000Z')}`);
  assert.equal(meta['3'].includes('2026'), false, 'this year has no year');
  assert.equal(meta['4'], `Preference · ${day('2025-11-02T12:00:00.000Z', true)}`);
  assert.equal(meta['5'], `Preference · ${day('2026-04-02T12:00:00.000Z')}`);
  assert.equal(meta['6'], `Preference · ${day('2026-05-05T12:00:00.000Z')}`);

  const factsLine = (id) => { fake.dialog.select(id); return fake.detail.querySelector('.memory-dialog-facts-line').textContent; };
  assert.equal(factsLine('1'), `Preference · Everywhere · Saved ${day('2026-03-10T12:00:00.000Z')}`);
  assert.equal(factsLine('2'), `Preference · Everywhere · Updated ${day('2025-12-20T12:00:00.000Z', true)}`);
  assert.equal(factsLine('3'), `Preference · Everywhere · Updated ${day('2026-02-03T12:00:00.000Z')}`);
  assert.equal(factsLine('4'), `Preference · Everywhere · Saved ${day('2025-11-02T12:00:00.000Z', true)}`);
  assert.equal(factsLine('5'), `Preference · Everywhere · Saved ${day('2026-04-02T12:00:00.000Z')}`);
});

test('a row names the memory, reads Kind · day with Always on when it applies, and carries its title and full text to search', async () => {
  const rows = [
    memory(1, { title: 'Tea', lesson_text: 'Likes green tea in the morning', lesson_kind: 'fact', always_on: true }),
    memory(2, { title: 'Chat note', lesson_text: 'Only here', lesson_kind: 'decision', always_on: true, scope_session_id: 'chat-1' }),
    memory(3, { title: 'Use metric', lesson_text: 'Use metric units.', always_on: false }),
  ];
  const { fake, dialog } = build({ memories: rows });
  dialog.open({});
  await settle();
  const item = Object.fromEntries(fake.state.groups.flatMap((group) => group.items).map((row) => [row.id, row]));
  assert.equal(item['1'].meta, 'Fact · Mar 11 · Always on');
  assert.equal(item['2'].meta, 'Decision · Mar 12', 'a chat-only row is never Always on');
  assert.equal(item['3'].meta, 'Preference · Mar 13');
  assert.equal(item['1'].searchText, 'Tea Likes green tea in the morning');
  assert.equal(item['3'].searchText, 'Use metric Use metric units.', 'the stored title, even when the detail hides it');
});

test('the dialog asks the frame for a memory search, and draws no filter of its own', async () => {
  const { fake, dialog } = build({ memories: [memory(1)] });
  dialog.open({});
  await settle();
  assert.deepEqual(fake.state.options.search, { label: 'Search memory', placeholder: 'Search memory', noneText: 'No memory matches.' });
  assert.equal(fake.state.options.switcher, undefined, 'no switcher given: the header is as before');
  assert.equal('instant' in fake.state.options, false);
  assert.equal('initialFocus' in fake.state.options, false);
});

test('a switcher, instant and initialFocus from the caller reach the frame; choosing the other option calls onSwitch', async () => {
  const switched = [];
  const options = [{ value: 'instructions', label: 'Instructions' }, { value: 'memory', label: 'Memory' }];
  const { fake, dialog } = build({ memories: [memory(1)] });
  dialog.open({ switcher: { label: 'Show', options, onSwitch: (value) => switched.push(value) }, instant: true, initialFocus: 'switcher' });
  await settle();
  const given = fake.state.options;
  assert.equal(given.switcher.label, 'Show');
  assert.equal(given.switcher.options, options);
  assert.equal(given.switcher.value, 'memory');
  assert.equal(given.instant, true);
  assert.equal(given.initialFocus, 'switcher');
  given.switcher.onChange('instructions');
  assert.deepEqual(switched, ['instructions']);
  assert.equal(typeof given.switcher.onSwitch, 'undefined', 'the frame gets onChange only');
});

test('the footer is two slots: status text with Undo beside it, and the settings link at the end', async () => {
  const { fake, dialog, calls } = build({ memories: [memory(1), memory(2)] });
  dialog.open({});
  await settle();
  const kids = () => [...fake.footer.children].map((el) => el.className);
  assert.deepEqual(kids(), ['inv-md-dialog__footer-status', 'inv-md-dialog__footer-actions']);
  assert.equal(fake.footer.querySelector('.memory-dialog-footer, .memory-dialog-footer-text, .memory-dialog-link'), null, 'the old footer classes are gone');
  const settings = fake.footer.querySelector('.inv-md-dialog__footer-actions [data-memory-dialog-footer="settings"]');
  assert.equal(settings.textContent.trim(), 'Memory settings');
  assert.ok(settings.classList.contains('inv-md-dialog__link'));
  assert.equal(settings.getAttribute('data-action'), 'memory-dialog-settings');

  click(fake.detail, '[data-memory-dialog-action="forget"]');
  await settle();
  assert.deepEqual(kids(), ['inv-md-dialog__footer-status', 'inv-md-dialog__footer-actions']);
  const status = fake.footer.querySelector('.inv-md-dialog__footer-status');
  const undo = status.querySelector('[data-memory-dialog-footer="undo"]');
  assert.ok(undo, 'Undo sits in the status slot');
  assert.ok(undo.classList.contains('inv-md-dialog__link'));
  assert.equal(undo.previousElementSibling.getAttribute('role'), 'status', 'Undo follows the status text');
  assert.equal(undo.previousElementSibling.textContent, 'Forgotten.');
  click(fake.footer, '[data-memory-dialog-footer="settings"]');
  assert.deepEqual(calls.settings, [['memories', { refresh: true }]]);
});

test('after a Forget that worked, focus goes to Undo, else to the dialog, with or without rows left', async () => {
  const withUndo = build({ memories: [memory(1), memory(2)] });
  withUndo.dialog.open({});
  await settle();
  withUndo.fake.detail.querySelector('[data-memory-dialog-action="forget"]').focus();
  click(withUndo.fake.detail, '[data-memory-dialog-action="forget"]');
  await settle();
  assert.equal(withUndo.document.activeElement, withUndo.fake.footer.querySelector('[data-memory-dialog-footer="undo"]'));

  const noUndo = build({ memories: [memory(1), memory(2)], api: { async delete() { return { deleted: true }; } } });
  noUndo.dialog.open({});
  await settle();
  click(noUndo.fake.detail, '[data-memory-dialog-action="forget"]');
  await settle();
  assert.equal(noUndo.document.activeElement, noUndo.fake.frame, 'no Undo: the dialog container');

  const last = build({ memories: [memory(1)], api: { async delete() { return { deleted: true }; } } });
  last.dialog.open({});
  await settle();
  last.fake.detail.querySelector('[data-memory-dialog-action="forget"]').focus();
  click(last.fake.detail, '[data-memory-dialog-action="forget"]');
  await settle();
  assert.deepEqual(ids(last.fake), []);
  assert.equal(last.document.activeElement, last.fake.frame, 'the last memory leaves focus on the dialog, not nowhere');

  const lastWithUndo = build({ memories: [memory(1)] });
  lastWithUndo.dialog.open({});
  await settle();
  click(lastWithUndo.fake.detail, '[data-memory-dialog-action="forget"]');
  await settle();
  assert.equal(lastWithUndo.document.activeElement, lastWithUndo.fake.footer.querySelector('[data-memory-dialog-footer="undo"]'));
});

test('after a Forget that failed, focus stays with that memory\'s re-drawn Forget button; a Forget answered after close focuses nothing', async () => {
  const failed = build({ memories: [memory(1), memory(2)], api: { async delete() { return { status: 'conflict' }; } } });
  failed.dialog.open({});
  await settle();
  failed.fake.detail.querySelector('[data-memory-dialog-action="forget"]').focus();
  click(failed.fake.detail, '[data-memory-dialog-action="forget"]');
  await settle();
  const forget = failed.fake.detail.querySelector('[data-memory-dialog-action="forget"]');
  assert.equal(forget.disabled, false);
  assert.equal(failed.document.activeElement, forget, 'the re-drawn Forget button has focus');

  let answer;
  const closed = build({ memories: [memory(1), memory(2)], api: { delete: () => new Promise((resolve) => { answer = resolve; }) } });
  closed.dialog.open({});
  await settle();
  const drawn = closed.fake.state.setLists;
  click(closed.fake.detail, '[data-memory-dialog-action="forget"]');
  await settle();
  closed.dialog.close();
  closed.document.getElementById('opener').focus();
  answer({ deleted: true, undoable: true, operation_id: 'op-9' });
  await settle();
  assert.equal(closed.fake.state.setLists, drawn, 'nothing is drawn after close');
  assert.equal(closed.document.activeElement, closed.document.getElementById('opener'), 'nothing is focused after close');
});
