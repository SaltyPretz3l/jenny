'use strict';

// Row 257, helper panel: why a helper stopped, read from the last assistant row its turn saved. `kind` is what the
// panel words in the owner's language; `message` is the plain English the requesting model and the saved report get;
// `detail` is the saved error text for Technical details (bounded, redacted) and never crosses to the sidecar.
const { AI_ERROR_CODES } = require('./error-codes');
const { redactSecretLikeText } = require('./tool-loop-input-sanitization');

const MAX_DETAIL_CHARS = 400;
const CODE_RE = /CMP-[A-Z]+-\d{4}/gu;
const MESSAGES = Object.freeze({
  bad_tool_call: 'The model wrote a tool call that Jenny could not read.',
  no_model: 'No model was loaded.',
  connection: 'Jenny lost the connection to the model.',
  rate_limited: 'The provider was limiting requests.',
  context_full: 'The helper ran out of room for its conversation.',
  generation: 'The model stopped with an error while it was writing.',
  error: 'The helper stopped with an error.',
});
const KIND_OF_CODE = Object.freeze({
  [AI_ERROR_CODES.MODEL_NOT_LOADED]: 'no_model', [AI_ERROR_CODES.ENGINE_CONNECTION]: 'connection',
  [AI_ERROR_CODES.RATE_LIMIT]: 'rate_limited', [AI_ERROR_CODES.GENERATION]: 'generation',
  [AI_ERROR_CODES.CONTEXT_FULL]: 'context_full',
});

// -> { kind, code, message, detail } for the turn's own error row, or null when the turn saved none.
function helperFailure(messages, turnId) {
  const row = (Array.isArray(messages) ? messages : []).findLast((entry) => entry?.role === 'assistant' && !entry.tool_call
    && (!turnId || entry.turn_id === turnId));
  const text = typeof row?.stream_error === 'string' ? row.stream_error.trim() : '';
  const own = typeof row?.error_code === 'string' ? row.error_code : '';
  if (!text && !own) return null;
  // The innermost code names the cause; the row's own code only says which layer gave up.
  const code = text.match(CODE_RE)?.at(-1) || own.match(CODE_RE)?.[0] || '';
  const kind = /tool[- ]call arguments/iu.test(text) ? 'bad_tool_call' : KIND_OF_CODE[code] || 'error';
  return { kind, code, message: MESSAGES[kind], detail: Array.from(redactSecretLikeText(text)).slice(0, MAX_DETAIL_CHARS).join('') };
}

module.exports = { helperFailure };
