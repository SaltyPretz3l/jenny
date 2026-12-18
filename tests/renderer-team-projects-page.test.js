'use strict';

// new-test-file: a shared project's page in the Team tab (row 123 slice 3-10, picks_3-10.md "Project page" and "Always
// allowed" with the brief's source corrections): every section by role, rename, members with the last-admin refusal,
// upload and download from the transfer push, delete with its confirm and the busy refusal, files_supported false,
// the stuck delete, the rules section with its forms at their bounds, and the activity sentences; typed fields kept
// and the scroll kept across pushes, every upload refusal's sentence. A new surface.

const test = require('node:test');
const assert = require('node:assert/strict');

const { P1, P2, P3, S1, S2, OTHER, DOT, MAYA, LENA, project, listAnswer, rule, request, rulesAnswer, members, openProjects, projectRow, pageSection, region, flush, memberTeam } = require('./helpers/team-project-renderer-host');
const words = require('../renderer/shell/renderer-settings-team-strings');

const sections = (h) => [...region(h).querySelectorAll('[data-team-project-section]')].map((el) => el.dataset.teamProjectSection);
const text = (el) => el.textContent.replace(/\s+/g, ' ').trim();
const act = (h, action, extra = '') => region(h).querySelector(`[data-project-action="${action}"]${extra}`);
async function openPage(id, options = {}) { // the page opens on Home (tests/renderer-team-project-home.test.js); these cases are Settings'
  const opened = await openProjects(options);
  projectRow(opened.h, id).click();
  await flush();
  region(opened.h).querySelector('.team-page-switch [data-value="settings"]')?.click();
  return opened;
}
function type(h, el, value) { el.value = value; el.dispatchEvent(new h.window.Event('input', { bubbles: true })); }
function choose(h, el, value) { el.value = value; el.dispatchEvent(new h.window.Event('change', { bubbles: true })); }
const MB = 1024 * 1024;

test('a writer\'s page: the header, the lede, Members read-only, Always allowed with the ask sentence; no activity, no delete', async (t) => {
  const { h } = await openPage(P1);
  t.after(h.restore);
  assert.equal(h.view.q('.team-head__name').textContent, 'jenny-site');
  assert.equal(h.view.q('.team-head__sub').textContent, 'Shared project · 3 members · you are a writer');
  assert.equal(region(h).querySelector('[data-project-action="rename"]'), null, 'only an admin renames');
  assert.match(text(region(h)), /What Jenny knows here, who works in jenny-site, and what Jenny may do here without asking\./);
  assert.deepEqual(sections(h), ['brief', 'members', 'rules', 'review', 'pulse', 'commands', 'leave']); // the brain's and the settings' reads have no answer here: each its heading and the reason
  assert.equal(region(h).querySelector('select[data-project-input="member-role"]'), null, 'roles are text for a writer');
  assert.equal(act(h, 'member-add'), null);
  assert.ok(act(h, 'leave'));
  assert.match(text(pageSection(h, 'rules')), /Project admins set these; you can ask for one from an approval\./);
  assert.match(text(pageSection(h, 'rules')), /edit_file\s*in docs only · set by Maya/);
  assert.equal(act(h, 'rule-remove'), null);
  // A switch's tooltip is its label's (the inventory switch puts it there, over the track too).
  for (const button of region(h).querySelectorAll('button:not([role="radio"])')) assert.ok(button.getAttribute('title') || (button.getAttribute('role') === 'switch' && button.closest('label[title]')), button.outerHTML.slice(0, 90));
});

test('an admin\'s page: rename, role selects (a read-only member capped), Add someone, Remove, Activity and Delete', async (t) => {
  const { h } = await openPage(P2);
  t.after(h.restore);
  assert.deepEqual(sections(h), ['brief', 'members', 'rules', 'review', 'pulse', 'commands', 'activity', 'leave', 'delete']);
  const lena = region(h).querySelector(`select[data-member-id="${LENA}"]`);
  assert.equal(lena.disabled, true, 'a read-only member stays a reader');
  assert.match(text(pageSection(h, 'members')), /read-only in the team, so Reader here/);
  assert.equal(region(h).querySelector(`select[data-member-id="${DOT}"]`), null, 'no select on your own row');
  choose(h, region(h).querySelector(`select[data-member-id="${MAYA}"]`), 'reader');
  await flush();
  assert.deepEqual(h.sent('projectSetMember').map((c) => c.payload), [{ team_id: OTHER, project_id: P2, member_id: MAYA, role: 'reader' }]);
  act(h, 'member-remove', `[data-member-id="${MAYA}"]`).click();
  await flush();
  assert.equal(h.sent('projectRemoveMember').length, 0, 'Remove asks first');
  assert.ok(act(h, 'member-remove', `[data-member-id="${MAYA}"]`), 'Remove button stays mounted in the row');
  h.modal('[data-step-modal-action="remove"]').click();
  await flush();
  assert.deepEqual(h.sent('projectRemoveMember').map((c) => c.payload), [{ team_id: OTHER, project_id: P2, member_id: MAYA }]);
  act(h, 'rename').click();
  const field = h.modal('#teamProjectRename');
  assert.equal(h.window.document.activeElement, field);
  assert.equal(h.view.q('.team-head__name').textContent, 'palette-tools', 'header stays untouched behind the modal');
  type(h, field, 'palette-tools 2');
  h.modal('[data-step-modal-action="save"]').click();
  await flush();
  assert.deepEqual(h.sent('projectRename').map((c) => c.payload), [{ team_id: OTHER, project_id: P2, name: 'palette-tools 2' }]);
});

test('H21.1: Remove and Leave this project ask first in a danger modal; Cancel and Escape put the focus back on the control and send nothing', async (t) => {
  const { h } = await openPage(P2, { answers: { projectLeave: { ok: true } } });
  t.after(h.restore);
  const doc = h.window.document;
  assert.equal(h.modal(), null, 'no modal at rest');
  act(h, 'member-remove', `[data-member-id="${MAYA}"]`).click();
  assert.equal(h.sent('projectRemoveMember').length, 0, 'asking sends nothing');
  assert.equal(pageSection(h, 'members').querySelector('.team-set-confirm'), null, 'no inline confirm');
  assert.ok(act(h, 'member-remove', `[data-member-id="${MAYA}"]`), 'Remove stays mounted');
  assert.ok(h.modal('[role="dialog"].inv-step-modal--danger'));
  assert.match(text(h.modal()), /Remove Maya from palette-tools\? .*no longer see/, 'the confirm names the person and the project');
  assert.equal(doc.activeElement, h.modal('[data-step-modal-action="cancel"]'), 'the focus goes to the modal’s Cancel');
  h.modal('[data-step-modal-action="cancel"]').click();
  assert.equal(h.modal(), null, 'Cancel closes it');
  assert.equal(doc.activeElement, act(h, 'member-remove', `[data-member-id="${MAYA}"]`), 'and the focus returns to Remove');
  act(h, 'member-remove', `[data-member-id="${MAYA}"]`).click();
  h.modal('[data-step-modal-action="cancel"]').dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(h.modal(), null, 'Escape closes it');
  act(h, 'leave').click();
  assert.equal(h.sent('projectLeave').length, 0, 'Leave asks first');
  assert.equal(pageSection(h, 'leave').querySelector('.team-set-confirm'), null);
  assert.match(text(h.modal()), /Leave palette-tools\?/);
  h.modal('[data-step-modal-action="cancel"]').click();
  assert.equal(h.modal(), null);
  assert.equal(doc.activeElement, act(h, 'leave'), 'the focus returns to Leave this project');
  assert.equal(h.sent('projectRemoveMember').length + h.sent('projectLeave').length, 0, 'nothing was sent');
  act(h, 'leave').click();
  h.modal('[data-step-modal-action="leave"]').click();
  await flush();
  assert.equal(h.sent('projectLeave').length, 1, 'Leave goes once confirmed');
});

test('Add someone offers the team members not in the project; Leave as the last admin shows the refusal', async (t) => {
  // Two admins are listed here, so Leave is offered (C20 greys it for the only admin); the host still refuses a race.
  const { h } = await openPage(P2, { answers: { projectMembers: members([[DOT, 'admin'], [MAYA, 'admin']]), projectLeave: { ok: false, error: { reason: 'team_project_last_admin' } } } });
  t.after(h.restore);
  const who = region(h).querySelector('#teamProjectAddWho');
  assert.deepEqual([...who.options].map((o) => o.textContent).sort(), ['Lena', 'Olive Owner']);
  choose(h, who, LENA);
  const roleSelect = region(h).querySelector('#teamProjectAddRole');
  assert.deepEqual([roleSelect.value, roleSelect.disabled], ['reader', true], 'a read-only member joins as a reader, never a writer');
  act(h, 'member-add').click();
  await flush();
  assert.deepEqual(h.sent('projectAddMember').map((c) => c.payload), [{ team_id: OTHER, project_id: P2, member_id: LENA, role: 'reader' }]);
  act(h, 'leave').click();
  h.modal('[data-step-modal-action="leave"]').click();
  await flush();
  assert.match(text(pageSection(h, 'leave')), /A project always has an admin\. Make someone else an admin first\./);
  assert.ok(region(h), 'the page stays');
});

test('delete: the confirm with the count, the call, and the busy refusal naming the running conversation', async (t) => {
  const { h, push } = await openPage(P2, { answers: { projectDelete: { ok: false, error: { reason: 'team_project_busy' } } },
    list: listAnswer({ projects: [project(P2, 'palette-tools', 'admin')], conversations: [{ session_id: S1, project_id: P2, title: 'Contrast checker' }, { session_id: S2, project_id: P2, title: 'Other' }] }) });
  t.after(h.restore);
  act(h, 'delete').click();
  assert.equal(pageSection(h, 'delete').querySelector('.team-set-confirm'), null);
  assert.match(text(h.modal()), /Delete palette-tools\? Its 2 conversations are deleted and its channel is archived for everyone\./);
  push({ kind: 'activity', session_id: S1, running: true, approvals: 0 });
  h.modal('[data-step-modal-action="delete"]').click();
  await flush();
  assert.deepEqual(h.sent('projectDelete').map((c) => c.payload), [{ team_id: OTHER, project_id: P2 }]);
  assert.match(text(h.modal()), /palette-tools cannot be deleted while a turn is running or an approval is waiting in it \(“Contrast checker” is running\)\. Try again when they have finished\./);
});

// Gate 2026-12-12 (row 231): the Leave or delete group named "Delete this project" twice, as a hidden heading and as the row's title.
test('the Leave or delete group names Delete this project once, like Leave this project', async (t) => {
  const { h } = await openPage(P2);
  t.after(h.restore);
  const named = (name, label) => text(pageSection(h, name)).split(label).length - 1;
  assert.equal(pageSection(h, 'delete').querySelectorAll('h4').length, 0);
  assert.equal(named('delete', 'Delete this project'), 1);
  assert.ok(act(h, 'delete'), 'the Delete button stays');
});

test('a refusal that says deleting marks the page and the row; nothing to rename while it is being deleted', async (t) => {
  const { h } = await openPage(P2, { answers: { projectRename: { ok: false, error: { reason: 'team_project_deleting' } } } });
  t.after(h.restore);
  act(h, 'rename').click();
  h.modal('[data-step-modal-action="save"]').click();
  await flush();
  assert.equal(h.modal(), null, 'rename modal closes once the project is marked deleting');
  assert.match(text(region(h)), /This project is being deleted\. Nothing in it can change; the delete finishes when the team’s host next starts\./);
  assert.match(projectRow(h, P2).getAttribute('aria-label'), /being deleted/);
  assert.equal(act(h, 'rename'), null, 'nothing to rename while it is being deleted');
});

test('always allowed, admin: a waiting request with Allow, Change and Decline (bounds at the edge and one past), Add a rule, Remove', async (t) => {
  const { h, push } = await openPage(P2, { answers: { projectRules: (p) => rulesAnswer({ project_id: p.project_id, open_request_count: 1, requests: [request()] }) } });
  t.after(h.restore);
  const rules = () => pageSection(h, 'rules');
  assert.match(text(rules()), /Lena asks\s*always allow edit_file · from “Blog post draft” ·/);
  assert.doesNotMatch(text(rules()), /Project admins set these/);
  act(h, 'rule-allow').click();
  await flush();
  act(h, 'rule-change').click();
  assert.equal(rules().querySelector('.team-set-confirm'), null);
  assert.ok(act(h, 'rule-change'), 'request row stays in place');
  choose(h, h.modal('#teamRuleWhere'), 'folder');
  type(h, h.modal('#teamRuleFolder'), 'p'.repeat(256));
  h.modal('[data-step-modal-action="change"]').click();
  await flush();
  assert.match(text(h.modal()), /Use a folder inside the project, like posts\/drafts, with no hidden folder or “\.\.”\./);
  for (const bad of ['../up', '.git/hooks', '/abs', 'a\\b', 'posts/', 'a/b/c/d/e/f/g/h/i', 'po\u202ests']) {
    type(h, h.modal('#teamRuleFolder'), bad);
    h.modal('[data-step-modal-action="change"]').click();
    await flush();
    assert.match(text(h.modal()), /Use a folder inside the project/, bad);
  }
  type(h, h.modal('#teamRuleFolder'), 'p'.repeat(255));
  choose(h, h.modal('#teamRuleTool'), 'write_file');
  h.modal('[data-step-modal-action="change"]').click();
  await flush();
  act(h, 'rule-decline').click();
  assert.match(text(h.modal()), /Tell Lena why\. They see this in the conversation where they asked\./);
  type(h, h.modal('#teamRuleReason'), 'r'.repeat(201));
  h.modal('[data-step-modal-action="decline"]').click();
  await flush();
  assert.match(text(h.modal()), /Write a reason of 1 to 200 characters\./);
  type(h, h.modal('#teamRuleReason'), 'zero\u200bwidth');
  h.modal('[data-step-modal-action="decline"]').click();
  await flush();
  assert.match(text(h.modal()), /Write a reason of 1 to 200 characters\./, 'a hidden character');
  type(h, h.modal('#teamRuleReason'), 'r'.repeat(200));
  h.modal('[data-step-modal-action="decline"]').click();
  await flush();
  assert.deepEqual(h.sent('projectRuleAnswer').map((c) => c.payload), [
    { team_id: OTHER, project_id: P2, request_seq: 4, outcome: 'allow' },
    { team_id: OTHER, project_id: P2, request_seq: 4, outcome: 'change', tool_name: 'write_file', folder: 'p'.repeat(255) },
    { team_id: OTHER, project_id: P2, request_seq: 4, outcome: 'decline', reason: 'r'.repeat(200) },
  ]);
  act(h, 'rule-add').click();
  assert.ok(act(h, 'rule-add'), 'Add a rule button stays in place');
  h.modal('[data-step-modal-action="add"]').click();
  await flush();
  act(h, 'rule-remove', '[data-rule-seq="1"]').click();
  await flush();
  assert.deepEqual(h.sent('projectRuleAdd').map((c) => c.payload), [{ team_id: OTHER, project_id: P2, tool_name: 'edit_file', folder: null }]);
  assert.deepEqual(h.sent('projectRuleRemove').map((c) => c.payload), [{ team_id: OTHER, project_id: P2, rule_seq: 1 }]);
  const reads = h.sent('projectRules').length;
  push({ kind: 'rules_changed', project_id: P2, revision: 9 });
  await flush();
  assert.equal(h.sent('projectRules').length, reads + 1, 'the push reads the list again');
  push({ kind: 'rules_changed', project_id: P1, revision: 9 });
  await flush();
  assert.equal(h.sent('projectRules').length, reads + 1, 'another project\'s push reads nothing here');
});

test('a losing answer to a request shows its sentence and leaves the request answerable', async (t) => {
  const { h } = await openPage(P2, { answers: { projectRules: rulesAnswer({ project_id: P2, requests: [request()] }), projectRuleAnswer: { ok: false, error: { reason: 'team_rule_request_not_found' } } } });
  t.after(h.restore);
  act(h, 'rule-allow').click();
  await flush();
  assert.equal(act(h, 'rule-allow').disabled, false);
  assert.match(text(pageSection(h, 'rules')), /That request is no longer waiting\./);
});

test('activity: one sentence per kind, newest first, 20 then Show all; the newest page is one call, older pages follow it', async (t) => {
  const entry = (seq, kind, over = {}) => ({ seq, at: Date.UTC(2026, 10, 12, 9, 0) + seq * 60_000, kind, project_id: P2, session_id: null, actor_member_id: MAYA, prompter_member_id: null,
    tool_name: null, decision: null, detail: null, ...over });
  const KINDS = [
    [entry(1, 'approval_decided', { session_id: S1, prompter_member_id: LENA, tool_name: 'edit_file', decision: 'approved' }), 'Maya allowed Lena’s turn to use edit_file in “Palette loader cleanup”'],
    [entry(2, 'approval_expired', { session_id: S2, actor_member_id: null, prompter_member_id: LENA, tool_name: 'edit_file' }), 'An approval in “Blog post draft” expired with nobody to answer'],
    [entry(3, 'files_uploaded', { detail: { files: 1032, bytes: 118 * MB, skipped: 0 } }), 'Maya uploaded 1,032 files (118 MB)'],
    [entry(4, 'files_copied_in', { actor_member_id: null, detail: { files: 2, bytes: 2048 } }), 'The host’s owner copied in 2 files (2 KB) on the host'],
    [entry(5, 'rule_requested', { session_id: S2, tool_name: 'edit_file', detail: { request_seq: 4 } }), 'Maya asked the admins to always allow edit_file, from “Blog post draft”'],
    [entry(6, 'rule_request_declined', { tool_name: 'edit_file', detail: { request_seq: 4 } }), 'Maya said no to always allowing edit_file'],
    [entry(7, 'file_reverted', { detail: { bytes: 12 } }), 'Maya put a file back to an earlier copy.'],
    [entry(8, 'file_edited_inline', { detail: { bytes: 12 } }), 'Maya edited a file in Files.'],
    [entry(9, 'conversation_resolved', { session_id: S1 }), 'Maya resolved “Palette loader cleanup”.'],
    [entry(10, 'conversation_reopened', { session_id: S2 }), 'Maya reopened “Blog post draft”.'],
    [entry(11, 'conversation_resolved', { session_id: null }), 'Maya resolved a chat.'],
  ];
  const all = Array.from({ length: 250 }, (_v, i) => entry(i + 1, 'rule_added', { tool_name: 'write_file', detail: { rule_seq: i + 1 } }));
  for (const [e] of KINDS) all[e.seq - 1] = e;
  // The host reads backwards: the newest page below before_seq, oldest first; next_cursor is the page's oldest seq (null: none older).
  const audit = (p) => { const below = all.filter((e) => e.seq < p.before_seq); const found = below.slice(-(p.limit || 100)); return { ok: true, entries: found, floor_seq: 1, next_cursor: below.length > found.length ? found[0].seq : null }; };
  const { h } = await openPage(P2, { answers: { projectAudit: audit } });
  t.after(h.restore);
  await flush();
  const lines = () => [...pageSection(h, 'activity').querySelectorAll('li span')].map((el) => el.textContent);
  assert.equal(lines().length, 20);
  assert.equal(lines()[0], 'Maya always allowed write_file in this project', 'the newest (250) first');
  assert.equal(h.sent('projectAudit').length, 1, 'the newest page is one call');
  assert.deepEqual(h.sent('projectAudit')[0].payload.before_seq, Number.MAX_SAFE_INTEGER);
  assert.equal(h.sent('projectAudit')[0].payload.after_seq, undefined);
  act(h, 'activity-more').click();
  for (let i = 0; i < 12; i += 1) await flush();
  assert.equal(lines().length, 100, 'everything read');
  assert.equal(h.sent('projectAudit').length, 1, 'Show all activity shows what is held: no call');
  act(h, 'activity-more').click();
  await flush();
  assert.deepEqual(h.sent('projectAudit').slice(1).map((c) => c.payload.before_seq), [151], 'the page before the oldest held');
  act(h, 'activity-more').click();
  await flush();
  const shown = lines();
  for (const [, sentence] of KINDS) assert.ok(shown.includes(sentence), sentence);
  for (const call of h.sent('projectAudit')) assert.ok(call.payload.limit >= 1 && call.payload.limit <= 100);
});

test('Show earlier activity lists each entry once, whatever overlap a host sends', async () => {
  const { createActivity } = require('../renderer/team/renderer-team-project-activity');
  const saved = globalThis.inventory;
  globalThis.inventory = { actionButton: require('../renderer/inventory/action-button') };
  try {
    const entry = (seq) => ({ seq, at: seq, kind: 'rule_added', project_id: P2, session_id: null, actor_member_id: MAYA, prompter_member_id: null, tool_name: 'write_file', decision: null, detail: { rule_seq: seq } });
    const all = Array.from({ length: 250 }, (_v, i) => entry(i + 1));
    // From the second click on, the host repeats the first and the last entry of every page it answers, and the
    // entry at before_seq itself.
    let overlap = false;
    const call = async (_method, p) => {
      const below = all.filter((e) => e.seq < p.before_seq);
      const found = below.slice(-(p.limit || 100));
      const repeated = found.concat(found.slice(0, 1), found.slice(-1), all.filter((e) => e.seq === p.before_seq));
      return { ok: true, entries: overlap ? repeated : found, floor_seq: 1, next_cursor: below.length > found.length ? found[0].seq : null };
    };
    const view = createActivity({ teamId: OTHER, projectId: P2, call, nameOf: () => 'Maya', conversationTitle: () => '', timeText: () => '', errorText: () => '', onChange() {} });
    const lines = () => [...view.html().matchAll(/<li>/g)].length;
    const settle = async () => { for (let i = 0; i < 4; i += 1) await flush(); };
    await settle();
    view.onClick({ dataset: { projectAction: 'activity-more' } });
    await settle();
    overlap = true;
    view.onClick({ dataset: { projectAction: 'activity-more' } });
    await settle();
    view.onClick({ dataset: { projectAction: 'activity-more' } });
    await settle();
    assert.equal(lines(), 250, 'one line for each of the 250 entries, none twice');
  } finally {
    if (saved === undefined) delete globalThis.inventory; else globalThis.inventory = saved;
  }
});

test('fix list M2: the rename field and the rule form keep their node and value through same-team pushes', async (t) => {
  const { h, push } = await openPage(P2);
  t.after(h.restore);
  act(h, 'rename').click();
  await Promise.resolve();
  const rename = h.modal('#teamProjectRename');
  assert.deepEqual([rename.selectionStart, rename.selectionEnd], [0, 13], 'rename selects current text');
  type(h, rename, 'palette-tools v2');
  rename.setSelectionRange(3, 7);
  push({ kind: 'projects', ...listAnswer({ projects: [project(P1, 'jenny-site', 'writer'), project(P2, 'palette-tools', 'admin', { root_revision: 2 })] }) });
  push({ kind: 'transfer', direction: 'download', project_id: P1, state: 'running', files_total: 3, files_done: 1, bytes_total: 10, bytes_done: 2 });
  await flush();
  assert.equal(h.modal('#teamProjectRename'), rename, 'the same node');
  assert.equal(rename.value, 'palette-tools v2');
  assert.deepEqual([rename.selectionStart, rename.selectionEnd], [3, 7]);
  h.modal('[data-step-modal-action="cancel"]').click();
  act(h, 'rule-add').focus();
  act(h, 'rule-add').click();
  assert.equal(h.window.document.activeElement, h.modal('#teamRuleTool'), 'the form\'s first field has the focus');
  choose(h, h.modal('#teamRuleWhere'), 'folder');
  const folder = h.modal('#teamRuleFolder');
  type(h, folder, 'posts/dra');
  push({ kind: 'rules_changed', project_id: P2, revision: 5 });
  push({ kind: 'projects', ...listAnswer() });
  for (let i = 0; i < 3; i += 1) await flush();
  assert.equal(h.modal('#teamRuleFolder'), folder);
  assert.equal(folder.value, 'posts/dra');
});

test('a projects push that leaves this project\'s row alone reads no members; one that changes it reads them again', async (t) => {
  const { h, push } = await openPage(P2);
  t.after(h.restore);
  const reads = h.sent('projectMembers').length;
  push({ kind: 'projects', ...listAnswer() });
  await flush();
  assert.equal(h.sent('projectMembers').length, reads);
  push({ kind: 'projects', ...listAnswer({ projects: [project(P1, 'jenny-site', 'writer'), project(P2, 'palette tools', 'admin')] }) });
  await flush();
  assert.equal(h.sent('projectMembers').length, reads + 1);
});

test('leave and removal close the page', async (t) => {
  const { h, push } = await openPage(P1, { answers: { projectLeave: { ok: true } } });
  t.after(h.restore);
  act(h, 'leave').click();
  h.modal('[data-step-modal-action="leave"]').click();
  await flush();
  await flush();
  assert.equal(region(h), null, 'a successful leave closes the page');
  projectRow(h, P2).click();
  await flush();
  push({ kind: 'projects', ...listAnswer({ projects: [project(P1, 'jenny-site', 'writer')] }) });
  await flush();
  await flush();
  assert.equal(region(h), null, 'removed from the project: the page closes');
});

test('the owner\'s delete of a project they are not in has no count, and the header is the name only', async (t) => {
  const owner = await openProjects({ team: memberTeam({ role: 'owner' }), answers: { projectUnjoined: { ok: true, projects: [{ project_id: P3, name: 'release-notes' }], truncated: false } } });
  t.after(owner.h.restore);
  projectRow(owner.h, P3).click();
  await flush();
  assert.equal(owner.h.view.q('.team-head__sub'), null, 'the header is the name only');
  region(owner.h).querySelector('[data-project-action="delete"]').focus();
  region(owner.h).querySelector('[data-project-action="delete"]').click();
  assert.ok(region(owner.h).querySelector('[data-project-action="delete"]'), 'Delete button stays mounted');
  assert.equal(region(owner.h).querySelector('.team-set-confirm'), null);
  const confirm = text(owner.h.modal());
  assert.match(confirm, /Delete release-notes\? Its conversations are deleted and its channel is archived for everyone\./);
  assert.doesNotMatch(confirm, /\d+ conversation/);
  assert.equal(owner.h.window.document.activeElement, owner.h.modal('[data-step-modal-action="cancel"]'), 'the confirm\'s Cancel has the focus');
});

test('C20: Leave is greyed with its reason for the only admin and not for anyone else', async (t) => {
  const only = await openPage(P2, { answers: { projectMembers: members([[DOT, 'admin'], [MAYA, 'writer']]) } });
  t.after(only.h.restore);
  const leave = act(only.h, 'leave');
  assert.deepEqual([leave.disabled, leave.title], [true, 'A project always has an admin.']);
  leave.dispatchEvent(new only.h.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.equal(only.h.modal(), null, 'no confirm opens');
  const shared = await openPage(P2, { answers: { projectMembers: members([[DOT, 'admin'], [MAYA, 'admin']]) } });
  t.after(shared.h.restore);
  assert.equal(act(shared.h, 'leave').disabled, false, 'a second admin: Leave as before');
});

test('C19: Remove takes effect at once and leaves "Rule removed." with Undo in the row\'s place; Undo sets the same rule again; the next change to the list drops it', async (t) => {
  let rules = [{ ...rule({ rule_seq: 1, tool_name: 'edit_file', folder: 'docs' }) }, { ...rule({ rule_seq: 2, tool_name: 'write_file', folder: null }) }];
  const { h, push } = await openPage(P2, { answers: { projectRules: () => rulesAnswer({ project_id: P2, rules }),
    projectRuleRemove: (p) => { rules = rules.filter((r) => r.rule_seq !== p.rule_seq); return { ok: true }; },
    projectRuleAdd: (p) => { rules = [...rules, rule({ rule_seq: 9, tool_name: p.tool_name, folder: p.folder })]; return { ok: true }; } } });
  t.after(h.restore);
  const list = () => [...pageSection(h, 'rules').querySelectorAll('.team-set-person')].map((el) => text(el));
  assert.equal(list().length, 2);
  act(h, 'rule-remove', '[data-rule-seq="1"]').click();
  await flush();
  assert.equal(h.sent('projectRuleRemove').length, 1, 'removed at once, nothing asked first');
  assert.match(list()[0], /^Rule removed\.\s?Undo$/, 'the row is replaced where it stood');
  assert.match(list()[1], /^write_file/);
  act(h, 'rule-undo').click();
  await flush();
  assert.deepEqual(h.sent('projectRuleAdd').map((c) => c.payload), [{ team_id: OTHER, project_id: P2, tool_name: 'edit_file', folder: 'docs' }], 'the same tool and folder');
  assert.equal(act(h, 'rule-undo'), null, 'Undo is spent');
  assert.equal(list().length, 2, 'the rule is back');
  act(h, 'rule-remove', '[data-rule-seq="2"]').click();
  await flush();
  assert.match(list()[0], /^Rule removed\.\s?Undo$/);
  rules = [...rules, rule({ rule_seq: 12, tool_name: 'edit_file', folder: 'posts' })];
  push({ kind: 'rules_changed', project_id: P2, revision: 12 });
  await flush();
  assert.equal(act(h, 'rule-undo'), null, 'another change to the list drops it');
});

const summary = (h) => [...region(h).querySelectorAll('.team-set-summary a')].map((a) => `${a.querySelector('span').textContent}: ${a.querySelector('b').textContent}`).join(' | ');
const strip = (h) => [...region(h).querySelectorAll('.team-group-tabs [role="radio"]')];
const shown = (h) => [...region(h).querySelectorAll('[data-team-group]')].filter((el) => !el.hidden).map((el) => el.dataset.teamGroup);
const inShown = (h) => [...region(h).querySelectorAll('[data-team-group]:not([hidden]) [data-team-project-section]')].map((el) => el.dataset.teamProjectSection);
const pick = (h, group) => region(h).querySelector(`.team-group-tabs [data-value="${group}"]`).click();
const heading = (h, name) => pageSection(h, name).querySelector('h4, h3');
const SETTINGS = { projectSettingsGet: { ok: true, settings: { project_id: P2, rev: 1, pulse: { enabled: false, events: [] }, review_mode: 'any_writer', protected_paths: [], approval_ttl_ms: 604800000, default_model: null, updated_by: null, updated_at: null } } }; // the summary waits for the review mode

test('groups: an admin\'s Settings has the new lede, the three-fact summary, a strip of six with What Jenny knows chosen, one group shown and no fold', async (t) => {
  const { h } = await openPage(P2, { answers: SETTINGS });
  t.after(h.restore);
  assert.match(text(region(h).querySelector('.team-page__lede')), /^What Jenny knows here, who works in palette-tools, and what Jenny may do here without asking\./);
  assert.equal(summary(h), 'Members: 3 · you are an admin | Approvals: Standard · 1 rule | Activity: Nothing yet');
  assert.deepEqual(strip(h).map((b) => [b.dataset.value, b.textContent.trim(), b.getAttribute('aria-checked')]), [['knows', 'What Jenny knows', 'true'], ['people', 'People', 'false'],
    ['approvals', 'Approvals', 'false'], ['workspace', 'Model, channel and files', 'false'], ['activity', 'Activity', 'false'], ['leave', 'Leave or delete', 'false']]);
  assert.deepEqual(shown(h), ['knows']);
  assert.equal(region(h).querySelector('details[data-team-fold]'), null);
});

test('groups: choosing Approvals shows its sections and hides the rest; Home and back, and a page built again for the project, keep it', async (t) => {
  const { h } = await openPage(P2);
  t.after(h.restore);
  pick(h, 'approvals');
  assert.deepEqual([shown(h), inShown(h)], [['approvals'], ['rules', 'review']]);
  assert.equal(text(region(h).querySelector('.team-group:not([hidden]) .team-group__who')), 'Admins change these');
  region(h).querySelector('.team-page-switch [data-value="home"]').click();
  assert.deepEqual(shown(h), [], 'Home shows no group');
  region(h).querySelector('.team-page-switch [data-value="settings"]').click();
  assert.deepEqual(shown(h), ['approvals']);
  projectRow(h, P1).click();
  await flush();
  region(h).querySelector('.team-page-switch [data-value="settings"]').click();
  assert.deepEqual(shown(h), ['knows'], 'another project has its own choice');
  projectRow(h, P2).click();
  await flush();
  assert.deepEqual(shown(h), ['approvals'], 'a fresh page for the project keeps its group');
});

test('groups: a waiting request puts its count and name on Approvals; a writer has five groups and no count', async (t) => {
  const asked = await openPage(P2, { answers: { projectRules: rulesAnswer({ project_id: P2, requests: [request()] }) } });
  t.after(asked.h.restore);
  const approvals = strip(asked.h).find((b) => b.dataset.value === 'approvals');
  assert.equal(approvals.querySelector('.inv-segmented-count').textContent, '1');
  assert.equal(approvals.getAttribute('aria-label'), 'Approvals, 1 request waits for you');
  asked.h.restore();
  const { h } = await openPage(P1);
  t.after(h.restore);
  assert.deepEqual(strip(h).map((b) => b.dataset.value), ['knows', 'people', 'approvals', 'workspace', 'leave']);
  assert.equal(strip(h).pop().textContent.trim(), 'Leave', 'a writer may not delete');
  assert.equal(region(h).querySelector('.inv-segmented-count'), null);
});

test('groups: a summary link shows its group and moves the focus to the section\'s heading, asking the host for nothing new', async (t) => {
  const { h } = await openPage(P2, { answers: SETTINGS });
  t.after(h.restore);
  const reads = ['projectRules', 'projectAudit', 'projectMembers'].map((m) => h.sent(m).length);
  for (const [jump, group, section] of [['rules', 'approvals', 'rules'], ['activity', 'activity', 'activity'], ['members', 'people', 'members']]) {
    region(h).querySelector(`[data-project-action="summary-jump"][data-jump="${jump}"]`).click();
    await flush();
    assert.deepEqual(shown(h), [group], jump);
    assert.equal(h.window.document.activeElement, heading(h, section), jump);
  }
  assert.deepEqual(['projectRules', 'projectAudit', 'projectMembers'].map((m) => h.sent(m).length), reads);
});

test('groups: Leave and Delete are rows of the last group; the only admin\'s Leave is greyed with its reason as help; the confirms open in a modal and give the focus back', async (t) => {
  const only = await openPage(P2, { answers: { projectMembers: members([[DOT, 'admin'], [MAYA, 'writer']]) } });
  t.after(only.h.restore);
  pick(only.h, 'leave');
  assert.deepEqual([shown(only.h), inShown(only.h)], [['leave'], ['leave', 'delete']]);
  const leaveRow = pageSection(only.h, 'leave').querySelector('.settings-field--row');
  assert.equal(act(only.h, 'leave').disabled, true);
  assert.match(leaveRow.querySelector('.settings-field-help').textContent, /^A project always has an admin\. Make someone else its admin first\./);
  const { h } = await openPage(P2, { answers: { projectMembers: members([[DOT, 'admin'], [MAYA, 'admin']]) } });
  t.after(h.restore);
  pick(h, 'leave');
  const doc = h.window.document;
  act(h, 'leave').click();
  assert.equal(doc.activeElement, h.modal('[data-step-modal-action="cancel"]'), 'the modal opens with Cancel focused');
  h.modal('[data-step-modal-action="cancel"]').click();
  assert.equal(doc.activeElement, act(h, 'leave'));
  act(h, 'leave').click();
  h.modal('[data-step-modal-action="cancel"]').dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(h.modal(), null, 'Escape closes it');
  assert.equal(doc.activeElement, act(h, 'leave'));
  act(h, 'delete').click();
  assert.equal(doc.activeElement, h.modal('[data-step-modal-action="cancel"]'));
  h.modal('[data-step-modal-action="cancel"]').click();
  assert.equal(doc.activeElement, act(h, 'delete'));
  act(h, 'delete').click();
  h.modal('[data-step-modal-action="cancel"]').dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(h.modal(), null, 'Escape closes the Delete confirm');
  assert.equal(doc.activeElement, act(h, 'delete'));
});

test('groups: a rule modal being typed in keeps its node and value when the strip goes to People and back', async (t) => {
  const { h } = await openPage(P2);
  t.after(h.restore);
  pick(h, 'approvals');
  act(h, 'rule-add').click();
  choose(h, h.modal('#teamRuleWhere'), 'folder');
  const folder = h.modal('#teamRuleFolder');
  type(h, folder, 'posts/dra');
  pick(h, 'people');
  pick(h, 'approvals');
  await flush();
  assert.equal(h.modal('#teamRuleFolder'), folder, 'the same node');
  assert.equal(folder.value, 'posts/dra');
});

test('groups: a project row whose role is owner reads as an admin for the strip and the shown group alike; a failed settings read keeps the summary, rules only', async (t) => {
  const owner = await openPage(P2, { list: listAnswer({ projects: [project(P2, 'palette-tools', 'owner')] }) });
  t.after(owner.h.restore);
  assert.equal(strip(owner.h).length, 6, 'Activity is offered');
  pick(owner.h, 'activity');
  assert.deepEqual([shown(owner.h), strip(owner.h).find((b) => b.getAttribute('aria-checked') === 'true').dataset.value], [['activity'], 'activity'], 'the strip and the page agree');
  const { h } = await openPage(P2, { answers: { projectSettingsGet: { ok: false, error: { reason: 'team_unavailable' } } } });
  t.after(h.restore);
  assert.equal(summary(h), 'Members: 3 · you are an admin | Approvals: 1 rule | Activity: Nothing yet');
});
