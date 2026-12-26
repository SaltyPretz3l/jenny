'use strict';

// The frozen contract of rows 223 and 145 (TEAM_COLLABORATION_OVERHAUL_2026-12-07.md, TEAM_SHARED_EXECUTION_
// 2026-12-07.md), written in Phase 0 / E0 before any of it is built. Data only: no disk, no clock, no logging.
// Each later slice builds against these names and numbers and does not invent its own; a change here is a contract
// change, made on purpose in the slice that needs it, with the plan's "As built" section saying why.
//
// - PLANNED_OPERATIONS: every command operation the two programs add, the registry action it will map to and the
//   phase that lands it. An operation is live once it has a PARAM_SCHEMAS entry (server/api-contract.js); that
//   slice moves it into its row in operation-registry.js, to the action named here
//   (tests/server/team-collab-contract.test.js holds the two equal). Until then nothing can call it.
// - COLLAB_ACTIONS: the registry rows Phase 0 reserved, with no operation, for the operations above.
// - SCHEMA_VERSIONS, STORE_DIRS, LIMITS: the stores and their bounds. The validators live in collab-schemas.js.
// - EVENTS, REASONS: the event types and closed reason words the phases publish and answer.

const { PULSE_KINDS } = require('../../services/host/team-chat-extras');

const freeze = (value) => Object.freeze(value);

// The registry rows reserved in Phase 0 (operation-registry.js, "Rows 223 and 145").
const COLLAB_ACTIONS = freeze([
  'conversation.message', 'conversation.queue', 'conversation.typing', 'conversation.thread.read',
  'conversation.thread', 'conversation.catch_up', 'conversation.lifecycle',
  'chat.psub.create', 'chat.jenny', 'chat.jenny.project',
  'project.brain.read', 'project.brain', 'project.brain.admin', 'project.settings.read', 'project.settings',
  'project.changes.read', 'project.changes', 'search.unified',
  'execution.read', 'execution.manage', 'project.env.prepare', 'project.git.read', 'project.git.write',
  'project.runner.read', 'project.runner', 'project.runner.admin',
  // Added by row 226: the daily brief's project row, asked by the handler (channel-briefs.js), never by an operation.
  'chat.brief.project',
  // Added by row 272 (server/team/tickets/): project tickets.
  'project.tickets.read', 'project.tickets.comment', 'project.tickets', 'project.tickets.admin', 'tickets.mine',
]);

// operation -> [action, phase]. Phases 1-7 are row 223's, E1-E4 row 145's. An operation that rides an existing row
// (session.create, decision.resolve, project.files.upload, board.write) names it.
const PLANNED = [
  // Phase 1: human messages in a project conversation, the shared queue, typing.
  ['team.project.message.post', 'conversation.message', '1'],
  ['team.project.message.edit', 'conversation.message', '1'],
  ['team.project.message.delete', 'conversation.message', '1'],
  ['team.project.message.react', 'conversation.message', '1'],
  ['team.project.queue.edit', 'conversation.queue', '1'],
  ['team.project.queue.remove', 'conversation.queue', '1'],
  ['team.project.queue.reorder', 'conversation.queue', '1'],
  ['team.project.typing', 'conversation.typing', '1'],
  // Phase 2: side-threads, off Jenny's context.
  ['team.project.thread.read', 'conversation.thread.read', '2'],
  ['team.project.thread.post', 'conversation.thread', '2'],
  ['team.project.thread.edit', 'conversation.thread', '2'],
  ['team.project.thread.delete', 'conversation.thread', '2'],
  ['team.project.thread.react', 'conversation.thread', '2'],
  // Phase 3: project sub-channels (manage rides team.chat.channel_* on chat.channel.manage) and a thread promoted
  // into a new project conversation (session.create on the project; the coordinator also asks chat.read on the
  // channel). @Jenny itself is a team.chat.post with <@jenny>: the coordinator asks chat.jenny, and
  // chat.jenny.project on a project channel's project. Phase 3 also pulls the project settings read and write
  // forward from Phase 5 for the milestone pulse alone: `team.project.settings.set` takes `pulse` and nothing else
  // until Phase 5 widens its schema.
  ['team.chat.psub_create', 'chat.psub.create', '3'],
  ['team.chat.promote_to_conversation', 'session.create', '3'],
  ['team.project.settings.get', 'project.settings.read', '3'],
  ['team.project.settings.set', 'project.settings', '3'],
  // Phase 4: the shared project brain and a conversation recap.
  ['team.project.brief.get', 'project.brain.read', '4'],
  ['team.project.decisions.list', 'project.brain.read', '4'],
  ['team.project.brief.set', 'project.brain', '4'],
  ['team.project.decisions.add', 'project.brain', '4'],
  ['team.project.decisions.update', 'project.brain', '4'],
  ['team.project.decisions.archive', 'project.brain', '4'],
  ['team.project.decisions.delete', 'project.brain.admin', '4'],
  ['team.project.decisions.restore', 'project.brain.admin', '4'],
  ['team.project.catch_up', 'conversation.catch_up', '4'],
  // Moved from Phase 3 by Phase 3: a channel recap is decision C10's "Catch me up", which plan section 5 builds in
  // Phase 4 with the conversation recap.
  ['team.chat.catch_up', 'chat.jenny', '4'],
  // Added by the row 223 closeout: the member who asked for a channel recap ends it (it takes the channel as the recap's
  // own operation does, so the same row decides; the coordinator also requires that the member started that recap).
  ['team.chat.catch_up_cancel', 'chat.jenny', '7'],
  ['team.project.catch_up_cancel', 'conversation.catch_up', '7'],
  // Added by row 226 (after the row 223 closeout, under its last phase): a channel's own Jenny settings.
  ['team.chat.jenny_prefs', 'chat.jenny.prefs', '7'],
  // Added by row 226: a channel's daily brief (server/team/channel-briefs.js).
  ['team.chat.brief_get', 'chat.brief.manage', '7'],
  ['team.chat.brief_set', 'chat.brief.manage', '7'],
  ['team.chat.brief_run', 'chat.brief.manage', '7'],
  // Phase 5: the rest of the project settings (review policy, protected paths, approval wait, default model) ride
  // the settings operations Phase 3 made live, and resuming an approved wait when a GPU comes back. `guidance` on
  // approval.resolve and `note` on team.project.ask are new fields of live operations, not operations.
  ['team.project.approval.resume', 'decision.resolve', '5'],
  // Phase 6: the Changes tab, inline text edit (the single-file route is RAW_ROUTES below).
  ['team.project.changes.list', 'project.changes.read', '6'],
  ['team.project.changes.revert', 'project.changes', '6'],
  ['team.project.files.write', 'project.files.upload', '6'],
  // Phase 7: lifecycle and pin, unified search, Pin to board.
  ['team.project.conversation.status', 'conversation.lifecycle', '7'],
  ['team.search', 'search.unified', '7'],
  ['team.board.card_add', 'board.write', '7'],
  // E1: the host owner's Docker switch and status, a project's execution mode, dependency prepare.
  ['team.execution.status', 'execution.read', 'E1'],
  ['team.execution.set', 'execution.manage', 'E1'],
  ['team.project.execution.set', 'project.settings', 'E1'],
  ['team.project.env.prepare', 'project.env.prepare', 'E1'],
  // E3: pure-JS local Git.
  ['team.project.git.status', 'project.git.read', 'E3'],
  ['team.project.git.diff', 'project.git.read', 'E3'],
  ['team.project.git.log', 'project.git.read', 'E3'],
  ['team.project.git.branches', 'project.git.read', 'E3'],
  ['team.project.git.init', 'project.git.write', 'E3'],
  ['team.project.git.commit', 'project.git.write', 'E3'],
  ['team.project.git.branch_create', 'project.git.write', 'E3'],
  ['team.project.git.checkout', 'project.git.write', 'E3'],
  ['team.project.git.revert_file', 'project.git.write', 'E3'],
  // E4: the Project Runner.
  ['team.project.runner.presets.list', 'project.runner.read', 'E4'],
  ['team.project.runner.history', 'project.runner.read', 'E4'],
  ['team.project.runner.run', 'project.runner', 'E4'],
  ['team.project.runner.stop', 'project.runner', 'E4'],
  ['team.project.runner.presets.set', 'project.runner.admin', 'E4'],
  ['team.project.runner.presets.delete', 'project.runner.admin', 'E4'],
  // Row 272: project tickets (tickets/ticket-commands.js), Work on this (tickets/ticket-work.js, a create like a promoted thread).
  ['team.project.tickets.list', 'project.tickets.read', 'T'],
  ['team.project.tickets.get', 'project.tickets.read', 'T'],
  ['team.project.tickets.activity', 'project.tickets.read', 'T'],
  ['team.project.tickets.seen', 'project.tickets.read', 'T'],
  ['team.project.tickets.follow', 'project.tickets.read', 'T'],
  ['team.project.tickets.comment', 'project.tickets.comment', 'T'],
  ['team.project.tickets.comment_edit', 'project.tickets.comment', 'T'],
  ['team.project.tickets.comment_delete', 'project.tickets.comment', 'T'],
  ['team.project.tickets.create', 'project.tickets', 'T'],
  ['team.project.tickets.update', 'project.tickets', 'T'],
  ['team.project.tickets.suggestion', 'project.tickets', 'T'],
  ['team.project.tickets.delete', 'project.tickets.admin', 'T'],
  ['team.project.tickets.restore', 'project.tickets.admin', 'T'],
  ['team.project.tickets.trash', 'project.tickets.admin', 'T'],
  ['team.project.tickets.work', 'session.create', 'T'],
  ['team.tickets.mine', 'tickets.mine', 'T'],
  ['team.tickets.sources', 'tickets.mine', 'T'],
];

const PLANNED_OPERATIONS = freeze(Object.fromEntries(PLANNED.map(([operation, action, phase]) =>
  [operation, freeze({ action, phase })])));

// Raw routes, by the same rule.
const PLANNED_ROUTES = freeze({
  'PUT /api/v1/projects/:project_id/files/single': freeze({ action: 'project.files.upload', phase: '6' }),
});

// Store versions. `session_store` is the Electron session store's (services/backend/session-store-migrations.js),
// which Phase 0 moves to 30 for `kind: 'team_message'` rows and the session's `team_status` / `team_pinned`;
// `channel` is the team chat channel document's (services/host/team-chat-schema.js), 4 for `project_sub`.
const SCHEMA_VERSIONS = freeze({
  session_store: 30,
  channel: 5, // 5 (row 226): the channel's Jenny settings and their log
  conv_threads: 1,
  project_brain: 1,
  project_policy: 2, // 2 (row 225 wave 4): carried_names; a schema 1 document is read as carrying none
  project_snapshots: 1,
  project_runner: 1,
  parked_approvals: 1,
  channel_briefs: 1, // row 226: the daily channel briefs (channel-brief-store.js)
  project_ticket: 1, // row 272: one ticket's file, its project's checkpoint, counter and drafts (tickets/ticket-store.js)
});

// Directories under the host profile. Each holds one file per conversation or project, is deleted with it, and
// (all but team-project-snapshots and team-git, which are rebuilt or carried by their own phase) goes in a backup.
const STORE_DIRS = freeze({
  conv_threads: 'team-conv-threads',
  project_brain: 'team-project-brain',
  project_policy: 'team-project-policy',
  project_snapshots: 'team-project-snapshots',
  project_runner: 'team-project-runner',
  project_git: 'team-git',
  project_tickets: 'team-project-tickets', // row 272: a folder per project, one file per ticket
});

// Added by Phase 5: single files under the host profile (not one per project). `parked_approvals` holds the team
// metadata of the approvals that wait durably (team-parked-store.js), beside row 186's own record of the same wait in
// the backend's session-runtime folder. A wait with no team record (a lost or set-aside file) is closed as expired by
// the team sweep: without its prompter and target digest no member may answer it (fail closed).
// Added by row 226: `channel_briefs` holds the team's daily channel briefs (channel-brief-store.js), schema
// `channel_briefs`: their settings and last-run marks, nothing else.
const STORE_FILES = freeze({
  parked_approvals: 'team-parked-approvals.json',
  channel_briefs: 'team-channel-briefs.json',
});

const KIB = 1024;
const MIB = 1024 * KIB;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const LIMITS = freeze({
  // Phase 1 (plan 3.1).
  MESSAGE_MAX_CHARS: 16000,
  MESSAGE_REFS_MAX: 8,
  MESSAGE_EDITS_MAX: 10,
  QUEUE_MAX: 8,
  TYPING_INTERVAL_MS: 3000,
  // Phase 2.
  THREADS_PER_CONVERSATION_MAX: 500,
  REPLIES_PER_THREAD_MAX: 200,
  REPLY_MAX_CHARS: 16000,
  // Added by Phase 2: one conversation's thread file (conversation-threads-store.js); 500 x 200 x 16000 has no bound.
  THREADS_FILE_MAX_BYTES: 4 * MIB,
  // Added by row 223 L73 (conversation-thread-files.js): files one reply names, and the bytes one conversation's live
  // replies keep (a post past it answers `team_thread_limit`).
  THREAD_REPLY_ATTACHMENTS_MAX: 4,
  THREAD_ATTACHMENT_BYTES_MAX: 64 * MIB,
  // Phase 3 (plan 3.2, 3.3).
  CHANNEL_THREAD_REPLIES_READ: 40,
  CHANNEL_THREAD_READ_BYTES: 32 * KIB,
  CHANNEL_WINDOW_MESSAGES: 10,
  CHANNEL_WINDOW_BYTES: 16 * KIB,
  SUB_CHANNELS_PER_PROJECT_MAX: 16,
  // Added by Phase 3 (server/team/channel-jenny*.js): one @Jenny reply's bounds. Model requests a reply may make
  // (tool rounds plus the last answer), the bytes one tool result hands the model, the reply's length (the chat
  // text bound), its wall clock, replies in flight on the host and per member, a ref's content, and the excerpt a
  // promoted thread seeds its new conversation with.
  JENNY_MODEL_REQUESTS_MAX: 6,
  JENNY_TOOL_RESULT_MAX_BYTES: 16 * KIB,
  JENNY_REPLY_MAX_CHARS: 16000,
  JENNY_TURN_MAX_MS: 5 * MINUTE_MS,
  JENNY_IN_FLIGHT_MAX: 8,
  JENNY_IN_FLIGHT_PER_MEMBER_MAX: 2,
  JENNY_REF_MAX_BYTES: 8 * KIB,
  PROMOTE_EXCERPT_MAX_CHARS: 12000,
  // Phase 4 (plan 3.4).
  BRAIN_FILE_MAX_BYTES: 256 * KIB,
  BRIEF_MAX_CHARS: 12000,
  DECISIONS_MAX: 30,
  DECISION_TITLE_MAX_CHARS: 120,
  DECISION_BODY_MAX_CHARS: 1000,
  JENNY_MD_MAX_BYTES: 8 * KIB,
  BRAIN_BLOCK_MAX_BYTES: 20 * KIB,
  // Added by Phase 4 (catch-up.js): a recap reads at most this many main-timeline messages of a channel, or rows of a
  // conversation, within these bytes; names at most this many changed files; and answers within this many characters.
  CATCH_UP_WINDOW_MESSAGES: 40,
  CATCH_UP_ROWS_MAX: 80,
  CATCH_UP_READ_BYTES: 32 * KIB,
  CATCH_UP_FILES_MAX: 30,
  CATCH_UP_MAX_CHARS: 4000,
  // Phase 5 (plan 3.5).
  GUIDANCE_MAX_CHARS: 800,
  ASK_NOTE_MAX_CHARS: 200,
  PROTECTED_PATHS_MAX: 32,
  APPROVAL_TTL_DEFAULT_MS: 7 * DAY_MS,
  APPROVAL_TTL_MIN_MS: 10 * MINUTE_MS,
  APPROVAL_TTL_MAX_MS: 7 * DAY_MS,
  PARK_GRACE_MS: 30 * 1000,
  // Phase 6 (plan 3.6).
  // 512 MiB (owner, 2026-12-08; was 128 MiB): sixteen files of the 32 MiB keep limit, so one large file no longer
  // pushes a project's older copies out.
  SNAPSHOTS_PER_PROJECT_MAX_BYTES: 512 * MIB,
  SNAPSHOT_ENTRIES_MAX: 8192,
  SINGLE_FILE_MAX_BYTES: 64 * MIB,
  INLINE_EDIT_MAX_BYTES: 512 * KIB,
  COLLISION_WINDOW_MS: DAY_MS,
  // Row 145 (plan 2, 3).
  EXEC_OUTPUT_MAX_BYTES: 256 * KIB,
  EXEC_WALL_MAX_SECONDS: 120,
  DEP_MANIFESTS_MAX_BYTES: 2 * MIB,
  DEP_VOLUME_MAX_BYTES: 2 * 1024 * MIB,
  DEP_PREPARE_MAX_SECONDS: 300,
  RUNNER_PRESETS_MAX: 24,
  RUNNER_HISTORY_MAX: 30,
  GIT_DIFF_MAX_BYTES: 512 * KIB,
  HOST_CONCURRENT_PROJECT_JOBS_MAX: 2,
  // Row 272 (tickets/). A list page and a ticket's activity page are bounded in bytes too: a member's client refuses an answer over 1 MiB.
  TICKETS_OPEN_MAX: 2000,
  TICKETS_CLOSED_MAX: 10_000,
  TICKET_TITLE_MAX_CHARS: 120,
  TICKET_TEXT_MAX_CHARS: 8000,
  TICKET_COMMENT_MAX_CHARS: 4000,
  TICKET_LABEL_MAX_CHARS: 24,
  TICKET_LABELS_MAX: 40,
  TICKET_COMMENTS_MAX: 200,
  TICKET_CHANGES_MAX: 500,
  TICKET_CHATS_MAX: 20,
  TICKET_WORK_MAX: 100,
  TICKET_FILE_MAX_BYTES: 4 * MIB,
  TICKET_PAGE_ROWS: 500,
  TICKET_PAGE_BYTES: 512 * KIB,
  TICKET_ACTIVITY_PAGE: 50,
  TICKET_ACTIVITY_BYTES: 384 * KIB,
  TICKET_TRASH_MS: 7 * DAY_MS,
  TICKET_DRAFTS_MAX: 50,
  TICKET_DRAFT_TTL_MS: 30 * DAY_MS,
  TICKET_WRITES_PER_MINUTE: 120,
});

const REVIEW_MODES = freeze(['any_writer', 'second_eyes']);
const EXECUTION_MODES = freeze(['off', 'copy', 'synced']);
const TEAM_STATUSES = freeze(['active', 'needs_review', 'resolved']);
// The milestone events a project may pulse: the chat record's own list (services/host/team-chat-extras.js).
const PULSE_EVENTS = PULSE_KINDS;
// The host owner's Docker status in Settings > Team (row 145 E0).
const EXECUTION_STATUSES = freeze(['disabled', 'unavailable', 'preparing', 'ready', 'recovery-required']);
// A durable wait's states (plan 3.5 item 4); `ready_waiting_gpu` keeps an answered decision until a GPU is back.
const PARKED_APPROVAL_STATES = freeze(['live', 'parked', 'ready_waiting_gpu', 'resumed', 'retired']);

// Event types the phases add (each joins server/team/event-scope.js in the slice that publishes it; an unlisted
// type is dropped there). Session-scoped ride `session:<id>`, project-scoped `project:<id>`.
const EVENTS = freeze({
  // `team_conv_gpu_wait` was added by Phase 1 (server/team/gpu-wait.js, "Queued #2 on Dot's PC").
  session: freeze(['team_conv_queue_changed', 'team_conv_typing', 'team_conv_thread_changed', 'team_exec_output',
    'team_conv_gpu_wait']),
  project: freeze(['team_project_brain_changed', 'team_project_settings_changed', 'team_project_changes_changed',
    'team_runner_output', 'team_runner_changed', 'team_project_tickets_changed']),
  chat: freeze(['team_chat_jenny_stream']),
  // Added by Phase 4: a Catch me up recap as it is written, to the asking member's devices only, live only.
  // Row 272: one member's own news about a ticket they follow.
  viewer: freeze(['team_catch_up', 'team_ticket_news']),
  team: freeze(['team_execution_status']),
});

// Closed reason words the phases answer (hostFailure reasons).
const REASONS = freeze([
  'team_policy_needs_two_writers', 'team_second_eyes_self_approval', 'team_second_eyes_single_writer',
  'team_protected_path', 'team_approval_target_changed', 'team_approval_waiting_gpu', 'team_queue_full',
  'team_queue_not_author', 'team_message_not_author', 'team_thread_limit', 'team_jenny_not_in_dm',
  'team_brain_conflict', 'team_change_conflict', 'team_execution_unavailable', 'team_execution_off',
  'team_runner_copy_only', 'team_dep_prepare_off', 'team_git_not_initialized', 'team_git_busy',
  // Added by Phase 1 (C3, C4): an ask the queue does not hold, one it cannot keep, and a stop by someone who may not.
  'team_queue_not_found', 'team_queue_prompt_invalid', 'team_queue_write_failed', 'team_stop_forbidden',
  // Added by Phase 2: a thread root not in the conversation, a thread file that cannot be used or written.
  'team_thread_root_not_found', 'team_thread_unavailable', 'team_thread_write_failed',
  // Added by Phase 3: @Jenny refused to a member who may not spend a GPU turn there, with no pool or the feature off,
  // with a reply already running in that thread or too many in flight, and a reply that failed; a project's
  // sub-channel cap; a promoted root that is not a live thread root of that project's channel; the settings file.
  'team_jenny_forbidden', 'team_jenny_unavailable', 'team_jenny_busy', 'team_jenny_failed', 'team_psub_cap',
  'team_promote_root_invalid', 'team_settings_conflict', 'team_settings_unavailable', 'team_settings_write_failed',
  // Added by Phase 4: the brain file cannot be used or written, has no room (30 decisions or the file bound), names no
  // such decision, a decision that must be archived first, a source the saver cannot read or from another project, the
  // brain off; a recap with nothing to read.
  'team_brain_unavailable', 'team_brain_write_failed', 'team_brain_full', 'team_decision_not_found',
  'team_decision_not_archived', 'team_brain_source_invalid', 'team_brain_off', 'team_catch_up_empty',
  // Added by the row 223 closeout: the last frame of a recap its asker ended.
  'team_catch_up_cancelled',
  // Added by Phase 5: a protected path that is not a valid folder (protected-paths.js); a resume or answer that names no
  // waiting approval; Resume now with the decision not yet waiting for a GPU; the project's default model offered by no
  // PC; guidance sent with an Allow or where no Deny can carry it; a tag for someone who cannot answer the approval.
  'team_protected_path_invalid', 'team_approval_not_waiting', 'team_approval_not_ready', 'team_project_model_offline',
  'team_guidance_invalid', 'team_reviewer_unavailable',
  // Added by row 226: the daily channel brief off or with no pool, refused to who may not set it, a stale revision, a bad
  // or uncoverable setting, a PC whose member cannot read the channel, the team's 32 briefs, a run already in flight.
  'team_brief_unavailable', 'team_brief_forbidden', 'team_brief_stale', 'team_brief_invalid', 'team_brief_source_forbidden',
  'team_brief_pc_forbidden', 'team_brief_limit', 'team_brief_busy',
  // Added by row 145 E1: the owner's switch while a job, a prepare or a transition runs, a switch change that is not
  // valid, no projects root, a switch document that cannot be written; the dependency prepare's words (dep-prepare.js).
  'team_execution_busy', 'team_execution_invalid', 'team_execution_no_projects_root', 'team_execution_write_failed',
  'team_dep_busy', 'team_dep_no_manifests', 'team_dep_manifest_ambiguous', 'team_dep_manifest_invalid', 'team_dep_manifests_too_large',
  'team_dep_timeout', 'team_dep_cancelled', 'team_dep_npm_failed', 'team_dep_pip_failed', 'team_dep_setup_failed', 'team_dep_failed',
  'team_dep_too_large', 'team_dep_interrupted', 'team_dep_stage_invalid',
  // Added by row 272: tickets off; a project's tickets cannot be read or written; no such ticket or comment; someone changed it first; no
  // room (2,000 open, 10,000 closed; 200 comments); another member's comment; someone who cannot have a ticket; a source the maker
  // cannot read; a suggestion already answered or out of date.
  'team_tickets_off', 'team_tickets_unavailable', 'team_ticket_write_failed', 'team_ticket_not_found', 'team_ticket_conflict',
  'team_ticket_limit', 'team_ticket_comment_limit', 'team_ticket_not_author', 'team_ticket_assignee_invalid',
  'team_ticket_source_invalid', 'team_ticket_suggestion_closed',
]);

module.exports = {
  COLLAB_ACTIONS, EVENTS, EXECUTION_MODES, EXECUTION_STATUSES, LIMITS, PARKED_APPROVAL_STATES, PLANNED_OPERATIONS,
  PLANNED_ROUTES, PULSE_EVENTS, REASONS, REVIEW_MODES, SCHEMA_VERSIONS, STORE_DIRS, STORE_FILES, TEAM_STATUSES,
};
