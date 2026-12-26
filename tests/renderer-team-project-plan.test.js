'use strict';

// new-test-file: row 175 item 7 (plan mode in a team conversation): the plan module (renderer/team/renderer-team-project-plan.js),
// its row in the conversation and the Plan chip, end to end in jsdom; the sibling conversation suites are at their line caps.

const test = require('node:test');
const assert = require('node:assert/strict');

const { S1, OTHER, DOT, MAYA, LENA, message, snapshot, approval, flush } = require('./helpers/team-project-renderer-host');
const { mount, field } = require('./helpers/team-conversation-mount');
const ipc = require('../services/team/ipc-methods');
const msgRow = require('../renderer/team/renderer-team-message-row');
const { JSDOM } = require('jsdom');
const { createPlan } = require('../renderer/team/renderer-team-project-plan');

const IDS = { team_id: OTHER, session_id: S1 };
const DECIDE = { ...IDS, stream_id: 'stream_1', approval_id: 'appr_plan', decision_revision: 'rev_1', approved: true };
// Main's own check takes the plan fields (row 175 round 2b-2).
assert.ok(ipc.validatePayload('conversationPreferences', { ...IDS, plan_mode: true }).ok);
assert.ok(ipc.validatePayload('conversationDecide', { ...DECIDE, plan_decision: 'rejected', feedback: 'smaller' }).ok);

const T0 = Date.parse('2026-11-12T10:31:00.000Z');
const at = (s) => new Date(T0 + s * 1000).toISOString();
const ask = (id, content, turn, by = MAYA) => message(id, 'user', content, { author: { kind: 'member', member_id: by }, turn_id: turn, timestamp: at(0) });
const said = (id, content, turn) => message(id, 'assistant', content, { kind: undefined, turn_id: turn, timestamp: at(1) });
const STEPS = ['**Replace the hero line**: change `templates/home.html`', 'Run the build and count the characters'];
const planDoc = (over = {}) => ({ plan_id: 'plan_1', tool_call_id: 'call_plan', approval_id: 'appr_plan', title: 'Update the hero', summary: 'Two templates carry the old line.',
  steps: STEPS, verification: '`npm run build`', files_read: ['a.html', 'b.md'], state: 'pending', ...over });
const planMessage = (over = {}, turn = 'turn_1') => message('plan_1', 'assistant', 'Update the hero', { kind: 'plan_document', turn_id: turn, timestamp: at(2), plan_document: planDoc(over) });
const waiting = (over = {}) => approval({ approval_id: 'appr_plan', tool_name: 'exit_plan_mode', call_id: 'call_plan', stream_id: 'stream_1', prompter_member_id: MAYA, summary: 'Update the hero', ...over });
const running = { stream_id: 'stream_1', turn_id: 'turn_1', user_message_id: 'u1', status: 'running' };
const session = (over = {}) => ({ session_id: S1, title: 'Palette loader cleanup', revision: 'r1', plan_mode: true, file_tools: 'available', ...over });
const LENA_DRIVES = { member_id: LENA, expires_at: 2_000_000 };
// A plan waiting in the running turn.
const planned = (over = {}, sess = {}) => ({ ok: true, snapshot: snapshot({ session: session(sess),
  messages: [ask('u1', 'Plan the hero change', 'turn_1'), said('a1', 'Here is the plan.', 'turn_1'), planMessage()], active_turn: running, pending_approvals: [waiting()], ...over }) });
// A plan the host saved in `state`, nothing waiting.
const saved = (state, doc = {}, sess = {}, over = {}) => ({ ok: true, snapshot: snapshot({ session: session(sess),
  messages: [ask('u1', 'Plan the hero change', 'turn_1'), said('a1', 'Here is the plan.', 'turn_1'), planMessage({ state, ...doc })], ...over }) });
const text = (el) => el.textContent.replace(/\s+/g, ' ').trim();
const click = (m, el) => el.dispatchEvent(new m.window.MouseEvent('click', { bubbles: true, cancelable: true }));
const planRow = (m) => m.q('[data-conv-region="live"] .plan-document, [data-conv-region="log"] .plan-document');
const buttons = (m) => [...planRow(m).querySelectorAll('[data-plan-actions] button')].map(text);
const button = (m, action) => m.q(`[data-project-action="${action}"]`);
const chip = (m) => m.q('[id$="teamConvPlanChip"]');

test('plan row in the conversation: the read-only plan document and three decisions for a viewing writer', async (t) => {
  const m = mount(t, { open: planned() });
  await flush();
  const row = planRow(m);
  assert.ok(row, 'the plan document is in Jenny\'s row');
  assert.match(text(m.q('[data-conv-region="live"]')), /Waiting for a decision on the plan/, 'also for a member who opened the chat late');
  assert.equal(m.q('[data-conv-region="live"] .plan-document'), row, 'in her live row');
  assert.equal(text(row.closest('.team-msg').querySelector('.team-msg__text')), 'Here is the plan.', 'her words stay hers, not the plan title');
  assert.ok(row.closest('.team-msg__foot'), 'after her words');
  assert.equal(row.querySelector('[data-plan-title], [data-plan-step-text], [draggable], [role="button"]'), null, 'no title or step editing');
  assert.deepEqual(buttons(m), ['Keep planning', 'Looks good, not yet', 'Build it']);
  assert.ok(!/auto mode/i.test(text(row)));
  assert.equal(m.q('.tool-approval-block'), null, 'no generic approval card for the plan');
  assert.equal(m.q('[data-team-batch]'), null);
  assert.equal(text(row.querySelector('.tool-approval-who')), 'Maya’s turn made this plan. Anyone who can write in this project and is viewing this conversation can decide it.');
  assert.match(text(row), /Update the heroTwo templates carry the old line\./);
  assert.match(text(row), /Replace the hero lineChange templates\/home\.html/);
});

test('plan row: a reader sees the plan and no buttons, only that a writer decides it', async (t) => {
  const m = mount(t, { role: 'reader', open: planned() });
  await flush();
  assert.ok(planRow(m));
  assert.equal(planRow(m).querySelector('button'), null);
  assert.equal(text(planRow(m).querySelector('.tool-approval-who')), 'Maya’s turn made this plan. A writer in this project decides it.');
});

test('plan row: a writer keeps the buttons and the box whoever held the old seat; no driver sentence, no Take over (row 223 C4)', async (t) => {
  const m = mount(t, { open: planned({ control: LENA_DRIVES }) });
  await flush();
  assert.deepEqual(buttons(m), ['Keep planning', 'Looks good, not yet', 'Build it']);
  assert.equal(text(m.q('[data-conv-box="locked"]')), '');
  assert.equal(m.q('[data-conv-box="composer"]').hidden, false);
  assert.equal(m.q('[data-project-action="takeover"]'), null);
});

test('plan row: host text is escaped; a plan the host sent no plan_document for stands as the approval\'s own summary', async (t) => {
  const hostile = '<img src=x onerror=alert(1)>';
  const m = mount(t, { open: planned({ messages: [ask('u1', 'Plan', 'turn_1'), said('a1', 'Here', 'turn_1'),
    planMessage({ title: hostile, summary: hostile, steps: [hostile, '`' + hostile + '`'], notes: hostile, verification: hostile, files_read: [hostile] })] }) });
  await flush();
  assert.equal(planRow(m).querySelector('img'), null);
  assert.ok(planRow(m).innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'));
  const bare = mount(t, { open: planned({ messages: [ask('u1', 'Plan', 'turn_1'), said('a1', 'Here', 'turn_1')] }) });
  await flush();
  assert.match(text(planRow(bare)), /Update the hero/);
  assert.deepEqual(buttons(bare), ['Keep planning', 'Looks good, not yet', 'Build it'], 'still decidable');
});

test('decisions: Build it, Looks good not yet and Keep planning (with its feedback) go through conversationDecide with a plan_decision', async (t) => {
  const answers = { conversationDecide: { ok: true } };
  const build = mount(t, { open: planned(), answers });
  await flush();
  click(build, button(build, 'plan-build'));
  await flush();
  assert.deepEqual(build.sent('conversationDecide'), [{ ...DECIDE, plan_decision: 'approved' }]);
  assert.equal(planRow(build), null, 'decided here: the waiting plan is gone');
  assert.match(text(build.q('.plan-document-receipt')), /Approved by Dot · .+/, 'the receipt names who and when');

  const accept = mount(t, { open: planned(), answers });
  await flush();
  click(accept, button(accept, 'plan-accept'));
  await flush();
  assert.deepEqual(accept.sent('conversationDecide'), [{ ...DECIDE, plan_decision: 'accepted' }]);
  assert.match(text(accept.q('.plan-document-receipt')), /Accepted by Dot · .+ · not built/);

  const keep = mount(t, { open: planned(), answers });
  await flush();
  click(keep, button(keep, 'plan-keep'));
  const feedback = keep.q('[id$="teamPlanFeedback"]');
  assert.ok(feedback && keep.root.ownerDocument.activeElement === feedback, 'a small field, focused');
  assert.equal(feedback.maxLength, 800);
  assert.equal(keep.sent('conversationDecide').length, 0, 'asking for feedback decides nothing');
  feedback.value = 'Also cover the 404 page. ' + 'x'.repeat(900);
  click(keep, button(keep, 'plan-send'));
  await flush();
  const [sent] = keep.sent('conversationDecide');
  assert.deepEqual([sent.plan_decision, sent.approved, sent.feedback.length, sent.feedback.slice(0, 25)], ['rejected', true, 800, 'Also cover the 404 page. ']);
});

test('decisions: a refusal says why and keeps the plan waiting; the buttons are held while the call is out', async (t) => {
  let release;
  const m = mount(t, { open: planned(), answers: { conversationDecide: () => new Promise((resolve) => { release = resolve; }) } });
  await flush();
  click(m, button(m, 'plan-build'));
  assert.deepEqual([...planRow(m).querySelectorAll('[data-plan-actions] button')].map((b) => b.disabled), [true, true, true]);
  release({ ok: false, error: { code: 'CMP-TEAM-0001', reason: 'stale_decision' } });
  await flush();
  assert.ok(planRow(m), 'still waiting');
  assert.ok(planRow(m).querySelector('.team-set-note'), 'the sentence');
  assert.ok([...planRow(m).querySelectorAll('[data-plan-actions] button')].every((b) => !b.disabled));
});

test('the Plan chip: beside Tools; a writer turns it on by click and off by Shift+Tab; the hint and the field say so; the host\'s answer decides', async (t) => {
  const m = mount(t, { open: saved('accepted', {}, { plan_mode: false }) });
  await flush();
  const left = [...m.q('[data-conv-box="left"]').children].map((el) => [...el.classList].find((c) => /^team-conv-ctl--/.test(c)) || '').filter(Boolean);
  assert.deepEqual(left, ['team-conv-ctl--tools', 'team-conv-ctl--plan', 'team-conv-ctl--board']); // row 223 Phase 7: the Board chip after Plan; the model leads the right group (C4)
  assert.deepEqual([chip(m).getAttribute('aria-pressed'), chip(m).hasAttribute('aria-disabled'), text(chip(m))], ['false', false, 'Plan']);
  assert.equal(field(m).placeholder, 'Message “Palette loader cleanup”');
  click(m, chip(m));
  await flush();
  assert.deepEqual(m.sent('conversationPreferences'), [{ ...IDS, plan_mode: true }]);
  assert.equal(chip(m).getAttribute('aria-pressed'), 'true');
  assert.equal(text(m.q('.team-composer__foot-rule')), 'Plan mode · nothing changes until a plan is accepted');
  assert.equal(field(m).placeholder, 'Ask Jenny for a plan');
  const tab = new m.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
  field(m).dispatchEvent(tab);
  await flush();
  assert.equal(tab.defaultPrevented, true);
  assert.deepEqual(m.sent('conversationPreferences').map((p) => p.plan_mode), [true, false]);
  assert.equal(chip(m).getAttribute('aria-pressed'), 'false');
});

test('the Plan chip: greyed, never hidden, with its reason: a reader, a turn running, a plan waiting; never for a driver', async (t) => {
  const reasons = async (opts, open) => { const m = mount(t, { ...opts, open }); await flush(); return { m, title: chip(m).title, off: chip(m).getAttribute('aria-disabled') }; };
  const reader = await reasons({ role: 'reader' }, saved('accepted'));
  assert.deepEqual([reader.off, reader.title.endsWith('Only writers and admins can change plan mode.')], ['true', true]);
  const other = await reasons({}, saved('accepted', {}, {}, { control: LENA_DRIVES }));
  assert.deepEqual([other.off === 'true', other.title.includes('driving')], [false, false], 'the old seat greys nothing');
  const going = await reasons({}, { ok: true, snapshot: snapshot({ session: session(), active_turn: running }) });
  assert.ok(going.title.endsWith('Changes apply from the next turn.'));
  const plan = await reasons({}, planned());
  assert.ok(plan.title.endsWith('A plan is waiting for a decision. Decide it first.'));
  click(plan.m, chip(plan.m));
  assert.equal(plan.m.sent('conversationPreferences').length, 0, 'a greyed chip changes nothing');
  assert.ok(plan.m.q('[data-conv-box="left"] [id$="teamConvPlanChip"]'), 'in the box');
  assert.ok(other.m.q('[data-conv-box="left"] [id$="teamConvPlanChip"]'), 'in the box too');
});

test('an accepted plan folds into the local receipt with who and when, and keeps Build it while plan mode is on', async (t) => {
  const m = mount(t, { open: saved('accepted', { decided_by: MAYA, decided_at: at(60) }, {}, { control: { member_id: DOT, expires_at: 2_000_000 } }) });
  await flush();
  const receipt = m.q('.plan-document-receipt');
  assert.equal(text(receipt.querySelector('.plan-document-receipt__state')), `Accepted by Maya · ${msgRow.timeText(at(60))} · not built`);
  assert.equal(receipt.getAttribute('data-plan-state'), 'accepted');
  assert.equal(m.q('.plan-document'), null, 'no decisions on a decided plan');
  assert.ok(button(m, 'plan-build-accepted'), 'Build it kept');
  assert.equal(m.q('.team-plan-act .tool-approval-who'), null, 'the driver builds as themselves');
  const reader = mount(t, { role: 'reader', open: saved('accepted') });
  await flush();
  assert.equal(button(reader, 'plan-build-accepted'), null);
  const off = mount(t, { open: saved('accepted', {}, { plan_mode: false }) });
  await flush();
  assert.equal(button(off, 'plan-build-accepted'), null, 'plan mode already off: built');
});

test('a plan restored without its decider takes who and when from the conversation receipts', async (t) => {
  const receipt = { seq: 7, session_id: S1, outcome: 'approved', tool_name: 'exit_plan_mode', approver_member_id: MAYA, prompter_member_id: DOT,
    decided_at: at(60), approval_id: 'appr_plan', call_id: 'call_plan' };
  const m = mount(t, { open: saved('accepted', {}, {}, { receipts: [receipt] }) });
  await flush();
  assert.equal(text(m.q('.plan-document-receipt__state')), `Accepted by Maya · ${msgRow.timeText(at(60))} · not built`);
  const other = mount(t, { open: saved('accepted', {}, {}, { receipts: [{ ...receipt, approval_id: 'appr_other', call_id: 'call_other' }] }) });
  await flush();
  assert.equal(text(other.q('.plan-document-receipt__state')), 'Accepted · not built', 'the receipt of another plan is not borrowed');
  const tool = mount(t, { open: saved('accepted', {}, {}, { receipts: [{ ...receipt, tool_name: 'write_file' }] }) });
  await flush();
  assert.equal(text(tool.q('.plan-document-receipt__state')), 'Accepted · not built', 'only the receipt of the plan tool counts');
  const reused = { ...receipt, seq: 9, approver_member_id: LENA, approval_id: 'appr_later', decided_at: at(90) };
  const both = mount(t, { open: saved('accepted', {}, {}, { receipts: [receipt, reused] }) });
  await flush();
  assert.equal(text(both.q('.plan-document-receipt__state')), `Accepted by Maya · ${msgRow.timeText(at(60))} · not built`,
    'a later plan reusing the call id does not take over: the approval id decides');
});

test('a built plan reads "Approved by"; its receipt keeps no Build it', async (t) => {
  const m = mount(t, { open: saved('approved', { decided_by: DOT, decided_at: at(120) }, { plan_mode: false }) });
  await flush();
  assert.equal(text(m.q('.plan-document-receipt__state')), `Approved by Dot · ${msgRow.timeText(at(120))}`);
  assert.equal(button(m, 'plan-build-accepted'), null);
});

test('Build it on an accepted plan by any writer: plan mode off, then the turn as that writer; no seat to take (row 223 C4)', async (t) => {
  const answers = { conversationPreferences: { ok: true }, conversationSend: { ok: true } };
  const m = mount(t, { open: saved('accepted', {}, {}, { control: LENA_DRIVES }), answers });
  await flush();
  assert.equal(m.q('.team-plan-act .tool-approval-who'), null, 'no driver words');
  click(m, button(m, 'plan-build-accepted'));
  await flush();
  assert.deepEqual(m.calls.map((c) => c.method).filter((x) => /^conversation(Control|Preferences|Send)$/.test(x)), ['conversationPreferences', 'conversationSend']);
  assert.deepEqual(m.sent('conversationPreferences'), [{ ...IDS, plan_mode: false }]);
  assert.deepEqual(m.sent('conversationSend'), [{ ...IDS, prompt: 'Build the accepted plan.' }]);
  assert.equal(chip(m).getAttribute('aria-pressed'), 'false');
});

test('Build it stops where the host refuses plan mode off: no turn', async (t) => {
  const refused = { ok: false, error: { code: 'CMP-TEAM-0001', reason: 'busy' } };
  const m = mount(t, { open: saved('accepted'), answers: { conversationPreferences: refused } });
  await flush();
  click(m, button(m, 'plan-build-accepted'));
  await flush();
  assert.deepEqual([m.sent('conversationPreferences').length, m.sent('conversationSend').length], [1, 0]);
});

test('another member\'s decision: no generic receipt; the plan then reads as the host saved it', async (t) => {
  const m = mount(t, { open: planned() });
  await flush();
  m.event('decision_changed', { stream_id: 'stream_1', approval_id: 'appr_plan', approved: true, approver_member_id: MAYA, prompter_member_id: MAYA, plan_decision: 'accepted' });
  await flush();
  assert.equal(m.q('.team-conv__receipts .tool-approval-receipt'), null, 'not an "allowed this" line');
  assert.equal(planRow(m), null);
  assert.match(text(m.q('.plan-document-receipt__state')), /^Accepted by Maya · .+ · not built$/);
});

test('in Jenny\'s work the plan is a one-line receipt: waiting for a decision, no buttons', async (t) => {
  const m = mount(t, { open: planned() });
  await flush();
  click(m, m.q('.team-steps__more'));
  await flush();
  const pop = m.q('[id$="teamTurnPop"]');
  assert.ok(pop);
  assert.equal(text(pop.querySelector('.plan-document-receipt .plan-document-receipt__state')), 'Waiting for a decision');
  assert.equal(pop.querySelector('.plan-document, [data-plan-actions]'), null);
  assert.equal(pop.querySelector('[data-project-action^="plan-"]'), null);
});

test('the conversation says who changed plan mode, in the quiet line the Tools changes use', async (t) => {
  const state = (plan) => ({ model: null, effort: 'default', read: true, write: true, plan });
  const log = [{ at: at(-30), by: MAYA, from: state(false), to: state(true) }];
  const m = mount(t, { open: saved('accepted', {}, { preference_log: log }) });
  await flush();
  const line = text(m.q('.team-conv-note'));
  assert.match(line, /^Maya turned on plan mode: Jenny plans and changes nothing until a plan is accepted · .+/);
});

test('H21.2: Keep planning has a Cancel and Escape that bring the decision buttons back, the typed feedback survives a refusal and a Cancel, and a held, modified or repeated Shift+Tab is left to the browser', async (t) => {
  const refused = { ok: false, error: { code: 'CMP-TEAM-0001', reason: 'stale_decision' } };
  const m = mount(t, { open: planned(), answers: { conversationDecide: refused, conversationPreferences: { ok: true } } });
  await flush();
  click(m, button(m, 'plan-keep'));
  const feedback = () => m.q('[id$="teamPlanFeedback"]');
  feedback().value = 'Cover the 404 page';
  feedback().dispatchEvent(new m.window.Event('input', { bubbles: true }));
  click(m, button(m, 'plan-send'));
  await flush();
  assert.ok(planRow(m).querySelector('.team-set-note'), 'a refusal says why');
  assert.equal(feedback().value, 'Cover the 404 page', 'the typed feedback survives the redraw');
  assert.ok(button(m, 'plan-keep-cancel'), 'Keep planning has a Cancel');
  click(m, button(m, 'plan-keep-cancel'));
  assert.equal(feedback(), null, 'Cancel closes the field');
  assert.deepEqual(buttons(m), ['Keep planning', 'Looks good, not yet', 'Build it'], 'the three decisions are back');
  assert.equal(m.window.document.activeElement, button(m, 'plan-keep'), 'with the focus on Keep planning');
  click(m, button(m, 'plan-keep'));
  assert.equal(feedback().value, 'Cover the 404 page', 'the draft is there again after a Cancel');
  feedback().dispatchEvent(new m.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(feedback(), null, 'Escape closes it too');
  assert.equal(m.window.document.activeElement, button(m, 'plan-keep'));
  const shiftTab = (extra) => { const event = new m.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true, ...extra }); field(m).dispatchEvent(event); return event; };
  for (const extra of [{ repeat: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }]) assert.equal(shiftTab(extra).defaultPrevented, false, JSON.stringify(extra) + ' keeps the browser’s own Shift+Tab');
  await flush();
  assert.equal(m.sent('conversationPreferences').length, 0, 'none of them switched plan mode');
});

test('the Plan chip also switches with Alt+P (the local composer’s own shortcut), where Shift+Tab is wanted for focus', async (t) => {
  const m = mount(t, { open: saved('accepted', {}, { plan_mode: false }), answers: { conversationPreferences: { ok: true } } });
  await flush();
  const alt = new m.window.KeyboardEvent('keydown', { key: 'p', altKey: true, bubbles: true, cancelable: true });
  field(m).dispatchEvent(alt);
  await flush();
  assert.equal(alt.defaultPrevented, true);
  assert.deepEqual(m.sent('conversationPreferences'), [{ ...IDS, plan_mode: true }]);
});

test('C16: Build it is greyed with the reason while the connection is down or the picked model is offline, and plan mode stays on', async (t) => {
  const down = mount(t, { teamState: 'offline', open: saved('accepted'), answers: { conversationPreferences: { ok: true }, conversationSend: { ok: true } } });
  await flush();
  const build = button(down, 'plan-build-accepted');
  assert.equal(build.disabled, true, 'greyed, not hidden');
  assert.match(build.title, /offline|back/i, 'the reason is its title');
  click(down, build);
  await flush();
  assert.deepEqual([down.sent('conversationPreferences').length, down.sent('conversationSend').length], [0, 0], 'plan mode is not turned off and nothing is sent');
  assert.equal(chip(down).getAttribute('aria-pressed'), 'true', 'plan mode stays on');
  const gone = { nodes: [{ node_id: 'node_1', member_id: MAYA, online: true, models: [{ name: 'other:8b', thinking: false }] }] };
  const away = mount(t, { gpus: gone, open: saved('accepted', {}, { preferred_model: 'llama:8b' }) });
  await flush();
  assert.equal(button(away, 'plan-build-accepted').disabled, true);
  assert.match(button(away, 'plan-build-accepted').title, /llama:8b|model/i);
  const fine = mount(t, { open: saved('accepted') });
  await flush();
  assert.equal(button(fine, 'plan-build-accepted').disabled, false, 'online with nothing wrong: Build it as before');
  assert.equal(button(fine, 'plan-build-accepted').title, 'Build it');
  // Live run 2026-11-25: the team default with no shared GPU online sent the build, failed and left plan mode off.
  const none = mount(t, { gpus: { nodes: [] }, open: saved('accepted') });
  await flush();
  assert.equal(button(none, 'plan-build-accepted').disabled, true, 'nobody shares a GPU');
  assert.equal(button(none, 'plan-build-accepted').title, 'No shared GPU can answer now. Build it when one is online.');
});

// Row 223 closeout (L74 item 8): a decided approval's thread is reached from its row, not only from the Thread list.
test("a decided plan row carries the foot of its approval's own thread as well as the plan's; a waiting one and one without the option do not", () => {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>');
  const doc = dom.window.document;
  const build = (over = {}, state = 'accepted') => {
    const messages = [ask('u1', 'Plan it', 'turn_1'), planMessage({ state, decided_by: MAYA, decided_at: at(60) })];
    const plan = createPlan({ doc, root: doc.getElementById('root'), snapshot: () => snapshot({ session: session(), messages, pending_approvals: state === 'pending' ? [waiting()] : [] }),
      messages: () => messages, role: () => 'writer', nameOf: () => 'Maya', timeText: () => '10:32', time: () => 10, me: () => DOT, running: () => false, redraw() {}, change: async () => ({ ok: true }),
      threadFoot: (id) => '<i data-foot="plan:' + id + '"></i>', ...over });
    const item = { kind: 'turn', id: 'turn_1', messages };
    return (plan.aboveHtml ? plan.aboveHtml(item) : '') + plan.footHtml(item);
  };
  const approvalFoot = (id) => '<i data-foot="approval:' + id + '"></i>';
  const decided = build({ approvalFoot });
  assert.ok(decided.includes('data-foot="plan:plan_1"') && decided.includes('data-foot="approval:appr_plan"'), 'both threads are reachable from the decided row: ' + decided);
  assert.ok(!build({}).includes('approval:'), 'without the option, as before');
  assert.ok(!build({ approvalFoot }, 'pending').includes('approval:'), 'a plan still waiting keeps its own foot only');
  assert.ok(!createPlan({ doc, root: doc.getElementById('root'), snapshot: () => snapshot({ session: session(), messages: [] }), messages: () => [], role: () => 'writer', nameOf: () => '', timeText: () => '', time: () => 0, me: () => DOT,
    running: () => false, redraw() {}, change: async () => ({ ok: true }), approvalFoot }).popHtml({ kind: 'turn', id: 't', messages: [] }).includes('approval:'), 'the work panel has no feet');
});

test('C7: Plan chip marks data-chip-idle="true" when off and omits it when on', () => {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>');
  const doc = dom.window.document;
  const make = (planMode) => createPlan({ doc, root: doc.getElementById('root'), snapshot: () => snapshot({ session: session({ plan_mode: planMode }), messages: [] }),
    messages: () => [], role: () => 'writer', nameOf: () => '', timeText: () => '', time: () => 0, me: () => DOT, running: () => false, redraw() {}, change: async () => ({ ok: true }) });
  assert.match(make(false).join({ tools: '' }).tools, /data-chip-idle="true"/, 'off Plan chip is idle');
  assert.doesNotMatch(make(true).join({ tools: '' }).tools, /data-chip-idle="true"/, 'active Plan chip is not idle');
});

test('C1: the Plan chip\'s icon draws with strokes (unfilled, current colour, 1.5 px, rounded)', () => {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>');
  const doc = dom.window.document;
  const plan = createPlan({ doc, root: doc.getElementById('root'), snapshot: () => snapshot({ session: session({ plan_mode: false }), messages: [] }),
    messages: () => [], role: () => 'writer', nameOf: () => '', timeText: () => '', time: () => 0, me: () => DOT, running: () => false, redraw() {}, change: async () => ({ ok: true }) });
  doc.body.innerHTML = plan.join({ tools: '' }).tools;
  const svg = doc.querySelector('[data-plan-chip] svg');
  assert.deepEqual(['fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin'].map((a) => svg.getAttribute(a)), ['none', 'currentColor', '1.5', 'round', 'round']);
  assert.equal(doc.querySelector('[data-plan-chip]').getAttribute('aria-keyshortcuts'), 'Shift+Tab Alt+P', 'the binding is named on the chip');
});

test('X3: Shift+Tab does not switch Plan while composing, on a repeat, for a reader or with a popover open; a switch is announced; Escape first lets Shift+Tab move back', async (t) => {
  const m = mount(t, { open: saved('accepted', {}, { plan_mode: false }), answers: { conversationPreferences: { ok: true } } });
  await flush();
  const shiftTab = (extra = {}) => { const e = new m.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true, ...extra }); field(m).dispatchEvent(e); return e; };
  const press = (k, extra = {}) => field(m).dispatchEvent(new m.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra }));
  const switched = () => m.sent('conversationPreferences').length;
  for (const extra of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) assert.equal(shiftTab(extra).defaultPrevented, false, JSON.stringify(extra));
  click(m, m.q('[id$="teamConvToolsChip"]'));
  assert.equal(shiftTab().defaultPrevented, false, 'the Tools popover is open');
  click(m, m.q('[id$="teamConvToolsChip"]'));
  await flush();
  assert.equal(switched(), 0);
  const keys = m.q('[id="' + field(m).getAttribute('aria-describedby').split(' ')[1] + '"]');
  assert.equal(keys.textContent, 'Shift+Tab switches Plan mode. Press Escape first to move back.');
  assert.ok(keys.classList.contains('sr-only'), 'a description, not the visible rule');
  assert.equal(shiftTab().defaultPrevented, true);
  await flush();
  assert.equal(m.q('[data-conv-region="announce"]').textContent, 'Plan mode on');
  press('Escape');
  press('Shift', { shiftKey: true });
  assert.equal(shiftTab().defaultPrevented, false, 'after Escape the next Shift+Tab moves the focus back');
  assert.equal(shiftTab().defaultPrevented, true, 'one time only');
  await flush();
  assert.equal(m.q('[data-conv-region="announce"]').textContent, 'Plan mode off');
  press('Escape');
  press('a');
  assert.equal(shiftTab().defaultPrevented, true, 'another key disarms the pass-through');
  await flush();
  press('Escape');
  field(m).dispatchEvent(new m.window.FocusEvent('focusout', { bubbles: true }));
  assert.equal(shiftTab().defaultPrevented, true, 'leaving the field disarms it');
  await flush();
  assert.equal(switched(), 4);
  const reader = mount(t, { role: 'reader', open: saved('accepted', {}, { plan_mode: false }) });
  await flush();
  const e = new reader.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
  field(reader).dispatchEvent(e);
  assert.equal(e.defaultPrevented, false, 'a reader\'s Shift+Tab is the browser\'s');
});

test('X3: a list of the box that was opened and closed (kept hidden) does not stop Shift+Tab from switching Plan', async (t) => {
  const m = mount(t, { open: saved('accepted', {}, { plan_mode: false }), answers: { conversationPreferences: { ok: true } } });
  await flush();
  const menu = m.window.document.createElement('div');
  menu.className = 'team-menu team-menu--files';
  field(m).closest('.team-composer').appendChild(menu);
  const shiftTab = () => { const e = new m.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }); field(m).dispatchEvent(e); return e; };
  assert.equal(shiftTab().defaultPrevented, false, 'a shown list holds the key');
  menu.hidden = true;
  assert.equal(shiftTab().defaultPrevented, true, 'a closed one does not');
  await flush();
  assert.equal(m.sent('conversationPreferences').length, 1);
});

// Row 249 review F15: the plan document's own options carry Team's bar and member line; nothing is patched afterwards.
test('plan document options: actions false leaves the bar out, a string fills it, and tailHtml sits right before the closing section', () => {
  const planDocs = require('../renderer/features/renderer-plan-document');
  const plan = { plan_id: 'p', tool_call_id: 'c', title: 'T', steps: ['A'], state: 'pending' };
  const barless = planDocs.fullDocumentMarkup(plan, { readOnly: true, actions: false });
  assert.equal(barless.includes('plan-document__decision'), false, 'no decision bar');
  assert.equal(barless.includes('data-plan-actions'), false);
  assert.match(planDocs.fullDocumentMarkup(plan, { readOnly: true, actions: '<b>go</b>' }), /<div data-plan-actions><b>go<\/b><\/div><\/div><\/section>$/);
  for (const actions of [undefined, null, 5]) assert.match(planDocs.fullDocumentMarkup(plan, { actions }), /<div data-plan-actions><\/div><\/div><\/section>$/, 'any other value is the default bar');
  const tail = '<p class="x">t</p>';
  assert.match(planDocs.fullDocumentMarkup(plan, { tailHtml: tail }), /<\/div><p class="x">t<\/p><\/section>$/);
  assert.match(planDocs.fullDocumentMarkup(plan, { actions: false, tailHtml: tail }), /<div class="plan-document__add-step"[^>]*><\/div><p class="x">t<\/p><\/section>$/);
  assert.match(planDocs.fullDocumentMarkup({ ...plan, state: 'abandoned' }, { latest: true, tailHtml: tail }), /<\/span><\/div><p class="x">t<\/p><\/section>$/);
  assert.equal(planDocs.fullDocumentMarkup({ ...plan, state: 'accepted' }, { tailHtml: tail }).includes('class="x"'), false, 'a receipt has no tail');
});

test('decided plans stand above Jenny\'s words in order, say what was asked for, and the turn offers Reply in thread once', async (t) => {
  const messages = [ask('u1', 'Plan the hero change', 'turn_1'), planMessage({ state: 'superseded', feedback: 'Cover the 404 page too' }),
    { ...planMessage({ plan_id: 'plan_2', approval_id: 'appr_2', tool_call_id: 'call_2', title: 'Second plan', state: 'approved' }), id: 'plan_2' }, said('a1', 'Built.', 'turn_1')];
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ session: session({ plan_mode: false }), messages }) } });
  await flush();
  const receipts = [...m.root.querySelectorAll('.plan-document-receipt')];
  assert.equal(receipts.length, 2);
  const row = receipts[0].closest('.team-msg');
  assert.equal(row.querySelector('.team-msg__foot .plan-document-receipt'), null);
  const words = row.querySelector('.team-msg__text');
  for (const receipt of receipts) assert.ok(receipt.compareDocumentPosition(words) & m.window.Node.DOCUMENT_POSITION_FOLLOWING, 'above the answer');
  assert.match(text(receipts[0]), /^Update the hero/);
  assert.match(text(receipts[0].nextElementSibling), /^Asked for: Cover the 404 page too$/);
  assert.equal(row.querySelectorAll('.team-plan-thread [data-project-action="thread-reply"]').length, 1);
  const reply = row.querySelector('.team-plan-thread [data-project-action="thread-reply"]');
  assert.ok(words.compareDocumentPosition(reply) & m.window.Node.DOCUMENT_POSITION_FOLLOWING, 'under the answer');
});

test('a reader\'s locked box hands no chip the focus', async (t) => {
  const m = mount(t, { role: 'reader' });
  await flush();
  const target = m.conv.focusTarget();
  assert.ok(!target || !target.closest('[data-conv-region="box"]'), target && target.outerHTML);
});
