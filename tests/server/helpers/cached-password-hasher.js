'use strict';

// Test-only: the product's own scrypt password hasher, run once per password per test process. A fixture that sets an
// owner password for every case pays about 370 ms of scrypt each time; with this hasher the first case pays it and the
// rest read the same record (initializePassword still runs, still stores the record, and a login still verifies it with
// the real scrypt verifier). Pass it as `passwordHasher` of the AuthService.

const { defaultPasswordHasher } = require('../../../server/auth-service');

const records = new Map();

function cachedPasswordHasher(password) {
  if (!records.has(password)) records.set(password, defaultPasswordHasher(password));
  return records.get(password).then((record) => structuredClone(record));
}

module.exports = { cachedPasswordHasher };
