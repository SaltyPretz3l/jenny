'use strict';

// new-test-file: your own message in a Project Chat while the host has not answered is a new surface
// (renderer-team-project-outbox.js); both conversation suites are at the test-file line cap. Also the open file panes
// hearing of a write as it happens.

const test = require('node:test');
const assert = require('node:assert/strict');

const { P1, S1, MAYA, DOT, message, snapshot, flush } = require('./helpers/team-project-renderer-host');
const { mount, box, field, type } = require('./helpers/team-conversation-mount');

const READY = { nodes: [{ node_id: 'node_maya', member_id: MAYA, label: 'Maya PC', online: true, paused: false, busy_slots: 0, models: [{ name: 'qwen3' }] }] };
const open = (over = {}) => ({ ok: true, snapshot: snapshot({ messages: [], ...over }) });
const team = (id, content, clientId, by = DOT) => message(id, 'user', content, { kind: 'team_message', author: { kind: 'member', member_id: by }, client_message_id: clientId, mentions: [], timestamp: new Date().toISOString() });
const click = (m, el) => el.dispatchEvent(new m.window.MouseEvent('click', { bubbles: true, cancelable: true }));
const enter = (m, text, ctrl = false) => { type(m, text); field(m).dispatchEvent(new m.window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: ctrl, bubbles: true, cancelable: true })); };
const rows = (m) => [...m.root.querySelectorAll('.team-conv__scroll .team-msg')];
const texts = (m) => rows(m).map((r) => r.querySelector('.team-msg__text').textContent.trim());
const waiting = (m) => [...m.root.querySelectorAll('.team-msg[data-pending="true"]')];
const push = (m, over) => m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ messages: [], ...over }) });
// Answers the test gives by hand, in order of the calls.
function later() {
  const out = [];
  return { answer: () => new Promise((resolve) => out.push(resolve)), give: async (value) => { out.shift()(value); await flush(); } };
}

test('P2: a message shows at once in its normal row and the box empties; the answer then the snapshot replace it in place', async (t) => {
  const post = later();
  const m = mount(t, { open: open(), answers: { conversationMessagePost: post.answer } });
  await flush();
  enter(m, 'Ship it');
  assert.equal(field(m).value, '');
  assert.deepEqual(texts(m), ['Ship it']);
  assert.equal(waiting(m).length, 1);
  assert.equal(waiting(m)[0].querySelector('.team-queued').textContent, 'Sending');
  assert.equal(m.q('.team-conv__hero'), null);
  const [{ client_message_id: id }] = m.sent('conversationMessagePost');
  await post.give({ ok: true, message_id: 'm9' });
  assert.equal(waiting(m).length, 1, 'still the waiting row until the message is held');
  push(m, { messages: [team('m9', 'Ship it', id)] });
  assert.deepEqual([texts(m), waiting(m).length, rows(m)[0].dataset.messageId], [['Ship it'], 0, 'm9']);
});

test('P2: a snapshot that arrives before the answer replaces the row, and the answer adds none', async (t) => {
  const post = later();
  const m = mount(t, { open: open(), answers: { conversationMessagePost: post.answer } });
  await flush();
  enter(m, 'Ship it');
  push(m, { messages: [team('m9', 'Ship it', m.sent('conversationMessagePost')[0].client_message_id)] });
  assert.deepEqual([texts(m), waiting(m).length], [['Ship it'], 0]);
  await post.give({ ok: true, message_id: 'm9' });
  assert.deepEqual([texts(m), waiting(m).length], [['Ship it'], 0]);
});

test('P2: the same text twice gives two rows, each replaced by its own message', async (t) => {
  const post = later();
  const m = mount(t, { open: open(), answers: { conversationMessagePost: post.answer } });
  await flush();
  enter(m, 'again');
  enter(m, 'again');
  assert.deepEqual(texts(m), ['again', 'again']);
  const ids = m.sent('conversationMessagePost').map((p) => p.client_message_id);
  assert.notEqual(ids[0], ids[1]);
  push(m, { messages: [team('m1', 'again', ids[0])] });
  assert.deepEqual([texts(m), waiting(m).length], [['again', 'again'], 1]);
  push(m, { messages: [team('m1', 'again', ids[0]), team('m2', 'again', ids[1])] });
  assert.deepEqual([texts(m), waiting(m).length], [['again', 'again'], 0]);
});

test('P2: a refused message stays a row that says why, and is not in the box too; Retry repeats the same id; Delete gives the words back', async (t) => {
  const post = later();
  const m = mount(t, { open: open(), answers: { conversationMessagePost: post.answer } });
  await flush();
  enter(m, 'Ship it');
  await post.give({ ok: false, error: { code: 'CMP-HOST-0001', reason: 'role_forbidden' } });
  assert.equal(field(m).value, '');
  assert.match(waiting(m)[0].querySelector('.team-failed').textContent, /^Not sent\. /);
  assert.match(m.q('[data-conv-region="arrivals"]').textContent, /^Not sent\. /, 'said once to a screen reader');
  click(m, m.q('[data-project-action="outbox-retry"]'));
  const sent = m.sent('conversationMessagePost');
  assert.equal(sent.length, 2);
  assert.equal(sent[1].client_message_id, sent[0].client_message_id);
  assert.equal(rows(m).length, 1);
  await post.give({ ok: false, error: { reason: 'role_forbidden' } });
  click(m, m.q('[data-project-action="outbox-delete"]'));
  assert.deepEqual([rows(m).length, field(m).value], [0, 'Ship it']);
});

test('P2: a refusal while something new is typed keeps the new text; the failed row keeps the old; Delete drops it', async (t) => {
  const post = later();
  const m = mount(t, { open: open(), answers: { conversationMessagePost: post.answer } });
  await flush();
  enter(m, 'old words');
  type(m, 'new words');
  await post.give({ ok: false, error: { reason: 'role_forbidden' } });
  assert.equal(field(m).value, 'new words');
  assert.deepEqual(texts(m), ['old words']);
  click(m, m.q('[data-project-action="outbox-delete"]'));
  assert.deepEqual([texts(m), field(m).value, m.sent('conversationMessagePost').length], [[], 'new words', 1]);
});

test('P2: an ask shows at once and is matched by the turn the answer names; while Jenny runs it waits in Next up alone', async (t) => {
  const send = later();
  const m = mount(t, { open: open(), gpus: READY, answers: { conversationSend: send.answer } });
  await flush();
  enter(m, 'Why?', true);
  assert.deepEqual([texts(m), field(m).value, waiting(m).length], [['Why?'], '', 1]);
  await send.give({ ok: true, turn_id: 'turn_1' });
  push(m, { messages: [message('u1', 'user', 'Why?', { author: { kind: 'member', member_id: DOT }, turn_id: 'turn_1' })] });
  assert.deepEqual([texts(m)[0], waiting(m).length], ['Why?', 0]);
  m.event('chat_stream', { stream_id: 'stream_1', event: { type: 'started' } });
  enter(m, 'And then?', true);
  assert.equal(field(m).value, '');
  assert.equal(waiting(m).length, 0, 'not in the log too');
  await send.give({ ok: false, error: { reason: 'queue_full' } });
  assert.deepEqual([waiting(m).length, field(m).value], [0, 'And then?'], 'a refused one is back in the box, to put right');
});

test('P2: files leave the box with the ask and come back on a refusal; a second ask does not take them again', async (t) => {
  const send = later();
  const m = mount(t, { open: open(), gpus: READY, answers: { conversationSend: send.answer,
    chatAttachPick: { ok: true, files: [{ name: 'shot.png', type: 'image/png', size: 3, bytes: [1, 2, 3] }] }, conversationAttach: { ok: true, attachment: { id: 'att_one' } } } });
  await flush();
  click(m, m.q('[data-project-action="attach"]'));
  await flush();
  const chip = () => m.q('[data-conv-box="staged"] .attachment-chip');
  assert.ok(chip());
  enter(m, 'Look', true);
  assert.equal(chip().hasAttribute('data-in-flight'), true);
  enter(m, 'And this', true);
  assert.deepEqual(m.sent('conversationSend').map((p) => p.attachment_ids), [['att_one'], undefined]);
  await send.give({ ok: false, error: { reason: 'role_forbidden' } });
  assert.equal(chip().hasAttribute('data-in-flight'), false);
  click(m, m.q('[data-project-action="attach-remove"]')); // the held list outlives the view
});

test('P2: an ask the log already holds is not given back when its request fails; older words like it are not it', async (t) => {
  const send = later();
  const mine = (id, over = {}) => message(id, 'user', 'continue', { author: { kind: 'member', member_id: DOT }, ...over });
  const other = message('m5', 'user', 'hello', { author: { kind: 'member', member_id: MAYA } });
  const m = mount(t, { open: open({ messages: [other] }), gpus: READY, answers: { conversationSend: send.answer } });
  await flush();
  enter(m, 'continue', true);
  push(m, { messages: [mine('m1'), other] });
  assert.equal(waiting(m).length, 1, 'an older page with the same words is not this one');
  push(m, { messages: [mine('m1'), other, mine('m7', { turn_id: 'turn_7' })] });
  assert.equal(waiting(m).length, 0);
  await send.give({ ok: false, error: { reason: 'timeout' } });
  assert.deepEqual([field(m).value, waiting(m).length], ['', 0], 'asking again would run Jenny twice');
});

for (const [error, back] of [
  [{ code: 'CMP-HOST-0409', reason: 'queue_full' }, 'continue'],
  [{ code: 'invalid_request', reason: 'team_answer_invalid' }, ''], // perhaps a yes this Jenny could not read
]) test(`JB-372: the same words from another device do not swallow an ask the host refused (${error.reason})`, async (t) => {
  const send = later();
  const m = mount(t, { open: open({ messages: [] }), gpus: READY, answers: { conversationSend: send.answer } });
  await flush();
  enter(m, 'continue', true);
  push(m, { messages: [message('m7', 'user', 'continue', { author: { kind: 'member', member_id: DOT }, turn_id: 'turn_7' })] });
  assert.equal(waiting(m).length, 0);
  await send.give({ ok: false, error });
  assert.equal(field(m).value, back);
});

test('P2: leaving the chat and coming back keeps a message on its way, and nothing is sent twice', async (t) => {
  const post = later();
  const first = mount(t, { open: open(), answers: { conversationMessagePost: post.answer } });
  await flush();
  enter(first, 'Still going');
  first.restore();
  const m = mount(t, { open: open(), answers: {}, keepView: true });
  await flush();
  assert.deepEqual([texts(m), waiting(m).length, field(m).value], [['Still going'], 1, '']);
  await post.give({ ok: false, error: { reason: 'role_forbidden' } });
  assert.deepEqual([texts(m), field(m).value], [['Still going'], '']);
  assert.equal(m.sent('conversationMessagePost').length, 0);
  assert.equal(first.sent('conversationMessagePost').length, 1);
  click(m, m.q('[data-project-action="outbox-delete"]'));
});

test('P1: a write is told to the file panes once per burst, 300 ms after the last; a host that says nothing is told at the turn\'s end', async (t) => {
  const m = mount(t, { open: open() });
  await flush();
  let told = 0;
  m.window.document.addEventListener('team:files-changed', () => { told += 1; });
  const stream = (kind, extra) => m.event('chat_stream', { stream_id: 'stream_1', event: { type: kind, ...extra } });
  const wrote = (project = P1) => m.conv.update({ type: 'changes', team_id: m.sent('conversationOpen')[0].team_id, project_id: project, session_id: S1, paths: ['a.md'] });
  stream('started');
  stream('tool_result', { call_id: 'c1', tool_name: 'write_file' });
  wrote('project_zzzzzzzzzzzz');
  wrote();
  m.advance(200);
  wrote();
  m.advance(299);
  assert.equal(told, 0);
  m.advance(1);
  assert.equal(told, 1);
  stream('complete');
  m.advance(1000);
  assert.equal(told, 1, 'no second read at the end');
  stream('started');
  stream('tool_result', { call_id: 'c2', tool_name: 'edit_file' });
  stream('complete');
  assert.equal(told, 2);
});

test('the box readout stays quiet after a send', async (t) => {
  const m = mount(t, { open: open() });
  await flush();
  enter(m, 'hello');
  await flush();
  assert.doesNotMatch(box(m), /could not|Not sent/);
});

test('Retry never sends a picture that was marked up after the ask failed (row 279)', async (t) => {
  const send = later();
  const asked = [];
  globalThis.rendererPictureMarkupController = { markUpBlob: async (request) => { asked.push(request); return true; } };
  t.after(() => { delete globalThis.rendererPictureMarkupController; });
  let uploads = 0;
  const m = mount(t, { open: open(), gpus: READY, answers: { conversationSend: send.answer,
    chatAttachPick: { ok: true, files: [{ name: 'bank.png', type: 'image/png', size: 3, bytes: [1, 2, 3] }] },
    conversationAttach: () => ({ ok: true, attachment: { id: 'att_' + (uploads += 1) } }) } });
  await flush();
  click(m, m.q('[data-project-action="attach"]'));
  await flush();
  enter(m, 'What is this?', true);
  await flush(); // the picture uploads now (JB-662)
  type(m, 'new words');
  assert.deepEqual(m.sent('conversationSend')[0].attachment_ids, ['att_1']);
  await send.give({ ok: false, error: { reason: 'team_not_connected' } });
  click(m, m.q('[data-project-action="attach-markup"]'));
  await asked[0].onDone({ blob: new Blob([new Uint8Array([9])], { type: 'image/png' }), name: 'Picture.png', mimeType: 'image/png', marks: [{ type: 'cover' }] });
  await flush();
  click(m, m.q('[data-project-action="outbox-retry"]'));
  await flush();
  assert.equal(m.sent('conversationSend').length, 1, 'the uncovered picture is not sent');
  assert.match(m.root.textContent, /Not sent: its files have changed/);
});
