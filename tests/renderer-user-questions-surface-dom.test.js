'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererApp, waitForUi } = require('./helpers/renderer-shell-harness');
const { JSDOM } = require('jsdom');
const { renderUserQuestionsBlock } = require('../renderer/chat/renderer-user-questions-block');
const { createTranscriptEventBindings } = require('../renderer/chat/renderer-chat-event-transcript-bindings');
const { buildManagedSidecarChatSendOptions } = require('../services/backend/electron-tool-bridge');
const askUser = require('../services/tools/builtin/ask-user-tool');
const { answerUserQuestions, hasPendingUserQuestions } = require('../services/backend/backend-chat-stream');

test('managed ask_user opens and answers its panel with distinct logical turn and stream IDs', async t => {
  const sessionId = 'session-question-runtime';
  const streamId = 'stream-question-runtime';
  const turnId = 'turn-question-runtime';
  const controller = new AbortController();
  const emitted = []; const deliveries = [];
  let shell;
  const service = {
    currentModel: 'replay-model', pendingUserQuestions: new Map(),
    emit(name, payload) {
      assert.equal(name, 'chat-stream');
      emitted.push(payload); deliveries.push(shell.__emitChat(payload));
    },
    toolExecutor: {
      executePreApproved({ callId, input }, context) {
        return askUser.execute(input, { ...context, callId });
      },
    },
  };
  const app = await loadRendererApp({ shell: { chat: {
    async startStream(_payload, { state }) {
      state.sessions = [{ id: sessionId, title: 'Questions', conversation_mode: 'chat',
        preferred_model: 'replay-model', updated_at: new Date().toISOString() }];
      state.messagesBySession.set(sessionId, []);
      return { sessionId, streamId, turnId };
    },
  } } });
  shell = app.shell;
  Object.assign(shell.chat, {
    async hasPendingUserQuestions(ref) { return hasPendingUserQuestions(service, ref); },
    async answerUserQuestions(ref, payload) { return answerUserQuestions(service, ref, payload); },
  });
  t.after(async () => { controller.abort(); await app.dispose(); });
  const { window } = app; const doc = window.document;
  const input = doc.getElementById('chatInput');
  input.value = 'Ask me a question';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  doc.getElementById('sendButton').click();
  await waitForUi(window, 30);
  await shell.__emitChat({ type: 'started', sessionId, streamId, turnId });
  await shell.__emitChat({ type: 'tool_use', sessionId, streamId, turnId,
    callId: 'call-question', toolName: 'ask_user', status: 'running', input: {}, summary: 'Ask User' });
  const options = buildManagedSidecarChatSendOptions({ service, controller, streamId,
    resolvedSessionId: sessionId, turnEventCollector: { turnId }, runtime: { handleNotification() {} },
    toolContext: {}, normalizedPreferences: {}, timeoutMs: 1000 });
  const result = options.onElectronToolRequest({ tool_name: 'ask_user', tool_call_id: 'call-question',
    turn_id: 'forged-model-turn', arguments: { questions: [
      { id: 'choice', prompt: 'Which value?', options: ['One', 'Two'] },
    ] } });
  await Promise.all(deliveries);
  await waitForUi(window, 50);
  const panels = doc.querySelectorAll('#chatTimeline .user-questions-block');
  assert.equal(panels.length, 1, 'the live tool must show exactly one question panel');
  assert.equal(emitted[0].turnId, turnId, 'logical identity comes from the application collector');
  const panel = panels[0];
  const choice = panel.querySelector('[data-user-question-option][value="Two"]');
  choice.closest('label').click();
  assert.equal(choice.checked, true);
  panel.querySelector('.user-questions-submit-btn').click();
  await waitForUi(window, 30);
  assert.equal(service.pendingUserQuestions.size, 0);
  assert.match((await result).output, /A: Two/);
});

// Card behaviour through the real transcript bindings (jsdom, no renderer app).
function mountCard(t, { answerResult = true, questions, state = { currentSessionId: 'session-1', messagesBySession: new Map() }, ...deps } = {}) {
  const dom = new JSDOM(`<!doctype html><body><div id="chatTimeline">${renderUserQuestionsBlock({
    toolCallId: 'call-1',
    questionRef: 'question-ref',
    questions: questions || [
      { id: 'single', prompt: 'Pick one', options: ['Alpha', 'Beta', 'Gamma'], multi_select: false, allow_other: true },
      { id: 'multi', prompt: 'Pick many', options: ['One', 'Two'], multi_select: true, allow_other: true, optional: true },
      { id: 'free', prompt: 'Add notes', options: [], multi_select: false, allow_other: false, optional: true },
    ],
  })}</div></body>`);
  const { window } = dom;
  const calls = { answer: [], decline: [] };
  window.jennyShell = { chat: {
    answerUserQuestions: async (...args) => { calls.answer.push(args); return answerResult; },
    declineUserQuestions: async (...args) => { calls.decline.push(args); return true; },
  } };
  const previous = { window: global.window, document: global.document };
  global.window = window;
  global.document = window.document;
  const bindings = createTranscriptEventBindings({
    chatTimeline: window.document.getElementById('chatTimeline'),
    state,
    appendClientLog() {},
    showComposerActionError() {},
    resolveToolCallId: () => '',
    toggleInteractiveRoundRecap() {},
    toggleThreadBranch() {},
    syncThinkingBlockNode() {},
    getSessionMessages: () => [],
    setSessionMessages() {},
    ...deps,
  });
  bindings.bindTranscriptEvents((target, name, handler, options) => target.addEventListener(name, handler, options));
  t.after(() => {
    bindings.dispose();
    if (previous.window === undefined) delete global.window; else global.window = previous.window;
    if (previous.document === undefined) delete global.document; else global.document = previous.document;
    window.close();
  });
  const root = window.document.getElementById('chatTimeline');
  const keydown = (target, key, init = {}) => {
    const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  };
  const type = (field, value) => {
    field.value = value;
    field.dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return { window, root, calls, keydown, type, settle,
    submit: root.querySelector('.user-questions-submit-btn'),
    progress: root.querySelector('.user-questions-progress') };
}

const REQUIRED_THREE = [
  { id: 'single', prompt: 'Pick one', options: ['Alpha', 'Beta', 'Gamma'], multi_select: false, allow_other: true },
  { id: 'multi', prompt: 'Pick many', options: ['One', 'Two'], multi_select: true, allow_other: true },
  { id: 'free', prompt: 'Add notes', options: [], multi_select: false, allow_other: false },
];

test('Submit stays disabled until every required question is answered; the wait line and count follow', (t) => {
  const { root, submit, progress, type } = mountCard(t, { questions: REQUIRED_THREE });
  const wait = root.querySelector('.user-questions-wait');
  assert.equal(submit.disabled, true);
  assert.equal(progress.textContent, '0 of 3 answered');
  assert.equal(wait.textContent, 'Answer 3 more to submit');
  root.querySelector('[data-user-question-option][value="Beta"]').click();
  assert.equal(progress.textContent, '1 of 3 answered');
  assert.equal(wait.textContent, 'Answer 2 more to submit');
  assert.equal(submit.disabled, true);
  const free = root.querySelector('[data-user-question-free-text]');
  type(free, 'some notes');
  assert.equal(progress.textContent, '2 of 3 answered');
  type(free, '   ');
  assert.equal(progress.textContent, '1 of 3 answered', 'whitespace is not an answer');
  type(free, 'some notes');
  const multi = root.querySelector('[data-user-question-option][value="One"]');
  multi.click();
  assert.equal(progress.textContent, '3 of 3 answered');
  assert.equal(submit.disabled, false);
  assert.equal(wait.hidden, true);
  multi.click();
  assert.equal(submit.disabled, true, 'unticking the last multi-select pick un-answers it');
  assert.equal(wait.textContent, 'Answer 1 more to submit');
});

test('an optional question is not required and keeps its count out of the total', (t) => {
  const { root, submit, progress } = mountCard(t);
  assert.equal(progress.textContent, '0 of 1 answered');
  root.querySelector('[data-user-question-option][value="Alpha"]').click();
  assert.equal(progress.textContent, '1 of 1 answered');
  assert.equal(submit.disabled, false, 'the optional multi and free-text questions can stay empty');
});

test('clearing the only answer disables Submit again', (t) => {
  const { root, submit, progress, type } = mountCard(t, { questions: [
    { id: 'free', prompt: 'Add notes', options: [], multi_select: false, allow_other: false },
  ] });
  const free = root.querySelector('[data-user-question-free-text]');
  assert.equal(free.getAttribute('placeholder'), 'Type your answer');
  type(free, 'notes');
  assert.equal(submit.disabled, false);
  type(free, '');
  assert.equal(submit.disabled, true);
  assert.equal(progress.textContent, '0 of 1 answered');
});

test('a card of only optional questions needs at least one answer to submit', (t) => {
  const { root, submit, type } = mountCard(t, { questions: [
    { id: 'free', prompt: 'Anything else', options: [], optional: true },
  ] });
  assert.equal(root.querySelector('[data-user-question-free-text]').getAttribute('placeholder'), 'Type an answer, or leave it blank');
  assert.equal(submit.disabled, true);
  type(root.querySelector('[data-user-question-free-text]'), 'yes');
  assert.equal(submit.disabled, false);
});

test('Enter on the focused Skip button declines instead of submitting', async (t) => {
  const { root, calls, keydown, settle } = mountCard(t);
  root.querySelector('[data-user-question-option][value="Alpha"]').click();
  const skip = root.querySelector('.user-questions-decline-btn');
  const event = keydown(skip, 'Enter');
  assert.equal(calls.answer.length, 0, 'Enter on a button must not submit the form');
  if (!event.defaultPrevented) skip.click(); // the browser's own activation of a focused button
  await settle();
  assert.deepEqual(calls.decline, [['question-ref']]);
  assert.equal(calls.answer.length, 0);
});

test('Enter on an incomplete card moves focus to the next unanswered required question instead of submitting', async (t) => {
  const { root, window, calls, keydown, settle } = mountCard(t, { questions: REQUIRED_THREE });
  const alpha = root.querySelector('[data-user-question-option][value="Alpha"]');
  alpha.click();
  const event = keydown(alpha, 'Enter');
  assert.equal(event.defaultPrevented, true);
  assert.equal(window.document.activeElement, root.querySelector('[data-user-question-id="multi"] [data-user-question-option]'));
  keydown(window.document.activeElement, 'Enter');
  assert.equal(window.document.activeElement, root.querySelector('[data-user-question-free-text]'));
  const textarea = root.querySelector('[data-user-question-free-text]');
  assert.equal(keydown(textarea, 'Enter').defaultPrevented, false, 'plain Enter in free text is a new line');
  await settle();
  assert.equal(calls.answer.length, 0);
});

test('typing in Other selects it, clears a picked option and ships the text', async (t) => {
  const { root, calls, type, settle, submit } = mountCard(t);
  const alpha = root.querySelector('[data-user-question-option][value="Alpha"]');
  const toggle = root.querySelector('[data-user-question-other-toggle]');
  const field = root.querySelector('[data-user-question-other-input]');
  alpha.click();
  assert.equal(field.disabled, false, 'the Other field is never disabled');
  type(field, 'Delta');
  assert.equal(toggle.checked, true);
  assert.equal(alpha.checked, false, 'a single-select radio group clears the old pick');
  type(field, '');
  assert.equal(toggle.checked, true, 'clearing the text leaves Other ticked');
  assert.equal(root.querySelector('.user-questions-progress').textContent, '0 of 1 answered');
  type(field, 'Delta');
  submit.click();
  await settle();
  assert.deepEqual(calls.answer[0][1].answers[0], { id: 'single', value: '', other: 'Delta' });
});

test('the Other row opens its field in place, and an empty blur folds it back', async (t) => {
  const { root, window } = mountCard(t);
  const row = root.querySelector('[data-user-question-id="single"] .user-questions-other-option');
  const trigger = row.querySelector('.user-questions-other-trigger');
  const toggle = row.querySelector('[data-user-question-other-toggle]');
  const field = row.querySelector('[data-user-question-other-input]');
  const alpha = root.querySelector('[data-user-question-option][value="Alpha"]');
  assert.equal(row.dataset.open, 'false');
  alpha.click();
  // A pointer click on the quiet row: the label ticks Other; the caret lands in the field.
  trigger.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(toggle.checked, true);
  assert.equal(alpha.checked, false, 'ticking Other clears the radio pick');
  assert.equal(row.dataset.open, 'true');
  assert.equal(window.document.activeElement, field);
  // Leaving the field empty folds the row back and unticks Other.
  field.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
  assert.equal(row.dataset.open, 'false');
  assert.equal(toggle.checked, false);
  assert.equal(alpha.checked, true, 'the pick that opening Other cleared comes back');
  // Text keeps it open through a blur.
  toggle.checked = true;
  row.dataset.open = 'true';
  field.value = 'Mine';
  field.dispatchEvent(new window.Event('input', { bubbles: true }));
  field.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
  assert.equal(row.dataset.open, 'true');
  assert.equal(toggle.checked, true);
  // Picking another row while Other holds text keeps the text but not the selection.
  alpha.click();
  assert.equal(toggle.checked, false);
  assert.equal(field.value, 'Mine');
});

test('keyboard selection of Other also lands in its field', async (t) => {
  const { root, window } = mountCard(t);
  const toggle = root.querySelector('[data-user-question-other-toggle]');
  toggle.focus();
  toggle.click(); // a keyboard activation: detail 0
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(window.document.activeElement, root.querySelector('[data-user-question-other-input]'));
});

test('digit keys act on the active question only, and the active question moves after a pick', (t) => {
  const { root, keydown, window } = mountCard(t, { questions: REQUIRED_THREE });
  const keys = (id) => Array.from(root.querySelectorAll(`[data-user-question-id="${id}"] .user-questions-option .user-questions-key`)).map((key) => key.textContent);
  const body = window.document.body;
  assert.deepEqual(keys('single'), ['1', '2', '3', '4']);
  assert.deepEqual(keys('multi'), ['1', '2', '3']);
  const beta = root.querySelector('[data-user-question-option][value="Beta"]');
  // Nothing has focus: the key still reaches the active card (bound on the pane).
  const event = keydown(body.querySelector('#chatTimeline'), '2');
  assert.equal(event.defaultPrevented, true);
  assert.equal(beta.checked, true);
  assert.equal(root.querySelector('[data-user-question-id="single"]').dataset.active, 'false');
  assert.equal(root.querySelector('[data-user-question-id="multi"]').dataset.active, 'true');
  assert.deepEqual(keys('single'), ['', '', '', ''], 'the answered question gives up its numbers');
  assert.equal(root.querySelector('.user-questions-progress').textContent, '1 of 3 answered');
  // The next digit reaches the multi-select question and toggles.
  const one = root.querySelector('[data-user-question-option][value="One"]');
  keydown(root, '1');
  assert.equal(one.checked, true);
  assert.equal(beta.checked, true, 'the earlier pick is untouched');
  assert.equal(window.document.activeElement, one, 'a multi-select pick keeps focus so its digits stay with it');
  keydown(one, '1');
  assert.equal(one.checked, false, 'a multi-select digit toggles');
  keydown(one, '1');
  // With focus inside the multi-select question, its digits stay with it.
  one.focus();
  keydown(one, '2');
  assert.equal(root.querySelector('[data-user-question-option][value="Two"]').checked, true);
  // Digit on the Other slot opens the field.
  keydown(one, '3');
  assert.equal(root.querySelector('[data-user-question-id="multi"] [data-user-question-other-toggle]').checked, true);
  assert.equal(window.document.activeElement, root.querySelector('[data-user-question-id="multi"] [data-user-question-other-input]'));
  // Text fields, modifiers, a missing row and a busy card are left alone.
  const field = root.querySelector('[data-user-question-id="multi"] [data-user-question-other-input]');
  assert.equal(keydown(field, '1').defaultPrevented, false, 'a digit typed into a text field is left alone');
  assert.equal(keydown(root, '1', { ctrlKey: true }).defaultPrevented, false);
  assert.equal(keydown(root, '1', { isComposing: true }).defaultPrevented, false);
  assert.equal(keydown(root, '9').defaultPrevented, false, 'no such row');
  assert.equal(keydown(root, '1', { repeat: true }).defaultPrevented, false, 'a held key does not run on through the questions');
  root.querySelector('.user-questions-block').setAttribute('aria-busy', 'true');
  assert.equal(keydown(root, '1').defaultPrevented, false);
});

test('a digit does nothing while the composer has focus', (t) => {
  const { root, keydown, window } = mountCard(t, { questions: REQUIRED_THREE });
  const composer = window.document.createElement('textarea');
  window.document.body.appendChild(composer);
  composer.focus();
  const event = new window.KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true });
  composer.dispatchEvent(event);
  assert.equal(event.defaultPrevented, false);
  assert.equal(root.querySelector('[data-user-question-option]:checked'), null);
  assert.equal(keydown(root, '1').defaultPrevented, true, 'while the same digit on the pane picks');
});

test('a pointer click on a picked single-select row clears it; Space keeps it', (t) => {
  const { root, window, submit } = mountCard(t);
  const alpha = root.querySelector('[data-user-question-option][value="Alpha"]');
  const label = alpha.closest('label');
  const press = () => label.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  press();
  label.click();
  assert.equal(alpha.checked, true, 'the first click picks');
  assert.equal(submit.disabled, false);
  press();
  label.click();
  assert.equal(alpha.checked, false, 'a second pointer click clears the pick');
  assert.equal(submit.disabled, true);
  assert.equal(root.querySelector('.user-questions-progress').textContent, '0 of 1 answered');
  label.click();
  assert.equal(alpha.checked, true);
  alpha.click(); // keyboard Space: no pointerdown, so a native radio stays picked
  assert.equal(alpha.checked, true);
});

test('every state change announces the pick count on the block', (t) => {
  const { root, window, type } = mountCard(t);
  const block = root.querySelector('.user-questions-block');
  const seen = [];
  window.document.addEventListener('jenny:user-questions-changed', (event) => seen.push(event.detail));
  root.querySelector('[data-user-question-option][value="Alpha"]').click();
  type(root.querySelector('[data-user-question-free-text]'), 'note');
  assert.deepEqual(seen.at(-1), { questionRef: 'question-ref', pickCount: 2 });
  assert.equal(seen.length >= 2, true);
  block.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(seen.at(-1).pickCount, 2, 'idempotent');
});

test('Ctrl+Enter in the free-text field submits a complete card; Shift+Enter and plain Enter add lines', async (t) => {
  const { root, calls, keydown, type, settle } = mountCard(t);
  const free = root.querySelector('[data-user-question-free-text]');
  assert.equal(free.tagName, 'TEXTAREA');
  root.querySelector('[data-user-question-option][value="Alpha"]').click();
  type(free, 'first line');
  assert.equal(keydown(free, 'Enter', { shiftKey: true }).defaultPrevented, false);
  assert.equal(keydown(free, 'Enter').defaultPrevented, false);
  await settle();
  assert.equal(calls.answer.length, 0);
  assert.equal(root.querySelector('.user-questions-enter-hint').textContent, 'Ctrl+Enter to submit');
  assert.equal(keydown(free, 'Enter', { ctrlKey: true }).defaultPrevented, true);
  await settle();
  assert.equal(calls.answer.length, 1);
});

test('the footer hint follows the card: keys while a question is active, Enter once ready', (t) => {
  const { root } = mountCard(t, { questions: [
    { id: 'single', prompt: 'Pick one', options: ['Alpha', 'Beta'], multi_select: false, allow_other: false },
  ] });
  const hint = root.querySelector('.user-questions-enter-hint');
  assert.equal(hint.textContent, 'Keys pick for the highlighted question');
  root.querySelector('[data-user-question-option][value="Alpha"]').click();
  assert.equal(hint.textContent, 'Enter to submit');
});

test('Enter does nothing while no question is answered', async (t) => {
  const { root, calls, keydown, settle } = mountCard(t, { questions: [
    { id: 'single', prompt: 'Pick one', options: ['Alpha', 'Beta'] },
  ] });
  keydown(root.querySelector('[data-user-question-option]'), 'Enter');
  await settle();
  assert.equal(calls.answer.length, 0);
});

test('a failed send restores the card and keeps Submit enabled for the surviving answer', async (t) => {
  const { root, window, submit, settle } = mountCard(t);
  window.jennyShell.chat.answerUserQuestions = async () => { throw new Error('offline'); };
  root.querySelector('[data-user-question-option][value="Alpha"]').click();
  submit.click();
  assert.equal(submit.disabled, true);
  await settle();
  assert.equal(root.querySelector('.user-questions-block').getAttribute('aria-busy'), 'false');
  assert.equal(submit.disabled, false);
  assert.equal(root.querySelector('[data-user-question-other-input]').disabled, false);
});

test('a demoted card keeps the prompts it asked in its stale stamp', async (t) => {
  const { root, settle } = mountCard(t, { answerResult: false });
  root.querySelector('[data-user-question-option][value="Alpha"]').click();
  root.querySelector('.user-questions-submit-btn').click();
  await settle();
  const receipt = root.querySelector('.user-questions-receipt');
  assert.ok(receipt);
  assert.match(receipt.querySelector('summary').textContent, /These questions are no longer active/);
  assert.deepEqual(
    Array.from(receipt.querySelectorAll('.user-questions-qa-q')).map((node) => node.textContent),
    ['Pick one', 'Pick many', 'Add notes']
  );
  assert.equal(root.querySelector('.user-questions-block').getAttribute('aria-label'), 'These questions are no longer active');
});

// JB-508: the card asked which chat had the focus, so one answered in the other pane was stamped on the wrong chat.
test('a card in an unfocused pane is settled on its own chat, also when the focus moves meanwhile', async (t) => {
  const writes = [];
  const state = { currentSessionId: 'focused-chat', messagesBySession: new Map() };
  const { root, settle } = mountCard(t, {
    answerResult: false,
    state,
    getSessionId: () => 'side-chat',
    getSessionMessages: (id) => { writes.push(id); return []; },
  });
  root.querySelector('[data-user-question-option][value="Alpha"]').click();
  root.querySelector('.user-questions-submit-btn').click();
  await settle();
  assert.deepEqual([...new Set(writes)], ['side-chat'], 'the dead card is marked in the chat it belongs to');

  const live = mountCard(t, { state, getSessionId: () => 'side-chat' });
  live.root.querySelector('[data-user-question-option][value="Alpha"]').click();
  live.window.document.body.insertAdjacentHTML('beforeend', '<textarea id="chatInput"></textarea>');
  live.submit.focus();
  live.submit.click();
  state.currentSessionId = 'side-chat'; // the person clicks into that pane while the answer travels
  await settle();
  live.root.querySelector('.user-questions-block').remove();
  await settle();
  assert.equal(live.window.document.activeElement.id, 'chatInput', 'the focus hand-off still runs');
});
