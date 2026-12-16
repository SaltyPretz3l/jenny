'use strict';

// new-test-file: the Team UI/UX audit 4a dispatch table (composer spec C2), each row by click and by key, with X1's offline words, the
// @Jenny cue, the footer rule's linkage and X7's chip destinations, over a mounted Project Chat; tests/renderer-team-projects-conversation-chat.test.js
// is near its 600-line cap.

const test = require('node:test');
const assert = require('node:assert/strict');

const { MAYA, OTHER, snapshot, flush } = require('./helpers/team-project-renderer-host');
const { mount, field, type } = require('./helpers/team-conversation-mount');
const attach = require('../renderer/team/renderer-team-attach');

test.beforeEach(() => attach.forgetTeam(OTHER)); // a chat's staged files outlive its view: each case starts with none

const NODE = { node_id: 'node_maya', member_id: MAYA, label: 'Maya PC', online: true, paused: false, busy_slots: 0, models: [{ name: 'qwen3' }] };
const READY = { team_model: '', nodes: [NODE] };
const EMPTY = { team_model: '', nodes: [] };
const picked = (model) => ({ ok: true, snapshot: snapshot({ session: { session_id: snapshot().session.session_id, title: 'Palette loader cleanup', revision: 'r1', plan_mode: false, preferred_model: model } }) });
const NOBODY = 'Nobody is sharing a GPU with Dot lab right now, so Jenny cannot answer here yet.';

const key = (m, init) => { const e = new m.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }); field(m).dispatchEvent(e); return e; };
const click = (m, el) => el.dispatchEvent(new m.window.MouseEvent('click', { bubbles: true, cancelable: true }));
const btn = (m, action) => m.q(`[data-conv-box="bar"] [data-project-action="${action}"]`);
const counts = (m) => [m.sent('conversationMessagePost').length, m.sent('conversationSend').length];
const rule = (m) => m.q('.team-composer__meta-foot .team-composer__foot-rule');
const state = (b) => (b ? [b.disabled, b.title, b.getAttribute('aria-description') || ''] : null);

test('4a row 1: an empty or blank draft disables both and explains; Enter, Ctrl+Enter and both clicks dispatch nothing', async (t) => {
  const m = mount(t, { gpus: READY });
  await flush();
  for (const text of ['', '   \n ']) {
    type(m, text);
    assert.deepEqual(state(btn(m, 'ask')), [true, 'Type a message first.', 'Type a message first.'], JSON.stringify(text));
    assert.deepEqual(state(btn(m, 'send')), [true, 'Type a message first.', 'Type a message first.']);
    key(m);
    key(m, { ctrlKey: true });
    click(m, btn(m, 'send'));
    click(m, btn(m, 'ask'));
    await flush();
    assert.deepEqual(counts(m), [0, 0]);
  }
});

test('4a row 2: online with ordinary text, Enter posts once and click posts once; Shift+Enter is a new line; Ctrl+Enter, Cmd+Enter and Ask Jenny ask', async (t) => {
  const m = mount(t, { gpus: READY });
  await flush();
  type(m, 'Hello team');
  assert.deepEqual([btn(m, 'send').disabled, btn(m, 'ask').disabled], [false, false]);
  assert.equal(key(m, { shiftKey: true }).defaultPrevented, false, 'Shift+Enter is the browser\'s new line');
  key(m);
  await flush();
  assert.deepEqual(counts(m), [1, 0]);
  type(m, 'Again');
  click(m, btn(m, 'send'));
  await flush();
  assert.deepEqual(counts(m), [2, 0]);
  for (const init of [{ ctrlKey: true }, { metaKey: true }]) { type(m, 'Jenny?'); key(m, init); await flush(); }
  type(m, 'Jenny, by button');
  click(m, btn(m, 'ask'));
  await flush();
  assert.deepEqual(counts(m), [2, 3]);
});

test('4a row 3: a picked model missing with no nodes keeps Send, which posts once; Ask Jenny is greyed with the model\'s reason and Ctrl+Enter does not ask', async (t) => {
  const m = mount(t, { gpus: EMPTY, open: picked('qwen-gone') });
  await flush();
  type(m, 'Ordinary text');
  const why = 'qwen-gone is offline. Pick another model or use the team default.';
  assert.deepEqual(state(btn(m, 'ask')), [true, why, why]);
  assert.equal(btn(m, 'send').disabled, false);
  key(m, { ctrlKey: true });
  click(m, btn(m, 'ask'));
  await flush();
  assert.deepEqual(counts(m), [0, 0]);
  key(m);
  await flush();
  assert.deepEqual(counts(m), [1, 0]);
  type(m, 'By click');
  click(m, btn(m, 'send'));
  await flush();
  assert.deepEqual(counts(m), [2, 0]);
});

test('4a row 4: Automatic with a known empty pool keeps Send; Ctrl+Enter and Ask Jenny are blocked with what to do, said in the box', async (t) => {
  const m = mount(t, { gpus: EMPTY });
  await flush();
  type(m, 'Can you help?');
  assert.deepEqual(state(btn(m, 'ask')), [true, NOBODY, NOBODY]);
  assert.equal(btn(m, 'send').disabled, false);
  key(m, { ctrlKey: true });
  click(m, btn(m, 'ask'));
  await flush();
  assert.deepEqual(counts(m), [0, 0]);
  assert.equal(m.q('[data-conv-box="below"] [role="status"]').textContent, NOBODY, 'the blocked key says why');
  assert.equal(field(m).value, 'Can you help?');
  key(m);
  await flush();
  assert.deepEqual(counts(m), [1, 0]);
});

test('4a row 5: "@Jenny Hello" with an empty pool: Enter and the primary Ask Jenny dispatch nothing, never to people; the reason is shown', async (t) => {
  const m = mount(t, { gpus: EMPTY });
  await flush();
  type(m, '@Jenny Hello');
  const primary = btn(m, 'send');
  assert.deepEqual([primary.textContent, ...state(primary)], ['Ask Jenny', true, NOBODY, NOBODY]);
  assert.equal(btn(m, 'ask'), null);
  key(m);
  click(m, primary);
  await flush();
  assert.deepEqual(counts(m), [0, 0]);
  assert.equal(rule(m).textContent, NOBODY);
  assert.equal(field(m).value, '@Jenny Hello');
});

test('4a row 6 and X1: the host offline greys both; the text stays; the footer says the draft is here and to send it on reconnect; nothing fires later', async (t) => {
  const m = mount(t, { gpus: READY, teamState: 'offline' });
  await flush();
  type(m, 'While away');
  const words = 'Offline. Your draft is here. Send it when the team reconnects.';
  assert.deepEqual(state(btn(m, 'send')), [true, words, words]);
  assert.deepEqual(state(btn(m, 'ask')), [true, words, words]);
  key(m);
  key(m, { ctrlKey: true });
  click(m, btn(m, 'send'));
  await flush();
  assert.deepEqual([counts(m), field(m).value, rule(m).textContent], [[0, 0], 'While away', words]);
  const slow = mount(t, { gpus: READY, teamState: 'reconnecting' });
  await flush();
  assert.equal(rule(slow).textContent, 'Reconnecting. Your draft is here. Send it when the team is back.');
});

test('a GPU list not read yet holds nothing (it can stay unread for good): Send posts and Ctrl+Enter asks, the host answers', async (t) => {
  const m = mount(t);
  await flush();
  type(m, 'Hi');
  assert.equal(btn(m, 'ask').disabled, false);
  key(m);
  await flush();
  assert.deepEqual(counts(m), [1, 0]);
  type(m, 'Now?');
  key(m, { ctrlKey: true });
  await flush();
  assert.deepEqual(counts(m), [1, 1]);
});

test('the Board\'s single Send asks Jenny and is greyed on an empty draft and an offline model; Enter does nothing then', async (t) => {
  const onBoard = { id: () => '', hint: '', viewers: () => '' };
  const send = (m) => m.q('[data-conv-box="bar"] [data-project-action="send"]');
  const ok = mount(t, { gpus: READY, board: onBoard });
  await flush();
  assert.deepEqual(state(send(ok)), [true, 'Type a message first.', 'Type a message first.']);
  key(ok);
  type(ok, 'Board question');
  assert.deepEqual(state(send(ok)), [false, 'Ask Jenny (Enter)', '']);
  key(ok);
  await flush();
  assert.deepEqual(counts(ok), [0, 1], 'Enter on the Board asks');
  assert.equal(ok.q('.team-composer__meta-foot'), null, 'the Board keeps its in-bar hint');
  const m = mount(t, { gpus: EMPTY, open: picked('qwen-gone'), board: onBoard });
  await flush();
  type(m, 'Board question');
  assert.deepEqual(state(send(m)).slice(0, 2), [true, 'qwen-gone is offline. Pick another model or use the team default.']);
  key(m);
  click(m, send(m));
  await flush();
  assert.deepEqual(counts(m), [0, 0]);
});

test('C4/C5: the footer rule keeps the described-by id and status role; the privacy line stands beside it; @Jenny toggles the asking cue on the same field', async (t) => {
  const m = mount(t, { gpus: READY });
  await flush();
  const foot = m.q('.team-composer-root > .team-composer + .team-composer__meta-foot');
  assert.ok(foot, 'directly after the box');
  assert.deepEqual([rule(m).id, rule(m).getAttribute('role')], [field(m).getAttribute('aria-describedby').split(' ')[0], 'status']);
  assert.equal(foot.querySelector('.team-conv__standing[data-standing="true"]').textContent, 'The team host and the member whose PC answers can read this conversation.');
  const shell = m.q('.team-composer');
  const input = field(m);
  type(m, '@Jenny look');
  assert.deepEqual([shell.classList.contains('team-composer--asking'), shell.dataset.askingJenny, rule(m).textContent], [true, 'true', 'Enter asks Jenny']);
  type(m, 'look');
  assert.deepEqual([shell.classList.contains('team-composer--asking'), shell.hasAttribute('data-asking-jenny'), rule(m).textContent], [false, false, 'Enter sends · Ctrl+Enter asks Jenny']);
  type(m, '@Jenny again');
  assert.equal(field(m), input, 'the same field through every redraw');
  assert.ok(btn(m, 'send').querySelector('.team-ask-btn__icon svg'), 'the sparkle survives a repeated change of destination');
});

test('X7: references go with Send, files with Ask Jenny, each group labelled; after a refused ask, a sent ask and a post, the right chips remain', async (t) => {
  let refuse = true;
  const m = mount(t, { gpus: READY, answers: { chatAttachPick: { ok: true, files: [{ name: 'shot.png', type: 'image/png', size: 3, bytes: [1, 2, 3] }] }, conversationAttach: { ok: true, attachment: { id: 'att_one' } },
    conversationSend: () => (refuse ? { ok: false, error: { reason: 'team_queue_full' } } : { ok: true }) } });
  await flush();
  click(m, btn(m, 'send').closest('.team-composer').querySelector('[data-project-action="attach"]'));
  await flush();
  await flush();
  const labels = () => [...m.root.querySelectorAll('[data-conv-box="staged"] .team-staged__dest')].map((el) => el.textContent);
  assert.deepEqual(labels(), ['With Ask Jenny']);
  assert.doesNotMatch(m.q('[data-conv-box="staged"]').textContent, /team|teammates|everyone/i, 'nothing says the file is shared with people');
  type(m, 'What is in this screenshot?');
  click(m, btn(m, 'ask'));
  await flush();
  assert.equal(m.root.querySelectorAll('[data-conv-box="staged"] .attachment-chip').length, 1, 'refused: the file stays');
  refuse = false;
  click(m, btn(m, 'ask'));
  await flush();
  assert.deepEqual([m.sent('conversationSend').pop().attachment_ids, m.root.querySelectorAll('[data-conv-box="staged"] .attachment-chip').length, labels()], [['att_one'], 0, []]);
});
