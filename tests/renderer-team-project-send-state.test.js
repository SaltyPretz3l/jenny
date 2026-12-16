'use strict';

// new-test-file: renderer-team-project-send-state.js is a new module (Team UI/UX audit 4a, composer spec C2): the one decision Send, Ask
// Jenny, their titles, the footer rule and the keys consult; and the Project Chat composer markup built from it (C4, C5, X1, X2), which
// tests/renderer-team-project-channel.test.js (at its 600-line cap) cannot take.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const action = require('../renderer/inventory/action-button');
const sendState = require('../renderer/team/renderer-team-project-send-state');
const box = require('../renderer/team/renderer-team-project-box');

globalThis.inventory = { actionButton: action.actionButton || action };

const parse = (html) => {
  const dom = new JSDOM('<!doctype html><body></body>');
  dom.window.document.body.innerHTML = html;
  return dom.window.document.body;
};
const READY = { offline: false, reason: '', down: false };
// boxState's shape (renderer-team-project-conversation.js): a writer, online, a typed draft, the pool read and a model ready.
const state = (over = {}) => ({ role: 'writer', connection: '', busy: false, empty: false, staged: 0, stagedWhy: '', prefs: READY, poolKnown: true, gpu: null, jenny: false, board: false,
  running: false, note: '', boardHint: '', ...over });
const OFFLINE_LINE = 'qwen-gone is offline. Pick another model or use the team default.';
const NOBODY = 'Nobody is sharing a GPU with Dot lab right now, so Jenny cannot answer here yet.';

test('decide: an empty or blank draft blocks both, with "Type a message first."; a typed one sends and asks', () => {
  const empty = sendState.decide(state({ empty: true }));
  assert.deepEqual([empty.send.enabled, empty.send.reason, empty.ask.enabled, empty.ask.reason], [false, 'Type a message first.', false, 'Type a message first.']);
  const typed = sendState.decide(state());
  assert.deepEqual([typed.primary, typed.send.enabled, typed.ask.enabled], ['send', true, true]);
});

test('decide: a picked model offline or a default that is down blocks only the ask; the team\'s connection blocks both, before an empty draft', () => {
  const picked = sendState.decide(state({ prefs: { offline: true, reason: OFFLINE_LINE, down: false } }));
  assert.deepEqual([picked.send.enabled, picked.ask.enabled, picked.ask.reason], [true, false, OFFLINE_LINE]);
  const down = sendState.decide(state({ prefs: { offline: false, reason: '', down: true } }));
  assert.deepEqual([down.send.enabled, down.ask.enabled, down.ask.reason], [true, false, 'The team’s model is not available now: pick another.']);
  const nobody = sendState.decide(state({ prefs: { offline: false, reason: '', down: true }, gpu: { team: 'Dot lab', canShare: true } }));
  assert.deepEqual([nobody.send.enabled, nobody.ask.enabled, nobody.ask.reason], [true, false, NOBODY], 'Automatic with nobody sharing: the reason says what to do');
  for (const connection of ['offline', 'reconnecting']) {
    const d = sendState.decide(state({ connection, empty: true }));
    assert.deepEqual([d.send.enabled, d.ask.enabled], [false, false]);
    assert.match(d.send.reason, /Your draft is here\./, 'typing cannot fix it: the connection is said first');
    assert.equal(d.ask.reason, d.send.reason);
  }
  assert.equal(sendState.decide(state({ connection: 'offline' })).send.reason, 'Offline. Your draft is here. Send it when the team reconnects.');
});

test('decide: a pool not read yet holds nothing (the host answers); Send is not held; files hold Send, uploads hold the ask; a reader neither', () => {
  const unknown = sendState.decide(state({ poolKnown: false }));
  assert.deepEqual([unknown.send.enabled, unknown.ask.enabled], [true, true]);
  const files = sendState.decide(state({ staged: 2 }));
  assert.deepEqual([files.send.enabled, files.send.reason, files.ask.enabled], [false, 'Files go to Jenny. Use Ask Jenny (Ctrl+Enter).', true]);
  const uploading = sendState.decide(state({ staged: 1, stagedWhy: 'Waiting for 1 file to finish uploading' }));
  assert.deepEqual([uploading.ask.enabled, uploading.ask.reason], [false, 'Waiting for 1 file to finish uploading']);
  const reader = sendState.decide(state({ role: 'reader' }));
  assert.deepEqual([reader.send.enabled, reader.ask.enabled], [false, false]);
});

test('decide: @Jenny and the Board make the ask the primary action, and an empty-pool @Jenny is blocked, never rerouted to people', () => {
  const tagged = sendState.decide(state({ jenny: true, prefs: { offline: false, reason: '', down: true }, gpu: { team: 'Dot lab', canShare: true } }));
  assert.deepEqual([tagged.primary, tagged.ask.enabled, tagged.ask.reason], ['ask', false, NOBODY]);
  const board = sendState.decide(state({ board: true, empty: true }));
  assert.deepEqual([board.primary, board.ask.enabled, board.ask.reason], ['ask', false, 'Type a message first.']);
  const boardModel = sendState.decide(state({ board: true, prefs: { offline: true, reason: OFFLINE_LINE, down: false } }));
  assert.deepEqual([boardModel.ask.enabled, boardModel.ask.reason], [false, OFFLINE_LINE]);
});

// ------------------------------------------------------------ the markup (C4, C5, X1, X2)

const buttons = (p) => [...parse(p.bar).querySelectorAll('button[data-project-action]')];

test('composerParts: an empty draft greys Ask Jenny and Send with the reason in title and aria-description; a picked model offline keeps Send', () => {
  const [ask, send] = buttons(box.composerParts(state({ empty: true })));
  for (const b of [ask, send]) assert.deepEqual([b.disabled, b.title, b.getAttribute('aria-description')], [true, 'Type a message first.', 'Type a message first.']);
  const [ask2, send2] = buttons(box.composerParts(state({ prefs: { offline: true, reason: OFFLINE_LINE, down: false, tools: '', model: '', above: '' } })));
  assert.deepEqual([send2.disabled, ask2.disabled, ask2.title, ask2.getAttribute('aria-description')], [false, true, OFFLINE_LINE, OFFLINE_LINE]);
});

test('composerParts X2: the primary names Enter, the secondary Ctrl+Enter; a tagged draft asks with Enter; a running turn says it joins Next up; the Board\'s Send names Enter', () => {
  const [ask, send] = buttons(box.composerParts(state()));
  assert.deepEqual([ask.title, send.title], ['Ask Jenny (Ctrl+Enter)', 'Send to the team (Enter)']);
  const [primary] = buttons(box.composerParts(state({ jenny: true })));
  assert.deepEqual([primary.dataset.projectAction, primary.textContent, primary.title], ['send', 'Ask Jenny', 'Ask Jenny (Enter)']);
  assert.equal(buttons(box.composerParts(state({ jenny: true, running: true })))[0].title, 'Ask Jenny (Enter). Her turn is running, so this joins Next up.');
  const [, cleared] = buttons(box.composerParts(state({ jenny: false })));
  assert.equal(cleared.title, 'Send to the team (Enter)', 'clearing the mention restores Send');
  const blocked = buttons(box.composerParts(state({ jenny: true, gpu: { team: 'Studio' } })))[0];
  assert.deepEqual([blocked.disabled, blocked.title], [true, 'Nobody is sharing a GPU with Studio right now, so Jenny cannot answer here yet.'], 'a blocked state says its reason');
  const board = buttons(box.composerParts(state({ board: true })));
  assert.deepEqual(board.map((b) => [b.textContent, b.title]), [['Send', 'Ask Jenny (Enter)']]);
});

test('composerParts C4/C5: the left group holds the insert icons, a divider only before Jenny\'s chips, then the chips; the right group holds the model, Ask Jenny (sparkle) and Send', () => {
  const prefs = { ...READY, tools: '<span class="team-conv-ctl team-conv-ctl--tools"></span>', model: '<span class="team-conv-ctl team-conv-ctl--model"></span>', above: '' };
  const p = box.composerParts(state({ prefs }));
  const left = [...parse(p.left).children].map((el) => (el.matches('.team-icon-btn') ? 'icon' : el.className.split(' ').pop()));
  assert.deepEqual(left, ['icon', 'icon', 'icon', 'icon', 'icon', 'team-composer__sep', 'team-conv-ctl--tools']);
  assert.equal(parse(p.left).querySelector('.team-composer__sep').getAttribute('aria-hidden'), 'true');
  assert.equal(parse(box.composerParts(state()).left).querySelector('.team-composer__sep'), null, 'no chip follows: no divider');
  const right = [...parse(p.bar).children].map((el) => el.dataset.projectAction || el.className.split(' ').pop());
  assert.deepEqual(right, ['team-conv-ctl--model', 'ask', 'send']);
  const [ask, send] = buttons(p);
  assert.ok(ask.classList.contains('team-ask-btn') && !ask.classList.contains('btn--primary'));
  assert.equal(ask.querySelector('.team-ask-btn__icon[aria-hidden="true"] svg[fill="none"][stroke="currentColor"]') !== null, true, 'the sparkle');
  assert.equal(ask.textContent, 'Ask Jenny');
  assert.equal(send.querySelector('.team-ask-btn__icon'), null);
  const tagged = box.composerParts(state({ jenny: true }));
  const [primary] = buttons(tagged);
  assert.ok(primary.classList.contains('team-ask-primary') && primary.classList.contains('btn--primary') && primary.querySelector('.team-ask-btn__icon svg'));
  assert.deepEqual([tagged.asking, box.composerParts(state()).asking, box.composerParts(state({ board: true })).asking], [true, false, false]);
});

test('stagedHtml X7: link chips are labelled as going with Send, files as going with Ask Jenny; an empty group has no label', () => {
  const both = parse(box.stagedHtml('<div class="team-ref-chip">#Launch</div>', '<div class="attachment-tray">shot.png</div>'));
  assert.deepEqual([...both.querySelectorAll('.team-staged__dest')].map((el) => el.textContent), ['With Send', 'With Ask Jenny']);
  assert.equal(both.querySelector('.team-staged__dest + .team-ref-chip').textContent, '#Launch', 'each label before its group');
  assert.equal(both.querySelector('.team-staged__dest + .attachment-tray').textContent, 'shot.png');
  assert.deepEqual([...parse(box.stagedHtml('', '<div class="attachment-tray"></div>')).querySelectorAll('.team-staged__dest')].map((el) => el.textContent), ['With Ask Jenny']);
  assert.equal(box.stagedHtml('', ''), '');
});

test('composerParts: outside the Board the rule leaves the bar for the footer, in this order: blocking reason, staging, Next up, the keyboard rule', () => {
  const rule = (over) => box.composerParts(state(over)).rule;
  assert.equal(parse(box.composerParts(state()).left).querySelector('.team-composer__hint'), null, 'not in the bar');
  assert.equal(rule({}), 'Enter sends · Ctrl+Enter asks Jenny');
  assert.equal(rule({ empty: true }), 'Enter sends · Ctrl+Enter asks Jenny', 'an empty draft keeps the rule: the reason is on the buttons');
  assert.equal(rule({ connection: 'offline' }), 'Offline. Your draft is here. Send it when the team reconnects.');
  assert.equal(rule({ connection: 'reconnecting' }), 'Reconnecting. Your draft is here. Send it when the team is back.');
  const noGpu = 'Nobody is sharing a GPU with Studio right now, so Jenny cannot answer here yet.';
  assert.equal(rule({ jenny: true, gpu: { team: 'Studio' } }), noGpu, 'a blocked primary says why');
  assert.equal(rule({ jenny: true, staged: 1, running: true, gpu: { team: 'Studio' } }), noGpu);
  assert.equal(rule({ staged: 1, running: true }), 'Files go to Jenny · Ctrl+Enter asks Jenny', 'staging before Next up');
  assert.equal(rule({ running: true, planOn: true }), 'Asking Jenny now joins Next up', 'Next up before the plan rule');
  assert.equal(rule({ jenny: true, running: true }), 'Asking Jenny now joins Next up');
  assert.equal(rule({ jenny: true }), 'Enter asks Jenny');
  assert.equal(rule({ refsHint: 'That board is gone.', running: true }), 'That board is gone.');
  const onBoard = box.composerParts(state({ board: true, boardHint: 'Shared with jenny-site' }));
  assert.deepEqual([onBoard.rule, parse(onBoard.left).querySelector('.team-composer__hint').textContent], ['', 'Shared with jenny-site'], 'the Board keeps its in-bar hint');
});
