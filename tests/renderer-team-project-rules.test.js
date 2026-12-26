'use strict';

// new-test-file: the "Always allowed" section's rule that waits for an admin (row 222): a rule carried from before
// rules could answer a write says it is not in use, an admin's Confirm sets the same rule again (the host takes that
// as the confirmation), and a member who is no admin gets the words and no button. The page's own file
// (tests/renderer-team-projects-page.test.js) is at the line cap.

const test = require('node:test');
const assert = require('node:assert/strict');

const { P1, P2, OTHER, rule, request, rulesAnswer, openProjects, projectRow, pageSection, region, flush } = require('./helpers/team-project-renderer-host');

const text = (el) => el.textContent.replace(/\s+/g, ' ').trim();
const act = (h, action, extra = '') => region(h).querySelector(`[data-project-action="${action}"]${extra}`);
const rows = (h) => [...pageSection(h, 'rules').querySelectorAll('.team-set-person')];
async function openPage(id, options = {}) {
  const opened = await openProjects(options);
  projectRow(opened.h, id).click();
  await flush();
  region(opened.h).querySelector('.team-page-switch [data-value="settings"]')?.click(); // the page opens on Home
  return opened;
}

test('the section heading is an h4', async (t) => {
  const { h } = await openPage(P2);
  t.after(h.restore);
  assert.match(text(pageSection(h, 'rules').querySelector(':scope > h4')), /^Always allowed( |$)/);
  assert.equal(pageSection(h, 'rules').querySelector(':scope > h3'), null);
});

test('a rule that waits says so and offers Confirm to an admin; Confirm sets the same tool and folder again, once', async (t) => {
  let rules = [rule({ rule_seq: 1, tool_name: 'write_file', folder: 'docs', confirmed_at: null }), rule({ rule_seq: 2, tool_name: 'edit_file', folder: null, confirmed_at: 5 })];
  const { h } = await openPage(P2, { answers: { projectRules: () => rulesAnswer({ project_id: P2, rules }),
    projectRuleAdd: (p) => { rules = rules.map((r) => (r.tool_name === p.tool_name && (r.folder || null) === p.folder ? { ...r, confirmed_at: 9 } : r)); return { ok: true }; } } });
  t.after(h.restore);
  assert.match(text(rows(h)[0]), /^Adding or replacing files\s?in docs only · set by .+ · not in use until a project admin confirms it/);
  assert.doesNotMatch(text(rows(h)[1]), /not in use/);
  const confirm = act(h, 'rule-confirm', '[data-rule-seq="1"]');
  assert.equal(confirm.tagName, 'BUTTON');
  assert.equal(confirm.getAttribute('title'), 'Always allow write_file in docs only from now on');
  assert.equal(act(h, 'rule-confirm', '[data-rule-seq="2"]'), null, 'a rule in use has nothing to confirm');
  assert.ok(act(h, 'rule-remove', '[data-rule-seq="1"]'), 'it can be removed instead');
  confirm.click();
  await flush();
  assert.deepEqual(h.sent('projectRuleAdd').map((c) => c.payload), [{ team_id: OTHER, project_id: P2, tool_name: 'write_file', folder: 'docs' }]);
  assert.equal(act(h, 'rule-confirm'), null, 'confirmed: the button and the words go');
  assert.doesNotMatch(text(rows(h)[0]), /not in use/);
});

test('a member who is no admin reads that the rule waits and gets no button; a host that says nothing of it has rules in use', async (t) => {
  const { confirmed_at: _none, ...older } = rule({ rule_seq: 2, tool_name: 'edit_file', folder: null });
  const { h } = await openPage(P1, { answers: { // P1: the member is a writer there
    projectRules: rulesAnswer({ project_id: P1, rules: [rule({ rule_seq: 1, tool_name: 'write_file', folder: null, confirmed_at: null }), older] }) } });
  t.after(h.restore);
  assert.match(text(rows(h)[0]), /not in use until a project admin confirms it/);
  assert.doesNotMatch(text(rows(h)[1]), /not in use/);
  assert.equal(act(h, 'rule-confirm'), null);
  assert.equal(act(h, 'rule-remove'), null);
});

// Second Eyes (row 223 Phase 5): the host says `paused: 'second_eyes'`; the list is paused like it is for the file tools, with its own sentence and title.
const SECOND_EYES_SENTENCE = 'Paused while Second Eyes is on: every change Jenny makes needs a second person, whatever these rules say.';
const SECOND_EYES_TITLE = 'Paused while Second Eyes is on';

test('a list the host says is paused by Second Eyes says so, dims, and disables every button with the reason as its title', async (t) => {
  const { h } = await openPage(P2, { answers: { projectRules: rulesAnswer({ project_id: P2, paused: 'second_eyes', rules: [rule({ rule_seq: 1, tool_name: 'write_file', folder: 'docs', confirmed_at: 5 })], requests: [request({ request_seq: 4 })] }) } });
  t.after(h.restore);
  const section = pageSection(h, 'rules');
  assert.ok(text(section).includes(SECOND_EYES_SENTENCE));
  assert.equal(text(section).includes('project files are on'), false, 'not the file tools’ sentence');
  assert.equal(section.querySelector('.team-set-list').getAttribute('aria-disabled'), 'true');
  assert.ok(section.querySelector('.team-set-list--paused'));
  const buttons = [...section.querySelectorAll('button[data-project-action]'), ...pageSection(h, 'asks').querySelectorAll('button')];
  assert.ok(buttons.length >= 5, 'Allow, Change, Decline, Remove, Add a rule');
  for (const button of buttons) {
    assert.equal(button.disabled, true, button.outerHTML);
    assert.equal(button.getAttribute('title'), SECOND_EYES_TITLE, button.outerHTML);
  }
  act(h, 'rule-remove', '[data-rule-seq="1"]').click();
  await flush();
  assert.equal(h.sent('projectRuleRemove').length + h.sent('projectRuleAnswer').length + h.sent('projectRuleAdd').length, 0, 'a click calls nothing');
});

test('the file tools’ reason keeps its own sentence and title, and an unknown reason pauses nothing', async (t) => {
  const { h } = await openPage(P2, { answers: { projectRules: rulesAnswer({ project_id: P2, paused: 'file_tools', rules: [rule({ rule_seq: 1, confirmed_at: 5 })] }) } });
  t.after(h.restore);
  assert.ok(text(pageSection(h, 'rules')).includes('Paused while project files are on: every change Jenny makes asks a person'));
  assert.equal(act(h, 'rule-remove').getAttribute('title'), 'Paused while project files are on');
  const none = await openPage(P2, { answers: { projectRules: rulesAnswer({ project_id: P2, paused: null, rules: [rule({ rule_seq: 1, confirmed_at: 5 })] }) } });
  t.after(none.h.restore);
  assert.equal(text(pageSection(none.h, 'rules')).includes('Paused while'), false);
  assert.equal(act(none.h, 'rule-remove').disabled, false);
});

test('waiting() counts the open requests an admin must answer: 1 for an admin with one open request, 0 for a writer and before the read', async (t) => {
  const { createRules } = require('../renderer/team/renderer-team-project-rules');
  const answer = rulesAnswer({ project_id: P2, requests: [request({ request_seq: 4 }), request({ request_seq: 5, state: 'allowed' })] });
  const make = (admin) => createRules({ teamId: OTHER, projectId: P2, call: async () => answer, isAdmin: () => admin, nameOf: (id) => id, conversationTitle: () => '', timeText: () => 'now',
    errorText: () => '', onChange() {} });
  const admin = make(true);
  const writer = make(false);
  assert.deepEqual([admin.waitingHtml(), writer.waitingHtml()], ['', ''], 'nothing read yet');
  await flush();
  assert.deepEqual([admin, writer].map((part) => (part.waitingHtml().match(/<li/g) || []).length), [1, 0]);
  admin.dispose();
  writer.dispose();
});

test('the paused watch reads Second Eyes as paused, like the file tools, and not paused once a read says so', async () => {
  const { createPausedWatch } = require('../renderer/team/renderer-team-project-rules');
  let answer = { ok: true, paused: 'second_eyes' };
  let now = 0;
  let redraws = 0;
  const watch = createPausedWatch({ read: async () => answer, clock: () => now, live: () => true, redraw: () => { redraws += 1; } });
  assert.equal(watch.paused(), true, 'unread: paused (fail closed)');
  watch.check();
  await flush();
  assert.equal(watch.paused(), true);
  answer = { ok: true, paused: 'file_tools' };
  now += 60_000;
  watch.check();
  await flush();
  assert.equal(watch.paused(), true);
  answer = { ok: true };
  now += 60_000;
  watch.check();
  await flush();
  assert.equal(watch.paused(), false);
  assert.equal(redraws, 1, 'one redraw: paused to not paused');
});

test('C5: Add a rule, Change and Decline open in inv-step-modal, toggle Folder, submit on Enter, and auto-close when paused or request disappears', async (t) => {
  let paused = null;
  let requests = [request({ request_seq: 4 })];
  const { h, push } = await openPage(P2, { answers: { projectRules: () => rulesAnswer({ project_id: P2, paused, requests }), projectRuleAdd: { ok: true } } });
  t.after(h.restore);
  const sec = () => pageSection(h, 'rules');
  const choose = (el, v) => { el.value = v; el.dispatchEvent(new h.window.Event('change', { bubbles: true })); };
  const type = (el, v) => { el.value = v; el.dispatchEvent(new h.window.Event('input', { bubbles: true })); };

  // Add a rule: opens modal, keeps button mounted, toggles Folder, submits on Enter.
  act(h, 'rule-add').click();
  assert.ok(h.modal('[role="dialog"][aria-modal="true"]'));
  assert.equal(sec().querySelector('.team-set-confirm'), null);
  assert.ok(act(h, 'rule-add'), 'Add a rule button remains in place');
  assert.equal(h.modal('#teamRuleFolder'), null);
  choose(h.modal('#teamRuleWhere'), 'folder');
  const folder = h.modal('#teamRuleFolder');
  assert.ok(folder, 'Folder input appears inside modal');
  type(folder, 'docs/guides');
  folder.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await flush();
  assert.equal(h.modal(), null);
  assert.deepEqual(h.sent('projectRuleAdd').map((c) => c.payload), [{ team_id: OTHER, project_id: P2, tool_name: 'edit_file', folder: 'docs/guides' }]);

  // Change…: Cancel returns focus to Change… button; auto-closes when request disappears.
  act(h, 'rule-change', '[data-request-seq="4"]').click();
  assert.ok(h.modal('[role="dialog"]'));
  assert.ok(act(h, 'rule-change', '[data-request-seq="4"]'), 'request row stays in place');
  h.modal('[data-step-modal-action="cancel"]').click();
  assert.equal(h.modal(), null);
  assert.equal(h.window.document.activeElement, act(h, 'rule-change', '[data-request-seq="4"]'));
  act(h, 'rule-decline', '[data-request-seq="4"]').click();
  assert.ok(h.modal('[role="dialog"].inv-step-modal--danger'));
  assert.equal(h.window.document.activeElement, h.modal('#teamRuleReason'));
  requests = [];
  push({ kind: 'rule_requests', project_id: P2 });
  await flush();
  assert.equal(h.modal(), null, 'auto-closes when request_seq disappears');

  // Auto-closes when paused turns true.
  act(h, 'rule-add').click();
  assert.ok(h.modal('[role="dialog"]'));
  paused = 'second_eyes';
  push({ kind: 'rules_changed', project_id: P2, revision: 10 });
  await flush();
  assert.equal(h.modal(), null, 'auto-closes when paused turns true');

  // Project switch / dispose closes an open modal.
  paused = null;
  push({ kind: 'rules_changed', project_id: P2, revision: 11 });
  await flush();
  act(h, 'rule-add').click();
  assert.ok(h.modal('[role="dialog"]'));
  projectRow(h, P1).click();
  await flush();
  assert.equal(h.modal(), null, 'dispose closes open modal');
});
