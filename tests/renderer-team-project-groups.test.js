'use strict';

// A shared project's Settings page as groups of lines (row 273; the groups are from row 231): which line holds a section, the kept open
// line, a line's markup and the frame. The page around it: tests/renderer-team-projects-page.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const groups = require('../renderer/team/renderer-team-project-groups');
const setRows = require('../renderer/team/renderer-team-set-rows');
const { loadCascade, assertDeclares } = require('./helpers/css-cascade');

const draw = (html) => { const doc = new JSDOM('<!doctype html><body></body>').window.document; doc.body.innerHTML = html; return doc; };

test('rowOf names the line that holds a section, with the old names, and null for anything else', () => {
  assert.deepEqual(['brief', 'brain', 'decisions', 'review', 'rules', 'members', 'leave', 'delete', 'activity'].map(groups.rowOf), ['brief', 'brief', 'decisions', 'review', 'rules', 'members', 'leave', 'leave', 'activity']);
  for (const odd of ['approvals', '', null, undefined, 4, 'constructor', '__proto__']) assert.equal(groups.rowOf(odd), null, String(odd));
});

test('one line is open at a time, kept per project; an unknown name opens nothing', () => {
  groups.show('t|a', 'rules');
  groups.show('t|b', 'delete');
  assert.deepEqual([groups.opened('t|a'), groups.opened('t|b'), groups.opened('t|c')], ['rules', 'leave', '']);
  groups.show('t|a', 'nonsense');
  assert.equal(groups.opened('t|a'), 'rules');
  groups.toggle('t|a', 'members');
  assert.equal(groups.opened('t|a'), 'members');
  groups.toggle('t|a', 'members');
  assert.equal(groups.opened('t|a'), '');
});

test('a line: its name, how it is set, a button that says Change, Show or Close; without controls there is no button; host text is text', () => {
  const at = (row, over = {}) => draw(groups.lineHtml({ key: 't|line', id: 'pulse', row, project: '<b>x</b>', ...over }));
  const doc = at({ now: '<img src=x>', body: '<p>controls</p>' });
  assert.equal(doc.querySelectorAll('b, img').length, 0);
  assert.equal(doc.querySelector('.team-srow__name').textContent, 'Posts in #<b>x</b>');
  assert.equal(doc.querySelector('[data-row-now]').textContent, '<img src=x>');
  const button = doc.querySelector('button');
  assert.deepEqual([button.id, button.textContent, button.getAttribute('aria-expanded'), button.dataset.projectAction, button.dataset.rowId], ['teamRow-pulse', 'Change', 'false', 'row-toggle', 'pulse']);
  assert.equal(doc.getElementById(button.getAttribute('aria-controls')).hidden, true);
  assert.equal(at({ now: 'x', body: 'y', may: false }).querySelector('button').textContent, 'Show');
  assert.equal(at({ now: 'It could not be read' }).querySelector('button'), null);
  assert.equal(groups.lineHtml({ key: 't|line', id: 'files', row: null }), '');
  groups.show('t|line', 'pulse');
  assert.deepEqual([at({ now: 'x', body: 'y' }).querySelector('button').textContent, at({ now: 'x', body: 'y' }).querySelector('.team-srow__more').hidden], ['Close', false]);
});

test('the frame holds each group\'s lines in order, hidden until the page shows them; a head names its group and says who changes it', () => {
  const doc = draw(groups.frameHtml());
  const wrappers = [...doc.querySelectorAll('section.team-group')];
  assert.deepEqual(wrappers.map((el) => [el.dataset.teamGroup, el.hidden, el.getAttribute('aria-labelledby')]), groups.GROUPS.map((g) => [g.id, true, 'teamProjectGroup_' + g.id]));
  assert.deepEqual([...doc.querySelectorAll('[data-page-part]')].map((el) => el.dataset.pagePart), groups.partNames());
  const head = draw(groups.headHtml(groups.GROUPS[2]));
  assert.deepEqual([head.querySelector('h3').id, head.querySelector('h3').textContent, head.querySelector('.team-group__who').textContent], ['teamProjectGroup_commands', 'Running commands', 'Admins change these']);
});

test('the groups are set apart: a rule, space above it and a heading above the text size', () => {
  const css = loadCascade({ sheets: ['styles/team-projects-settings.css', 'styles/team-set-rows.css'] });
  assertDeclares(css, '.team-group', { 'border-block-start': /^1px solid/, 'padding-block-start': 'var(--space-12)' }, { at: null });
  assertDeclares(css, '.team-page .team-group__heading', { 'font-size': 'var(--font-size-heading)' }, { at: null });
  assertDeclares(css, '.team-srow__more', { 'padding-inline-start': '0' }, { at: /max-width: 720px/ });
});

test('who is in the project and long lists are said in one line', () => {
  const nameOf = (id) => ({ m: 'Maya', l: 'Lena' })[id];
  assert.equal(groups.membersText([{ member_id: 'd', role: 'admin' }, { member_id: 'm', role: 'writer' }, { member_id: 'l', role: 'reader' }], { me: 'd', nameOf }), 'You (admin), Maya, and Lena (can only read)');
  assert.equal(setRows.someText(['a', 'b', 'c', 'd', 'e'], 3), 'a, b, and 3 more');
  assert.equal(setRows.someText(['a', 'b', 'c'], 3), 'a, b, and c');
});

test('C4: People add bar sits above the member list, stays disabled when full, and Remove keeps its button while opening a danger modal', async (t) => {
  const { P1, P2, OTHER, ME, DOT, MAYA, LENA, project, listAnswer, members, openProjects, projectRow, pageSection, region, flush } = require('./helpers/team-project-renderer-host');
  const { loadCascade, assertDeclares } = require('./helpers/css-cascade');
  const css = loadCascade({ sheets: ['styles/team-projects-settings.css'] });
  assertDeclares(css, '.team-members-add', { display: 'grid' }, { at: null });
  assertDeclares(css, '.team-members-add .inv-select-field-control', { 'inline-size': '100%', 'min-inline-size': '0', height: /--settings-control-height/ }, { at: null });
  assertDeclares(css, '.team-members-list .team-set-person__acts', { display: 'grid' }, { at: null });
  assertDeclares(css, '.team-members-list .team-set-person__acts .btn', { 'justify-self': 'end' }, { at: null });
  assertDeclares(css, '.team-set-reason', { 'min-block-size': '1lh' }, { at: null });
  assertDeclares(css, '.team-members-add', { 'grid-template-columns': 'minmax(0, 1fr) auto' }, { at: /max-width: 560px/ });

  let roster = [[DOT, 'admin'], [MAYA, 'writer'], [LENA, 'reader']];
  let rev = 1;
  const { h, push } = await openProjects({ answers: { projectMembers: () => members(roster) } });
  t.after(h.restore);
  projectRow(h, P2).click();
  await flush();
  region(h).querySelector('.team-page-switch [data-value="settings"]').click();
  const sec = () => pageSection(h, 'members');
  const addBar = sec().querySelector('.team-members-add');
  const reason = sec().querySelector('#teamMembersAddReason.team-set-reason');
  const list = sec().querySelector('ul.team-set-list.team-members-list');
  assert.ok(addBar && reason && list, 'add bar, reason line, and member list exist');
  assert.ok(Boolean(addBar.compareDocumentPosition(list) & h.window.Node.DOCUMENT_POSITION_FOLLOWING), 'add bar precedes member list');
  assert.ok(Boolean(reason.compareDocumentPosition(list) & h.window.Node.DOCUMENT_POSITION_FOLLOWING), 'reason line sits above member list');
  assert.equal(reason.textContent, '', 'reason text is empty while someone can be added');
  assert.equal(sec().querySelector('#teamProjectAddWho').disabled, false);

  // Fill the project: all 4 team members are inside -> all three controls remain mounted and disabled.
  roster = [[DOT, 'admin'], [MAYA, 'writer'], [LENA, 'reader'], [ME, 'writer']];
  rev += 1;
  push({ kind: 'projects', ...listAnswer({ projects: [project(P1, 'jenny-site', 'writer'), project(P2, 'palette-tools', 'admin', { root_revision: rev })] }) });
  await flush();
  const who = sec().querySelector('#teamProjectAddWho');
  const roleSel = sec().querySelector('#teamProjectAddRole');
  const addBtn = sec().querySelector('[data-project-action="member-add"]');
  assert.deepEqual([who.disabled, roleSel.disabled, addBtn.disabled], [true, true, true]);
  assert.deepEqual([...who.options].map((o) => o.textContent), ['Everyone is in this project']);
  assert.equal(roleSel.value, 'writer');
  assert.equal(sec().querySelector('#teamMembersAddReason').textContent, 'Everyone on the team is already in this project.');
  assert.equal(who.getAttribute('aria-describedby'), 'teamMembersAddReason');
  assert.equal(addBtn.getAttribute('aria-describedby'), 'teamMembersAddReason');

  // Remove keeps its button mounted in the row and opens a danger modal; background push auto-closes it.
  const removeBtn = sec().querySelector(`[data-project-action="member-remove"][data-member-id="${MAYA}"]`);
  removeBtn.click();
  assert.ok(sec().querySelector(`[data-project-action="member-remove"][data-member-id="${MAYA}"]`), 'Remove button stays mounted');
  const dialog = h.modal('[role="dialog"][aria-modal="true"]');
  assert.ok(dialog && dialog.classList.contains('inv-step-modal--danger'), 'opens danger modal');
  assert.equal(h.window.document.activeElement, h.modal('[data-step-modal-action="cancel"]'));
  roster = [[DOT, 'admin'], [LENA, 'reader'], [ME, 'writer']];
  rev += 1;
  push({ kind: 'projects', ...listAnswer({ projects: [project(P1, 'jenny-site', 'writer'), project(P2, 'palette-tools', 'admin', { root_revision: rev })] }) });
  await flush();
  assert.equal(h.modal(), null, 'auto-closes when removed by background push');

  // Confirming Remove moves focus to a logical neighbor (next member row's Remove button).
  roster = [[DOT, 'admin'], [LENA, 'reader'], [ME, 'writer']];
  sec().querySelector(`[data-project-action="member-remove"][data-member-id="${LENA}"]`).click();
  assert.ok(h.modal('[role="dialog"]'));
  roster = [[DOT, 'admin'], [ME, 'writer']];
  h.modal('[data-step-modal-action="remove"]').click();
  await flush();
  assert.equal(h.modal(), null);
  assert.deepEqual(h.sent('projectRemoveMember').map((c) => c.payload), [{ team_id: OTHER, project_id: P2, member_id: LENA }]);
  assert.equal(h.window.document.activeElement, sec().querySelector(`[data-project-action="member-remove"][data-member-id="${ME}"]`), 'focus moves to remaining neighbor Remove');

  // Switching away to another project disposes an open modal cleanly.
  sec().querySelector(`[data-project-action="member-remove"][data-member-id="${ME}"]`).click();
  assert.ok(h.modal('[role="dialog"]'));
  projectRow(h, P1).click();
  await flush();
  assert.equal(h.modal(), null, 'project switch closes/disposes modal');
});

test('C4: non-admin hides add bar, notes sit below member list, (you) aligns in __acts, and Rename validates and submits on Enter', async (t) => {
  const { P1, P2, OTHER, DOT, MAYA, members, openProjects, projectRow, pageSection, region, flush } = require('./helpers/team-project-renderer-host');
  const { h } = await openProjects({ answers: { projectMembers: members([[DOT, 'admin'], [MAYA, 'writer']]), projectAddMember: { ok: false, error: { reason: 'team_unavailable' } }, projectRename: { ok: true } } });
  t.after(h.restore);
  // Writer view (P1): no add bar or reason line, static role label sits in .team-set-person__acts.
  projectRow(h, P1).click();
  await flush();
  region(h).querySelector('.team-page-switch [data-value="settings"]').click();
  assert.equal(pageSection(h, 'members').querySelector('.team-members-add'), null);
  assert.equal(pageSection(h, 'members').querySelector('#teamMembersAddReason'), null);
  assert.equal(pageSection(h, 'members').querySelector('.team-members-list .team-set-person__acts .team-set-person__fact').textContent, 'Admin');
  // Admin view (P2): (you) row has static role in __acts and no Remove button; notes render below the list.
  projectRow(h, P2).click();
  await flush();
  region(h).querySelector('.team-page-switch [data-value="settings"]').click();
  const youRow = pageSection(h, 'members').querySelector('.team-members-list .team-set-person');
  assert.equal(youRow.querySelector('.team-set-person__acts .team-set-person__fact').textContent, 'Admin');
  assert.equal(youRow.querySelector('[data-project-action="member-remove"]'), null);
  pageSection(h, 'members').querySelector('[data-project-action="member-add"]').click();
  await flush();
  const list = pageSection(h, 'members').querySelector('ul.team-members-list');
  const note = pageSection(h, 'members').querySelector('.team-set-note');
  assert.ok(note && Boolean(list.compareDocumentPosition(note) & h.window.Node.DOCUMENT_POSITION_FOLLOWING), 'member note renders below list');
  // Rename invalid name shows note inside modal; valid name submits on Enter and restores focus to pencil.
  region(h).querySelector('[data-project-action="rename"]').click();
  await Promise.resolve();
  const input = h.modal('#teamProjectRename');
  input.value = '   ';
  input.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  input.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.ok(h.modal('.team-set-note'), 'validation note renders inside modal');
  assert.equal(h.sent('projectRename').length, 0);
  const input2 = h.modal('#teamProjectRename');
  input2.value = 'renamed-kit';
  input2.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  input2.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await flush();
  assert.equal(h.modal(), null);
  assert.deepEqual(h.sent('projectRename').map((c) => c.payload), [{ team_id: OTHER, project_id: P2, name: 'renamed-kit' }]);
  assert.equal(h.window.document.activeElement, region(h).querySelector('[data-project-action="rename"]'));
});
