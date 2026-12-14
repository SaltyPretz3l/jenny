'use strict';

// Tools that ask the user from inside their own execution, through the approval path the
// bridge hands them as `context.authorize`. A refusal returns to the tool, which reports it to
// the model; it never writes a terminal result that ends the call.
const MID_TOOL_CONSENT_TOOLS = new Set(['session_message', 'browser', 'computer']);
// Tools that wait on something other than the model (a build) and hold the turn's clocks while they do, through
// `context.suspendTurnClocks`. They ask nobody, so a declined card is recorded the ordinary way (row 197).
const TURN_CLOCK_TOOLS = new Set(['run_view_restart']);

/**
 * Shared timed mid-tool consent ask used by browser-use and computer-use gates.
 * A grant asked here lasts the chat at most, so `one_off_only` is always true
 * and the card never offers a saved rule.
 */
async function askMidToolConsent({ toolName, callId, toolInput, messageFields, authorize, signal, now = Date.now }) {
  if (typeof authorize !== 'function') return { allowed: false, unanswerable: true, waitedMs: 0 };
  const startedAt = now();
  let answer;
  try {
    answer = await authorize({
      tool_name: toolName,
      tool_call_id: callId,
      tool_input: toolInput,
      one_off_only: true,
      messageFields,
    }, signal);
  } catch (_error) {
    answer = null;
  }
  return { allowed: answer === true || answer?.approved === true, waitedMs: Math.max(0, now() - startedAt) };
}

module.exports = { MID_TOOL_CONSENT_TOOLS, TURN_CLOCK_TOOLS, askMidToolConsent };
