'use strict';
const { createHash } = require('node:crypto');
const { stableJson } = require('./contracts');
const { normalizeCompletedEffects } = require('./continuation-contracts');
const { MAX_CONTINUATION_EVENTS_BYTES, MAX_CONTINUATION_TURN_EVENTS } = require('./continuation-events');
function fail() { throw new Error('runtime_continuation_effects_unproven'); }
function completedEffectRefs(events) {
  if (!Array.isArray(events) || events.length > MAX_CONTINUATION_TURN_EVENTS) fail();
  const refs = events.filter(event => event.kind === 'tool_result').map(event => {
    const payload = event.payload;
    if (typeof payload?.tool_output_summary !== 'string' || typeof payload.success !== 'boolean'
      || Object.hasOwn(payload.metadata || {}, 'workspace_change_set') || payload.trusted_attachment_refs?.length) fail();
    return { call_id: event.tool_call_id, tool_id: payload.tool_name, success: payload.success,
      result_sha256: createHash('sha256').update(payload.tool_output_summary).digest('hex') };
  });
  return normalizeCompletedEffects(refs);
}
function assertCompletedEffects(events, refs) {
  if (Buffer.byteLength(stableJson(events)) > MAX_CONTINUATION_EVENTS_BYTES
    || stableJson(completedEffectRefs(events)) !== stableJson(normalizeCompletedEffects(refs))) fail();
}
module.exports = { completedEffectRefs, assertCompletedEffects };
