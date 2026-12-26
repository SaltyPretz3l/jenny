'use strict';

// new-test-file: the project box had no own file; concurrent wave owns the conversation tests.
// The Team approval card shows the exact change a write_file or edit_file asks for (row 175 F5, owner decision D10).
// Row 221 (C1, C2): the card is answered in Local Chat's dock above the message box; those cases mount the conversation.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const box = require('../renderer/team/renderer-team-project-box');
const approvalDock = require('../renderer/chat/renderer-approval-dock');
const { DOT, MAYA, LENA, message, approval, snapshot, flush } = require('./helpers/team-project-renderer-host');
const { mount, field } = require('./helpers/team-conversation-mount');

// The caret is built by the shared button primitive.
globalThis.inventory = { ...(globalThis.inventory || {}), actionButton: require('../renderer/inventory/action-button') };

const SHA = 'a'.repeat(64);
const EXACT = {
  schema_version: 1,
  fields: [{ name: 'file_path', text: 'notes/a.md' }, { name: 'content', text: 'hello\nworld' }],
  bytes: 40,
  sha256: SHA,
};
const BASE = { approval_id: 'approval_1', call_id: 'call_1', tool_name: 'write_file', summary: 'Write notes/a.md' };
const STATE = { role: 'writer', planMode: false, projectName: 'Plans', prompter: 'Ada', busy: false, note: '' };

function draw(entry, state = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const previous = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const html = box.cardHtml(entry, { ...STATE, ...state });
    const holder = dom.window.document.createElement('div');
    holder.innerHTML = html;
    return holder;
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
}

test('a writer sees the exact fields and Allow once', () => {
  const card = draw({ ...BASE, exact_approval: EXACT });
  const fields = [...card.querySelectorAll('[data-approval-exact-field]')];
  assert.deepEqual(fields.map((el) => el.getAttribute('data-approval-exact-field')), ['file_path', 'content']);
  assert.match(fields[1].textContent, /hello\s*world/);
  assert.ok(card.querySelector('.tool-approve-btn[data-approval-scope="once"]'));
  assert.ok(card.querySelector('.tool-deny-btn'));
});

test('a reader sees the exact fields, and Allow and Deny greyed with the reason (row 221 D1: never hidden)', () => {
  const card = draw({ ...BASE, exact_approval: EXACT }, { role: 'reader' });
  assert.equal(card.querySelectorAll('[data-approval-exact-field]').length, 2);
  const why = 'Only members who can write in this project can answer.';
  const buttons = [...card.querySelectorAll('.tool-approval-actions button')];
  assert.deepEqual(buttons.map((b) => b.textContent), ['Allow', 'Deny']);
  for (const b of buttons) assert.deepEqual([b.disabled, b.title, b.getAttribute('aria-description')], [true, why, why], b.textContent);
  assert.equal(card.querySelector('.tool-approval-who').textContent, 'Ada’s turn asked. ' + why, 'the reason is also in the who-line');
  assert.equal(draw({ ...BASE, exact_approval: EXACT }, { role: 'reader', prompter: '' }).querySelector('.tool-approval-who').textContent, why);
});

test('a too-large presentation shows its note and withholds Allow', () => {
  const card = draw({ ...BASE, exact_approval: { schema_version: 1, too_large: true, bytes: 99999, limit_bytes: 32768 } });
  assert.equal(card.querySelectorAll('[data-approval-exact-field]').length, 0);
  assert.equal(card.querySelector('.tool-approve-btn'), null);
  assert.ok(card.querySelector('.tool-deny-btn'), 'Deny stays');
});

test('a write whose presentation is missing (null) fails closed: no Allow, Deny stays', () => {
  const card = draw({ ...BASE, exact_approval: null });
  assert.equal(card.querySelector('.tool-approve-btn'), null);
  assert.ok(card.querySelector('.tool-deny-btn'), 'Deny stays');
});

test('an older host sends no exact_approval: today\'s summary card stays, with Allow', () => {
  const card = draw(BASE);
  assert.equal(card.querySelectorAll('[data-approval-exact-field]').length, 0);
  assert.equal(card.querySelector('.tool-approval-prompt').textContent, 'Allow write_file?');
  assert.equal(card.querySelector('.tool-approval-command').textContent, BASE.summary, "the host's summary is quoted under the question");
  assert.ok(card.querySelector('.tool-approve-btn[data-approval-scope="once"]'));
});

test('field text stays inert: markup is escaped', () => {
  const evil = { ...EXACT, fields: [{ name: 'content', text: '<img src=x onerror=alert(1)>' }] };
  const card = draw({ ...BASE, exact_approval: evil });
  assert.equal(card.querySelector('img'), null);
  assert.match(card.querySelector('[data-approval-exact-field]').textContent, /<img src=x onerror=alert\(1\)>/);
});

test('D1: an admin card has one Allow beside a caret, then Deny; the always choice and its note are in the caret menu', () => {
  const card = draw({ ...BASE, tool_name: 'edit_file', exact_approval: EXACT }, { role: 'admin' });
  const buttons = [...card.querySelectorAll('.tool-approval-actions button')];
  const caret = card.querySelector('.tool-approve-caret');
  assert.equal(buttons.filter((b) => b !== caret).length, 2, 'Allow and Deny');
  assert.equal(buttons.filter((b) => b === caret).length, 1, 'plus one caret');
  assert.equal(card.querySelector('.tool-approve-btn[data-approval-scope="once"]').textContent, 'Allow');
  assert.equal(card.querySelector('.tool-approve-split > .tool-approve-btn[data-approval-scope="once"] + .tool-approve-caret'), caret, 'the caret joins Allow');
  assert.equal(card.querySelector('[data-approval-scope="always"]'), null, 'no always button in the row');
  assert.equal(card.querySelector('.tool-approval-scope-note'), null, 'the note moved into the menu');
  assert.equal(caret.getAttribute('aria-label'), 'More ways to allow');
  assert.equal(caret.getAttribute('aria-haspopup'), 'menu');
  assert.equal(caret.getAttribute('aria-expanded'), 'false');
  assert.equal(caret.getAttribute('data-action'), 'more');
  assert.equal(caret.dataset.teamMore, 'rule');
  assert.equal(caret.dataset.teamMoreLabel, 'Always allow edits in this project');
  assert.match(caret.dataset.teamMoreNote, /^Always allow saves a rule for edit_file in this project, for everyone’s turns\./);
  assert.match(card.querySelector('.tool-approval-who').textContent, /Ada’s turn asked/);
});

test('D1: a writer card has the same shape; the menu item asks an admin', () => {
  const caret = draw({ ...BASE, tool_name: 'edit_file', exact_approval: EXACT }).querySelector('.tool-approve-caret');
  assert.equal(caret.dataset.teamMore, 'ask');
  assert.equal(caret.dataset.teamMoreLabel, 'Allow once and ask an admin for always');
  assert.match(caret.dataset.teamMoreNote, /^Ask for always lets the turn go on now/);
});

test('D1: no caret without an always choice (Plan mode, paused, a reader, another tool, the too-large card); the button still reads Allow', () => {
  const cases = [[{ ...BASE, exact_approval: EXACT }, { planMode: true }], [{ ...BASE, exact_approval: EXACT }, { paused: true }],
    [{ ...BASE, tool_name: 'run_command' }, {}], [{ ...BASE, exact_approval: EXACT }, { role: 'reader' }]];
  for (const [entry, state] of cases) {
    const card = draw(entry, state);
    assert.equal(card.querySelector('.tool-approve-caret'), null, JSON.stringify(state));
    assert.equal(card.querySelector('.tool-approve-split'), null);
    const once = card.querySelector('.tool-approve-btn[data-approval-scope="once"]');
    if (once) assert.equal(once.textContent, 'Allow');
  }
});

test('D1: a busy card greys the caret too', () => {
  const caret = draw({ ...BASE, tool_name: 'edit_file', exact_approval: EXACT }, { busy: true }).querySelector('.tool-approve-caret');
  assert.equal(caret.disabled, true);
});

// ------------------------------------------------------------ row 221 (C1, C2): the dock above the message box

const second = () => approval({ approval_id: 'appr_2', call_id: 'call_2', decision_revision: 'rev_2', tool_name: 'write_file' });
const waiting = (list) => ({ ok: true, snapshot: snapshot({ messages: [message('u1', 'user', 'Write it', { author: { kind: 'member', member_id: LENA }, turn_id: 'turn_1' })],
  active_turn: { stream_id: 'stream_1', turn_id: 'turn_1', user_message_id: 'u1', status: 'running' }, pending_approvals: list }) });
const shownCards = (m) => [...m.root.querySelectorAll('.approval-dock .approval-gap-row')].filter((card) => !card.hidden);
const allow = (m) => shownCards(m)[0].querySelector('.tool-approve-btn[data-approval-scope="once"]');
const decided = (m) => m.sent('conversationDecide').map((p) => p.approval_id);

test('row 221 C1: a waiting approval draws exactly one card, in the dock directly above the message box; none in the turn or the work view', async (t) => {
  const m = mount(t, { open: waiting([approval()]) });
  await flush();
  const dock = m.q('.approval-dock');
  const cards = [...m.root.querySelectorAll('.tool-approval-block')].filter((card) => card.querySelector('.tool-approval-actions'));
  assert.equal(cards.length, 1, 'one card');
  assert.deepEqual([dock.hidden, dock.contains(cards[0]), dock.getAttribute('role')], [false, true, 'region']);
  assert.deepEqual([dock.previousElementSibling, dock.nextElementSibling], [m.q('[data-conv-box="above"]'), m.q('.team-composer-root')], 'between the lines above the box and the box');
  assert.ok(cards[0].querySelector('.tool-approval-who') && cards[0].querySelector('[data-conv-act="ask"]'), 'the who-line and Ask a teammate stay on the card');
  const row = m.q('.team-conv__scroll .approval-gap-row');
  assert.deepEqual([row.getAttribute('data-approval-status'), row.childNodes.length], ['docked', 0], 'the turn keeps an empty row for it');
  assert.equal(m.q('.team-conv__scroll .tool-approval-block'), null, 'none in the turn');
  assert.equal(m.window.document.querySelector('.approval-gap-row[data-approval-status="pending"]'), null, 'not one of Local Chat’s own pending cards');
  // Row 221 C3: her live line (it says what waits) stands under her words; the work view never repeats the card.
  assert.deepEqual([...m.q('.team-msg[data-turn-id] .team-msg__body').children].map((el) => el.className.split(' ')[0]), ['team-msg__meta', 'team-msg__text', 'team-live-line']);
  assert.match(m.q('.team-live-line[data-state="asks"] .team-live-line__label').textContent, /Waiting for approval/);
  m.q('.team-live-line .team-steps__more').click();
  assert.ok(m.q('[data-conv-region="pop"]').firstElementChild, 'the work view is open');
  assert.equal(m.q('[data-conv-region="pop"] .tool-approval-block'), null, 'no second card there');
  assert.match(m.q('[data-conv-region="pop"] .team-pop-waits').textContent, /^Waiting for approval · .+\. Answer it above the message box\.$/, 'one line says where it is answered');
  m.event('decision_changed', { stream_id: 'stream_1', approval_id: 'appr_1', approver_member_id: LENA, prompter_member_id: LENA, approved: true });
  assert.deepEqual([dock.hidden, dock.querySelector('.tool-approval-block')], [true, null], 'answered: the dock is empty and hidden');
});

test('row 221 C1: two waiting approvals show "1 of 2" and step with the arrows; an arrow answers nothing', async (t) => {
  const m = mount(t, { open: waiting([approval(), second()]) });
  await flush();
  const state = () => [shownCards(m).map((card) => card.getAttribute('data-tool-call-id')), m.q('.tool-approval-count').textContent];
  assert.equal(m.root.querySelectorAll('.approval-dock .approval-gap-row').length, 2, 'both cards are in the dock');
  assert.deepEqual(state(), [['appr_1'], '1 of 2']);
  m.q('[data-approval-dock-nav="next"]').click();
  assert.deepEqual(state(), [['appr_2'], '2 of 2']);
  m.q('[data-approval-dock-nav="previous"]').click();
  assert.deepEqual(state(), [['appr_1'], '1 of 2']);
  assert.deepEqual(decided(m), []);
});

test('row 221 C2: a click right after a card took its place answers nothing; a later one goes through the one decision call', async (t) => {
  const m = mount(t, { open: waiting([approval(), second()]) });
  await flush();
  allow(m).click();
  await flush();
  assert.deepEqual(decided(m), [], 'aimed at what stood there before');
  m.advance(approvalDock.PLACE_GUARD_MS);
  allow(m).click();
  await flush();
  assert.deepEqual(decided(m), ['appr_1']);
  assert.deepEqual(shownCards(m).map((card) => card.getAttribute('data-tool-call-id')), ['appr_2'], 'the next card took the place');
  allow(m).click();
  await flush();
  assert.deepEqual(decided(m), ['appr_1'], 'a second click meant for the first card does not answer the second');
});

test('row 221: an answered card hands the keyboard to the card that takes its place, then to the message box', async (t) => {
  const m = mount(t, { open: waiting([approval(), second()]) });
  await flush();
  const doc = m.window.document;
  m.settle();
  allow(m).focus();
  allow(m).click();
  assert.equal(doc.activeElement, m.q('.approval-dock'), 'while the answer is out the dock holds it');
  await flush();
  assert.equal(doc.activeElement, allow(m), 'the next card’s Allow');
  assert.equal(shownCards(m)[0].getAttribute('data-tool-call-id'), 'appr_2');
  m.settle();
  allow(m).click();
  await flush();
  assert.equal(doc.activeElement, field(m), 'nothing waits: the message box');
});

test('row 221 D1: a reader’s docked card is greyed and a click on it answers nothing', async (t) => {
  const m = mount(t, { role: 'reader', open: waiting([approval()]) });
  await flush();
  m.settle();
  const deny = shownCards(m)[0].querySelector('.tool-deny-btn');
  assert.deepEqual([allow(m).disabled, deny.disabled], [true, true]);
  // Not the greyed attribute alone: a click that does arrive is refused by the answer path itself.
  for (const b of [allow(m), deny]) { b.disabled = false; b.click(); }
  await flush();
  assert.deepEqual(decided(m), []);
  assert.equal(m.conv.dispose(), undefined);
  assert.equal(m.window.document.querySelector('.approval-dock'), null, 'a closed conversation leaves no dock');
});

test('row 221: a card drawn again gives the keyboard back to the same control, never to Allow; no dock is made while nothing waits', async (t) => {
  const quiet = mount(t, { open: waiting([]) });
  await flush();
  assert.equal(quiet.q('.approval-dock'), null);
  const m = mount(t, { open: waiting([approval()]) });
  await flush();
  const deny = () => shownCards(m)[0].querySelector('.tool-deny-btn');
  deny().focus();
  const before = deny();
  m.conv.push({ kind: 'snapshot', snapshot: waiting([approval({ tool_name: 'write_file' })]).snapshot });
  await flush();
  assert.notEqual(deny(), before, 'the card was drawn again');
  assert.equal(m.window.document.activeElement, deny(), 'Deny again, not Allow');
});

// ------------------------------------------------------------ row 223 L27: guidance that could not go into a box holding a draft

const parked = (over = {}) => ({ approval_id: 'appr_p1', decision_revision: 'parked_p1', stream_id: 'stream_1', call_id: 'call_p1', tool_name: 'edit_file', summary: 'Edit a.css',
  prompter_member_id: LENA, requested_reviewer: null, protected_path: null, state: 'parked', decision: null, parked_at: '2026-12-07T15:03:00.000Z', expires_at: '2026-12-14T15:03:00.000Z',
  target_path: 'a.css', ...over });
const durable = () => ({ ok: true, snapshot: snapshot({ active_turn: null, pending_approvals: [], parked_approvals: [parked()], review: null }) });
const typeIn = (m, el, value) => { el.value = value; el.dispatchEvent(new m.window.Event('input', { bubbles: true })); };
// A draft in the box, then Deny… with a note on the waiting card.
async function deniedWithDraft(t, draft, extra = {}) {
  const m = mount(t, { answers: { conversationDecide: { ok: true } }, open: durable(), ...extra });
  await flush();
  if (draft) typeIn(m, field(m), draft);
  m.settle();
  m.q('.approval-dock .tool-deny-btn').click();
  await flush();
  typeIn(m, m.q('.approval-dock .team-approval-guidance textarea'), 'Reuse the accent tokens.');
  m.settle();
  m.q('.approval-dock [data-action="guidance-send"]').click();
  await flush();
  return m;
}
const kept = (m) => m.q('[data-conv-box="below"] [data-kept-guidance-note]');
const keptButton = (m, which) => m.q('[data-conv-box="below"] [data-kept-guidance="' + which + '"]');

test('L27: with an empty box the guidance is put in it as before and nothing is kept; with a draft it stays on screen and Put in message box appends it on a new line', async (t) => {
  const empty = await deniedWithDraft(t, '');
  assert.equal(field(empty).value, '@Jenny Reuse the accent tokens.');
  assert.equal(kept(empty), null, 'in the box already: nothing to keep');
  const m = await deniedWithDraft(t, 'half a thought');
  assert.equal(field(m).value, 'half a thought', 'a draft is never overwritten');
  assert.match(kept(m).textContent, /Reuse the accent tokens\./);
  assert.deepEqual(['put', 'copy', 'dismiss'].map((which) => keptButton(m, which).textContent), ['Put in message box', 'Copy', 'Dismiss']);
  keptButton(m, 'put').click();
  assert.equal(field(m).value, 'half a thought\n@Jenny Reuse the accent tokens.');
  assert.equal(kept(m), null, 'it is in the box now');
});

test('L27: Copy takes the guidance to the clipboard and keeps the note; Dismiss ends it; a send ends it too', async (t) => {
  const copied = [];
  const m = await deniedWithDraft(t, 'a draft', { clipboard: { writeText: async (text) => { copied.push(text); } }, answers: { conversationDecide: { ok: true }, conversationMessagePost: { ok: true } } });
  keptButton(m, 'copy').click();
  await flush();
  assert.deepEqual(copied, ['Reuse the accent tokens.']);
  assert.ok(kept(m), 'copying keeps the note');
  keptButton(m, 'dismiss').click();
  assert.equal(kept(m), null);
  const sent = await deniedWithDraft(t, 'ship it', { answers: { conversationDecide: { ok: true }, conversationMessagePost: { ok: true } } });
  assert.ok(kept(sent));
  sent.q('[data-project-action="send"]').click();
  await flush();
  assert.equal(sent.sent('conversationMessagePost').length, 1);
  assert.equal(kept(sent), null, 'sending ends the note');
});

// ------------------------------------------------------------ row 223 L10: a queued ask that starts is this member's turn

test('L10: an ask that joined Next up is this member\'s turn once it leaves the queue to start, so Stop shows on it; a cancelled one is not', async (t) => {
  const Q = 'q_0123456789ABCDEFGHJKMNPQRS';
  const maya = message('u1', 'user', 'Go', { author: { kind: 'member', member_id: MAYA }, turn_id: 'turn_1' });
  const first = { stream_id: 'stream_1', turn_id: 'turn_1', user_message_id: 'u1', status: 'running' };
  const queued = snapshot({ messages: [maya], active_turn: first, queue: [{ queue_id: Q, member_id: DOT, prompt: 'Mine next', position: 1 }] });
  const second = snapshot({ messages: [maya], active_turn: { stream_id: 'stream_2', turn_id: 'turn_2', user_message_id: 'u2', status: 'running' }, queue: [] });
  const stop = (m) => m.q('.team-live-line [data-project-action="stop"]');
  const run = async (cancelled) => {
    const m = mount(t, { answers: { conversationSend: { ok: true, revision: 'r2', queued: true, queue_id: Q, position: 1 }, conversationQueueRemove: { ok: true } }, open: { ok: true, snapshot: snapshot({ messages: [maya], active_turn: first }) } });
    await flush();
    typeIn(m, field(m), 'Mine next');
    m.q('[data-project-action="ask"]').click();
    await flush();
    assert.equal(m.sent('conversationSend').length, 1);
    m.conv.push({ kind: 'snapshot', snapshot: queued });
    if (cancelled) { m.q('[data-project-action="queue-cancel"]').click(); await flush(); }
    m.conv.push({ kind: 'snapshot', snapshot: second });
    m.event('chat_stream', { stream_id: 'stream_2', event: { type: 'started', turn_id: 'turn_2' } });
    m.frame();
    await flush();
    return m;
  };
  assert.ok(stop(await run(false)), 'it started: Dot may stop it');
  assert.equal(stop(await run(true)), null, 'cancelled before it started: the turn that follows is not Dot\'s');
});

test('C6 & C7: header project name is a clickable link to Project Home, Board keeps span, and composer icon order is @ # </> clip', async (t) => {
  const m = mount(t);
  await flush();
  const link = m.q('.team-head__project-link');
  assert.ok(link, 'non-board Project Chat renders clickable project breadcrumb');
  assert.equal(link.tagName, 'BUTTON');
  assert.equal(link.dataset.teamTabAction, 'project-open');
  assert.equal(link.dataset.projectId, 'project_aaaaaaaaaaaa');
  assert.equal(link.getAttribute('title'), 'Open jenny-site home');
  assert.equal(link.textContent.trim(), 'jenny-site');
  assert.equal(m.q('.team-head__sub'), null, 'no dead span on non-board Project Chat');

  const icons = [...m.q('[data-conv-box="left"]').querySelectorAll(':scope > button[data-project-action]')]
    .map((el) => el.dataset.projectAction);
  assert.deepEqual(icons.slice(0, 4), ['at-file', 'ref-open', 'code', 'attach'], 'composer icon order matches #team (@ # </> clip)');

  const b = mount(t, { board: { id: () => 'board_1', viewers: () => '2 viewing' } });
  await flush();
  assert.equal(b.q('.team-head__project-link'), null, 'Board column keeps plain span');
  assert.equal(b.q('.team-head__sub').textContent, '2 viewing');
});

test('a decision receipt of an earlier turn stays on that turn when the newest page no longer holds its call', async (t) => {
  const saved = (id, turn, over) => message(id, 'assistant', '', { turn_id: turn, ...over });
  const ask = (id, turn) => message(id, 'user', 'Go', { turn_id: turn, author: { kind: 'member', member_id: DOT } });
  const first = [ask('m1', 'turn_1'), saved('t1', 'turn_1', { kind: 'tool_use', tool_call: { call_id: 'call_old', tool_name: 'edit_file', input_json: '{}', status: 'complete' } }),
    saved('a1', 'turn_1', { content: 'one' })];
  const receipts = [{ seq: 1, session_id: 'S', outcome: 'allowed', tool_name: 'edit_file', approver_member_id: DOT, decided_at: '2026-11-12T10:32:00.000Z', call_id: 'call_old', approval_id: 'approval_x_call_old' }];
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: first, receipts }) } });
  await flush();
  m.conv.push({ kind: 'snapshot', snapshot: snapshot({ messages: [first[2], ask('m2', 'turn_2'), saved('a2', 'turn_2', { content: 'two' })], receipts }) });
  m.event('decision_changed', { stream_id: 's', approval_id: 'approval_x_call_old', approver_member_id: DOT, approved: true });
  assert.equal(m.q('[data-conv-region="live"] .team-conv__receipts'), null, 'not repeated under the newest turn');
});

// ------------------------------------------------------------ a receipt names the call in words

test('a receipt says what was asked in words and the file, never the tool id', async (t) => {
  const tool = (id, name, input) => message(id, 'assistant', '', { kind: 'tool_use', turn_id: 'turn_1',
    tool_call: { call_id: 'call_' + id, tool_name: name, input_json: JSON.stringify(input), status: 'complete' } });
  const receipt = (seq, id, name) => ({ seq, session_id: 'session_1', outcome: 'changed', tool_name: name, call_id: 'call_' + id,
    approver_member_id: MAYA, prompter_member_id: DOT, decided_at: '2026-11-12T10:32:00.000Z' });
  const m = mount(t, { open: { ok: true, snapshot: snapshot({
    messages: [message('m1', 'user', 'go', { turn_id: 'turn_1' }), tool('t1', 'write_file', { path: '<README>.md' }),
      tool('t2', 'edit_file', { path: 'a.css' }), tool('t3', 'run_command', {}), tool('t4', 'some_new_tool', {}),
      message('a1', 'assistant', 'done', { turn_id: 'turn_1' })],
    receipts: [receipt(1, 't1', 'write_file'), receipt(2, 't2', 'edit_file'), receipt(3, 't3', 'run_command'), receipt(4, 't4', 'some_new_tool')] }) } });
  await flush();
  const named = [...m.window.document.querySelectorAll('.team-receipt__what')];
  assert.deepEqual(named.map((el) => el.textContent), ['Adding or replacing files · <README>.md:', 'Editing files · a.css:', 'Running a command:', 'Using a tool:']);
  assert.equal(named[0].tagName, 'BDI');
  assert.equal(named[0].children.length, 0, 'the path is text');
  for (const rule of [{ asked: 'write_file' }, { rule: 'edit_file' }]) {
    const html = box.receiptHtml({ outcome: 'allowed', approver: 'Maya', prompter: '', time: '2:07 PM', asked: '', rule: '', failed: '', what: '', ...rule });
    assert.match(html, /always allow (adding or replacing files|editing files)/);
    assert.doesNotMatch(html, /write_file|edit_file/);
  }
});
