'use strict';

// new-test-file: the Settings groups module (row 231), and the page file is near its 600-line cap

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const groups = require('../renderer/team/renderer-team-project-groups');

const ids = (list) => list.map((g) => g.id);

test('groupOf maps every section of the page to its group and anything else to null', () => {
  const expected = { brief: 'knows', brain: 'knows', decisions: 'knows', members: 'people', rules: 'approvals', review: 'approvals', model: 'workspace', pulse: 'workspace',
    files: 'workspace', commands: 'workspace', activity: 'activity', leave: 'leave', delete: 'leave' };
  for (const [section, group] of Object.entries(expected)) assert.equal(groups.groupOf(section), group, section);
  for (const other of ['', 'home', 'toString', '__proto__', null, undefined, 7]) assert.equal(groups.groupOf(other), null, String(other));
});

test('an admin sees six groups, anyone else five without Activity; Leave is titled by who may delete', () => {
  const admin = groups.visible({ admin: true, mayDelete: true });
  assert.deepEqual(ids(admin), ['knows', 'people', 'approvals', 'workspace', 'activity', 'leave']);
  assert.deepEqual(admin.map((g) => g.label), ['What Jenny knows', 'People', 'Approvals', 'Model, channel and files', 'Activity', 'Leave or delete']);
  assert.deepEqual(admin.map((g) => g.who), ['Writers and admins change these', 'Admins change these', 'Admins change these', 'Admins change these', '', '']);
  const writer = groups.visible({ admin: false, mayDelete: false });
  assert.deepEqual(ids(writer), ['knows', 'people', 'approvals', 'workspace', 'leave']);
  assert.equal(writer.at(-1).label, 'Leave');
  assert.equal(groups.visible({ admin: false, mayDelete: true }).at(-1).label, 'Leave or delete', 'the team owner may delete');
  assert.deepEqual(admin.flatMap((g) => g.parts), ['brain', 'members', 'rules', 'review', 'model', 'pulse', 'files', 'commands', 'activity', 'leave', 'delete']);
});

test('the kept choice is per project, defaults to What Jenny knows, and falls back when its group is no longer seen', () => {
  const admin = groups.visible({ admin: true });
  const writer = groups.visible({ admin: false });
  assert.equal(groups.choice('t|p-kept', admin), 'knows');
  groups.choose('t|p-kept', 'activity');
  groups.choose('t|other', 'people');
  assert.equal(groups.choice('t|p-kept', admin), 'activity');
  assert.equal(groups.choice('t|other', admin), 'people');
  assert.equal(groups.choice('t|p-kept', writer), 'knows', 'a demoted admin does not stay on Activity');
  groups.choose('t|p-kept', 'nonsense');
  assert.equal(groups.choice('t|p-kept', admin), 'activity', 'an unknown group is not kept');
});

test('the strip is a segmented control of the groups; only an admin\'s Approvals carries the waiting count and says it in words', () => {
  globalThis.inventory = { segmentedControl: require('../renderer/inventory/segmented-control') };
  try {
    const doc = new JSDOM('<!doctype html><body></body>').window.document;
    const draw = (html) => { doc.body.innerHTML = html; return [...doc.querySelectorAll('[role="radio"]')]; };
    const none = draw(groups.stripHtml({ value: 'people', groups: groups.visible({ admin: true }), waiting: 0 }));
    assert.deepEqual(none.map((b) => [b.dataset.value, b.getAttribute('aria-checked')]), [['knows', 'false'], ['people', 'true'], ['approvals', 'false'], ['workspace', 'false'], ['activity', 'false'], ['leave', 'false']]);
    assert.equal(doc.querySelector('.team-group-tabs').getAttribute('aria-label'), 'Settings group');
    assert.equal(doc.querySelector('.inv-segmented-count'), null);
    const two = draw(groups.stripHtml({ value: 'knows', groups: groups.visible({ admin: true }), waiting: 2 }));
    assert.deepEqual(two.filter((b) => b.querySelector('.inv-segmented-count')).map((b) => [b.dataset.value, b.getAttribute('aria-label')]), [['approvals', 'Approvals, 2 requests wait for you']]);
    assert.equal(draw(groups.stripHtml({ value: 'knows', groups: groups.visible({ admin: false }), waiting: 0 })).length, 5);
  } finally {
    delete globalThis.inventory;
  }
});

test('the frame holds each group\'s parts in order, hidden, with a head part; a head names its group and says who changes it', () => {
  const doc = new JSDOM('<!doctype html><body></body>').window.document;
  doc.body.innerHTML = groups.frameHtml();
  const wrappers = [...doc.querySelectorAll('section.team-group')];
  assert.deepEqual(wrappers.map((el) => [el.dataset.teamGroup, el.hidden, el.getAttribute('aria-labelledby')]), groups.GROUPS.map((g) => [g.id, true, 'teamProjectGroup_' + g.id]));
  assert.deepEqual([...wrappers[2].querySelectorAll('[data-page-part]')].map((el) => el.dataset.pagePart), ['head-approvals', 'rules', 'review']);
  assert.deepEqual([...doc.querySelectorAll('[data-page-part]')].map((el) => el.dataset.pagePart), groups.partNames());
  doc.body.innerHTML = groups.headHtml(groups.visible({ admin: true })[1]) + groups.headHtml({ id: 'activity', label: 'Activity & more', who: '' });
  assert.deepEqual([...doc.querySelectorAll('.team-group__heading')].map((el) => [el.id, el.tagName, el.textContent]), [['teamProjectGroup_people', 'H3', 'People'], ['teamProjectGroup_activity', 'H3', 'Activity & more']]);
  assert.deepEqual([...doc.querySelectorAll('.team-group__who')].map((el) => el.textContent), ['Admins change these'], 'no who-line, no paragraph');
});

// P5 (Team UI audit): at a narrow width "Leave or delete" must not sit alone on a wrapped capsule line. The strip is a stacked
// list unless the view is wide (the wide-view capsule is an @container rule); the declared rules are read from the parsed cascade.
test('P5: the strip stacks as a list with Leave or delete last and apart, and the selected group is still marked', () => {
  const { loadCascade, assertDeclares } = require('./helpers/css-cascade');
  globalThis.inventory = { segmentedControl: require('../renderer/inventory/segmented-control') };
  try {
    const dom = new JSDOM('<!doctype html><body></body>');
    const { document } = dom.window;
    document.body.innerHTML = groups.stripHtml({ value: 'people', groups: groups.visible({ admin: true, mayDelete: true }), waiting: 0 });
    const strip = document.querySelector('.team-group-tabs');
    const options = [...strip.querySelectorAll('.inv-segmented-option')];
    assert.equal(options.at(-1).dataset.value, 'leave', 'the danger section is the final one');
    assert.equal(options.at(-1).textContent.trim(), 'Leave or delete');
    const css = loadCascade();
    assertDeclares(css, '.team-group-tabs.inv-segmented', { 'flex-direction': 'column', 'align-self': 'stretch' }, { at: null });
    assertDeclares(css, '.team-group-tabs.inv-segmented', { 'flex-direction': 'row' }, { at: /min-width: 1100px/ });
    assertDeclares(css, '.team-group-tabs .inv-segmented-option', { 'justify-content': 'flex-start' }, { at: null });
    assertDeclares(css, '.team-group-tabs .inv-segmented-option[data-value="leave"]', { 'margin-block-start': /var\(--space-/ }, { at: null });
    assert.deepEqual(options.map((o) => o.getAttribute('aria-checked')), ['false', 'true', 'false', 'false', 'false', 'false'], 'the selected group stays marked');
    assert.ok(options[1].classList.contains('inv-segmented-option--on'));
  } finally {
    delete globalThis.inventory;
  }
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
