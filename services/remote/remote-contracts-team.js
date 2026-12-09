'use strict';

// The Team conversation operations of the closed Remote Control vocabulary
// (row 229 R4.1): one closed params schema per `team.*` operation a paired
// phone may send. Every id is bounded with the pattern Desktop's own team
// method table uses (services/team/ipc-methods.js), which still re-validates.
// Nothing here names a host, invite, member-admin, rule, board or settings
// operation: those are refused by name in remote-policy.js.
const { REMOTE_LIMITS, KIB } = require('./remote-limits');

function closed(properties, required = []) {
  return { type: 'object', additionalProperties: false, properties, required };
}

function text(maxLength, minLength = 1) {
  return { type: 'string', minLength, maxLength };
}

const id = (pattern) => ({ type: 'string', pattern });
const TEAM_ID = id('^team_[A-Za-z0-9_-]{1,64}$');
const MEMBER_ID = id('^member_[A-Za-z0-9_-]{1,64}$');
const PROJECT_ID = id('^project_[A-Za-z0-9_-]{1,128}$');
const SESSION_ID = id('^sess_[A-Za-z0-9_-]{1,123}$');
const CHANNEL_ID = id('^chan_[A-Za-z0-9_-]{1,160}$');
const MESSAGE_ID = id('^msg_[0-9A-HJKMNP-TV-Z]{26}$');
const QUEUE_ID = id('^q_[0-9A-HJKMNP-TV-Z]{26}$');
const WORD_ID = id('^[A-Za-z0-9_-]{1,128}$');
const CLIENT_MESSAGE_ID = id('^[A-Za-z0-9_-]{8,64}$');
// Approval ids, thread roots and conversation message cursors are printable ASCII of the host's own bound.
const APPROVAL_ID = id('^[!-~]{1,512}$');
const CURSOR_ID = id('^[!-~]{1,256}$');
const SEQ = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const PAGE = { type: 'integer', minimum: 1, maximum: REMOTE_LIMITS.LIST_LIMIT_MAX };

// The words a phone may send as a team approval decision. The two rule words
// are admitted only so the policy answers desktop_only, as approval.resolve does.
const TEAM_DECISION_WORDS = Object.freeze(['approve_once', 'deny', 'deny_guided', 'always_allow', 'allow_rule']);
const THREAD_ROOT_KINDS = Object.freeze(['message', 'turn', 'plan', 'approval']);

const ROOM = { team_id: TEAM_ID, project_id: PROJECT_ID, session_id: SESSION_ID };
const ROOM_REQUIRED = ['team_id', 'project_id', 'session_id'];

const TEAM_OPERATION_SCHEMAS = Object.freeze({
  'team.list': closed({}),
  'team.channels.list': closed({ team_id: TEAM_ID }, ['team_id']),
  'team.channel.messages': closed(
    { team_id: TEAM_ID, channel_id: CHANNEL_ID, before_seq: SEQ, root_id: MESSAGE_ID, limit: PAGE },
    ['team_id', 'channel_id'],
  ),
  'team.channel.post': closed(
    { team_id: TEAM_ID, channel_id: CHANNEL_ID, text: text(16000), thread_root_id: MESSAGE_ID },
    ['team_id', 'channel_id', 'text'],
  ),
  'team.channel.react': closed(
    { team_id: TEAM_ID, channel_id: CHANNEL_ID, message_id: MESSAGE_ID, emoji: text(32), on: { type: 'boolean' } },
    ['team_id', 'channel_id', 'message_id', 'emoji', 'on'],
  ),
  'team.dm.open': closed(
    { team_id: TEAM_ID, member_ids: { type: 'array', minItems: 1, maxItems: 7, uniqueItems: true, items: MEMBER_ID } },
    ['team_id', 'member_ids'],
  ),
  'team.projects.list': closed({ team_id: TEAM_ID }, ['team_id']),
  'team.project.conversations': closed({ team_id: TEAM_ID, project_id: PROJECT_ID }, ['team_id', 'project_id']),
  'team.project.conversation.snapshot': closed(
    { team_id: TEAM_ID, session_id: SESSION_ID, before_message_id: CURSOR_ID },
    ['team_id', 'session_id'],
  ),
  'team.project.conversation.close': closed({ team_id: TEAM_ID, session_id: SESSION_ID }, ['team_id', 'session_id']),
  'team.project.message.post': closed(
    { ...ROOM, text: text(16000), client_message_id: CLIENT_MESSAGE_ID },
    [...ROOM_REQUIRED, 'text'],
  ),
  'team.project.ask_jenny': closed({ ...ROOM, prompt: text(100000) }, [...ROOM_REQUIRED, 'prompt']),
  'team.project.queue.remove': closed({ ...ROOM, queue_id: QUEUE_ID }, [...ROOM_REQUIRED, 'queue_id']),
  'team.project.thread.read': closed({ ...ROOM, root_id: APPROVAL_ID }, ROOM_REQUIRED),
  'team.project.thread.post': closed(
    { ...ROOM, root_id: APPROVAL_ID, root_kind: { enum: THREAD_ROOT_KINDS }, text: text(32000) },
    [...ROOM_REQUIRED, 'root_id', 'root_kind', 'text'],
  ),
  'team.project.approval.resolve': closed(
    {
      team_id: TEAM_ID,
      session_id: SESSION_ID,
      stream_id: WORD_ID,
      approval_id: APPROVAL_ID,
      decision_revision: WORD_ID,
      decision: { enum: TEAM_DECISION_WORDS },
      guidance: text(REMOTE_LIMITS.GUIDANCE_MAX_BYTES),
    },
    ['team_id', 'session_id', 'stream_id', 'approval_id', 'decision_revision', 'decision'],
  ),
});

// Fields whose UTF-8 size is bounded, per operation: [path, byte cap].
const TEAM_BYTE_BOUNDS = Object.freeze({
  'team.channel.post': [['text', 64 * KIB]],
  'team.project.message.post': [['text', 64 * KIB]],
  'team.project.ask_jenny': [['prompt', REMOTE_LIMITS.PROMPT_MAX_BYTES]],
  'team.project.thread.post': [['text', REMOTE_LIMITS.PROMPT_MAX_BYTES]],
  'team.project.approval.resolve': [['guidance', REMOTE_LIMITS.GUIDANCE_MAX_BYTES]],
});

module.exports = { TEAM_OPERATION_SCHEMAS, TEAM_BYTE_BOUNDS, TEAM_DECISION_WORDS };
