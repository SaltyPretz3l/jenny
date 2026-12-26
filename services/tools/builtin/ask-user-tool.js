'use strict';
const { projectDecisionPause } = require('../../backend/runtime-decision-control');

const crypto = require('node:crypto');

const { TOOL_ERROR_CODES } = require('../../backend/error-codes');
const { turnView } = require('../../backend/turn-stack-slot');
const { boundedString, manifestSchema, plural } = require('./tool-result');

const LIMITS = Object.freeze({
  questions: 4,
  prompt: 500,
  options: 8,
  option: 240,
  header: 24,
  description: 300,
  tag: 32,
  id: 64,
  answer: 500,
  reply: 2000,
  note: 2000,
});

// Characters as the sidecar's schema check and the card count them (code points, not UTF-16 units).
function charCount(text) {
  return Array.from(text).length;
}

function uniqueQuestionId(value, index, seen) {
  const fallback = `q${index + 1}`;
  const base = boundedString(value, LIMITS.id) || fallback;
  if (!seen.has(base)) {
    seen.add(base);
    return base;
  }
  let suffixIndex = 2;
  while (true) {
    const suffix = `_${suffixIndex}`;
    const candidate = `${base.slice(0, LIMITS.id - suffix.length)}${suffix}`;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      return candidate;
    }
    suffixIndex += 1;
  }
}

// An option is text, or an object carrying its text as `label`, `text` or `value` and,
// optionally, a `description`, a `tag` and `recommended: true`. Returns undefined for a blank
// option (dropped), null for one that cannot be read, `{ tooLong: length, field }` for a label or
// description over its limit and otherwise `{ text, details }`. Clipping is refused, not done:
// it cut "verified green" to "ver" on the button and in the answer the model read back (owner
// session 2026-12-13). A tag over its limit is dropped: it is decoration, not content.
function readOptionDetails(option) {
  const details = {};
  if (typeof option.description === 'string' && option.description.trim()) {
    const description = option.description.trim();
    if (charCount(description) > LIMITS.description) {
      return { tooLong: charCount(description), field: 'description', limit: LIMITS.description };
    }
    details.description = description;
  }
  if (typeof option.tag === 'string') {
    const tag = option.tag.trim();
    if (tag && charCount(tag) <= LIMITS.tag) details.tag = tag;
  }
  if (option.recommended === true) details.recommended = true;
  return { details };
}

function readOption(option) {
  if (typeof option === 'string') {
    const text = option.trim();
    if (!text) return undefined;
    return charCount(text) > LIMITS.option
      ? { tooLong: charCount(text), field: 'option', limit: LIMITS.option }
      : { text, details: null };
  }
  if (option && typeof option === 'object' && !Array.isArray(option)) {
    const text = [option.label, option.text, option.value].find((entry) => typeof entry === 'string');
    if (text === undefined) return null;
    const read = readOption(text);
    if (!read || read.tooLong) return read;
    const { details, tooLong, field, limit } = readOptionDetails(option);
    if (tooLong) return { tooLong, field, limit };
    return { text: read.text, details: Object.keys(details).length ? details : null };
  }
  return null;
}

function unreadableOption(questionId, position, option) {
  let shown;
  try { shown = JSON.stringify(option); } catch (_error) { shown = undefined; }
  shown = String(shown ?? option).slice(0, 40);
  return `ask_user did not ask: option ${position} of question "${questionId}" (${shown}) must be text such as "Yes", `
    + 'or an object with a text label such as {"label": "Yes"}. Correct it and call ask_user again.';
}

function longOption(questionId, position, { tooLong, field, limit }) {
  const where = `option ${position} of question "${questionId}"`;
  if (field === 'description') {
    return `ask_user did not ask: ${where} has a description of ${tooLong} characters; `
      + `descriptions are at most ${limit}. Shorten it and call ask_user again.`;
  }
  return `ask_user did not ask: ${where} is ${tooLong} characters; `
    + `options are at most ${limit}. Shorten it, putting detail in the option's description `
    + 'or the question\'s prompt, and call ask_user again.';
}

function readOptions(candidate, questionId) {
  if (!Array.isArray(candidate.options)) return { options: [] };
  const options = [];
  const details = [];
  const failed = (error) => ({ options, error });
  for (const [index, raw] of candidate.options.slice(0, LIMITS.options).entries()) {
    const option = readOption(raw);
    if (option === null) return failed(unreadableOption(questionId, index + 1, raw));
    if (option?.tooLong) return failed(longOption(questionId, index + 1, option));
    if (!option) continue;
    options.push(option.text);
    details.push(option.details);
  }
  return { options, details: details.some(Boolean) ? details : undefined };
}

function readHeader(value) {
  if (typeof value !== 'string') return '';
  const header = value.trim();
  return charCount(header) <= LIMITS.header ? header : '';
}

// `error` names the first option that could not be read; the questions before it are still returned.
function parseQuestions(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || !Array.isArray(input.questions)) {
    return { questions: [] };
  }
  const seen = new Set();
  const questions = [];
  let error = '';
  for (const candidate of input.questions.slice(0, LIMITS.questions)) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const prompt = boundedString(candidate.prompt, LIMITS.prompt, { required: true });
    if (!prompt) continue;
    const id = uniqueQuestionId(candidate.id, questions.length, seen);
    const { options, details, error: optionError } = readOptions(candidate, id);
    error = error || optionError || '';
    const multiSelect = candidate.multi_select === true;
    const header = readHeader(candidate.header);
    questions.push({
      id,
      prompt,
      options,
      // Every question with options offers an own answer; a model's allow_other is
      // accepted for old prompts and ignored (owner, 2026-12-15).
      allow_other: options.length > 0,
      multi_select: multiSelect,
      ...(header ? { header } : {}),
      ...(candidate.optional === true ? { optional: true } : {}),
      ...(details ? { option_details: details } : {}),
    });
  }
  return { questions, error };
}

function normalizeQuestions(input) {
  return parseQuestions(input).questions;
}

function failure(content) {
  return {
    content,
    summary: 'User questions failed',
    isError: true,
    errorCode: TOOL_ERROR_CODES.EXECUTION_FAILED,
    metadata: { result_kind: 'user_questions' },
  };
}

function buildQuestionRef({ sessionId, streamId, callId, questionId }) {
  return ['question', sessionId, streamId, callId, questionId]
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join('_');
}

function normalizeAnswers(questions, payload) {
  const submitted = Array.isArray(payload?.answers)
    ? payload.answers.slice(0, LIMITS.questions)
    : [];
  const firstById = new Map();
  for (const answer of submitted) {
    if (!answer || typeof answer !== 'object' || Array.isArray(answer)) continue;
    const id = boundedString(answer.id, LIMITS.id, { required: true });
    if (id && !firstById.has(id)) firstById.set(id, answer);
  }

  const answers = [];
  for (const question of questions) {
    const submittedAnswer = firstById.get(question.id);
    if (!submittedAnswer) continue;
    let value;
    if (question.multi_select) {
      const values = Array.isArray(submittedAnswer.value)
        ? submittedAnswer.value.slice(0, LIMITS.options)
        : [submittedAnswer.value];
      value = values
        .map((entry) => boundedString(entry, LIMITS.answer, { required: true }))
        .filter(Boolean);
    } else if (Array.isArray(submittedAnswer.value)) {
      value = submittedAnswer.value
        .map((entry) => boundedString(entry, LIMITS.answer, { required: true }))
        .find(Boolean) || '';
    } else {
      value = boundedString(submittedAnswer.value, LIMITS.answer);
    }
    const normalized = { id: question.id, value };
    const other = question.allow_other
      ? boundedString(submittedAnswer.other, LIMITS.answer)
      : '';
    if (other) normalized.other = other;
    answers.push(normalized);
  }
  return answers;
}

function buildTranscript(questions, answers, note = '') {
  const answerById = new Map(answers.map((answer) => [answer.id, answer]));
  const lines = [];
  for (const question of questions) {
    const answer = answerById.get(question.id);
    const renderedValue = Array.isArray(answer?.value)
      ? answer.value.join(', ')
      : answer?.value;
    const parts = [renderedValue, answer?.other ? `(Other: ${answer.other})` : ''].filter(Boolean);
    lines.push(`Q: ${question.prompt}\nA: ${parts.length ? parts.join(' ') : '(skipped)'}`);
  }
  const body = lines.length ? lines.join('\n\n') : 'The user submitted no answers.';
  return note ? `${body}\n\nAdditional note from user:\n${note}` : body;
}

module.exports = {
  name: 'ask_user',
  ...manifestSchema('ask_user'),
  category: 'builtin',
  readOnly: true,
  sideEffecting: false,
  planModeOnly: false,
  workspaceRequired: false,

  summarize(input) {
    return `Ask user ${plural(normalizeQuestions(input).length || 1, 'question')}`;
  },

  async execute(input, context = {}) {
    const { questions, error } = parseQuestions(input);
    if (error) return failure(error);
    if (!questions.length) return failure('No usable question was provided.');

    const service = context.backendService;
    const sessionId = String(context.sessionId || '').trim();
    const streamId = String(context.streamId || '').trim();
    const callId = String(context.callId || '').trim();
    if (!service || !(service.pendingUserQuestions instanceof Map)
      || typeof service.emit !== 'function' || !sessionId || !streamId || !callId) {
      return failure('User questions are unavailable because the chat waiter is not initialized.');
    }

    const questionId = `question_${crypto.randomUUID()}`;
    const questionRef = buildQuestionRef({ sessionId, streamId, callId, questionId });
    let settleWaiter;
    const waiter = new Promise((resolve) => { settleWaiter = resolve; });
    let settled = false;
    let detachDecision;
    const abortSignal = context.abortSignal;
    // This wait blocks the tool loop on a human answer, which the sidecar
    // credits against its own turn deadline (see
    // sidecar/ai/routing/tool_execution_ask_user_wait.py). Electron's
    // chat.send RPC timeout is otherwise a fixed deadline set at send time, so
    // without this the transport can abort the turn mid-wait even though the
    // sidecar considers the wait legitimate. Suspend at the start of the wait
    // (streamId doubles as the chat.send request_id / requestKey) and resume
    // in finish() below, which every settle path (answer/decline/abort/stream
    // end) already funnels through.
    const resumeRpcTimeout = typeof service.sidecarClient?.suspendRequestTimeout === 'function'
      ? service.sidecarClient.suspendRequestTimeout(streamId)
      : null;
    const handleAbort = () => finish({ declined: true });
    const finish = (payload = {}) => {
      if (settled) return;
      settled = true;
      detachDecision?.();
      abortSignal?.removeEventListener?.('abort', handleAbort);
      service.pendingUserQuestions.delete(questionRef);
      resumeRpcTimeout?.();
      settleWaiter(payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {});
    };

    service.pendingUserQuestions.set(questionRef, {
      questionId,
      questionRef,
      sessionId,
      streamId,
      callId,
      toolName: 'ask_user',
      questions,
      requireExactRef: Boolean(context.runtimeDecisionControl && context.runtimeDecision),
      resolve: finish,
    });
    if (abortSignal?.aborted) {
      finish({ declined: true });
    } else {
      abortSignal?.addEventListener?.('abort', handleAbort, { once: true });
    }

    if (!settled && context.runtimeDecision) {
      try {
        const decision = context.runtimeDecision;
        if (decision.kind !== 'user_questions' || decision.call_id !== callId
          || decision.execution_started !== true || !context.runtimeDecisionControl) {
          throw new Error('runtime_question_decision_invalid');
        }
        detachDecision = context.runtimeDecisionControl.offer(decision, pause => {
          if (settled || abortSignal?.aborted
            || service.pendingUserQuestions.get(questionRef)?.resolve !== finish) return false;
          finish(pause);
          return true;
        });
      } catch (_error) { finish({ failed: true }); }
    }
    if (!settled) {
      try {
        service.emit('chat-stream', {
          type: 'user_questions_requested',
          streamId,
          turnId: String(context.logicalTurnId || streamId).trim(),
          sessionId,
          model: turnView(service, streamId).currentModel,
          callId,
          questionId,
          questionRef,
          toolName: 'ask_user',
          questions,
          input: { questions },
          summary: this.summarize({ questions }),
          status: 'pending_user_input',
          resultKind: 'user_questions',
        });
      } catch (_error) {
        finish({ failed: true });
        return failure('User questions could not be shown.');
      }
    }

    const resolution = await waiter;
    if (projectDecisionPause(resolution)) throw resolution;
    if (resolution.declined === true) {
      return {
        content: 'The user declined to answer.',
        summary: 'User declined questions',
        isError: false,
        metadata: { result_kind: 'user_questions_declined' },
      };
    }
    if (resolution.failed === true) {
      return failure('User questions could not be shown.');
    }
    // A message typed in the composer while the questions wait answers them in
    // the user's own words (renderer-send-flow-helpers.js replyToPendingUserQuestions).
    const reply = boundedString(resolution.reply, LIMITS.reply);
    if (reply) {
      return {
        content: `The user replied in their own words instead of using the answer form:\n${reply}`,
        summary: 'User replied to questions',
        isError: false,
        metadata: { result_kind: 'user_questions_answered', answers: [], reply },
      };
    }
    // Picks made on the card plus text typed in the composer arrive as `{ answers, note }`.
    const answers = normalizeAnswers(questions, resolution);
    const note = boundedString(resolution.note, LIMITS.note);
    return {
      content: buildTranscript(questions, answers, note),
      summary: 'User answered questions',
      isError: false,
      metadata: {
        result_kind: 'user_questions_answered',
        answers,
        ...(note ? { note } : {}),
      },
    };
  },

  normalizeQuestions,
  normalizeAnswers,
  buildQuestionRef,
  LIMITS,
};
