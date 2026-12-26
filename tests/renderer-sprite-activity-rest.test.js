// new-test-file: tests/renderer-sprite-activity.test.js is at 583 lines (row 206 C6)
'use strict';

// Row 206 C6: the sprite parks beside the last row of the running turn (the steady line), and is
// not drawn once the turn has finished and its closing shape has played. Its column stays.
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock } = test;
const { JSDOM } = require('jsdom');

const { createHarness } = require('./helpers/thinking-pipeline-harness');
const { resolveSpriteRow, resolveSpriteTop } = require('../renderer/chat/renderer-sprite-activity');

const SESSION = 'session-1';
const USER = { id: 'u1', role: 'user', status: 'complete', content: 'Hello', turn_id: 'turn-1' };
const DONE_AND_REST_MS = 2200; // settle + draw + hold + rest morph, with slack

const liveMessages = () => [{ ...USER }, { id: 'a1', role: 'assistant', status: 'streaming', content: 'Working' }];
const settledMessages = () => [{ ...USER }, { id: 'a1', role: 'assistant', status: 'complete', content: 'Done' }];

// The morph reads the window's timers when the pipeline is built, so the mock goes first.
function build(options) {
  mock.timers.reset(); // a failed case may have left it on
  mock.timers.enable({ apis: ['setTimeout'] });
  return createHarness(options);
}

function close(harness) {
  harness.pipeline.dispose();
  harness.dom.window.close();
  mock.timers.reset();
}

function startTurn(harness) {
  harness.setLifecycle(SESSION, 'streaming');
  harness.multiStream.streams.set(SESSION, 'stream-1');
  // An approval is shown at once, so the turn has a form without waiting a second for it.
  harness.state.pendingToolApprovals.set('ap1', { approvalId: 'ap1', callId: 'c1', sessionId: SESSION });
}

function finishTurn(harness) {
  harness.setLifecycle(SESSION, '');
  harness.multiStream.streams.delete(SESSION);
  harness.multiStream.finalized.add('stream-1');
  harness.multiStream.settled.add('stream-1');
  harness.state.pendingToolApprovals.clear();
  harness.messages[1].status = 'complete';
}

function pass(harness) {
  harness.pipeline.updateAssistantSpritePosition();
  harness.scheduler.flushNext();
}

const isDrawn = (harness) => harness.layer.classList.contains('visible');
const requested = (harness) => harness.sprite.dataset.spriteActivity;
const dotActivity = (host) => host.querySelector('.chat-sprite-dot').getAttribute('data-activity');
const settle = () => new Promise((resolve) => setImmediate(resolve));
// The mock clock runs a timer set inside a tick from the end of that tick, so it is stepped.
function advance(ms) {
  for (let left = ms; left > 0; left -= 50) mock.timers.tick(Math.min(50, left));
}

function addTurn(harness, userId, assistantId) {
  const doc = harness.dom.window.document;
  for (const id of [userId, assistantId]) {
    const node = doc.createElement('article');
    node.dataset.messageId = id;
    node.className = 'chat-entry';
    node.getBoundingClientRect = () => ({ top: 300, left: 60, right: 500, bottom: 360, width: 440, height: 60 });
    doc.getElementById('timeline').appendChild(node);
  }
  harness.messages.push(
    { id: userId, role: 'user', status: 'complete', content: 'Again', turn_id: 'turn-2' },
    { id: assistantId, role: 'assistant', status: 'streaming', content: 'Working' },
  );
}

// ---- Parking: the sprite follows the last row only. ----

function turnList({ withSteadyLine = true } = {}) {
  const { window } = new JSDOM(`<!doctype html><body><div id="target"><div class="turn-row-list" data-turn-live="true">
    <div class="chat-row" data-row-id="t1:note" data-row-kind="assistant_text"><p>A note that finished.</p></div>
    <div class="chat-row" data-row-id="t1:answer" data-row-kind="assistant_text"><p>The answer so far.</p></div>
    ${withSteadyLine ? `<div class="chat-row" data-row-id="t1:now_line" data-row-kind="now_line">
      <div class="turn-activity-row now-line" data-steady-line="true"><span class="turn-activity-label">Reading a file</span></div>
      <div class="now-window" data-now-window="true"><p>The thought, open.</p></div></div>` : ''}
  </div></body>`);
  for (const row of window.document.querySelectorAll('.chat-row')) row.getClientRects = () => [{ width: 400, height: 24 }];
  return { window, target: window.document.getElementById('target'), rows: [...window.document.querySelectorAll('.chat-row')] };
}

test('the sprite sits beside the steady line, the last row of the running turn', () => {
  const { window, target, rows } = turnList();
  assert.equal(resolveSpriteRow(target), rows[2]);
  assert.equal(resolveSpriteRow(target).getAttribute('data-row-kind'), 'now_line');
  window.close();
});

test('with no steady line drawn the sprite follows the note or answer that streams', () => {
  const { window, target, rows } = turnList({ withSteadyLine: false });
  assert.equal(resolveSpriteRow(target), rows[1]);
  window.close();
});

test('a finished turn that ended on an error puts its mark beside the error card, and nowhere else', () => {
  const { window, target, rows } = turnList({ withSteadyLine: false });
  const list = target.querySelector('.turn-row-list');
  list.removeAttribute('data-turn-live');
  assert.equal(resolveSpriteRow(target), target, 'no error: the turn itself');
  rows[1].innerHTML = '<div class="chat-error-row"><div class="chat-error-card chat-error-card--danger"><span>Model stopped</span></div></div>';
  const card = rows[1].querySelector('.chat-error-card');
  assert.equal(resolveSpriteRow(target), card);
  card.classList.add('chat-error-card--settled');
  assert.equal(resolveSpriteRow(target), target, 'a retry replaced it');
  window.close();
});

test('the sprite is measured on the steady line itself, not on the thinking window under it', () => {
  const { window, rows } = turnList();
  const asked = [];
  globalThis.rendererRenderPipelineThreadDomUtils = { firstTextLineCenter: (element) => { asked.push(element); return 140; } };
  try {
    const top = resolveSpriteTop(rows[2], { top: 100 }, 10, 30);
    assert.equal(asked.length, 1);
    assert.ok(asked[0].matches('.turn-activity-row.now-line'), 'the line is measured');
    assert.equal(rows[2].querySelector('.now-window').contains(asked[0]), false);
    assert.equal(top, 140 - 15 - 10);
  } finally {
    delete globalThis.rendererRenderPipelineThreadDomUtils;
    window.close();
  }
});

// ---- Rest: not drawn once the turn has finished and its closing shape has played. ----

test('a settled turn is not drawn at once: a chat opened later, or a turn that finished out of sight', () => {
  const harness = build({ messages: settledMessages() });
  pass(harness);
  assert.equal(harness.layer.dataset.suppressionReason, 'rest');
  assert.equal(isDrawn(harness), false);
  assert.equal(harness.sprite.hasAttribute('data-sprite-activity'), false);
  pass(harness);
  assert.equal(harness.layer.dataset.suppressionReason, 'rest', 'a later pass leaves it hidden');
  close(harness);
});

test('a turn the person watched finish plays its closing shape, then the sprite is hidden', () => {
  const harness = build({ messages: liveMessages() });
  startTurn(harness);
  pass(harness);
  assert.equal(requested(harness), 'approve');
  assert.equal(isDrawn(harness), true);

  finishTurn(harness);
  pass(harness);
  assert.equal(requested(harness), 'done');
  assert.equal(dotActivity(harness.sprite), 'done', 'the closing shape shows at once');
  advance(1000);
  pass(harness);
  assert.equal(requested(harness), 'rest', 'a pass during the hold derives rest');
  assert.equal(isDrawn(harness), true, 'but the sprite stays drawn until the check has played');
  assert.equal(dotActivity(harness.sprite), 'done');

  advance(DONE_AND_REST_MS - 1000);
  assert.equal(harness.layer.dataset.suppressionReason, 'rest');
  assert.equal(isDrawn(harness), false);
  pass(harness);
  assert.equal(harness.layer.dataset.suppressionReason, 'rest', 'a pass after the hide keeps it hidden');
  assert.equal(isDrawn(harness), false);
  close(harness);
});

test('hiding at rest resets the jump control\'s copy, as other hides do', async () => {
  const harness = build({ messages: liveMessages(), jumpControl: true });
  harness.jumpButton.dataset.visible = 'true';
  await settle();
  startTurn(harness);
  pass(harness);
  assert.equal(dotActivity(harness.jumpButton), 'approve');
  finishTurn(harness);
  pass(harness);
  assert.equal(dotActivity(harness.jumpButton), 'done');
  // A copy that sleeps keeps its form: only the hide's reset takes it back to rest.
  harness.jumpButton.dataset.visible = 'false';
  await settle();
  advance(DONE_AND_REST_MS);
  assert.equal(harness.layer.dataset.suppressionReason, 'rest');
  assert.equal(dotActivity(harness.jumpButton), 'rest');
  close(harness);
});

test('stopped and error keep showing: they carry information', () => {
  const failed = build({ messages: liveMessages() });
  startTurn(failed);
  pass(failed);
  finishTurn(failed);
  failed.messages[1].status = 'error';
  pass(failed);
  assert.equal(requested(failed), 'error');
  assert.equal(isDrawn(failed), true);
  assert.equal(failed.layer.dataset.suppressionReason, undefined);
  advance(DONE_AND_REST_MS);
  pass(failed);
  assert.equal(isDrawn(failed), true, 'still shown long after');
  close(failed);

  const stopped = build({ messages: liveMessages() });
  stopped.multiStream.finalized.add('stream-1');
  stopped.messages[1].streamId = 'stream-1';
  pass(stopped);
  assert.equal(requested(stopped), 'stopped');
  assert.equal(isDrawn(stopped), true);
  advance(DONE_AND_REST_MS);
  pass(stopped);
  assert.equal(isDrawn(stopped), true);
  close(stopped);
});

test('a new turn in the same chat shows the sprite again, landing in place', () => {
  const harness = build({ messages: settledMessages() });
  pass(harness);
  assert.equal(isDrawn(harness), false);

  addTurn(harness, 'u2', 'a2');
  harness.setLifecycle(SESSION, 'streaming');
  harness.multiStream.streams.set(SESSION, 'stream-2');
  harness.state.pendingToolApprovals.set('ap2', { approvalId: 'ap2', callId: 'c2', sessionId: SESSION });
  pass(harness);
  assert.equal(isDrawn(harness), true);
  assert.equal(harness.layer.dataset.suppressionReason, undefined);
  assert.equal(harness.sprite.hasAttribute('data-sprite-glide'), false, 'no glide from the old position');
  assert.equal(requested(harness), 'approve');
  close(harness);
});

test('each chat pane hides and shows its own sprite', () => {
  const paneA = build({ messages: settledMessages() });
  const paneB = createHarness({
    messages: liveMessages(), state: paneA.state, multiStream: paneA.multiStream, paneSessionId: 'session-2',
  });
  paneB.setLifecycle('session-2', 'streaming');
  paneB.multiStream.streams.set('session-2', 'stream-2');
  paneA.state.pendingToolApprovals.set('ap2', { approvalId: 'ap2', callId: 'c2', sessionId: 'session-2' });
  pass(paneA);
  pass(paneB);
  assert.equal(paneA.layer.dataset.suppressionReason, 'rest');
  assert.equal(isDrawn(paneA), false);
  assert.equal(isDrawn(paneB), true);
  assert.equal(requested(paneB), 'approve');
  paneB.pipeline.dispose();
  paneB.dom.window.close();
  close(paneA);
});
