/* Settings > Team words, the second half (row 123, row 223): the sentences for the reasons of team chat, a project's
 * room (a teammate's message, Next up, side-threads, files staged for Jenny), Jenny in channels and project tickets, split out of
 * renderer-settings-team-strings.js to keep it under its size cap. `reasons(jt)` answers reason -> (error) => sentence
 * with the strings module's own `jt`; the strings module merges it into its table. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsTeamReasons = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function reasons(jt) {
    return {
      // Team chat (TEAM_CHAT_SPEC, 2a-4b and 2a-4c as built), said in the Team tab.
      team_chat_rate_limit: () => jt('settings.team.reason.chatRateLimit', 'The team server is busy. Jenny will send this again shortly.'),
      disk_pressure: () => jt('settings.team.reason.diskPressure', 'The team server is low on disk space. Jenny will send this again once there is room.'),
      team_chat_not_found: () => jt('settings.team.code.chatNotFound', 'That conversation is not available.'),
      team_not_connected: () => jt('settings.team.reason.notConnected', 'This Jenny is not connected to the team right now.'),
      team_chat_answer_invalid: () => jt('settings.team.reason.chatAnswerInvalid', 'The team server sent an answer Jenny could not read. Try again.'),
      team_chat_open_failed: () => jt('settings.team.reason.chatOpenFailed', 'Jenny could not open this channel. Try again.'),
      // Row 223 Phase 1: a teammate's message, the shared Next up queue, a stop, and a file staged for Jenny.
      team_request_aborted: () => jt('settings.team.reason.requestAborted', 'That upload was stopped before it finished.'), team_reaction_invalid: () => jt('settings.team.reason.reactionInvalid', 'That reaction cannot be added here.'), team_queue_prompt_invalid: () => jt('settings.team.reason.queuePromptInvalid', 'That question is empty, or longer than the 16,000 characters a question in Next up can hold.'),
      team_message_not_found: () => jt('settings.team.reason.messageNotFound', 'That message is no longer in this conversation.'), team_queue_not_author: () => jt('settings.team.reason.queueNotAuthor', 'Only the person who asked can edit that question.'), team_queue_not_found: () => jt('settings.team.reason.queueNotFound', 'That question is no longer waiting in Next up.'),
      team_message_deleted: () => jt('settings.team.reason.messageDeleted', 'That message was deleted.'), team_message_not_author: () => jt('settings.team.reason.messageNotAuthor', 'Only the person who wrote that message can change it.'), team_stop_forbidden: () => jt('settings.team.reason.stopForbidden', 'Only the person who asked or a project admin can stop this turn.'),
      team_message_text_invalid: () => jt('settings.team.reason.messageTextInvalid', 'That message is empty or too long to send.'), team_queue_full: () => jt('settings.team.reason.queueFull', 'Next up is full (8). Try again when Jenny finishes one.'), team_queue_write_failed: () => jt('settings.team.reason.queueWriteFailed', 'The team’s host could not change Next up. Try again.'),
      team_reactions_full: () => jt('settings.team.reason.reactionsFull', 'This message has as many different reactions as it can have. You can still add to one of those.'), staged_attachment_capacity: () => jt('settings.team.reason.stagedAttachmentCapacity', 'You have as many files waiting for Jenny as the host allows. Ask Jenny or remove some first.'),
      team_thread_limit: () => jt('settings.team.reason.threadLimit', 'This thread or chat has reached its limit.'), team_thread_root_not_found: () => jt('settings.team.reason.threadRootNotFound', 'That message is no longer in the chat.'), team_thread_unavailable: () => jt('settings.team.reason.threadUnavailable', 'The team’s host could not read this chat’s threads. Try again.'), team_thread_write_failed: () => jt('settings.team.reason.threadWriteFailed', 'The team’s host could not save that reply. Try again.'), // row 223 Phase 2
      team_message_write_failed: () => jt('settings.team.reason.messageWriteFailed', 'The team’s host could not save that message. Try again.'), image_signature_invalid: () => jt('settings.team.reason.imageSignatureInvalid', 'That picture is damaged or is not the type its name says.'),
      attachment_reference_not_found: () => jt('settings.team.reason.attachmentReferenceNotFound', 'That file is no longer available.'),
      attachment_file_invalid: () => jt('settings.team.reason.attachmentFileInvalid', 'One of the files cannot be sent. Remove it and try again.'),
      image_selection_limit: () => jt('settings.team.reason.imageSelectionLimit', 'One message can carry up to 4 pictures, 5 MB in all.'),
      text_selection_limit: () => jt('settings.team.reason.textSelectionLimit', 'The text files in one message can hold about 40,000 characters in all.'),
      attachment_selection_limit: () => jt('settings.team.reason.attachmentSelectionLimit', 'That is more files than one message can carry.'),
      attachment_not_owned: () => jt('settings.team.reason.attachmentNotOwned', 'That file was attached on another device. Attach it again here.'), attachment_size_limit: () => jt('settings.team.reason.attachmentSizeLimit', 'That file is too large. Files can be up to 4 MB, text up to 1 MB.'),
      attachment_resolution_failed: () => jt('settings.team.reason.attachmentResolutionFailed', 'The team’s host no longer has that file. Attach it again.'), mime_type_unsupported: () => jt('settings.team.reason.mimeTypeUnsupported', 'Jenny can take PNG, JPEG and WebP pictures and plain text files here.'),
      // Team chat writes (slice 2a-5b): said in the composer's hint, the edit box or a row's foot.
      team_chat_stale: () => jt('settings.team.reason.chatStale', 'Someone changed this message first.'),
      team_chat_request_too_large: () => jt('settings.team.reason.chatTooLarge', 'This message is too long to send. Shorten it and try again.'),
      team_chat_draft_limit: () => jt('settings.team.reason.chatDraftLimit', 'Jenny cannot keep more drafts. This text stays here but is not saved as a draft.'),
      team_chat_outbox_full: () => jt('settings.team.reason.chatOutboxFull', 'Too many messages are waiting to send. Wait for them, or delete ones that failed.'),
      team_chat_outbox_expired: () => jt('settings.team.reason.chatOutboxExpired', 'This waited too long to send. Send it again.'),
      team_chat_archived: () => jt('settings.team.reason.chatArchived', 'This channel is archived.'),
      // Row 223 Phase 7: a link in a message to something its writer cannot open, and a host whose boards cannot be read.
      team_chat_ref_invalid: () => jt('settings.team.reason.chatRefInvalid', 'One of the links in this message points at something you cannot open. Remove it and send again.'), team_board_unavailable: () => jt('board.team.refused.unavailable', 'The team server cannot reach its boards right now. Try again in a moment.'),
      // Slice 2b-2: the host's three refusals of a reaction or a pin, in plain words (they were the generic sentence).
      team_chat_reaction_limit: () => jt('team.react.limitRefused', 'This message already has 20 different reactions, the most it can have.'),
      team_chat_pin_limit: () => jt('team.pin.limitRefused', 'This channel already has 50 pinned messages, the most it can have. Unpin one first.'),
      team_chat_emoji_invalid: () => jt('team.react.emojiInvalid', 'This team does not accept that reaction.'),
      // A direct conversation the host refused to open (slice 2d): said in the New message view.
      team_chat_dm_members_invalid: () => jt('team.dm.membersInvalid', 'Someone you picked is no longer on the team. Pick again.'),
      // Row 223 Phase 3: Jenny in channels, project sub-channels, Continue in Project Chat, and the project settings.
      team_jenny_forbidden: () => jt('settings.team.reason.jennyForbidden', 'Only this project’s writers and admins can ask Jenny here.'),
      team_jenny_not_in_dm: () => jt('settings.team.reason.jennyNotInDm', 'Jenny can’t be asked in a direct message.'),
      team_jenny_busy: () => jt('settings.team.reason.jennyBusy', 'Jenny is already replying here, or busy with other replies. Ask again in a minute.'),
      team_jenny_unavailable: () => jt('settings.team.reason.jennyUnavailable', 'Jenny isn’t available in channels on this team.'),
      channel_no_audience_node: () => jt('settings.team.reason.channelNoAudienceNode', 'No shared GPU can read this channel right now. Ask again when a teammate’s PC is on.'),
      model_not_in_pool: () => jt('settings.team.reason.modelNotInPool', 'No shared model is ready for channel replies. The host can pick one in Team settings.'),
      team_jenny_failed: () => jt('settings.team.reason.jennyFailed', 'Jenny couldn’t finish this reply. Nothing was posted.'),
      team_promote_root_invalid: () => jt('settings.team.reason.promoteRootInvalid', 'This thread can’t be moved any more.'),
      team_psub_cap: () => jt('settings.team.reason.psubCap', 'This project has 16 channels, the most it can have.'),
      team_settings_conflict: () => jt('settings.team.reason.settingsConflict', 'Someone changed this just now. Try again.'),
      team_settings_unavailable: () => jt('settings.team.reason.settingsUnavailable', 'Project settings can’t be read right now. Try again in a moment.'),
      team_settings_write_failed: () => jt('settings.team.reason.settingsWriteFailed', 'The team server could not save the change. Nothing was changed.'),
      // Row 223 Phase 4: the project's brief and decisions, and Catch me up.
      team_brain_conflict: () => jt('settings.team.reason.brainConflict', 'A teammate changed the brief or decisions just now. Your text is still here.'),
      team_brain_unavailable: () => jt('settings.team.reason.brainUnavailable', 'The brief and decisions can’t be read right now. Try again in a moment.'),
      team_brain_write_failed: () => jt('settings.team.reason.brainWriteFailed', 'The team server could not save that. Nothing was changed.'),
      team_brain_full: () => jt('settings.team.reason.brainFull', 'This project has 30 decisions, the most it can hold. Archive one, or ask an admin to delete an archived one.'),
      team_decision_not_found: () => jt('settings.team.reason.decisionNotFound', 'That decision is no longer in this project.'),
      team_decision_not_archived: () => jt('settings.team.reason.decisionNotArchived', 'Archive that decision before deleting it.'),
      team_brain_source_invalid: () => jt('settings.team.reason.brainSourceInvalid', 'That message can’t be linked: it is gone, or not in this project.'),
      team_brain_off: () => jt('settings.team.reason.brainOff', 'The brief and decisions are turned off on this team.'),
      team_catch_up_empty: () => jt('settings.team.reason.catchUpEmpty', 'There is nothing here to catch up on yet.'),
      // Row 223 Phase 5: collaborative approvals (Second Eyes, protected paths, guidance, durable waits, Resume now).
      team_policy_needs_two_writers: () => jt('settings.team.reason.policyNeedsTwoWriters', 'Second Eyes needs at least two writers or admins in this project. Add a writer first.'),
      team_second_eyes_self_approval: () => jt('settings.team.reason.secondEyesSelfApproval', 'Second Eyes is on in this project: someone other than you must allow your turn’s changes.'),
      team_second_eyes_single_writer: () => jt('settings.team.reason.secondEyesOneWriter', 'Second Eyes is on, but you are the only writer in this project. Add another writer, or let any writer allow changes (Changing files, in the project’s settings).'),
      team_protected_path: () => jt('settings.team.reason.protectedPath', 'That path is protected in this project, so no rule can always allow it.'),
      team_protected_path_invalid: () => jt('settings.team.reason.protectedPathInvalid', 'A protected path is a folder or file inside the project: no hidden folders (starting with a dot), no ~ short names, no .. and no absolute paths.'),
      team_approval_target_changed: () => jt('settings.team.reason.approvalTargetChanged', 'Not run: the file changed while this approval waited. Nothing was written and no GPU time was used.'),
      team_approval_waiting_gpu: () => jt('settings.team.reason.approvalWaitingGpu', 'Allowed. No team GPU can run this chat right now. Press Resume now when one is online.'),
      team_approval_not_waiting: () => jt('settings.team.reason.approvalNotWaiting', 'That approval is no longer waiting.'),
      team_approval_not_ready: () => jt('settings.team.reason.approvalNotReady', 'That approval has not been allowed yet.'),
      team_project_model_offline: () => jt('settings.team.reason.projectModelOffline', 'This project’s model is not offered by any PC right now. Pick a model for this chat, or ask an admin to change the project’s model.'),
      team_guidance_invalid: () => jt('settings.team.reason.guidanceInvalid', 'A note for Jenny goes with Deny only, up to 800 characters.'),
      team_reviewer_unavailable: () => jt('settings.team.reason.reviewerUnavailable', 'That teammate cannot answer approvals in this project.'),
      // Row 223 Phase 6: the Changes tab (list, Revert) and an inline file write.
      team_change_not_found: () => jt('settings.team.reason.changeNotFound', 'That change is no longer in the list. Refresh Changes to see what is there now.'),
      team_change_not_revertable: () => jt('settings.team.reason.changeNotRevertable', 'This change cannot be put back: it was already reverted, or no copy was kept.'),
      team_change_conflict: () => jt('settings.team.reason.changeConflict', 'This file changed since you opened it. Nothing was saved. Reload it to see what is there now.'),
      team_change_pending: () => jt('settings.team.reason.changePending', 'Jenny is waiting for approval to change this file. Answer that first.'),
      team_changes_unavailable: () => jt('settings.team.reason.changesUnavailable', 'The team host cannot read its saved changes right now. Try again shortly.'),
      team_changes_off: () => jt('settings.team.reason.changesOff', 'Shared changes are turned off on this team host.'),
      team_file_not_text: () => jt('settings.team.reason.fileNotText', 'Only text files up to 512 KB can be edited here.'),
      team_file_write_failed: () => jt('settings.team.reason.fileWriteFailed', 'The team host could not save the file. Try again.'),
      // Row 145 E1: the owner's command switch and a project's dependency prepare (Settings > Team > Project commands, the project page).
      team_execution_unavailable: () => jt('settings.team.reason.executionUnavailable', 'Docker is not running on the team’s host, so commands are paused. The team’s owner can start it in Settings › Team on the host PC.'),
      team_execution_off: () => jt('settings.team.reason.executionOff', 'The team’s owner has not turned on commands on the host (Settings › Team › Project commands).'),
      team_dep_prepare_off: () => jt('settings.team.reason.depPrepareOff', 'The team’s owner has not allowed downloading dependencies on the host (Settings › Team › Project commands).'),
      team_execution_busy: () => jt('settings.team.reason.executionBusy', 'A command or a dependency download is running. Try again when it has finished.'),
      team_execution_invalid: () => jt('settings.team.reason.executionInvalid', 'The team’s host did not accept that setting. Nothing was changed.'),
      team_execution_no_projects_root: () => jt('settings.team.reason.executionNoProjectsRoot', 'This team has no projects folder yet, so commands cannot be turned on.'),
      team_execution_write_failed: () => jt('settings.team.reason.executionWriteFailed', 'The team’s host could not save that setting. Nothing was changed.'),
      team_dep_busy: () => jt('settings.team.reason.depBusy', 'Another command or dependency download is running. Try again when it has finished.'),
      team_dep_no_manifests: () => jt('settings.team.reason.depNoManifests', 'This project has no package list (package-lock.json or requirements.txt) to download from.'),
      team_dep_manifest_ambiguous: () => jt('settings.team.reason.depManifestAmbiguous', 'More than one folder in this project has package files. Keep one, or move its package files to the project’s top folder.'),
      team_dep_manifest_invalid: () => jt('settings.team.reason.depManifestInvalid', 'A package list in this project could not be read safely, so nothing was downloaded.'),
      team_dep_manifests_too_large: () => jt('settings.team.reason.depManifestsTooLarge', 'This project’s package lists are too large to download from.'),
      // Row 272: project tickets, said on the ticket pages.
      team_tickets_off: () => jt('settings.team.reason.ticketsOff', 'Tickets are turned off on this host.'),
      team_tickets_unavailable: () => jt('settings.team.reason.ticketsUnavailable', 'The team’s host can’t read this project’s tickets right now. Try again in a moment.'),
      team_ticket_not_found: () => jt('settings.team.reason.ticketNotFound', 'This ticket was deleted.'),
      team_ticket_conflict: () => jt('settings.team.reason.ticketConflict', 'Someone changed this ticket just now. Here is the latest.'),
      team_ticket_limit: () => jt('settings.team.reason.ticketLimit', 'This project has 2,000 open tickets, the most it can hold.'),
      team_ticket_comment_limit: () => jt('settings.team.reason.ticketCommentLimit', 'This ticket has 200 comments, the most it can hold.'),
      team_ticket_not_author: () => jt('settings.team.reason.ticketNotAuthor', 'Only the person who wrote that comment can change it.'),
      team_ticket_assignee_invalid: () => jt('settings.team.reason.ticketAssignee', 'Only a writer or admin of this project can be given a ticket.'),
      team_ticket_source_invalid: () => jt('settings.team.reason.ticketSource', 'That message can’t be linked from a ticket.'),
      team_ticket_write_failed: () => jt('settings.team.reason.ticketWriteFailed', 'The team’s host could not save that ticket change. Try again.'),
      team_ticket_suggestion_closed: () => jt('settings.team.reason.ticketSuggestionClosed', 'That suggestion was already answered.'),
    };
  }

  return { reasons };
});
