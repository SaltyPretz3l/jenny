'use strict';

// Row 223 Phase 5: the project page's "Review" fold (Standard / Second Eyes, protected paths, how long a waiting approval is
// kept) and "Jenny's model" section. An admin changes each at once with the last read revision and only the changed field;
// everyone else sees every control greyed with the admin-only sentence; a refusal shows its sentence and the control returns
// to the saved value; a conflict reads again. Real module over jsdom, then on the open project page.
// new-test-file: row 223 Phase 5 project review and model sections

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const reviewModule = require('../renderer/team/renderer-team-project-review');
const pulseModule = require('../renderer/team/renderer-team-project-pulse');
const dataModule = require('../renderer/team/renderer-team-project-data');
const { openProjects, projectRow, pageSection, P1, P2, OTHER } = require('./helpers/team-project-renderer-host');
const { settle } = require('./helpers/team-settings-harness');
const words = require('../renderer/shell/renderer-settings-team-strings');

const TEAM = 'team_BBBBBBBBBBBBBBBBBBBBBB';
const PROJECT = 'project_aaaaaaaaaaaa';
const WEEK = 604800000;
const settings = (rev, over = {}) => ({ ok: true, settings: { project_id: PROJECT, rev, pulse: { enabled: false, events: [] }, review_mode: 'any_writer', protected_paths: [],
  approval_ttl_ms: WEEK, default_model: null, updated_by: null, updated_at: null, ...over } });
const refusal = (reason) => ({ ok: false, error: { code: 'CMP-HOST-0001', reason } });
const flush = async () => { for (let i = 0; i < 12; i += 1) await settle(); };
const POOL = { nodes: [{ online: true, paused: false, models: [{ name: 'Qwen3 30B A3B' }, { name: 'Gemma 3 27B' }] }, { online: true, paused: true, models: [{ name: 'Gemma 3 27B' }, { name: 'Devstral Small 24B' }] },
  { online: false, paused: false, models: [{ name: 'Offline Model' }] }], team_model: 'Qwen3 30B A3B', automatic_model: 'Gemma 3 27B' };

function open(t, { admin = true, answers = {}, name = 'jenny-site', pool = POOL } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>');
  const saved = { window: globalThis.window, document: globalThis.document, inventory: globalThis.inventory, inventoryTextField: globalThis.inventoryTextField };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.inventory = { actionButton: require('../renderer/inventory/action-button'), selectField: require('../renderer/inventory/select-field'),
    segmentedControl: require('../renderer/inventory/segmented-control'), settingsField: require('../renderer/inventory/settings-field'),
    toggleSwitch: require('../renderer/inventory/toggle-switch').toggleSwitch };
  globalThis.inventoryTextField = require('../renderer/inventory/text-field');
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; } });
  const calls = [];
  const answer = { projectSettingsGet: settings(0), ...answers };
  const call = async (method, payload) => {
    calls.push({ method, payload });
    const next = answer[method];
    return typeof next === 'function' ? next(payload) : next;
  };
  const root = dom.window.document.getElementById('root');
  const review = reviewModule.createReview({ teamId: TEAM, projectId: PROJECT, call, isAdmin: () => admin, projectName: () => name, errorText: (error) => words.errorText(error),
    poolRead: () => pool, onChange: () => { root.innerHTML = review.html() + review.modelHtml(); } });
  t.after(() => review.dispose());
  root.innerHTML = review.html() + review.modelHtml();
  root.addEventListener('click', (event) => review.onClick(event));
  root.addEventListener('change', (event) => review.onChange(event));
  root.addEventListener('input', (event) => review.onInput(event));
  root.addEventListener('keydown', (event) => review.onKeydown(event));
  const win = dom.window;
  const q = (selector) => root.querySelector(selector);
  const sentOf = (method) => calls.filter((c) => c.method === method).map((c) => c.payload);
  const key = (el, name2) => el.dispatchEvent(new win.KeyboardEvent('keydown', { key: name2, bubbles: true }));
  const pick = (el, value) => { el.value = value; el.dispatchEvent(new win.Event('change', { bubbles: true })); };
  const type = (el, value) => { el.value = value; el.dispatchEvent(new win.Event('input', { bubbles: true })); };
  const modal = (s) => { const m = dom.window.document.querySelector('[data-step-modal]'); return s ? (m ? m.querySelector(s) : null) : m; };
  return { review, root, q, modal, calls, sentOf, answer, key, pick, type, doc: dom.window.document };
}
const mode = (h, value) => h.q('[data-review-mode] [data-value="' + value + '"]');
const ttl = (h) => h.q('#teamReviewTtl');
const model = (h) => h.q('#teamReviewModel');
const addButton = (h) => h.q('[data-project-action="review-add"]');
const paths = (h) => [...h.root.querySelectorAll('[data-team-project-section="review"] .team-set-person__name')].map((el) => el.textContent);
const notes = (h) => [...h.root.querySelectorAll('.team-set-note')].map((el) => el.textContent);
const FILLED = ['config', 'docs/plan.md'];
const ADMIN_ONLY_REVIEW = 'Only jenny-site’s admins can change how changes are reviewed.';
const ADMIN_ONLY_MODEL = 'Only jenny-site’s admins can change the project’s model.';

test('read lazily with the project ids; Standard, no protected paths, 7 days, the Team default: the copy and the controls', async (t) => {
  const h = open(t);
  assert.deepEqual(h.calls, [{ method: 'projectSettingsGet', payload: { team_id: TEAM, project_id: PROJECT } }], 'one read when the section is made');
  await flush();
  assert.equal(h.q('[data-team-project-section="review"] > h4').textContent.replace(/\s+/g, ' ').trim(), 'Review Standard · 0 protected');
  const text = h.q('[data-team-project-section="review"]').textContent.replace(/\s+/g, ' ');
  for (const sentence of ['Who must agree before Jenny changes this project’s files.', 'Standard: any writer viewing the chat can allow a change, the person who asked Jenny too.',
    'Folders or files, with everything inside them, that Jenny may never change without a person deciding, whatever the rules say.', 'After this, the turn ends and nothing runs. No GPU is held while it waits.', 'Protected paths 0 of 32']) {
    assert.ok(text.includes(sentence), sentence);
  }
  assert.equal(mode(h, 'any_writer').getAttribute('aria-checked'), 'true');
  assert.equal(mode(h, 'second_eyes').getAttribute('aria-checked'), 'false');
  assert.equal(mode(h, 'any_writer').title, 'Any writer can allow a change, the asker too.');
  assert.equal(mode(h, 'second_eyes').title, 'Someone other than the asker must allow each change.');
  assert.deepEqual([...ttl(h).options].map((o) => [o.value, o.textContent]), [['600000', '10 minutes'], ['3600000', '1 hour'], ['86400000', '1 day'], ['259200000', '3 days'], ['604800000', '7 days']]);
  assert.equal(ttl(h).value, String(WEEK));
  assert.equal(h.q('[data-team-project-section="model"] > h4').textContent, 'Jenny’s model');
  assert.ok(h.q('[data-team-project-section="model"] > h4').classList.contains('team-sec-quiet'), 'the row names it: the heading is for screen readers');
  assert.equal(h.q('[data-settings-field="teamModelRow"] .settings-field-title').textContent, 'Model for new chats in jenny-site');
  assert.deepEqual([...model(h).options].map((o) => [o.value, o.textContent]), [['', 'Team default (Qwen3 30B A3B)'], ['Qwen3 30B A3B', 'Qwen3 30B A3B'], ['Gemma 3 27B', 'Gemma 3 27B'], ['Devstral Small 24B', 'Devstral Small 24B']],
    'the default, then each model an online PC offers, once');
  assert.equal(model(h).value, '');
  assert.ok(h.q('[data-team-project-section="model"]').textContent.includes('A chat can still pick its own model. When this one is not offered by any PC, its chats wait and say so.'));
  assert.equal(h.root.querySelector('[data-project-action="review-add"]').disabled, false);
  assert.deepEqual(notes(h), [], 'an admin reads no admin-only note');
});

test('the Team default names the automatic model when the team names none, and Automatic when no pool is read', async (t) => {
  const a = open(t, { pool: { ...POOL, team_model: '' } });
  await flush();
  assert.equal(model(a).options[0].textContent, 'Team default (Gemma 3 27B)');
  const b = open(t, { pool: null });
  await flush();
  assert.equal(model(b).options[0].textContent, 'Team default (Automatic)');
  assert.equal(model(b).options.length, 1);
});

test('Second Eyes saves at once with the revision last read and only that field; the fact, the count and the control follow', async (t) => {
  const h = open(t, { answers: { projectSettingsGet: settings(4), projectSettingsSet: (p) => settings(p.expected_rev + 1, { review_mode: p.review_mode }) } });
  await flush();
  mode(h, 'second_eyes').click();
  await flush();
  assert.deepEqual(h.sentOf('projectSettingsSet'), [{ team_id: TEAM, project_id: PROJECT, expected_rev: 4, review_mode: 'second_eyes' }]);
  assert.equal(mode(h, 'second_eyes').getAttribute('aria-checked'), 'true');
  assert.equal(h.q('[data-team-project-section="review"] > h4').textContent.replace(/\s+/g, ' ').trim(), 'Review Second Eyes · 0 protected');
  assert.equal(h.q('[data-team-project-section="review"]').textContent.includes('Always-allowed rules are paused.'), false, 'the policy row’s help explains both modes: no sentence for the chosen one');
  assert.equal(h.doc.activeElement, mode(h, 'second_eyes'), 'the focus is on the control that was used');
  mode(h, 'any_writer').click();
  await flush();
  assert.deepEqual(h.sentOf('projectSettingsSet')[1], { team_id: TEAM, project_id: PROJECT, expected_rev: 5, review_mode: 'any_writer' });
  mode(h, 'any_writer').click();
  await flush();
  assert.equal(h.sentOf('projectSettingsSet').length, 2, 'the mode already chosen sends nothing');
});

test('mode() answers the saved review mode, null before the read; every row saves the same payload as before', async (t) => {
  const h = open(t, { answers: { projectSettingsGet: settings(4, { carried_names: [] }), projectSettingsSet: (p) => settings(p.expected_rev + 1, { carried_names: [], ...p, expected_rev: undefined, team_id: undefined, project_id: undefined }) } });
  assert.equal(h.review.mode(), null, 'before the read');
  await flush();
  assert.equal(h.review.mode(), 'any_writer');
  mode(h, 'second_eyes').click();
  await flush();
  assert.equal(h.review.mode(), 'second_eyes');
  h.pick(ttl(h), '600000');
  await flush();
  h.pick(model(h), 'Gemma 3 27B');
  await flush();
  addButton(h).click();
  h.type(h.modal('#teamReviewPath'), 'docs');
  h.key(h.modal('#teamReviewPath'), 'Enter');
  await flush();
  h.root.innerHTML = h.review.filesHtml();
  h.q('[data-settings-field="teamCarryGithubRow"] [data-inv-toggle="teamCarryGithub"]').click();
  await flush();
  assert.deepEqual(h.sentOf('projectSettingsSet'), [
    { team_id: TEAM, project_id: PROJECT, expected_rev: 4, review_mode: 'second_eyes' },
    { team_id: TEAM, project_id: PROJECT, expected_rev: 5, approval_ttl_ms: 600000 },
    { team_id: TEAM, project_id: PROJECT, expected_rev: 6, default_model: 'Gemma 3 27B' },
    { team_id: TEAM, project_id: PROJECT, expected_rev: 7, protected_paths: ['docs'] },
    { team_id: TEAM, project_id: PROJECT, expected_rev: 8, carried_names: ['.github'] },
  ]);
});

test('the arrow keys change the mode too, and save it', async (t) => {
  const h = open(t, { answers: { projectSettingsGet: settings(1), projectSettingsSet: (p) => settings(p.expected_rev + 1, { review_mode: p.review_mode }) } });
  await flush();
  h.key(mode(h, 'any_writer'), 'ArrowRight');
  await flush();
  assert.deepEqual(h.sentOf('projectSettingsSet').map((p) => p.review_mode), ['second_eyes']);
  h.key(mode(h, 'second_eyes'), 'ArrowLeft');
  await flush();
  assert.deepEqual(h.sentOf('projectSettingsSet').map((p) => p.review_mode), ['second_eyes', 'any_writer']);
});

test('Second Eyes with one writer is refused with its sentence in the section, and the control returns to Standard', async (t) => {
  const h = open(t, { answers: { projectSettingsGet: settings(2), projectSettingsSet: refusal('team_second_eyes_single_writer') } });
  await flush();
  mode(h, 'second_eyes').click();
  await flush();
  assert.deepEqual(notes(h), ['Second Eyes is on, but you are the only writer in this project. Add another writer or switch Review policy to Standard in Project Settings.']);
  assert.equal(mode(h, 'any_writer').getAttribute('aria-checked'), 'true');
  assert.equal(mode(h, 'second_eyes').getAttribute('aria-checked'), 'false');
  assert.equal(mode(h, 'second_eyes').disabled, false, 'the section is usable again');
  assert.equal(h.sentOf('projectSettingsGet').length, 1, 'a refusal is not a conflict: no read again');
});

test('while a save is out every control of the section is disabled, and a second change does not start', async (t) => {
  let release = null;
  const h = open(t, { answers: { projectSettingsGet: settings(1, { protected_paths: ['config'] }), projectSettingsSet: () => new Promise((resolve) => { release = () => resolve(settings(2, { review_mode: 'second_eyes', protected_paths: ['config'] })); }) } });
  await flush();
  mode(h, 'second_eyes').click();
  for (const control of [mode(h, 'any_writer'), mode(h, 'second_eyes'), ttl(h), model(h), addButton(h), h.q('[data-project-action="review-remove"]')]) assert.equal(control.disabled, true, control.outerHTML.slice(0, 60));
  ttl(h).disabled = false;
  h.pick(ttl(h), '600000');
  assert.equal(h.sentOf('projectSettingsSet').length, 1);
  release();
  await flush();
  assert.equal(mode(h, 'second_eyes').disabled, false);
  assert.equal(ttl(h).disabled, false);
});

test('Add a path opens a modal; Enter adds the trimmed path with only that field; the button stays in place and the list follows', async (t) => {
  const h = open(t, { answers: { projectSettingsGet: settings(3, { protected_paths: ['config'] }), projectSettingsSet: (p) => settings(p.expected_rev + 1, { protected_paths: p.protected_paths }) } });
  await flush();
  assert.equal(h.modal(), null, 'no modal until asked for');
  addButton(h).click();
  assert.ok(addButton(h), 'Add a path button stays mounted in place');
  assert.equal(h.q('#teamReviewPath'), null, 'not inline');
  assert.ok(h.modal('[role="dialog"][aria-modal="true"]'));
  const field = h.modal('#teamReviewPath');
  assert.ok(field, 'one modal field');
  assert.equal(field.getAttribute('maxlength'), '512');
  assert.equal(h.doc.activeElement, field, 'the focus goes into it');
  h.type(field, '  docs/plan.md  ');
  h.key(h.modal('#teamReviewPath'), 'Enter');
  await flush();
  assert.deepEqual(h.sentOf('projectSettingsSet'), [{ team_id: TEAM, project_id: PROJECT, expected_rev: 3, protected_paths: ['config', 'docs/plan.md'] }]);
  assert.deepEqual(paths(h), ['config', 'docs/plan.md']);
  assert.equal(h.modal(), null, 'the modal closes');
  assert.equal(h.doc.activeElement, addButton(h), 'focus returns to Add a path');
  assert.ok(h.q('.team-review__sub').textContent.includes('2 of 32'));
  assert.equal(h.q('[data-team-project-section="review"] > h4').textContent.replace(/\s+/g, ' ').trim(), 'Review Standard · 2 protected');
  assert.equal(h.q('.team-set-person__fact'), null, 'a path row no longer repeats that everything inside it is protected');
});

test('Escape and Cancel close the modal with nothing sent; a blank or a long path is refused inside the modal without a call', async (t) => {
  const h = open(t, { answers: { projectSettingsGet: settings(1) } });
  await flush();
  const modalNotes = () => (h.modal() ? [...h.modal().querySelectorAll('.team-set-note')].map((el) => el.textContent) : []);
  addButton(h).click();
  h.key(h.modal('#teamReviewPath'), 'Escape');
  assert.equal(h.modal(), null);
  assert.equal(h.doc.activeElement, addButton(h));
  addButton(h).click();
  h.modal('[data-step-modal-action="cancel"]').click();
  assert.equal(h.modal(), null);
  assert.equal(h.doc.activeElement, addButton(h));
  addButton(h).click();
  h.type(h.modal('#teamReviewPath'), '   ');
  h.modal('[data-step-modal-action="add"]').click();
  assert.ok(h.modal('#teamReviewPath'), 'the modal stays');
  assert.ok(modalNotes().length === 1 && modalNotes()[0].includes('A protected path is a folder or file inside the project'), modalNotes().join('|'));
  h.type(h.modal('#teamReviewPath'), 'a'.repeat(513));
  h.key(h.modal('#teamReviewPath'), 'Enter');
  assert.equal(h.sentOf('projectSettingsSet').length, 0, 'nothing was sent');
  assert.ok(modalNotes()[0].includes('A protected path is a folder or file inside the project'));
});

test('a duplicate (any case) is refused inside the modal without a call; the host’s refusal shows its sentence inside the modal and keeps the field', async (t) => {
  const h = open(t, { answers: { projectSettingsGet: settings(1, { protected_paths: ['Config', 'docs'] }), projectSettingsSet: refusal('team_protected_path_invalid') } });
  await flush();
  const modalNotes = () => (h.modal() ? [...h.modal().querySelectorAll('.team-set-note')].map((el) => el.textContent) : []);
  addButton(h).click();
  h.type(h.modal('#teamReviewPath'), ' config ');
  h.key(h.modal('#teamReviewPath'), 'Enter');
  assert.equal(h.sentOf('projectSettingsSet').length, 0);
  assert.deepEqual(modalNotes(), ['config is already protected.']);
  assert.deepEqual(notes(h), [], 'not duplicated on the section behind');
  h.type(h.modal('#teamReviewPath'), '../etc');
  h.key(h.modal('#teamReviewPath'), 'Enter');
  await flush();
  assert.deepEqual(h.sentOf('projectSettingsSet').map((p) => p.protected_paths), [['Config', 'docs', '../etc']]);
  assert.deepEqual(modalNotes(), ['A protected path is a folder or file inside the project: no hidden folders (starting with a dot), no ~ short names, no .. and no absolute paths.']);
  assert.equal(h.modal('#teamReviewPath').value, '../etc', 'the person’s text is kept to fix');
  assert.deepEqual(paths(h), ['Config', 'docs'], 'the saved list is unchanged');
});

test('a 33rd path is not offered: Add is disabled and its title says the cap', async (t) => {
  const many = Array.from({ length: 32 }, (_x, i) => 'dir' + i);
  const h = open(t, { answers: { projectSettingsGet: settings(1, { protected_paths: many }) } });
  await flush();
  assert.equal(addButton(h).disabled, true);
  assert.equal(addButton(h).title, 'A project protects at most 32 paths. Remove one to add another.');
  assert.ok(h.q('.team-review__sub').textContent.includes('32 of 32'));
  addButton(h).click();
  assert.equal(h.modal(), null);
});

test('Remove sends the list without that entry, and nothing else', async (t) => {
  const h = open(t, { answers: { projectSettingsGet: settings(7, { protected_paths: FILLED.concat('src') }), projectSettingsSet: (p) => settings(p.expected_rev + 1, { protected_paths: p.protected_paths }) } });
  await flush();
  const remove = h.root.querySelectorAll('[data-project-action="review-remove"]');
  assert.equal(remove.length, 3);
  assert.equal(remove[1].title, 'Stop protecting docs/plan.md');
  remove[1].click();
  await flush();
  assert.deepEqual(h.sentOf('projectSettingsSet'), [{ team_id: TEAM, project_id: PROJECT, expected_rev: 7, protected_paths: ['config', 'src'] }]);
  assert.deepEqual(paths(h), ['config', 'src']);
  h.root.querySelectorAll('[data-project-action="review-remove"]')[0].click();
  await flush();
  h.root.querySelectorAll('[data-project-action="review-remove"]')[0].click();
  await flush();
  assert.deepEqual(h.sentOf('projectSettingsSet')[2].protected_paths, [], 'the last one leaves an empty list');
  assert.ok(h.q('.team-review__sub').textContent.includes('0 of 32'));
});

test('a path from the host is text, never markup', async (t) => {
  const h = open(t, { answers: { projectSettingsGet: settings(1, { protected_paths: ['<img src=x onerror=alert(1)>'] }) }, name: '<b>x</b>' });
  await flush();
  assert.equal(h.root.querySelectorAll('img, b').length, 0);
  assert.equal(paths(h)[0], '<img src=x onerror=alert(1)>');
});

test('how long a waiting approval is kept saves its number; a saved value not in the list is its own option in minutes', async (t) => {
  const h = open(t, { answers: { projectSettingsGet: settings(2, { approval_ttl_ms: 1800000 }), projectSettingsSet: (p) => settings(p.expected_rev + 1, { approval_ttl_ms: p.approval_ttl_ms }) } });
  await flush();
  assert.deepEqual([...ttl(h).options].map((o) => o.textContent), ['10 minutes', '1 hour', '1 day', '3 days', '7 days', '30 minutes']);
  assert.equal(ttl(h).value, '1800000');
  h.pick(ttl(h), '3600000');
  await flush();
  assert.deepEqual(h.sentOf('projectSettingsSet'), [{ team_id: TEAM, project_id: PROJECT, expected_rev: 2, approval_ttl_ms: 3600000 }]);
  assert.equal(ttl(h).value, '3600000');
  assert.equal([...ttl(h).options].length, 5, 'the odd value is gone once replaced');
});

test('the project’s model: Team default sends null, a model its name; a saved model no PC offers stays selectable', async (t) => {
  const h = open(t, { answers: { projectSettingsGet: settings(5, { default_model: 'Retired 7B' }), projectSettingsSet: (p) => settings(p.expected_rev + 1, { default_model: p.default_model }) } });
  await flush();
  assert.equal(model(h).value, 'Retired 7B');
  assert.equal([...model(h).options].at(-1).textContent, 'Retired 7B', 'shown as is');
  h.pick(model(h), 'Gemma 3 27B');
  await flush();
  h.pick(model(h), '');
  await flush();
  assert.deepEqual(h.sentOf('projectSettingsSet'), [{ team_id: TEAM, project_id: PROJECT, expected_rev: 5, default_model: 'Gemma 3 27B' }, { team_id: TEAM, project_id: PROJECT, expected_rev: 6, default_model: null }]);
  assert.equal(model(h).value, '');
  assert.equal([...model(h).options].length, 4, 'the retired model goes once it is no longer saved');
});

test('a model no one offers yet: the saved one is the only choice besides the Team default', async (t) => {
  const h = open(t, { pool: { nodes: [], team_model: '', automatic_model: '' }, answers: { projectSettingsGet: settings(1, { default_model: 'Only 3B' }) } });
  await flush();
  assert.deepEqual([...model(h).options].map((o) => o.value), ['', 'Only 3B']);
});

test('a conflict reads again and says so; the control shows what the host now holds', async (t) => {
  let reads = 0;
  const h = open(t, { answers: { projectSettingsGet: () => { reads += 1; return reads === 1 ? settings(1) : settings(2, { review_mode: 'second_eyes' }); }, projectSettingsSet: refusal('team_settings_conflict') } });
  await flush();
  h.pick(ttl(h), '600000');
  await flush();
  assert.equal(h.sentOf('projectSettingsGet').length, 2, 'it read again');
  assert.deepEqual(notes(h), ['Someone changed this just now. Try again.']);
  assert.equal(mode(h, 'second_eyes').getAttribute('aria-checked'), 'true');
  assert.equal(ttl(h).value, String(WEEK), 'the saved value, not the one tried');
});

test('a writer or reader sees both sections with every control disabled, the sentence as each title and a screen-reader description; a click sends nothing', async (t) => {
  const h = open(t, { admin: false, answers: { projectSettingsGet: settings(3, { protected_paths: ['config'], review_mode: 'second_eyes' }) } });
  await flush();
  for (const control of [mode(h, 'any_writer'), mode(h, 'second_eyes'), ttl(h), model(h), addButton(h), h.q('[data-project-action="review-remove"]')]) {
    assert.equal(control.disabled, true, control.outerHTML.slice(0, 80));
  }
  assert.deepEqual(notes(h), [], 'the role reason is the page’s group line, not a note here');
  assert.equal(mode(h, 'any_writer').title, ADMIN_ONLY_REVIEW);
  assert.equal(mode(h, 'second_eyes').title, ADMIN_ONLY_REVIEW);
  assert.equal(addButton(h).title, ADMIN_ONLY_REVIEW);
  assert.equal(addButton(h).getAttribute('aria-description'), ADMIN_ONLY_REVIEW);
  assert.equal(h.q('[data-project-action="review-remove"]').title, ADMIN_ONLY_REVIEW);
  assert.equal(ttl(h).closest('label').title, ADMIN_ONLY_REVIEW);
  assert.equal(model(h).closest('label').title, ADMIN_ONLY_MODEL);
  assert.equal(mode(h, 'any_writer').closest('[data-review-mode]').getAttribute('aria-describedby'), 'teamReviewWhy', 'the controls point at the description');
  assert.equal(ttl(h).getAttribute('aria-describedby'), 'teamReviewWhy');
  assert.equal(model(h).getAttribute('aria-describedby'), 'teamModelWhy');
  mode(h, 'any_writer').click();
  addButton(h).click();
  h.key(mode(h, 'second_eyes'), 'ArrowLeft');
  h.pick(ttl(h), '600000');
  h.pick(model(h), 'Gemma 3 27B');
  await flush();
  assert.equal(h.sentOf('projectSettingsSet').length, 0);
  assert.equal(ttl(h).value, String(WEEK), 'the select is put back');
  assert.equal(h.modal(), null);
  assert.equal(mode(h, 'second_eyes').getAttribute('aria-checked'), 'true', 'the mode as the host holds it');
});

// D4 A: the role reason is said once by the page's group; here it is only each control's title and an sr-only description.
test('a non-admin reads no visible "Only ..." note: the controls keep the reason as their title and an sr-only description, in Settings rows', async (t) => {
  const h = open(t, { admin: false, answers: { projectSettingsGet: settings(3, { protected_paths: ['config', 'docs/plan.md'], carried_names: ['.vscode'] }) } });
  await flush();
  h.root.innerHTML = h.review.html() + h.review.modelHtml() + h.review.filesHtml();
  assert.deepEqual(notes(h).filter((text) => /Only/.test(text)), [], 'no visible admin-only line');
  assert.equal(mode(h, 'any_writer').title, ADMIN_ONLY_REVIEW);
  assert.equal(ttl(h).closest('label').title, ADMIN_ONLY_REVIEW);
  assert.equal(model(h).closest('label').title, ADMIN_ONLY_MODEL);
  for (const [id, sentence] of [['teamReviewWhy', ADMIN_ONLY_REVIEW], ['teamModelWhy', ADMIN_ONLY_MODEL], ['teamCarryWhy', 'Only jenny-site’s admins can change which folders are carried.']]) {
    const why = h.q('#' + id);
    assert.ok(why && why.classList.contains('sr-only') && !why.classList.contains('team-set-note'), id + ' is a screen-reader description');
    assert.equal(why.textContent, sentence);
  }
  const rowOf = (control) => control.closest('.settings-field--row');
  for (const [control, title] of [[mode(h, 'any_writer'), 'Review policy'], [ttl(h), 'How long a waiting approval is kept'], [model(h), 'Model for new chats in jenny-site']]) {
    const row = rowOf(control);
    assert.ok(row, title + ' sits in a Settings row');
    assert.equal(row.querySelector('.settings-field-title').textContent, title);
  }
  assert.match(rowOf(mode(h, 'any_writer')).querySelector('.settings-field-help').textContent, /^Standard: any writer viewing the chat can allow a change, the person who asked Jenny too\. Second Eyes: someone else must allow it/);
  const github = h.q('[data-settings-field="teamCarryGithubRow"]');
  assert.equal(github.querySelector('.settings-field-title').textContent, 'Carry .github');
  assert.equal(github.querySelector('.settings-field-help').textContent, 'Workflows and issue templates travel with uploads and downloads.', 'the help stays for a non-admin');
  assert.equal(h.q('[data-settings-field="teamCarryVscodeRow"] .settings-field-help').textContent, 'Shared editor settings and tasks travel with uploads and downloads.');
  assert.equal(h.q('#teamCarryGithub').getAttribute('aria-describedby'), 'teamCarryWhy');
  assert.equal(h.q('#teamCarryGithub').closest('label').title, 'Only jenny-site’s admins can change which folders are carried.');
  assert.deepEqual([...h.root.querySelectorAll('.team-set-person__name--path')].map((el) => el.textContent), ['config', 'docs/plan.md']);
  assert.equal(h.q('[data-team-project-section="review"]').textContent.includes('and everything inside it'), false);
  assert.equal(h.q('[data-team-project-section="review"] > h3'), null, 'the section heading is an h4');
  assert.equal(h.q('[data-team-project-section="review"] > h4').textContent.replace(/\s+/g, ' ').trim(), 'Review Standard · 2 protected');
});

test('a failed read shows its sentence and no controls; refresh() reads again; nothing is read or kept after dispose', async (t) => {
  const h = open(t, { answers: { projectSettingsGet: refusal('team_unavailable') } });
  await flush();
  assert.ok(notes(h).length > 0 && notes(h)[0].length > 0);
  assert.equal(mode(h, 'any_writer'), null);
  assert.equal(h.review.count(), null);
  h.answer.projectSettingsGet = settings(2, { protected_paths: ['config'] });
  await h.review.refresh();
  assert.equal(mode(h, 'any_writer').getAttribute('aria-checked'), 'true');
  assert.equal(h.review.count(), 1);
  h.review.dispose();
  const before = h.calls.length;
  await h.review.refresh();
  mode(h, 'second_eyes').click();
  await flush();
  assert.equal(h.calls.length, before);
  assert.equal(h.review.html(), '', 'nothing is kept');
  assert.equal(h.review.modelHtml(), '');
});

test('C8: the pulse and Review given one reader make one settings read; a settings push makes their next read one fresh read', async (t) => {
  open(t); // the jsdom globals
  const calls = [];
  const call = async (method) => { calls.push(method); return settings(calls.length, { protected_paths: ['config'] }); };
  const reader = dataModule.createReader({ call });
  const common = { teamId: TEAM, projectId: PROJECT, call, reader, isAdmin: () => true, projectName: () => 'jenny-site', errorText: () => '', onChange() {} };
  const review = reviewModule.createReview(common);
  const pulse = pulseModule.createPulse(common);
  await flush();
  assert.deepEqual([calls.length, review.count()], [1, 1], 'two sections, one read');
  reader.hear({ type: 'settings', team_id: TEAM, project_id: PROJECT, rev: 5 });
  await Promise.all([pulse.refresh(), review.refresh()]);
  assert.equal(calls.length, 2, 'the push made the next read fresh, and one read for both');
  assert.equal(typeof reviewModule.sharing, 'undefined', 'the old per-call dedup is gone');
});

// ------------------------------------------------------------------ on the open project page

test('on the open project page: read when the page opens (never at startup), after Always allowed, greyed for a writer, read again on this project’s settings push only', async (t) => {
  let reads = 0;
  const { h, push } = await openProjects({ answers: { projectSettingsGet: () => { reads += 1; return reads === 1 ? settings(1) : settings(2, { review_mode: 'second_eyes', protected_paths: ['config'] }); } } });
  t.after(h.restore);
  assert.equal(h.sent('projectSettingsGet').length, 0, 'nothing is read before a project page is shown');
  projectRow(h, P1).click();
  await flush();
  h.view.q('.team-page-switch [data-value="settings"]').click(); // the page opens on Home
  assert.equal(h.sent('projectSettingsGet').length, 1, 'one read for the page (the pulse and the review share one document: see the next assertion)');
  const order = [...h.view.qa('[data-team-region="project"] [data-team-project-section]')].map((el) => el.dataset.teamProjectSection);
  assert.ok(order.indexOf('review') === order.indexOf('rules') + 1 && order.indexOf('model') === order.indexOf('review') + 1, order.join(','));
  const review = pageSection(h, 'review');
  assert.match(review.querySelector('#teamReviewWhy').textContent, /^Only jenny-site’s admins can change how changes are reviewed\.$/);
  assert.equal(review.querySelector('[role="radio"]').disabled, true, 'a writer cannot change it');
  assert.equal(h.view.q('[data-team-fold="review"]'), null, 'a writer’s section is not folded');
  assert.match(pageSection(h, 'model').querySelector('#teamModelWhy').textContent, /^Only jenny-site’s admins can change the project’s model\.$/);
  push({ kind: 'settings_changed', project_id: P2, rev: 5 });
  await flush();
  assert.equal(h.sent('projectSettingsGet').length, 1, 'another project’s change reads nothing');
  push({ kind: 'settings_changed', project_id: P1, rev: 2 });
  await flush();
  assert.equal(pageSection(h, 'review').querySelector('[aria-checked="true"]').dataset.value, 'second_eyes');
  assert.equal(pageSection(h, 'review').querySelectorAll('.team-set-person').length, 1);
});

test('on an admin’s page the Review is not folded, its policy row is enabled, and a change saves and the heading’s count follows', async (t) => {
  const { h } = await openProjects({ answers: { projectSettingsGet: settings(4, { protected_paths: ['config', 'docs'] }), projectSettingsSet: (p) => settings(p.expected_rev + 1, { review_mode: p.review_mode, protected_paths: ['config', 'docs'] }) } });
  t.after(h.restore);
  projectRow(h, P2).click();
  await flush();
  h.view.q('.team-page-switch [data-value="settings"]').click(); // the page opens on Home
  assert.equal(h.view.q('[data-team-fold="review"]'), null, 'no admin fold (D3 A)');
  const review = () => pageSection(h, 'review');
  assert.match(review().querySelector(':scope > h4').textContent.replace(/\s+/g, ' ').trim(), /^Review Standard · 2 protected$/);
  const radio = review().querySelector('[data-value="second_eyes"]');
  assert.equal(radio.disabled, false);
  radio.click();
  await flush();
  assert.deepEqual(h.sent('projectSettingsSet').map((c) => c.payload), [{ team_id: OTHER, project_id: P2, expected_rev: 4, review_mode: 'second_eyes' }]);
  assert.match(review().querySelector(':scope > h4').textContent.replace(/\s+/g, ' ').trim(), /^Review Second Eyes · 2 protected$/);
});

// Row 225 wave 4 (owner decision D4): the "Files" section, two switches for the two carriable dot folders.
test('Files: an admin switches .github on and it saves only carried_names; a non-admin sees both greyed; an older host draws nothing', async (t) => {
  const none = open(t);
  await flush();
  assert.equal(none.review.filesHtml(), '', 'a host with no carried_names draws no section');

  const h = open(t, { answers: { projectSettingsGet: settings(4, { carried_names: ['.vscode'] }),
    projectSettingsSet: (p) => settings(5, { carried_names: p.carried_names }) } });
  await flush();
  const draw = () => { h.root.innerHTML = h.review.filesHtml(); };
  draw();
  assert.match(h.root.textContent, /\.git, \.env and \.jenny are never carried\./);
  const sw = (id) => h.q('[data-inv-toggle="' + id + '"]');
  assert.deepEqual([sw('teamCarryGithub').getAttribute('aria-checked'), sw('teamCarryVscode').getAttribute('aria-checked')], ['false', 'true']);
  sw('teamCarryGithub').click();
  await flush();
  assert.deepEqual(h.sentOf('projectSettingsSet'), [{ team_id: TEAM, project_id: PROJECT, expected_rev: 4, carried_names: ['.vscode', '.github'] }]);
  draw();
  assert.equal(sw('teamCarryGithub').getAttribute('aria-checked'), 'true');
  sw('teamCarryVscode').click();
  await flush();
  assert.deepEqual(h.sentOf('projectSettingsSet')[1].carried_names, ['.github']);

  const reader = open(t, { admin: false, answers: { projectSettingsGet: settings(1, { carried_names: [] }) } });
  await flush();
  reader.root.innerHTML = reader.review.filesHtml();
  assert.equal(reader.q('[data-inv-toggle="teamCarryGithub"]').disabled, true);
  assert.match(reader.q('#teamCarryWhy').textContent, /^Only jenny-site’s admins can change which folders are carried\.$/);
  reader.q('[data-inv-toggle="teamCarryGithub"]').click();
  assert.equal(reader.sentOf('projectSettingsSet').length, 0);
});

test('C5: Add a path modal auto-closes when the cap is reached on refresh or on dispose', async (t) => {
  const h = open(t, { answers: { projectSettingsGet: settings(1, { protected_paths: ['a'] }) } });
  await flush();
  addButton(h).click();
  assert.ok(h.modal('[role="dialog"]'));
  h.answer.projectSettingsGet = settings(2, { protected_paths: Array.from({ length: 32 }, (_x, i) => 'p' + i) });
  await h.review.refresh();
  assert.equal(h.modal(), null, 'auto-closes at 32 paths');
  h.answer.projectSettingsGet = settings(3, { protected_paths: ['a'] });
  await h.review.refresh();
  addButton(h).click();
  assert.ok(h.modal('[role="dialog"]'));
  h.review.dispose();
  assert.equal(h.modal(), null, 'dispose closes open modal');
});
