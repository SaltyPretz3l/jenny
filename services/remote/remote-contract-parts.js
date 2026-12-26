'use strict';

// The ids and shapes the closed schemas of Remote Control share, so a command cannot be stricter or looser about an id
// than its neighbour (remote-contracts.js and the tables it joins).
const { REMOTE_LIMITS } = require('./remote-limits');

// Desktop ids: a session, stream, call, project or work id.
const ID = Object.freeze({ type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$' });
// A live approval or question key is built from a session, a stream and a call id.
const REF = Object.freeze({ type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,511}$' });
// Minted per waiting approval by server/decision-adapter.js; a different value means the card changed.
const DECISION_REVISION = Object.freeze({ type: 'string', pattern: '^dec_[A-Za-z0-9_-]{16,64}$' });
const DIGEST = Object.freeze({ type: 'string', pattern: '^[a-f0-9]{64}$' });
const ASSET_ID = Object.freeze({ type: 'string', pattern: '^rasset_[A-Za-z0-9]{16,40}$' });
const REVISION = Object.freeze({ type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const LIMIT = Object.freeze({ type: 'integer', minimum: 1, maximum: REMOTE_LIMITS.LIST_LIMIT_MAX });
// The tool families that drive this PC (remote-policy.js says who may use them).
const PHONE_OFF_FAMILIES = Object.freeze(['computer_use', 'browser_use']);
const ON = Object.freeze({ type: 'boolean' });

// maxLength counts UTF-16 units; the byte bound is checked after the schema.
function text(maxBytes, minLength = 1) {
  return { type: 'string', minLength, maxLength: maxBytes };
}

function closed(properties, required = [], extra = {}) {
  return { type: 'object', additionalProperties: false, properties, required, ...extra };
}

// A closed object whose every field must be there.
const all = (properties) => closed(properties, Object.keys(properties));

module.exports = {
  ID, REF, DECISION_REVISION, DIGEST, ASSET_ID, REVISION, LIMIT, ON, PHONE_OFF_FAMILIES, text, closed, all,
};
