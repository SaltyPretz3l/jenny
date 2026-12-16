'use strict';

// new-test-file: row 249 Step 4 (D4), the shared controls Team now takes as Local Chat draws them: a question card keeps
// its options' decoration and Row 243's caps, a pending plan is read-only by the plan document's own options (no
// markup patched afterwards), and Team Details keeps the row chain's settled-row memo (row 239 F2) across a live
// turn's repaints. The siblings (renderer-team-turn-pop.test.js, renderer-plan-document.test.js) are near the cap.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { escapeHtml } = require('../shared/string-utils');
const tl = require('../renderer/team/renderer-team-project-timeline');
const planDocs = require('../renderer/features/renderer-plan-document');
const { toLocalMessages, createTurnPop } = require('../renderer/team/renderer-team-turn-pop');
const { S1, OTHER, DOT, message, snapshot, flush } = require('./helpers/team-project-renderer-host');
const { mount, field, box, type } = require('./helpers/team-conversation-mount');

const dom = () => new JSDOM('<!doctype html><body><div id="host"></div></body>').window;
const parse = (window, html) => { const box = window.document.createElement('div'); box.innerHTML = html; return box; };

test('a Team question card keeps its options\' description, tag and recommended, and maps a pick back to the option id', () => {
  const window = dom();
  const pending = { question_ref: 'q1', stream_id: 's1', call_id: 'c1', questions: [{ id: 'pal', prompt: 'Pick a palette', options: [
    { id: 'opt_warm', label: 'Warm', description: 'Reds and ambers', tag: '2 min', recommended: true },
    { id: 'opt_cool', label: 'Cool' }, { id: 'opt_blank', label: '  ' }, 'Plain'] }] };
  const box = parse(window, tl.questionHtml(pending));
  const rows = [...box.querySelectorAll('[data-user-question-option]')].map((input) => input.closest('.user-questions-option'));
  assert.equal(rows.length, 3, 'a blank option is dropped, as the card drops it');
  assert.match(rows[0].querySelector('.user-questions-option-desc').textContent, /Reds and ambers/);
  assert.deepEqual([...rows[0].querySelectorAll('.user-questions-pill')].map((p) => p.textContent), ['Recommended', '2 min']);
  assert.equal(rows[1].querySelector('.user-questions-pill, .user-questions-option-desc'), null, 'no decoration it did not carry');
  const radios = box.querySelectorAll('[data-user-question-option]');
  radios[1].checked = true;
  assert.deepEqual(tl.collectAnswers(box, pending), [{ question_id: 'pal', answer: 'opt_cool' }], 'the id by place, never the label');
  radios[1].checked = false;
  radios[2].checked = true;
  assert.deepEqual(tl.collectAnswers(box, pending), [{ question_id: 'pal', answer: 'Plain' }], 'a string option is its own id');
});

test('a Team question card has Row 243\'s caps: 4 questions, 500 characters in a typed answer', () => {
  const window = dom();
  const questions = Array.from({ length: 6 }, (_, i) => ({ id: 'q' + i, prompt: 'Question ' + i }));
  const pending = { question_ref: 'q1', stream_id: 's1', questions };
  const box = parse(window, tl.questionHtml(pending));
  assert.equal(box.querySelectorAll('[data-user-question-id]').length, 4);
  box.querySelector('[data-user-question-free-text]').value = 'x'.repeat(900);
  const answers = tl.collectAnswers(box, pending);
  assert.deepEqual([answers.length, answers[0].answer.length], [4, 500]);
});

test('the plan document draws a pending plan read-only with the caller\'s decisions, or with no decision bar', () => {
  const window = dom();
  const plan = { title: 'Ship it', steps: ['First', 'Second'], state: 'pending', approval_id: 'ap1' };
  const editable = parse(window, planDocs.fullDocumentMarkup(plan, { escapeHtml }));
  assert.ok(editable.querySelector('[data-plan-title][role="button"]'), 'the local card is still editable');
  assert.ok(editable.querySelector('[data-plan-add-step]') && editable.querySelector('[draggable="true"]'));
  const actions = '<button data-x="1">Build it</button>';
  const html = planDocs.fullDocumentMarkup(plan, { escapeHtml, readOnly: true, actions });
  const ro = parse(window, html);
  assert.equal(ro.querySelector('[data-plan-title], [data-plan-step-text], [data-plan-step-raw], [draggable], [role="button"], [tabindex],'
    + ' [data-plan-step-controls], [data-plan-add-step], [data-plan-step-index]'), null, 'no editing hook');
  assert.equal(ro.querySelectorAll('.plan-document__add-step').length, 1, 'the add-step row stays as the spacer it is');
  assert.equal(ro.querySelector('[data-plan-actions]').innerHTML, actions, 'the caller\'s decisions');
  assert.deepEqual([...ro.querySelectorAll('.plan-document__step-text')].map((s) => s.textContent), ['First', 'Second']);
  const reader = parse(window, planDocs.fullDocumentMarkup(plan, { escapeHtml, readOnly: true, actions: false }));
  assert.equal(reader.querySelector('.plan-document__decision'), null, 'a reader gets no decision bar');
  const accepted = { ...plan, state: 'accepted', plan_id: 'p1', plan_edited: true };
  const own = parse(window, planDocs.collapsedReceiptMarkup(accepted, { escapeHtml, stateLabel: 'Accepted by <Dot>', buildSlot: false }));
  assert.equal(own.querySelector('.plan-document-receipt__state').textContent, 'Accepted by <Dot>', 'the caller\'s words, escaped');
  assert.equal(own.querySelector('[data-plan-build-accepted]'), null);
  const local = parse(window, planDocs.collapsedReceiptMarkup(accepted, { escapeHtml }));
  assert.match(local.querySelector('.plan-document-receipt__state').textContent, /^edited/);
  assert.ok(local.querySelector('[data-plan-build-accepted]'), 'the local receipt keeps its Build it slot');
});

test('Team Details keeps the settled rows of a live turn across repaints (row 239 F2): a settled answer is not drawn again', () => {
  const window = dom();
  const host = window.document.getElementById('host');
  const drawn = [];
  const markdown = (text) => { drawn.push(String(text || '')); return '<p>' + escapeHtml(String(text || '')) + '</p>'; };
  const p = createTurnPop({ host, doc: window.document, markdown, sessionKey: 'team-proj-1-conv-1' });
  const base = toLocalMessages([
    { id: 'u1', role: 'user', content: 'Check it', turn_id: 'turn-1', status: 'complete', author: { kind: 'member', member_id: 'm1' } },
    { id: 'a1', role: 'assistant', content: 'Settled words first.', status: 'complete', turn_id: 'turn-1' },
    { id: 't1', role: 'assistant', kind: 'tool_use', content: 'read_file', status: 'complete', turn_id: 'turn-1',
      tool_call: { call_id: 'c1', tool_name: 'read_file', input_json: '{"path":"a.js"}', status: 'completed' } },
    { id: 't2', role: 'tool', kind: 'tool_result', content: '', status: 'complete', turn_id: 'turn-1',
      tool_result: { call_id: 'c1', tool_name: 'read_file', output_text: 'ok', is_error: false, duration_ms: 4 } },
  ]);
  const tail = (text) => ({ id: 'live-s1', role: 'assistant', content: text, status: 'streaming', turn_id: 'turn-1' });
  const model = (messages) => ({ turnId: 'turn-1', title: 'Jenny\u2019s work', sub: '', live: true, canStop: false, canPrev: false, canNext: false,
    messages, extraHtml: '', note: '' });
  p.render(model(base.concat(tail('Now writing'))));
  const settled = () => drawn.filter((text) => text.includes('Settled words first.')).length;
  const first = settled();
  assert.ok(first >= 1, 'drawn once to begin with');
  p.render(model(base.concat(tail('Now writing more'))));
  p.render(model(base.concat(tail('Now writing more still'))));
  assert.equal(settled(), first, 'two repaints of the live tail draw the settled answer no more');
  assert.match(host.textContent, /Now writing more still/, 'the live tail is drawn');
  assert.match(host.textContent, /Settled words first\./);
  p.dispose();
});

// ------------------------------------------------------------ Send again with files (row 249 D3)

const FILES = [{ id: 'att_notes', kind: 'text', display_name: 'notes.md', mime_type: 'text/markdown' },
  { id: 'att_shot', kind: 'image', display_name: 'shot.png', mime_type: 'image/png' }];
const failedWithFiles = () => ({ ok: true, snapshot: snapshot({ messages: [
  message('u1', 'user', 'Write the essay', { author: { kind: 'member', member_id: DOT }, turn_id: 'turn_f', attachments: FILES }),
  message('a1', 'assistant', '', { kind: undefined, turn_id: 'turn_f', status: 'runtime_error' })] }) });
const sendAgain = (m) => m.q('[data-project-action="send-again"]').dispatchEvent(new m.window.MouseEvent('click', { bubbles: true, cancelable: true }));

test('Send again carries the failed prompt\'s files by id and leaves the box and its staged files alone', async (t) => {
  const m = mount(t, { open: failedWithFiles(), answers: { conversationSend: () => ({ ok: true }) } });
  await flush();
  type(m, 'a draft of my own');
  sendAgain(m);
  await flush();
  const sent = m.sent('conversationSend');
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].content || sent[0].text || sent[0].prompt, sent[0].attachment_ids], ['Write the essay', ['att_notes', 'att_shot']]);
  assert.equal(field(m).value, 'a draft of my own', 'the box is not touched');
});

test('Send again whose files the host no longer has sends nothing more, fills only an empty box, and names the files', async (t) => {
  const refused = () => ({ ok: false, error: { kind: 'forbidden', reason: 'attachment_not_owned' } });
  const m = mount(t, { open: failedWithFiles(), answers: { conversationSend: refused } });
  await flush();
  sendAgain(m);
  await flush();
  assert.equal(m.sent('conversationSend').length, 1, 'never sent again without its files');
  assert.equal(field(m).value, 'Write the essay', 'the prompt is put in the empty box');
  assert.match(box(m), /Not sent: notes\.md, shot\.png can no longer be sent from here\. Attach them again, then send\./);
  const d = mount(t, { open: failedWithFiles(), answers: { conversationSend: refused } });
  await flush();
  type(d, 'keep this draft');
  sendAgain(d);
  await flush();
  assert.equal(field(d).value, 'keep this draft', 'a draft is never overwritten');
  assert.match(box(d), /notes\.md, shot\.png/);
  const other = mount(t, { open: failedWithFiles(), answers: { conversationSend: () => ({ ok: false, error: { kind: 'busy', reason: 'session_busy' } }) } });
  await flush();
  sendAgain(other);
  await flush();
  assert.equal(field(other).value, '', 'a refusal that is not about the files fills nothing');
  assert.equal(m.sent('conversationSend').every((p) => p.session_id === S1 && p.team_id === OTHER), true);
});
