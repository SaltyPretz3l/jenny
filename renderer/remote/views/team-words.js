'use strict';

const readOnlyText = (jt) => jt('remote.pwa.team.readOnlyRefusal', 'You can read here, not write.');

// The words for what a team refuses on the screens of Full control (services/remote/remote-team-methods.js). A screen made
// with createRunScreen gives them as its `wordsOf`; a refusal without a word of its own falls to the shared ones.
const teamWords = (jt) => ({
  team_read_only: () => readOnlyText(jt),
  team_refused: () => jt('remote.pwa.team.refused', 'The team did not allow that.'),
  member_limit: () => jt('remote.pwa.teamwork.memberLimit', 'The team is full.'),
  last_owner: () => jt('remote.pwa.teamwork.lastOwner', 'The team needs its owner.'),
  project_last_admin: () => jt('remote.pwa.teamwork.lastAdmin', 'The project needs at least one admin.'),
  project_limit: () => jt('remote.pwa.teamwork.projectLimit', 'The team cannot hold more projects.'),
  project_exists: () => jt('remote.pwa.teamwork.projectExists', 'There is already a project with that name.'),
  project_busy: () => jt('remote.pwa.teamwork.projectBusy', 'Jenny is working in this project. Try again when she is done.'),
  project_role_capped: () => jt('remote.pwa.teamwork.roleCapped', 'This person can only read in this team, so also here.'),
  conversation_limit: () => jt('remote.pwa.teamwork.chatLimit', 'This project cannot hold more chats.'),
  rules_full: () => jt('remote.pwa.teamwork.rulesFull', 'This project cannot hold more of these.'),
  rule_exists: () => jt('remote.pwa.teamwork.ruleExists', 'That is allowed already.'),
  rule_limit: () => jt('remote.pwa.teamwork.rulesFull', 'This project cannot hold more of these.'),
  rule_folder_invalid: () => jt('remote.pwa.teamwork.badFolder', 'That is not a folder of the project.'),
  ticket_limit: () => jt('remote.pwa.teamwork.ticketLimit', 'This project cannot hold more tickets.'),
  ticket_comment_limit: () => jt('remote.pwa.teamwork.commentLimit', 'This ticket cannot hold more comments.'),
  tickets_off: () => jt('remote.pwa.teamwork.ticketsOff', 'Tickets are off in this project.'),
  reactions_full: () => jt('remote.pwa.teamwork.reactionsFull', 'This message cannot hold more reactions.'),
  chat_archived: () => jt('remote.pwa.teamwork.archived', 'This channel is archived.'),
  chat_storage_limit: () => jt('remote.pwa.teamwork.storage', 'The team has no room left for files.'),
  upload_limit: () => jt('remote.pwa.teamwork.storage', 'The team has no room left for files.'),
  ...boardWords(jt),
});

// The owner's boards and a team's refuse with the same words.
const boardWords = (jt) => ({
  boards_off: () => jt('remote.pwa.board.off', 'Boards are turned off on your PC.'),
  board_limit: () => jt('remote.pwa.board.limit', 'This board cannot hold more.'),
  board_storage_limit: () => jt('remote.pwa.board.limit', 'This board cannot hold more.'),
  board_read_only: () => jt('remote.pwa.board.readOnly', 'This board can only be read here. Open it on your PC.'),
  board_note_locked: () => jt('remote.pwa.board.locked', 'Someone else is editing this note.'),
  board_proposal_additions_first: () => jt('remote.pwa.board.additionsFirst', 'Accept what it adds first.'),
  board_refused: () => jt('remote.pwa.board.refused', 'That does not fit on this board.'),
  nothing_to_undo: () => jt('remote.pwa.board.nothingToUndo', 'There is nothing to undo.'),
  card_kind: () => jt('remote.pwa.board.onlyNotes', 'Only notes can be edited here.'),
});

module.exports = { teamWords, boardWords, readOnlyText };
