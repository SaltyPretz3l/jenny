'use strict';

// The closed params schemas of Full control's own commands (row 277): its state, the passkey set-up the owner
// opened on the PC, and the check. Joined to the closed table in remote-contracts.js; who may send each one is
// declared in remote-authority.js.
const { ALGORITHMS } = require('./remote-passkey');

function b64url(maxLength) {
  return { type: 'string', pattern: '^[A-Za-z0-9_-]+$', minLength: 1, maxLength };
}

function closed(properties, required = []) {
  return { type: 'object', additionalProperties: false, properties, required };
}

// A credential id is at most 1023 bytes; the other fields are far below their caps for real passkeys.
const CREDENTIAL_ID = b64url(1364);
const CLIENT_DATA = b64url(4096);
const AUTHENTICATOR_DATA = b64url(4096);

const FULL_CONTROL_OPERATION_SCHEMAS = Object.freeze({
  'full.status': closed({}),
  'full.enroll_options': closed({}),
  'full.enroll': closed(
    {
      credential_id: CREDENTIAL_ID,
      client_data: CLIENT_DATA,
      authenticator_data: AUTHENTICATOR_DATA,
      public_key: b64url(1024),
      algorithm: { enum: [...ALGORITHMS] },
    },
    ['credential_id', 'client_data', 'authenticator_data', 'public_key', 'algorithm'],
  ),
  'full.check_options': closed({}),
  'full.check': closed(
    { credential_id: CREDENTIAL_ID, client_data: CLIENT_DATA, authenticator_data: AUTHENTICATOR_DATA, signature: b64url(1024) },
    ['credential_id', 'client_data', 'authenticator_data', 'signature'],
  ),
});

module.exports = { FULL_CONTROL_OPERATION_SCHEMAS };
