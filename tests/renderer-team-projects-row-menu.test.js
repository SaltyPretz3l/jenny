'use strict';

// new-test-file: the conversation row menu (row 169); tests/renderer-team-projects-column.test.js is at its line cap
// The Projects section's conversation rows: the menu button, right-click and Shift+F10, the inline rename field, the
// delete confirm, the running dot, and the row state it keeps across redraws. Driven through the real Team tab.

const test = require('node:test');
const assert = require('node:assert/strict');

const { P1, P2, S1, S2, S3, OTHER, project, conversation, listAnswer, openProjects, projectRow, flush, memberTeam } = require('./helpers/team-project-renderer-host');

const label = (el) => el.getAttribute('aria-label');

// ------------------------------------------------------------------ the conversation row's menu (row 169)

// openProjects loads a fresh copy of the project modules, so the column is read after it, never at the top.
const column = new Proxy({}, { get: (_target, name) => require('../renderer/team/renderer-team-project-column')[name] });
const { validatePayload } = require('../services/team/ipc-methods');

const convRow = (h, id) => h.view.q(`[data-conv-row="${id}"]`);
const convLink = (h, id) => convRow(h, id).querySelector('[data-team-tab-action="conv-open"]');
const menuButton = (h, id) => convRow(h, id).querySelector('[data-team-tab-action="conv-menu"]');
const menuItems = (h) => [...h.window.document.querySelectorAll('.inv-context-menu-item')];
const menuEl = (h) => h.window.document.querySelector('.inv-context-menu');
const field = (h) => h.modal('#teamConversationRename');
const note = (h, id) => convRow(h, id).nextElementSibling;
const typeInto = (h, el, value) => { el.value = value; el.dispatchEvent(new h.window.Event('input', { bubbles: true })); };
const press = (h, el, key, init = {}) => {
  const event = new h.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(event);
  return event;
};
const escapeMenu = (h) => h.window.document.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
const pick = (h, text) => menuItems(h).find((el) => el.textContent.startsWith(text)).click();
const openRename = (h, id) => { menuButton(h, id).click(); pick(h, 'Rename'); };
const openConfirm = (h, id) => { menuButton(h, id).click(); pick(h, 'Delete'); };
const STATUS_WHY = 'Only writers can change a chat’s status.';
const foldOpen = (h, id) => h.view.q(`[data-team-tab-action="project-fold"][data-project-id="${id}"]`).click();

test('row 169: a conversation row is a link and a menu button; a running turn is a dot with a name, not a word; New conversation has its plus', async (t) => {
  const { h, push } = await openProjects();
  t.after(h.restore);
  const row = convRow(h, S1);
  assert.equal(row.tagName, 'DIV');
  assert.ok(row.classList.contains('team-row--conv'));
  assert.equal(convLink(h, S1).textContent, 'Palette loader cleanup');
  const button = menuButton(h, S1);
  assert.deepEqual([button.getAttribute('aria-label'), button.getAttribute('title'), button.getAttribute('aria-haspopup'), button.getAttribute('aria-expanded')],
    ['Actions for Palette loader cleanup', 'Actions for Palette loader cleanup', 'menu', 'false']);
  assert.equal(row.querySelector('.team-row__trail'), null, 'no facts, no trail');
  push({ kind: 'activity', session_id: S1, running: true, approvals: 0 });
  const dot = convRow(h, S1).querySelector('.status-dot--active');
  assert.deepEqual([dot.getAttribute('role'), dot.getAttribute('aria-label')], ['img', 'running']);
  assert.equal(convRow(h, S1).querySelector('.team-row__role'), null, 'the word is gone');
  assert.ok(!convLink(h, S1).textContent.includes('running'));
  push({ kind: 'activity', session_id: S1, running: true, approvals: 2 });
  assert.equal(label(convLink(h, S1)), 'Palette loader cleanup, 2 approvals waiting');
  assert.equal(convRow(h, S1).querySelector('.status-dot--active'), null, 'it waits: no running mark');
  assert.equal(convRow(h, S1).querySelector('.team-row__trail .team-wait').textContent, '2');
  const fresh = h.view.q('[data-team-tab-action="conv-new"]');
  assert.equal(fresh.querySelector('.team-row__name').textContent, 'New chat', 'the plus is in the glyph slot, not in the name');
  assert.equal(label(fresh), 'New Project Chat in jenny-site');
  assert.equal(fresh.querySelector('[aria-hidden="true"]').textContent, '+');
});

test('row 169: rowMenu by role, running and the team owner', () => {
  const read = (over) => column.rowMenu({ role: 'writer', owner: false, running: false, ...over }).map((item) => [item.id, item.disabled, item.description]);
  const ADMINS = 'Only the project’s admins can delete';
  const RENAMERS = 'Only writers and admins can rename';
  assert.deepEqual(read({ role: 'reader' }), [['rename', true, RENAMERS], ['delete', true, ADMINS]]);
  assert.deepEqual(read({ role: 'writer' }), [['rename', false, ''], ['delete', true, ADMINS]]);
  assert.deepEqual(read({ role: 'admin' }), [['rename', false, ''], ['delete', false, '']]);
  assert.deepEqual(read({ role: 'owner' }), [['rename', false, ''], ['delete', false, '']]);
  assert.deepEqual(read({ role: 'admin', running: true }), [['rename', false, ''], ['delete', true, 'A turn is running. Stop it first']]);
  assert.deepEqual(read({ role: 'reader', owner: true }), [['rename', false, ''], ['delete', false, '']], 'the team owner may do what an admin may');
  assert.deepEqual(read({ role: 'writer', owner: true, running: true })[1], ['delete', true, 'A turn is running. Stop it first']);
  assert.deepEqual(column.rowMenu({ role: 'admin' }).map((item) => [item.label, item.danger]), [['Rename', false], ['Delete', true]]);
});

test('row 169: the menu button opens the menu; a reader finds both choices disabled with their reasons', async (t) => {
  const { h } = await openProjects({ team: memberTeam({ role: 'read_only' }), list: listAnswer({ projects: [project(P1, 'jenny-site', 'reader')] }) });
  t.after(h.restore);
  assert.ok(menuButton(h, S1), 'a reader gets the button');
  menuButton(h, S1).click();
  assert.equal(menuButton(h, S1).getAttribute('aria-expanded'), 'true');
  assert.equal(menuEl(h).getAttribute('aria-label'), 'Actions for Palette loader cleanup');
  assert.deepEqual(menuItems(h).map((el) => [(el.querySelector('.inv-context-menu-text > span:first-child') || el.querySelector('span')).textContent, el.disabled]),
    [['Pin to the top', true], ['Mark “Needs review”', true], ['Resolve', true], ['Rename', true], ['Copy name', false], ['Copy link', false], ['Export conversation…', false], ['Delete', true]]);
  assert.deepEqual([...menuEl(h).querySelectorAll('.inv-context-menu-description')].map((el) => el.textContent),
    [STATUS_WHY, STATUS_WHY, STATUS_WHY, 'Only writers and admins can rename', 'Only the project’s admins can delete']);
  menuButton(h, S1).click();
  assert.equal(menuEl(h), null, 'the button closes its own menu');
  assert.equal(menuButton(h, S1).getAttribute('aria-expanded'), 'false');
});

test('row 169: Rename opens a modal with the title selected; Enter sends trimmed title, closes modal and restores focus', async (t) => {
  const { h } = await openProjects();
  t.after(h.restore);
  const listReads = h.sent('projectList').length;
  openRename(h, S1);
  assert.equal(menuEl(h), null);
  assert.ok(h.modal('[role="dialog"][aria-modal="true"]'), 'opens in a modal dialog');
  assert.equal(field(h).value, 'Palette loader cleanup');
  assert.equal(h.window.document.activeElement, field(h), 'the field has the focus');
  assert.deepEqual([field(h).selectionStart, field(h).selectionEnd], [0, 'Palette loader cleanup'.length], 'text is selected');
  assert.equal(field(h).getAttribute('aria-label'), 'Conversation name');
  assert.equal(convRow(h, S1).classList.contains('team-inline-name'), false, 'row stays untouched');
  assert.ok(convLink(h, S1), 'row link stays mounted behind the modal');
  typeInto(h, field(h), '  Palette loader tidy-up  ');
  assert.equal(press(h, field(h), 'Enter').defaultPrevented, true);
  await flush();
  const payload = { team_id: OTHER, session_id: S1, title: 'Palette loader tidy-up' };
  assert.deepEqual(h.sent('conversationRename').map((c) => c.payload), [payload]);
  assert.equal(validatePayload('conversationRename', payload).ok, true);
  assert.equal(h.modal(), null, 'the modal closed');
  assert.equal(column.rowOf(OTHER), null);
  assert.equal(h.window.document.activeElement, convLink(h, S1));
  assert.ok(h.sent('projectList').length > listReads, 'the list is read again');
});

test('row 169: Escape and Cancel close the rename modal with no call; unchanged/empty send nothing; focusout does not save', async (t) => {
  const { h } = await openProjects();
  t.after(h.restore);
  openRename(h, S1);
  typeInto(h, field(h), 'Something else');
  press(h, field(h), 'Escape');
  assert.equal(h.modal(), null);
  assert.equal(h.window.document.activeElement, convLink(h, S1));
  openRename(h, S1);
  typeInto(h, field(h), 'Something else');
  h.modal('[data-step-modal-action="cancel"]').click();
  assert.equal(h.modal(), null);
  assert.equal(h.window.document.activeElement, convLink(h, S1));
  openRename(h, S1);
  press(h, field(h), 'Enter');
  await flush();
  assert.equal(h.modal(), null, 'unchanged closes');
  openRename(h, S1);
  typeInto(h, field(h), '   ');
  press(h, field(h), 'Enter');
  await flush();
  assert.equal(h.modal(), null, 'empty closes');
  openRename(h, S2);
  typeInto(h, field(h), 'Not saved on blur');
  field(h).dispatchEvent(new h.window.FocusEvent('focusout', { bubbles: true }));
  await flush();
  assert.ok(h.modal(), 'blur/focusout does not close or auto-save the modal');
  assert.equal(h.sent('conversationRename').length, 0, 'nothing was sent');
  h.modal('[data-step-modal-action="save"]').click();
  await flush();
  assert.deepEqual(h.sent('conversationRename').map((c) => c.payload.title), ['Not saved on blur'], 'Save button submits');
});

test('row 169: a refused rename keeps the modal and typed text and says why inside the modal', async (t) => {
  const { h } = await openProjects({ answers: { conversationRename: { ok: false, error: { reason: 'revision_conflict' } } } });
  t.after(h.restore);
  openRename(h, S1);
  typeInto(h, field(h), 'A better name');
  press(h, field(h), 'Enter');
  await flush();
  assert.equal(field(h).value, 'A better name');
  assert.equal(field(h).disabled, false);
  assert.equal(h.window.document.activeElement, field(h));
  const status = h.modal('[role="status"]');
  assert.equal(status.textContent, 'This conversation changed meanwhile. Try again.');
  assert.equal(h.view.q('.team-proj__note'), null, 'no inline note under the sidebar row');
});

test('row 169: the rename modal survives a list redraw and auto-closes when the conversation disappears or tab hides', async (t) => {
  const { h, push } = await openProjects();
  t.after(h.restore);
  openRename(h, S1);
  typeInto(h, field(h), 'Half typed');
  push({ kind: 'activity', session_id: S2, running: true, approvals: 0 });
  push({ kind: 'projects', ...listAnswer() });
  await flush();
  assert.equal(field(h).value, 'Half typed');
  assert.equal(h.window.document.activeElement, field(h), 'the field keeps focus');
  assert.equal(h.sent('conversationRename').length, 0, 'the redraw did not save it');
  push({ kind: 'projects', ...listAnswer({ conversations: listAnswer().conversations.filter((c) => c.session_id !== S1) }) });
  await flush();
  assert.equal(h.modal(), null, 'the conversation left the list: its modal auto-closes');
  assert.equal(column.rowOf(OTHER), null);
  assert.equal(h.window.document.activeElement, convLink(h, S2), 'focus moves to neighbor row');
  openRename(h, S2);
  h.tab.hideTeamTab();
  assert.equal(h.modal(), null, 'hideTeamTab disposes open modal');
});

test('row 169: Delete asks first in a danger modal; Cancel restores focus; Delete deletes and moves focus to project row', async (t) => {
  const { h } = await openProjects();
  t.after(h.restore);
  foldOpen(h, P2);
  openConfirm(h, S3);
  assert.equal(h.view.q('.team-row__confirm'), null, 'no inline confirm in sidebar');
  const dialog = h.modal('[role="dialog"][aria-modal="true"]');
  assert.ok(dialog && dialog.classList.contains('inv-step-modal--danger'));
  assert.equal(dialog.querySelector('.inv-step-modal-title').textContent, 'Delete conversation');
  assert.equal(dialog.querySelector('.inv-step-modal-body p').textContent, 'Delete “Contrast checker” for everyone in palette-tools? This cannot be undone.');
  const cancel = dialog.querySelector('[data-step-modal-action="cancel"]');
  assert.equal(h.window.document.activeElement, cancel, 'Cancel has the focus');
  cancel.click();
  assert.equal(h.modal(), null);
  assert.equal(h.window.document.activeElement, convLink(h, S3));
  assert.equal(h.sent('conversationDelete').length, 0);
  openConfirm(h, S3);
  h.modal('[data-step-modal-action="delete"]').click();
  await flush();
  const payload = { team_id: OTHER, session_id: S3 };
  assert.deepEqual(h.sent('conversationDelete').map((c) => c.payload), [payload]);
  assert.equal(validatePayload('conversationDelete', payload).ok, true);
  assert.equal(h.modal(), null);
  assert.equal(column.rowOf(OTHER), null);
  assert.equal(h.window.document.activeElement, projectRow(h, P2), 'focus moves to project row when last chat is deleted');
});

test('row 169: deleting the conversation that is shown closes its page', async (t) => {
  const { h } = await openProjects();
  t.after(h.restore);
  foldOpen(h, P2);
  convLink(h, S3).click();
  await flush();
  assert.equal(column.viewOf(OTHER), column.conversationPage(S3));
  openConfirm(h, S3);
  h.modal('[data-step-modal-action="delete"]').click();
  await flush();
  assert.equal(column.viewOf(OTHER), '', 'the page closed');
});

test('row 169: a refused delete keeps the modal open with the sentence and returns focus to the row on Cancel', async (t) => {
  const { h } = await openProjects({ answers: { conversationDelete: { ok: false, error: { reason: 'revision_conflict' } } } });
  t.after(h.restore);
  foldOpen(h, P2);
  openConfirm(h, S3);
  h.modal('[data-step-modal-action="delete"]').click();
  await flush();
  assert.equal(h.view.q('.team-row__confirm'), null);
  assert.equal(h.modal('[role="alert"]').textContent, 'This conversation changed meanwhile. Try again.');
  assert.equal(h.view.q('.team-proj__note'), null, 'error stays inside the modal');
  h.modal('[data-step-modal-action="cancel"]').click();
  assert.equal(h.modal(), null);
  assert.equal(h.window.document.activeElement, convLink(h, S3));
});

test('row 169: a turn running in the conversation disables Delete with the reason', async (t) => {
  const { h, push } = await openProjects();
  t.after(h.restore);
  foldOpen(h, P2);
  push({ kind: 'activity', session_id: S3, running: true, approvals: 0 });
  menuButton(h, S3).click();
  const del = menuItems(h).find((el) => el.textContent.startsWith('Delete'));
  assert.equal(del.disabled, true);
  assert.ok(del.textContent.includes('A turn is running. Stop it first'));
});

test('row 169: right-click on a row, Shift+F10 and the Menu key on its link open the menu and stop the browser\'s own', async (t) => {
  const { h } = await openProjects();
  t.after(h.restore);
  const right = new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 12, clientY: 14 });
  convLink(h, S1).dispatchEvent(right);
  assert.equal(right.defaultPrevented, true);
  assert.ok(menuEl(h), 'right-click opened it');
  assert.equal(menuEl(h).getAttribute('aria-label'), 'Actions for Palette loader cleanup');
  escapeMenu(h);
  assert.equal(menuEl(h), null);
  convLink(h, S2).focus();
  assert.equal(press(h, convLink(h, S2), 'F10', { shiftKey: true }).defaultPrevented, true);
  assert.equal(menuButton(h, S2).getAttribute('aria-expanded'), 'true', 'Shift+F10 opened the menu of the row it was on');
  escapeMenu(h);
  assert.equal(menuEl(h), null);
  assert.equal(h.window.document.activeElement, menuButton(h, S2), 'the focus returns to the row');
  assert.equal(press(h, convLink(h, S1), 'ContextMenu').defaultPrevented, true);
  assert.ok(menuEl(h));
  escapeMenu(h);
  assert.equal(press(h, convLink(h, S1), 'F10').defaultPrevented, false, 'F10 alone is not the menu key');
  openRename(h, S1);
  const inField = new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
  field(h).dispatchEvent(inField);
  assert.equal(inField.defaultPrevented, false, 'the field keeps the browser\'s own menu');
});

test('row 169: hostile titles and project names are text in the row, the menu label, the field and the confirm sentence', async (t) => {
  const evil = '<img src=x onerror=1>‮evil';
  const { h } = await openProjects({ list: listAnswer({ projects: [project(P1, '<b>x</b>‮p', 'admin')], conversations: [conversation(S1, P1, evil)] }) });
  t.after(h.restore);
  const bare = () => h.view.q('.team-projects').querySelector('img, b, [onerror], [src]');
  assert.equal(bare(), null);
  assert.equal(label(menuButton(h, S1)), 'Actions for <img src=x onerror=1>evil');
  menuButton(h, S1).click();
  assert.equal(menuEl(h).getAttribute('aria-label'), 'Actions for <img src=x onerror=1>evil');
  assert.equal(menuEl(h).querySelector('img, [onerror]'), null);
  pick(h, 'Rename');
  assert.equal(field(h).value, '<img src=x onerror=1>evil');
  assert.equal(bare(), null);
  press(h, field(h), 'Escape');
  openConfirm(h, S1);
  assert.equal(h.modal('.inv-step-modal-body p').textContent, 'Delete “<img src=x onerror=1>evil” for everyone in <b>x</b>p? This cannot be undone.');
  assert.equal(h.modal('.inv-step-modal-body p').getAttribute('dir'), 'auto');
  assert.equal(h.modal('img, b, [onerror], [src]'), null);
  assert.equal(bare(), null);
  assert.equal(globalThis.pwned, undefined);
});

test('row 169: leaving the team clears the row state and closes the modal; so does forgetTeam', async (t) => {
  const { h, push } = await openProjects();
  t.after(h.restore);
  openRename(h, S1);
  assert.equal(column.rowOf(OTHER).mode, 'rename');
  push({ kind: 'team_gone' });
  await flush();
  assert.equal(column.rowOf(OTHER), null);
  assert.equal(h.modal(), null, 'leaving the team closes the open modal');
  column.openRow('team_other', S2, 'confirm');
  column.forgetTeam('team_other');
  assert.equal(column.rowOf('team_other'), null);
});

// ------------------------------------------------ row 223 Phase 7 C10: pinned, needs review, resolved

const prefs = require('../renderer/team/renderer-team-list-prefs');
const S4 = 'sess_' + 'd'.repeat(32);
const S5 = 'sess_' + 'e'.repeat(32);
const S6 = 'sess_' + 'f'.repeat(32);
// P1 in the host's order: S1 active, S2 needs review, S4 pinned, S5 resolved, S6 resolved and pinned; P2 holds S3.
const mixed = (over = {}) => listAnswer({ conversations: [conversation(S1, P1, 'Palette loader cleanup'), conversation(S2, P1, 'Blog post draft', { team_status: 'needs_review' }),
  conversation(S4, P1, 'Token audit', { team_pinned: true }), conversation(S5, P1, 'Old palette', { team_status: 'resolved' }),
  conversation(S6, P1, 'Astro move', { team_status: 'resolved', team_pinned: true }), conversation(S3, P2, 'Contrast checker')], ...over });
const openMixed = async (options = {}) => { prefs.reset(); return openProjects({ list: mixed(), ...options }); };
const ID = { [S1]: 'S1', [S2]: 'S2', [S3]: 'S3', [S4]: 'S4', [S5]: 'S5', [S6]: 'S6' };
const order = (h, project = P1) => h.view.qa(`[data-team-project="${project}"] [data-conv-row], [data-team-project="${project}"] .team-row--resolved-fold`)
  .map((el) => (el.dataset.convRow ? ID[el.dataset.convRow] : 'fold'));
const foldRow = (h, project = P1) => h.view.q(`[data-team-project="${project}"] .team-row--resolved-fold`);
const menuLabels = (h) => menuItems(h).map((el) => (el.querySelector('.inv-context-menu-text > span:first-child') || el.querySelector('span')).textContent);
const DOT_ID = memberTeam().member_id;

test('C10: under a project the pinned chats come first, then the others, then one fold row; resolved chats wait behind it', async (t) => {
  const { h } = await openMixed();
  t.after(h.restore);
  assert.deepEqual(order(h), ['S4', 'S1', 'S2', 'fold'], 'pinned first, the host\'s order inside each group, resolved hidden');
  assert.deepEqual(order(h, P2), ['S3'], 'a project with no resolved chat has no fold row');
  assert.equal(foldRow(h, P2), null);
  const fold = foldRow(h);
  assert.equal(fold.tagName, 'BUTTON');
  assert.deepEqual([fold.querySelector('.team-row__name').textContent, fold.getAttribute('aria-expanded'), fold.dataset.teamTabAction, label(fold), fold.getAttribute('title')],
    ['Resolved (2)', 'false', 'resolved-fold', 'Resolved (2)', 'Show resolved chats']);
  assert.ok(fold.classList.contains('team-row--link') && fold.dataset.teamProjectRow === 'true', 'a row button like the others');
  assert.equal(fold.querySelectorAll('.inv-disclosure-chevron').length, 1, 'one shared chevron');
  assert.equal(fold.querySelector('.inv-disclosure-chevron').classList.contains('is-open'), false, 'folded, it is not turned');
  assert.equal(fold.querySelector('svg'), null, 'no private SVG chevron');
  assert.equal(convRow(h, S5), null);
});

test('C10: the fold row opens the resolved chats under it with muted names, keeps its focus, and the choice is kept per member and project', async (t) => {
  const { h } = await openMixed();
  t.after(h.restore);
  foldRow(h).click();
  assert.deepEqual(order(h), ['S4', 'S1', 'S2', 'fold', 'S5', 'S6'], 'in the host\'s order, after the fold row');
  assert.deepEqual([foldRow(h).getAttribute('aria-expanded'), foldRow(h).getAttribute('title')], ['true', 'Hide resolved chats']);
  assert.equal(h.window.document.activeElement, foldRow(h), 'the focus stays on the row');
  for (const id of [S5, S6]) {
    assert.equal(convRow(h, id).dataset.teamStatus, 'resolved');
    assert.equal(convLink(h, id).querySelector('.team-row__name').dataset.muted, 'true');
  }
  assert.equal(convLink(h, S1).querySelector('.team-row__name').dataset.muted, undefined, 'an open chat is not muted');
  assert.deepEqual(prefs.read(OTHER).resolved, { [`${DOT_ID}|${P1}`]: true }, 'kept for this member and this project');
  foldRow(h).click();
  assert.deepEqual([order(h).join(), foldRow(h).getAttribute('aria-expanded'), Object.keys(prefs.read(OTHER).resolved).length], ['S4,S1,S2,fold', 'false', 0]);
  foldRow(h).click();
  assert.equal(foldRow(h).getAttribute('aria-expanded'), 'true');
});

test('C10: an open fold stays open across the list\'s redraws and the next opening of the tab; the project\'s fold is its own', async (t) => {
  const first = await openMixed();
  first.h.view.q(`[data-team-project="${P1}"] .team-row--resolved-fold`).click();
  first.push({ kind: 'projects', ...mixed() });
  await flush();
  assert.equal(foldRow(first.h).getAttribute('aria-expanded'), 'true', 'a list push does not shut it');
  first.h.restore();
  const { h } = await openProjects({ list: mixed() });
  t.after(h.restore);
  assert.equal(foldRow(h).getAttribute('aria-expanded'), 'true', 'read from the kept record');
  const second = mixed({ conversations: [conversation(S1, P1, 'Palette loader cleanup'), conversation(S3, P2, 'Contrast checker', { team_status: 'resolved' })] });
  prefs.reset();
  const again = await openProjects({ list: second });
  t.after(again.h.restore);
  assert.equal(foldRow(again.h, P2).getAttribute('aria-expanded'), 'false', 'another project, shut');
  assert.equal(foldRow(again.h, P1), null, 'and no row for a project with no resolved chat');
});

test('C10: the chat that is open is drawn under the shut fold even when it is resolved', async (t) => {
  const { h, push } = await openMixed();
  t.after(h.restore);
  foldRow(h).click();
  convLink(h, S5).click();
  await flush();
  assert.equal(column.viewOf(OTHER), column.conversationPage(S5));
  foldRow(h).click();
  assert.deepEqual(order(h), ['S4', 'S1', 'S2', 'fold', 'S5'], 'S5 stays, S6 goes');
  assert.equal(convLink(h, S5).getAttribute('aria-current'), 'true');
  assert.equal(foldRow(h).getAttribute('aria-expanded'), 'false');
  assert.equal(foldRow(h).querySelector('.team-row__name').textContent, 'Resolved (2)', 'the count is of every resolved chat');
  push({ kind: 'projects', ...mixed() });
  await flush();
  assert.deepEqual(order(h), ['S4', 'S1', 'S2', 'fold', 'S5']);
});

test('C10: Needs review is the amber dot with its title after the name, outside the trail; approvals keep their own mark; names end with the facts', async (t) => {
  const { h, push } = await openMixed();
  t.after(h.restore);
  const link = convLink(h, S2);
  const mark = link.querySelector('.team-wait[title="Needs review"]');
  assert.ok(mark.querySelector('.status-dot--pending'), 'the pending dot');
  assert.equal(mark.getAttribute('aria-hidden'), 'true');
  assert.equal(mark.closest('.team-row__trail'), null, 'not in the trail, which hides on hover');
  assert.equal(mark.previousElementSibling, link.querySelector('.team-row__name'), 'right after the name');
  assert.equal(link.querySelector('.team-row__trail'), null, 'no count: nothing else');
  assert.equal(label(link), 'Blog post draft, needs review');
  push({ kind: 'activity', session_id: S2, running: true, approvals: 2 });
  assert.equal(convLink(h, S2).querySelector('.team-row__trail .team-wait').textContent, '2', 'the approvals count has its own mark');
  assert.equal(convLink(h, S2).querySelectorAll('.status-dot--pending').length, 2, 'the review dot and the count\'s dot');
  assert.equal(label(convLink(h, S2)), 'Blog post draft, 2 approvals waiting, needs review');
  assert.equal(convLink(h, S1).querySelector('.team-wait'), null, 'an open chat has no mark');
  assert.equal(label(convLink(h, S1)), 'Palette loader cleanup');
  assert.equal(label(convLink(h, S4)), 'Token audit, pinned');
  foldRow(h).click();
  assert.equal(label(convLink(h, S5)), 'Old palette, resolved');
  assert.equal(label(convLink(h, S6)), 'Astro move, pinned, resolved');
  assert.equal(convLink(h, S5).querySelector('.team-wait'), null, 'a resolved chat has no dot');
});

test('C10: a pinned chat has the small pin in its glyph slot; the others keep the empty slot', async (t) => {
  const { h } = await openMixed();
  t.after(h.restore);
  const glyph = (id) => convLink(h, id).querySelector('.team-row__glyph');
  assert.ok(glyph(S4).classList.contains('team-row__glyph--pin'));
  assert.equal(glyph(S4).getAttribute('aria-hidden'), 'true');
  assert.ok(glyph(S4).querySelector('svg'));
  assert.deepEqual([glyph(S1).classList.contains('team-row__glyph--pin'), glyph(S1).textContent], [false, '']);
  foldRow(h).click();
  assert.ok(glyph(S6).classList.contains('team-row__glyph--pin'), 'a pinned resolved chat keeps its pin');
});

test('C10: a folded project and the Projects heading count approvals in open chats only', async (t) => {
  const done = mixed({ conversations: [conversation(S1, P1, 'Palette loader cleanup'), conversation(S3, P2, 'Contrast checker', { team_status: 'resolved' })] });
  prefs.reset();
  const { h, push } = await openProjects({ list: done });
  t.after(h.restore);
  push({ kind: 'activity', session_id: S3, running: true, approvals: 2 });
  assert.equal(projectRow(h, P2).querySelector('.team-wait'), null, 'P2 is folded and its only chat is resolved');
  assert.equal(projectRow(h, P2).querySelector('.status-dot--active'), null, 'not running either');
  h.view.q('[data-team-tab-action="section-fold"][data-section="projects"]').click();
  assert.equal(h.view.q('[data-team-section="projects"] .team-wait'), null, 'the heading adds up open chats only');
  push({ kind: 'projects', ...mixed({ conversations: [conversation(S1, P1, 'Palette loader cleanup'), conversation(S3, P2, 'Contrast checker')] }) });
  await flush();
  assert.equal(h.view.q('[data-team-section="projects"] .team-wait').textContent, '2', 'the same chat, open: it counts');
  h.view.q('[data-team-tab-action="section-fold"][data-section="projects"]').click();
  assert.equal(projectRow(h, P2).querySelector('.team-wait').textContent, '2');
});

test('C10: the menu offers Pin, Needs review and Resolve before Rename, worded for the chat\'s state', async (t) => {
  const { h } = await openMixed();
  t.after(h.restore);
  const labelsOf = (id) => { menuButton(h, id).click(); const out = menuLabels(h); escapeMenu(h); return out; };
  assert.deepEqual(labelsOf(S1), ['Pin to the top', 'Mark “Needs review”', 'Resolve', 'Rename', 'Copy name', 'Copy link', 'Export conversation…', 'Delete']);
  assert.deepEqual(labelsOf(S2), ['Pin to the top', 'Clear “Needs review”', 'Resolve', 'Rename', 'Copy name', 'Copy link', 'Export conversation…', 'Delete']);
  assert.deepEqual(labelsOf(S4), ['Unpin', 'Mark “Needs review”', 'Resolve', 'Rename', 'Copy name', 'Copy link', 'Export conversation…', 'Delete']);
  foldRow(h).click();
  assert.deepEqual(labelsOf(S5), ['Pin to the top', 'Mark “Needs review”', 'Reopen', 'Rename', 'Copy name', 'Copy link', 'Export conversation…', 'Delete']);
  menuButton(h, S1).click();
  assert.deepEqual(menuItems(h).slice(0, 3).map((el) => el.disabled), [false, false, false]);
  escapeMenu(h);
  convLink(h, S2).dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 4, clientY: 4 }));
  assert.deepEqual(menuLabels(h).slice(0, 3), ['Pin to the top', 'Clear “Needs review”', 'Resolve'], 'the context menu is the same menu');
  escapeMenu(h);
  press(h, convLink(h, S4), 'ContextMenu');
  assert.deepEqual(menuLabels(h).slice(0, 3), ['Unpin', 'Mark “Needs review”', 'Resolve'], 'and so is the keyboard\'s');
});

test('C10: each entry sends conversationStatus with only the field it changes; the list is read again, no row is patched', async (t) => {
  const { h } = await openMixed();
  t.after(h.restore);
  foldRow(h).click();
  const calls = [];
  const choose = async (id, text, change) => {
    const before = h.sent('projectList').length;
    menuButton(h, id).click();
    pick(h, text);
    await flush();
    const payload = { team_id: OTHER, project_id: P1, session_id: id, ...change };
    calls.push(payload);
    assert.equal(validatePayload('conversationStatus', payload).ok, true);
    assert.ok(h.sent('projectList').length > before, 'the list is read again');
  };
  await choose(S1, 'Pin to the top', { pinned: true });
  await choose(S4, 'Unpin', { pinned: false });
  await choose(S1, 'Mark “Needs review”', { status: 'needs_review' });
  await choose(S2, 'Clear “Needs review”', { status: 'active' });
  await choose(S1, 'Resolve', { status: 'resolved' });
  await choose(S5, 'Reopen', { status: 'active' });
  assert.deepEqual(h.sent('conversationStatus').map((c) => c.payload), calls);
  assert.deepEqual(order(h), ['S4', 'S1', 'S2', 'fold', 'S5', 'S6'], 'the host\'s list did not change, so neither did the rows');
  assert.equal(h.view.q('.team-proj__note'), null, 'and no error was shown');
});

test('C10: a reader and a read-only member see the three entries greyed with the reason, and a click sends nothing', async (t) => {
  const reader = await openMixed({ list: mixed({ projects: [project(P1, 'jenny-site', 'reader'), project(P2, 'palette-tools', 'reader')] }) });
  t.after(reader.h.restore);
  menuButton(reader.h, S1).click();
  const first = menuItems(reader.h).slice(0, 3);
  assert.deepEqual(first.map((el) => el.disabled), [true, true, true]);
  assert.deepEqual(first.map((el) => el.querySelector('.inv-context-menu-description').textContent), [STATUS_WHY, STATUS_WHY, STATUS_WHY]);
  for (const el of first) el.click();
  assert.equal(reader.h.sent('conversationStatus').length, 0);
  const only = await openMixed({ team: memberTeam({ role: 'read_only' }), list: mixed({ projects: [project(P1, 'jenny-site', 'writer'), project(P2, 'palette-tools', 'writer')] }) });
  t.after(only.h.restore);
  menuButton(only.h, S2).click();
  assert.deepEqual(menuItems(only.h).slice(0, 3).map((el) => [el.disabled, el.querySelector('.inv-context-menu-description').textContent]), [[true, STATUS_WHY], [true, STATUS_WHY], [true, STATUS_WHY]]);
});

test('C10: a host without the operation answers unsupported_operation: its sentence under the row, the row as it was; any other refusal shows its sentence', async (t) => {
  const { h } = await openMixed({ answers: { conversationStatus: { ok: false, error: { reason: 'unsupported_operation' } } } });
  t.after(h.restore);
  menuButton(h, S1).click();
  pick(h, 'Resolve');
  await flush();
  assert.equal(h.sent('conversationStatus').length, 1);
  assert.equal(note(h, S1).textContent, 'The team’s host runs an older Jenny that cannot do that. The owner needs to update it.');
  assert.equal(h.view.qa('.team-proj__note').length, 1, 'said once');
  assert.deepEqual(order(h), ['S4', 'S1', 'S2', 'fold'], 'the row stays where it was');
  menuButton(h, S1).click();
  assert.equal(h.view.q('.team-proj__note'), null, 'the next menu clears it');
  escapeMenu(h);
  const other = await openMixed({ answers: { conversationStatus: { ok: false, error: { reason: 'revision_conflict' } } } });
  t.after(other.h.restore);
  menuButton(other.h, S2).click();
  pick(other.h, 'Pin to the top');
  await flush();
  assert.equal(note(other.h, S2).textContent, 'This conversation changed meanwhile. Try again.');
  assert.equal(note(other.h, S2).getAttribute('role'), 'status');
});

test('C10: resolving the chat that is open keeps it open and drawn', async (t) => {
  const { h, push } = await openMixed();
  t.after(h.restore);
  convLink(h, S1).click();
  await flush();
  menuButton(h, S1).click();
  pick(h, 'Resolve');
  await flush();
  assert.deepEqual(h.sent('conversationStatus').map((c) => c.payload), [{ team_id: OTHER, project_id: P1, session_id: S1, status: 'resolved' }]);
  push({ kind: 'projects', ...mixed({ conversations: mixed().conversations.map((c) => (c.session_id === S1 ? { ...c, team_status: 'resolved' } : c)) }) });
  await flush();
  assert.equal(column.viewOf(OTHER), column.conversationPage(S1), 'the page stays');
  assert.deepEqual(order(h), ['S4', 'S2', 'fold', 'S1'], 'under the shut fold, as the open chat');
  assert.equal(label(convLink(h, S1)), 'Palette loader cleanup, resolved');
});

test('a chat that waits on a question shows the waiting mark and words, never the running mark', async (t) => {
  const { h, push } = await openProjects();
  t.after(h.restore);
  push({ kind: 'activity', session_id: S1, running: true, approvals: 0, questions: 1 });
  const row = () => h.view.q(`[data-session-id="${S1}"]`);
  assert.equal(convLink(h, S1).getAttribute('aria-label'), 'Palette loader cleanup, Jenny has a question');
  assert.equal(row().querySelector('.team-wait').textContent, '1');
  assert.equal(row().querySelector('.status-dot--active'), null);
  h.view.q(`[data-team-tab-action="project-fold"][data-project-id="${P1}"]`).click();
  assert.equal(projectRow(h, P1).getAttribute('aria-label'), 'jenny-site, Jenny has a question');
  assert.equal(projectRow(h, P1).querySelector('.team-wait').textContent, '1');
  assert.equal(projectRow(h, P1).querySelector('.status-dot--active'), null);
  push({ kind: 'activity', session_id: S1, running: true, approvals: 0 });
  assert.equal(projectRow(h, P1).getAttribute('aria-label'), 'jenny-site, running');
  assert.equal(projectRow(h, P1).querySelector('.team-wait'), null);
});
