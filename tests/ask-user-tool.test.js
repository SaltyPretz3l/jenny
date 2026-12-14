'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const tool = require('../services/tools/builtin/ask-user-tool');
const { answerUserQuestions, declineUserQuestions } = require('../services/backend/backend-chat-stream');

function buildContext(overrides = {}) {
  const events = [];
  const backendService = {
    currentModel: 'test-model',
    pendingUserQuestions: new Map(),
    emit(name, payload) {
      events.push({ name, payload });
    },
  };
  return {
    context: {
      sessionId: 'session_1',
      streamId: 'stream_1',
      callId: 'call_1',
      backendService,
      ...overrides,
    },
    backendService,
    events,
  };
}

test('normalizeQuestions clamps counts, lengths, options, and duplicate ids', () => {
  const questions = tool.normalizeQuestions({
    questions: Array.from({ length: 6 }, (_, index) => ({
      id: index < 2 ? 'duplicate' : `question_${index}`,
      prompt: `Prompt ${index} ${'p'.repeat(600)}`,
      options: Array.from({ length: 10 }, (__, optionIndex) => (
        `Option ${optionIndex} ${'o'.repeat(100)}`
      )),
      allow_other: index === 0,
      multi_select: index === 1,
    })),
  });

  assert.equal(questions.length, 4);
  assert.equal(questions[0].id, 'duplicate');
  assert.notEqual(questions[1].id, 'duplicate');
  assert.equal(new Set(questions.map((question) => question.id)).size, questions.length);
  assert.ok(questions.every((question) => question.id.length <= tool.LIMITS.id));
  assert.ok(questions.every((question) => question.prompt.length <= tool.LIMITS.prompt));
  assert.ok(questions.every((question) => question.options.length <= tool.LIMITS.options));
  assert.ok(questions.every((question) => (
    question.options.every((option) => option.length <= tool.LIMITS.option)
  )));
  assert.equal(questions[0].allow_other, true);
  assert.equal(questions[1].multi_select, true);
});

test('normalizeQuestions supplies bounded fallback ids and skips unusable questions', () => {
  const questions = tool.normalizeQuestions({
    questions: [
      { id: '', prompt: 'First question' },
      { prompt: 'Second question' },
      { id: 'ignored', prompt: '   ' },
      null,
    ],
  });

  assert.deepEqual(questions.map((question) => question.id), ['q1', 'q2']);
});

test('execute returns a structured failure for a structurally empty payload', async () => {
  const { context } = buildContext();
  const result = await tool.execute({ questions: [{ id: 'empty', prompt: ' ' }] }, context);

  assert.equal(result.isError, true);
  assert.equal(result.metadata.result_kind, 'user_questions');
  assert.match(result.content, /usable question/i);
});

test('execute blocks until answerUserQuestions resolves it and returns clamped answers', async () => {
  const { context, backendService, events } = buildContext();
  let settled = false;
  const pendingResult = tool.execute({
    questions: [{ id: 'choice', prompt: 'Which direction?', options: ['A', 'B'] }],
  }, context).then((result) => {
    settled = true;
    return result;
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'the tool result must wait for the user response');
  assert.equal(backendService.pendingUserQuestions.size, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].name, 'chat-stream');
  assert.equal(events[0].payload.type, 'user_questions_requested');
  assert.equal(events[0].payload.turnId, context.streamId, 'legacy callers retain their stream identity');
  assert.equal(events[0].payload.resultKind, 'user_questions');
  assert.equal(events[0].payload.status, 'pending_user_input');
  assert.deepEqual(events[0].payload.input.questions, events[0].payload.questions);

  const [questionRef] = backendService.pendingUserQuestions.keys();
  assert.equal(answerUserQuestions(backendService, questionRef, {
    answers: [{ id: 'choice', value: 'A'.repeat(700) }],
  }), true);

  const result = await pendingResult;
  assert.equal(result.isError, false);
  assert.equal(result.metadata.result_kind, 'user_questions_answered');
  assert.equal(result.metadata.answers[0].value.length, tool.LIMITS.answer);
  assert.match(result.content, /Which direction\?/);
  assert.equal(backendService.pendingUserQuestions.size, 0);
});

test('execute returns a non-error declined result', async () => {
  const { context, backendService } = buildContext();
  const pendingResult = tool.execute({
    questions: [{ id: 'choice', prompt: 'Choose?' }],
  }, context);

  await new Promise((resolve) => setImmediate(resolve));
  const [questionRef] = backendService.pendingUserQuestions.keys();
  assert.equal(declineUserQuestions(backendService, questionRef), true);

  const result = await pendingResult;
  assert.equal(result.isError, false);
  assert.equal(result.content, 'The user declined to answer.');
  assert.deepEqual(result.metadata, { result_kind: 'user_questions_declined' });
});

test('an already-aborted turn declines without emitting a stale question card', async () => {
  const controller = new AbortController();
  controller.abort();
  const { context, backendService, events } = buildContext({ abortSignal: controller.signal });

  const result = await tool.execute({
    questions: [{ id: 'choice', prompt: 'Choose?' }],
  }, context);

  assert.equal(result.isError, false);
  assert.equal(result.metadata.result_kind, 'user_questions_declined');
  assert.equal(backendService.pendingUserQuestions.size, 0);
  assert.deepEqual(events, []);
});

test('multi_select answers remain arrays while single-select arrays collapse', async () => {
  const { context, backendService } = buildContext();
  const pendingResult = tool.execute({
    questions: [
      { id: 'many', prompt: 'Pick several', multi_select: true },
      { id: 'one', prompt: 'Pick one', multi_select: false },
    ],
  }, context);

  await new Promise((resolve) => setImmediate(resolve));
  const [questionRef] = backendService.pendingUserQuestions.keys();
  answerUserQuestions(backendService, questionRef, {
    answers: [
      { id: 'many', value: ['alpha', 'beta'] },
      { id: 'one', value: ['first', 'second'] },
    ],
  });

  const result = await pendingResult;
  assert.deepEqual(result.metadata.answers, [
    { id: 'many', value: ['alpha', 'beta'] },
    { id: 'one', value: 'first' },
  ]);
});

test('unanswered questions render as (skipped) without changing normalized metadata', async () => {
  const { context, backendService } = buildContext();
  const pendingResult = tool.execute({
    questions: [
      { id: 'missing', prompt: 'Missing entry?' },
      { id: 'empty', prompt: 'Empty string?' },
      { id: 'many', prompt: 'Empty multi-select?', multi_select: true },
    ],
  }, context);

  await new Promise((resolve) => setImmediate(resolve));
  const [questionRef] = backendService.pendingUserQuestions.keys();
  answerUserQuestions(backendService, questionRef, {
    answers: [
      { id: 'empty', value: '' },
      { id: 'many', value: [] },
    ],
  });

  const result = await pendingResult;
  assert.equal(result.content, [
    'Q: Missing entry?\nA: (skipped)',
    'Q: Empty string?\nA: (skipped)',
    'Q: Empty multi-select?\nA: (skipped)',
  ].join('\n\n'));
  assert.deepEqual(result.metadata.answers, [
    { id: 'empty', value: '' },
    { id: 'many', value: [] },
  ]);
});

test('an Other answer with no option picked reads as the Other text alone', async () => {
  const { context, backendService } = buildContext();
  const pendingResult = tool.execute({
    questions: [{ id: 'dest', prompt: 'Where?', options: ['E:'], allow_other: true }],
  }, context);
  await new Promise((resolve) => setImmediate(resolve));
  const [questionRef] = backendService.pendingUserQuestions.keys();
  answerUserQuestions(backendService, questionRef, { answers: [{ id: 'dest', value: '', other: 'NAS share' }] });
  const result = await pendingResult;
  assert.equal(result.content, 'Q: Where?\nA: (Other: NAS share)');
});

test('a reply typed in the composer answers the questions in the user\'s own words', async () => {
  const { context, backendService } = buildContext();
  const pendingResult = tool.execute({
    questions: [{ id: 'dest', prompt: 'Where?', options: ['E:', 'OneDrive'] }],
  }, context);
  await new Promise((resolve) => setImmediate(resolve));
  const [questionRef] = backendService.pendingUserQuestions.keys();
  assert.equal(answerUserQuestions(backendService, questionRef, { reply: `  Neither, use the NAS.${'x'.repeat(2500)}  ` }), true);
  const result = await pendingResult;
  assert.equal(result.isError, false);
  assert.match(result.content, /^The user replied in their own words instead of using the answer form:\nNeither, use the NAS\./);
  assert.equal(result.metadata.result_kind, 'user_questions_answered');
  assert.deepEqual(result.metadata.answers, []);
  assert.equal(result.metadata.reply.length, tool.LIMITS.reply);
  assert.ok(result.metadata.reply.startsWith('Neither, use the NAS.'));
  assert.equal(backendService.pendingUserQuestions.size, 0);
});

test('a blank reply falls back to the answers it came with', async () => {
  const { context, backendService } = buildContext();
  const pendingResult = tool.execute({ questions: [{ id: 'one', prompt: 'One?' }] }, context);
  await new Promise((resolve) => setImmediate(resolve));
  const [questionRef] = backendService.pendingUserQuestions.keys();
  answerUserQuestions(backendService, questionRef, { reply: '   ', answers: [{ id: 'one', value: 'yes' }] });
  const result = await pendingResult;
  assert.equal(result.metadata.reply, undefined);
  assert.deepEqual(result.metadata.answers, [{ id: 'one', value: 'yes' }]);
});

test('summaries pluralise the question count', () => {
  const question = (prompt) => ({ prompt });
  assert.equal(tool.summarize({}), 'Ask user 1 question');
  assert.equal(tool.summarize({ questions: [] }), 'Ask user 1 question');
  assert.equal(tool.summarize({ questions: [question('a')] }), 'Ask user 1 question');
  assert.equal(tool.summarize({ questions: [question('a'), question('b')] }), 'Ask user 2 questions');
});

test('questions without an id get q1, q2 by position and the call proceeds', async () => {
  const { context, backendService, events } = buildContext();
  const pending = tool.execute({
    questions: [{ prompt: 'First?', options: ['A'] }, { prompt: 'Second?' }],
  }, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events[0].payload.questions.map((question) => question.id), ['q1', 'q2']);
  const [questionRef] = backendService.pendingUserQuestions.keys();
  answerUserQuestions(backendService, questionRef, { answers: [{ id: 'q1', value: 'A' }] });
  const result = await pending;
  assert.equal(result.isError, false);
  assert.deepEqual(result.metadata.answers, [{ id: 'q1', value: 'A' }]);
});

test('an option given as an object is read from its label, text or value', () => {
  const [question] = tool.normalizeQuestions({
    questions: [{
      prompt: 'Proceed?',
      options: ['Plain', { label: 'Yes' }, { text: 'No' }, { value: 'Maybe' }, { label: 'Pick', value: 'ignored' }],
    }],
  });
  assert.deepEqual(question.options, ['Plain', 'Yes', 'No', 'Maybe', 'Pick']);
});

test('an option that cannot be read as text fails the call and names the question and the option', async () => {
  const { context, backendService, events } = buildContext();
  for (const bad of [7, null, { name: 'Yes' }, { label: 5 }, ['Yes'], true]) {
    const result = await tool.execute({
      questions: [{ id: 'go', prompt: 'Proceed?', options: ['Yes', bad] }],
    }, context);
    assert.equal(result.isError, true, JSON.stringify(bad));
    assert.equal(result.metadata.result_kind, 'user_questions');
    assert.match(result.content, /question "go"/);
    assert.match(result.content, /option 2/);
    assert.match(result.content, /text such as "Yes"/);
  }
  assert.equal(backendService.pendingUserQuestions.size, 0, 'nothing was left waiting');
  assert.equal(events.length, 0, 'no question card was shown');
});

test('a blank text option is still dropped and the question without options is fine', () => {
  const [question] = tool.normalizeQuestions({ questions: [{ prompt: 'Proceed?', options: ['  ', 'Yes'] }] });
  assert.deepEqual(question.options, ['Yes']);
});

test('an option over the limit fails the call with its length instead of being clipped', async () => {
  const { context, backendService, events } = buildContext();
  const long = `Full bootstrap: compiling skeleton plus lints, the content linter, ${'and more '.repeat(26)}verified green`;
  assert.ok(long.length > tool.LIMITS.option);
  for (const option of [long, { label: long }]) {
    const result = await tool.execute({
      questions: [{ id: 'scope', prompt: 'How deep?', options: ['Shallow', option] }],
    }, context);
    assert.equal(result.isError, true);
    assert.match(result.content, /option 2 of question "scope" is \d+ characters/);
    assert.match(result.content, new RegExp(`at most ${tool.LIMITS.option}`));
  }
  const exact = 'x'.repeat(tool.LIMITS.option);
  const [question] = tool.normalizeQuestions({ questions: [{ prompt: 'Fits?', options: [`  ${exact}  `] }] });
  assert.deepEqual(question.options, [exact], 'an option at the limit is kept whole');
  assert.equal(backendService.pendingUserQuestions.size, 0, 'nothing was left waiting');
  assert.equal(events.length, 0, 'no question card was shown');
});

test('the manifest schema states the option limit the tool enforces', () => {
  const manifest = require('../services/tools/tool-manifest.json');
  const entry = manifest.tools.find((candidate) => candidate.name === 'ask_user');
  const properties = entry.parameters.properties.questions.items.properties;
  const [text, object] = properties.options.items.anyOf;
  assert.equal(text.maxLength, tool.LIMITS.option);
  assert.equal(object.properties.label.maxLength, tool.LIMITS.option);
  assert.equal(object.properties.description.maxLength, tool.LIMITS.description);
  assert.equal(object.properties.tag.maxLength, undefined, 'a long tag is dropped by the tool, not refused by the schema');
  assert.equal(object.properties.recommended.type, 'boolean');
  assert.deepEqual(object.required, ['label']);
  assert.equal(object.additionalProperties, false);
  assert.equal(properties.header.maxLength, undefined, 'a long header is dropped by the tool, not refused by the schema');
  assert.equal(properties.optional.type, 'boolean');
  assert.match(entry.description, new RegExp(`at most ${tool.LIMITS.option} characters`));
});

test('a 200-character string option is accepted and emitted whole', async () => {
  const { context, backendService, events } = buildContext();
  const long = `Full bootstrap: ${'and more '.repeat(21)}`.trim().slice(0, 200).trim();
  assert.ok(long.length > 120 && long.length <= 200);
  const pending = tool.execute({
    questions: [{ id: 'scope', prompt: 'How deep?', options: ['Shallow', long] }],
  }, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.length, 1, 'the question card was shown');
  assert.deepEqual(events[0].payload.questions[0].options, ['Shallow', long]);
  const [questionRef] = backendService.pendingUserQuestions.keys();
  answerUserQuestions(backendService, questionRef, { answers: [{ id: 'scope', value: long }] });
  const result = await pending;
  assert.equal(result.isError, false);
  assert.deepEqual(result.metadata.answers, [{ id: 'scope', value: long }]);
});

test('an option of 240 characters is kept whole and 241 refuses the call', async () => {
  const { context, backendService, events } = buildContext();
  assert.equal(tool.LIMITS.option, 240);
  const [fits] = tool.normalizeQuestions({ questions: [{ prompt: 'Fits?', options: ['y'.repeat(240)] }] });
  assert.equal(fits.options[0].length, 240);
  const result = await tool.execute({
    questions: [{ id: 'big', prompt: 'Fits?', options: ['No', 'y'.repeat(241)] }],
  }, context);
  assert.equal(result.isError, true);
  assert.match(result.content, /option 2 of question "big" is 241 characters; options are at most 240/);
  assert.equal(backendService.pendingUserQuestions.size, 0);
  assert.equal(events.length, 0);
});

test('object options carry description, tag and recommended in option_details aligned with options', () => {
  const [question] = tool.normalizeQuestions({
    questions: [{
      prompt: 'Which?',
      options: [
        'Plain',
        { label: 'Fast', description: '  Skips the lint pass.  ', tag: ' 2 min ', recommended: true },
        { label: 'Slow', tag: '10 min' },
        { label: 'Bare', description: '   ', tag: '', recommended: false },
        { label: 'Odd', recommended: 'yes' },
      ],
    }],
  });
  assert.deepEqual(question.options, ['Plain', 'Fast', 'Slow', 'Bare', 'Odd']);
  assert.deepEqual(question.option_details, [
    null,
    { description: 'Skips the lint pass.', tag: '2 min', recommended: true },
    { tag: '10 min' },
    null,
    null,
  ]);
  assert.equal(question.option_details.length, question.options.length);
});

test('option_details stays aligned when a blank option is dropped', () => {
  const [question] = tool.normalizeQuestions({
    questions: [{ prompt: 'Which?', options: ['  ', { label: 'Kept', description: 'Why' }, { label: ' ' }] }],
  });
  assert.deepEqual(question.options, ['Kept']);
  assert.deepEqual(question.option_details, [{ description: 'Why' }]);
});

test('a question with no option detail has no option_details key', () => {
  const [question] = tool.normalizeQuestions({
    questions: [{ prompt: 'Which?', options: ['A', { label: 'B' }, { label: 'C', description: '', tag: '  ' }] }],
  });
  assert.equal('option_details' in question, false);
  assert.equal('header' in question, false);
  assert.equal('optional' in question, false);
});

test('a description over 300 characters refuses the call and names the description', async () => {
  const { context, backendService, events } = buildContext();
  const [fits] = tool.normalizeQuestions({
    questions: [{ prompt: 'Which?', options: [{ label: 'A', description: 'd'.repeat(300) }] }],
  });
  assert.equal(fits.option_details[0].description.length, 300);
  for (const option of [{ label: 'B', description: 'd'.repeat(301) }, { text: 'B', description: 'd'.repeat(301) }]) {
    const result = await tool.execute({
      questions: [{ id: 'why', prompt: 'Which?', options: ['A', option] }],
    }, context);
    assert.equal(result.isError, true);
    assert.match(result.content, /option 2 of question "why" has a description of 301 characters; descriptions are at most 300/);
  }
  assert.equal(backendService.pendingUserQuestions.size, 0);
  assert.equal(events.length, 0);
});

test('a tag over 32 characters is dropped and a header over 24 characters is dropped, not refused', () => {
  const [question] = tool.normalizeQuestions({
    questions: [{
      prompt: 'Which?',
      header: 'h'.repeat(25),
      options: [{ label: 'A', tag: 't'.repeat(33), description: 'kept' }, { label: 'B', tag: 't'.repeat(32) }],
    }],
  });
  assert.equal('header' in question, false);
  assert.deepEqual(question.option_details, [{ description: 'kept' }, { tag: 't'.repeat(32) }]);
  const [kept] = tool.normalizeQuestions({
    questions: [{ prompt: 'Which?', header: '  Scope  ', optional: true }, { prompt: 'Next?', header: 'h'.repeat(24), optional: false }],
  });
  assert.equal(kept.header, 'Scope');
  assert.equal(kept.optional, true);
  const [, second] = tool.normalizeQuestions({
    questions: [{ prompt: 'Which?' }, { prompt: 'Next?', header: 'h'.repeat(24), optional: false }],
  });
  assert.equal(second.header.length, 24);
  assert.equal('optional' in second, false, 'optional is present only when true');
});

test('allow_other defaults on for single-choice questions with options and off elsewhere', () => {
  const options = ['A', 'B'];
  const allowOther = (...questions) => (
    tool.normalizeQuestions({ questions }).map((question) => question.allow_other)
  );
  assert.deepEqual(allowOther(
    { prompt: 'One?', options },
    { prompt: 'One?', options, allow_other: false },
    { prompt: 'One?', options, allow_other: true },
    { prompt: 'Many?', options, multi_select: true },
  ), [true, false, true, false]);
  assert.deepEqual(allowOther(
    { prompt: 'Many?', options, multi_select: true, allow_other: true },
    { prompt: 'Many?', options, multi_select: true, allow_other: false },
    { prompt: 'Why?' },
    { prompt: 'Why?', allow_other: true },
  ), [true, false, false, false]);
  assert.deepEqual(allowOther({ prompt: 'Why?', options: ['  '] }), [false],
    'a question whose options were all blank is free text');
});

test('the emitted event keeps options as strings and carries the optional fields', async () => {
  const { context, backendService, events } = buildContext();
  const pending = tool.execute({
    questions: [{
      id: 'scope', prompt: 'How deep?', header: 'Depth', optional: true,
      options: [{ label: 'Shallow', description: 'Quick', recommended: true }, 'Deep'],
    }],
  }, context);
  await new Promise((resolve) => setImmediate(resolve));
  const [question] = events[0].payload.questions;
  assert.deepEqual(question.options, ['Shallow', 'Deep']);
  assert.equal(question.header, 'Depth');
  assert.equal(question.optional, true);
  assert.deepEqual(question.option_details, [{ description: 'Quick', recommended: true }, null]);
  assert.deepEqual(events[0].payload.input.questions, events[0].payload.questions);
  const [questionRef] = backendService.pendingUserQuestions.keys();
  answerUserQuestions(backendService, questionRef, { declined: true });
  await pending;
});

test('picks plus a composer note give the model both and keep the note in the metadata', async () => {
  const { context, backendService } = buildContext();
  const pending = tool.execute({
    questions: [{ id: 'scope', prompt: 'How deep?', options: ['Shallow', 'Deep'] }],
  }, context);
  await new Promise((resolve) => setImmediate(resolve));
  const [questionRef] = backendService.pendingUserQuestions.keys();
  assert.equal(answerUserQuestions(backendService, questionRef, {
    answers: [{ id: 'scope', value: 'Deep' }],
    note: `  Also check the Windows build.${'x'.repeat(2100)}  `,
  }), true);
  const result = await pending;
  assert.equal(result.isError, false);
  assert.ok(result.content.startsWith('Q: How deep?\nA: Deep'));
  const note = result.metadata.note;
  assert.equal(note.length, tool.LIMITS.note);
  assert.ok(note.startsWith('Also check the Windows build.'));
  assert.ok(result.content.endsWith(`\n\nAdditional note from user:\n${note}`));
  assert.deepEqual(result.metadata.answers, [{ id: 'scope', value: 'Deep' }]);
});

test('a blank note is omitted from the transcript and the metadata', async () => {
  const { context, backendService } = buildContext();
  const pending = tool.execute({
    questions: [{ id: 'scope', prompt: 'How deep?', options: ['Shallow', 'Deep'] }],
  }, context);
  await new Promise((resolve) => setImmediate(resolve));
  const [questionRef] = backendService.pendingUserQuestions.keys();
  answerUserQuestions(backendService, questionRef, { answers: [{ id: 'scope', value: 'Deep' }], note: '   ' });
  const result = await pending;
  assert.equal(result.content, 'Q: How deep?\nA: Deep');
  assert.equal('note' in result.metadata, false);
});

test('a reply wins over picks and a note', async () => {
  const { context, backendService } = buildContext();
  const pending = tool.execute({
    questions: [{ id: 'scope', prompt: 'How deep?', options: ['Shallow', 'Deep'] }],
  }, context);
  await new Promise((resolve) => setImmediate(resolve));
  const [questionRef] = backendService.pendingUserQuestions.keys();
  answerUserQuestions(backendService, questionRef, {
    reply: 'Neither', answers: [{ id: 'scope', value: 'Deep' }], note: 'ignored',
  });
  const result = await pending;
  assert.match(result.content, /replied in their own words/);
  assert.deepEqual(result.metadata, { result_kind: 'user_questions_answered', answers: [], reply: 'Neither' });
});
