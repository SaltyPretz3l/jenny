'use strict';

// Row 223 Phase 7 (C7) on the desktop client: the project hub's two project-level host operations, each one host
// operation, checked in main before anything is sent (the host's own bounds, server/api-contract.js
// `team.project.conversation.status` and `team.search`):
//   conversationStatus { project_id, session_id, status?: 'active'|'needs_review'|'resolved', pinned?: boolean }
//     (at least one of status and pinned; the conversation is named on the envelope too, as a teammate's message is)
//   search { query, limit, kinds?, project_id?, before? }
//     (query 1 to 200 UTF-16 units, limit 1 to 50, kinds a repeat-free non-empty subset of messages, chats, decisions
//     and files, before the opaque cursor of an earlier answer; no conversation on the envelope)
// The third C7 method, Pin to board (`boardCardAdd`), is a board method: services/team/board-ipc.js. The host decides
// who may do what and what a search finds. Refs schema 2 (a board or decision ref, a conversation ref's message_id) is
// the host's own `isRefList` (services/host/team-chat-schema.js), which chat-shapes.js and ipc-methods.js already share
// for every send and every received message; `conversationMessagePost` (a teammate's message) takes `refs` through it
// too, at most 8.

const { isCursor } = require('./chat-answers');
const { isConversationAttachmentId } = require('./project-attachments');

const STATUSES = Object.freeze(['active', 'needs_review', 'resolved']);
const SEARCH_KINDS = Object.freeze(['messages', 'chats', 'decisions', 'files']);

const status = (value) => STATUSES.includes(value);
const searchKinds = (value) => Array.isArray(value) && value.length >= 1 && value.length <= SEARCH_KINDS.length
  && value.every((kind) => SEARCH_KINDS.includes(kind)) && new Set(value).size === value.length;

/** The IPC tables, over the shared field groups of ipc-methods.js (`ROOM`, `TEAM`, `PROJECT`) and its small checks. */
function hubTables({ ROOM, TEAM, PROJECT, boolean, integer, searchQuery, fileName }) {
  return {
    methods: {
      conversationStatus: { fields: { ...ROOM, status, pinned: boolean }, optional: ['status', 'pinned'],
        refine: (value) => value.status !== undefined || value.pinned !== undefined },
      search: { fields: { ...TEAM, query: searchQuery, limit: integer(1, 50), kinds: searchKinds, project_id: PROJECT.project_id, before: isCursor },
        optional: ['kinds', 'project_id', 'before'] },
      // Row 223 L73/L74.2: a Project Chat's attachment, a sent ask's file or a side-thread reply's (project-attachments.js).
      conversationAttachmentImage: { fields: { ...ROOM, attachment_id: isConversationAttachmentId } },
      conversationAttachmentText: { fields: { ...ROOM, attachment_id: isConversationAttachmentId, peek: boolean, name: fileName }, optional: ['peek', 'name'] },
    },
    operations: Object.freeze({
      conversationStatus: 'team.project.conversation.status', // sent like the room calls (project-conversations.js)
      search: 'team.search', // a plain host call (team-projects.js)
      conversationAttachmentImage: null, // local: GET /api/v1/sessions/:session_id/attachments/:id (project-attachments.js)
      conversationAttachmentText: null,
    }),
  };
}

module.exports = { STATUSES, hubTables };
