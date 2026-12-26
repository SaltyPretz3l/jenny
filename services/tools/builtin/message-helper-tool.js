'use strict';

// Row 257 Wave 6: the one messaging tool a helper has. It lists the other helpers of its run and sends one of them a
// short note. It changes nothing but Jenny's own mail, so a helper that only reads may use it; every other chat stays
// out of reach, because the messaging service proves the pair again at prepare, accept and delivery.

const { TOOL_ERROR_CODES } = require('../../backend/error-codes');
const { MAX_PEER_MESSAGE_BYTES, PEER_MESSAGE_TOOL } = require('../../session-runtime/helper-peers');
const { isPlainObject } = require('../../value-utils');
const { checkLiveCall } = require('./propose-tool-support');
const { manifestSchema } = require('./tool-result');

const WORDS = Object.freeze({
  invalid_request: 'Use {"action":"list"}, or {"action":"send","to":"<session_id from list>","message":"..."}.',
  recipient_ineligible: 'That is not a helper of this run that is still working. Call list for the ones you can reach.',
  body_too_long: `A message is at most ${MAX_PEER_MESSAGE_BYTES} bytes. Send the one fact the other helper needs.`,
  turn_send_limit: 'You have sent all the messages one helper may send. Put the rest in your answer.',
  stale_operation: 'This run is no longer live.',
});
const refusal = (reason) => ({ content: WORDS[reason] || 'Messages between helpers are unavailable. Put it in your answer instead.',
  summary: 'Message not sent', isError: true, errorCode: TOOL_ERROR_CODES.EXECUTION_FAILED });
const answer = (value, summary) => ({ content: JSON.stringify(value), summary, isError: false });

function validInput(input) {
  if (!isPlainObject(input)) return false;
  const keys = Object.keys(input);
  if (input.action === 'list') return keys.every((key) => ['action', 'to', 'message'].includes(key)); // models fill the others in too
  return input.action === 'send' && keys.length === 3 && ['to', 'message'].every((key) => typeof input[key] === 'string' && input[key].trim());
}

module.exports = {
  name: PEER_MESSAGE_TOOL, ...manifestSchema(PEER_MESSAGE_TOOL), category: 'builtin', workspaceRequired: false,
  readOnly: true, sideEffecting: false,
  summarize: (input) => (input?.action === 'send' ? 'Message to another helper' : 'Other helpers of this run'),
  async execute(input, context = {}) {
    if (!validInput(input)) return refusal('invalid_request');
    const live = checkLiveCall(context);
    const messages = context.backendService?.chatMessages;
    if (!live.ok || !context.callId || !messages) return refusal(live.ok ? 'unavailable' : 'stale_operation');
    const source = { sourceSessionId: live.sessionId, sourceIncarnation: live.incarnation };
    try {
      if (input.action === 'list') {
        const listed = await messages.listPeerTargets(source);
        return listed.ok ? answer({ helpers: listed.targets.map(({ session_id, title }) => ({ session_id, title })) }, 'Other helpers of this run')
          : refusal(listed.reason);
      }
      const prepared = await messages.agentPrepare({ ...source, turnId: live.turnId, toolCallId: context.callId,
        destinationSessionId: input.to, body: input.message, peer: true });
      if (!prepared.ok) return refusal(prepared.reason);
      const sent = await messages.agentSend({ sourceSessionId: live.sessionId, operationId: prepared.operation_id,
        authorization: { kind: 'helper_peer' } });
      if (!sent.ok) return refusal(sent.reason);
      return answer({ sent: true, to: prepared.destination.title }, `Message to ${prepared.destination.title || 'another helper'}`);
    } catch (_error) { return refusal('unavailable'); }
  },
};
