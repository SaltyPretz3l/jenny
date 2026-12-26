'use strict';

// The paired-device store (row 229 R0.2) over the app's real SecureStore with
// a fake safeStorage, and the pairing window on top of it.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { SecureStore } = require('../../services/backend/secure-store');
const {
  RECORD_KEY, createRemoteDeviceStore, csrfMatches, csrfTokenFor, parseRecord,
} = require('../../services/remote/remote-device-store');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');
const { RemoteError } = require('../../services/remote/remote-errors');
const { createFakeAuthenticator } = require('./helpers/fake-authenticator');

const HTTPS = 'https://pc.tail1234.ts.net';
const LAN = 'http://192.168.1.20:41720';

function fakeSafeStorage({ backend = 'dpapi' } = {}) {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(`enc:${Buffer.from(text).toString('base64')}`),
    decryptString: (buffer) => Buffer.from(buffer.toString().slice(4), 'base64').toString(),
    getSelectedStorageBackend: () => backend,
  };
}

function setup(t, { backend, ready = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-remote-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'secure-state.json');
  const secureStore = new SecureStore({
    filePath, safeStorage: fakeSafeStorage({ backend }), isSafeStorageReady: () => ready,
  });
  const clock = { at: 1_800_000_000_000 };
  const store = createRemoteDeviceStore({ getSecureStore: () => secureStore, now: () => clock.at });
  return { filePath, secureStore, store, clock };
}

function refusal(fn) {
  try { fn(); } catch (err) {
    assert.ok(err instanceof RemoteError, `expected a RemoteError, got ${err}`);
    return `${err.reason}/${err.detail}`;
  }
  return 'accepted';
}

test('a paired device authenticates on its own origin only, and the token is never stored', (t) => {
  const { store, secureStore, filePath } = setup(t);
  const paired = store.addSession({ label: 'iPhone Safari', origin: HTTPS, transport: 'loopback_https' });
  assert.match(paired.token, /^[A-Za-z0-9_-]{43}$/);
  assert.match(paired.device.device_id, /^rdev_[a-f0-9]{24}$/);

  const session = store.authenticate(paired.token, HTTPS);
  assert.equal(session.deviceId, paired.device.device_id);
  assert.equal(session.transport, 'loopback_https');
  assert.equal(session.csrfToken, paired.csrfToken);
  assert.equal(store.authenticate(paired.token, LAN), null);
  // A different last character (the real one is 'A' one time in sixteen).
  assert.equal(store.authenticate(`${paired.token.slice(0, 42)}${paired.token.endsWith('A') ? 'Q' : 'A'}`, HTTPS), null);
  assert.equal(store.authenticate('', HTTPS), null);
  assert.equal(store.authenticate(null, HTTPS), null);

  const stored = secureStore.get(RECORD_KEY);
  assert.equal(stored.includes(paired.token), false);
  assert.equal(stored.includes(paired.csrfToken), false);
  assert.equal(fs.readFileSync(filePath, 'utf8').includes(paired.token), false);
  // The public projection carries no hash.
  assert.equal(JSON.stringify(store.listDevices()).includes('token_hash'), false);
});

test('the CSRF token is bound to the session token', (t) => {
  const { store } = setup(t);
  const a = store.addSession({ label: 'A', origin: HTTPS, transport: 'loopback_https' });
  const b = store.addSession({ label: 'B', origin: HTTPS, transport: 'loopback_https' });
  assert.equal(csrfMatches(a.token, a.csrfToken), true);
  assert.equal(csrfMatches(a.token, b.csrfToken), false);
  assert.equal(csrfMatches(a.token, ''), false);
  assert.equal(csrfMatches(a.token, undefined), false);
  assert.equal(csrfTokenFor(a.token), a.csrfToken);
});

test('T10: purging retired secrets removes the v1 record and leaves the v2 record', (t) => {
  const { store, secureStore } = setup(t);
  const paired = store.addSession({ label: 'Phone', origin: HTTPS, transport: 'loopback_https' });
  secureStore.set('remote_control:record', '{"legacy":true}');
  assert.deepEqual(secureStore.purgeRetiredSecrets(), ['remote_control:record']);
  assert.equal(secureStore.get('remote_control:record'), '');
  assert.notEqual(secureStore.get(RECORD_KEY), '');
  // A fresh store instance reads the device back from disk.
  const again = createRemoteDeviceStore({ getSecureStore: () => secureStore });
  assert.equal(again.authenticate(paired.token, HTTPS).deviceId, paired.device.device_id);
  assert.equal(RECORD_KEY, 'remote_control:v2:record');
});

test('five devices at most; a second origin joins a device without counting again', (t) => {
  const { store } = setup(t);
  const first = store.addSession({ label: 'Phone', origin: HTTPS, transport: 'loopback_https' });
  for (let i = 1; i < REMOTE_LIMITS.MAX_DEVICES; i += 1) {
    store.addSession({ label: `Device ${i}`, origin: HTTPS, transport: 'loopback_https' });
  }
  assert.equal(store.count(), 5);
  assert.equal(
    refusal(() => store.addSession({ label: 'Sixth', origin: HTTPS, transport: 'loopback_https' })),
    'device_limit/null',
  );
  const lan = store.addSession({
    label: 'ignored', origin: LAN, transport: 'lan_http', forDeviceId: first.device.device_id,
  });
  assert.equal(store.count(), 5);
  assert.equal(lan.device.device_id, first.device.device_id);
  assert.equal(lan.device.label, 'Phone');
  assert.equal(store.authenticate(lan.token, LAN).transport, 'lan_http');
  assert.equal(store.authenticate(first.token, HTTPS).deviceId, first.device.device_id);
  // Pairing the same origin again replaces that origin's session.
  const repaired = store.addSession({ label: 'x', origin: LAN, transport: 'lan_http', forDeviceId: first.device.device_id });
  assert.equal(store.authenticate(lan.token, LAN), null);
  assert.ok(store.authenticate(repaired.token, LAN));
  assert.equal(
    refusal(() => store.addSession({ label: 'x', origin: LAN, transport: 'lan_http', forDeviceId: 'rdev_000000000000000000000000' })),
    'pairing_closed/device_gone',
  );
});

test('M4: expired origin sessions do not count toward the per-device origin cap', (t) => {
  const { store, clock } = setup(t);
  const first = store.addSession({ label: 'Phone', origin: 'http://192.168.1.20:41720', transport: 'lan_http' });
  const id = first.device.device_id;
  for (let i = 1; i < REMOTE_LIMITS.MAX_ORIGIN_SESSIONS_PER_DEVICE; i += 1) {
    store.addSession({ label: 'x', origin: `http://192.168.1.${20 + i}:41720`, transport: 'lan_http', forDeviceId: id });
  }
  // Live sessions still hit the cap.
  assert.equal(
    refusal(() => store.addSession({ label: 'x', origin: 'http://192.168.1.99:41720', transport: 'lan_http', forDeviceId: id })),
    'device_limit/origin_limit',
  );
  clock.at += REMOTE_LIMITS.SESSION_TTL_MS + 1;
  const fresh = store.addSession({ label: 'x', origin: 'http://192.168.1.99:41720', transport: 'lan_http', forDeviceId: id });
  assert.ok(store.authenticate(fresh.token, 'http://192.168.1.99:41720'));
  assert.equal(store.authenticate(first.token, 'http://192.168.1.20:41720'), null);
});

test('revoke, sign-out and forget-all end sessions at once and move the epoch', (t) => {
  const { store } = setup(t);
  const events = [];
  store.onChange((event) => events.push(event.type));
  const a = store.addSession({ label: 'A', origin: HTTPS, transport: 'loopback_https' });
  const aLan = store.addSession({ label: 'A', origin: LAN, transport: 'lan_http', forDeviceId: a.device.device_id });
  const b = store.addSession({ label: 'B', origin: HTTPS, transport: 'loopback_https' });
  const epochA = store.authenticate(a.token, HTTPS).epoch;
  const epochB = store.authenticate(b.token, HTTPS).epoch;
  assert.equal(store.isEpochCurrent(a.device.device_id, epochA), true);

  assert.equal(store.signOut(a.device.device_id, LAN), true);
  assert.equal(store.authenticate(aLan.token, LAN), null);
  assert.equal(store.isEpochCurrent(a.device.device_id, epochA), false);
  assert.ok(store.authenticate(a.token, HTTPS), 'the other origin stays paired');

  assert.equal(store.revokeDevice(a.device.device_id), true);
  assert.equal(store.authenticate(a.token, HTTPS), null);
  assert.equal(store.revokeDevice(a.device.device_id), false);
  assert.equal(store.isEpochCurrent(b.device.device_id, epochB), true);

  store.forgetAll();
  assert.equal(store.authenticate(b.token, HTTPS), null);
  assert.equal(store.isEpochCurrent(b.device.device_id, epochB), false);
  assert.deepEqual(store.listDevices(), []);
  assert.deepEqual(events, ['paired', 'paired', 'paired', 'signed_out', 'revoked', 'forgot_all']);
});

test('a session rolls forward while used and expires after 30 idle days', (t) => {
  const { store, clock } = setup(t);
  const paired = store.addSession({ label: 'Phone', origin: HTTPS, transport: 'loopback_https' });
  clock.at += 29 * 24 * 60 * 60 * 1000;
  assert.ok(store.authenticate(paired.token, HTTPS));
  clock.at += 29 * 24 * 60 * 60 * 1000;
  assert.ok(store.authenticate(paired.token, HTTPS), 'used on day 29, so still valid on day 58');
  clock.at += REMOTE_LIMITS.SESSION_TTL_MS + 1;
  assert.equal(store.authenticate(paired.token, HTTPS), null);
  assert.deepEqual(store.listDevices()[0].sessions, []);
});

test('the store refuses to work when the secure store is not ready or is basic_text', (t) => {
  for (const options of [{ ready: false }, { backend: 'basic_text' }]) {
    const { store, filePath } = setup(t, options);
    assert.equal(
      refusal(() => store.addSession({ label: 'Phone', origin: HTTPS, transport: 'loopback_https' })),
      'not_reachable/secure_store',
    );
    assert.equal(refusal(() => store.listDevices()), 'not_reachable/secure_store');
    assert.equal(fs.existsSync(filePath), false);
  }
});

test('a damaged or foreign record reads as no devices', () => {
  assert.deepEqual(parseRecord('not json').devices, []);
  assert.deepEqual(parseRecord('{"schema":2,"devices":[{}]}').devices, []);
  const record = parseRecord(JSON.stringify({
    schema: 1,
    devices: [
      { device_id: 'rdev_aaaaaaaaaaaaaaaaaaaaaaaa', label: 'ok', created_at: 5, sessions: [
        { origin: HTTPS, token_hash: 'a'.repeat(64), transport: 'loopback_https', created_at: 5, last_seen_at: 5, expires_at: 9 },
        { origin: 'javascript:alert(1)', token_hash: 'a'.repeat(64), transport: 'loopback_https', created_at: 5, last_seen_at: 5, expires_at: 9 },
        { origin: LAN, token_hash: 'nothex', transport: 'lan_http', created_at: 5, last_seen_at: 5, expires_at: 9 },
      ], push: { endpoint: 'http://insecure.example/push', p256dh: 'x', auth: 'y' }, admin: true },
      { device_id: '../../etc', label: 'bad', created_at: 5, sessions: [] },
      { device_id: 'rdev_aaaaaaaaaaaaaaaaaaaaaaaa', label: 'duplicate', created_at: 5, sessions: [] },
    ],
  }));
  assert.equal(record.devices.length, 1);
  assert.equal(record.devices[0].sessions.length, 1);
  assert.equal(record.devices[0].push, null);
  assert.equal('admin' in record.devices[0], false);
});

test('push subscriptions are stored per device and never shown in the device list', (t) => {
  const { store } = setup(t);
  const paired = store.addSession({ label: 'Phone', origin: HTTPS, transport: 'loopback_https' });
  const subscription = { endpoint: 'https://push.example/abc', p256dh: 'B'.repeat(87), auth: 'c'.repeat(22) };
  assert.equal(store.setPushSubscription(paired.device.device_id, subscription), true);
  assert.deepEqual(store.listPushSubscriptions(), [{ device_id: paired.device.device_id, ...subscription }]);
  assert.equal(store.listDevices()[0].push, true);
  assert.equal(JSON.stringify(store.listDevices()).includes('push.example'), false);
  assert.equal(
    refusal(() => store.setPushSubscription(paired.device.device_id, { endpoint: 'http://x', p256dh: 'a', auth: 'b' })),
    'invalid_request/bad_push_subscription',
  );
  store.setPushSubscription(paired.device.device_id, null);
  assert.deepEqual(store.listPushSubscriptions(), []);
});

test('a failed store write still cuts the device off, and never signs a valid session out', (t) => {
  const { store, secureStore, clock } = setup(t);
  const paired = store.addSession({ label: 'Phone', origin: HTTPS, transport: 'loopback_https' });
  const seen = [];
  store.onChange((event) => seen.push(event.type));
  const realSet = secureStore.set.bind(secureStore);
  const realDelete = secureStore.delete.bind(secureStore);
  secureStore.set = () => { throw new Error('file locked'); };
  secureStore.delete = () => { throw new Error('file locked'); };

  // The last-seen write fails: the phone stays signed in.
  clock.at += REMOTE_LIMITS.SESSION_TOUCH_INTERVAL_MS + 1;
  const session = store.authenticate(paired.token, HTTPS);
  assert.equal(session.deviceId, paired.device.device_id);

  // Revoke and Forget all report the failure, and their listeners still run so
  // open streams and requests in flight are cut.
  assert.equal(refusal(() => store.revokeDevice(paired.device.device_id)), 'not_reachable/secure_store');
  assert.deepEqual(seen, ['revoked']);
  assert.equal(store.isEpochCurrent(paired.device.device_id, session.epoch), false);
  assert.equal(refusal(() => store.forgetAll()), 'not_reachable/secure_store');
  assert.deepEqual(seen, ['revoked', 'forgot_all']);

  secureStore.set = realSet;
  secureStore.delete = realDelete;
  // JB-011: the failed revoke still holds in memory, and the next write makes it stick.
  assert.equal(store.authenticate(paired.token, HTTPS), null);
  assert.equal(store.revokeDevice(paired.device.device_id), false);
  assert.equal(parseRecord(secureStore.get(RECORD_KEY)).devices.length, 0);
});

// A secure store whose next write or delete throws once.
function failOnce(secureStore) {
  const real = { set: secureStore.set.bind(secureStore), delete: secureStore.delete.bind(secureStore) };
  const fail = () => {
    secureStore.set = real.set;
    secureStore.delete = real.delete;
    throw new Error('file locked');
  };
  secureStore.set = fail;
  secureStore.delete = fail;
}

test('JB-010: pairing an origin again moves the epoch and says the old session was replaced', (t) => {
  const { store } = setup(t);
  const events = [];
  store.onChange((event) => events.push(event));
  const first = store.addSession({ label: 'Phone', origin: HTTPS, transport: 'loopback_https' });
  const id = first.device.device_id;
  const lan = store.addSession({ label: 'Phone', origin: LAN, transport: 'lan_http', forDeviceId: id });
  const again = store.addSession({ label: 'Phone', origin: HTTPS, transport: 'loopback_https', forDeviceId: id });
  assert.equal(store.isEpochCurrent(id, lan.epoch), false, 'a request in flight on the old session is refused');
  assert.equal(store.isEpochCurrent(id, again.epoch), true);
  assert.equal(store.authenticate(first.token, HTTPS), null);
  assert.ok(store.authenticate(lan.token, LAN), 'the other origin stays paired');
  assert.deepEqual(events.map((event) => event.type), ['paired', 'paired', 'replaced', 'paired']);
  assert.deepEqual(events[2], { type: 'replaced', device_id: id, origin: HTTPS });
});

test('JB-014: signing out one origin says which, and only the last one revokes the device', (t) => {
  const { store } = setup(t);
  const events = [];
  store.onChange((event) => events.push(event));
  const a = store.addSession({ label: 'Phone', origin: HTTPS, transport: 'loopback_https' });
  const id = a.device.device_id;
  store.addSession({ label: 'Phone', origin: LAN, transport: 'lan_http', forDeviceId: id });
  events.length = 0;
  assert.equal(store.signOut(id, LAN), true);
  assert.deepEqual(events, [{ type: 'signed_out', device_id: id, origin: LAN }]);
  assert.equal(store.signOut(id, HTTPS), true);
  assert.deepEqual(events.slice(1), [{ type: 'revoked', device_id: id }]);
  assert.equal(store.count(), 0);
});

test('JB-011: a revoke whose write failed is not undone by the next request, and the next write persists it', (t) => {
  const { store, secureStore } = setup(t);
  const gone = store.addSession({ label: 'Gone', origin: HTTPS, transport: 'loopback_https' });
  const kept = store.addSession({ label: 'Kept', origin: HTTPS, transport: 'loopback_https' });
  failOnce(secureStore);
  assert.equal(refusal(() => store.revokeDevice(gone.device.device_id)), 'not_reachable/secure_store');
  // The phone's next request reconnects with the same cookie: refused, and no epoch of it is current.
  assert.equal(store.authenticate(gone.token, HTTPS), null);
  assert.equal(store.hasDevice(gone.device.device_id), false);
  assert.deepEqual(store.listDevices().map((device) => device.label), ['Kept']);
  assert.deepEqual(parseRecord(secureStore.get(RECORD_KEY)).devices.map((device) => device.label), ['Kept']);
  // A new store over the same file (a restart) no longer sees it either.
  const reread = createRemoteDeviceStore({ getSecureStore: () => secureStore });
  assert.equal(reread.authenticate(gone.token, HTTPS), null);
  assert.ok(reread.authenticate(kept.token, HTTPS));
});

test('Full control whose removal could not be written stays away, and the next read writes it', (t) => {
  const { store, secureStore } = setup(t);
  const key = createFakeAuthenticator();
  const id = store.addSession({ label: 'Phone', origin: HTTPS, transport: 'loopback_https' }).device.device_id;
  const made = key.create({ challenge: 'AQID', rp_id: 'pc.tail1234.ts.net' });
  store.setFullControl(id, { credentialId: made.credential_id, publicKey: made.public_key, algorithm: made.algorithm, keyHash: 'a'.repeat(64), origin: HTTPS, confirmedAt: 5 });
  assert.ok(store.fullControl(id));
  failOnce(secureStore);
  assert.equal(refusal(() => store.setFullControl(id, null)), 'not_reachable/secure_store');
  assert.equal(store.listDevices()[0].full_control, null, 'Settings shows what holds');
  assert.equal(store.fullControl(id), null);
  assert.equal(parseRecord(secureStore.get(RECORD_KEY)).devices[0].full_control, null, 'a restart does not bring it back');
});

test('JB-011: a Forget All whose delete failed signs every phone out; one paired after it is kept', (t) => {
  const { store, secureStore, clock } = setup(t);
  const old = store.addSession({ label: 'Old', origin: HTTPS, transport: 'loopback_https' });
  const oldLan = store.addSession({ label: 'Old', origin: LAN, transport: 'lan_http', forDeviceId: old.device.device_id });
  failOnce(secureStore);
  assert.equal(refusal(() => store.forgetAll()), 'not_reachable/secure_store');
  assert.equal(store.authenticate(old.token, HTTPS), null);
  assert.equal(store.authenticate(oldLan.token, LAN), null);
  assert.deepEqual(store.listDevices(), []);
  assert.equal(parseRecord(secureStore.get(RECORD_KEY)).devices.length, 0);
  clock.at += 1;
  const fresh = store.addSession({ label: 'New', origin: HTTPS, transport: 'loopback_https' });
  assert.equal(store.authenticate(fresh.token, HTTPS).deviceId, fresh.device.device_id);
  assert.deepEqual(store.listDevices().map((device) => device.label), ['New']);
});

test('JB-033: a failed Forget All holds the devices it saw, not a time: a clock stepped back changes nothing', (t) => {
  const { store, secureStore, clock } = setup(t);
  clock.at += 10_000;
  const old = store.addSession({ label: 'Old', origin: HTTPS, transport: 'loopback_https' });
  clock.at -= 60_000;
  failOnce(secureStore);
  assert.equal(refusal(() => store.forgetAll()), 'not_reachable/secure_store');
  assert.equal(store.authenticate(old.token, HTTPS), null);
  assert.deepEqual(store.listDevices(), []);
  const fresh = store.addSession({ label: 'New', origin: HTTPS, transport: 'loopback_https' });
  assert.equal(store.authenticate(fresh.token, HTTPS).deviceId, fresh.device.device_id);
  assert.equal(store.authenticate(old.token, HTTPS), null);
});

test('renameDevice cleans the label like pairing does, persists it and tells the listeners', (t) => {
  const { store, secureStore } = setup(t);
  const events = [];
  store.onChange((event) => events.push(event));
  const paired = store.addSession({ label: 'Pixel 9', origin: HTTPS, transport: 'loopback_https' });
  const id = paired.device.device_id;
  events.length = 0;

  assert.equal(store.renameDevice(id, '  Brendan’s\u0007  phone \n '), true);
  assert.equal(store.listDevices()[0].label, 'Brendan’s phone');
  assert.deepEqual(events, [{ type: 'renamed', device_id: id }]);
  // The new name is in the stored record, and the phone stays signed in.
  assert.equal(parseRecord(secureStore.get(RECORD_KEY)).devices[0].label, 'Brendan’s phone');
  assert.ok(store.authenticate(paired.token, HTTPS));

  assert.equal(store.renameDevice(id, 'x'.repeat(REMOTE_LIMITS.DEVICE_LABEL_MAX + 20)), true);
  assert.equal(store.listDevices()[0].label.length, REMOTE_LIMITS.DEVICE_LABEL_MAX);
});

test('renameDevice refuses an empty name and an unknown phone, and changes nothing', (t) => {
  const { store } = setup(t);
  const paired = store.addSession({ label: 'Pixel 9', origin: HTTPS, transport: 'loopback_https' });
  const id = paired.device.device_id;
  const events = [];
  store.onChange((event) => events.push(event.type));

  assert.equal(refusal(() => store.renameDevice(id, '')), 'invalid_request/bad_label');
  assert.equal(refusal(() => store.renameDevice(id, ' \u0007 ​ ')), 'invalid_request/bad_label');
  assert.equal(refusal(() => store.renameDevice(id, null)), 'invalid_request/bad_label');
  assert.equal(store.renameDevice('rdev_000000000000000000000000', 'Tablet'), false);
  assert.equal(store.listDevices()[0].label, 'Pixel 9');
  assert.deepEqual(events, []);
});

test('renameDevice reports a failed write and keeps the old name', (t) => {
  const { store, secureStore } = setup(t);
  const paired = store.addSession({ label: 'Pixel 9', origin: HTTPS, transport: 'loopback_https' });
  const id = paired.device.device_id;
  const events = [];
  store.onChange((event) => events.push(event.type));
  const realSet = secureStore.set.bind(secureStore);
  secureStore.set = () => { throw new Error('file locked'); };

  assert.equal(refusal(() => store.renameDevice(id, 'Tablet')), 'not_reachable/secure_store');
  assert.deepEqual(events, []);
  secureStore.set = realSet;
  assert.equal(store.listDevices()[0].label, 'Pixel 9');
});

// The service's answer for the Settings page's Rename (remote.renameDevice): the snapshot after the change, or a refusal.
test('the service answers renameDevice with the new snapshot, and refuses a bad name, a bad id and an unknown phone', async (t) => {
  const { createRemoteControlService } = require('../../services/remote/remote-control-service');
  const { secureStore } = setup(t);
  const config = { remoteControl: { enabled: false } };
  const pushed = [];
  const service = createRemoteControlService({
    backendService: {}, shellConfigService: { getState: () => config, updateRemoteControlSettings() {} },
    getSecureStore: () => secureStore, sendState: (snapshot) => pushed.push(snapshot),
  });
  t.after(() => service.dispose());
  const pairing = createRemoteDeviceStore({ getSecureStore: () => secureStore });
  const paired = pairing.addSession({ label: 'Pixel 9', origin: HTTPS, transport: 'loopback_https' });
  const id = paired.device.device_id;

  const done = await service.handle('renameDevice', { device_id: id, label: '  Kitchen tablet ' });
  assert.equal(done.ok, true);
  assert.deepEqual(done.state.devices.map((device) => device.label), ['Kitchen tablet']);
  assert.ok(pushed.length > 0, 'the page is told through remote.onState');
  assert.equal(pushed[pushed.length - 1].devices[0].label, 'Kitchen tablet');

  const blank = await service.handle('renameDevice', { device_id: id, label: ' \u0007 ' });
  assert.equal(blank.ok, false);
  assert.equal(blank.reason, 'invalid_request');
  const unknown = await service.handle('renameDevice', { device_id: 'rdev_0123456789abcdef01234567', label: 'Tablet' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, 'not_found');
  for (const payload of [{ device_id: '../x', label: 'a' }, { device_id: id }, { device_id: id, label: '' }, { device_id: id, label: 'a', extra: 1 },
    { device_id: id, label: 'x'.repeat(REMOTE_LIMITS.DEVICE_LABEL_MAX + 1) }, { device_id: id, label: 7 }]) {
    assert.equal((await service.handle('renameDevice', payload)).reason, 'invalid_request', JSON.stringify(payload).slice(0, 60));
  }
  assert.equal((await service.handle('getState', {})).state.devices[0].label, 'Kitchen tablet');
});

// A secure store that refuses every write and delete until `open()` is called.
function lockStore(secureStore) {
  const real = { set: secureStore.set.bind(secureStore), delete: secureStore.delete.bind(secureStore) };
  secureStore.set = () => { throw new Error('file locked'); };
  secureStore.delete = secureStore.set;
  return () => { Object.assign(secureStore, real); };
}

function fullPair(store) {
  const key = createFakeAuthenticator();
  const paired = store.addSession({ label: 'Phone', origin: HTTPS, transport: 'loopback_https' });
  const made = key.create({ challenge: 'AQID', rp_id: 'pc.tail1234.ts.net' });
  store.setFullControl(paired.device.device_id, { credentialId: made.credential_id, publicKey: made.public_key, algorithm: made.algorithm, keyHash: 'a'.repeat(64), origin: HTTPS, confirmedAt: 5 });
  return paired;
}

test('JB-478: a removal whose retry also fails on the same tick is written by a later load', (t) => {
  const removals = {
    revoke: (store, id) => store.revokeDevice(id),
    'forget all': (store) => store.forgetAll(),
    'full control': (store, id) => store.setFullControl(id, null),
  };
  for (const [name, remove] of Object.entries(removals)) {
    const { store, secureStore } = setup(t);
    const paired = fullPair(store);
    const id = paired.device.device_id;
    const events = [];
    // As the service does: a listener lists the devices while the store is still locked.
    store.onChange((event) => { events.push(event.type); store.listDevices(); });
    const unlock = lockStore(secureStore);
    assert.equal(refusal(() => remove(store, id)), 'not_reachable/secure_store', name);
    assert.equal(events.length, 1, `${name} is announced`);
    unlock();
    store.listDevices();
    const stored = parseRecord(secureStore.get(RECORD_KEY)).devices;
    assert.equal(stored.filter((device) => name !== 'full control' || device.full_control).length, 0, `${name} reaches the disk, so a restart does not bring it back`);
  }
});

test('Full control taken away is said by the store, also when there is nothing to write yet', (t) => {
  const { store } = setup(t);
  const id = fullPair(store).device.device_id;
  const events = [];
  store.onChange((event) => events.push(event));
  store.setFullControl(id, null);
  assert.deepEqual(events, [{ type: 'full_control_removed', device_id: id }]);
});

test('JB-479: a sign-out that could not be written holds at once, is announced, and is written later', (t) => {
  const { store, secureStore } = setup(t);
  const a = store.addSession({ label: 'Phone', origin: HTTPS, transport: 'loopback_https' });
  const id = a.device.device_id;
  const lan = store.addSession({ label: 'Phone', origin: LAN, transport: 'lan_http', forDeviceId: id });
  const events = [];
  store.onChange((event) => { events.push(event); store.listDevices(); });

  let unlock = lockStore(secureStore);
  assert.equal(refusal(() => store.signOut(id, LAN)), 'not_reachable/secure_store');
  assert.deepEqual(events, [{ type: 'signed_out', device_id: id, origin: LAN }]);
  assert.equal(store.authenticate(lan.token, LAN), null, 'the copied cookie is refused');
  assert.ok(store.authenticate(a.token, HTTPS), 'the other address stays signed in');
  assert.equal(refusal(() => store.signOut(id, HTTPS)), 'not_reachable/secure_store');
  assert.deepEqual(events[1], { type: 'revoked', device_id: id }, 'no address left');
  assert.equal(store.authenticate(a.token, HTTPS), null);
  assert.deepEqual(store.listDevices(), []);
  unlock();
  store.listDevices();
  assert.equal(parseRecord(secureStore.get(RECORD_KEY)).devices.length, 0);

  // A fresh sign-in of the same phone on the same address after a failed sign-out is not caught by the hold.
  const b = store.addSession({ label: 'Phone', origin: HTTPS, transport: 'loopback_https' });
  const second = store.addSession({ label: 'Phone', origin: LAN, transport: 'lan_http', forDeviceId: b.device.device_id });
  unlock = lockStore(secureStore);
  assert.equal(refusal(() => store.signOut(b.device.device_id, LAN)), 'not_reachable/secure_store');
  unlock();
  const again = store.addSession({ label: 'Phone', origin: LAN, transport: 'lan_http', forDeviceId: b.device.device_id });
  assert.ok(store.authenticate(again.token, LAN));
  assert.equal(store.authenticate(second.token, LAN), null);
  assert.ok(store.authenticate(b.token, HTTPS));
});
