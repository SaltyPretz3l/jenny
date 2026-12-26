'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildDecisionPrefix } = require('../services/backend/runtime-decision-prefix');

const redactedInput = { path: '[redacted:path]\\src\\a.js' };
const modelInputJson = '{"path":"src\\\\a.js"}';

function decisionEvent() {
  return { event_id: 'stream:canonical:1', turn_id: 'turn', kind: 'tool_result', tool_call_id: 'call_1',
    payload: { canonical_seq: 1, tool_name: 'read_file', tool_input: redactedInput,
      tool_output_summary: 'file contents', success: true, metadata: {} } };
}

test('decision prefix replays workspace-relative model tool arguments', () => {
  const messages = buildDecisionPrefix([decisionEvent()], [{ call_id: 'call_1' }], [
    { role: 'assistant', tool_call: { call_id: 'call_1', tool_name: 'read_file',
      input: redactedInput, model_input_json: modelInputJson } },
  ]);

  const argumentsJson = messages[0].tool_calls[0].function.arguments;
  assert.equal(argumentsJson, modelInputJson);
  assert.equal(argumentsJson.includes('[redacted:path]'), false);
});

test('decision prefix preserves canonical event input fallback for old or unmatched rows', () => {
  const expected = JSON.stringify(redactedInput);
  for (const rows of [[], [
    { role: 'assistant', tool_call: { call_id: 'call_1', tool_name: 'read_file', input: redactedInput } },
  ], [
    { role: 'assistant', tool_call: { call_id: 'other_call', tool_name: 'read_file',
      input: redactedInput, model_input_json: modelInputJson } },
  ]]) {
    const messages = buildDecisionPrefix([decisionEvent()], [{ call_id: 'call_1' }], rows);
    assert.equal(messages[0].tool_calls[0].function.arguments, expected);
  }
});
