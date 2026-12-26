'use strict';

// new-test-file: a new surface (renderer/team/renderer-team-decision-save.js, row 223 Phase 4 "Save as decision"): the form, its
// save and conflict path, the menu item's reasons, and the two menus it sits in. The composer and project-actions test files
// are at or near their line cap. The form alone over a stub view; the channel menu through the real tab over the harness bridge;
// the Project Chat menu through the real actions module over a stub conversation (its `projectDecision*` calls are not in
// services/team/ipc-methods.js yet, so the mounted conversation, which checks main's payloads, cannot carry them).

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const decisionSave = require('../renderer/team/renderer-team-decision-save');
const words = require('../renderer/shell/renderer-settings-team-strings');
const { P1, P2, S1, listAnswer, project, openProjects } = require('./helpers/team-project-renderer-host');
const { OTHER, ME, DOT, MAYA, CHAT_PEOPLE, flush, memberTeam, chatChannel, overview, message, msgId, menu } = require('./helpers/team-settings-harness');

const strip = (text) => String(text).replace(/[⁨⁩]/g, '');
const PROJECT = { id: P1, name: 'jenny-site' };
const BELONGS = 'Decisions belong to a project. Save one from a project’s channel or a Project Chat.';
const FULL = 'This project has 30 decisions, the most it can hold. Archive one, or ask an admin to delete an archived one.';
const CONFLICT = 'A teammate changed the brief or decisions just now. Your text is still here.';
const failure = (reason) => ({ ok: false, error: { code: 'CMP-HOST-0001', reason } });
const decisions = (n) => Array.from({ length: n }, (_x, i) => ({ id: 'dec_' + i, title: 't' + i, archived: false }));
const globalsFor = (t, window) => {
  const saved = ['window', 'document', 'inventory', 'inventoryTextField'].map((k) => [k, globalThis[k]]);
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.inventory = { actionButton: require('../renderer/inventory/action-button') };
  globalThis.inventoryTextField = require('../renderer/inventory/text-field');
  t.after(() => { for (const [k, v] of saved) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; } });
};

// ------------------------------------------------------------------ the form alone

// Two rows with a slot each, drawn from the form's html and signature as the timeline draws a row: only when the signature moved.
function formEnv(t, { answers = {} } = {}) {
  const dom = new JSDOM('<body><div id="root"><div class="row" tabindex="0" data-key="m1"><div class="slot"></div></div><div class="row" tabindex="0" data-key="m2"><div class="slot"></div></div></div></body>', { pretendToBeVisual: true });
  globalsFor(t, dom.window);
  const root = dom.window.document.getElementById('root');
  const calls = [];
  const toasts = [];
  const focused = [];
  const sigs = new Map();
  const heard = new Set(); // the project store's `subscribe`: a push of the store reaches the form's reader
  const save = decisionSave.createDecisionSave({ root, listen: (fn) => { heard.add(fn); return () => heard.delete(fn); },
    call: async (method, payload) => {
      calls.push({ method, payload });
      const answer = answers[method];
      return typeof answer === 'function' ? answer(payload, calls) : (answer || { ok: true, rev: 7, decisions: [], brief: {} });
    },
    errorText: (error) => words.errorText(error),
    redraw: () => {
      for (const row of root.querySelectorAll('.row')) {
        const sig = save.sig(row.dataset.key);
        if (sigs.get(row.dataset.key) === sig) continue;
        sigs.set(row.dataset.key, sig);
        row.querySelector('.slot').innerHTML = save.html(row.dataset.key);
      }
    },
    say: (text) => toasts.push(text),
    focusRow: (key) => { focused.push(key); root.querySelector('[data-key="' + key + '"]').focus(); } });
  t.after(() => save.dispose());
  const q = (selector) => root.querySelector(selector);
  const modal = (selector) => { const m = dom.window.document.querySelector('[data-step-modal]'); return selector ? (m ? m.querySelector(selector) : null) : m; };
  const mAct = (id) => modal('[data-step-modal-action="' + id + '"]');
  const type = (field, value) => { const el = modal('[data-decision-field="' + field + '"]'); el.value = value; el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
  const press = (el, name, over = {}) => { const event = new dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...over }); el.dispatchEvent(event); return event; };
  const sent = (method) => calls.filter((c) => c.method === method).map((c) => c.payload);
  const open = (over = {}) => save.open({ key: 'm1', project: PROJECT, ref: { kind: 'message', channel_id: 'chan_' + P1, message_id: msgId(1) }, text: 'Keep all colours in tokens.css', nameOf: () => '', ...over });
  return { save, root, q, modal, mAct, calls, toasts, focused, type, press, sent, open, doc: dom.window.document, window: dom.window, hear: (change) => { for (const fn of [...heard]) fn(change); } };
}
const val = (e, field) => e.modal('[data-decision-field="' + field + '"]').value;

test('the form is prefilled: the first non-empty line as the title, the plain text as the body, mentions as names, link tokens gone', async (t) => {
  const e = formEnv(t);
  const link = 'jenny-team:' + OTHER + '/chan_team/1/' + msgId(1);
  e.open({ text: '\n  \n  Keep colours in tokens.css  \nand ask <@member_maya> and <@jenny> and <@channel> and <@member_gone> ' + link + '\n', nameOf: (id) => (id === 'member_maya' ? 'Maya' : '') });
  await flush();
  assert.equal(e.q('[data-decision-form]'), null, 'no inline form in row');
  assert.ok(e.modal('[role="dialog"][aria-modal="true"]'), 'mounted as modal on document.body');
  assert.equal(val(e, 'title'), 'Keep colours in tokens.css');
  assert.equal(val(e, 'body'), 'Keep colours in tokens.css\nand ask @Maya and @Jenny and @channel and @Former member', 'trailing blanks go');
  assert.equal(e.modal().querySelectorAll('[data-decision-field="title"], [data-decision-field="body"]').length, 2);
  assert.equal(e.modal('textarea[data-decision-field="body"]') !== null, true, 'the body is a text area');
  assert.equal(e.doc.activeElement, e.modal('[data-decision-field="title"]'), 'the focus goes to the title');
  assert.equal(strip(e.modal('.inv-text-field-hint').textContent), 'Saved to jenny-site’s decisions with a link to this message. Jenny reads it from the next turn.');
  assert.deepEqual([...e.modal().querySelectorAll('.inv-text-field-label')].map((el) => el.textContent), ['Decision title', 'What was agreed']);
});

test('the title and body are cut at 120 and 1000 code points, never inside a surrogate pair', async (t) => {
  const e = formEnv(t);
  e.open({ text: 'a'.repeat(119) + '😀' + 'b' + '\n' + 'x'.repeat(997) + '😀' + 'tail' });
  await flush();
  assert.equal(val(e, 'title'), 'a'.repeat(119) + '😀', '119 letters and the whole pair: 120 code points');
  assert.equal(Array.from(val(e, 'title')).length, 120);
  assert.equal(Array.from(val(e, 'body')).length, 1000);
  assert.equal(val(e, 'body').endsWith('😀'.slice(0, 2)), false, 'the body is not cut inside the pair: it ends before it or after it');
  const high = val(e, 'body').charCodeAt(val(e, 'body').length - 1);
  assert.equal(high >= 0xd800 && high <= 0xdbff, false, 'no lone high surrogate at the end');
  const second = formEnv(t);
  second.open({ text: 'x'.repeat(1001) });
  assert.equal(Array.from(val(second, 'body')).length, 1000);
  assert.equal(val(second, 'title').length, 120, 'one long line: the title is its first 120');
  const third = formEnv(t);
  third.open({ text: 'Use\ttabs\u2028here' });
  assert.equal(val(third, 'title'), 'Use tabs here', 'a title has no tab or separator (the host refuses one)');
});

test('message text with markup stays text in both fields', async (t) => {
  const e = formEnv(t);
  const hostile = '<img src=x onerror=alert(1)> "><script>x</script> &amp;';
  e.open({ text: hostile });
  await flush();
  assert.equal(e.doc.querySelector('img, script'), null, 'no element came from the text');
  assert.equal(val(e, 'title'), hostile);
  assert.equal(val(e, 'body'), hostile);
});

test('Save reads the rev then adds with it and the source; success closes the form, says so and gives the row the focus', async (t) => {
  const e = formEnv(t, { answers: { projectDecisionsList: { ok: true, rev: 12, decisions: decisions(3) }, projectDecisionAdd: { ok: true, rev: 13, brief: {}, decisions: decisions(4) } } });
  e.open();
  await flush();
  e.type('title', '  Colours live in tokens.css ');
  e.type('body', 'Decided in standup.');
  e.mAct('save').click();
  assert.equal(e.mAct('save').disabled, true, 'Save is disabled while a save runs');
  await flush();
  assert.deepEqual(e.calls.map((c) => c.method), ['projectDecisionsList', 'projectDecisionsList', 'projectDecisionAdd'], 'the count at open, then the rev at save, then the add');
  assert.deepEqual(e.sent('projectDecisionsList')[1], { project_id: P1 });
  assert.deepEqual(e.sent('projectDecisionAdd'), [{ project_id: P1, expected_rev: 12, title: 'Colours live in tokens.css', body: 'Decided in standup.',
    source_ref: { kind: 'message', channel_id: 'chan_' + P1, message_id: msgId(1) } }]);
  assert.equal(e.modal(), null, 'closed');
  assert.deepEqual(e.toasts.map(strip), ['Saved to jenny-site’s decisions.']);
  assert.deepEqual(e.focused, ['m1']);
  assert.equal(e.doc.activeElement, e.q('[data-key="m1"]'), 'the focus is back on the message row');
});

test('a Project Chat source is sent as a turn reference', async (t) => {
  const e = formEnv(t);
  e.open({ ref: { kind: 'turn', session_id: S1, message_id: 'm2' } });
  e.mAct('save').click();
  await flush();
  assert.deepEqual(e.sent('projectDecisionAdd')[0].source_ref, { kind: 'turn', session_id: S1, message_id: 'm2' });
});

test('a first team_brain_conflict reads the rev again and sends once more; a second one shows its sentence and keeps the form', async (t) => {
  let adds = 0;
  let revs = 20;
  const e = formEnv(t, { answers: { projectDecisionsList: () => ({ ok: true, rev: revs++, decisions: [] }),
    projectDecisionAdd: () => { adds += 1; return adds === 1 ? failure('team_brain_conflict') : { ok: true, rev: 99, brief: {}, decisions: decisions(1) }; } } });
  e.open();
  await flush();
  e.mAct('save').click();
  await flush();
  assert.deepEqual(e.sent('projectDecisionAdd').map((p) => p.expected_rev), [21, 22], 'sent again with the rev read again');
  assert.equal(e.modal(), null, 'the second send was accepted');
  assert.equal(e.sent('projectDecisionAdd').length, 2, 'one retry, no more');

  adds = -10; // every add conflicts
  const again = formEnv(t, { answers: { projectDecisionsList: { ok: true, rev: 5, decisions: [] }, projectDecisionAdd: failure('team_brain_conflict') } });
  again.open();
  await flush();
  again.type('body', 'my words');
  again.mAct('save').click();
  await flush();
  assert.equal(again.sent('projectDecisionAdd').length, 2, 'sent twice at most');
  assert.equal(again.modal('.team-promote__error').textContent, CONFLICT);
  assert.equal(val(again, 'body'), 'my words', 'the typed text is still there');
  assert.equal(again.mAct('save').disabled, false, 'Save can be pressed again');
  assert.equal(again.doc.activeElement, again.modal('[data-decision-field="title"]'));
});

test('a refusal keeps the form and what was typed, and says why under it; the next Save clears the sentence', async (t) => {
  let refuse = true;
  const e = formEnv(t, { answers: { projectDecisionAdd: () => (refuse ? failure('team_brain_source_invalid') : { ok: true, rev: 3, brief: {}, decisions: decisions(1) }) } });
  e.open();
  await flush();
  e.type('title', 'My title');
  e.type('body', 'My body');
  e.mAct('save').click();
  await flush();
  assert.equal(e.modal('.team-promote__error').textContent, 'That message can’t be linked: it is gone, or not in this project.');
  assert.equal(e.modal('.team-promote__error').getAttribute('role'), 'alert');
  assert.deepEqual([val(e, 'title'), val(e, 'body')], ['My title', 'My body']);
  assert.deepEqual(e.toasts, []);
  refuse = false;
  e.mAct('save').click();
  await flush();
  assert.equal(e.modal(), null);
  assert.equal(e.toasts.length, 1);
  const none = formEnv(t, { answers: { projectDecisionsList: () => null, projectDecisionAdd: () => null } });
  none.open();
  none.mAct('save').click();
  await flush();
  assert.match(none.modal('.team-promote__error').textContent, /\S/, 'a call that answers nothing still says something');
});

test('Cancel and Esc close the form without a call and give the row the focus', async (t) => {
  const e = formEnv(t);
  e.open();
  await flush();
  let made = e.calls.length;
  e.mAct('cancel').click();
  assert.equal(e.modal(), null);
  assert.equal(e.doc.activeElement, e.q('[data-key="m1"]'));
  assert.equal(e.calls.length, made, 'Cancel made no call');
  e.open();
  await flush();
  made = e.calls.length;
  const event = e.press(e.modal('[data-decision-field="body"]'), 'Escape');
  assert.equal(event.defaultPrevented, true);
  assert.equal(e.modal(), null);
  assert.equal(e.doc.activeElement, e.q('[data-key="m1"]'));
  assert.equal(e.calls.length, made, 'Esc made no call');
  e.open();
  await flush();
  const composing = e.press(e.modal('[data-decision-field="title"]'), 'Escape', { isComposing: true });
  assert.equal(composing.defaultPrevented, false, 'Esc that cancels an IME composition closes nothing');
  assert.ok(e.modal('[data-decision-form]'));
  assert.deepEqual(e.sent('projectDecisionAdd'), [], 'nothing was added');
});

test('Save is disabled while the title is empty; Enter in the title saves, Enter in the body does not', async (t) => {
  const e = formEnv(t);
  e.open({ text: '   ' });
  await flush();
  assert.equal(e.mAct('save').disabled, true, 'an empty title');
  e.mAct('save').click();
  e.press(e.modal('[data-decision-field="title"]'), 'Enter');
  await flush();
  assert.equal(e.sent('projectDecisionAdd').length, 0, 'nothing is sent with an empty title');
  e.type('title', 'Now a title');
  assert.equal(e.mAct('save').disabled, false);
  e.type('title', '   ');
  assert.equal(e.mAct('save').disabled, true, 'blanks are empty');
  e.type('title', 'Now a title');
  e.press(e.modal('[data-decision-field="body"]'), 'Enter');
  await flush();
  assert.equal(e.sent('projectDecisionAdd').length, 0);
  e.press(e.modal('[data-decision-field="title"]'), 'Enter', { shiftKey: true });
  await flush();
  assert.equal(e.sent('projectDecisionAdd').length, 0, 'Shift+Enter is not Save');
  e.press(e.modal('[data-decision-field="title"]'), 'Enter');
  await flush();
  assert.equal(e.sent('projectDecisionAdd').length, 1);
  e.open({ text: 'From body' });
  e.press(e.modal('[data-decision-field="body"]'), 'Enter', { ctrlKey: true });
  await flush();
  assert.equal(e.sent('projectDecisionAdd').length, 2, 'Ctrl+Enter in body saves');
});

test('one form is open at a time, and typing never redraws the row', async (t) => {
  const e = formEnv(t);
  e.open();
  await flush();
  const field = e.modal('[data-decision-field="title"]');
  e.type('title', 'typed');
  assert.equal(e.modal('[data-decision-field="title"]'), field, 'typing leaves the field in place');
  assert.deepEqual([e.save.sig('m1'), e.save.html('m1')], ['', ''], 'row markup and signature stay untouched');
  e.open({ key: 'm2' });
  await flush();
  assert.deepEqual([e.doc.querySelectorAll('[data-decision-form]').length, e.save.key()], [1, 'm2']);
  e.q('[data-key="m2"]').remove();
  e.hear({ type: 'projects', team_id: OTHER });
  assert.equal(e.modal(), null, 'auto-closed when target row disappears');
});

test('the item is greyed with its reason: no project, a reader, an unsaved answer, 30 decisions known (read when a form opens, dropped by a brain change)', async (t) => {
  const e = formEnv(t, { answers: { projectDecisionsList: { ok: true, rev: 4, decisions: decisions(30) } } });
  const item = (over = {}) => e.save.menuItem({ project: PROJECT, writer: true, open: () => {}, ...over });
  const plain = item();
  assert.deepEqual([plain.value, plain.label, plain.disabled, plain.description], ['save-decision', 'Save as decision', undefined, undefined]);
  assert.equal(item({ project: null }).description, BELONGS);
  assert.equal(item({ project: null }).disabled, true);
  assert.equal(strip(item({ writer: false }).description), 'Only jenny-site’s writers and admins can save decisions.');
  assert.equal(item({ unsaved: 'This answer is not saved yet.' }).description, 'This answer is not saved yet.');
  assert.equal(item({ project: null, writer: false }).description, BELONGS, 'outside a project that comes first');
  assert.equal(e.calls.length, 0, 'building the item reads nothing');
  e.open();
  await flush();
  assert.equal(e.sent('projectDecisionsList').length, 1, 'the count is read when the form opens');
  assert.equal(item().description, FULL);
  assert.equal(item().disabled, true);
  assert.equal(item({ project: { id: P2, name: 'other' } }).disabled, undefined, 'another project’s count is not known');
  assert.equal(e.modal('.team-promote__error').textContent, FULL, 'a form opened on a full project says so at once');
  e.open();
  await flush();
  assert.equal(e.sent('projectDecisionsList').length, 1, 'the same read is not made again for the next form');
  e.hear({ type: 'brain', team_id: OTHER, project_id: P1, rev: 8 });
  assert.equal(item().disabled, undefined, 'a brain change drops the count: it is not trusted until read again');
  e.open();
  await flush();
  assert.equal(e.sent('projectDecisionsList').length, 2, 'and the next form reads it afresh');
  assert.equal(item().description, FULL);
});

test('the title and body fields have no maxlength (it counts UTF-16 units): 120 emoji stay whole and save', async (t) => {
  const e = formEnv(t);
  e.open({ text: 'x' });
  await flush();
  assert.deepEqual(['title', 'body'].map((f) => e.modal('[data-decision-field="' + f + '"]').hasAttribute('maxlength')), [false, false]);
  e.type('title', '😀'.repeat(120));
  e.mAct('save').click();
  await flush();
  assert.equal(Array.from(e.sent('projectDecisionAdd')[0].title).length, 120);
});

test('plainText: mentions as names, link tokens and trailing blanks gone', () => {
  assert.equal(decisionSave.plainText('hi <@member_a> <@jenny>  \nbye jenny-team:team_X/chan_team/3/msg_1', (id) => (id === 'member_a' ? 'Ann' : '')), 'hi @Ann @Jenny\nbye');
  assert.equal(decisionSave.plainText(null), '');
  assert.equal(decisionSave.cut('a😀b', 2), 'a😀');
  assert.equal(decisionSave.cut('a😀b', 1), 'a');
});

// ------------------------------------------------------------------ the channel message menu

const SUB = 'chan_psub_' + P1 + '_' + 'b'.repeat(16);
const CUSTOM = 'chan_c_' + 'a'.repeat(16);
const AUDIENCE = [ME, DOT, MAYA];
const ROWS = [chatChannel({ name: 'team', topic: '', created_by: null, archived: false, archived_by: null, changes: [] }),
  chatChannel({ channel_id: CUSTOM, kind: 'channel', name: 'design', topic: '', created_by: MAYA, archived: false, archived_by: null, changes: [], rev: 3 }),
  chatChannel({ channel_id: 'chan_' + P1, kind: 'project', audience: AUDIENCE }),
  chatChannel({ channel_id: SUB, kind: 'project_sub', project_id: P1, name: 'palette-bugs', topic: '', created_by: MAYA, archived: false, archived_by: null, changes: [], audience: AUDIENCE, rev: 2 }),
  chatChannel({ channel_id: 'chan_dm_' + 'c'.repeat(64), kind: 'dm', participants: [DOT, ME].sort() })];
const DM = ROWS[4].channel_id;
const lists = (role) => listAnswer({ projects: [project(P1, 'jenny-site', role), project(P2, 'palette-tools', 'admin')] });

async function openChannel(t, id, { role = 'writer', team = memberTeam(), text = 'Keep all colours in tokens.css', answers = {} } = {}) {
  const { h } = await openProjects({ team, list: lists(role), answers: {
    chatOverview: overview({ channels: ROWS, members: CHAT_PEOPLE }),
    chatHistory: (p) => ({ ok: true, has_more: false, channel_id: p.channel_id, messages: [message(1, { channel_id: p.channel_id, text, deleted: null }), message(2, { channel_id: p.channel_id, text: 'second' })] }),
    projectDecisionsList: { ok: true, rev: 4, decisions: [] }, projectDecisionAdd: { ok: true, rev: 5, brief: {}, decisions: decisions(1) }, ...answers } });
  t.after(h.restore);
  h.view.q('[data-team-channel="' + id + '"]').click();
  await flush();
  return h;
}
const rowOf = (h, seq = 1) => h.view.q('[data-team-region="timeline"] .team-msg[data-message-id="' + msgId(seq) + '"]');
const labelsOf = (h) => [...menu(h).querySelectorAll('.inv-context-menu-item')].map((el) => el.textContent.trim());
const saveItem = (h) => menu(h).querySelector('[data-value="save-decision"]');
const reasonOf = (h) => ((saveItem(h).querySelector('.inv-context-menu-description') || {}).textContent || '');
const openMenu = (h, seq = 1) => { rowOf(h, seq).querySelector('[data-team-msg-action="more"]').click(); return menu(h); };
const typeIn = (h, field, value) => { const el = h.modal('[data-decision-field="' + field + '"]'); el.value = value; el.dispatchEvent(new h.window.Event('input', { bubbles: true })); };

test('in a project channel and its sub-channel a writer gets Save as decision right after Pin', async (t) => {
  for (const id of ['chan_' + P1, SUB]) {
    const h = await openChannel(t, id);
    openMenu(h);
    const labels = labelsOf(h);
    assert.deepEqual(labels.slice(0, 8), ['Add reaction', 'PinP', 'Save as decision', 'Make a ticket…This team’s host needs a newer Jenny for tickets.', 'Send to Jenny', 'Copy', 'Copy as Markdown', 'Copy with source'], id);
    assert.equal(saveItem(h).disabled, false, 'enabled');
    h.restore();
  }
});

test('greyed with its reason in #team, a custom channel and a direct message, for a project reader and a read-only member', async (t) => {
  const cases = [['chan_team', {}, BELONGS], [CUSTOM, {}, BELONGS], [DM, {}, BELONGS],
    ['chan_' + P1, { role: 'reader' }, 'Only jenny-site’s writers and admins can save decisions.'],
    [SUB, { role: 'reader' }, 'Only jenny-site’s writers and admins can save decisions.'],
    ['chan_' + P1, { team: memberTeam({ role: 'read_only' }) }, 'Only jenny-site’s writers and admins can save decisions.']];
  for (const [id, over, why] of cases) {
    const h = await openChannel(t, id, over);
    openMenu(h);
    const item = saveItem(h);
    assert.ok(item, 'listed, not hidden: ' + id);
    assert.equal(item.disabled, true, id);
    assert.equal(strip(reasonOf(h)), why, id);
    item.click();
    await flush();
    assert.equal(h.modal('[data-decision-form]'), null, 'a greyed item opens nothing');
    h.restore();
  }
});

test('a right-click menu lists it after Pin too; a deleted message has none', async (t) => {
  const h = await openChannel(t, 'chan_' + P1, { answers: { chatHistory: (p) => ({ ok: true, has_more: false, channel_id: p.channel_id,
    messages: [message(1, { channel_id: p.channel_id, text: 'live' }), message(2, { channel_id: p.channel_id, text: '', deleted: { at: '2026-11-12T10:00:00.000Z', by: DOT } })] }) } });
  rowOf(h).dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 6 }));
  assert.deepEqual(labelsOf(h).slice(0, 10), ['Reply in threadR', 'Copy linkL', 'Add reaction', 'PinP', 'Save as decision', 'Make a ticket…This team’s host needs a newer Jenny for tickets.', 'Send to Jenny', 'Copy', 'Copy as Markdown', 'Copy with source']);
  h.window.document.body.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  const gone = rowOf(h, 2);
  assert.ok(gone, 'the deleted message is drawn');
  gone.dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 6 }));
  assert.equal(menu(h) ? saveItem(h) : null, null, 'not offered on a deleted message');
});

test('the form opens under the message, saves with the channel source and says so; typing survives a redraw of the row', async (t) => {
  const h = await openChannel(t, 'chan_' + P1, { text: 'Keep all colours in tokens.css\nno hex values in components, <@member_maya> agrees' });
  openMenu(h);
  saveItem(h).click();
  await flush();
  const form = h.modal('[role="dialog"][aria-modal="true"] [data-decision-form]');
  assert.ok(form && rowOf(h).querySelector('[data-decision-form]') === null, 'the form is in a modal, not inside the row');
  assert.equal(form.classList.contains('team-modal-form'), true);
  assert.equal(h.window.document.activeElement, form.querySelector('[data-decision-field="title"]'));
  assert.equal(form.querySelector('[data-decision-field="title"]').value, 'Keep all colours in tokens.css');
  assert.equal(form.querySelector('[data-decision-field="body"]').value, 'Keep all colours in tokens.css\nno hex values in components, @Maya agrees');
  typeIn(h, 'title', 'Colours: tokens only');
  const typed = h.modal('[data-decision-field="title"]');
  h.listeners.chat({ team_id: OTHER, type: 'presence' });
  await flush();
  assert.equal(h.modal('[data-decision-field="title"]'), typed, 'the modal input was not replaced');
  h.modal('[data-step-modal-action="save"]').click();
  await flush();
  assert.deepEqual(h.sent('projectDecisionAdd').map((c) => c.payload), [{ team_id: OTHER, project_id: P1, expected_rev: 4, title: 'Colours: tokens only',
    body: 'Keep all colours in tokens.css\nno hex values in components, @Maya agrees', source_ref: { kind: 'message', channel_id: 'chan_' + P1, message_id: msgId(1) } }]);
  assert.equal(h.modal(), null);
  assert.equal(strip(h.view.q('.team-copied .inv-toast__message').textContent), 'Saved to jenny-site’s decisions.');
  assert.equal(h.window.document.activeElement, rowOf(h), 'the focus is back on the message');
});

test('a refusal in a channel keeps the form and its words; Esc closes it; a project known to be full greys the item', async (t) => {
  const h = await openChannel(t, SUB, { answers: { projectDecisionsList: { ok: true, rev: 4, decisions: decisions(30) }, projectDecisionAdd: failure('team_brain_full') } });
  assert.equal((openMenu(h), saveItem(h).disabled), false, 'nothing is known of the count before a form is opened: the menu reads nothing');
  assert.equal(h.sent('projectDecisionsList').length, 0, 'opening the menu made no list call');
  saveItem(h).click();
  await flush();
  assert.equal(h.modal('.team-promote__error').textContent, FULL, 'the form opened on a full project says so at once');
  typeIn(h, 'body', 'my own words');
  h.modal('[data-step-modal-action="save"]').click();
  await flush();
  assert.equal(h.modal('.team-promote__error').textContent, FULL);
  assert.equal(h.modal('[data-decision-field="body"]').value, 'my own words');
  assert.equal(h.sent('projectDecisionAdd')[0].payload.source_ref.channel_id, SUB, 'a sub-channel message names its own channel');
  h.modal('[data-decision-field="title"]').dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(h.modal(), null);
  assert.equal(h.sent('projectDecisionAdd').length, 1, 'Esc made no call');
  openMenu(h);
  assert.equal(saveItem(h).disabled, true, 'the full project is known now: greyed with the sentence');
  assert.equal(reasonOf(h), FULL);
});

test('markup in a channel message stays text in the form', async (t) => {
  const hostile = '<img src=x onerror=alert(1)> done';
  const h = await openChannel(t, 'chan_' + P1, { text: hostile });
  openMenu(h);
  saveItem(h).click();
  await flush();
  const form = h.modal('[data-decision-form]');
  assert.equal(form.querySelector('img'), null);
  assert.equal(form.querySelector('[data-decision-field="title"]').value, hostile);
  assert.equal(form.querySelector('[data-decision-field="body"]').value, hostile);
});

// ------------------------------------------------------------------ the Project Chat row menu

const projectActions = require('../renderer/team/renderer-team-project-actions');

// The actions module over a stub conversation: rows as the conversation draws them, the answers it was given.
function chatEnv(t, { role = 'writer', answers = {}, rows = null, thread = null } = {}) {
  const dom = new JSDOM('<body><div id="root"><div data-conv-region="log"></div></div></body>', { pretendToBeVisual: true });
  globalsFor(t, dom.window);
  const root = dom.window.document.getElementById('root');
  const log = root.querySelector('[data-conv-region="log"]');
  const mine = { id: 'm1', role: 'user', kind: 'message', content: 'Why twice? <@member_maya> asked\nsecond line', author: { kind: 'member', member_id: DOT }, timestamp: '2026-11-12T10:31:00.000Z' };
  const teamMsg = { id: 'm3', role: 'user', kind: 'team_message', content: 'Use tokens.css', author: { kind: 'member', member_id: MAYA }, timestamp: '2026-11-12T10:32:00.000Z', deleted: null };
  const gone = { id: 'm4', role: 'user', kind: 'team_message', content: '', author: { kind: 'member', member_id: MAYA }, timestamp: '2026-11-12T10:33:00.000Z', deleted: { at: 'x' } };
  const said = { id: 'm2', role: 'assistant', kind: 'message', content: 'It reads it once in **load**.', timestamp: '2026-11-12T10:31:30.000Z' };
  const turns = [{ id: 'after:m1', kind: 'turn', prompt: mine, text: said.content, messages: [said], startedAt: said.timestamp }, { id: 'after:m9', kind: 'turn', prompt: null, text: 'Not saved yet', messages: [], startedAt: said.timestamp }];
  log.innerHTML = rows || ['<div class="team-msg" tabindex="0" data-message-id="m1"><p class="team-msg__text">Why twice?</p></div>',
    '<div class="team-msg" tabindex="0" data-turn-id="after:m1"><p class="team-msg__text">It reads it once in load.</p></div>',
    '<div class="team-msg" tabindex="0" data-turn-id="after:m9"><p class="team-msg__text">Not saved yet</p></div>',
    '<div class="team-msg" tabindex="0" data-message-id="m3"><p class="team-msg__text">Use tokens.css</p></div>',
    '<div class="team-msg" tabindex="0" data-message-id="m4"><p class="team-msg__text"></p></div>'].join('');
  const calls = [];
  const shown = [];
  const savedMenu = globalThis.inventoryContextMenu;
  globalThis.inventoryContextMenu = { show: (opts) => { shown.push(opts); }, hide: () => {} };
  t.after(() => { if (savedMenu === undefined) delete globalThis.inventoryContextMenu; else globalThis.inventoryContextMenu = savedMenu; });
  const names = { [DOT]: 'Dot', [MAYA]: 'Maya' };
  const actions = projectActions.createActions({ root, teamId: OTHER, projectId: P1, sessionId: S1, board: false, online: () => true, running: () => false, role: () => role, me: () => DOT,
    messages: () => [mine, said, teamMsg, gone], view: () => ({ turns }), snapshot: () => null, nameOf: (id) => names[id] || '', projectName: () => 'jenny-site', promptMax: 4000,
    timers: { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id) }, errorText: (error) => words.errorText(error), timeText: () => '', receiptHtml: () => '',
    redraw: () => {}, react: () => {}, openTurn: () => {}, thread,
    call: async (method, payload) => { calls.push({ method, payload }); const a = answers[method]; return typeof a === 'function' ? a(payload) : (a || { ok: true, rev: 6, decisions: [], brief: {} }); } });
  t.after(() => actions.dispose());
  const row = (attr, id) => [...root.querySelectorAll('.team-msg')].find((el) => el.dataset[attr] === id);
  const menuOf = (r) => { shown.length = 0; r.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 2 })); return shown[0]; };
  const q = (selector) => root.querySelector(selector);
  const modal = (selector) => { const m = dom.window.document.querySelector('[data-step-modal]'); return selector ? (m ? m.querySelector(selector) : null) : m; };
  const sent = (method) => calls.filter((c) => c.method === method).map((c) => c.payload);
  return { root, actions, row, menuOf, q, modal, calls, sent, window: dom.window, doc: dom.window.document };
}
const itemOf = (opts, value) => opts.items.find((i) => i.value === value);

test('Project Chat rows: Save as decision follows Reply in thread, and greys with the reasons; not on a deleted message', async (t) => {
  const e = chatEnv(t);
  const m = e.menuOf(e.row('messageId', 'm1'));
  const values = m.items.map((i) => (i.separator ? '-' : i.value));
  assert.deepEqual(values.slice(0, 4), ['reply-project', 'save-decision', 'make-ticket', '-'], 'no thread column here: right after the channel reply; with one it follows Reply in thread');
  assert.equal(itemOf(m, 'save-decision').disabled, undefined);
  assert.equal(itemOf(m, 'save-decision').label, 'Save as decision');
  const jenny = e.menuOf(e.row('turnId', 'after:m9'));
  assert.equal(itemOf(jenny, 'save-decision').description, 'This answer is not saved yet.');
  assert.equal(itemOf(jenny, 'save-decision').disabled, true);
  assert.equal(itemOf(e.menuOf(e.row('messageId', 'm4')), 'save-decision'), undefined, 'not on a deleted message');
  const reader = chatEnv(t, { role: 'reader' });
  const grey = itemOf(reader.menuOf(reader.row('messageId', 'm3')), 'save-decision');
  assert.equal(grey.disabled, true);
  assert.equal(strip(grey.description), 'Only jenny-site’s writers and admins can save decisions.');
});

test('Project Chat rows: where a row can hold a thread the item follows Reply in thread', async (t) => {
  const e = chatEnv(t, { thread: { may: () => true, rootOf: () => ({ id: 'root1', kind: 'member' }), open: () => {} } });
  const m = e.menuOf(e.row('messageId', 'm1'));
  assert.deepEqual(m.items.map((i) => (i.separator ? '-' : i.value)).slice(0, 5), ['reply-project', 'reply-thread', 'save-decision', 'make-ticket', '-']);
});

test('Project Chat rows: the form opens under the row, saves with a turn source and says so', async (t) => {
  const e = chatEnv(t, { answers: { projectDecisionsList: { ok: true, rev: 9, decisions: decisions(2) } } });
  const jenny = e.menuOf(e.row('turnId', 'after:m1'));
  itemOf(jenny, 'save-decision').action();
  await flush();
  const form = e.modal('[data-decision-form]');
  assert.ok(form && e.q('[data-decision-form]') === null, 'the form is in a modal, not inside the row');
  assert.equal(form.querySelector('[data-decision-field="title"]').value, 'It reads it once in **load**.');
  assert.equal(e.doc.activeElement, form.querySelector('[data-decision-field="title"]'));
  assert.equal(e.doc.querySelectorAll('[data-decision-form]').length, 1);
  e.modal('[data-step-modal-action="save"]').click();
  await flush();
  assert.deepEqual(e.sent('projectDecisionAdd'), [{ team_id: OTHER, project_id: P1, expected_rev: 9, title: 'It reads it once in **load**.',
    body: 'It reads it once in **load**.', source_ref: { kind: 'turn', session_id: S1, message_id: 'm2' } }]);
  assert.equal(e.modal(), null);
  assert.equal(strip(e.q('.team-copied .inv-toast__message').textContent), 'Saved to jenny-site’s decisions.');
  assert.equal(e.doc.activeElement, e.row('turnId', 'after:m1'), 'the focus is back on the row');
});

test('Project Chat rows: a prompt and a teammate message use their own ids; names replace mentions; a refusal keeps the form', async (t) => {
  const e = chatEnv(t, { answers: { projectDecisionAdd: failure('team_brain_conflict') } });
  itemOf(e.menuOf(e.row('messageId', 'm1')), 'save-decision').action();
  await flush();
  const form = e.modal('[data-decision-form]');
  assert.equal(form.querySelector('[data-decision-field="title"]').value, 'Why twice? @Maya asked');
  assert.equal(form.querySelector('[data-decision-field="body"]').value, 'Why twice? @Maya asked\nsecond line');
  e.modal('[data-step-modal-action="save"]').click();
  await flush();
  const refused = e.modal('.team-promote__error');
  assert.equal(refused.textContent, CONFLICT);
  assert.equal(e.sent('projectDecisionAdd').length, 2, 'the conflict was tried twice');
  assert.deepEqual(e.sent('projectDecisionAdd').map((p) => p.source_ref), [{ kind: 'turn', session_id: S1, message_id: 'm1' }, { kind: 'turn', session_id: S1, message_id: 'm1' }]);
  assert.equal(e.modal('[data-decision-field="title"]').value, 'Why twice? @Maya asked', 'the typed words are kept');
  e.modal('[data-decision-field="title"]').dispatchEvent(new e.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(e.modal(), null);
  itemOf(e.menuOf(e.row('messageId', 'm3')), 'save-decision').action();
  assert.ok(e.modal('[data-decision-form]'), 'a teammate’s message opens one too');
  itemOf(e.menuOf(e.row('messageId', 'm1')), 'save-decision').action();
  assert.equal(e.doc.querySelectorAll('[data-decision-form]').length, 1, 'one at a time');
  assert.equal(e.modal('[data-decision-field="title"]').value, 'Why twice? @Maya asked');
});

test('Project Chat rows: the modal stays intact when the conversation redraws its rows (mark)', async (t) => {
  const e = chatEnv(t);
  itemOf(e.menuOf(e.row('messageId', 'm1')), 'save-decision').action();
  await flush();
  const field = e.modal('[data-decision-field="title"]');
  const log = e.q('[data-conv-region="log"]');
  const markup = log.innerHTML;
  log.innerHTML = markup;
  e.actions.mark(log);
  assert.equal(e.modal('[data-decision-field="title"]'), field, 'modal on document.body survives log redraw');
  assert.equal(e.q('[data-decision-form]'), null, 'mark does not inject an inline copy');
});

test('through the mounted conversation: the form sits in the answer’s row, main accepts its payloads', async (t) => {
  const { mount } = require('./helpers/team-conversation-mount');
  const { snapshot, message: row } = require('./helpers/team-project-renderer-host');
  const shown = [];
  const saved = globalThis.inventoryContextMenu;
  globalThis.inventoryContextMenu = { show: (opts) => { shown.push(opts); }, hide: () => {} };
  t.after(() => { if (saved === undefined) delete globalThis.inventoryContextMenu; else globalThis.inventoryContextMenu = saved; });
  const m = mount(t, { answers: { projectDecisionsList: { ok: true, rev: 3, decisions: [] }, projectDecisionAdd: { ok: true, rev: 4, brief: {}, decisions: decisions(1) } },
    open: { ok: true, snapshot: snapshot({ messages: [row('m1', 'user', 'Why twice?', { author: { kind: 'member', member_id: MAYA } }), row('m2', 'assistant', 'It reads it once in **load**.')] }) } });
  await flush();
  const answer = [...m.root.querySelectorAll('.team-msg')].find((el) => el.dataset.turnId === 'after:m1');
  answer.dispatchEvent(new m.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 6 }));
  const item = shown[0].items.find((i) => i.value === 'save-decision');
  assert.equal(item.disabled, undefined);
  item.action();
  await flush();
  const form = () => m.window.document.querySelector('[data-step-modal] [data-decision-form]');
  assert.ok(form() && m.root.querySelector('[data-decision-form]') === null, 'the form is in a modal on document.body');
  m.window.document.querySelector('[data-step-modal] [data-step-modal-action="save"]').click();
  await flush();
  assert.equal(form(), null, 'saved: closed');
  assert.deepEqual(m.sent('projectDecisionAdd').map((p) => p.source_ref), [{ kind: 'turn', session_id: S1, message_id: 'm2' }]);
  assert.equal(strip(m.q('.team-copied').textContent), 'Saved to jenny-site’s decisions.');
});
