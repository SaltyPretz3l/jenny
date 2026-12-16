'use strict';

// new-test-file: audit R1 (2026-12-14): the reasons a review card's controls are unavailable are visible text the controls are described by,
// not only a tooltip. renderer-team-approval-review.test.js is at 586 of its 600 lines.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const box = require('../renderer/team/renderer-team-project-box');
const review = require('../renderer/team/renderer-team-approval-review');
const { MAYA, DOT } = require('./helpers/team-project-renderer-host');

globalThis.inventory = { ...(globalThis.inventory || {}), actionButton: require('../renderer/inventory/action-button') };

const BASE = { approval_id: 'appr_1', call_id: 'call_1', tool_name: 'edit_file', summary: 'Edit src/a.css', prompter_member_id: MAYA };
const dom = new JSDOM('<!doctype html><html><body></body></html>');

function draw(entry, state = {}) {
  const previous = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const holder = dom.window.document.createElement('div');
    holder.innerHTML = box.cardHtml(entry, { role: 'admin', planMode: false, paused: false, projectName: 'jenny-site', prompter: 'Maya', busy: false, note: '', me: DOT, review: null,
      nameOf: (id) => ({ [DOT]: 'Dot', [MAYA]: 'Maya' }[id] || id), ...state });
    return holder;
  } finally { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; }
}
const said = (card, control) => {
  const id = control.getAttribute('aria-describedby');
  const el = id ? card.querySelector('#' + id) : null;
  return el ? el.textContent.replace(/\s+/g, ' ').trim() : null;
};

test('Second Eyes: the greyed Allow and its caret are described by the lock sentence on the card, not only by a tooltip', () => {
  const card = draw({ ...BASE, prompter_member_id: DOT }, { review: { mode: 'second_eyes', sole_writer: false } });
  const why = 'Second Eyes is on in jenny-site: someone other than you must allow your turn’s changes.';
  const allow = card.querySelector('.tool-approve-btn[data-approval-scope="once"]');
  assert.equal(said(card, allow), why);
  assert.equal(said(card, card.querySelector('.tool-approve-caret')), why);
  assert.equal(allow.hasAttribute('aria-description'), false, 'one description, not two');
  assert.equal(card.querySelector('[data-review-note="lock"]').hidden, false, 'the sentence is on the page');
});

test('a protected path: the greyed Always caret is described by the protected-path line on the card', () => {
  const card = draw({ ...BASE, protected_path: 'config' });
  const caret = card.querySelector('.tool-approve-caret');
  assert.equal(said(card, caret), 'Protected path: config. No rule ever allows it; a person always decides.');
});

test('a reader’s card waiting for a GPU says why Resume now and Deny are greyed, in text beside them', () => {
  const entry = { ...BASE, parked: true, state: 'ready_waiting_gpu', decision: { by: DOT, at: '2026-12-07T15:03:00.000Z' }, parked_at: '2026-12-07T15:03:00.000Z', expires_at: '2026-12-14T15:03:00.000Z' };
  const card = draw(entry, { role: 'reader' });
  const why = 'Only members who can write in this project can answer.';
  const resume = card.querySelector('[data-action="resume"]');
  assert.equal(resume.disabled, true);
  assert.equal(said(card, resume), why);
  assert.equal(said(card, card.querySelector('[data-action="deny"]')), why);
});

test('Deny and tell Jenny: while the note is blank its reason is text under the field, and it goes when there is a note', () => {
  const holder = dom.window.document.createElement('div');
  holder.innerHTML = review.guidanceHtml({ approval_id: 'appr_1' }, '', false);
  const send = holder.querySelector('[data-action="guidance-send"]');
  assert.equal(send.disabled, true);
  const blank = 'Write what Jenny should do instead, or use Deny without a note.';
  assert.equal(said(holder, send), blank);
  review.syncGuidance(holder.firstElementChild, 'Use the tokens');
  assert.equal(send.disabled, false);
  assert.equal(send.hasAttribute('aria-describedby'), false);
  assert.equal(holder.querySelector('[data-review-note="guidance-blank"]').textContent, '');
  review.syncGuidance(holder.firstElementChild, '  ');
  assert.equal(said(holder, send), blank);
});
