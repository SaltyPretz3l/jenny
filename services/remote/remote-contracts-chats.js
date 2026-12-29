'use strict';

// The closed params schemas of managing chats from a phone (row 277, Wave 2): naming, filing and deleting a chat, the
// messages waiting their turn, changing what was said, and the helpers and background jobs of one chat. Joined in
// remote-contracts.js; who may send each one is declared in remote-authority.js.
const { REMOTE_LIMITS } = require('./remote-limits');
const {
  ID, ASSET_ID, REVISION, LIMIT, ON, text, closed, all,
} = require('./remote-contract-parts');

const CHAT_OPERATION_SCHEMAS = Object.freeze({
  'chats.rename': all({ session_id: ID, title: text(120) }),
  'chats.pin': all({ session_id: ID, on: ON }),
  'chats.archive': all({ session_id: ID, on: ON }),
  'chats.archived': closed({ cursor: ID, limit: LIMIT }),
  // The chat goes a few seconds later, on the PC, unless `chats.delete_undo` comes first.
  'chats.delete': all({ session_id: ID }),
  'chats.delete_undo': all({ session_id: ID }),
  'chats.move': all({ session_id: ID, project_id: ID }),
  'chats.branch': all({ session_id: ID, message_id: ID }),
  'chats.export': all({ session_id: ID }),
  'chats.bookmarks': closed({}),
  'chats.bookmark': all({ session_id: ID, message_id: ID, on: ON }),
  // Messages that wait for the reply that is running. They live on the PC and show in its own strip too.
  'chat.queue_add': closed({
    session_id: ID,
    // Empty for a picture or a recording by itself, as in chat.send; with neither, the turn adapter refuses it.
    text: text(REMOTE_LIMITS.PROMPT_MAX_BYTES, 0),
    attachment_ids: { type: 'array', items: ASSET_ID, maxItems: REMOTE_LIMITS.ATTACHMENTS_PER_SEND, uniqueItems: true },
  }, ['session_id', 'text']),
  'chat.queue_edit': all({ session_id: ID, work_id: ID, expected_revision: REVISION, text: text(REMOTE_LIMITS.PROMPT_MAX_BYTES) }),
  'chat.queue_remove': all({ session_id: ID, work_id: ID, expected_revision: REVISION }),
  // Both start a turn from an earlier message: what came after it is replaced.
  'chat.edit': all({ session_id: ID, message_id: ID, text: text(REMOTE_LIMITS.PROMPT_MAX_BYTES) }),
  'chat.regenerate': all({ session_id: ID }),
  'chat.compact': all({ session_id: ID }),
  'chat.work': all({ session_id: ID }),
  'chat.helper_stop': all({ session_id: ID, helper_id: ID }),
  'chat.job_stop': all({ session_id: ID, job_id: ID }),
});

// `text` of a message is bounded in bytes too, like chat.send.
const CHAT_BYTE_BOUNDS = Object.freeze(Object.fromEntries(
  ['chat.queue_add', 'chat.queue_edit', 'chat.edit'].map((operation) => [operation, [['text', REMOTE_LIMITS.PROMPT_MAX_BYTES]]]),
));

module.exports = { CHAT_OPERATION_SCHEMAS, CHAT_BYTE_BOUNDS };
