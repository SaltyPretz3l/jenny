'use strict';

// Row 272, "Work on this": `team.project.tickets.work` { project_id, number } makes a Project Chat named after a ticket and links it to
// the ticket. Built by the router beside the thread promotion (channel-promote.js), because the chat is made through the router's own
// create (its cap and its one-at-a-time rule), inside one receipt: an exact retry answers the same chat.
//
// - Who: the router has run the one authorization function on row `session.create` for `project_id`; the ticket's own row,
//   `project.tickets`, is asked here before the chat is made and again before the link is written.
// - What: the ticket gains the chat's id, goes from To do to Doing (any other state stays) and to the caller when nobody has it. The
//   conversation stores nothing about the ticket.
// - A chat that was made and could not be linked stays: the answer says `linked: false`.

const { hostFailure } = require('../../api-contract');

const OPERATION = 'team.project.tickets.work';
const ACTION = 'project.tickets';

/** tickets: ticket-commands.js `work` ({ check, link, complete }). newSession, authorize, runReceipt: the router's own. */
function createTicketWork({ tickets, newSession, authorize, runReceipt }) {
  async function work(command, context) {
    const { project_id: projectId, number } = command.params;
    const memberId = context.actor?.member_id;
    const forbidden = () => hostFailure('forbidden', 'role_forbidden', command.request_id);
    if (typeof memberId !== 'string' || !memberId) return forbidden();
    const denial = () => {
      const verdict = authorize({ device_id: context.deviceId }, ACTION, { kind: 'project', id: projectId }, command.request_id);
      return verdict?.ok === true ? null : (verdict?.ok === false ? verdict : forbidden());
    };
    const actor = { member_id: memberId, device_id: context.deviceId };
    const found = await tickets.check({ projectId, number, denial });
    if (!found.ok) return found;
    const made = await newSession(command, context, { title: found.title, projectId });
    if (made?.ok !== true) return made;
    const sessionId = made.session.session_id;
    const linked = await tickets.link({ projectId, number, sessionId, actor, denial });
    return { ok: true, session_id: sessionId, linked: linked.ok, number };
  }

  return Object.freeze({
    handles: (operation) => operation === OPERATION,
    dispatch: async (command, context) => tickets.complete(await runReceipt(command, context, () => work(command, context)),
      { projectId: command.params.project_id, memberId: context.actor?.member_id }),
  });
}

module.exports = { createTicketWork };
