'use strict';

const { hostFailure } = require('../api-contract');

/**
 * The one conversation gate of a team host's project-conversation operations (row 223 Phase 2 repays Phase 1's three
 * copies: conversation-messages.js, shared-turn-queue.js, command-router-redo.js; conversation-threads.js is the
 * fourth user). Every such operation names its project (`project_id`) and its conversation (`session_id`) in the
 * params. The gate runs the router's identity check again (the one authorization function, as of now), then asks
 * that the conversation is in the named project; with `envelope` (every operation whose command envelope must name
 * the conversation, all but the redo ones) the params' `session_id` must also equal the envelope's. A conversation
 * that fails either reads as not existing (`team_not_found`), never as forbidden by role.
 *
 * Answers null when the caller may go on, else the failure to answer.
 */
function createConversationGate({ identity, backend, approvals = null }) {
  if (typeof identity !== 'function') throw new TypeError('createConversationGate requires identity().');

  // The conversation's project: the approvals' reading first (General reads null), else the session index. Null when
  // neither knows it or a lookup throws, so the gate fails closed.
  const projectOf = (sessionId) => {
    try {
      return approvals?.projectOf?.(sessionId) ?? backend?.sessionStore?.peekSessionSummary?.(sessionId)?.project_id ?? null;
    } catch {
      return null;
    }
  };

  function gate(command, context, { envelope = true } = {}) {
    const refused = identity(command, context);
    if (refused) return refused;
    const { session_id: sessionId, project_id: projectId } = command.params;
    if (envelope && sessionId !== command.session_id) return hostFailure('forbidden', 'team_not_found', command.request_id);
    return typeof projectId === 'string' && projectOf(sessionId) === projectId ? null
      : hostFailure('forbidden', 'team_not_found', command.request_id);
  }

  return Object.freeze({ gate, projectOf });
}

module.exports = { createConversationGate };
