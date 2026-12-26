'use strict';

// The team host's event scope (TEAM_PROJECTS_SPEC "Events", slice 3-3). Every
// publish on a team host passes here once, inside BackendEvents. The table of
// event types is closed: a session-scoped event gets the bucket
// `session:<session_id>` and the audience of the members who may read that
// conversation now (or a capture this scope issued: the project the conversation
// was in, taken before it was deleted); an event its publisher already scoped
// passes through untouched; anything else is dropped. Nothing is ever broadcast.
// A new event type on a team host must be added here or it is dropped. The
// single-owner host builds no scope and is unchanged.

const EVENT_TYPE = /^[a-z][a-z_]{0,63}$/;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SESSION_BUCKET = 'session:';
const PROJECT_BUCKET = 'project:';
// The event stream's bucket for an event published without one, the stream's own constant.
// The stream predicate admits an audience event under it only for presence, which its
// publisher sends live only; any other bucket outside the known prefixes is denied.
const { DEFAULT_BUCKET } = require('../event-stream');
const PRESENCE_EVENT = 'team_presence';
// Slice 3-4a: "read the project list again" (server/team/team-project-commands.js).
const PROJECT_CHANGED_EVENT = 'team_project_changed';
// Slice 4e: the team's GPU list (server/team/node-commands.js), to every active member, ephemeral.
const POOL_NODES_EVENT = 'team_pool_nodes';
// Row 201: the owner renamed the team (team-commands.js), to every active member, ephemeral: `{ name }`.
const TEAM_RENAMED_EVENT = 'team_renamed';
// Team member profile updated (team-commands.js), to every active member, ephemeral: `{ member_id, display_name, avatar_icon, avatar_color }`.
const MEMBER_PROFILE_EVENT = 'team_member_profile';
// Row 145 E1: the host's execution switch and Docker state (execution/team-execution-host.js), to every active member,
// ephemeral: the view without its project list.
const EXECUTION_STATUS_EVENT = 'team_execution_status';
// Slice 3-12 (team-project-rules.js): a project's rules changed (everyone with a row in it, under its bucket), its
// open-request count (its admins only, the same bucket), and a request answered (the asker's conversation).
const RULES_CHANGED_EVENT = 'team_project_rules_changed';
const RULE_REQUESTS_EVENT = 'team_project_rule_requests';
const RULE_ANSWERED_EVENT = 'team_rule_request_answered';
// Row 151 T3 (boards/board-events.js): a board took a batch, and a project's board list changed; the members
// who have the project, under its bucket.
const BOARD_CHANGED_EVENT = 'team_board_changed';
const BOARD_LIST_EVENT = 'team_board_list_changed';
// Row 151 T4 (boards/board-presence-ops.js): who is viewing a board, a pointer and a note's lock, live only.
// T5 (boards/board-events.js): a board's proposals changed; a client reads them again. It names no proposal.
const BOARD_VIEWERS_EVENT = 'team_board_viewers';
const BOARD_CURSOR_EVENT = 'team_board_cursor';
const BOARD_LOCK_EVENT = 'team_board_lock';
const BOARD_PROPOSALS_EVENT = 'team_board_proposals_changed';
// A project's bucket holds these for its admins only; the stream asks for the role again on every delivery (JB-596).
const ADMIN_ONLY_PROJECT_EVENTS = Object.freeze(new Set([RULE_REQUESTS_EVENT]));
// A drop is logged once per (event type, reason) and counted after that; an
// unlisted type is caller-chosen text, so the table holds at most this many keys.
const MAX_DROP_KEYS = 64;

// Each carries `session_id`; their publishers pass no options (or a capture). `approval_unattended`:
// slice 3-6b (server/team/team-approvals.js).
// Row 223 C3 (shared-turn-queue.js): `team_conv_queue_changed`, ids and counts only.
const SESSION_SCOPED = new Set(['session_changed', 'decision_changed', 'chat_stream',
  'approval_unattended', RULE_ANSWERED_EVENT, 'team_conv_queue_changed', 'team_conv_thread_changed']);
// Team chat (services/host/team-chat-commands.js), presence (team-presence.js) and the project
// change (team-project-commands.js) set their own audience. Slice 3-8b: `team_upload_progress`
// (project-files.js), the uploading member only, live only, under the project's bucket.
// Slice 6-3: `team_model_offer` and `team_model_transfer` (model-sharing.js), the relay's audience only, live only.
const PUBLISHER_SCOPED = new Set(['team_chat_channel', 'team_chat_message', 'team_chat_read', 'team_chat_typing',
  PRESENCE_EVENT, PROJECT_CHANGED_EVENT, POOL_NODES_EVENT, TEAM_RENAMED_EVENT, MEMBER_PROFILE_EVENT, EXECUTION_STATUS_EVENT, 'team_upload_progress',
  'team_model_offer', 'team_model_transfer', RULES_CHANGED_EVENT, RULE_REQUESTS_EVENT, BOARD_CHANGED_EVENT,
  BOARD_LIST_EVENT, BOARD_VIEWERS_EVENT, BOARD_CURSOR_EVENT, BOARD_LOCK_EVENT, BOARD_PROPOSALS_EVENT,
  // Row 175 F13 (command-router-redo.js): the asked member's devices only.
  'teammate_asked',
  // Row 223 Phase 1 (server/team/conversation-messages.js): who is typing in a conversation, to its audience, live only;
  // gpu-wait.js: where its turn waits for a shared GPU, live only.
  'team_conv_typing', 'team_conv_gpu_wait',
  // Row 223 Phase 3: an @Jenny reply as it is written, to the channel's audience, live only (channel-jenny.js), and a
  // project's settings changed, to the project's audience (project-settings.js).
  'team_chat_jenny_stream', 'team_project_settings_changed',
  // Row 223 Phase 4: a project's brain changed, to the project's audience (project-brain.js), and a Catch me up recap as
  // it is written, to the asking member's devices only, live only (channel-jenny.js `recap`).
  'team_project_brain_changed', 'team_catch_up',
  // Row 223 Phase 6: a project's Changes moved, to the project's audience (project-changes.js).
  'team_project_changes_changed',
  // Row 272 (tickets/ticket-commands.js): a project's tickets changed, to the project's audience, and news about a ticket a member
  // follows, to that member's devices only. Ids and one word, never a title or a text.
  'team_project_tickets_changed', 'team_ticket_news']);

// sessionScope: authorize.js's { audience(sessionId), redeem(options, sessionId) }.
// logger: (level, event, fields). Returns scopeEvent(type, payload, options): the
// publish options, or null to drop; scopeEvent.dropCounts() reads the drop table.
function createEventScope({ sessionScope, logger } = {}) {
  if (!sessionScope || typeof sessionScope.audience !== 'function') {
    throw new TypeError('createEventScope requires a session scope.');
  }
  const drops = new Map();
  const drop = (type, reason) => {
    const eventType = typeof type === 'string' && EVENT_TYPE.test(type) ? type : 'invalid';
    let key = `${eventType}:${reason}`;
    let fields = { event_type: eventType, reason };
    if (!drops.has(key) && drops.size >= MAX_DROP_KEYS) {
      key = 'other';
      fields = { event_type: 'other', reason: 'drop_table_full' };
    }
    const seen = drops.get(key) || 0;
    drops.set(key, seen + 1);
    if (seen === 0) {
      try { logger?.('WARN', 'team.event.dropped', fields); } catch { /* best effort */ }
    }
    return null;
  };
  function scopeEvent(type, payload, options) {
    if (SESSION_SCOPED.has(type)) {
      const sessionId = payload?.session_id;
      if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return drop(type, 'session_id_missing');
      // Only a capture this scope issued for this conversation; any other options are a programming error.
      if (options !== undefined) {
        const captured = typeof sessionScope.redeem === 'function' ? sessionScope.redeem(options, sessionId) : null;
        return captured || drop(type, 'session_event_options');
      }
      const audience = sessionScope.audience(sessionId);
      if (!(audience instanceof Set)) return drop(type, 'audience_unavailable');
      return { audience, bucket: `${SESSION_BUCKET}${sessionId}` };
    }
    if (PUBLISHER_SCOPED.has(type)) return options?.audience instanceof Set ? options : drop(type, 'audience_missing');
    return drop(type, 'event_type_unlisted');
  }
  scopeEvent.dropCounts = () => Object.fromEntries(drops);
  return scopeEvent;
}

module.exports = {
  ADMIN_ONLY_PROJECT_EVENTS,
  BOARD_CHANGED_EVENT, BOARD_CURSOR_EVENT, BOARD_LIST_EVENT, BOARD_LOCK_EVENT, BOARD_PROPOSALS_EVENT, BOARD_VIEWERS_EVENT,
  DEFAULT_BUCKET, EXECUTION_STATUS_EVENT, MEMBER_PROFILE_EVENT, POOL_NODES_EVENT, PRESENCE_EVENT, PROJECT_BUCKET, PROJECT_CHANGED_EVENT, SESSION_BUCKET,
  RULE_ANSWERED_EVENT, RULE_REQUESTS_EVENT, RULES_CHANGED_EVENT, TEAM_RENAMED_EVENT, createEventScope,
};
