'use strict';

// Row 272 on the desktop client: team project tickets. Seventeen methods, each one host operation, checked in main
// before anything is sent (bounds in code points, as the host counts them):
//   ticketsList { project_id, group, who?, label?, find?, cursor? }
//   ticketGet / ticketSeen / ticketRestore / ticketWork { project_id, number }
//   ticketActivity { project_id, number, before }        ticketFollow { project_id, number, on }
//   ticketComment { project_id, number, text }           ticketCommentEdit { project_id, number, seq, text }
//   ticketCommentDelete { project_id, number, seq }
//   ticketCreate { project_id, title, text, assignee?, label?, due?, source? }
//   ticketUpdate { project_id, number, expected_rev, ... } (at least one of title, text, state, assignee, label, due)
//   ticketDelete { project_id, number, expected_rev }    ticketsTrash { project_id }
//   ticketsMine {}                                       ticketSources { channel_id } or { session_id }, exactly one
//   ticketSuggestion { project_id, id, decision, title?, text?, assignee? } (the last three with `accept` only)
// The value rules are shared with the answer checks (ticket-answers.js), so what this client may send it may read
// back. The host decides who may do what.

const { LIMITS } = require('../../server/team/collab-contract');
const { isCollabId } = require('../../server/team/collab-schemas');
const { isId, isSessionId } = require('../../server/team/ids');
const { STATES, isDay: isDate, isNumber, isState } = require('../../server/team/tickets/ticket-schema');
const { isSourceRef } = require('./ipc-methods-brain'); // a ticket's source is a decision's source_ref

const { TICKET_TITLE_MAX_CHARS: TITLE_MAX, TICKET_TEXT_MAX_CHARS: TEXT_MAX, TICKET_COMMENT_MAX_CHARS: COMMENT_MAX, TICKET_LABEL_MAX_CHARS: LABEL_MAX } = LIMITS;
const CURSOR = /^[A-Za-z0-9_-]{1,200}$/u;
const OTHER_CONTROL = /(?![\t\n\r])\p{Cc}/u;
const LINE_CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;

const wellFormed = (value) => typeof value.isWellFormed !== 'function' || value.isWellFormed();
// Code points, never spreading a string past twice its bound.
const within = (value, max) => value.length <= max * 2 && [...value].length <= max;
// A title, a label or a search: one line. A ticket's text or a comment keeps tab, line feed and carriage return.
const lineText = (max) => (value) => typeof value === 'string' && value.length > 0 && wellFormed(value) && !LINE_CONTROL.test(value)
  && within(value, max);
const blockText = (max) => (value) => typeof value === 'string' && wellFormed(value) && !OTHER_CONTROL.test(value) && within(value, max);
// A title, a label and a comment are not blank, as the host refuses one that is.
const notBlank = (test) => (value) => test(value) && value.trim().length > 0;
const isTitle = notBlank(lineText(TITLE_MAX));
const isText = blockText(TEXT_MAX);
const isComment = notBlank(blockText(COMMENT_MAX));
const isLabel = notBlank(lineText(LABEL_MAX));
const isSuggestionId = (value) => isCollabId('sug_', value);
const orNull = (test) => (value) => value === null || test(value);
const isAssignee = orNull((value) => isId('member', value));
const DRAFT_EDITS = Object.freeze(['title', 'text', 'assignee']);
const UPDATES = Object.freeze(['title', 'text', 'state', 'assignee', 'label', 'due']);

/** The IPC tables, over the shared field groups of ipc-methods.js and its count checks. */
function ticketTables({ TEAM, PROJECT, COUNT, POSITIVE, isChannelId }) {
  const ticket = { ...PROJECT, number: isNumber };
  return {
    methods: {
      ticketsList: { fields: { ...PROJECT, group: (value) => ['open', 'done', 'wont'].includes(value),
        who: (value) => value === 'none' || isId('member', value), label: isLabel, find: lineText(TITLE_MAX),
        cursor: (value) => typeof value === 'string' && CURSOR.test(value) }, optional: ['who', 'label', 'find', 'cursor'] },
      ticketGet: { fields: { ...ticket } },
      ticketActivity: { fields: { ...ticket, before: POSITIVE } },
      ticketSeen: { fields: { ...ticket } },
      ticketFollow: { fields: { ...ticket, on: (value) => typeof value === 'boolean' } },
      ticketComment: { fields: { ...ticket, text: isComment } },
      ticketCommentEdit: { fields: { ...ticket, seq: POSITIVE, text: isComment } },
      ticketCommentDelete: { fields: { ...ticket, seq: POSITIVE } },
      ticketCreate: { fields: { ...PROJECT, title: isTitle, text: isText, assignee: isAssignee, label: orNull(isLabel), due: orNull(isDate),
        source: (value) => value !== null && isSourceRef(value) }, optional: ['assignee', 'label', 'due', 'source'] },
      ticketUpdate: { fields: { ...ticket, expected_rev: COUNT, title: isTitle, text: isText, state: isState, assignee: isAssignee,
        label: orNull(isLabel), due: orNull(isDate) }, optional: UPDATES,
      refine: (value) => UPDATES.some((key) => Object.hasOwn(value, key)) },
      ticketDelete: { fields: { ...ticket, expected_rev: COUNT } },
      ticketRestore: { fields: { ...ticket } },
      ticketsTrash: { fields: { ...PROJECT } },
      ticketsMine: { fields: { ...TEAM } },
      ticketWork: { fields: { ...ticket } },
      ticketSources: { fields: { ...TEAM, channel_id: isChannelId, session_id: isSessionId }, optional: ['channel_id', 'session_id'],
        exclusive: [['channel_id', 'session_id']], refine: (value) => value.channel_id !== undefined || value.session_id !== undefined },
      ticketSuggestion: { fields: { ...PROJECT, id: isSuggestionId, decision: (value) => value === 'accept' || value === 'dismiss',
        title: isTitle, text: isText, assignee: isAssignee }, optional: DRAFT_EDITS,
      refine: (value) => value.decision === 'accept' || DRAFT_EDITS.every((key) => !Object.hasOwn(value, key)) },
    },
    operations: Object.freeze({
      ticketsList: 'team.project.tickets.list',
      ticketGet: 'team.project.tickets.get',
      ticketActivity: 'team.project.tickets.activity',
      ticketSeen: 'team.project.tickets.seen',
      ticketFollow: 'team.project.tickets.follow',
      ticketComment: 'team.project.tickets.comment',
      ticketCommentEdit: 'team.project.tickets.comment_edit',
      ticketCommentDelete: 'team.project.tickets.comment_delete',
      ticketCreate: 'team.project.tickets.create',
      ticketUpdate: 'team.project.tickets.update',
      ticketDelete: 'team.project.tickets.delete',
      ticketRestore: 'team.project.tickets.restore',
      ticketsTrash: 'team.project.tickets.trash',
      ticketsMine: 'team.tickets.mine',
      ticketWork: 'team.project.tickets.work',
      ticketSources: 'team.tickets.sources',
      ticketSuggestion: 'team.project.tickets.suggestion',
    }),
  };
}

module.exports = {
  COMMENT_MAX, STATES, ticketTables,
  isDate, isLabel, isNumber, isSuggestionId, isText, isTitle,
};
