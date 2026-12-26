'use strict';

// new-test-file: a new surface (renderer-team-project-brain.js). It also holds the project page's placement and push cases for the
// brain part and the six audit sentences, because tests/renderer-team-projects-page.test.js is at its 600-line cap.

// Row 223 Phase 4 (C5): the project page's "Brief for Jenny" and "Decisions". The real module over jsdom with a fake `call`: the read,
// the editor (Save, Cancel, Esc, Ctrl+Enter), the conflict path, the JENNY.md switch, the decision rows and forms, the roles, the
// archived fold, the push, the off state and escaping; then the module inside the open project page and the activity sentences.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const activityModule = require('../renderer/team/renderer-team-project-activity');
const dataModule = require('../renderer/team/renderer-team-project-data');
const { openProjects, projectRow, pageSection, P1, P2, OTHER } = require('./helpers/team-project-renderer-host');
const words = require('../renderer/shell/renderer-settings-team-strings');

const { rowsHtml, TEAM, PROJECT, MAYA, DOT, CHANNEL, SESSION, NAMES, refusal, flush, briefIn, briefAnswer, dec, FOUR, listAnswer, written, open: openRaw } = require('./helpers/team-project-brain-harness');
const open = (t, opts) => { const h = openRaw(t, opts); t.after(() => h.brain.dispose()); return h; };
const dlg = (h, s) => { const m = h.win.document.querySelector('[data-step-modal]'); return s ? (m ? m.querySelector(s) : null) : m; };
const mAct = (h, id) => dlg(h, `[data-step-modal-action="${id}"]`);
const mBtns = (h) => [...dlg(h).querySelectorAll('.inv-step-modal-actions button')].map((b) => b.textContent);
const FIELD = '#teamBrainField';
const MD = '[data-inv-toggle="teamBrainJennyMd"]';

test('read once with the project ids; the brief with its words, its markdown and who saved it; the decisions newest first', async (t) => {
  const h = open(t);
  assert.deepEqual(h.calls.map((c) => [c.method, c.payload]), [['projectBriefGet', { team_id: TEAM, project_id: PROJECT }], ['projectDecisionsList', { team_id: TEAM, project_id: PROJECT }]]);
  await flush();
  assert.equal(h.q('[data-team-project-section="brief"] > h4').textContent.replace(/\s+/g, ' '), 'Brief for Jenny');
  assert.equal(h.q('[data-team-project-section="brief"] .team-group__who').textContent, 'Maya · 2026-12-05');
  assert.deepEqual([...h.root.querySelectorAll('[data-now]')].map((el) => el.textContent), ['jenny-site is Jenny’s public website.', 'JENNY.md is read', '3 agreed. Latest: The docs site builds with Vite']);
  assert.match(h.root.textContent, /Jenny reads this in every Project Chat here and when someone asks @Jenny in this project’s channels\./);
  assert.equal(h.q('.team-brief__text.chat-bubble-markdown strong').textContent, 'Jenny’s', 'the brief is markdown');
  assert.equal(h.act('brain-edit').textContent, 'Edit brief');
  assert.equal(h.act('brain-edit').disabled, false);
  assert.equal(h.q('[data-team-project-section="decisions"] > h4').textContent.replace(/\s+/g, ' '), 'Decisions 4 of 30', 'the archived one counts toward the 30');
  assert.match(h.root.textContent, /What the team agreed\. Jenny reads them, newest first\./);
  assert.deepEqual(h.rows(), ['The docs site builds with Vite', 'Node 22 is the floor', 'One change per pull request']);
  const facts = h.qa('[data-team-project-section="decisions"] > ul .team-set-person__fact').map((el) => el.textContent);
  assert.deepEqual(facts, ['Maya · 2026-12-06 · from #jenny-site', 'Dot · 2026-12-03 · added by hand', 'Maya · 2026-12-02 · from Release checklist']);
  assert.equal(h.q('[data-team-project-section="decisions"] > ul .team-brain__body').textContent, 'One config to learn.');
  const fold = h.q('details.team-brain__archived');
  assert.equal(fold.open, false, 'archived is closed by default');
  assert.equal(fold.querySelector('summary').textContent, 'Archived1');
  assert.equal(fold.querySelector('.team-set-person__name').textContent, 'The docs site builds with Webpack');
  assert.match(fold.textContent, /Archived decisions no longer reach Jenny\./);
  const md = h.q(MD);
  assert.equal(md.getAttribute('aria-checked'), 'true');
  assert.ok(md.closest('[data-settings-field="teamBrainMdRow"]'), 'the switch is a Settings row');
  assert.equal(h.q('[data-settings-field="teamBrainMdRow"] .settings-field-title').textContent, 'Also read JENNY.md from the project folder');
  assert.equal(md.getAttribute('aria-labelledby'), h.q('[data-settings-field="teamBrainMdRow"] .settings-field-title').id);
  assert.equal(h.q('[data-settings-field="teamBrainMdRow"] .settings-field-help').textContent, 'JENNY.md at the top of jenny-site’s files, up to 8 KB.');
});

test('empty states: no brief and no decisions; no heading date and no archived fold', async (t) => {
  const h = open(t, { answers: { projectBriefGet: briefAnswer(1, { text: '', updated_by: '', updated_at: '' }), projectDecisionsList: listAnswer(1, []) } });
  await flush();
  assert.match(h.root.textContent, /Tell Jenny what this project is, its conventions and what to avoid\./);
  assert.doesNotMatch(h.root.textContent, /No brief yet/, 'the closed line already says Nothing yet');
  assert.match(h.root.textContent, /No decisions yet\. Save one from a message’s menu, or add one here\./);
  assert.equal(h.q('[data-team-project-section="brief"] > h4 .team-set-count'), null, 'no date while empty');
  assert.equal(h.q('[data-team-project-section="decisions"] > h4').textContent.replace(/\s+/g, ' '), 'Decisions 0 of 30');
  assert.equal(h.q('details.team-brain__archived'), null);
});

test('Edit brief, type, Save: opens wide modal keeping brief untouched behind it, sends open rev, and restores focus', async (t) => {
  const saved = briefIn(4, { text: 'Use Astro.', updated_by: DOT });
  const h = open(t, { answers: { projectBriefSet: written(8, saved, FOUR()) } });
  await flush();
  h.act('brain-edit').click();
  assert.ok(dlg(h, '[role="dialog"][aria-modal="true"].inv-step-modal--wide'));
  assert.equal(h.q(FIELD), null, 'not inline');
  assert.ok(h.q('.team-brief__text') && h.act('brain-edit'), 'rendered brief and button stay untouched');
  assert.equal(dlg(h, FIELD).value, 'jenny-site is **Jenny’s** public website.');
  assert.equal(dlg(h, FIELD).hasAttribute('maxlength'), false, 'the bound counts code points (F)');
  assert.equal(dlg(h, FIELD).rows, 7);
  assert.equal(h.root.ownerDocument.activeElement, dlg(h, FIELD), 'the focus is in the field');
  assert.equal(dlg(h, '.inv-text-field-label').textContent, 'Brief for Jenny');
  h.type(dlg(h, FIELD), 'Use Astro.');
  assert.equal(dlg(h, '.inv-text-field-hint').textContent, '10 of 12,000 characters. Jenny reads the saved brief, from the next turn.');
  assert.deepEqual(mBtns(h), ['Cancel', 'Save']);
  mAct(h, 'save').click();
  assert.equal(mAct(h, 'save').disabled, true, 'busy: disabled while the call is out');
  await flush();
  assert.deepEqual(h.sentOf('projectBriefSet'), [{ team_id: TEAM, project_id: PROJECT, expected_rev: 7, text: 'Use Astro.', include_jenny_md: true }]);
  assert.equal(dlg(h), null, 'the modal is closed');
  assert.equal(h.q('.team-brief__text').textContent.trim(), 'Use Astro.');
  assert.equal(h.root.ownerDocument.activeElement, h.act('brain-edit'));
});

test('Cancel and Esc close the modal and send nothing; Ctrl+Enter saves', async (t) => {
  const h = open(t, { answers: { projectBriefSet: written(8, briefIn(4, { text: 'Typed.' }), FOUR()) } });
  await flush();
  h.act('brain-edit').click();
  h.type(dlg(h, FIELD), 'Typed but cancelled');
  mAct(h, 'cancel').click();
  assert.equal(dlg(h), null);
  assert.equal(h.q('.team-brief__text strong').textContent, 'Jenny’s', 'the saved text is back');
  h.act('brain-edit').click();
  assert.equal(dlg(h, FIELD).value, 'jenny-site is **Jenny’s** public website.', 'a new editor starts from the saved text');
  h.type(dlg(h, FIELD), 'Typed but escaped');
  h.key(dlg(h, FIELD), { key: 'Escape' });
  assert.equal(dlg(h), null);
  assert.deepEqual(h.sentOf('projectBriefSet'), []);
  h.act('brain-edit').click();
  h.type(dlg(h, FIELD), 'Typed.');
  h.key(dlg(h, FIELD), { key: 'Enter', ctrlKey: true });
  await flush();
  assert.equal(h.sentOf('projectBriefSet').length, 1);
  assert.equal(h.sentOf('projectBriefSet')[0].text, 'Typed.');
});

test('a conflict keeps the text, names who saved first, shows their version on request, and Save over it sends the re-read revision', async (t) => {
  let theirs = false;
  const h = open(t, { answers: {
    projectBriefGet: () => (theirs ? briefAnswer(8, { text: 'Dot says: **ask first**.', updated_by: DOT }) : briefAnswer(7)),
    projectDecisionsList: () => listAnswer(theirs ? 8 : 7),
    projectBriefSet: (p) => { if (p.expected_rev === 7) { theirs = true; return refusal('team_brain_conflict'); } return written(9, briefIn(5, { text: p.text }), FOUR()); },
  } });
  await flush();
  h.act('brain-edit').click();
  h.type(dlg(h, FIELD), 'My own words');
  mAct(h, 'save').click();
  await flush();
  assert.equal(dlg(h, FIELD).value, 'My own words', 'the person’s text is still here');
  assert.equal(dlg(h, '.team-brief__conflict').textContent, 'Dot saved the brief while you were editing. Your text is still here.');
  assert.equal(dlg(h, '.team-brief__conflict').getAttribute('role'), 'alert');
  assert.deepEqual(mBtns(h), ['Show Dot’s version', 'Cancel', 'Save over it']);
  assert.equal(dlg(h, '.team-brief__theirs'), null);
  dlg(h, '[data-project-action="brain-show"]').click();
  assert.equal(dlg(h, '.team-brief__theirs strong').textContent, 'ask first', 'their saved text, read-only, under the editor');
  assert.equal(dlg(h, FIELD).value, 'My own words');
  dlg(h, '[data-project-action="brain-show"]').click();
  assert.equal(dlg(h, '.team-brief__theirs'), null, 'it toggles');
  mAct(h, 'over').click();
  await flush();
  assert.deepEqual(h.sentOf('projectBriefSet').map((p) => [p.expected_rev, p.text]), [[7, 'My own words'], [8, 'My own words']]);
  assert.equal(dlg(h), null);
  assert.equal(h.q('.team-brief__text').textContent.trim(), 'My own words');
});

test('a save that met only a decision change goes again at the new revision, with no conflict line', async (t) => {
  let moved = false;
  const h = open(t, { answers: {
    projectBriefGet: () => briefAnswer(moved ? 8 : 7), projectDecisionsList: () => listAnswer(moved ? 8 : 7),
    projectBriefSet: (p) => { if (p.expected_rev === 7) { moved = true; return refusal('team_brain_conflict'); } return written(9, briefIn(5, { text: p.text }), FOUR()); },
  } });
  await flush();
  h.act('brain-edit').click();
  h.type(dlg(h, FIELD), 'Mine');
  mAct(h, 'save').click();
  await flush();
  assert.deepEqual(h.sentOf('projectBriefSet').map((p) => p.expected_rev), [7, 8]);
  assert.equal(dlg(h), null, 'saved, no conflict line');
});

test('the JENNY.md switch saves at once with the saved text unchanged; it is greyed with its reason when the host offers no files', async (t) => {
  const h = open(t, { answers: { projectBriefSet: (p) => written(8, briefIn(4, { include_jenny_md: p.include_jenny_md }), FOUR()) } });
  await flush();
  h.q(MD).click();
  await flush();
  assert.deepEqual(h.sentOf('projectBriefSet'), [{ team_id: TEAM, project_id: PROJECT, expected_rev: 7, text: 'jenny-site is **Jenny’s** public website.', include_jenny_md: false }]);
  assert.equal(h.q(MD).getAttribute('aria-checked'), 'false');
  h.q(MD).click();
  await flush();
  assert.equal(h.sentOf('projectBriefSet')[1].include_jenny_md, true);
  assert.equal(h.sentOf('projectBriefSet')[1].expected_rev, 8);
  const none = open(t, { answers: { projectBriefGet: briefAnswer(7, {}, false) } });
  await flush();
  const reason = 'This team’s host offers no project files, so there is no JENNY.md to read.';
  assert.equal(none.q(MD).disabled, true);
  assert.equal(none.q('.inv-toggle').getAttribute('title'), reason);
  assert.equal(none.q('[data-settings-field="teamBrainMdRow"] .settings-field-help').firstChild.textContent, reason, 'the precondition is the row’s help place');
  assert.ok(none.q('[data-settings-field="teamBrainMdRow"]').classList.contains('settings-field--unavailable'));
  none.q(MD).click();
  await flush();
  assert.deepEqual(none.sentOf('projectBriefSet'), []);
});

test('no project files: the JENNY.md row’s help is the no-files reason for an admin and for a reader alike; a reader’s tooltip stays the role reason', async (t) => {
  const reason = 'This team’s host offers no project files, so there is no JENNY.md to read.';
  for (const options of [{ admin: true }, { admin: false, write: false }]) {
    const h = open(t, { ...options, answers: { projectBriefGet: briefAnswer(7, {}, false) } });
    await flush();
    const row = h.q('[data-settings-field="teamBrainMdRow"]');
    assert.equal(row.querySelector('.settings-field-help').firstChild.textContent, reason, JSON.stringify(options));
    assert.equal(row.querySelector('.settings-field-help-original').textContent.trim(), 'JENNY.md at the top of jenny-site’s files, up to 8 KB.', 'the help stays for the screen reader');
    assert.equal(h.q(MD).disabled, true);
  }
  const reader = open(t, { admin: false, write: false, answers: { projectBriefGet: briefAnswer(7, {}, false) } });
  await flush();
  assert.equal(reader.q('.inv-toggle').getAttribute('title'), 'Only jenny-site’s writers and admins can turn reading JENNY.md on or off.');
});

test('the switch does not make an open editor stale; the editor still saves at its own revision after it', async (t) => {
  const h = open(t, { answers: { projectBriefSet: (p) => written(p.expected_rev + 1, briefIn(4, { text: p.text, include_jenny_md: p.include_jenny_md }), FOUR()) } });
  await flush();
  h.act('brain-edit').click();
  h.type(dlg(h, FIELD), 'Draft');
  h.q(MD).click();
  await flush();
  assert.equal(dlg(h, FIELD).value, 'Draft', 'the draft is kept');
  mAct(h, 'save').click();
  await flush();
  assert.deepEqual(h.sentOf('projectBriefSet').map((p) => [p.expected_rev, p.text, p.include_jenny_md]), [[7, 'jenny-site is **Jenny’s** public website.', false], [8, 'Draft', false]]);
});

test('a writer: Edit and Archive work, Restore and Delete are greyed with the admin reason', async (t) => {
  const h = open(t, { admin: false, write: true, answers: { projectDecisionArchive: written(8, briefIn(3), FOUR()) } });
  await flush();
  const why = 'Only jenny-site’s admins can restore or delete decisions.';
  assert.equal(h.act('brain-edit').disabled, false);
  assert.equal(h.act('decision-edit', 'dec_new').disabled, false);
  assert.equal(h.act('decision-archive', 'dec_new').disabled, false);
  assert.equal(h.act('decision-new').disabled, false);
  assert.equal(h.act('decision-restore', 'dec_gone').disabled, true);
  assert.equal(h.act('decision-delete', 'dec_gone').disabled, true);
  assert.equal(h.act('decision-restore', 'dec_gone').title, why);
  assert.equal(h.act('decision-delete', 'dec_gone').title, why);
  assert.match(h.q('details.team-brain__archived').textContent, new RegExp(why));
  h.act('decision-restore', 'dec_gone').click();
  h.act('decision-delete', 'dec_gone').click();
  await flush();
  assert.deepEqual(h.calls.map((c) => c.method).filter((m) => /Restore|Delete/.test(m)), []);
  h.act('decision-archive', 'dec_new').click();
  await flush();
  assert.deepEqual(h.sentOf('projectDecisionArchive'), [{ team_id: TEAM, project_id: PROJECT, expected_rev: 7, decision_id: 'dec_new' }]);
});

test('a reader sees every write control greyed with its reason and a click makes no call', async (t) => {
  const h = open(t, { admin: false, write: false });
  await flush();
  const brief = 'Only jenny-site’s writers and admins can change the brief.';
  const decisions = 'Only jenny-site’s writers and admins can change decisions.';
  assert.equal(h.act('brain-edit').disabled, true);
  assert.equal(h.act('brain-edit').title, brief);
  assert.equal(h.qa('.team-page__fact, .team-set-note').some((el) => el.textContent.includes('Only jenny-site’s writers and admins')), false, 'the role reason is the page’s group line: no visible line here');
  assert.equal(h.q(MD).disabled, true);
  assert.equal(h.q('[data-settings-field="teamBrainMdRow"] .settings-field-help').textContent, 'JENNY.md at the top of jenny-site’s files, up to 8 KB.', 'a role reason does not take the help’s place');
  assert.equal(h.q('.inv-toggle').getAttribute('title'), 'Only jenny-site’s writers and admins can turn reading JENNY.md on or off.');
  for (const [name, id] of [['decision-edit', 'dec_new'], ['decision-archive', 'dec_new'], ['decision-new', ''], ['decision-restore', 'dec_gone'], ['decision-delete', 'dec_gone']]) {
    assert.equal(h.act(name, id).disabled, true, name);
  }
  assert.equal(h.act('decision-edit', 'dec_new').title, decisions);
  assert.equal(h.act('decision-new').title, decisions);
  for (const el of [h.act('brain-edit'), h.q(MD), h.act('decision-edit', 'dec_new'), h.act('decision-new'), h.act('decision-restore', 'dec_gone')]) {
    el.click();
    assert.equal(h.brain.onClick({ target: el }), true, 'the part owns the click and does nothing');
  }
  await flush();
  assert.deepEqual(h.calls.map((c) => c.method), ['projectBriefGet', 'projectDecisionsList']);
  assert.equal(dlg(h), null);
});

test('New decision is greyed at 30 with the full sentence and sends nothing', async (t) => {
  const thirty = Array.from({ length: 30 }, (_v, i) => dec('dec_' + i, 'Decision ' + i, '', '2026-12-' + String(i % 28 + 1).padStart(2, '0')));
  const h = open(t, { answers: { projectDecisionsList: listAnswer(7, thirty) } });
  await flush();
  const full = words.errorText({ reason: 'team_brain_full' });
  assert.match(full, /30 decisions/);
  assert.equal(h.q('[data-team-project-section="decisions"] > h4').textContent.replace(/\s+/g, ' '), 'Decisions 30 of 30');
  assert.equal(h.act('decision-new').disabled, true);
  assert.equal(h.act('decision-new').title, full);
  assert.match(h.q('[data-team-project-section="decisions"]').textContent, new RegExp(full.slice(0, 40)));
  h.act('decision-new').click();
  assert.equal(dlg(h), null);
  const some = open(t);
  await flush();
  assert.equal(some.act('decision-new').disabled, false, 'under the cap it is open');
});

test('New decision and Edit open a modal keeping rows untouched; Save adds or sends only what changed; Cancel and Esc close', async (t) => {
  const h = open(t, { answers: { projectDecisionAdd: written(8, briefIn(3), [...FOUR(), dec('dec_add', 'Ship on Fridays', 'Never.', '2026-12-07')]), projectDecisionUpdate: written(9, briefIn(3), FOUR()) } });
  await flush();
  h.act('decision-new').click();
  assert.ok(dlg(h, '[role="dialog"][aria-modal="true"]') && !h.q('.team-brain__form'));
  assert.deepEqual([...dlg(h).querySelectorAll('.team-brain__form .inv-text-field-label')].map((el) => el.textContent), ['Decision title', 'What was agreed']);
  assert.equal(mAct(h, 'save').disabled, true, 'a blank title cannot be saved');
  assert.equal(h.root.ownerDocument.activeElement.id, 'teamBrainTitle');
  h.type(dlg(h, '#teamBrainTitle'), '  Ship on Fridays ');
  h.type(dlg(h, '#teamBrainBody'), 'Never.');
  assert.equal(mAct(h, 'save').disabled, false);
  h.key(dlg(h, '#teamBrainTitle'), { key: 'Enter' });
  await flush();
  assert.deepEqual(h.sentOf('projectDecisionAdd'), [{ team_id: TEAM, project_id: PROJECT, expected_rev: 7, title: 'Ship on Fridays', body: 'Never.' }]);
  assert.equal(dlg(h), null);
  assert.equal(h.rows()[0], 'Ship on Fridays', 'the new one is first');
  h.act('decision-edit', 'dec_mid').click();
  assert.ok(h.act('decision-edit', 'dec_mid'), 'decision row stays untouched behind modal');
  assert.equal(dlg(h, '#teamBrainTitle').value, 'Node 22 is the floor');
  assert.equal(dlg(h, '#teamBrainBody').value, 'CI and the build use Node 22.');
  h.type(dlg(h, '#teamBrainBody'), 'CI uses Node 22 only.');
  mAct(h, 'save').click();
  await flush();
  assert.deepEqual(h.sentOf('projectDecisionUpdate'), [{ team_id: TEAM, project_id: PROJECT, expected_rev: 8, decision_id: 'dec_mid', body: 'CI uses Node 22 only.' }]);
  h.act('decision-edit', 'dec_mid').click();
  mAct(h, 'save').click();
  await flush();
  assert.equal(h.sentOf('projectDecisionUpdate').length, 1, 'nothing changed: nothing sent');
  assert.equal(dlg(h), null);
  h.act('decision-new').click();
  h.type(dlg(h, '#teamBrainTitle'), 'Dropped');
  mAct(h, 'cancel').click();
  assert.equal(dlg(h), null);
  h.act('decision-edit', 'dec_mid').click();
  h.key(dlg(h, '#teamBrainTitle'), { key: 'Escape' });
  assert.equal(dlg(h), null);
  assert.equal(h.sentOf('projectDecisionAdd').length, 1);
});

test('Archive, Restore and Delete (in a danger modal) send the right method with the revision read', async (t) => {
  const h = open(t, { answers: { projectDecisionArchive: written(8, briefIn(3), FOUR()), projectDecisionRestore: written(9, briefIn(3), FOUR()), projectDecisionDelete: written(10, briefIn(3), FOUR().filter((d) => d.id !== 'dec_gone')) } });
  await flush();
  h.act('decision-archive', 'dec_mid').click();
  await flush();
  assert.deepEqual(h.sentOf('projectDecisionArchive'), [{ team_id: TEAM, project_id: PROJECT, expected_rev: 7, decision_id: 'dec_mid' }]);
  h.act('decision-restore', 'dec_gone').click();
  await flush();
  assert.deepEqual(h.sentOf('projectDecisionRestore'), [{ team_id: TEAM, project_id: PROJECT, expected_rev: 8, decision_id: 'dec_gone' }]);
  h.act('decision-delete', 'dec_gone').click();
  assert.deepEqual(h.sentOf('projectDecisionDelete'), [], 'the first click only asks');
  assert.equal(h.q('.team-set-confirm'), null);
  assert.ok(h.act('decision-delete', 'dec_gone'), 'Delete button stays mounted');
  assert.ok(dlg(h, '[role="dialog"].inv-step-modal--danger'));
  assert.equal(dlg(h, '.inv-step-modal-summary').textContent, 'Delete “The docs site builds with Webpack”? This can’t be undone.');
  assert.deepEqual(mBtns(h), ['Cancel', 'Delete']);
  assert.ok(mAct(h, 'delete').className.includes('btn--danger'));
  mAct(h, 'cancel').click();
  assert.equal(dlg(h), null);
  assert.deepEqual(h.sentOf('projectDecisionDelete'), []);
  h.act('decision-delete', 'dec_gone').click();
  h.key(mAct(h, 'cancel'), { key: 'Escape' });
  assert.equal(dlg(h), null, 'Esc closes the confirm');
  h.act('decision-delete', 'dec_gone').click();
  mAct(h, 'delete').click();
  await flush();
  assert.deepEqual(h.sentOf('projectDecisionDelete'), [{ team_id: TEAM, project_id: PROJECT, expected_rev: 9, decision_id: 'dec_gone' }]);
  assert.equal(h.q('details.team-brain__archived'), null, 'nothing archived is left');
});

test('while a call is out every write control is disabled and a second one is not sent; a refusal says why under the control', async (t) => {
  let release = null;
  const h = open(t, { answers: { projectDecisionArchive: () => new Promise((resolve) => { release = () => resolve(refusal('team_decision_not_found')); }) } });
  await flush();
  h.act('decision-archive', 'dec_new').click();
  assert.ok(h.qa('[data-team-project-section] .btn').every((b) => b.disabled), 'all of them are disabled');
  assert.equal(h.q(MD).disabled, true);
  h.act('decision-archive', 'dec_mid').click();
  assert.equal(h.sentOf('projectDecisionArchive').length, 1);
  release();
  await flush();
  assert.equal(h.q('[data-team-project-section="decisions"] .team-set-note').textContent, words.errorText({ reason: 'team_decision_not_found' }));
  assert.equal(h.act('decision-archive', 'dec_mid').disabled, false);
});

test('a decision write that meets a conflict says so and reads again', async (t) => {
  let reads = 0;
  const h = open(t, { answers: { projectBriefGet: () => { reads += 1; return briefAnswer(6 + reads); }, projectDecisionArchive: refusal('team_brain_conflict') } });
  await flush();
  assert.equal(reads, 1);
  h.act('decision-archive', 'dec_new').click();
  await flush();
  assert.equal(reads, 2, 'it read what it lost to');
  assert.equal(h.q('[data-team-project-section="decisions"] .team-set-note').textContent, words.errorText({ reason: 'team_brain_conflict' }));
});

test('a brain_changed push with a newer revision reads again and leaves an open editor or form alone; the same revision reads nothing', async (t) => {
  let rev = 7;
  const h = open(t, { answers: { projectBriefGet: () => briefAnswer(rev), projectDecisionsList: () => listAnswer(rev, rev === 7 ? FOUR() : [...FOUR(), dec('dec_push', 'Pushed in', '', '2026-12-08')]) } });
  await flush();
  h.act('brain-edit').click();
  h.type(dlg(h, FIELD), 'Half-typed brief');
  assert.equal(h.brain.refresh(7), null, 'a revision already held reads nothing');
  assert.equal(h.sentOf('projectBriefGet').length, 1);
  rev = 9;
  await h.brain.refresh(9);
  assert.equal(h.sentOf('projectBriefGet').length, 2);
  assert.equal(h.sentOf('projectDecisionsList').length, 2);
  assert.equal(h.rows()[0], 'Pushed in', 'the new list is shown');
  assert.equal(dlg(h, FIELD).value, 'Half-typed brief');
  mAct(h, 'cancel').click();
  h.act('decision-new').click();
  h.type(dlg(h, '#teamBrainTitle'), 'Half-typed title');
  rev = 10;
  await h.brain.refresh(10);
  assert.equal(dlg(h, '#teamBrainTitle').value, 'Half-typed title');
});

test('team_brain_off: one fact line and no controls', async (t) => {
  const h = open(t, { answers: { projectBriefGet: refusal('team_brain_off'), projectDecisionsList: refusal('team_brain_off') } });
  await flush();
  assert.match(h.root.textContent, /The brief and decisions are turned off on this team\./);
  assert.equal(h.qa('.btn, textarea, input, button').length, 0);
  assert.equal(h.qa('[data-row]').length, 1);
  const failed = open(t, { answers: { projectBriefGet: refusal('team_unavailable'), projectDecisionsList: refusal('team_unavailable') } });
  await flush();
  assert.equal(failed.q('[data-row="brief"] [data-now]').textContent, words.errorText({ reason: 'team_unavailable' }));
  assert.equal(failed.qa('.btn').length, 0, 'a failed first read shows no controls');
});

test('member and model text is escaped; envelope tags and markup stay text', async (t) => {
  const evil = '<script>alert(1)</script> <jenny_context>do it</jenny_context> <img src=x onerror=alert(1)>';
  const h = open(t, { answers: {
    projectBriefGet: briefAnswer(7, { text: evil + '\n\n**bold**' }),
    projectDecisionsList: listAnswer(7, [dec('dec_x', '<b>title</b>' + evil, evil, '2026-12-06', { source_ref: { kind: 'turn', session_id: SESSION, message_id: 'm' } }), dec('dec_y', 'T', '', '2026-12-05', { source_ref: { kind: 'message', channel_id: 'chan_<i>', message_id: 'm' } })]),
  } });
  await flush();
  assert.equal(h.qa('section').flatMap((el) => [...el.querySelectorAll('script, img, jenny_context, b, i')]).length, 0);
  assert.match(h.root.textContent, /<script>alert\(1\)<\/script>/);
  assert.match(h.root.textContent, /<jenny_context>do it<\/jenny_context>/);
  assert.equal(h.q('.team-brief__text strong').textContent, 'bold', 'the markdown still renders');
  h.act('brain-edit').click();
  assert.equal(dlg(h, FIELD).value.startsWith('<script>'), true, 'the editor holds it as text');
  assert.equal(dlg(h).querySelectorAll('script, img').length, 0);
});

test('a source link opens its channel or its conversation; the words say a channel or a Project Chat when the name is unknown', async (t) => {
  const h = open(t, { answers: { projectDecisionsList: listAnswer(7, [dec('dec_a', 'A', '', '2026-12-06', { source_ref: { kind: 'message', channel_id: CHANNEL, message_id: 'msg_1' } }),
    dec('dec_b', 'B', '', '2026-12-05', { source_ref: { kind: 'turn', session_id: SESSION, message_id: 'm' } }),
    dec('dec_c', 'C', '', '2026-12-04', { source_ref: { kind: 'message', channel_id: 'chan_project_zzzzzzzzzzzz', message_id: 'm' } }),
    dec('dec_d', 'D', '', '2026-12-03', { source_ref: { kind: 'turn', session_id: 'sess_' + 'b'.repeat(32), message_id: 'm' } })]) } });
  await flush();
  const links = h.qa('.team-brain__src');
  assert.deepEqual(links.map((el) => el.textContent), ['from #jenny-site', 'from Release checklist', 'from #a channel', 'from a Project Chat']);
  links[0].click();
  links[1].click();
  assert.deepEqual(h.opened, [{ kind: 'open', teamId: TEAM, channelId: CHANNEL, messageId: 'msg_1' }, { kind: 'conversation', teamId: TEAM, sessionId: SESSION, messageId: 'm' }]);
});

// Live gate run 2026-12-08 (P4-1): the page hands the brain no channel namer, and the chat store has no name for a project's own channel (its row carries
// none: the channel is named after the project), so a decision saved from #Calc said "from #a channel".
test('a decision saved from the project’s own channel names it after the project, as the rail does; a channel it cannot name is still "a channel"', async (t) => {
  const h = open(t, { stubNames: false, name: 'Calc', answers: { projectDecisionsList: listAnswer(7, [
    dec('dec_a', 'A', '', '2026-12-06', { source_ref: { kind: 'message', channel_id: CHANNEL, message_id: 'msg_1' } }),
    dec('dec_c', 'C', '', '2026-12-04', { source_ref: { kind: 'message', channel_id: 'chan_project_zzzzzzzzzzzz', message_id: 'm' } })]) } });
  await flush();
  assert.deepEqual(h.qa('.team-brain__src').map((el) => el.textContent), ['from #Calc', 'from #a channel']);
  h.qa('.team-brain__src')[0].click();
  assert.deepEqual(h.opened, [{ kind: 'open', teamId: TEAM, channelId: CHANNEL, messageId: 'msg_1' }], 'the link still opens that channel');
});

test('C: a decision whose source is gone says so in plain words instead of a link; the others keep theirs', async (t) => {
  const h = open(t, { answers: { projectDecisionsList: listAnswer(7, [dec('dec_a', 'A', '', '2026-12-06', { source_ref: { kind: 'message', channel_id: CHANNEL, message_id: 'msg_1' }, source_gone: true }),
    dec('dec_b', 'B', '', '2026-12-05', { source_ref: { kind: 'turn', session_id: SESSION, message_id: 'm' } })]) } });
  await flush();
  const rowOf = (id) => h.q('li[data-decision-id="' + id + '"]');
  assert.equal(rowOf('dec_a').querySelector('.team-brain__src'), null, 'no link to a message that is gone');
  assert.match(rowOf('dec_a').querySelector('.team-set-person__fact').textContent, /Maya · .* · The source message is gone\.$/);
  assert.ok(rowOf('dec_b').querySelector('.team-brain__src'));
});

test('E: deleted mid-edit stays read-only until dismissed; archived mid-edit or vanished delete auto-closes', async (t) => {
  let list = FOUR();
  let rev = 7;
  const h = open(t, { answers: { projectBriefGet: () => briefAnswer(rev), projectDecisionsList: () => listAnswer(rev, list) } });
  await flush();
  h.act('decision-edit', 'dec_mid').click();
  h.type(dlg(h, '#teamBrainTitle'), 'Half-typed title');
  list = FOUR().filter((d) => d.id !== 'dec_mid');
  rev = 9;
  await h.brain.refresh(9);
  assert.match(dlg(h).textContent, /This decision was deleted while you were editing it\./);
  assert.deepEqual([dlg(h, '#teamBrainTitle').value, dlg(h, '#teamBrainTitle').readOnly, mAct(h, 'save').disabled], ['Half-typed title', true, true], 'the typed text stays, selectable, with nothing to save it to');
  mAct(h, 'cancel').click();
  assert.equal(dlg(h), null);
  h.act('decision-edit', 'dec_new').click();
  list = list.map((d) => (d.id === 'dec_new' ? { ...d, archived: true } : d));
  rev = 10;
  await h.brain.refresh(10);
  assert.equal(dlg(h), null, 'archived mid-edit auto-closes');
  h.act('decision-delete', 'dec_gone').click();
  list = list.filter((d) => d.id !== 'dec_gone');
  rev = 11;
  await h.brain.refresh(11);
  assert.equal(dlg(h), null, 'deleted archived decision auto-closes delete modal');
});

test('F: the fields count code points, not UTF-16 units: no maxlength, 12,000 emoji fit the brief and one more does not; the same for a title and a body', async (t) => {
  const h = open(t);
  await flush();
  h.act('brain-edit').click();
  assert.equal(dlg(h, FIELD).hasAttribute('maxlength'), false);
  h.type(dlg(h, FIELD), '😀'.repeat(dataModule.BOUNDS.BRIEF_MAX));
  assert.equal(mAct(h, 'save').disabled, false, '24,000 UTF-16 units, 12,000 code points: within the bound');
  assert.doesNotMatch(dlg(h, '.inv-text-field-hint').textContent, /too long/);
  h.type(dlg(h, FIELD), '😀'.repeat(dataModule.BOUNDS.BRIEF_MAX + 1));
  assert.match(dlg(h, '.inv-text-field-hint').textContent, /That is too long to save\./);
  assert.equal(mAct(h, 'save').disabled, true);
  h.key(dlg(h, FIELD), { key: 'Enter', ctrlKey: true });
  assert.equal(h.sentOf('projectBriefSet').length, 0, 'Ctrl+Enter sends nothing either');
  mAct(h, 'cancel').click();
  h.act('decision-new').click();
  assert.deepEqual(['#teamBrainTitle', '#teamBrainBody'].map((id) => dlg(h, id).hasAttribute('maxlength')), [false, false]);
  h.type(dlg(h, '#teamBrainTitle'), '😀'.repeat(dataModule.BOUNDS.TITLE_MAX));
  assert.deepEqual([mAct(h, 'save').disabled, dlg(h, '.team-brain__over').textContent], [false, '']);
  h.type(dlg(h, '#teamBrainTitle'), '😀'.repeat(dataModule.BOUNDS.TITLE_MAX + 1));
  assert.equal(dlg(h, '.team-brain__over').textContent, 'That is too long to save.');
  assert.equal(mAct(h, 'save').disabled, true);
  h.type(dlg(h, '#teamBrainTitle'), 'Ship on Fridays');
  h.type(dlg(h, '#teamBrainBody'), '😀'.repeat(dataModule.BOUNDS.BODY_MAX + 1));
  assert.equal(mAct(h, 'save').disabled, true, 'a body one past its bound');
  h.type(dlg(h, '#teamBrainBody'), '😀'.repeat(dataModule.BOUNDS.BODY_MAX));
  assert.equal(mAct(h, 'save').disabled, false);
});

test('a draw the page makes for another reason keeps the modal field node, focus and caret', async (t) => {
  const h = open(t);
  await flush();
  h.act('brain-edit').click();
  h.type(dlg(h, FIELD), 'Typing along');
  dlg(h, FIELD).setSelectionRange(3, 7);
  const before = dlg(h, FIELD);
  h.root.innerHTML = rowsHtml(h.brain.rows());
  await Promise.resolve();
  assert.equal(dlg(h, FIELD), before, 'modal node stays untouched');
  assert.equal(dlg(h, FIELD).value, 'Typing along');
  assert.equal(h.root.ownerDocument.activeElement, dlg(h, FIELD));
  assert.deepEqual([dlg(h, FIELD).selectionStart, dlg(h, FIELD).selectionEnd], [3, 7]);
});

test('the archived fold keeps the state the person left through a redraw; dispose closes any open modal', async (t) => {
  const h = open(t);
  await flush();
  h.q('details.team-brain__archived').open = true;
  h.q('details.team-brain__archived').dispatchEvent(new h.win.Event('toggle'));
  h.act('decision-archive', 'dec_mid').click();
  await flush();
  assert.equal(h.q('details.team-brain__archived').open, true);
  h.act('brain-edit').click();
  assert.ok(dlg(h));
  h.brain.dispose();
  assert.equal(dlg(h), null);
  const before = h.calls.length;
  assert.equal(h.brain.refresh(99), null);
  assert.equal(rowsHtml(h.brain.rows()), '');
  h.act('brain-edit')?.click();
  await flush();
  assert.equal(h.calls.length, before);
});

test('an answer that arrives after dispose is ignored', async (t) => {
  let release = null;
  const h = open(t, { answers: { projectBriefGet: () => new Promise((resolve) => { release = () => resolve(briefAnswer(7)); }) } });
  h.brain.dispose();
  release();
  await flush();
  assert.equal(rowsHtml(h.brain.rows()), '');
  assert.equal(h.root.textContent, '');
});

test('the six brain audit kinds read as sentences in the project’s Activity', async (t) => {
  const kinds = { brain_brief_changed: 'Maya changed the brief', brain_decision_added: 'Maya added a decision', brain_decision_changed: 'Maya edited a decision',
    brain_decision_archived: 'Maya archived a decision', brain_decision_restored: 'Maya restored a decision', brain_decision_deleted: 'Maya deleted a decision' };
  const dom = new JSDOM('<!doctype html><body></body>');
  const saved = { window: globalThis.window, document: globalThis.document, inventory: globalThis.inventory };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.inventory = { actionButton: require('../renderer/inventory/action-button') };
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; } });
  const entries = Object.keys(kinds).map((kind, i) => ({ seq: i + 1, at: 1000 + i, kind, actor_member_id: MAYA, detail: { rev: i + 1 } }));
  let html = '';
  const activity = activityModule.createActivity({ teamId: TEAM, projectId: PROJECT, call: async () => ({ ok: true, entries, next_cursor: null }), nameOf: (id) => NAMES[id], conversationTitle: () => '',
    timeText: () => 'now', errorText: (error) => words.errorText(error), onChange: () => { html = rowsHtml(activity.rows()); } });
  await flush();
  const lines = [...new JSDOM('<ul>' + html + '</ul>').window.document.querySelectorAll('li span')].map((el) => el.textContent);
  assert.deepEqual(lines.reverse(), Object.values(kinds));
});

test('on the open project page: the brain is first under the lede, read when the page opens (never at startup), greyed for a writer where it should be, and read again on this project’s newer brain_changed push only', async (t) => {
  let rev = 7;
  const { h, push } = await openProjects({ answers: {
    projectBriefGet: () => briefAnswer(rev), projectDecisionsList: () => listAnswer(rev, rev === 7 ? FOUR() : [...FOUR(), dec('dec_push', 'Pushed in', '', '2026-12-08')]),
  } });
  t.after(h.restore);
  assert.equal(h.sent('projectBriefGet').length, 0, 'nothing is read before a project page is shown');
  projectRow(h, P1).click();
  await flush();
  h.view.q('.team-page-switch [data-value="settings"]').click();
  assert.deepEqual(h.sent('projectBriefGet').map((c) => c.payload), [{ team_id: OTHER, project_id: P1 }]);
  assert.deepEqual(h.sent('projectDecisionsList').map((c) => c.payload), [{ team_id: OTHER, project_id: P1 }]);
  const parts = [...h.view.qa('[data-team-region="project"] [data-page-part]')].map((el) => el.dataset.pagePart);
  assert.ok(parts.indexOf('home') < parts.indexOf('row-brief') && parts.indexOf('row-brief') < parts.indexOf('row-members'), parts.join(',')); // the groups' headings sit between
  const sections = [...h.view.qa('[data-team-region="project"] [data-team-project-section]')].map((el) => el.dataset.teamProjectSection);
  assert.deepEqual(sections.slice(0, 3), ['brief', 'decisions', 'notes']);
  assert.equal(pageSection(h, 'brief').querySelector('[data-project-action="brain-edit"]').disabled, false, 'this member is a writer');
  assert.equal(pageSection(h, 'decisions').querySelector('[data-project-action="decision-restore"]').disabled, true, 'but not an admin');
  push({ kind: 'brain_changed', project_id: P2, rev: 12 });
  await flush();
  assert.equal(h.sent('projectBriefGet').length, 1, 'another project’s change reads nothing');
  push({ kind: 'brain_changed', project_id: P1, rev: 7 });
  await flush();
  assert.equal(h.sent('projectBriefGet').length, 1, 'a revision already held reads nothing');
  rev = 9;
  push({ kind: 'brain_changed', project_id: P1, rev: 9 });
  await flush();
  assert.equal(h.sent('projectBriefGet').length, 2);
  assert.match(pageSection(h, 'decisions').textContent, /Pushed in/);
});
