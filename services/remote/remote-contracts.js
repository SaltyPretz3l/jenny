'use strict';

// Closed wire contracts for Desktop Remote Control (row 229): the pairing
// request, the command envelope and one params schema per operation. Wire keys
// are snake_case and every object refuses unknown keys.
//
// A schema admits a few words the policy then refuses as desktop_only
// (`auto`, `always_allow`, ...), so a phone gets "Continue on desktop" for a
// known action above its ceiling and invalid_request for anything else.
const Ajv = require('ajv');
const { REMOTE_LIMITS } = require('./remote-limits');
const { remoteError } = require('./remote-errors');
const {
  ID, REF, DECISION_REVISION, DIGEST, ASSET_ID, REVISION, LIMIT, PHONE_OFF_FAMILIES, text, closed,
} = require('./remote-contract-parts');
const { TEAM_OPERATION_SCHEMAS, TEAM_BYTE_BOUNDS } = require('./remote-contracts-team');
const { FULL_CONTROL_OPERATION_SCHEMAS } = require('./remote-contracts-full');
const { PERMISSION_OPERATION_SCHEMAS, PC_TOOL_SWITCHES } = require('./remote-contracts-permissions');
const { APP_OPERATION_SCHEMAS } = require('./remote-contracts-app');
const { FILE_OPERATION_SCHEMAS, FILE_BYTE_BOUNDS } = require('./remote-contracts-files');
const { CHAT_OPERATION_SCHEMAS, CHAT_BYTE_BOUNDS } = require('./remote-contracts-chats');
const { HOME_OPERATION_SCHEMAS, HOME_BYTE_BOUNDS } = require('./remote-contracts-home');
const { TEAM_FULL_OPERATION_SCHEMAS, TEAM_FULL_BYTE_BOUNDS } = require('./remote-contracts-team-full');
const { CANONICAL_REASONING_EFFORTS, AUTOMATIC_REASONING_EFFORT } = require('../../shared/reasoning-effort-profiles');
const { TOOL_CATEGORY_OVERRIDE_KEYS } = require('../backend/session-normalizers');

const REMOTE_PROTOCOL_VERSION = 1;

const QUERY = { type: 'string', minLength: REMOTE_LIMITS.SEARCH_QUERY_MIN, maxLength: REMOTE_LIMITS.SEARCH_QUERY_MAX };

// The words a phone may send as a run mode. `auto` needs Full control (remote-authority.js); `full_auto` is no stored
// mode and is admitted only so the policy can answer desktop_only.
const RUN_MODE_WORDS = Object.freeze(['ask', 'plan', 'plan_plus', 'auto', 'full_auto']);
const EFFORT_WORDS = Object.freeze([...new Set([AUTOMATIC_REASONING_EFFORT, ...CANONICAL_REASONING_EFFORTS])]);
// One chat's tool switches, without the two that drive the PC: those are `tools` and need a check.
const TOOL_SWITCHES = Object.freeze({
  type: 'object',
  additionalProperties: false,
  minProperties: 1,
  properties: Object.fromEntries(TOOL_CATEGORY_OVERRIDE_KEYS.filter((family) => family !== 'local_browser' && !PHONE_OFF_FAMILIES.includes(family)).map((family) => [family, { type: 'boolean' }])),
});
const LIVE_DECISION_WORDS = Object.freeze([
  'approve_once', 'deny', 'deny_guided', 'always_allow', 'approved_auto', 'allow_rule',
]);
const PARKED_DECISION_WORDS = Object.freeze(['approve_once', 'deny', 'deny_guided', 'always_allow', 'allow_rule']);
const PLAN_DECISION_WORDS = Object.freeze(['approve', 'hold', 'revise', 'approve_auto']);

const ATTACHMENT_IDS = {
  type: 'array', items: ASSET_ID, maxItems: REMOTE_LIMITS.ATTACHMENTS_PER_SEND, uniqueItems: true,
};

const OPERATION_SCHEMAS = Object.freeze({
  'remote.bootstrap': closed({}),
  'inbox.list': closed({}),
  'sessions.list': closed({ project_id: ID, cursor: ID, limit: LIMIT }),
  'sessions.create': closed({ project_id: ID, title: text(120) }, ['project_id']),
  'sessions.snapshot': closed({ session_id: ID, limit: LIMIT, before_message_id: ID }, ['session_id']),
  'sessions.preferences': closed(
    {
      session_id: ID, preferred_model: text(200, 0), run_mode: { enum: RUN_MODE_WORDS }, tools: PC_TOOL_SWITCHES,
      reasoning_effort: { enum: EFFORT_WORDS }, switches: TOOL_SWITCHES,
    },
    ['session_id'],
    { minProperties: 2 },
  ),
  'chats.search': closed({ query: QUERY }, ['query']),
  // Read-only, and only inside the folder of the chat that is named (remote-files-adapter.js).
  'chat.send': closed(
    { session_id: ID, text: text(REMOTE_LIMITS.PROMPT_MAX_BYTES, 0), attachment_ids: ATTACHMENT_IDS },
    ['session_id', 'text'],
  ),
  'chat.steer': closed(
    {
      session_id: ID,
      text: text(REMOTE_LIMITS.STEER_MAX_BYTES, 0),
      attachment_ids: { ...ATTACHMENT_IDS, maxItems: REMOTE_LIMITS.STEER_MAX_IMAGES },
    },
    ['session_id', 'text'],
  ),
  'chat.stop': closed({ session_id: ID, stream_id: ID }, ['session_id']),
  'chat.pause': closed(
    { session_id: ID, work_id: ID, expected_revision: REVISION },
    ['session_id', 'work_id', 'expected_revision'],
  ),
  'chat.resume': closed(
    { session_id: ID, work_id: ID, expected_revision: REVISION },
    ['session_id', 'work_id', 'expected_revision'],
  ),
  'approval.resolve': closed(
    {
      session_id: ID,
      stream_id: ID,
      approval_id: REF,
      call_id: ID,
      decision_revision: DECISION_REVISION,
      input_digest: DIGEST,
      decision: { enum: LIVE_DECISION_WORDS },
      guidance: text(REMOTE_LIMITS.GUIDANCE_MAX_BYTES),
    },
    ['session_id', 'stream_id', 'approval_id', 'call_id', 'decision_revision', 'input_digest', 'decision'],
  ),
  'parked.resolve': closed(
    {
      parked_id: ID,
      call_id: ID,
      input_digest: DIGEST,
      decision: { enum: PARKED_DECISION_WORDS },
      guidance: text(REMOTE_LIMITS.GUIDANCE_MAX_BYTES),
    },
    ['parked_id', 'call_id', 'input_digest', 'decision'],
  ),
  'questions.answer': closed(
    {
      session_id: ID,
      stream_id: ID,
      question_ref: REF,
      answers: {
        type: 'array',
        minItems: 1,
        maxItems: REMOTE_LIMITS.ANSWERS_PER_BATCH,
        items: closed(
          {
            question_id: ID,
            // One option id or free text, or several option ids for a multi-select question.
            answer: {
              anyOf: [
                text(REMOTE_LIMITS.ANSWER_MAX_BYTES, 0),
                { type: 'array', maxItems: 8, uniqueItems: true, items: text(REMOTE_LIMITS.ANSWER_MAX_BYTES, 0) },
              ],
            },
            other: text(REMOTE_LIMITS.ANSWER_MAX_BYTES),
          },
          ['question_id', 'answer'],
        ),
      },
    },
    ['session_id', 'stream_id', 'question_ref', 'answers'],
  ),
  'questions.decline': closed(
    { session_id: ID, stream_id: ID, question_ref: REF },
    ['session_id', 'stream_id', 'question_ref'],
  ),
  'plan.decide': closed(
    {
      session_id: ID,
      stream_id: ID,
      approval_id: REF,
      decision_revision: DECISION_REVISION,
      // approve = build now, hold = keep the plan for later, revise = keep planning with feedback.
      // approve_auto is admitted only so the policy can answer desktop_only.
      decision: { enum: PLAN_DECISION_WORDS },
      feedback: text(REMOTE_LIMITS.PLAN_FEEDBACK_MAX_BYTES),
      // The plan that was on screen; building it in Auto needs it.
      input_digest: DIGEST,
    },
    ['session_id', 'stream_id', 'approval_id', 'decision_revision', 'decision'],
  ),
  'device.sign_out': closed({}),
  'push.vapid_key': closed({}),
  'push.subscribe': closed(
    {
      endpoint: { type: 'string', minLength: 12, maxLength: REMOTE_LIMITS.PUSH_ENDPOINT_MAX },
      keys: closed(
        {
          p256dh: { type: 'string', pattern: '^[A-Za-z0-9_-]{80,96}$' },
          auth: { type: 'string', pattern: '^[A-Za-z0-9_-]{16,32}$' },
        },
        ['p256dh', 'auth'],
      ),
    },
    ['endpoint', 'keys'],
  ),
  'push.unsubscribe': closed({}),
  ...FULL_CONTROL_OPERATION_SCHEMAS,
  ...PERMISSION_OPERATION_SCHEMAS,
  ...CHAT_OPERATION_SCHEMAS,
  ...APP_OPERATION_SCHEMAS,
  ...FILE_OPERATION_SCHEMAS,
  ...HOME_OPERATION_SCHEMAS,
  ...TEAM_OPERATION_SCHEMAS,
  ...TEAM_FULL_OPERATION_SCHEMAS,
});

// Fields whose UTF-8 size is bounded, per operation: [path, byte cap].
const BYTE_BOUNDS = Object.freeze({
  'chat.send': [['text', REMOTE_LIMITS.PROMPT_MAX_BYTES]],
  'chat.steer': [['text', REMOTE_LIMITS.STEER_MAX_BYTES]],
  'approval.resolve': [['guidance', REMOTE_LIMITS.GUIDANCE_MAX_BYTES]],
  'parked.resolve': [['guidance', REMOTE_LIMITS.GUIDANCE_MAX_BYTES]],
  'plan.decide': [['feedback', REMOTE_LIMITS.PLAN_FEEDBACK_MAX_BYTES]],
  ...TEAM_BYTE_BOUNDS,
  ...TEAM_FULL_BYTE_BOUNDS,
  ...HOME_BYTE_BOUNDS,
  ...CHAT_BYTE_BOUNDS,
  ...FILE_BYTE_BOUNDS,
});

const ENVELOPE_SCHEMA = closed(
  {
    v: { const: REMOTE_PROTOCOL_VERSION },
    request_id: { type: 'string', pattern: `^[A-Za-z0-9_-]{8,${REMOTE_LIMITS.REQUEST_ID_MAX}}$` },
    operation: { type: 'string', pattern: '^[a-z][a-z0-9_.]{2,63}$' },
    params: { type: 'object' },
  },
  ['v', 'request_id', 'operation', 'params'],
);

const PAIR_SCHEMA = closed(
  {
    token: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' },
    code: { type: 'string', pattern: `^[A-Za-z0-9]{${REMOTE_LIMITS.PAIRING_CODE_LENGTH}}$` },
    device_label: { type: 'string', minLength: 1, maxLength: REMOTE_LIMITS.DEVICE_LABEL_MAX },
  },
  ['device_label'],
);

const ajv = new Ajv({ allErrors: false, strict: true, allowUnionTypes: false });
const validateEnvelope = ajv.compile(ENVELOPE_SCHEMA);
const validatePair = ajv.compile(PAIR_SCHEMA);
const validators = new Map();

function validatorFor(operation) {
  if (!Object.prototype.hasOwnProperty.call(OPERATION_SCHEMAS, operation)) return null;
  let validator = validators.get(operation);
  if (!validator) {
    validator = ajv.compile(OPERATION_SCHEMAS[operation]);
    validators.set(operation, validator);
  }
  return validator;
}

function isKnownOperation(operation) {
  return typeof operation === 'string' && Object.prototype.hasOwnProperty.call(OPERATION_SCHEMAS, operation);
}

const { isPlainObject } = require('../value-utils');

// Checks the envelope only. The router asks the policy about the operation
// name before it validates params, so a forbidden family answers desktop_only.
function parseEnvelope(body) {
  if (!isPlainObject(body) || !validateEnvelope(body) || !isPlainObject(body.params)) {
    throw remoteError('invalid_request', 'bad_envelope');
  }
  return { requestId: body.request_id, operation: body.operation, params: body.params };
}

function validateParams(operation, params) {
  const validator = validatorFor(operation);
  if (!validator) throw remoteError('invalid_request', 'unknown_operation');
  if (!validator(params)) throw remoteError('invalid_request', 'bad_params');
  for (const [field, cap] of BYTE_BOUNDS[operation] || []) {
    const value = params[field];
    if (typeof value === 'string' && Buffer.byteLength(value, 'utf8') > cap) {
      throw remoteError('payload_too_large', 'field_too_large');
    }
  }
  return params;
}

function cleanLabel(value) {
  // Printable text only; a label is shown on the desktop and in the tray.
  return String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, REMOTE_LIMITS.DEVICE_LABEL_MAX);
}

function parsePairRequest(body) {
  if (!isPlainObject(body) || !validatePair(body)) throw remoteError('invalid_request', 'bad_pair_request');
  // Exactly one proof: the QR token or the typed code.
  if ((typeof body.token === 'string') === (typeof body.code === 'string')) {
    throw remoteError('invalid_request', 'bad_pair_request');
  }
  const label = cleanLabel(body.device_label);
  if (!label) throw remoteError('invalid_request', 'bad_pair_request');
  return {
    token: typeof body.token === 'string' ? body.token : null,
    code: typeof body.code === 'string' ? body.code.toUpperCase() : null,
    deviceLabel: label,
  };
}

module.exports = {
  REMOTE_PROTOCOL_VERSION,
  isPlainObject,
  OPERATION_SCHEMAS,
  RUN_MODE_WORDS,
  LIVE_DECISION_WORDS,
  PARKED_DECISION_WORDS,
  PLAN_DECISION_WORDS,
  isKnownOperation,
  parseEnvelope,
  validateParams,
  parsePairRequest,
  cleanLabel,
};
