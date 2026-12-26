'use strict';

// The strip's rows for messages another device put in this chat's line (row 277 G8).
// new-test-file: renderer-durable-send.test.js is at the line cap.

const assert = require('node:assert/strict');
const test = require('node:test');
const { summary, queueHarness } = require('./helpers/durable-send-queue-harness');

test('a message another device put in line shows here, is taken back from here, and leaves when it starts (row 277 G8)', async t => {
  let work = [];
  const cancelled = [];
  const { h } = queueHarness(t, { snapshot: () => ({ ok: true, next_cursor: null, work }),
    getWork: ({ work_id: id }) => ({ ok: true, work: { ...work.find(row => row.work_id === id), prompt_preview: 'From the phone', user_message: true } }),
    cancel: payload => { cancelled.push(payload); work = []; return { ok: true, cleanup_confirmed: true }; } });
  const sends = h.state.runtimeSendController;
  await sends.refreshSessionRows('session-1');
  assert.deepEqual(sends.listPending('session-1'), []);
  work = [summary(3, { work_id: 'work_phone' })];
  await sends.refreshSessionRows('session-1');
  assert.deepEqual(sends.listPending('session-1'), [], 'the rows read a moment ago still stand');
  await sends.refreshSessionRows('session-1', { fresh: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sends.listPending('session-1').map(row => [row.key, row.prompt, row.status, row.elsewhere]), [['work:work_phone', 'From the phone', 'pending', true]]);
  assert.equal(await sends.withdraw('work:work_phone'), true);
  assert.equal(cancelled[0].work_id, 'work_phone');
  assert.deepEqual(sends.listPending('session-1'), []);
  work = [summary(4, { work_id: 'work_phone2' })];
  await sends.refreshSessionRows('session-1', { fresh: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sends.listPending('session-1').length, 1);
  work = [summary(4, { work_id: 'work_phone2', status: 'running' })];
  await sends.refreshPending();
  assert.deepEqual(sends.listPending('session-1'), [], 'the poll follows it with nothing of its own waiting');
});

test('only messages of another device get a row, with their whole text and as they were last written (row 277 G8)', async t => {
  let work = [summary(3, { work_id: 'work_check' }), summary(4, { work_id: 'work_phone' })];
  let text = 'x'.repeat(300);
  const { h } = queueHarness(t, { snapshot: () => ({ ok: true, next_cursor: null, work }),
    getWork: ({ work_id: id }) => ({ ok: true, work: { ...work.find(row => row.work_id === id), prompt_preview: text.slice(0, 120), waiting_text: text, user_message: id !== 'work_check' } }) });
  const sends = h.state.runtimeSendController;
  const read = async () => { await sends.refreshSessionRows('session-1', { fresh: true }); await new Promise(resolve => setImmediate(resolve)); };
  await read();
  assert.deepEqual(sends.listPending('session-1').map(row => [row.workId, row.prompt]), [['work_phone', text]], "Jenny's own waiting check is no message");
  text = 'Shorter now';
  work = [work[0], { ...work[1], revision: work[1].revision + 1 }];
  await read();
  assert.deepEqual(sends.listPending('session-1').map(row => row.prompt), ['Shorter now']);
});

test('a message of this window that a phone rewrote becomes the phone\'s, and one taken back leaves no ghost (row 277 G8)', async t => {
  let work = [];
  let rewritten = false;
  const { h } = queueHarness(t, { snapshot: () => ({ ok: true, next_cursor: null, work }),
    getWork: ({ work_id: id }) => ({ ok: true, work: { ...work.find(row => row.work_id === id), prompt_preview: 'New words', waiting_text: 'New words', user_message: true, rewritten } }),
    cancel: () => ({ ok: true, cleanup_confirmed: true }) });
  const sends = h.state.runtimeSendController;
  const settle = async () => { for (let turn = 0; turn < 4; turn += 1) await new Promise(resolve => setImmediate(resolve)); };
  const read = async () => { await sends.refreshSessionRows('session-1', { fresh: true }); await settle(); };
  await h.controller.startPromptSend('Old words');
  const [own] = sends.listPending('session-1');
  work = [summary(3, { work_id: own.workId, turn_id: own.turnId })];
  await read();
  assert.deepEqual(sends.listPending('session-1').map(row => row.prompt), ['Old words']);
  rewritten = true;
  work = [{ ...work[0], revision: work[0].revision + 1 }];
  await read();
  assert.deepEqual(sends.listPending('session-1').map(row => [row.workId, row.prompt, row.elsewhere]), [[own.workId, 'New words', true]]);

  rewritten = false;
  await h.controller.startPromptSend('Another');
  const mine = sends.listPending('session-1').find(row => !row.elsewhere);
  work = [...work, summary(5, { work_id: mine.workId, turn_id: mine.turnId })];
  await read();
  assert.equal(await sends.withdraw(mine.key), true);
  assert.deepEqual(sends.listPending('session-1').map(row => row.workId), [own.workId], 'the rows still say it waits');
});
