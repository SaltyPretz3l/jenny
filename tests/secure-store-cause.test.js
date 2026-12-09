// new-test-file: secure-store.test.js is past 600 lines
'use strict';

// SecureStore.getStatus() `cause` (plan F2, findings 7 and 8): why the secure store is unusable on Linux.
// `keyring_missing` is Electron's unprotected basic_text fallback (refused on purpose); `keyring_locked` is a real
// keyring backend whose encryption is still unavailable (the unlock prompt was cancelled, or its service is not
// running). Every other status carries `cause: null`.

const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { cleanupTrackedResources, createTrackedTempDir } = require('./helpers/resource-cleanup');
const { SecureStore } = require('../services/backend/secure-store');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

function storeOn({ platform, backend, available = true, ready = true, availableThrows = false, damaged = false } = {}) {
  const dir = createTrackedTempDir('jenny-secure-store-cause-');
  const filePath = path.join(dir, 'secure-state.json');
  const safeStorage = {
    isEncryptionAvailable: () => { if (availableThrows) throw new Error('boom'); return available; },
    encryptString: (value) => Buffer.from(String(value), 'utf8'),
    decryptString: (value) => Buffer.from(value).toString('utf8'),
    ...(backend === undefined ? {} : { getSelectedStorageBackend: () => backend }),
  };
  const store = new SecureStore({ filePath, safeStorage, isSafeStorageReady: () => ready, ...(platform ? { platform } : {}) });
  // A credential file that could not be preserved (its own tests: secure-store-corrupt-file.test.js).
  if (damaged) store.store.damagedDetail = () => 'The credential file is unreadable.';
  return store;
}

test('Linux on basic_text reports keyring_missing and still refuses writes', () => {
  const store = storeOn({ platform: 'linux', backend: 'basic_text' });
  const status = store.getStatus();
  assert.equal(status.cause, 'keyring_missing');
  assert.equal(status.status, 'unavailable');
  assert.equal(status.ready, false);
  assert.equal(status.storageBackend, 'basic_text');
  assert.throws(() => store.set('jwt_secret', 'secret-value'), /encryption unavailable/i);
});

test('Linux basic_text is keyring_missing even when encryption reads unavailable', () => {
  const status = storeOn({ platform: 'linux', backend: 'basic_text', available: false }).getStatus();
  assert.equal(status.cause, 'keyring_missing');
});

test('Linux on a real keyring backend with encryption unavailable reports keyring_locked', () => {
  for (const backend of ['gnome_libsecret', 'kwallet5', 'kwallet6']) {
    const status = storeOn({ platform: 'linux', backend, available: false }).getStatus();
    assert.equal(status.cause, 'keyring_locked', backend);
    assert.equal(status.status, 'unavailable');
    assert.equal(status.ready, false);
    assert.equal(status.storageBackend, backend);
  }
});

test('cause is null whenever the store is ready or the reason is not the keyring', () => {
  const ready = storeOn({ platform: 'linux', backend: 'gnome_libsecret' }).getStatus();
  assert.equal(ready.status, 'ready');
  assert.equal(ready.cause, null);
  assert.equal(storeOn({ platform: 'linux', backend: 'gnome_libsecret', ready: false }).getStatus().cause, null, 'app not ready');
  assert.equal(storeOn({ platform: 'linux', backend: 'gnome_libsecret', availableThrows: true }).getStatus().cause, null, 'availability check threw');
  const damaged = storeOn({ platform: 'linux', backend: 'gnome_libsecret', damaged: true }).getStatus();
  assert.equal(damaged.status, 'unavailable');
  assert.equal(damaged.cause, null, 'a damaged store on a working keyring');
});

test('cause is null on Windows and macOS, whatever the backend says', () => {
  for (const platform of ['win32', 'darwin']) {
    for (const [backend, available] of [['basic_text', true], ['dpapi', false], ['keychain', true], [undefined, false]]) {
      assert.equal(storeOn({ platform, backend, available }).getStatus().cause, null, `${platform} ${backend}`);
    }
  }
});

test('the platform defaults to the running one', () => {
  const store = storeOn({ backend: 'basic_text' });
  assert.equal(store.getStatus().cause, process.platform === 'linux' ? 'keyring_missing' : null);
});
