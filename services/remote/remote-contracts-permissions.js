'use strict';

// The closed params schemas of what a phone with Full control may do to permissions (row 277, Wave 1): read a long card
// whole, arm and end Full Auto, and look at the page or program Jenny is using. Joined in remote-contracts.js.
const {
  ID, REF, DIGEST, DECISION_REVISION, ON, closed, all,
} = require('./remote-contract-parts');

const PART = Object.freeze({ type: 'integer', minimum: 0, maximum: 4095 });

const PERMISSION_OPERATION_SCHEMAS = Object.freeze({
  'approval.text': all({
    session_id: ID, stream_id: ID, approval_id: REF, call_id: ID, decision_revision: DECISION_REVISION, input_digest: DIGEST, part: PART,
  }),
  'parked.text': all({ parked_id: ID, call_id: ID, input_digest: DIGEST, part: PART }),
  'full_auto.arm': all({ session_id: ID }),
  'full_auto.disarm': all({ session_id: ID }),
  // `seen` is the tag of the picture on screen: the same picture is not sent again.
  'pc.picture': closed({ session_id: ID, seen: { type: 'string', pattern: '^[a-f0-9]{0,40}$' } }, ['session_id']),
});

// The two tools that drive this PC, switched for one chat.
const PC_TOOL_SWITCHES = Object.freeze(closed({ computer: ON, browser: ON }, [], { minProperties: 1 }));

module.exports = { PERMISSION_OPERATION_SCHEMAS, PC_TOOL_SWITCHES };
