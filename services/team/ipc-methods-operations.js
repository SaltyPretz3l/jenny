'use strict';

// The host operation each `team.*` IPC method sends (split out of ipc-methods.js in row 236, slice W4.2 to keep it under its
// size cap): the team methods, the chat methods that mirror one operation, and the project methods. A method with no row is
// not sent; `null` marks a method that is local to this Jenny. The tables of the brain, changes, hub, approvals and import
// slices are passed in, as their own `tables` do for ipc-methods.js. No state.

// The one host operation each method sends: a command operation, or the raw route for leave.
const HOST_OPERATIONS = Object.freeze({
  leave: 'POST /api/v1/team/leave',
  members: 'team.members.list',
  inviteCreate: 'team.invite.create',
  inviteReveal: 'team.invite.reveal',
  inviteRevoke: 'team.invite.revoke',
  inviteList: 'team.invite.list',
  deviceInvite: 'team.device.invite',
  deviceList: 'team.device.list',
  deviceRevoke: 'team.device.revoke',
  memberAdmit: 'team.member.admit',
  memberSetRole: 'team.member.setRole',
  memberRevoke: 'team.member.revoke',
  ownerTransfer: 'team.owner.transfer',
  auditRead: 'team.audit.read',
  rename: 'team.rename',
  profileSet: 'team.member.profile',
  executionStatus: 'team.execution.status', // row 145 E1: answered by admin-answers.js
  executionSet: 'team.execution.set',
});

// The chat methods that mirror a host operation (the chat client sends them; post, edit and delete through the outbox).
function chatOperations({ BRAIN }) {
  return Object.freeze({
    chatOverview: 'team.chat.overview',
    chatHistory: 'team.chat.history',
    chatThread: 'team.chat.thread',
    chatPost: 'team.chat.post',
    chatEdit: 'team.chat.edit',
    chatDelete: 'team.chat.delete',
    chatMarkRead: 'team.chat.mark_read',
    chatSetNotify: 'team.chat.set_notify',
    chatFollow: 'team.chat.follow',
    chatSearch: 'team.chat.search',
    chatTyping: 'team.chat.typing',
    presenceSet: 'team.presence.set',
    chatReact: 'team.chat.react',
    chatPin: 'team.chat.pin',
    chatEdits: 'team.chat.edits',
    chatPins: 'team.chat.pins',
    chatDmOpen: 'team.chat.dm_open',
    chatChannelCreate: 'team.chat.channel_create',
    chatChannelUpdate: 'team.chat.channel_update',
    chatChannelArchive: 'team.chat.channel_archive',
    chatChannelDelete: 'team.chat.channel_delete',
    chatPsubCreate: 'team.chat.psub_create',
    chatPromote: 'team.chat.promote_to_conversation',
    chatAskJenny: 'team.chat.ask_jenny',
    ...BRAIN.chatOperations,
  });
}

// Slice 3-9: the host operation each project method sends (services/team/team-projects.js). Marked local: a close
// releases a lease this client holds, a control `release` sends control.release, a cancel stops a transfer (an
// upload's then discarded), and an upload or a download starts with its begin or its first manifest page.
// Row 272: the ticket methods (ipc-methods-tickets.js) are plain host calls.
function projectOperations({ IMPORT, BRAIN, CHANGES, HUB, APPROVALS, TICKETS }) {
  return Object.freeze({
    projectList: 'projects.list',
    projectCreate: 'team.project.create',
    projectRename: 'team.project.rename',
    projectDelete: 'team.project.delete',
    projectMembers: 'team.project.members.list',
    projectAddMember: 'team.project.members.add',
    projectSetMember: 'team.project.members.setRole',
    projectRemoveMember: 'team.project.members.remove',
    projectLeave: 'team.project.leave',
    projectUnjoined: 'team.project.unjoined',
    projectJoin: 'team.project.join',
    projectAudit: 'team.project.audit.read',
    projectConversations: 'sessions.list',
    projectSettingsGet: 'team.project.settings.get', // row 223 Phase 3: plain host calls (team-projects.js)
    conversationCreate: 'sessions.create',
    conversationOpen: 'sessions.snapshot',
    conversationClose: null, // local: the conversation is forgotten (row 223 C4: no lease to release)
    conversationCloseAll: null, // local: every open conversation of the team (a renderer reload)
    conversationSend: 'chat.send',
    conversationCancel: 'chat.cancel',
    conversationRename: 'sessions.rename',
    conversationDelete: 'sessions.delete',
    // Row 223 Phase 1: plain host calls on a conversation (project-conversations.js), and a staged file (the asset upload).
    conversationMessagePost: 'team.project.message.post',
    conversationMessageEdit: 'team.project.message.edit',
    conversationMessageDelete: 'team.project.message.delete',
    conversationMessageReact: 'team.project.message.react',
    conversationMessageAskJenny: 'team.project.message.ask_jenny',
    conversationTyping: 'team.project.typing',
    conversationQueueEdit: 'team.project.queue.edit',
    conversationQueueRemove: 'team.project.queue.remove',
    conversationQueueReorder: 'team.project.queue.reorder',
    conversationThreadRead: 'team.project.thread.read',
    conversationThreadPost: 'team.project.thread.post',
    conversationThreadEdit: 'team.project.thread.edit',
    conversationThreadDelete: 'team.project.thread.delete',
    conversationThreadReact: 'team.project.thread.react',
    conversationAttach: null, // local: POST /api/v1/attachments
    conversationAttachCancel: null, // local: ends an upload in flight
    conversationAnswer: 'questions.answer',
    conversationDecline: 'questions.decline',
    uploadFolder: 'team.project.upload.begin', ...IMPORT.operations, // local: walk, hash, parts, commit; row 225: the import and update methods
    uploadCancel: 'team.project.upload.discard', // local: stops the upload, then discards it
    downloadProject: 'team.project.download.manifest', // local: manifest pages, parts, writes
    downloadCancel: null, // local: stops the download, removes its partial file
    projectRules: 'team.project.rules.list',
    projectRuleAdd: 'team.project.rules.add',
    projectRuleRemove: 'team.project.rules.remove',
    projectRuleAnswer: 'team.project.rules.answer',
    conversationPreferences: 'sessions.preferences', // row 172
    projectFiles: 'team.project.files.list', // row 175 wave 5
    projectFileRead: 'team.project.files.read',
    projectRegenerate: 'team.project.regenerate', // row 175 item 6, F13, F18: plain host calls (team-projects.js)
    projectEditResend: 'team.project.edit_resend',
    projectBranch: 'team.project.branch',
    ...BRAIN.operations,
    ...CHANGES.operations,
    ...HUB.operations,
    ...APPROVALS.operations,
    ...TICKETS.operations,
  });
}

module.exports = { HOST_OPERATIONS, chatOperations, projectOperations };
