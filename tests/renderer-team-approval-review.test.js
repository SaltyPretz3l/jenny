'use strict';

// new-test-file: row 223 Phase 5 team approval dock. The dock's new states live in renderer-team-approval-review.js and are drawn through
// the box's card builder and the conversation's dock; no existing file covers them (the box file pins the approval card's exact fields).

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const box = require('../renderer/team/renderer-team-project-box');
const review = require('../renderer/team/renderer-team-approval-review');
const { P1, S1, OTHER, DOT, MAYA, LENA, message, approval, snapshot, members, flush } = require('./helpers/team-project-renderer-host');
const { mount, field } = require('./helpers/team-conversation-mount');

globalThis.inventory = { ...(globalThis.inventory || {}), actionButton: require('../renderer/inventory/action-button') };

const FILE = 'src/styles/tokens.css';
const NOTE = 'Can you check the token names match the design file?';
const ASKED_AT = '2026-12-07T15:03:00.000Z';
const KEPT_UNTIL = '2026-12-14T15:03:00.000Z';
const WAIT_GPU = 'Waiting for a team GPU that can run this chat. Nothing runs until you or a teammate press Resume.';

const live = (over = {}) => approval({ approval_id: 'appr_1', decision_revision: 'rev_1', stream_id: 'stream_1', call_id: 'call_1', tool_name: 'edit_file', summary: 'Edit ' + FILE,
  prompter_member_id: MAYA, ...over });
const parked = (over = {}) => ({ approval_id: 'appr_p1', decision_revision: 'parked_p1', stream_id: 'stream_1', call_id: 'call_p1', tool_name: 'edit_file', summary: 'Edit ' + FILE,
  prompter_member_id: MAYA, requested_reviewer: null, protected_path: null, state: 'parked', decision: null, parked_at: ASKED_AT, expires_at: KEPT_UNTIL, target_path: FILE, ...over });
const turn = [message('u1', 'user', 'Move the colours into tokens.css', { author: { kind: 'member', member_id: MAYA }, turn_id: 'turn_1' })];
// A live turn with approvals waiting, or (no `list`) a conversation whose turn ended with only a durable card.
const opened = (over = {}) => ({ ok: true, snapshot: snapshot({ messages: turn, active_turn: { stream_id: 'stream_1', turn_id: 'turn_1', user_message_id: 'u1', status: 'running' },
  pending_approvals: [live()], parked_approvals: [], review: null, ...over }) });
const durable = (list, over = {}) => opened({ active_turn: null, pending_approvals: [], parked_approvals: list, ...over });

const card = (m) => [...m.root.querySelectorAll('.approval-dock .approval-gap-row')].find((el) => !el.hidden);
const q = (m, selector) => card(m).querySelector(selector);
const text = (m, selector) => q(m, selector).textContent.replace(/\s+/g, ' ').trim();
const modal = (m, s) => { const el = m.window.document.querySelector('[data-step-modal]'); return s ? (el ? el.querySelector(s) : null) : el; };
const mtext = (m, s) => modal(m, s).textContent.replace(/\s+/g, ' ').trim();
const decisions = (m) => m.sent('conversationDecide');
const press = async (m, selector) => { m.settle(); q(m, selector).click(); await flush(); };
function type(m, el, value) { el.value = value; el.dispatchEvent(new m.window.Event('input', { bubbles: true })); }
const keydown = (m, el, key) => el.dispatchEvent(new m.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
const members3 = members([[DOT, 'writer'], [MAYA, 'writer'], [LENA, 'reader']]);

function fakeMenu(t) {
  const shown = [];
  const saved = globalThis.inventoryContextMenu;
  globalThis.inventoryContextMenu = { show: (opts) => { shown.push(opts); }, hide: () => {} };
  t.after(() => { if (saved === undefined) delete globalThis.inventoryContextMenu; else globalThis.inventoryContextMenu = saved; });
  return shown;
}

// The box's card builder alone (the caret needs a writer's card with rules on, which the conversation mounts only with a rules read).
function draw(entry, state = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const previous = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const holder = dom.window.document.createElement('div');
    holder.innerHTML = box.cardHtml(entry, { role: 'admin', planMode: false, paused: false, projectName: 'jenny-site', prompter: 'Maya', busy: false, note: '', me: DOT, review: null,
      nameOf: (id) => ({ [DOT]: 'Dot', [MAYA]: 'Maya' }[id] || id), ...state });
    return holder;
  } finally { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; }
}
const BASE = { approval_id: 'appr_1', call_id: 'call_1', tool_name: 'edit_file', summary: 'Edit ' + FILE, prompter_member_id: MAYA };

// ------------------------------------------------------------ Deny… and the guidance box (D1 A)

test('Deny… opens the guidance box in place of the buttons; Deny and tell Jenny waits for a note and sends it with the deny', async (t) => {
  const m = mount(t, { open: opened() });
  await flush();
  const deny = q(m, '.tool-deny-btn');
  assert.deepEqual([deny.textContent, deny.title], ['Deny…', 'Deny this change. You can tell Jenny what to do instead.']);
  deny.click();
  await flush();
  assert.equal(q(m, '.tool-approve-btn'), null, 'the card’s buttons give way to the box');
  const area = q(m, '.team-approval-guidance textarea');
  assert.equal(m.window.document.activeElement, area, 'the field has the keyboard');
  assert.equal(area.getAttribute('maxlength'), '800');
  assert.equal(text(m, '.team-approval-guidance .inv-text-field-label'), 'Tell Jenny what to do instead');
  assert.equal(text(m, '.team-approval-guidance .inv-text-field-hint'), 'Optional. Jenny reads it with your name and carries on. 0 of 800 characters.');
  const send = q(m, '[data-action="guidance-send"]');
  assert.deepEqual([send.textContent, send.disabled, Boolean(send.title)], ['Deny and tell Jenny', true, true], 'blank: greyed, with a reason');
  type(m, area, '   ');
  assert.equal(send.disabled, true, 'spaces are blank');
  type(m, area, '😀😀 Reuse the --accent tokens');
  assert.equal(send.disabled, false);
  assert.equal(text(m, '.team-approval-guidance .inv-text-field-hint'), 'Optional. Jenny reads it with your name and carries on. 28 of 800 characters.', 'code points, not code units');
  await press(m, '[data-action="guidance-send"]');
  assert.equal(decisions(m).length, 1);
  const sent = decisions(m)[0];
  assert.deepEqual([sent.stream_id, sent.approval_id, sent.decision_revision, sent.approved, sent.guidance, Object.hasOwn(sent, 'always')],
    ['stream_1', 'appr_1', 'rev_1', false, '😀😀 Reuse the --accent tokens', false]);
});

test('Deny without a note is the plain deny; Cancel and Escape give the buttons back and the keyboard to Deny…', async (t) => {
  const m = mount(t, { open: opened() });
  await flush();
  await press(m, '.tool-deny-btn');
  const area = q(m, '.team-approval-guidance textarea');
  type(m, area, 'Do it another way');
  const plain = q(m, '[data-action="guidance-plain"]');
  assert.equal(plain.textContent, 'Deny without a note');
  assert.equal(plain.disabled, false, 'a plain deny needs no text');
  q(m, '[data-action="guidance-cancel"]').click();
  await flush();
  assert.equal(q(m, '.team-approval-guidance'), null);
  assert.ok(q(m, '.tool-approve-btn[data-approval-scope="once"]'), 'Allow is back');
  assert.equal(m.window.document.activeElement, q(m, '.tool-deny-btn'), 'Cancel returns to Deny…');
  await press(m, '.tool-deny-btn');
  assert.equal(q(m, '.team-approval-guidance textarea').value, '', 'a cancelled note is gone');
  keydown(m, q(m, '.team-approval-guidance textarea'), 'Escape');
  await flush();
  assert.equal(q(m, '.team-approval-guidance'), null, 'Escape cancels');
  assert.equal(m.window.document.activeElement, q(m, '.tool-deny-btn'));
  await press(m, '.tool-deny-btn');
  await press(m, '[data-action="guidance-plain"]');
  const sent = decisions(m)[0];
  assert.deepEqual([sent.approved, Object.hasOwn(sent, 'guidance')], [false, false]);
});

test('a note being typed survives the card being drawn again, and the keyboard stays in it', async (t) => {
  const m = mount(t, { open: opened() });
  await flush();
  await press(m, '.tool-deny-btn');
  const area = q(m, '.team-approval-guidance textarea');
  area.focus();
  type(m, area, 'Keep the colours');
  m.conv.push({ kind: 'snapshot', snapshot: opened({ review: { mode: 'any_writer', sole_writer: false } }).snapshot });
  await flush();
  const again = q(m, '.team-approval-guidance textarea');
  assert.equal(again.value, 'Keep the colours');
  assert.equal(m.window.document.activeElement, again);
});

test('the card’s thread link reads Discuss in thread', async (t) => {
  const m = mount(t, { open: opened() });
  await flush();
  const link = q(m, '.team-plan-thread .team-thread-link');
  assert.deepEqual([link.textContent, link.title], ['Discuss in thread', 'Talk it over with your team beside the chat. Jenny does not read threads.']);
});

test('a reader keeps a plain, greyed Deny: there is no note to give', async (t) => {
  const m = mount(t, { role: 'reader', open: opened() });
  await flush();
  assert.deepEqual([q(m, '.tool-deny-btn').textContent, q(m, '.tool-deny-btn').disabled], ['Deny', true]);
});

// ------------------------------------------------------------ Ask a teammate: the form, the note and the tag (C12)

test('picking a teammate opens the ask form: a note, the tag, Ask {name}; only writers and admins are offered', async (t) => {
  const shown = fakeMenu(t);
  const m = mount(t, { answers: { projectMembers: members3, projectAskTeammate: { ok: true } }, open: opened() });
  await flush();
  q(m, '[data-conv-act="ask"]').click();
  await flush();
  assert.deepEqual(shown[0].items.map((i) => i.label), ['⁨Maya⁩'], 'Lena reads only');
  shown[0].items[0].action();
  await flush();
  assert.equal(m.sent('projectAskTeammate').length, 0, 'nothing is sent by the pick');
  assert.equal(review.askFormHtml({ approvalId: 'appr_1', name: 'Maya', note: '', tag: true, busy: false }), '', 'askFormHtml renders nothing inline');
  assert.ok(modal(m, '[role="dialog"][aria-modal="true"]') && m.window.document.body.contains(modal(m)));
  assert.equal(q(m, '.team-approval-ask'), null);
  assert.ok(q(m, '.team-conv-ask'), 'the Ask button stays mounted behind the modal');
  assert.equal(mtext(m, '.inv-step-modal-title'), 'Ask Maya to review');
  assert.equal(mtext(m, '.inv-step-modal-summary'), 'Ask Maya to review this change. They are told in the Team tab, with your note.');
  assert.equal(mtext(m, '.team-approval-ask .inv-text-field-label'), 'Note for Maya');
  assert.equal(mtext(m, '.team-approval-ask .inv-text-field-hint'), 'Optional. 0 of 200 characters.');
  assert.equal(mtext(m, '.team-approval-ask .inv-checkbox'), 'Show “Review requested from Maya” on this card');
  assert.equal(modal(m, '.team-approval-ask input[type="checkbox"]').checked, true);
  assert.equal(m.window.document.activeElement, modal(m, '.team-approval-ask input[type="text"]'));
  type(m, modal(m, '.team-approval-ask input[type="text"]'), NOTE);
  assert.equal(mtext(m, '.team-approval-ask .inv-text-field-hint'), 'Optional. ' + [...NOTE].length + ' of 200 characters.');
  assert.equal(mtext(m, '[data-step-modal-action="send"]'), 'Ask Maya');
  modal(m, '[data-step-modal-action="send"]').click();
  await flush();
  assert.deepEqual(m.sent('projectAskTeammate'), [{ team_id: OTHER, project_id: P1, session_id: S1, member_id: MAYA, approval_id: 'appr_1', note: NOTE, tag_approval: true }]);
  assert.match(m.text('.team-copied'), /Asked Maya/);
  assert.equal(modal(m), null, 'sent: the modal closes');
  assert.ok(q(m, '.team-conv-ask'));
});

test('the ask form sends no note when it is empty, carries an unticked tag, and Cancel sends nothing', async (t) => {
  const shown = fakeMenu(t);
  const m = mount(t, { answers: { projectMembers: members3, projectAskTeammate: { ok: false, error: { reason: 'team_reviewer_unavailable' } } }, open: opened() });
  await flush();
  const openForm = async () => { q(m, '[data-conv-act="ask"]').click(); await flush(); shown[shown.length - 1].items[0].action(); await flush(); };
  await openForm();
  const tick = modal(m, '.team-approval-ask input[type="checkbox"]');
  tick.click();
  assert.equal(tick.checked, false);
  keydown(m, modal(m, '.team-approval-ask input[type="text"]'), 'Enter');
  await flush();
  assert.deepEqual(m.sent('projectAskTeammate'), [{ team_id: OTHER, project_id: P1, session_id: S1, member_id: MAYA, approval_id: 'appr_1', tag_approval: false }]);
  assert.match(m.text('.team-copied'), /cannot answer approvals/, 'a refusal is said and the form stays');
  assert.match(mtext(m, '[role="status"]'), /cannot answer approvals/, 'refusal also renders inside the modal');
  modal(m, '[data-step-modal-action="cancel"]').click();
  await flush();
  assert.equal(modal(m), null);
  assert.equal(m.window.document.activeElement, q(m, '[data-conv-act="ask"]'));
  assert.equal(m.sent('projectAskTeammate').length, 1);
  await openForm();
  keydown(m, modal(m, '.team-approval-ask input[type="text"]'), 'Escape');
  assert.equal(modal(m), null, 'Escape cancels');
  await openForm();
  m.event('decision_changed', { stream_id: 'stream_1', approval_id: 'appr_1', approver_member_id: MAYA, approved: true });
  assert.equal(modal(m), null, 'resolved approval auto-closes the ask modal');
});

test('the card says who was asked, and tells the person asked', async (t) => {
  const asked = { member_id: LENA, by: DOT, at: ASKED_AT, note: NOTE };
  const m = mount(t, { open: opened({ pending_approvals: [live({ requested_reviewer: asked })] }) });
  await flush();
  assert.equal(text(m, '[data-review-fact="requested"]'), 'Review requested from Lena · “' + NOTE + '”');
  const bare = mount(t, { open: opened({ pending_approvals: [live({ requested_reviewer: { ...asked, note: '' } })] }) });
  await flush();
  assert.equal(text(bare, '[data-review-fact="requested"]'), 'Review requested from Lena');
  const you = mount(t, { open: opened({ pending_approvals: [live({ requested_reviewer: { member_id: DOT, by: MAYA, at: ASKED_AT, note: NOTE } })] }) });
  await flush();
  assert.equal(text(you, '[data-review-fact="requested"]'), 'Maya asked you to review this · “' + NOTE + '”');
});

// ------------------------------------------------------------ Second Eyes (C13) and protected paths (D3 A)

test('Second Eyes greys Allow on your own turn’s write, says why, and offers Ask a teammate to allow…', async (t) => {
  const mineAsked = live({ prompter_member_id: DOT });
  const m = mount(t, { open: opened({ pending_approvals: [mineAsked], review: { mode: 'second_eyes', sole_writer: false } }) });
  await flush();
  const why = 'Second Eyes is on in jenny-site: someone other than you must allow your turn’s changes.';
  const allow = q(m, '.tool-approve-btn[data-approval-scope="once"]');
  assert.deepEqual([allow.disabled, allow.title, allow.getAttribute('aria-describedby')], [true, why, 'review-lock-appr_1']);
  assert.equal(text(m, '[data-review-note="lock"]'), why);
  assert.equal(text(m, '.tool-approval-who'), 'Your turn asked. Another writer or an admin of jenny-site must allow it; you can still deny it.');
  assert.equal(q(m, '.tool-deny-btn').disabled, false, 'you can still deny it');
  assert.equal(text(m, '[data-conv-act="ask"]'), 'Ask a teammate to allow…');
  for (const same of [{ review: { mode: 'any_writer', sole_writer: false } }, { review: null }]) {
    const open = mount(t, { open: opened({ pending_approvals: [mineAsked], ...same }) });
    await flush();
    assert.equal(q(open, '.tool-approve-btn[data-approval-scope="once"]').disabled, false, JSON.stringify(same));
  }
  const theirs = mount(t, { open: opened({ pending_approvals: [live()], review: { mode: 'second_eyes', sole_writer: false } }) });
  await flush();
  assert.equal(q(theirs, '.tool-approve-btn[data-approval-scope="once"]').disabled, false, 'another member’s turn can be allowed');
  const run = mount(t, { open: opened({ pending_approvals: [live({ prompter_member_id: DOT, tool_name: 'run_command', summary: 'npm test' })], review: { mode: 'second_eyes', sole_writer: false } }) });
  await flush();
  assert.equal(q(run, '.tool-approve-btn[data-approval-scope="once"]').disabled, true, 'a command is a write');
  const read = mount(t, { open: opened({ pending_approvals: [live({ prompter_member_id: DOT, tool_name: 'web_search', summary: 'Search' })], review: { mode: 'second_eyes', sole_writer: false } }) });
  await flush();
  assert.equal(q(read, '.tool-approve-btn[data-approval-scope="once"]').disabled, false, 'a read is not');
});

test('Second Eyes with one writer says so, and nobody can be asked', async (t) => {
  const m = mount(t, { open: opened({ pending_approvals: [live({ prompter_member_id: DOT })], review: { mode: 'second_eyes', sole_writer: true } }) });
  await flush();
  const why = 'Second Eyes is on, but you are the only writer in this project. Add another writer, or let any writer allow changes (Changing files, in the project’s settings).';
  assert.equal(text(m, '[data-review-note="lock"]'), why);
  assert.equal(q(m, '.tool-approve-btn[data-approval-scope="once"]').title, why);
  assert.equal(text(m, '.tool-approval-who'), 'Your turn asked. Nobody else can allow it yet; you can still deny it.');
  const ask = q(m, '[data-conv-act="ask"]');
  assert.deepEqual([ask.disabled, ask.title], [true, 'Nobody else in jenny-site can allow changes.']);
});

test('the lock greys the Always caret with Allow', () => {
  const card = draw({ ...BASE, prompter_member_id: DOT }, { review: { mode: 'second_eyes', sole_writer: false } });
  const caret = card.querySelector('.tool-approve-caret');
  assert.deepEqual([caret.disabled, card.querySelector('.tool-approve-btn[data-approval-scope="once"]').disabled], [true, true]);
  assert.equal(review.lockOf({ ...BASE, prompter_member_id: DOT }, { mode: 'second_eyes', sole_writer: true }, DOT), 'single_writer');
});

test('a protected path is a fact line; the Always caret is greyed and any writer may still Allow', () => {
  const card = draw({ ...BASE, protected_path: 'config' });
  assert.equal(card.querySelector('[data-review-fact="protected"]').textContent, 'Protected path: config. No rule ever allows it; a person always decides.');
  const caret = card.querySelector('.tool-approve-caret');
  assert.deepEqual([caret.disabled, caret.title], [true, 'Protected paths are never always allowed.']);
  assert.equal(card.querySelector('.tool-approve-btn[data-approval-scope="once"]').disabled, false);
  assert.equal(draw(BASE).querySelector('.tool-approve-caret').disabled, false, 'an ordinary path keeps it');
});

test('row 223 Phase 6: a recent change by another chat is a fact with Open in Changes; another waiting card is a second fact', () => {
  const edited = { session_id: S1, title: 'Fix <b>tokens</b>', source: 'edit_file', prompter_member_id: MAYA, approver_member_id: DOT, rule: false, at: ASKED_AT };
  const card = draw({ ...BASE, collision: { path: FILE, edited, pending: { session_id: S1, title: 'Colour pass' } } });
  const fact = card.querySelector('[data-review-fact="collision"]');
  assert.match(fact.textContent, /^src\/styles\/tokens\.css was changed at .+ in Fix <b>tokens<\/b> \(Maya asked, you allowed\)\. Allowing this may undo that work\. Open in Changes$/);
  assert.equal(fact.querySelector('b'), null);
  const open = fact.querySelector('[data-project-action="changes-open"]');
  assert.deepEqual([open.dataset.changesPath, open.textContent], [FILE, 'Open in Changes']);
  assert.equal(card.querySelector('[data-review-fact="collision-pending"]').textContent, 'Also waiting for approval in Colour pass.');
  const ruled = draw({ ...BASE, collision: { path: FILE, edited: { ...edited, title: null, approver_member_id: null, rule: true }, pending: null } });
  assert.match(ruled.querySelector('[data-review-fact="collision"]').textContent, / in Files \(Maya asked, allowed by a project rule\)\./);
  const own = draw({ ...BASE, collision: { path: FILE, edited: { ...edited, source: 'inline_edit', prompter_member_id: DOT }, pending: null } });
  assert.match(own.querySelector('[data-review-fact="collision"]').textContent, /\(you edited it in Files\)/);
  assert.equal(draw({ ...BASE, collision: null }).querySelector('[data-review-fact^="collision"]'), null);
});

test('names and paths from the host stay inert text', async (t) => {
  const m = mount(t, { open: opened({ pending_approvals: [live({ protected_path: '<img src=x onerror=alert(1)>', requested_reviewer: { member_id: LENA, by: DOT, at: ASKED_AT, note: '<b>now</b>' } })] }) });
  await flush();
  assert.equal(card(m).querySelector('img, b'), null);
  assert.match(text(m, '[data-review-fact="protected"]'), /<img src=x onerror=alert\(1\)>/);
});

// ------------------------------------------------------------ the durable wait (C14, D2 A)

test('a card that waits durably joins the dock after the live ones: its head, its note, no Always, and Allow and Deny… answer by its revision', async (t) => {
  const m = mount(t, { open: opened({ parked_approvals: [parked()] }) });
  await flush();
  assert.equal(m.text('.tool-approval-count'), '1 of 2');
  m.q('[data-approval-dock-nav="next"]').click();
  assert.equal(text(m, '.tool-approval-prompt'), 'Waiting for a writer');
  assert.equal(card(m).getAttribute('data-tool-call-id'), 'appr_p1');
  assert.equal(text(m, '[data-review-note="waiting"]'), 'Waiting since ' + review.stamp('time', ASKED_AT) + '. Kept until ' + review.stamp('date', KEPT_UNTIL)
    + '; after that nothing runs. No team GPU is held while it waits.');
  assert.equal(text(m, '.tool-approval-who'), 'Maya’s turn asked. Anyone who can write in this project can answer, now or later, even after the host restarts.');
  assert.match(card(m).textContent, /Workspace files/);
  assert.doesNotMatch(card(m).textContent, /Review requested input/, 'the same policy words as the live card');
  assert.equal(q(m, '.tool-approve-caret'), null, 'no Always on a waiting card');
  assert.equal(q(m, '.tool-deny-btn').textContent, 'Deny…');
  await press(m, '.tool-approve-btn[data-approval-scope="once"]');
  const sent = decisions(m)[0];
  assert.deepEqual([sent.stream_id, sent.approval_id, sent.decision_revision, sent.approved, Object.hasOwn(sent, 'always')], ['stream_1', 'appr_p1', 'parked_p1', true, false]);
});

test('Allow on a waiting card the host holds for a GPU turns it into Allowed by you with Resume now; Resume sends the revision', async (t) => {
  const m = mount(t, { answers: { conversationDecide: { ok: true, state: 'ready_waiting_gpu' }, conversationResume: { ok: true } }, open: durable([parked()]) });
  await flush();
  await press(m, '.tool-approve-btn[data-approval-scope="once"]');
  assert.equal(text(m, '.tool-approval-prompt'), 'Allowed by you');
  assert.equal(text(m, '.team-approval-gpu p'), WAIT_GPU);
  const resume = q(m, '[data-action="resume"]');
  assert.deepEqual([resume.textContent, resume.title, resume.disabled], ['Resume now', 'Check for a team GPU now and carry on if one can run this chat', false]);
  assert.equal(q(m, '.team-conv-ask'), null);
  await press(m, '[data-action="resume"]');
  assert.deepEqual(m.sent('conversationResume'), [{ team_id: OTHER, project_id: P1, session_id: S1, approval_id: 'appr_p1', decision_revision: 'parked_p1' }]);
  assert.equal(card(m), undefined, 'resumed: the card goes');
});

test('an Allow the host already holds for a GPU shows from the snapshot; a refused Resume says why and keeps the card', async (t) => {
  const waiting = parked({ state: 'ready_waiting_gpu', decision: { verdict: 'allow', by: LENA, at: '2026-12-07T17:40:00.000Z' } });
  const m = mount(t, { answers: { conversationResume: { ok: false, error: { reason: 'team_approval_waiting_gpu' } } }, open: durable([waiting]) });
  await flush();
  assert.equal(text(m, '.tool-approval-prompt'), 'Allowed by Lena');
  assert.equal(text(m, '.tool-approval-who'), 'Asked ' + review.stamp('time', ASKED_AT) + ' by Maya’s turn · allowed ' + review.stamp('time', '2026-12-07T17:40:00.000Z') + ' by Lena. Kept until '
    + review.stamp('date', KEPT_UNTIL) + '.');
  await press(m, '[data-action="resume"]');
  assert.match(text(m, '.team-set-note'), /Press Resume now when one is online/);
  assert.ok(q(m, '[data-action="resume"]'));
  const reader = mount(t, { role: 'reader', open: durable([waiting]) });
  await flush();
  assert.equal(q(reader, '[data-action="resume"]').disabled, true);
});

test('Deny on a waiting card ends it and puts the guidance in an empty message box; a draft is never overwritten', async (t) => {
  const m = mount(t, { answers: { conversationDecide: { ok: true } }, open: durable([parked()]) });
  await flush();
  await press(m, '.tool-deny-btn');
  type(m, q(m, '.team-approval-guidance textarea'), 'Reuse the --accent tokens.');
  await press(m, '[data-action="guidance-send"]');
  assert.deepEqual([decisions(m)[0].approved, decisions(m)[0].decision_revision, decisions(m)[0].guidance], [false, 'parked_p1', 'Reuse the --accent tokens.']);
  assert.equal(card(m), undefined, 'the dock card goes');
  assert.equal(field(m).value, '@Jenny Reuse the --accent tokens.');
  assert.equal(m.text('[data-conv-box="below"]'), 'You denied it. Jenny’s turn has ended and no model was loaded. Your guidance is in the box: send it with Ask Jenny when you are ready.');

  const draft = mount(t, { answers: { conversationDecide: { ok: true } }, open: durable([parked()]) });
  await flush();
  type(draft, field(draft), 'half a thought');
  await press(draft, '.tool-deny-btn');
  type(draft, q(draft, '.team-approval-guidance textarea'), 'Another way');
  await press(draft, '[data-action="guidance-send"]');
  assert.equal(field(draft).value, 'half a thought');
  assert.doesNotMatch(draft.text('[data-conv-box="below"]'), /in the box/);

  const bare = mount(t, { answers: { conversationDecide: { ok: true } }, open: durable([parked()]) });
  await flush();
  await press(bare, '.tool-deny-btn');
  await press(bare, '[data-action="guidance-plain"]');
  assert.equal(field(bare).value, '', 'no guidance, nothing to put in the box');
});

test('the file changed while it waited: Allow is refused, the card says Not run and offers nothing; the next snapshot drops it', async (t) => {
  const m = mount(t, { answers: { conversationDecide: { ok: false, error: { reason: 'team_approval_target_changed' } } }, open: durable([parked()]) });
  await flush();
  await press(m, '.tool-approve-btn[data-approval-scope="once"]');
  assert.equal(text(m, '.tool-approval-prompt'), 'Not run: ' + FILE + ' changed while this approval waited');
  assert.equal(text(m, '[data-review-state="changed"]'), 'You allowed it at ' + review.stamp('time', new Date(m.now()).toISOString()) + ', but the file is no longer what Jenny read. Nothing was written and no GPU time was used. Ask Jenny again to work on the current file.');
  assert.deepEqual([q(m, '.tool-approve-btn'), q(m, '.tool-deny-btn'), q(m, '.team-conv-ask')], [null, null, null]);
  assert.ok(q(m, '.status-dot--error'));
  m.conv.push({ kind: 'snapshot', snapshot: durable([]).snapshot });
  await flush();
  assert.equal(card(m), undefined);
});

test('a busy card greys every new button too', async (t) => {
  let release;
  const m = mount(t, { answers: { conversationDecide: () => new Promise((resolve) => { release = resolve; }) }, open: opened() });
  await flush();
  await press(m, '.tool-deny-btn');
  type(m, q(m, '.team-approval-guidance textarea'), 'Another way');
  m.settle();
  q(m, '[data-action="guidance-send"]').click();
  await flush();
  for (const b of card(m).querySelectorAll('.team-approval-guidance button')) assert.equal(b.disabled, true, b.textContent);
  release({ ok: false, error: { reason: 'approval_not_viewing' } });
  await flush();
  assert.ok(q(m, '.team-set-note'), 'the lost answer’s sentence shows');
  assert.equal(q(m, '[data-action="guidance-send"]').disabled, false, 'free again');
});

test('an Allow the host refuses because no GPU can run the chat still shows as allowed, with its sentence and Resume now', async (t) => {
  const m = mount(t, { answers: { conversationDecide: { ok: false, error: { reason: 'team_approval_waiting_gpu' } } }, open: durable([parked()]) });
  await flush();
  await press(m, '.tool-approve-btn[data-approval-scope="once"]');
  assert.equal(text(m, '.tool-approval-prompt'), 'Allowed by you');
  assert.match(text(m, '.team-set-note'), /Press Resume now when one is online/);
  assert.ok(q(m, '[data-action="resume"]'));
});

test('Resume now and the ask form grey themselves while their call is out', async (t) => {
  const shown = fakeMenu(t);
  let release;
  const held = parked({ state: 'ready_waiting_gpu', decision: { verdict: 'allow', by: DOT, at: '2026-12-07T17:40:00.000Z' } });
  const m = mount(t, { answers: { conversationResume: () => new Promise((resolve) => { release = resolve; }) }, open: durable([held]) });
  await flush();
  await press(m, '[data-action="resume"]');
  assert.deepEqual([q(m, '[data-action="resume"]').disabled, q(m, '[data-action="resume"]').getAttribute('aria-busy')], [true, 'true']);
  release({ ok: false, error: { reason: 'approval_not_viewing' } });
  await flush();
  assert.equal(q(m, '[data-action="resume"]').disabled, false, 'free again, with the sentence');
  assert.ok(q(m, '.team-set-note'));

  let free;
  const asking = mount(t, { answers: { projectMembers: members3, projectAskTeammate: () => new Promise((resolve) => { free = resolve; }) }, open: opened() });
  await flush();
  q(asking, '[data-conv-act="ask"]').click();
  await flush();
  shown[shown.length - 1].items[0].action();
  await flush();
  modal(asking, '[data-step-modal-action="send"]').click();
  await flush();
  for (const b of modal(asking).querySelectorAll('button')) assert.equal(b.disabled, true, b.textContent);
  free({ ok: true });
  await flush();
  assert.equal(modal(asking), null);
});

test('an Allow kept for a GPU can still be withdrawn: Deny sends a plain deny of the waiting card and the card goes', async (t) => {
  const waiting = parked({ state: 'ready_waiting_gpu', decision: { verdict: 'allow', by: LENA, at: '2026-12-07T17:40:00.000Z' } });
  const m = mount(t, { answers: { conversationDecide: { ok: true, state: 'denied' } }, open: durable([waiting]) });
  await flush();
  const deny = q(m, '.team-approval-gpu [data-action="deny"]');
  assert.deepEqual([deny.textContent, deny.title, deny.disabled], ['Deny', 'Withdraw this Allow and end the turn. Nothing runs.', false]);
  await press(m, '.team-approval-gpu [data-action="deny"]');
  assert.deepEqual(decisions(m).map((d) => [d.approved, d.decision_revision, d.always, d.guidance]), [[false, 'parked_p1', undefined, undefined]]);
  assert.equal(card(m), undefined);
  const reader = mount(t, { role: 'reader', open: durable([waiting]) });
  await flush();
  assert.equal(q(reader, '.team-approval-gpu [data-action="deny"]').disabled, true);
});

test('approval caret menu anchors to the split button, opens above, and keeps bounded width', async (t) => {
  const shown = fakeMenu(t);
  const m = mount(t, { open: opened() });
  await flush();
  const caret = q(m, '.tool-approve-caret');
  assert.ok(caret, 'caret present on write_file card');
  caret.click();
  assert.equal(shown.length, 1);
  assert.equal(shown[0].anchorEl, caret.closest('.tool-approve-split'), 'leading edge aligns with Allow');
  assert.equal(shown[0].placement, 'above', 'opens upward above the action row');
  assert.equal(shown[0].className, 'team-approval-more-menu');
  assert.equal(shown[0].restoreFocusTo, caret);
});

// ------------------------------------------------------------ row 145 C5: the command card (design spec section 3.3)

const CMD_COPY = 'Isolated copy: it works on a throwaway copy of the project. Nothing it changes is kept.';
const CMD_NET = 'No internet. It stops by itself after 2 minutes.';
const CMD_EVERY = 'Commands ask every time. No rule can allow one.';
const SYNCED = 'Synced: it can change this project’s files. Each changed file can be undone from Changes.';
const command = (exec, over = {}) => live({ tool_name: 'run_command', summary: 'npm test', ...(exec === undefined ? {} : { exec }), ...over });
const exec = (over = {}) => ({ cwd: '', mode: 'copy', limit_seconds: 120, protected_paths: [], ...over });
const factList = (m) => [...card(m).querySelectorAll('.tool-approval-fact')].map((el) => el.textContent.trim());
const openCommand = async (t, entry, over = {}) => { const m = mount(t, { open: opened({ pending_approvals: [entry], ...over }) }); await flush(); return m; };
const EDIT_CARD_SNAPSHOT = '<div class="tool-approval-block" data-tool-call-id="call_1" data-call-id="call_1" data-approval-id="appr_1"><div class="tool-approval-head"><span class="status-dot status-dot--pending tool-approval-dot" aria-hidden="true"></span><div class="tool-approval-prompt">Allow edit_file?</div></div><pre class="tool-approval-command"><code>Edit src/styles/tokens.css</code></pre><ul class="tool-approval-facts"><li class="tool-approval-fact" data-approval-fact="scope">Workspace files</li><li class="tool-approval-fact" data-approval-fact="consequence">May change data in this scope.</li></ul><div class="tool-approval-actions"><span class="tool-approve-split"><button type="button" class="btn btn--primary btn--sm tool-approve-btn" data-action="approve" aria-label="Allow edit_file once" title="Allow this tool call" data-approval-scope="once" data-tool-call-id="call_1" data-call-id="call_1" data-approval-id="appr_1">Allow</button><button type="button" class="btn btn--primary btn--sm tool-approve-btn tool-approve-caret" data-action="more" aria-label="More ways to allow" aria-expanded="false" aria-haspopup="menu" title="More ways to allow" data-approval-id="appr_1" data-team-more="rule" data-team-more-label="Always allow edits in this project" data-team-more-note="Always allow saves a rule for edit_file in this project, for everyone’s turns. You can change it under Always allowed on the project’s page."><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 6.5 3.5 3.5 3.5-3.5"></path></svg></button></span><button type="button" class="btn btn--sm tool-deny-btn" data-action="deny-guidance" aria-label="Deny edit_file" title="Deny this change. You can tell Jenny what to do instead." data-tool-call-id="call_1" data-call-id="call_1" data-approval-id="appr_1">Deny…</button></div><p class="tool-approval-who" dir="auto">Maya’s turn asked. Anyone who can write in this project and is viewing this conversation can answer.</p></div>';

test('a command card asks Run this command? and keeps the command in its code line', async (t) => {
  const m = await openCommand(t, command(exec()));
  assert.equal(text(m, '.tool-approval-prompt'), 'Run this command?');
  assert.equal(text(m, '.tool-approval-command code'), 'npm test');
});

test('a command card in an Isolated copy project lists the mode, the limit and the always rule, and no fallback chip', async (t) => {
  const m = await openCommand(t, command(exec()));
  assert.deepEqual(factList(m), [CMD_COPY, CMD_NET, CMD_EVERY]);
  assert.equal(card(m).textContent.includes('Review requested input'), false);
  const bare = await openCommand(t, command(exec(), { policy_scope: '', policy_consequence: '', reason: '' }));
  assert.deepEqual(factList(bare), [CMD_COPY, CMD_NET, CMD_EVERY]);
  assert.equal(bare.root.textContent.includes('Review requested input'), false);
});

test('a Synced command card says it can change files, with and without protected paths, and cuts a long list at three', async (t) => {
  const none = await openCommand(t, command(exec({ mode: 'synced' })));
  assert.deepEqual(factList(none), [SYNCED, CMD_NET, CMD_EVERY]);
  const some = await openCommand(t, command(exec({ mode: 'synced', protected_paths: ['config', '.env'] })));
  assert.equal(factList(some)[0], SYNCED + ' Protected paths (config, .env) are left alone.');
  const three = await openCommand(t, command(exec({ mode: 'synced', protected_paths: ['a', 'b', 'c'] })));
  assert.equal(factList(three)[0], SYNCED + ' Protected paths (a, b, c) are left alone.');
  const many = await openCommand(t, command(exec({ mode: 'synced', protected_paths: ['a', 'b', 'c', 'd', 'e'] })));
  assert.equal(factList(many)[0], SYNCED + ' Protected paths (a, b, c and 2 more) are left alone.');
});

test('a command card names a subfolder, and stays silent for the top folder', async (t) => {
  const sub = await openCommand(t, command(exec({ cwd: 'tools/contrast' })));
  assert.deepEqual(factList(sub), ['Runs in tools/contrast', CMD_COPY, CMD_NET, CMD_EVERY]);
  for (const cwd of ['', '.']) {
    const top = await openCommand(t, command(exec({ cwd })));
    assert.deepEqual(factList(top), [CMD_COPY, CMD_NET, CMD_EVERY], JSON.stringify(cwd));
  }
});

test('a command card states the limit the host sends, in minutes or seconds', async (t) => {
  for (const [limit, said] of [[90, '90 seconds'], [60, '1 minute'], [300, '5 minutes'], [1, '1 second'], [undefined, '2 minutes'], [0, '2 minutes'], ['x', '2 minutes']]) {
    const m = await openCommand(t, command(exec({ limit_seconds: limit })));
    assert.equal(factList(m)[1], 'No internet. It stops by itself after ' + said + '.', String(limit));
  }
});

test('a command card without exec still says the limit and the always rule, and drops only the mode fact', async (t) => {
  const m = await openCommand(t, command());
  assert.deepEqual(factList(m), [CMD_NET, CMD_EVERY]);
  assert.equal(text(m, '.tool-approval-prompt'), 'Run this command?');
  assert.equal(m.root.textContent.includes('Review requested input'), false);
});

test('a command card has no caret and no always choice in any role, and keeps Deny…, Ask a teammate and Discuss in thread', async (t) => {
  for (const role of ['admin', 'writer']) {
    const m = mount(t, { role, open: opened({ pending_approvals: [command(exec())] }) });
    await flush();
    assert.equal(q(m, '.tool-approve-caret'), null, role);
    assert.equal(q(m, '.tool-approve-split'), null, role);
    assert.equal(card(m).querySelector('[data-team-more]'), null, role);
    assert.equal(text(m, '.tool-deny-btn'), 'Deny…', role);
    assert.ok(q(m, '[data-conv-act="ask"]'), role + ': Ask a teammate');
    assert.equal(text(m, '.team-plan-thread [data-project-action="thread-reply"]'), 'Discuss in thread', role);
  }
});

test('a command card’s Allow and Deny… keep their place and carry the command tooltips', async (t) => {
  const m = await openCommand(t, command(exec()));
  const buttons = [...card(m).querySelectorAll('.tool-approval-actions button')];
  assert.deepEqual(buttons.map((b) => b.textContent), ['Allow', 'Deny…']);
  assert.deepEqual(buttons.map((b) => b.title), ['Run this command once', 'Deny this command. You can tell Jenny what to do instead.']);
  assert.equal(buttons[0].disabled, false);
});

test('a reader’s command card keeps the reader reason on Allow and Deny…', async (t) => {
  const m = mount(t, { role: 'reader', open: opened({ pending_approvals: [command(exec())] }) });
  await flush();
  const why = 'Only members who can write in this project can answer.';
  for (const b of card(m).querySelectorAll('.tool-approval-actions button')) assert.deepEqual([b.disabled, b.title], [true, why], b.textContent);
});

test('Second Eyes on your own command greys Allow and says a command, while an edit keeps its changes sentence', async (t) => {
  const second = { review: { mode: 'second_eyes', sole_writer: false } };
  const run = await openCommand(t, command(exec(), { prompter_member_id: DOT }), second);
  const why = 'Second Eyes is on in jenny-site: someone other than you must allow a command your turn asks for.';
  const allow = q(run, '.tool-approve-btn[data-approval-scope="once"]');
  assert.deepEqual([allow.disabled, allow.title, allow.getAttribute('aria-describedby')], [true, why, 'review-lock-appr_1']);
  assert.equal(text(run, '[data-review-note="lock"]'), why);
  assert.equal(text(run, '.tool-approval-who'), 'Your turn asked. Another writer or an admin of jenny-site must allow it; you can still deny it.');
  assert.equal(q(run, '.tool-deny-btn').disabled, false);
  assert.equal(text(run, '[data-conv-act="ask"]'), 'Ask a teammate to allow…');
  const edit = await openCommand(t, live({ prompter_member_id: DOT }), second);
  assert.equal(text(edit, '[data-review-note="lock"]'), 'Second Eyes is on in jenny-site: someone other than you must allow your turn’s changes.');
  const sole = await openCommand(t, command(exec(), { prompter_member_id: DOT }), { review: { mode: 'second_eyes', sole_writer: true } });
  assert.equal(text(sole, '[data-review-note="lock"]'), 'Second Eyes is on, but you are the only writer in this project. Add another writer, or let any writer allow changes (Changing files, in the project’s settings).');
});

test('a command’s folder and protected paths are text: a hostile name makes no element', async (t) => {
  const hostile = '<img src=x onerror=1>';
  const m = await openCommand(t, command(exec({ cwd: hostile, mode: 'synced', protected_paths: [hostile, '<b>x</b>'] })));
  assert.equal(factList(m)[0], 'Runs in ' + hostile);
  assert.equal(factList(m)[1], SYNCED + ' Protected paths (' + hostile + ', <b>x</b>) are left alone.');
  assert.equal(card(m).querySelector('img, b'), null);
  assert.equal(m.root.querySelectorAll('.approval-dock img').length, 0);
});

test('a command card whose exec is malformed drops the mode fact and shows nothing raw', async (t) => {
  for (const bad of [null, 'copy', [], exec({ mode: 'weird' }), exec({ cwd: 5, protected_paths: 'x' })]) {
    const m = await openCommand(t, command(bad));
    const list = factList(m);
    assert.equal(list.at(-1), CMD_EVERY, JSON.stringify(bad));
    assert.equal(list.some((one) => /weird|\[object/.test(one)), false, JSON.stringify(bad));
  }
});

test('the edit_file card is byte for byte what it was before the command card', () => {
  const html = draw({ ...BASE, policy_scope: 'Workspace files', policy_consequence: 'May change data in this scope.', reason: '' }, { me: DOT, nameOf: (id) => ({ [DOT]: 'Dot', [MAYA]: 'Maya' }[id] || id) }).innerHTML;
  assert.equal(html, EDIT_CARD_SNAPSHOT);
});
