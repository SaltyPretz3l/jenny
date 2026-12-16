'use strict';

// new-test-file: the card-markup and settled-stamp cases would push renderer-user-questions-block.test.js past 600 lines.
const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const {
  renderUserQuestionsBlock,
  renderUserQuestionsReceipt,
} = require('../renderer/chat/renderer-user-questions-block');

test('a (Recommended) suffix becomes the pill; description and tag render only when present', () => {
  const html = renderUserQuestionsBlock({
    toolCallId: 'c', questionRef: 'r',
    questions: [{
      id: 'q', prompt: 'Which?', multi_select: false, allow_other: true,
      options: ['Fast (Recommended)', 'Safe [recommended]  ', 'Plain', 'Tagged', '(Recommended)'],
      option_details: [null, { description: 'Slower <b>but</b> safe', tag: 'slow' }, undefined, { tag: 'x'.repeat(40), recommended: true }],
    }],
  });
  const dom = new JSDOM(`<div>${html}</div>`);
  const rows = Array.from(dom.window.document.querySelectorAll('[data-user-question-id="q"] label.user-questions-option:not(.user-questions-other-trigger)'));
  const info = rows.map((row) => ({
    value: row.querySelector('input').value,
    label: row.querySelector('.user-questions-option-label').textContent,
    rec: Boolean(row.querySelector('.user-questions-pill--rec')),
    pills: Array.from(row.querySelectorAll('.user-questions-pill')).map((pill) => pill.textContent),
    desc: row.querySelector('.user-questions-option-desc')?.textContent ?? null,
  }));
  assert.deepEqual(info, [
    { value: 'Fast (Recommended)', label: 'Fast', rec: true, pills: ['Recommended'], desc: null },
    { value: 'Safe [recommended]', label: 'Safe', rec: true, pills: ['Recommended', 'slow'], desc: 'Slower <b>but</b> safe' },
    { value: 'Plain', label: 'Plain', rec: false, pills: [], desc: null },
    { value: 'Tagged', label: 'Tagged', rec: true, pills: ['Recommended'], desc: null },
    { value: '(Recommended)', label: '(Recommended)', rec: false, pills: [], desc: null },
  ]);
  assert.equal(dom.window.document.querySelectorAll('.user-questions-option-desc').length, 1, 'no empty description element');
  assert.equal(dom.window.document.querySelectorAll('b').length, 0, 'model text stays escaped');
  dom.window.close();
});

test('raw object options (reload path) are normalized, and every question with options offers Other', () => {
  const html = renderUserQuestionsBlock({
    toolCallId: 'c', questionRef: 'r',
    questions: [
      {
        id: 'single', prompt: 'Raw', header: 'H'.repeat(30),
        options: [{ label: 'One', description: 'first', tag: 'a', recommended: true }, { text: 'Two' }, { value: 'Three' }, { nothing: true }, 7, 'Four'],
        option_details: [{ description: 'ignored: the object wins', tag: 'b' }],
      },
      { id: 'noother', prompt: 'No other', options: ['X'], allow_other: false },
      { id: 'multi', prompt: 'Multi', options: ['X'], multi_select: true },
      { id: 'multiother', prompt: 'Multi other', options: ['X'], multi_select: true, allow_other: true },
      { id: 'free', prompt: 'Free', options: [], allow_other: true },
    ].slice(0, 4),
  });
  const doc = new JSDOM(`<div>${html}</div>`).window.document;
  const values = Array.from(doc.querySelectorAll('[data-user-question-id="single"] [data-user-question-option]')).map((input) => input.value);
  assert.deepEqual(values, ['One', 'Two', 'Three', 'Four']);
  const first = doc.querySelector('[data-user-question-id="single"] .user-questions-option');
  assert.equal(first.querySelector('.user-questions-option-desc').textContent, 'first');
  assert.deepEqual(Array.from(first.querySelectorAll('.user-questions-pill')).map((pill) => pill.textContent), ['Recommended', 'a']);
  const hasOther = (id) => Boolean(doc.querySelector(`[data-user-question-id="${id}"] [data-user-question-other-toggle]`));
  assert.deepEqual(['single', 'noother', 'multi', 'multiother'].map(hasOther), [true, true, true, true]);
  const stamp = new JSDOM(`<div>${renderUserQuestionsReceipt({
    toolCallId: 'c', resultKind: 'user_questions_answered',
    questions: [{ id: 'q', prompt: 'Long header here', header: 'H'.repeat(30), options: ['A'] }],
    answers: [{ id: 'q', value: 'A' }],
  })}</div>`).window.document;
  assert.equal(stamp.querySelector('.user-questions-chip b').textContent, 'Long header here', 'a header over 24 characters is dropped');
});

test('the active question holds the digits and the wait line counts down to Submit', () => {
  const html = renderUserQuestionsBlock({
    toolCallId: 'c', questionRef: 'r',
    questions: [
      { id: 'a', prompt: 'First', options: ['A1', 'A2'], allow_other: true },
      { id: 'b', prompt: 'Second', options: ['B1', 'B2'] },
      { id: 'c', prompt: 'Third', options: ['C1'], multi_select: true, optional: true },
    ],
  });
  const doc = new JSDOM(`<div>${html}</div>`).window.document;
  const keys = (id) => Array.from(doc.querySelectorAll(`[data-user-question-id="${id}"] .user-questions-option .user-questions-key`)).map((key) => key.textContent);
  assert.deepEqual(keys('a'), ['1', '2', '3']);
  assert.deepEqual(keys('b'), ['', '', ''], 'an inactive question keeps empty slots, Other included');
  assert.deepEqual(keys('c'), ['1', '2'], 'a multi-select question keeps its numbers, Other included');
  assert.equal(doc.querySelector('[data-user-question-id="a"]').dataset.active, 'true');
  assert.equal(doc.querySelector('[data-user-question-id="b"]').dataset.active, 'false');
  assert.equal(doc.querySelector('.user-questions-progress').textContent, '0 of 2 answered', 'an optional question is not required');
  assert.equal(doc.querySelector('.user-questions-wait').textContent, 'Answer 2 more to submit');
  assert.equal(doc.querySelector('[data-user-question-id="c"] .user-questions-prompt').textContent, 'Third · choose any · optional');
});

test('an answered stamp is one line of chips; the panel holds the full prompts, answers and note', () => {
  const long = 'long answer '.repeat(40).trim();
  const html = renderUserQuestionsReceipt({
    toolCallId: 'call-<receipt>',
    resultKind: 'user_questions_answered',
    questions: [
      { id: 'single', prompt: '<script>Pick one</script> of the following options', header: 'Pick', options: ['Alpha'] },
      { id: 'other', prompt: 'Other choice please', options: ['Known'], allow_other: true, multi_select: true },
      { id: 'missing', prompt: 'Optional note', options: [], optional: true },
      { id: 'long', prompt: 'Why', header: 'Why', options: [] },
    ],
    answers: [
      { id: 'single', value: 'Alpha' },
      { id: 'other', value: ['Known', 'Second'], other: '<img src=x onerror=alert(1)>' },
      { id: 'long', value: long },
    ],
    note: 'Use <i>staging</i>\nfirst',
  });
  const doc = new JSDOM(`<div>${html}</div>`).window.document;
  const stamp = doc.querySelector('details.user-questions-stamp');
  assert.equal(stamp.dataset.toolCallId, 'call-<receipt>');
  assert.equal(stamp.hasAttribute('open'), false);
  assert.equal(stamp.querySelector('summary.user-questions-stamp-btn .user-questions-stamp-lead').textContent, '✓ Answered');
  const chips = Array.from(stamp.querySelectorAll('summary .user-questions-chip')).map((chip) => chip.textContent);
  assert.deepEqual(chips, [
    'Pick Alpha',
    'Other choice please Known, Second, Other: <img src=x onerror=alert(1)>',
    `Why ${long}`,
    '+ note',
  ], 'a missing header falls back to the first three words of the prompt');
  const qa = Array.from(stamp.querySelectorAll('.user-questions-stamp-panel .user-questions-qa')).map((row) => [
    row.querySelector('.user-questions-qa-q').textContent, row.querySelector('.user-questions-qa-a').textContent,
  ]);
  assert.deepEqual(qa, [
    ['<script>Pick one</script> of the following options', 'Alpha'],
    ['Other choice please', 'Known, Second, Other: <img src=x onerror=alert(1)>'],
    ['Optional note', 'Skipped'],
    ['Why', long],
    ['Your note', 'Use <i>staging</i>\nfirst'],
  ]);
  assert.equal(stamp.querySelectorAll('.user-questions-qa-a.is-skipped').length, 1);
  assert.equal(stamp.querySelectorAll('script, img, i').length, 0, 'model text stays escaped');
  assert.equal(stamp.querySelector('.user-questions-receipt-rule'), null);
  assert.ok(stamp.classList.contains('user-questions-receipt'), 'the outer element keeps the receipt class');
});

test('a reply stamp shows the reply start in its chip and the full reply, then the prompts, in the panel', () => {
  const reply = '<b>Use Postgres</b> because of the audit trail. ' + 'x'.repeat(2500);
  const html = renderUserQuestionsReceipt({
    toolCallId: 'call-1',
    resultKind: 'user_questions_answered',
    reply,
    questions: [{ id: 'db', prompt: 'Which database?', options: ['A'], multi_select: false, allow_other: false }],
    answers: [],
  });
  const doc = new JSDOM(`<div>${html}</div>`).window.document;
  assert.equal(doc.querySelector('summary .user-questions-stamp-lead').textContent, '✓ Replied');
  const chip = doc.querySelector('summary .user-questions-chip').textContent;
  assert.ok(chip.startsWith('<b>Use Postgres</b> because') && chip.length <= 80);
  const panel = doc.querySelector('.user-questions-stamp-panel');
  const shown = panel.querySelector('.user-questions-qa-a').textContent;
  assert.ok(shown.startsWith('<b>Use Postgres</b> because'));
  assert.equal(shown.length, 2000, 'the reply is bounded');
  assert.deepEqual(Array.from(panel.querySelectorAll('.user-questions-qa-q')).map((node) => node.textContent), ['Which database?']);
  assert.equal(doc.querySelectorAll('b').length, 0);
  const blank = renderUserQuestionsReceipt({ toolCallId: 'c', resultKind: 'user_questions_answered', reply: '   ', questions: [{ id: 'a', prompt: 'Q' }], answers: [] });
  assert.match(blank, /You skipped Jenny&#39;s questions/, 'a blank reply with no answers reads as skipped');
});

test('receipt renders skipped and stale lines, lists known prompts on a stale stamp, and rejects unknown result kinds', () => {
  const skipped = renderUserQuestionsReceipt({ toolCallId: 'call-1', resultKind: 'user_questions_declined' });
  const stale = renderUserQuestionsReceipt({ toolCallId: 'call-1', resultKind: 'unknown', stale: true });
  assert.match(skipped, /–<\/span>You skipped Jenny&#39;s questions/);
  assert.match(stale, /–<\/span>These questions are no longer active/);
  assert.doesNotMatch(stale, /<details|user-questions-qa/, 'no prompts were given');
  assert.equal(renderUserQuestionsReceipt({ toolCallId: 'call-1', resultKind: 'unknown' }), '');
  const withPrompts = new JSDOM(`<div>${renderUserQuestionsReceipt({
    toolCallId: 'call-1', stale: true, questions: [{ id: 'a', prompt: 'First?' }, { id: 'b', prompt: 'Second?' }],
  })}</div>`).window.document;
  assert.equal(withPrompts.querySelector('details.user-questions-stamp summary').textContent.trim(), '– These questions are no longer active');
  assert.deepEqual(Array.from(withPrompts.querySelectorAll('.user-questions-qa-q')).map((node) => node.textContent), ['First?', 'Second?']);
  const noPick = renderUserQuestionsReceipt({ toolCallId: 'c', resultKind: 'user_questions_answered', questions: [{ id: 'a', prompt: 'Q' }], answers: [] });
  assert.match(noPick, /You skipped Jenny&#39;s questions/);
});
