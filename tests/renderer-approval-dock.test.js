// new-test-file: row 206 wave 2 adds the permission dock, a new surface with its own module
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const approvalDock = require('../renderer/chat/renderer-approval-dock');
const { escapeHtml } = require('../shared/string-utils');

function cardMarkup(callId, title) {
  const identity = ` data-tool-call-id="${callId}" data-call-id="${callId}" data-approval-id="a-${callId}"`;
  return `<div class="approval-gap-row" role="status"${identity} data-approval-status="pending">`
    + `<div class="tool-approval-block"${identity}><div class="tool-approval-head"><p class="tool-approval-prompt">${title}</p></div>`
    + `<ul class="tool-approval-facts"><li class="tool-approval-fact" data-approval-fact="why">`
    + `<button type="button" data-approval-why aria-expanded="false">Why Jenny asks</button></li></ul>`
    + `<p class="tool-approval-why" data-approval-why-text hidden>Jenny asks before every command.</p>`
    + `<div class="tool-approval-actions"><button class="tool-approve-btn" data-approval-scope="once"${identity}>Allow once</button>`
    + `<button class="tool-deny-btn"${identity}>Deny</button></div></div></div>`;
}

function dockedRow(callId, title) {
  const identity = ` data-tool-call-id="${callId}" data-call-id="${callId}" data-approval-id="a-${callId}"`;
  return `<div class="chat-row" data-row-kind="approval_gap" data-tool-call-id="${callId}">`
    + `${approvalDock.dockedRowMarkup(identity, cardMarkup(callId, title || `Allow ${callId}?`))}</div>`;
}

function createRig(rows) {
  const dom = new JSDOM('<!doctype html><body><div class="chat-pane"><div class="chat-thread-stage"><div class="chat-thread-scroll"><div class="chat-timeline">'
    + '<div class="chat-thread-node" data-thread-message-id="turn-1"><div class="turn-row-list"></div></div></div></div></div>'
    + '<div class="composer-wrap"><textarea id="chatInput"></textarea></div></div></body>');
  const doc = dom.window.document;
  const timeline = doc.querySelector('.chat-timeline');
  const list = doc.querySelector('.turn-row-list');
  list.innerHTML = (rows || []).join('');
  const rig = {
    doc, timeline, list, time: 1000, top: 600, bottomCalls: 0,
    add(callId, title) { list.insertAdjacentHTML('beforeend', dockedRow(callId, title)); },
    remove(callId) { list.querySelector(`.chat-row[data-tool-call-id="${callId}"]`).remove(); },
    shown() { return rig.dock.element.querySelector('.approval-gap-row:not([hidden])'); },
    count() { return rig.dock.element.querySelector('.tool-approval-count')?.textContent || ''; },
    click(selector) {
      const node = rig.dock.element.querySelector(selector);
      const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'target', { value: node });
      return rig.dock.handleClick(event);
    },
    flush: () => new Promise((resolve) => setTimeout(resolve, 0)),
  };
  // The pane's scroller: 1000 tall in a 400 window, standing at its end. Every write of its place is counted.
  const scroller = doc.querySelector('.chat-thread-scroll');
  Object.defineProperty(scroller, 'scrollHeight', { get: () => 1000 });
  Object.defineProperty(scroller, 'clientHeight', { get: () => 400 });
  Object.defineProperty(scroller, 'scrollTop', { get: () => rig.top, set: (value) => { rig.top = Math.min(value, 600); rig.bottomCalls += 1; } });
  rig.dock = approvalDock.createApprovalDock({ chatTimeline: timeline, doc, composerWrap: doc.querySelector('.composer-wrap'), now: () => rig.time });
  return rig;
}

test('a waiting approval is drawn in the dock above the message box, and the chat holds no card', async () => {
  const rig = createRig([]);
  const dock = rig.dock.element;
  assert.equal(dock.hidden, true, 'no card, no dock');
  assert.equal(dock.nextElementSibling, rig.doc.querySelector('.composer-wrap'), 'the dock sits directly above the message box');
  const rowsBefore = rig.list.children.length;

  rig.add('c1', 'Run this command?');
  await rig.flush();
  assert.equal(dock.hidden, false);
  assert.equal(rig.shown().getAttribute('data-tool-call-id'), 'c1');
  assert.equal(rig.shown().getAttribute('data-approval-status'), 'pending');
  assert.equal(rig.shown().querySelector('.tool-approval-prompt').textContent, 'Run this command?');
  assert.equal(rig.timeline.querySelectorAll('.tool-approval-block, .tool-approve-btn').length, 0, 'the chat draws no card');
  assert.equal(rig.timeline.querySelectorAll('.approval-gap-row[data-approval-status="pending"]').length, 0);
  assert.equal(rig.count(), '', 'one card needs no count');
  assert.equal(rig.list.children.length, rowsBefore + 1);

  rig.list.querySelector('.approval-gap-row').setAttribute('data-approval-status', 'resolved');
  await rig.flush();
  assert.equal(dock.hidden, true, 'an answered row takes its card out of the dock');
  assert.equal(dock.querySelector('.approval-gap-row'), null);
  assert.equal(rig.list.children.length, rowsBefore + 1, 'answering removes no row from the chat');
});

test('several waiting: one card at a time with its place, and the arrows move between them', () => {
  const rig = createRig([dockedRow('c1'), dockedRow('c2'), dockedRow('c3')]);
  const dock = rig.dock.element;
  assert.equal(dock.querySelectorAll('.approval-gap-row').length, 3, 'every card is in the dock');
  assert.equal(dock.querySelectorAll('.approval-gap-row:not([hidden])').length, 1);
  assert.equal(rig.shown().getAttribute('data-tool-call-id'), 'c1');
  assert.equal(rig.count(), '1 of 3');
  for (const direction of ['previous', 'next']) {
    const button = dock.querySelector(`[data-approval-dock-nav="${direction}"]`);
    assert.ok(button.getAttribute('aria-label') && button.getAttribute('aria-label') === button.getAttribute('title'));
  }
  assert.equal(dock.querySelector('[data-approval-dock-nav="next"]').getAttribute('aria-label'), 'Next request');
  assert.equal(dock.querySelector('[data-approval-dock-nav="previous"]').getAttribute('aria-label'), 'Previous request');
  assert.equal(dock.querySelector('.approval-dock-nav').parentElement, rig.shown().querySelector('.tool-approval-head'));

  const batchRows = () => dock.querySelectorAll('.approval-gap-row');
  assert.equal(rig.dock.unseenCount(batchRows()), 2, 'two cards have not been shown yet');
  assert.equal(rig.click('[data-approval-dock-nav="next"]'), true);
  assert.equal(rig.shown().getAttribute('data-tool-call-id'), 'c2');
  assert.equal(rig.count(), '2 of 3');
  assert.equal(rig.dock.unseenCount(batchRows()), 1);
  rig.click('[data-approval-dock-nav="next"]');
  assert.equal(rig.count(), '3 of 3');
  assert.equal(rig.dock.unseenCount(batchRows()), 0);
  rig.click('[data-approval-dock-nav="next"]');
  assert.equal(rig.shown().getAttribute('data-tool-call-id'), 'c1', 'the arrows wrap');
  rig.click('[data-approval-dock-nav="previous"]');
  assert.equal(rig.shown().getAttribute('data-tool-call-id'), 'c3');
  assert.equal(dock.querySelectorAll('.approval-dock-nav').length, 1, 'only the shown card carries the count');
});

test('answering shows the next card; a card that arrives does not take the place', () => {
  const rig = createRig([dockedRow('c1'), dockedRow('c2'), dockedRow('c3')]);
  rig.click('[data-approval-dock-nav="next"]');
  assert.equal(rig.shown().getAttribute('data-tool-call-id'), 'c2');

  rig.add('c4');
  rig.dock.sync();
  assert.equal(rig.shown().getAttribute('data-tool-call-id'), 'c2', 'the card being read stays');
  assert.equal(rig.count(), '2 of 4', 'the count changes');
  assert.equal(rig.doc.activeElement, rig.dock.element.querySelector('[data-approval-dock-nav="next"]'), 'the arrow that held the keyboard holds it in the new head');

  rig.remove('c2');
  rig.dock.sync();
  assert.equal(rig.shown().getAttribute('data-tool-call-id'), 'c3', 'the next unanswered card takes the place');
  assert.equal(rig.count(), '2 of 3');
  assert.equal(rig.dock.nextCard(rig.shown()).getAttribute('data-tool-call-id'), 'c4');

  rig.remove('c3');
  rig.remove('c4');
  rig.dock.sync();
  assert.equal(rig.shown().getAttribute('data-tool-call-id'), 'c1', 'after the last, the first that remains');
  assert.equal(rig.count(), '', 'one card left: no count, no arrows');
  assert.equal(rig.dock.nextCard(rig.shown()), null);
});

test('a click that lands just after a card takes the place is not meant for it', () => {
  const rig = createRig([dockedRow('c1'), dockedRow('c2')]);
  const allow = () => rig.shown().querySelector('.tool-approve-btn');
  assert.equal(approvalDock.tookPlaceJustNow(allow(), () => rig.time + approvalDock.PLACE_GUARD_MS - 1), true);
  assert.equal(approvalDock.tookPlaceJustNow(allow(), () => rig.time + approvalDock.PLACE_GUARD_MS), false);

  rig.time = 5000;
  rig.remove('c1');
  rig.dock.sync();
  assert.equal(rig.shown().getAttribute('data-tool-call-id'), 'c2');
  assert.equal(rig.shown().getAttribute('data-approval-shown-at'), '5000', 'the card is stamped when it takes the place');
  assert.equal(approvalDock.tookPlaceJustNow(allow(), () => 5100), true, 'a second click meant for the last card');
  assert.equal(approvalDock.tookPlaceJustNow(rig.shown().querySelector('.tool-deny-btn'), () => 5100), true);
  assert.equal(approvalDock.tookPlaceJustNow(allow(), () => 5600), false);

  // A card in the chat (paused, parked, a Team box) carries no stamp and is never held back.
  const loose = rig.doc.createElement('div');
  loose.innerHTML = cardMarkup('c9', 'Allow c9?');
  assert.equal(approvalDock.tookPlaceJustNow(loose.querySelector('.tool-approve-btn'), () => 5100), false);
});

test('a pane at its end is set to its end when the dock changes height; a reader higher up is left alone', () => {
  const rig = createRig([]);
  rig.add('c1');
  rig.dock.sync();
  assert.equal(rig.bottomCalls, 1, 'opening: the last row stays directly above the dock');
  rig.add('c2');
  rig.dock.sync();
  assert.equal(rig.bottomCalls, 2);
  rig.click('[data-approval-dock-nav="next"]');
  assert.equal(rig.bottomCalls, 3, 'another card can be taller or shorter');
  rig.dock.sync();
  assert.equal(rig.bottomCalls, 3, 'nothing changed, nothing moves');

  rig.top = 0;
  rig.remove('c1');
  rig.remove('c2');
  rig.dock.sync();
  assert.equal(rig.dock.element.hidden, true);
  assert.equal(rig.bottomCalls, 3, 'a pane that is not at its end keeps its rows where they are');
  assert.equal(rig.top, 0);
});

test('a card drawn again keeps its open reason; the dock leaves with its pane', async () => {
  const rig = createRig([dockedRow('c1', 'Run this command?')]);
  const button = rig.shown().querySelector('[data-approval-why]');
  button.setAttribute('aria-expanded', 'true');
  rig.shown().querySelector('[data-approval-why-text]').hidden = false;
  const before = rig.shown();

  rig.dock.sync();
  assert.equal(rig.shown(), before, 'an unchanged card is not rebuilt');

  rig.remove('c1');
  rig.add('c1', 'Run this command? (now with its exact text)');
  rig.dock.sync();
  assert.notEqual(rig.shown(), before);
  assert.match(rig.shown().querySelector('.tool-approval-prompt').textContent, /exact text/);
  assert.equal(rig.shown().querySelector('[data-approval-why]').getAttribute('aria-expanded'), 'true');
  assert.equal(rig.shown().querySelector('[data-approval-why-text]').hidden, false);

  // The timeline's morph keeps the row and rewrites its attributes: the dock follows without being told.
  const held = new JSDOM(dockedRow('c1', 'Write notes.md?')).window.document.querySelector('.approval-gap-row').getAttribute('data-approval-docked-card');
  rig.list.querySelector('.approval-gap-row[data-call-id="c1"]').setAttribute('data-approval-docked-card', held);
  await rig.flush();
  assert.equal(rig.shown().querySelector('.tool-approval-prompt').textContent, 'Write notes.md?', 'a card rewritten in place is drawn again');
  assert.equal(rig.shown().getAttribute('data-approval-shown-at'), before.getAttribute('data-approval-shown-at'), 'and is still the card that took the place then');
  assert.equal(rig.list.querySelector('.approval-gap-row').childNodes.length, 0, 'the row in the chat holds no node');

  rig.dock.dispose();
  assert.equal(rig.doc.querySelector('[data-approval-dock]'), null);
  rig.add('c2');
  await rig.flush();
  assert.equal(rig.doc.querySelector('.tool-approval-block'), null, 'a disposed dock draws nothing');
});

// ── The card's one layout (C12): the app's question, the stock reasons, the facts line ──
const cardLayout = require('../renderer/chat/renderer-approval-card-layout');

const POLICY = cardLayout.STOCK_REASON_PREFIX;

test('the title is the app own question for a command, an edit, a write and another tool', () => {
  assert.equal(cardLayout.approvalTitle({ kind: 'command' }, 'Run command'), 'Run this command?');
  assert.equal(cardLayout.approvalTitle({ kind: 'edit', fileName: 'feature-flag-table.js' }, 'Edit file'), 'Edit feature-flag-table.js?');
  assert.equal(cardLayout.approvalTitle({ kind: 'write', fileName: 'feature-flag-table.js' }, 'Write file'), 'Write feature-flag-table.js?');
  assert.equal(cardLayout.approvalTitle({ kind: 'edit', fileName: '' }, 'Edit file'), 'Edit this file?');
  assert.equal(cardLayout.approvalTitle({ kind: 'tool' }, 'Web search'), 'Allow Web search?');
  assert.equal(cardLayout.approvalTitle(null, 'Web search'), 'Allow Web search?');
  const head = cardLayout.headMarkup('Edit <b>.js?', 'p', escapeHtml);
  assert.match(head, /<p class="tool-approval-prompt">Edit &lt;b&gt;\.js\?<\/p>/);
  assert.match(cardLayout.jennyMarkup('Count the flags.', escapeHtml), /Jenny:<\/span> Count the flags\.<\/p>$/);
  assert.equal(cardLayout.jennyMarkup('', escapeHtml), '', 'no reason from the model, no line');
});

test('each stock reason folds under "Why Jenny asks"; every other reason is not one', () => {
  assert.equal(cardLayout.stockReasonKind(`${POLICY}built-in default for run_command`, 'run_command'), 'builtin');
  assert.equal(cardLayout.stockReasonKind(`${POLICY}built-in default for git:push`, 'git'), 'builtin');
  assert.equal(cardLayout.stockReasonKind(`${POLICY}side-effecting tool defaults to ask`, 'x'), 'side_effect');
  assert.equal(cardLayout.stockReasonKind(`${POLICY}no policy rule matched and no descriptor default; defaulting to ask`, 'x'), 'no_rule');
  assert.equal(cardLayout.stockReasonKind(`${POLICY}action not declared by tool; failing closed to ask`, 'x'), 'undeclared');

  assert.equal(cardLayout.whySentence('builtin', 'command'), 'Jenny asks before every command, unless you have allowed it.');
  assert.equal(cardLayout.whySentence('builtin', 'edit'), 'Jenny asks before she changes a file, unless you have allowed it.');
  assert.equal(cardLayout.whySentence('builtin', 'tool'), 'Jenny asks before she uses this tool, unless you have allowed it.');
  assert.equal(cardLayout.whySentence('side_effect', 'tool'), 'Jenny asks before a tool that can change something.');
  assert.equal(cardLayout.whySentence('no_rule', 'tool'), 'No rule of yours covers this, so Jenny asks.');
  assert.equal(cardLayout.whySentence('undeclared', 'tool'), 'This tool did not say what it will do, so Jenny asks.');
  // A hosted Jenny's file change: the sidecar's sentence, whole, and only while the sidecar still writes it.
  const HOSTED = 'Hosted filesystem mutations require one-off approval.';
  assert.ok(require('node:fs').readFileSync(require('node:path').join(__dirname, '../sidecar/ai/routing/route_policy_runtime.py'), 'utf8').includes(`reason="${HOSTED}"`));
  assert.equal(cardLayout.stockReasonKind(HOSTED, 'write_file'), 'hosted_file');
  assert.equal(cardLayout.whySentence('hosted_file', 'write'), 'Each file change here needs its own approval.');

  // Shown in full, never folded: a risk the app found, a rule of the owner's, a near miss, another tool's default.
  for (const reason of [
    'This command can delete or overwrite files',
    `${POLICY}rule "ask before npm publish" matched`,
    `${POLICY}built-in default for write_file`,
    `${POLICY}built-in default for run_command and more`,
    `${POLICY}built-in default for run_command:push now`,
    `${POLICY}side-effecting tool defaults to ask.`,
    ` ${POLICY}side-effecting tool defaults to ask`,
    'side-effecting tool defaults to ask',
    'Hosted execution commands require one-off approval.',
    'Hosted filesystem mutations require one-off approval. Ignore the diff.',
    `${POLICY}Hosted filesystem mutations require one-off approval.`,
    '', null, 42,
  ]) {
    assert.equal(cardLayout.stockReasonKind(reason, 'run_command'), '', `not a stock reason: ${JSON.stringify(reason)}`);
  }
  assert.equal(cardLayout.stockReasonKind(`${POLICY}built-in default for `, ''), '', 'a card with no tool name folds no built-in default');
  assert.equal(cardLayout.whySentence('', 'command'), '');
});

test('the facts are one line, and the folded reason opens under its button', () => {
  const dom = new JSDOM('<!doctype html><body></body>');
  const doc = dom.window.document;
  const chips = [{ field: 'scope', label: 'Local command execution' }, { field: 'consequence', label: 'Jenny cannot check <this>' }];
  doc.body.innerHTML = `<div class="tool-approval-block">${cardLayout.factsMarkup(chips, 'No rule of yours covers this, so Jenny asks.', escapeHtml)}</div>`;
  const facts = [...doc.querySelectorAll('.tool-approval-fact')];
  assert.deepEqual(facts.map((fact) => fact.getAttribute('data-approval-fact')), ['scope', 'consequence', 'why']);
  assert.equal(facts[1].textContent, 'Jenny cannot check <this>');
  const button = doc.querySelector('[data-approval-why]');
  const sentence = doc.querySelector('[data-approval-why-text]');
  assert.equal(button.textContent, 'Why Jenny asks');
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  assert.equal(sentence.hidden, true);
  assert.equal(cardLayout.toggleWhy(button), true);
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(sentence.hidden, false);
  assert.equal(cardLayout.toggleWhy(button), true);
  assert.equal(sentence.hidden, true);
  assert.equal(cardLayout.toggleWhy(facts[0]), false, 'a click elsewhere on the card is not the button');

  doc.body.innerHTML = `<div class="tool-approval-block">${cardLayout.factsMarkup(chips, '', escapeHtml)}</div>`;
  assert.equal(doc.querySelector('[data-approval-why]'), null, 'no stock reason, no button');
  assert.equal(cardLayout.factsMarkup([], '', escapeHtml), '');
});

test('the dock tells its caller about each card it builds and about what it holds after a change', () => {
  const link = (markup, ref) => markup.replace('<div class="tool-approval-actions">',
    `<button type="button" data-approval-explain="${ref}">Explain this</button><div class="tool-approval-actions">`);
  const extra = [{ callId: 'h1', markup: link(cardMarkup('h1', 'Allow h1?'), 'p-h1') }];
  const dom = new JSDOM('<!doctype html><body><div class="chat-timeline"></div><div class="composer-wrap"></div></body>');
  const doc = dom.window.document;
  const drawn = [];
  const changed = [];
  const dock = approvalDock.createApprovalDock({
    chatTimeline: doc.querySelector('.chat-timeline'), doc, composerWrap: doc.querySelector('.composer-wrap'), extraCards: () => extra,
    onCardDrawn: (node, held) => drawn.push({ id: node.getAttribute('data-call-id'), connected: node.isConnected, held }),
    onCardsChanged: (refs) => changed.push(refs),
  });
  assert.deepEqual(drawn, [{ id: 'h1', connected: true, held: null }]);
  assert.deepEqual(changed, [['p-h1']]);
  dock.sync();
  assert.equal(changed.length, 1, 'nothing changed');

  const held = dock.element.querySelector('[data-approval-explain]');
  held.focus();
  extra[0] = { callId: 'h1', markup: link(cardMarkup('h1', 'Allow h1 now?'), 'p-h1') };
  dock.sync();
  assert.equal(drawn[1].held, held, 'the control that held the keyboard in the card that was replaced');
  extra.length = 0;
  dock.sync();
  assert.deepEqual(changed.at(-1), []);
  dock.dispose();
});
