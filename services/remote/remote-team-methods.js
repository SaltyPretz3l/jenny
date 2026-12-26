'use strict';

// The two closed lists of Desktop team service methods Remote Control may call, and what a refusal of the second one
// says to a phone. ALLOWED_TEAM_METHODS is the conversation subset every paired phone has (row 229);
// FULL_TEAM_METHODS is what a phone with Full control adds within the owner's own role (row 277, G22 and G23). In
// neither: making an invite and anything else that answers a code or a key, the host's own switches, export, restore or deleting a team.
const { remoteError } = require('./remote-errors');
const { boardRefusal } = require('./remote-board-parts');
const { isRecord, mapFailure } = require('./remote-team-projection');

function frozenSet(name, values) {
  const methods = new Set(values);
  for (const change of ['add', 'delete', 'clear']) {
    Object.defineProperty(methods, change, { value() { throw new TypeError(`${name} is frozen`); } });
  }
  return Object.freeze(methods);
}

const ALLOWED_TEAM_METHODS = frozenSet('ALLOWED_TEAM_METHODS', [
  'status', 'chatOverview', 'chatHistory', 'chatThread', 'chatPost', 'chatReact', 'chatDmOpen', 'projectList',
  'projectConversations', 'conversationOpen', 'conversationClose', 'conversationMessagePost', 'conversationSend',
  'conversationQueueRemove', 'conversationThreadRead', 'conversationThreadPost', 'conversationDecide',
]);

const FULL_TEAM_METHODS = frozenSet('FULL_TEAM_METHODS', [
  'members', 'memberAdmit', 'memberSetRole', 'memberRevoke', 'inviteRevoke', 'inviteList',
  'projectCreate', 'projectRename', 'projectDelete', 'projectMembers', 'projectAddMember', 'projectSetMember', 'projectRemoveMember',
  'conversationCreate', 'conversationRename', 'conversationDelete', 'conversationMessageReact',
  'projectRules', 'projectRuleAdd', 'projectRuleRemove', 'projectRuleAnswer',
  'ticketsMine', 'ticketsList', 'ticketGet', 'ticketSeen', 'ticketFollow', 'ticketComment', 'ticketCreate', 'ticketUpdate',
  'ticketDelete', 'ticketRestore', 'ticketSuggestion',
  'boardList', 'boardCreate', 'boardRename', 'boardDelete', 'boardRestore', 'boardOpen', 'boardApply',
  'boardProposals', 'boardProposalAccept', 'boardProposalReject', 'boardAssetRead',
  'chatUpload', 'chatPost', 'chatAttachmentImage', 'chatAttachmentText',
]);

const CHANGED = new Set(['team_ticket_conflict', 'team_ticket_suggestion_closed', 'team_board_proposal_closed', 'team_rule_request_answered']);
const GONE = new Set([
  'team_board_not_found', 'team_board_closed', 'team_board_proposal_not_found', 'team_board_asset_not_found', 'team_ticket_not_found',
  'team_rule_not_found', 'team_rule_request_not_found', 'team_member_unavailable',
]);
// Said to the phone by their own word, so it can say what to do about them.
const SAID = new Set([
  'team_member_limit', 'team_last_owner', 'team_project_last_admin', 'team_project_limit', 'team_project_exists',
  'team_project_busy', 'team_project_role_capped', 'team_conversation_limit', 'team_rules_full', 'team_rule_exists', 'team_rule_limit',
  'team_rule_folder_invalid', 'team_ticket_limit', 'team_ticket_comment_limit', 'team_tickets_off', 'team_board_read_only', 'team_board_limit',
  'team_board_storage_limit', 'team_board_proposal_additions_first', 'team_board_note_locked', 'team_reactions_full',
  'team_chat_archived', 'team_attachment_not_image', 'team_attachment_not_text', 'team_upload_limit', 'team_chat_storage_limit',
]);

function mapFullFailure(answer) {
  const reason = isRecord(answer?.error) && typeof answer.error.reason === 'string' ? answer.error.reason : '';
  if (reason === 'team_board_refused') return boardRefusal(isRecord(answer.board) ? answer.board.reason : '');
  if (CHANGED.has(reason)) return remoteError('stale_approval', reason.slice('team_'.length));
  if (GONE.has(reason)) return remoteError('not_found');
  if (SAID.has(reason)) return remoteError('invalid_request', reason.slice('team_'.length));
  return mapFailure(answer?.error);
}

module.exports = { ALLOWED_TEAM_METHODS, FULL_TEAM_METHODS, mapFullFailure };
