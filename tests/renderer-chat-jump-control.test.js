'use strict';

/* The one bottom-edge jump control (merged wayfinder + return-to-latest): the composer chrome renders it from the
 * wayfinder's published model, matched to the pane's own session. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const composerChrome = require('../renderer/chat/renderer-render-pipeline-chrome-composer');

function build(t, { chatWayfinder = null, following: followingStart = true, messages = [{ id: 'u1' }], paneSessionId = 'session-a', streaming = false, waiting = false, timelineHtml = '' } = {}) {
  const { window } = new JSDOM(`<!doctype html><body>
    <div class="composer-jump-tools hidden"><button id="top"></button></div>
    <button id="bottom" class="chat-jump-latest" data-visible="false" inert aria-label="Jump to bottom of chat"><svg></svg></button>
    <div id="timeline">${timelineHtml}</div>
    <textarea id="input"></textarea></body>`);
  t.after(() => window.close());
  const doc = window.document;
  const state = { ui: { chatWayfinder } };
  const following = { value: followingStart };
  const chrome = composerChrome.createComposerChrome({
    state,
    documentRef: doc,
    getPaneSessionId: () => paneSessionId,
    isFollowingLatest: () => following.value,
    dom: {
      chatInput: doc.getElementById('input'),
      jumpToTopButton: doc.getElementById('top'),
      jumpToBottomButton: doc.getElementById('bottom'),
      chatTimeline: doc.getElementById('timeline'),
    },
    callbacks: {
      getVisibleSessionMessages: () => messages,
      isSessionStreaming: () => streaming,
      hasPendingToolApprovalForSession: () => waiting,
    },
  });
  return { state, doc, following, button: doc.getElementById('bottom'), tools: doc.querySelector('.composer-jump-tools'), render: chrome.renderComposerJumpControls };
}

test('Latest stays away while the end of the last reply is already in view, except during a reply', (t) => {
  for (const [bottom, streaming, visible] of [[400, false, 'false'], [900, false, 'true'], [400, true, 'true']]) {
    const { doc, button, render } = build(t, { following: false, streaming, timelineHtml: '<article></article>' });
    const scroller = doc.createElement('div');
    scroller.className = 'chat-thread-scroll';
    doc.body.appendChild(scroller);
    scroller.appendChild(doc.getElementById('timeline'));
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: 500 });
    scroller.querySelector('article').getBoundingClientRect = () => ({ height: 100, bottom });
    render();
    assert.equal(button.dataset.visible, visible, `end at ${bottom}, streaming ${streaming}`);
  }
});

const tip = (button) => button.getAttribute('data-tooltip');

test('at the live end the control stays hidden, whatever the wayfinder names', (t) => {
  const { button, tools, render } = build(t, { following: true, chatWayfinder: { visible: true, state: 'unread', label: 'Jump to first unread', messageId: 'a1', sessionId: 'session-a' } });
  render();
  assert.equal(button.dataset.visible, 'false');
  assert.equal(button.hasAttribute('inert'), true);
  assert.equal(tools.classList.contains('hidden'), true);
});

const label = (button) => button.querySelector(':scope > .chat-jump-latest-label')?.textContent;

test('once the reader scrolls up, first unread takes the control and says so on the pill', (t) => {
  const { button, tools, render } = build(t, { following: false, chatWayfinder: { visible: true, state: 'unread', label: 'Jump to first unread', messageId: 'a1', sessionId: 'session-a' } });
  render();
  assert.equal(label(button), 'Jump to first unread', 'row 192 C13: the pill shows the unread wording');
  assert.equal(button.classList.contains('chat-jump-latest--labeled'), true);
  assert.equal(button.dataset.jumpState, 'unread');
  assert.equal(button.dataset.visible, 'true');
  assert.equal(button.hasAttribute('inert'), false);
  assert.equal(button.getAttribute('aria-label'), 'Jump to first unread');
  assert.equal(tip(button), 'Jump to first unread');
  assert.equal(button.hasAttribute('title'), false, 'the tooltip system deletes title on hover; a render must not restore it');
  assert.equal(tools.classList.contains('hidden'), true, 'the top button yields to the pick, as before');
});

test('with no wayfinder pick the control is "Latest" while away from the live end, named Return to latest', (t) => {
  const { button, tools, render } = build(t, { following: false });
  render();
  assert.equal(tip(button), 'Return to latest');
  assert.equal(button.dataset.jumpState, 'latest');
  assert.equal(button.dataset.visible, 'true');
  assert.equal(button.getAttribute('aria-label'), 'Return to latest');
  assert.equal(tools.classList.contains('hidden'), false, 'the top button stays available when only Latest is offered');
  assert.equal(label(button), 'Latest', 'row 192 C13: a pill labelled Latest');
  assert.equal(button.firstElementChild.tagName.toLowerCase(), 'svg', 'the arrow stays first, the label follows it');
});

const LIVE_TURN = '<div class="turn-row-list" data-turn-live="true">'
  + '<div class="chat-row" data-row-kind="tool_call"><div class="tool-call-row" data-tool-status="completed"></div></div>'
  + '<div class="chat-row" data-row-kind="approval_gap"></div>'
  + '<div class="chat-row" data-row-kind="tool_call"><div class="tool-call-row" data-tool-status="running"><span class="tool-call-name">Run command</span></div></div>'
  + '</div>';

test('while this pane\'s turn runs the pill says Jenny is working, never a step; otherwise it says Latest', (t) => {
  const { button, render } = build(t, { following: false, streaming: true, timelineHtml: LIVE_TURN });
  render();
  assert.equal(label(button), 'Latest · Jenny is working');
  assert.equal(button.getAttribute('aria-label'), 'Latest · Jenny is working', 'the spoken name carries the words on the pill');
  const asked = build(t, { following: false, streaming: true, waiting: true, timelineHtml: LIVE_TURN });
  asked.render();
  assert.equal(label(asked.button), 'Latest · Waiting for you', 'a card waits for the owner');
  const idle = build(t, { following: false, streaming: false, timelineHtml: LIVE_TURN });
  idle.render();
  assert.equal(label(idle.button), 'Latest', 'no running turn, no words');
  assert.equal(idle.button.getAttribute('aria-label'), 'Return to latest');
  const between = build(t, { following: false, streaming: true, timelineHtml: LIVE_TURN.replace('"running"', '"completed"') });
  between.render();
  assert.equal(label(between.button), 'Latest · Jenny is working', 'no step row is needed: the turn running is enough');
  const bare = build(t, { following: false, streaming: true });
  bare.render();
  assert.equal(label(bare.button), 'Latest · Jenny is working', 'nor a timeline');
});

test('the wayfinder publishing "latest" itself still leaves the top button available', (t) => {
  const { button, tools, render } = build(t, {
    following: false,
    chatWayfinder: { visible: true, state: 'latest', label: 'Return to latest', messageId: '', sessionId: 'session-a' },
  });
  render();
  assert.equal(button.dataset.jumpState, 'latest');
  assert.equal(button.dataset.visible, 'true');
  assert.equal(tools.classList.contains('hidden'), false);
});

test('a second pane\'s latest-only control ignores the wayfinder even when the session matches', (t) => {
  const { button, render } = build(t, {
    following: false,
    chatWayfinder: { visible: true, state: 'unread', label: 'Jump to first unread', messageId: 'a1', sessionId: 'session-a' },
  });
  button.dataset.jumpLatestOnly = 'true';
  render();
  assert.equal(button.dataset.jumpState, 'latest');
});

test('a jump change refreshes a tooltip still showing, and a fade-out closes it', (t) => {
  const { state, following, button, render } = build(t, {
    following: false,
    chatWayfinder: { visible: true, state: 'unread', label: 'Jump to first unread', messageId: 'a1', sessionId: 'session-a' },
  });
  let refreshes = 0;
  let hides = 0;
  globalThis.inventoryTooltip = { refresh: () => { refreshes += 1; }, hide: () => { hides += 1; } };
  t.after(() => { delete globalThis.inventoryTooltip; });
  button.matches = () => true;
  render();
  assert.equal(refreshes, 1, 'first text write');
  render();
  assert.equal(refreshes, 1, 'an unchanged render does nothing');
  state.ui.chatWayfinder = null;
  render();
  assert.equal(refreshes, 2, 'unread became latest');
  assert.equal(hides, 0);
  state.ui.chatWayfinder = null;
  following.value = true;
  render();
  assert.equal(hides, 1, 'the control faded out under the pointer');
});

test('the control fades out and leaves the focus order once the reader is back at the live end', (t) => {
  const { button, doc, render } = build(t, { following: true });
  button.removeAttribute('inert');
  button.dataset.visible = 'true';
  button.focus();
  assert.equal(doc.activeElement, button);
  render();
  assert.equal(button.dataset.visible, 'false');
  assert.equal(button.hasAttribute('inert'), true);
  assert.notEqual(doc.activeElement, button, 'focus returns to the composer');
});

test('a model naming another session is ignored, so two panes never share a pick', (t) => {
  const { button, render } = build(t, {
    following: false,
    paneSessionId: 'session-b',
    chatWayfinder: { visible: true, state: 'unread', label: 'Jump to first unread', messageId: 'a1', sessionId: 'session-a' },
  });
  render();
  assert.equal(tip(button), 'Return to latest');
  assert.equal(button.dataset.jumpState, 'latest');
});

test('an empty chat shows no control', (t) => {
  const { button, render } = build(t, { messages: [], following: false });
  render();
  assert.equal(button.dataset.visible, 'false');
  assert.equal(button.hasAttribute('inert'), true);
});

// scroll-away-nav 9: the control renders every scroll frame; it must not filter
// the whole message list per frame just to learn whether the chat is empty.
test('the per-frame render re-filters the messages only when the session’s list changes', (t) => {
  const { window } = new JSDOM('<!doctype html><body><div class="composer-jump-tools hidden"><button id="top"></button></div><button id="bottom"></button></body>');
  t.after(() => window.close());
  const doc = window.document;
  const list = [{ id: 'u1' }, { id: 'a1' }];
  let filters = 0;
  const chrome = composerChrome.createComposerChrome({
    state: { ui: {} },
    documentRef: doc,
    getPaneSessionId: () => 'session-a',
    isFollowingLatest: () => false,
    dom: { jumpToTopButton: doc.getElementById('top'), jumpToBottomButton: doc.getElementById('bottom') },
    callbacks: {
      getSessionMessages: () => list,
      getVisibleSessionMessages: () => { filters += 1; return list.filter(Boolean); },
    },
  });
  for (let frame = 0; frame < 100; frame += 1) chrome.renderComposerJumpControls();
  assert.equal(filters, 1, 'one filter for 100 frames over an unchanged list');
  assert.equal(doc.getElementById('top').disabled, false);
  list.length = 0;
  chrome.renderComposerJumpControls();
  assert.equal(filters, 2, 'a changed list is filtered again');
  assert.equal(doc.getElementById('top').disabled, true, 'an emptied chat disables the jump');
});
