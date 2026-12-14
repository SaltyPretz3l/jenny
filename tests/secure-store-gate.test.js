'use strict';

// Changed-boundary failure tests for the unified safeStorage readiness gate
// (Row 235 W2.2) across all four credential stores: relay-token-store,
// device-key-store, host-key-store, and remote-device-store.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

const { requireReadySecureStore } = require('../services/backend/secure-store-gate');
const { TEAM_ERROR_CODES } = require('../services/backend/error-codes');
const { TeamError } = require('../services/team/team-errors');
const { createRelayTokenStore, relayTokenName } = require('../services/team/relay-token-store');
const { createDeviceKeyStore, deviceKeyName } = require('../services/team/device-key-store');
const {
  HOST_KEY_NAME,
  HOST_RELAY_TOKEN_NAME,
  createHostKeyStore,
  createHostRelayTokenStore,
} = require('../services/team/host/host-key-store');
const { RECORD_KEY, createRemoteDeviceStore } = require('../services/remote/remote-device-store');
const { RemoteError } = require('../services/remote/remote-errors');
const { deriveTeamId, keyPairFromSeed } = require('../server/team/ids');

const TEAM_ID = deriveTeamId(keyPairFromSeed(crypto.createHash('sha256').update('gate-test').digest()).publicKey);
const SEED = crypto.randomBytes(32);

function makeSpyStore({ status, includeDelete = true, statusThrows = false } = {}) {
  const sets = [];
  const deletes = [];
  const store = {
    sets,
    deletes,
    getStatus: () => {
      if (statusThrows) throw new Error('status broken');
      return status;
    },
    get: () => '',
    set: (key, value) => { sets.push([key, value]); },
  };
  if (includeDelete) {
    store.delete = (key) => { deletes.push(key); };
  }
  return store;
}

test('requireReadySecureStore fails closed on missing store, missing methods, unready, and basic_text', () => {
  const makeError = (cause) => Object.assign(new Error(`denied:${cause || 'default'}`), { cause });

  assert.throws(() => requireReadySecureStore(() => null, makeError), /denied:default/);
  assert.throws(() => requireReadySecureStore(() => { throw new Error('boom'); }, makeError), /denied:default/);
  assert.throws(
    () => requireReadySecureStore(() => makeSpyStore({ status: { ready: true }, includeDelete: false }), makeError),
    /denied:default/,
  );
  const noDelete = makeSpyStore({ status: { ready: true }, includeDelete: false });
  assert.equal(requireReadySecureStore(() => noDelete, makeError, { requireDelete: false }), noDelete);

  assert.throws(
    () => requireReadySecureStore(() => makeSpyStore({ statusThrows: true }), makeError),
    /denied:default/,
  );
  assert.throws(
    () => requireReadySecureStore(() => makeSpyStore({ status: { ready: false } }), makeError),
    /denied:default/,
  );
  assert.throws(
    () => requireReadySecureStore(() => makeSpyStore({ status: { ready: true, storageBackend: 'basic_text' } }), makeError),
    /denied:default/,
  );
  assert.throws(
    () => requireReadySecureStore(
      () => makeSpyStore({ status: { ready: false, storageBackend: 'basic_text', cause: 'keyring_missing' } }),
      makeError,
    ),
    /denied:keyring_missing/,
  );
  assert.throws(
    () => requireReadySecureStore(
      () => makeSpyStore({ status: { ready: false, storageBackend: 'gnome_libsecret', cause: 'keyring_locked' } }),
      makeError,
    ),
    /denied:keyring_locked/,
  );
});

test('all four credential stores fail closed on basic_text (even ready:true), unready, Linux keyring causes, and missing delete with zero writes', () => {
  const cases = [
    { name: 'not ready', store: () => makeSpyStore({ status: { ready: false } }), teamKeyring: null },
    {
      name: 'ready basic_text (Drift Bug #1)',
      store: () => makeSpyStore({ status: { ready: true, storageBackend: 'basic_text' } }),
      teamKeyring: null,
    },
    {
      name: 'Linux keyring_missing',
      store: () => makeSpyStore({ status: { ready: false, storageBackend: 'basic_text', cause: 'keyring_missing' } }),
      teamKeyring: 'team_keyring_missing',
    },
    {
      name: 'Linux keyring_locked',
      store: () => makeSpyStore({ status: { ready: false, storageBackend: 'gnome_libsecret', cause: 'keyring_locked' } }),
      teamKeyring: 'team_keyring_locked',
    },
    {
      name: 'delete unsupported',
      store: () => makeSpyStore({ status: { ready: true }, includeDelete: false }),
      teamKeyring: null,
      onlyRequireDelete: true,
    },
  ];

  for (const scenario of cases) {
    // 1. Relay token store
    {
      const spy = scenario.store();
      const tokens = createRelayTokenStore({ getSecureStore: () => spy });
      const expectedReason = scenario.teamKeyring || 'team_relay_token_unavailable';
      for (const call of [() => tokens.save(TEAM_ID, 'owner-relay-token'), () => tokens.load(TEAM_ID), () => tokens.remove(TEAM_ID)]) {
        assert.throws(call, (err) => err instanceof TeamError
          && err.code === TEAM_ERROR_CODES.DEVICE_KEY_UNAVAILABLE
          && err.reason === expectedReason, `relay-token-store: ${scenario.name}`);
      }
      assert.deepEqual(spy.sets, [], `relay-token-store wrote nothing (${scenario.name})`);
      assert.deepEqual(spy.deletes, [], `relay-token-store deleted nothing (${scenario.name})`);
    }

    // 2. Device key store
    {
      const spy = scenario.store();
      const devices = createDeviceKeyStore({ getSecureStore: () => spy });
      const expectedReason = scenario.teamKeyring || 'team_device_key_unavailable';
      for (const call of [() => devices.save(TEAM_ID, SEED), () => devices.load(TEAM_ID), () => devices.remove(TEAM_ID)]) {
        assert.throws(call, (err) => err instanceof TeamError
          && err.code === TEAM_ERROR_CODES.DEVICE_KEY_UNAVAILABLE
          && err.reason === expectedReason, `device-key-store: ${scenario.name}`);
      }
      assert.deepEqual(spy.sets, [], `device-key-store wrote nothing (${scenario.name})`);
      assert.deepEqual(spy.deletes, [], `device-key-store deleted nothing (${scenario.name})`);
    }

    // 3. Host key store (load/create/restore allow missing delete; remove requires delete)
    {
      const spy = scenario.store();
      const hostKeys = createHostKeyStore({ getSecureStore: () => spy });
      const expectedReason = scenario.teamKeyring || 'team_host_key_unavailable';
      const calls = scenario.onlyRequireDelete
        ? [() => hostKeys.remove()]
        : [() => hostKeys.load(), () => hostKeys.create(), () => hostKeys.remove(), () => hostKeys.restore(SEED)];
      for (const call of calls) {
        assert.throws(call, (err) => err instanceof TeamError
          && err.code === TEAM_ERROR_CODES.DEVICE_KEY_UNAVAILABLE
          && err.reason === expectedReason, `host-key-store: ${scenario.name}`);
      }
      assert.deepEqual(spy.sets, [], `host-key-store wrote nothing (${scenario.name})`);
      assert.deepEqual(spy.deletes, [], `host-key-store deleted nothing (${scenario.name})`);
    }

    // 4. Remote device store
    {
      const spy = scenario.store();
      const remote = createRemoteDeviceStore({ getSecureStore: () => spy });
      for (const call of [
        () => remote.listDevices(),
        () => remote.addSession({ label: 'Phone', origin: 'https://pc.tail1234.ts.net', transport: 'loopback_https' }),
      ]) {
        assert.throws(call, (err) => err instanceof RemoteError
          && err.reason === 'not_reachable'
          && err.detail === 'secure_store', `remote-device-store: ${scenario.name}`);
      }
      assert.deepEqual(spy.sets, [], `remote-device-store wrote nothing (${scenario.name})`);
      assert.deepEqual(spy.deletes, [], `remote-device-store deleted nothing (${scenario.name})`);
    }
  }
});

test('key namespaces stay byte-identical across all four credential stores', () => {
  assert.equal(relayTokenName(TEAM_ID), `team_relay_token:${TEAM_ID}`);
  assert.equal(deviceKeyName(TEAM_ID), `team_device_key:${TEAM_ID}`);
  assert.equal(HOST_KEY_NAME, 'team_host_key');
  assert.equal(HOST_RELAY_TOKEN_NAME, 'team_host_relay_token');
  assert.equal(RECORD_KEY, 'remote_control:v2:record');
  assert.equal(typeof createHostRelayTokenStore, 'function');
});
