'use strict';

// Every reason word the member's shared-project client (row 123 slice 3-9) can answer a call with or push, closed:
// its own refusals and the host reasons its operations pass through. The renderer has a sentence for each
// (tests/renderer-settings-team-strings.test.js reads this list; the same test fails on a reason word in the client's
// source that is missing here).

const { VIEW_ENDING } = require('./project-conversations');

const CLIENT = Object.freeze([
  'team_request_invalid', 'team_answer_invalid', 'team_envelope_invalid', 'team_not_connected', 'team_not_found',
  'team_disposed', 'team_force_local', 'team_connection_stopped', 'team_conversation_limit', 'team_conversation_not_open',
  'team_conversation_open', 'team_transfer_busy', 'team_transfer_failed', 'team_upload_empty', 'team_upload_changed',
  'team_upload_unreadable', 'team_download_changed', 'team_download_folder_invalid', 'team_download_folder_not_empty',
  'team_download_write_failed', 'team_download_file_too_large',
  // Row 175 (F6): the box text kept on this PC cannot be written (the team's folder is gone or newer).
  'team_project_drafts_unavailable',
  // Row 223 Phase 1: a staged attachment's upload was ended (conversationAttachCancel).
  'team_request_aborted', 'team_upload_limit',
  // Row 223 L73/L74.2: a Project Chat's attachment read (project-attachments.js), the channel read's three refusals.
  'team_attachment_not_image', 'team_attachment_not_text', 'team_attachment_too_large_for_peek',
  // Row 225: the import's preview and the linked folder's update (project-transfer.js, transfer-import.js, transfer-update.js).
  'team_import_expired', 'team_import_file_limit', 'team_import_size_limit', 'team_link_missing', 'team_link_folder_missing',
  'team_link_unavailable', 'team_update_wait', 'team_update_listing_capped',
]);

const HOST = Object.freeze([
  'approval_unattended', 'approval_not_viewing', 'approval_prompter_unknown', 'backend_unavailable',
  'decision_stale', 'disk_pressure', 'project_not_found', 'revision_conflict', 'role_forbidden', 'session_not_found',
  'team_rate_limit', 'team_project_busy', 'team_project_read_only', 'team_project_files_unavailable',
  'team_project_deleting', 'team_project_last_admin', 'team_project_limit', 'team_project_exists',
  'team_project_name_invalid', 'team_project_member_exists', 'team_project_role_capped', 'team_project_role_invalid',
  'team_project_path_invalid', 'team_project_quota', 'team_project_root_unavailable', 'team_upload_file_limit',
  'team_upload_size_limit', 'team_upload_manifest_invalid', 'team_upload_stale', 'team_upload_limit',
  'team_upload_hash_mismatch', 'team_upload_staging_failed', 'team_upload_target_exists',
  // Slice 3-10: "Always allowed" (team.project.rules.*, approval.resolve's `always` and its `always_result`).
  'team_rules_unavailable', 'team_rules_full', 'team_rules_invalid', 'team_rule_limit', 'team_rule_exists',
  'team_rule_request_limit', 'team_rule_request_not_found', 'team_rule_not_found', 'team_rule_folder_invalid',
  'team_rule_reason_invalid', 'team_rule_answer_invalid', 'team_rule_always_invalid', 'team_rule_tool_invalid',
  'team_rule_no_project', 'team_audit_unavailable',
  // Row 175 round 2b: regenerate, edit and resend, branch, ask a teammate, plan decisions.
  'team_turn_not_latest', 'team_redo_forbidden', 'team_redo_model_busy', 'session_active', 'runtime_unavailable', 'runtime_submission_refused',
  'operation_indeterminate', 'team_branch_refused', 'session_capacity', 'team_member_unavailable',
  'plan_decision_invalid', 'team_redo_attachments', 'application_turn_retry_refused', 'handoff_preparation_retry_refused',
  // Row 223 Phase 1: a teammate's message, the shared Next up queue, a stop, and a sent attachment.
  'team_message_not_found', 'team_message_deleted', 'team_message_not_author', 'team_message_text_invalid',
  'team_reaction_invalid', 'team_reactions_full', 'team_message_write_failed', 'team_queue_full', 'team_queue_not_author',
  'team_queue_not_found', 'team_queue_prompt_invalid', 'team_queue_write_failed', 'team_stop_forbidden',
  'attachment_not_owned', 'attachment_resolution_failed', 'attachment_size_limit', 'mime_type_unsupported',
  'image_signature_invalid', 'staged_attachment_capacity',
  // Row 223 Phase 2: side-threads (a reply's own refusals are the message ones above).
  'team_thread_limit', 'team_thread_root_not_found', 'team_thread_unavailable', 'team_thread_write_failed',
  // Row 223 Phase 3: the project settings (the milestone pulse's switch).
  'team_settings_conflict', 'team_settings_unavailable', 'team_settings_write_failed',
  // Row 223 Phase 4: the project brain (brief and decisions) and Catch me up (its answer and its frames' reasons).
  'team_brain_conflict', 'team_brain_unavailable', 'team_brain_write_failed', 'team_brain_full', 'team_decision_not_found',
  'team_decision_not_archived', 'team_brain_source_invalid', 'team_brain_off', 'team_catch_up_empty', 'team_jenny_forbidden',
  'team_jenny_busy', 'team_jenny_unavailable', 'team_jenny_failed', 'channel_no_audience_node',
  'model_not_in_pool', 'team_chat_archived',
  // Row 223 Phase 5: collaborative approvals (Second Eyes, protected paths, guidance, durable waits, Resume now).
  'team_policy_needs_two_writers', 'team_second_eyes_self_approval', 'team_second_eyes_single_writer', 'team_protected_path',
  'team_protected_path_invalid', 'team_approval_target_changed', 'team_approval_waiting_gpu', 'team_approval_not_waiting',
  'team_approval_not_ready', 'team_project_model_offline', 'team_guidance_invalid', 'team_reviewer_unavailable',
  // Row 223 Phase 6: the Changes tab (list, Revert), an inline file write and its stale-hash conflict.
  'team_change_not_found', 'team_change_not_revertable', 'team_change_conflict', 'team_change_pending', 'team_changes_unavailable',
  'team_changes_off', 'team_file_not_text', 'team_file_write_failed',
  // Row 223 L73/L74.2: the host's answer for an attachment it will not serve to this member.
  'attachment_reference_not_found',
  // Row 145 E1: the owner's command switch (Docker unavailable, off, busy, a bad write) and a project's dependency prepare.
  'team_execution_unavailable', 'team_execution_off', 'team_dep_prepare_off', 'team_execution_busy', 'team_execution_invalid',
  'team_execution_no_projects_root', 'team_execution_write_failed', 'team_dep_busy', 'team_dep_no_manifests',
  'team_dep_manifest_ambiguous', 'team_dep_manifest_invalid', 'team_dep_manifests_too_large',
  // Row 272: project tickets.
  'team_tickets_off', 'team_tickets_unavailable', 'team_ticket_not_found', 'team_ticket_conflict', 'team_ticket_limit',
  'team_ticket_comment_limit', 'team_ticket_not_author', 'team_ticket_assignee_invalid', 'team_ticket_source_invalid',
  'team_ticket_write_failed', 'team_ticket_suggestion_closed',
]);

const PROJECT_REASONS = Object.freeze([...new Set([...CLIENT, ...HOST, ...VIEW_ENDING])]);

module.exports = { PROJECT_REASONS };
