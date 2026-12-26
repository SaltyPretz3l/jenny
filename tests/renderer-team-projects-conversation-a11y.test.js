'use strict';

// new-test-file: team review fixes (C9.3, C10.1, H1/OD-2 UI) for the conversation surface: the sibling suites
// renderer-team-projects-conversation.test.js and -chat.test.js are at their line caps. Per-instance DOM ids and the
// root cleared on dispose, roving tabindex on the rows with the toolbar reachable from the focused row, and the
// approval card without its always buttons while the project's rules are paused.

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { P1, S1, OTHER, DOT, MAYA, LENA, message, approval, snapshot, flush } = require('./helpers/team-project-renderer-host');
const { mount } = require('./helpers/team-conversation-mount');
const { ROOT, assertDeclares, loadCascade } = require('./helpers/css-cascade');

const NAMES = { [DOT]: 'Dot', [MAYA]: 'Maya', [LENA]: 'Lena' };
const key = (m, el, k, extra = {}) => { el.focus(); el.dispatchEvent(new m.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra })); };
const click = (m, el) => el.dispatchEvent(new m.window.MouseEvent('click', { bubbles: true, cancelable: true }));

// A second conversation in the same document as `m` (the Team tab's hidden one and the Board's column at once).
function addInstance(m, t, open) {
  const { createConversation } = require('../renderer/team/renderer-team-project-conversation');
  const root = m.window.document.createElement('div');
  m.window.document.body.appendChild(root);
  const store = { call: (method) => Promise.resolve(method === 'conversationOpen' ? open : { ok: true }), project: () => ({ id: P1, name: 'jenny-site', role: 'writer' }), conversationsOf: () => [] };
  const conv = createConversation({ root, teamId: OTHER, projectId: P1, sessionId: S1, store,
    ctx: () => ({ team: { team_id: OTHER, team_name: 'Dot lab', state: 'online', member_id: DOT, role: 'member' }, nameOf: (id) => NAMES[id] || 'Former member', errorText: () => 'error' }) });
  t.after(() => conv.dispose());
  return { conv, root, q: (s) => root.querySelector(s) };
}

const planWaiting = () => ({ ok: true, snapshot: snapshot({ session: { session_id: S1, title: 'T', revision: 'r1', plan_mode: true },
  messages: [message('u1', 'user', 'Plan it', { author: { kind: 'member', member_id: MAYA }, turn_id: 'turn_1' }),
    message('plan_1', 'assistant', 'Update the hero', { kind: 'plan_document', turn_id: 'turn_1', plan_document: { plan_id: 'plan_1', tool_call_id: 'call_plan', approval_id: 'appr_plan',
      title: 'Update the hero', summary: 'Two templates.', steps: ['one', 'two'], verification: 'build', files_read: [], state: 'pending' } })],
  active_turn: { stream_id: 'stream_1', turn_id: 'turn_1', user_message_id: 'u1', status: 'running' },
  pending_approvals: [approval({ approval_id: 'appr_plan', tool_name: 'exit_plan_mode', call_id: 'call_plan', summary: 'Update the hero' })] }) });

test('C9.3: two conversations in one document keep their own box and hint ids, their ARIA references and their Keep planning field; dispose clears the root', async (t) => {
  const m = mount(t, { open: planWaiting() });
  const other = addInstance(m, t, planWaiting());
  await flush();
  const doc = m.window.document;
  const fields = [m.q('textarea.team-composer__input'), other.q('textarea.team-composer__input')];
  assert.notEqual(fields[0].id, fields[1].id, 'each box has its own id');
  for (const [i, root] of [m.root, other.root].entries()) {
    assert.equal(doc.getElementById(fields[i].id), fields[i], 'the id names this box alone');
    const hint = root.querySelector('.team-composer__foot-rule');
    assert.equal(fields[i].getAttribute('aria-describedby').split(' ')[0], hint.id, 'the box is described by its own hint');
    assert.equal(doc.getElementById(hint.id), hint, 'and the hint id is unique in the document');
  }
  // Keep planning in the first, then in the second: the field that opens and takes the focus is the clicked conversation's own.
  click(m, m.q('[data-project-action="plan-keep"]'));
  const first = m.q('textarea[id$="teamPlanFeedback"]');
  assert.ok(first && doc.activeElement === first, 'the first conversation focuses its own field');
  click(m, other.q('[data-project-action="plan-keep"]'));
  const second = other.q('textarea[id$="teamPlanFeedback"]');
  assert.ok(second && first.id !== second.id, 'the second field has its own id');
  assert.equal(doc.activeElement, second, 'the focus goes to the second conversation’s field, not the first one’s');
  m.conv.dispose();
  other.conv.dispose();
  assert.equal(m.root.innerHTML, '', 'dispose clears the first root');
  assert.equal(other.root.innerHTML, '', 'and the second');
});

const THREE = [message('m1', 'user', 'Why twice?', { author: { kind: 'member', member_id: DOT } }), message('m2', 'assistant', 'It reads it once in **load**.')];

test('C10.1: the rows are one tab stop with arrows, Home and End; the toolbar buttons are reachable from the focused row; a redraw keeps the stop and the focus', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: THREE }) } });
  await flush();
  const rows = () => [...m.root.querySelectorAll('.team-msg')];
  const stops = () => rows().filter((row) => row.tabIndex === 0);
  assert.equal(rows().length, 2);
  assert.deepEqual(stops().map((row) => row.dataset.turnId || row.dataset.messageId), ['after:m1'], 'one tab stop: the last row');
  const buttons = [...m.root.querySelectorAll('.team-acts button')];
  assert.ok(buttons.length >= 2, 'Copy on both rows and Show work on Jenny’s');
  assert.ok(buttons.every((button) => button.getAttribute('tabindex') !== '-1'), 'the toolbar buttons are tab stops of their focused row');
  key(m, rows()[1], 'ArrowUp');
  assert.equal(m.window.document.activeElement, rows()[0], 'ArrowUp moves to the row above');
  assert.deepEqual(stops().map((row) => row.dataset.messageId), ['m1'], 'and takes the tab stop');
  key(m, rows()[0], 'End');
  assert.equal(m.window.document.activeElement, rows()[1]);
  key(m, rows()[1], 'Home');
  assert.equal(m.window.document.activeElement, rows()[0]);
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ messages: [...THREE, message('m3', 'user', 'And again?', { author: { kind: 'member', member_id: DOT } })] }) });
  assert.equal(stops().length, 1, 'still one tab stop after a message arrived');
  assert.equal(stops()[0].dataset.messageId, 'm1', 'the row the reader was on keeps it');
  assert.equal(m.window.document.activeElement, stops()[0], 'and the focus stays on it');
});

const writeApproval = () => ({ ok: true, snapshot: snapshot({ pending_approvals: [approval({ tool_name: 'write_file' })] }) });
const buttonsOf = (m) => [...m.root.querySelectorAll('.tool-approval-block .tool-approve-btn, .tool-approval-block .tool-deny-btn')].map((b) => b.getAttribute('data-team-more') || b.getAttribute('data-approval-scope') || 'deny');

test('OD-2: while the rules are paused an approval card has only the one-off answers; unpaused it has the always button', async (t) => {
  const paused = mount(t, { role: 'admin', open: writeApproval(), answers: { projectRules: { ok: true, project_id: P1, revision: 1, rules: [], open_request_count: 0, requests: [], paused: 'file_tools' } } });
  await flush();
  assert.deepEqual(buttonsOf(paused), ['once', 'deny'], 'no Always allow while paused');
  assert.equal(paused.q('.tool-approve-caret'), null, 'and no caret');
  const writer = mount(t, { role: 'writer', open: writeApproval(), answers: { projectRules: { ok: true, project_id: P1, revision: 1, rules: [], open_request_count: 0, requests: [], paused: 'file_tools' } } });
  await flush();
  assert.deepEqual(buttonsOf(writer), ['once', 'deny'], 'no Allow once, ask for always for a writer either');
  const free = mount(t, { role: 'admin', open: writeApproval(), answers: { projectRules: { ok: true, project_id: P1, revision: 1, rules: [], open_request_count: 0, requests: [] } } });
  await flush();
  assert.deepEqual(buttonsOf(free), ['once', 'rule', 'deny'], 'not paused: the caret is back');
});

test('OD-2: a rules read that fails keeps the always buttons away (fail closed); a later read that says unpaused brings them back', async (t) => {
  let answer = { ok: false, error: { reason: 'team_offline' } };
  const m = mount(t, { role: 'admin', open: writeApproval(), answers: { projectRules: () => answer } });
  await flush();
  assert.deepEqual(buttonsOf(m), ['once', 'deny'], 'the paused state is unknown: one-off answers only');
  answer = { ok: true, project_id: P1, revision: 1, rules: [], open_request_count: 0, requests: [] };
  m.advance(60_000);
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ pending_approvals: [approval({ tool_name: 'write_file' })], cursor: 2 }) });
  await flush();
  assert.deepEqual(buttonsOf(m), ['once', 'rule', 'deny'], 'read again and not paused');
});

const TURN = () => ({ ok: true, snapshot: snapshot({ messages: [message('u1', 'user', 'Why twice?', { author: { kind: 'member', member_id: DOT }, turn_id: 'turn_1' }),
  message('a1', 'assistant', 'It reads it once.', { turn_id: 'turn_1' })] }) });

test('C9.3: two conversations with their Tools panel, model popover, rename field and turn popover open make no duplicate id, and each ARIA reference names its own element', async (t) => {
  const m = mount(t, { open: TURN() });
  const other = addInstance(m, t, TURN());
  await flush();
  const doc = m.window.document;
  for (const view of [m, other]) {
    click(m, view.q('[data-project-action="rename"]'));
    click(m, view.q('.team-steps__more'));
    click(m, view.q('.composer-model-pill'));
    click(m, view.q('.composer-tools-chip'));
  }
  const seen = new Map();
  for (const el of doc.querySelectorAll('[id]')) seen.set(el.id, (seen.get(el.id) || 0) + 1);
  assert.deepEqual([...seen].filter(([id, n]) => n > 1).map(([id]) => id), [], 'no id appears twice in the document');
  for (const [i, view] of [m, other].entries()) {
    for (const id of ['teamConvToolsChip', 'teamConvModelPill', 'teamTurnPop']) assert.equal(view.root.querySelectorAll('[id$="' + id + '"]').length, 1, id + ' exists once in conversation ' + i);
    for (const attr of ['aria-controls', 'aria-labelledby', 'aria-describedby']) {
      for (const el of view.root.querySelectorAll('[' + attr + ']')) {
        for (const id of el.getAttribute(attr).split(/\s+/).filter(Boolean)) {
          assert.ok(view.root.querySelector('[id="' + id + '"]'), attr + ' "' + id + '" names an element inside its own conversation');
        }
      }
    }
  }
  assert.equal(doc.querySelectorAll('[id$="teamConversationTitle"]').length, 2, 'each conversation opens its rename modal with a distinct id');
});

test('T4: Earlier turn and Later turn in the turn popover leave the focus on the pressed button; Details still moves it into the panel', async (t) => {
  const turn = (n) => [message('u' + n, 'user', 'Question ' + n, { author: { kind: 'member', member_id: DOT }, turn_id: 'turn_' + n }), message('a' + n, 'assistant', 'Answer ' + n, { turn_id: 'turn_' + n })];
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [...turn(1), ...turn(2), ...turn(3)] }) } });
  await flush();
  const popEl = () => m.q('[id$="teamTurnPop"]');
  const details = (n) => m.q('.team-steps__more[data-turn-id="turn_' + n + '"]');
  click(m, details(3));
  assert.equal(m.window.document.activeElement, popEl().querySelector('.team-turn-pop__scroll'), 'the Details click moves the focus into the panel');
  for (const [kind, shown] of [['prev', 'turn_2'], ['next', 'turn_3']]) {
    const button = popEl().querySelector('[data-pop-action="' + kind + '"]');
    button.focus();
    click(m, button);
    assert.equal(popEl().dataset.turnId, shown);
    assert.equal(m.window.document.activeElement, popEl().querySelector('[data-pop-action="' + kind + '"]'), kind + ' keeps the focus');
  }
});

test('row 206: "Why Jenny asks" on a Team card opens and closes its sentence, and answers nothing', async (t) => {
  t.after(() => { delete globalThis.rendererApprovalCardLayout; });
  globalThis.rendererApprovalCardLayout = require('../renderer/chat/renderer-approval-card-layout');
  const reason = `${globalThis.rendererApprovalCardLayout.STOCK_REASON_PREFIX}side-effecting tool defaults to ask`;
  const m = mount(t, { role: 'writer', open: { ok: true, snapshot: snapshot({ pending_approvals: [approval({ reason })] }) } });
  await flush();
  const why = m.q('.tool-approval-block [data-approval-why]');
  const sentence = m.q('.tool-approval-block [data-approval-why-text]');
  assert.equal(sentence.hidden, true);
  click(m, why);
  assert.deepEqual([why.getAttribute('aria-expanded'), sentence.hidden], ['true', false]);
  click(m, why);
  assert.deepEqual([why.getAttribute('aria-expanded'), sentence.hidden], ['false', true]);
  assert.deepEqual(m.sent('conversationDecide'), [], 'the button answers nothing');
  m.restore();
});

test('D1: the caret opens the menu with the one always item and its note; Escape closes it and the focus returns to the caret; picking it sends the always answer', async (t) => {
  t.after(() => { delete globalThis.inventoryContextMenu; });
  globalThis.inventoryContextMenu = require('../renderer/inventory/context-menu');
  for (const [role, label, always] of [['admin', 'Always allow edits in this project', 'rule'], ['writer', 'Allow once and ask an admin for always', 'ask']]) {
    const m = mount(t, { role, open: writeApproval() });
    await flush();
    const doc = m.window.document;
    const caret = m.q('.tool-approve-caret');
    assert.equal(caret.getAttribute('aria-expanded'), 'false');
    click(m, caret);
    const items = [...doc.querySelectorAll('.inv-context-menu-item')];
    assert.equal(items.length, 1, 'one item');
    assert.equal(items[0].textContent.includes(label), true, role);
    assert.match(items[0].textContent, role === 'admin' ? /Always allow saves a rule for write_file/ : /Ask for always lets the turn go on now/, 'the note is its description');
    assert.equal(caret.getAttribute('aria-expanded'), 'true');
    key(m, doc.activeElement, 'Escape');
    assert.equal(doc.querySelector('.inv-context-menu-item'), null, 'Escape closes the menu');
    assert.equal(doc.activeElement, caret, 'the focus returns to the caret');
    click(m, caret);
    click(m, caret);
    assert.deepEqual([doc.querySelector('.inv-context-menu-item'), caret.getAttribute('aria-expanded')], [null, 'false'], 'a second click on the caret closes its menu');
    assert.equal(caret.getAttribute('aria-expanded'), 'false');
    click(m, caret);
    doc.querySelector('.inv-context-menu-item').click();
    await flush();
    assert.equal(m.sent('conversationDecide').at(-1).always, always);
    assert.equal(m.sent('conversationDecide').at(-1).approved, true);
    m.restore();
  }
});

test('row 221: the heading folds and opens a turn\'s step lines; a step opens the work panel and Escape returns the focus to that step (row 249 D2)', async (t) => {
  const call = { call_id: 'call_t1', tool_name: 'read_file', input_json: JSON.stringify({ path: 'src/app.js' }), status: 'complete' };
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [message('u1', 'user', 'Check it', { author: { kind: 'member', member_id: DOT }, turn_id: 'turn_1' }),
    message('t1', 'assistant', 'read_file', { kind: 'tool_use', turn_id: 'turn_1', tool_call: call }),
    message('r1', 'tool', '', { kind: 'tool_result', turn_id: 'turn_1', tool_result: { call_id: 'call_t1', tool_name: 'read_file', output_text: 'ok', is_error: false } }),
    message('a1', 'assistant', 'Done.', { kind: undefined, turn_id: 'turn_1' })] }) } });
  await flush();
  const head = m.q('.team-steps__head');
  assert.deepEqual([head.getAttribute('aria-expanded'), m.q('.team-step'), m.q('.team-steps__body').hidden, m.q('.team-steps__more').textContent], ['false', null, true, 'Details'], 'a settled turn is folded');
  click(m, head);
  assert.deepEqual([m.q('.team-steps__head').getAttribute('aria-expanded'), m.q('.team-steps__body').hidden, m.q('.team-step__path').textContent], ['true', false, 'src/app.js']);
  click(m, m.q('.team-step [data-project-action="turn-step"]'));
  const panel = m.q('[id$="teamTurnPop"]');
  assert.deepEqual([panel.dataset.turnId, m.q('.team-steps__more').getAttribute('aria-expanded'), m.q('.team-steps__more').textContent], ['turn_1', 'true', 'Hide details'], 'the step opens the panel');
  key(m, m.q('.team-turn-pop__scroll'), 'Escape');
  assert.deepEqual([m.q('[id$="teamTurnPop"]'), m.window.document.activeElement === m.q('.team-step [data-project-action="turn-step"]')], [null, true],
    'Escape returns the focus to the clicked step line (row 249 D2; row 221 sent it to Details)');
});

test('C3/C4: Team CSS unifies column width on --chat-measure-cap, removes 860px hardcodes, and scopes Board drawer', () => {
  // Every team-* sheet is checked, by name from the styles directory, so a sheet the manifest has not listed is still covered.
  const names = fs.readdirSync(path.join(ROOT, 'styles')).filter((f) => f.startsWith('team-') && f.endsWith('.css'));
  assert.ok(names.length > 0, 'the team sheets exist');
  for (const name of names) {
    const sheet = loadCascade({ sheets: [`styles/${name}`] });
    const text = sheet.rules.flatMap((rule) => [rule.selector, ...rule.at, ...rule.declarations.map(([prop, value]) => `${prop}: ${value}`)])
      .concat(['@keyframes', '@font-face', '@property'].flatMap((block) => sheet.atBlocks(block).map((entry) => `${entry.prelude} ${entry.body}`))).join('\n');
    assert.doesNotMatch(text, /860px/, `${name} must not hardcode 860px`);
    assert.doesNotMatch(text, /calc\(100%\s*-\s*60px\s*-\s*var\(--chat-measure-cap\)\)/, `${name} must drop old .team-acts offset`);
  }
  const css = loadCascade();
  assertDeclares(css, '.team-main--chat', {
    // 160c20e5e: the sprite rail hangs outside the column in the gutter, so the column is the cap itself (no + 42px).
    '--team-col-max': 'var(--chat-measure-cap)',
    // The composer and its trays follow Local Chat's composer cap (120ch at most in Wide).
    '--team-composer-col-max': 'var(--composer-measure-cap)',
  });
  // 160c20e5e: the composer column and the timeline column both leave the rail gutter on each side.
  assertDeclares(css, '.team-main--chat .team-composer-root > :is(.team-typing, [data-team-box="above"], .team-composer__scope, .team-composer)',
    { 'inline-size': 'min(var(--team-composer-col-max), calc(100% - 2 * var(--team-rail-gutter)))' });
  assertDeclares(css, '.team-main--chat .team-timeline > .team-scroll', { '--team-col-w': 'min(var(--team-col-max), calc(100cqi - 2 * var(--team-rail-gutter)))' });
  assertDeclares(css, '.team-main--chat .team-timeline > .team-scroll > .team-msg', { 'inline-size': 'calc(var(--team-col-w) + 2 * var(--team-msg-px))' });
  assertDeclares(css, '.team-conv--channel:not([data-board="true"]) .team-conv__scroll .team-msg__text', { 'font-size': 'var(--font-size-prose)' });
  assertDeclares(css, '.team-conv--channel[data-board="true"] .team-msg__text', { 'font-size': 'var(--font-size-body)' });
});

test('C5: prompt rows carry data-asked-jenny, pre-tool lead-in is wrapped while keeping Copy text, and model tag is removed', async (t) => {
  const call = { call_id: 'call_lead', tool_name: 'read_file', input_json: JSON.stringify({ path: 'README.md' }), status: 'complete' };
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [
    message('tm1', 'user', 'Hey team', { kind: 'team_message', author: { kind: 'member', member_id: DOT } }),
    message('u1', 'user', 'Inspect README', { author: { kind: 'member', member_id: DOT }, turn_id: 'turn_lead' }),
    message('a0', 'assistant', 'Let me dig in a bit.', { kind: undefined, turn_id: 'turn_lead' }),
    message('t1', 'assistant', 'read_file', { kind: 'tool_use', turn_id: 'turn_lead', tool_call: call }),
    message('r1', 'tool', '', { kind: 'tool_result', turn_id: 'turn_lead', tool_result: { call_id: 'call_lead', tool_name: 'read_file', output_text: 'ok', is_error: false } }),
    message('a1', 'assistant', 'Everything looks clean.', { kind: undefined, turn_id: 'turn_lead' }),
  ] }) } });
  await flush();

  const teamMsg = m.q('.team-msg[data-message-id="tm1"]');
  assert.equal(teamMsg.hasAttribute('data-asked-jenny'), false, 'plain teammate chat has no asked-jenny tint');

  const promptRow = m.q('.team-msg[data-message-id="u1"]');
  assert.equal(promptRow.getAttribute('data-asked-jenny'), 'true');
  assert.ok(promptRow.querySelector('.team-msg__asked-tag'), 'asked Jenny tag styled with .team-msg__asked-tag');

  const jennyRow = m.q('.team-msg[data-turn-id="turn_lead"]');
  assert.equal(jennyRow.querySelector('.team-msg__role'), null, 'no raw model tag in Jenny header');
  assert.equal(jennyRow.querySelector('.team-msg__lead-in--before'), null, 'settled lead-in tucked out of main answer flow (D3 B)');
  assert.match(jennyRow.querySelector('.team-msg__text').textContent, /Everything looks clean\./);
  assert.doesNotMatch(jennyRow.querySelector('.team-msg__text').textContent, /Let me dig in a bit\./);
  const head = jennyRow.querySelector('.team-steps__head');
  assert.match(head.textContent, /· 1 note/, 'steps heading notes the tucked pre-tool commentary');
  assert.ok(jennyRow.querySelector('.team-work-block--above').compareDocumentPosition(jennyRow.querySelector('.team-msg__text')) & m.window.Node.DOCUMENT_POSITION_FOLLOWING);
  click(m, head);
  const tucked = jennyRow.querySelector('.team-steps__body > .team-steps__lead-note');
  assert.ok(tucked, 'tucked lead-in renders at top of expanded steps');
  assert.match(tucked.textContent, /Let me dig in a bit\./);

  // Streaming channel Jenny row also omits raw model tag and uses live Markdown class
  const channelJenny = require('../renderer/team/renderer-team-channel-jenny');
  const live = channelJenny.liveItem({ ask_id: 'ask_1', state: 'writing', text: 'Working...' }, { author: () => ({ name: 'Jenny', jenny: true }) });
  assert.doesNotMatch(live.html, /team-msg__role/);
  assert.match(live.html, /team-jenny-live__text chat-bubble-markdown/);
});

test('D3 B + F6: pre-tool lead-in dims immediately above live steps while tools run, then tucks into steps once post-tool answer begins', async (t) => {
  const call = { call_id: 'call_scan', tool_name: 'read_file', input_json: JSON.stringify({ path: 'DESIGN.md' }), status: 'complete' };
  const prompt = message('u1', 'user', 'Scan it', { author: { kind: 'member', member_id: DOT }, turn_id: 'turn_scan' });
  const pre1 = message('a0', 'assistant', 'Let me re-scan the project folder.', { kind: undefined, turn_id: 'turn_scan' });
  const pre2 = message('a0b', 'assistant', 'Checking subfolders next.', { kind: undefined, turn_id: 'turn_scan' });
  const tUse = message('t1', 'assistant', 'read_file', { kind: 'tool_use', turn_id: 'turn_scan', tool_call: call });
  const tRes = message('r1', 'tool', '', { kind: 'tool_result', turn_id: 'turn_scan', tool_result: { call_id: 'call_scan', tool_name: 'read_file', output_text: 'ok', is_error: false } });
  const m = mount(t, { open: { ok: true, snapshot: snapshot({
    messages: [prompt, pre1, pre2, tUse],
    active_turn: { stream_id: 'stream_1', turn_id: 'turn_scan', user_message_id: 'u1', status: 'running' },
  }) } });
  await flush();
  m.event('chat_stream', { stream_id: 'stream_1', event: { type: 'started' } });
  m.event('chat_stream', { stream_id: 'stream_1', event: { type: 'tool_use', call_id: 'call_scan', tool_name: 'read_file' } });
  m.frame();

  const liveRow = () => m.q('[data-conv-region="live"] .team-msg[data-turn-id="turn_scan"]');
  const beforeLead = liveRow().querySelector('.team-msg__lead-in--before');
  assert.ok(beforeLead, 'pre-tool commentary renders immediately in .team-msg__lead-in--before while tools run');
  assert.match(beforeLead.textContent, /Let me re-scan/);
  assert.equal(liveRow().querySelector('.team-msg__text').textContent, '', 'no bright duplicate text while tools run');
  assert.ok(beforeLead.compareDocumentPosition(liveRow().querySelector('.team-work-block--above')) & m.window.Node.DOCUMENT_POSITION_FOLLOWING);
  assert.ok(liveRow().querySelector('.team-turn-line--live'), 'single compact live heading while running tools');
  assert.equal(liveRow().querySelector('.team-live-line'), null, 'no duplicate status bar while running tools');

  // Tool finishes and post-tool answer begins streaming: lead-in tucks cleanly with count
  m.event('chat_stream', { stream_id: 'stream_1', event: { type: 'tool_result', call_id: 'call_scan', tool_name: 'read_file', status: 'ok' } });
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({
    messages: [prompt, pre1, pre2, tUse, tRes],
    active_turn: { stream_id: 'stream_1', turn_id: 'turn_scan', user_message_id: 'u1', status: 'running' },
  }) });
  m.event('chat_stream', { stream_id: 'stream_1', event: { type: 'delta', content: 'All folders match.' } });
  m.frame();

  assert.equal(liveRow().querySelector('.team-msg__lead-in--before'), null, 'lead-in leaves main flow once answer starts');
  assert.match(liveRow().querySelector('.team-steps__head').textContent, /· 2 notes/, 'heading reports 2 tucked notes');
  assert.match(liveRow().querySelector('.team-msg__text').textContent, /All folders match\./);
  assert.ok(liveRow().querySelector('.team-live-line--writing'), 'quiet Writing line sits under streaming answer');
  click(m, liveRow().querySelector('.team-steps__head'));
  assert.match(liveRow().querySelector('.team-steps__body > .team-steps__lead-note').textContent, /Checking subfolders next\./);
});

test('a teammate\'s message posted while Jenny streams leaves the streamed words on screen and growing', async (t) => {
  const ask = message('u1', 'user', 'Take your time', { author: { kind: 'member', member_id: DOT }, turn_id: 'turn_1' });
  const active_turn = { stream_id: 'stream_1', turn_id: 'turn_1', user_message_id: 'u1', status: 'running' };
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [ask], active_turn }) } });
  await flush();
  const stream = (type, extra = {}) => m.event('chat_stream', { stream_id: 'stream_1', event: { type, ...extra } });
  const settle = () => { m.advance(100); m.frame(); };
  const row = () => m.q('.team-msg[data-turn-id="turn_1"]');
  stream('started');
  stream('delta', { content: 'one two ' });
  settle();
  assert.match(row().textContent, /one two/);
  const side = message('tm1', 'user', 'plain side message', { kind: 'team_message', author: { kind: 'member', member_id: MAYA } });
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ messages: [ask, side], active_turn }) });
  settle();
  stream('delta', { content: 'three' });
  settle();
  assert.match(row().textContent, /one two three/);
  const rows = [...m.root.querySelectorAll('[data-conv-region="log"] .team-msg, [data-conv-region="live"] .team-msg')];
  assert.deepEqual(rows.map((el) => el.dataset.turnId || el.dataset.messageId), ['u1', 'turn_1', 'tm1'], 'the order on screen is kept');
  stream('complete');
  settle();
  assert.match(row().textContent, /one two three/, 'the reply stays until the host\'s page holds it');
});
