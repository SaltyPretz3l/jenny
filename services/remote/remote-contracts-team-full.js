'use strict';

// The closed params schemas of running a team from a phone with Full control (row 277, Wave 5, G22 and G23): members and
// invites, projects and their chats, the "always allowed" rules, tickets, boards and files in a post. Joined in
// remote-contracts.js. The host's own roles still decide each one.
const { REMOTE_LIMITS, KIB } = require('./remote-limits');
const { ASSET_ID, ON, REVISION, text, closed, all } = require('./remote-contract-parts');
const { BOARD, BOARD_NAME, PICTURE, DAY, boardChange, boardDecide } = require('./remote-contracts-home');
const {
  TEAM_ID, MEMBER_ID, PROJECT_ID, SESSION_ID, CHANNEL_ID, MESSAGE_ID, CURSOR_ID, SEQ,
} = require('./remote-contracts-team');

const IN_TEAM = { team_id: TEAM_ID };
const IN_PROJECT = { team_id: TEAM_ID, project_id: PROJECT_ID };
const CHAT = { ...IN_PROJECT, session_id: SESSION_ID };
const INVITE_ID = { type: 'string', pattern: '^invite_[A-Za-z0-9_-]{1,64}$' };
const LINE = (max) => ({ type: 'string', minLength: 1, maxLength: max, pattern: '^[^\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]+$' });
const NAME = LINE(80);
const TEAM_ROLE = { type: 'string', enum: ['member', 'read_only'] };
const PROJECT_ROLE = { type: 'string', enum: ['admin', 'writer', 'reader', 'none'] };
const RULE_TOOL = { type: 'string', enum: ['edit_file', 'write_file'] };
const FOLDER = { anyOf: [{ type: 'null' }, LINE(255)] };
const TICKET = { ...IN_PROJECT, number: SEQ };
const orNull = (schema) => ({ anyOf: [{ type: 'null' }, schema] });
const TICKET_FIELDS = { title: LINE(240), text: text(16000, 0), assignee: orNull(MEMBER_ID), label: orNull(LINE(48)), due: orNull(DAY) };
const IN_BOARD = { ...IN_PROJECT, board_id: BOARD };

const TEAM_FULL_OPERATION_SCHEMAS = Object.freeze({
  'team.members.list': all(IN_TEAM),
  'team.member.admit': all({ ...IN_TEAM, member_id: MEMBER_ID }),
  'team.member.set_role': all({ ...IN_TEAM, member_id: MEMBER_ID, role: TEAM_ROLE }),
  'team.member.remove': all({ ...IN_TEAM, member_id: MEMBER_ID }),
  // Making an invite stays on the PC: the invite is a key, shown once to whoever made it.
  'team.invite.cancel': all({ ...IN_TEAM, invite_id: INVITE_ID }),

  'team.project.create': all({ ...IN_TEAM, name: NAME }),
  'team.project.rename': all({ ...IN_PROJECT, name: NAME }),
  'team.project.delete': all(IN_PROJECT),
  'team.project.members': all(IN_PROJECT),
  'team.project.member_set': all({ ...IN_PROJECT, member_id: MEMBER_ID, role: PROJECT_ROLE }),
  'team.project.conversation.create': all({ ...IN_PROJECT, title: NAME }),
  'team.project.conversation.rename': all({ ...CHAT, title: NAME }),
  'team.project.conversation.delete': all(CHAT),
  'team.project.message.react': all({ ...CHAT, message_id: CURSOR_ID, emoji: text(32), on: ON }),

  'team.project.rules.list': all(IN_PROJECT),
  'team.project.rules.add': all({ ...IN_PROJECT, tool: RULE_TOOL, folder: FOLDER }),
  'team.project.rules.remove': all({ ...IN_PROJECT, rule: SEQ }),
  'team.project.rules.answer': closed({ ...IN_PROJECT, request: SEQ, allow: ON, reason: LINE(200) }, ['team_id', 'project_id', 'request', 'allow']),

  'team.tickets.mine': all(IN_TEAM),
  'team.tickets.list': closed({
    ...IN_PROJECT, group: { type: 'string', enum: ['open', 'done', 'wont'] }, find: LINE(120),
    cursor: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,200}$' },
  }, ['team_id', 'project_id', 'group']),
  'team.ticket.get': all(TICKET),
  'team.ticket.create': closed({ ...IN_PROJECT, ...TICKET_FIELDS }, ['team_id', 'project_id', 'title', 'text']),
  'team.ticket.update': closed({
    ...TICKET, revision: REVISION, ...TICKET_FIELDS, state: { type: 'string', enum: ['todo', 'doing', 'review', 'done', 'wont'] },
  }, ['team_id', 'project_id', 'number', 'revision']),
  'team.ticket.comment': all({ ...TICKET, text: text(8000) }),
  'team.ticket.follow': all({ ...TICKET, on: ON }),
  'team.ticket.delete': all({ ...TICKET, revision: REVISION }),
  'team.ticket.restore': all(TICKET),
  'team.ticket.decide': all({ ...IN_PROJECT, suggestion_id: { type: 'string', pattern: '^sug_[A-Za-z0-9_-]{1,64}$' }, accept: ON }),

  'team.boards.list': all(IN_PROJECT),
  'team.board.get': all(IN_BOARD),
  'team.board.create': all({ ...IN_PROJECT, name: BOARD_NAME }),
  'team.board.rename': all({ ...IN_BOARD, name: BOARD_NAME }),
  'team.board.delete': all(IN_BOARD),
  'team.board.restore': all(IN_BOARD),
  'team.board.change': boardChange(IN_BOARD),
  'team.board.decide': boardDecide(IN_BOARD),
  'team.board.picture': all({ ...IN_BOARD, picture: PICTURE }),

  'team.channel.send_files': closed({
    ...IN_TEAM, channel_id: CHANNEL_ID, text: text(16000), thread_root_id: MESSAGE_ID,
    asset_ids: { type: 'array', items: ASSET_ID, minItems: 1, maxItems: REMOTE_LIMITS.ATTACHMENTS_PER_SEND, uniqueItems: true },
  }, ['team_id', 'channel_id', 'text', 'asset_ids']),
  'team.channel.file': all({ ...IN_TEAM, channel_id: CHANNEL_ID, file_id: { type: 'string', pattern: '^att_[0-9A-HJKMNP-TV-Z]{26}$' }, name: text(255) }),
});

const TEAM_FULL_BYTE_BOUNDS = Object.freeze({
  'team.ticket.create': [['text', 32 * KIB]],
  'team.ticket.update': [['text', 32 * KIB]],
  'team.ticket.comment': [['text', 16 * KIB]],
  'team.channel.send_files': [['text', 64 * KIB]],
});

module.exports = { TEAM_FULL_OPERATION_SCHEMAS, TEAM_FULL_BYTE_BOUNDS };
