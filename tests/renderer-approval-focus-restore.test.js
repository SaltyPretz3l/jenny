'use strict';

/* Focus hand-off when an answered approval row leaves the transcript
 * (renderer/chat/renderer-approval-focus-restore.js): the fallback is chosen at
 * click time and focused when the row is actually removed, never stolen from
 * wherever the reader moved meanwhile. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createApprovalFocusRestore } = require('../renderer/chat/renderer-approval-focus-restore');

function row(callId, variant) {
  return `<div class="approval-gap-row" data-tool-call-id="${callId}"${variant ? ` data-approval-variant="${variant}"` : ''}>`
    + (variant === 'plan' ? '' : '<button class="tool-approve-btn" type="button">Allow</button><button class="tool-deny-btn" type="button">Deny</button>')
    + '</div>';
}

function setup(t, rowsHtml) {
  const dom = new JSDOM('<!DOCTYPE html><html><body><textarea id="chatInput"></textarea>'
    + `<div id="chatTimeline">${rowsHtml}</div></body></html>`, { pretendToBeVisual: true });
  const doc = dom.window.document;
  const chatTimeline = doc.getElementById('chatTimeline');
  const restore = createApprovalFocusRestore({ chatTimeline, doc });
  t.after(() => { restore.dispose(); dom.window.close(); });
  return { dom, doc, chatTimeline, restore, rows: () => Array.from(chatTimeline.querySelectorAll('.approval-gap-row')) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('the fallback is the next pending row\'s first action, skipping actionless plan rows', (t) => {
  const { restore, rows } = setup(t, row('c1') + row('plan-1', 'plan') + row('c2'));
  const [first, , third] = rows();
  assert.equal(restore.resolveApprovalFocusFallback(first), third.querySelector('.tool-approve-btn'));
});

test('the fallback is never the "Allow all" of a card: a reflex Enter must not answer a whole round', (t) => {
  const round = '<div class="approval-gap-row" data-tool-call-id="c2">'
    + '<button class="tool-approve-btn" type="button" data-approval-round="true">Allow all 3</button>'
    + '<button class="tool-approve-btn tool-approve-btn--quiet" type="button">Allow this one</button>'
    + '<button class="tool-deny-btn" type="button">Deny</button></div>';
  const { restore, rows } = setup(t, row('c1') + round);
  const [first, second] = rows();
  assert.equal(restore.resolveApprovalFocusFallback(first).textContent, 'Allow this one');
  assert.equal(restore.resolveApprovalFocusFallback(first), second.querySelector('.tool-approve-btn--quiet'));
});

test('with no other pending row the fallback is the composer input', (t) => {
  const { doc, restore, rows } = setup(t, row('c1'));
  assert.equal(restore.resolveApprovalFocusFallback(rows()[0]), doc.getElementById('chatInput'));
});

test('removal focuses the fallback only when the row held focus and nothing else took it', async (t) => {
  const { doc, restore, rows } = setup(t, row('c1') + row('c2'));
  const [first, second] = rows();
  const fallback = restore.resolveApprovalFocusFallback(first);
  first.querySelector('.tool-approve-btn').focus();
  restore.watchApprovalRowRemoval(first, fallback, true);
  first.remove();
  await settle();
  assert.equal(doc.activeElement, second.querySelector('.tool-approve-btn'));
});

test('removal leaves focus alone when the row did not hold it or the reader moved on', async (t) => {
  const { doc, restore, rows } = setup(t, row('c1') + row('c2') + row('c3'));
  const [first, second, third] = rows();
  const composer = doc.getElementById('chatInput');

  composer.focus();
  restore.watchApprovalRowRemoval(first, restore.resolveApprovalFocusFallback(first), false);
  first.remove();
  await settle();
  assert.equal(doc.activeElement, composer, 'the row never held focus');

  second.querySelector('.tool-approve-btn').focus();
  restore.watchApprovalRowRemoval(second, restore.resolveApprovalFocusFallback(second), true);
  composer.focus(); // the reader went back to typing before the row left
  second.remove();
  await settle();
  assert.equal(doc.activeElement, composer, 'focus the reader moved is not pulled back');
  assert.ok(third.isConnected);
});

test('dispose disconnects watchers still waiting', async (t) => {
  const { doc, restore, rows } = setup(t, row('c1') + row('c2'));
  const [first] = rows();
  first.querySelector('.tool-approve-btn').focus();
  restore.watchApprovalRowRemoval(first, restore.resolveApprovalFocusFallback(first), true);
  restore.dispose();
  first.remove();
  await settle();
  assert.equal(doc.activeElement, doc.body, 'no focus move after dispose');
});

// Row 206 C11: a docked card's row in the chat holds nothing to focus, and a card opening in the dock
// leaves the keyboard where it was.
test('a docked card\'s row in the chat is never the fallback', (t) => {
  const docked = '<div class="approval-gap-row" data-tool-call-id="c2" data-approval-status="docked" data-approval-docked-card="x"></div>';
  const { doc, restore, rows } = setup(t, row('c1') + docked);
  assert.equal(restore.resolveApprovalFocusFallback(rows()[0]), doc.getElementById('chatInput'));
});

test('a card opening in the dock leaves focus in the message box, in either pane; Enter there answers nothing', async (t) => {
  const approvalDock = require('../renderer/chat/renderer-approval-dock');
  const identity = (id) => ` data-tool-call-id="${id}" data-call-id="${id}" data-approval-id="${id}"`;
  const card = (id) => `<div class="approval-gap-row"${identity(id)} data-approval-status="pending"><div class="tool-approval-block">`
    + `<button class="tool-approve-btn" type="button"${identity(id)}>Allow once</button><button class="tool-deny-btn" type="button"${identity(id)}>Deny</button></div></div>`;
  const pane = (id) => `<div class="chat-pane" data-pane-id="${id}"><div class="chat-thread-stage"><div class="chat-timeline"></div></div>`
    + '<div class="composer-wrap"><textarea></textarea></div></div>';
  const dom = new JSDOM(`<!DOCTYPE html><html><body>${pane(0)}${pane(1)}</body></html>`, { pretendToBeVisual: true });
  const doc = dom.window.document;
  const docks = [];
  t.after(() => { docks.forEach((dock) => dock.dispose()); dom.window.close(); });
  for (const paneNode of doc.querySelectorAll('.chat-pane')) {
    const chatTimeline = paneNode.querySelector('.chat-timeline');
    const box = paneNode.querySelector('textarea');
    const dock = approvalDock.createApprovalDock({ chatTimeline, doc, composerWrap: paneNode.querySelector('.composer-wrap') });
    docks.push(dock);
    let answered = 0;
    dock.element.addEventListener('click', () => { answered += 1; });
    box.focus();
    for (const id of ['f1', 'f2']) {
      chatTimeline.insertAdjacentHTML('beforeend', approvalDock.dockedRowMarkup(identity(id), card(id)));
      dock.sync();
      assert.equal(doc.activeElement, box, `the box keeps the focus when card ${id} opens`);
    }
    assert.equal(dock.element.hidden, false);
    assert.equal(box.disabled, false);
    box.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    box.dispatchEvent(new dom.window.KeyboardEvent('keyup', { key: 'Enter', bubbles: true, cancelable: true }));
    await settle();
    assert.equal(answered, 0, 'Enter in the message box reaches no button of the card');
    // Shift+Tab from the box reaches the dock: it is the element directly before the box, and its buttons take the keyboard.
    assert.equal(paneNode.querySelector('.composer-wrap').previousElementSibling, dock.element);
    assert.ok([...dock.element.querySelectorAll('.approval-gap-row:not([hidden]) button')].every((button) => button.tabIndex === 0));
  }
});

// JB-543: the card's focus went to pane 0's box, so an answer given in pane 1 moved the caret to another chat.
test('with no card left the focus goes to the box of the pane the card was in', (t) => {
  const pane = (id, timeline, box) => `<div class="chat-pane" data-pane-id="${id}"><div class="chat-thread-stage">`
    + `<div ${timeline} data-chat-node="chatTimeline">${row(`c${id}`)}</div></div>${box}</div>`;
  const dom = new JSDOM(`<!DOCTYPE html><html><body>${pane(0, 'id="chatTimeline"', '<textarea id="chatInput"></textarea>')}`
    + `${pane(1, '', '<textarea data-chat-node="chatInput"></textarea>')}</body></html>`, { pretendToBeVisual: true });
  const doc = dom.window.document;
  t.after(() => dom.window.close());
  const fallback = (chatTimeline) => createApprovalFocusRestore({ chatTimeline, doc })
    .resolveApprovalFocusFallback(chatTimeline.querySelector('.approval-gap-row'));
  const [zero, one] = doc.querySelectorAll('[data-chat-node="chatTimeline"]');
  const sideBox = doc.querySelector('[data-pane-id="1"] textarea');
  assert.equal(fallback(one), sideBox);
  assert.equal(fallback(zero), doc.getElementById('chatInput'));
  // Docked in the Workspace, pane 0's timeline has left its pane; its box is still #chatInput.
  doc.body.append(zero);
  assert.equal(fallback(zero), doc.getElementById('chatInput'));
  // A pane without a box never borrows the other chat's.
  sideBox.remove();
  assert.equal(fallback(one), null);
});
