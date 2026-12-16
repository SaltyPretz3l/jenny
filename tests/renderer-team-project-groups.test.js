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
