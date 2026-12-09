'use strict';

// The pairing window (row 229 R0.2): single use, three minutes, five failures.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRemoteDeviceStore } = require('../../services/remote/remote-device-store');
const { CODE_ALPHABET, createPairingService } = require('../../services/remote/remote-pairing');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');
const { RemoteError } = require('../../services/remote/remote-errors');

const HTTPS = 'https://pc.tail1234.ts.net';
const LAN = 'http://192.168.1.20:41720';
const SEEN_HTTPS = { origin: HTTPS, transport: 'loopback_https', remoteAddress: '127.0.0.1' };
const SEEN_LAN = { origin: LAN, transport: 'lan_http', remoteAddress: '192.168.1.44' };

function memorySecureStore() {
  const values = new Map();
  return {
    getStatus: () => ({ ready: true, storageBackend: 'dpapi' }),
    get: (key) => values.get(key) || '',
    set: (key, value) => { values.set(key, String(value)); },
    delete: (key) => { values.delete(key); },
  };
}

function setup() {
  const clock = { at: 1_800_000_000_000 };
  const secureStore = memorySecureStore();
  const deviceStore = createRemoteDeviceStore({ getSecureStore: () => secureStore, now: () => clock.at });
  const events = [];
  const pairing = createPairingService({
    deviceStore, now: () => clock.at, onEvent: (event) => events.push(event),
  });
  return { clock, deviceStore, pairing, events };
}

function refusal(fn) {
  try { fn(); } catch (err) {
    assert.ok(err instanceof RemoteError, `expected a RemoteError, got ${err}`);
    return `${err.reason}/${err.detail}`;
  }
  return 'accepted';
}

const byToken = (token, label = 'Phone') => ({ token, code: null, deviceLabel: label });
const byCode = (code, label = 'Phone') => ({ token: null, code, deviceLabel: label });

test('a window gives a 256-bit token and an 8-character code from 32 symbols', () => {
  const { pairing } = setup();
  assert.equal(CODE_ALPHABET.length, 32);
  assert.equal(new Set(CODE_ALPHABET).size, 32);
  const window = pairing.open({ origin: HTTPS, transport: 'loopback_https' });
  assert.match(window.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(window.code.length, REMOTE_LIMITS.PAIRING_CODE_LENGTH);
  for (const symbol of window.code) assert.ok(CODE_ALPHABET.includes(symbol));
  assert.equal(window.expires_at - 1_800_000_000_000, 3 * 60 * 1000);
  // Status never repeats the secret.
  const status = JSON.stringify(pairing.status());
  assert.equal(status.includes(window.token), false);
  assert.equal(status.includes(window.code), false);
  assert.equal(pairing.status().attempts_left, 5);
});

test('the token pairs once: a second use is refused and makes no device', () => {
  const { pairing, deviceStore, events } = setup();
  const window = pairing.open({ origin: HTTPS, transport: 'loopback_https' });
  const paired = pairing.redeem(byToken(window.token, 'iPhone Safari'), SEEN_HTTPS);
  assert.equal(paired.device.label, 'iPhone Safari');
  assert.ok(deviceStore.authenticate(paired.token, HTTPS));
  assert.equal(pairing.status().open, false);
  assert.equal(refusal(() => pairing.redeem(byToken(window.token), SEEN_HTTPS)), 'pairing_closed/null');
  assert.equal(refusal(() => pairing.redeem(byCode(window.code), SEEN_HTTPS)), 'pairing_closed/null');
  assert.equal(deviceStore.count(), 1);
  assert.deepEqual(events.map((event) => event.type), [
    'pairing_opened', 'pairing_closed', 'device_paired',
  ]);
  // No event carries the token or the code.
  assert.equal(JSON.stringify(events).includes(window.token), false);
  assert.equal(JSON.stringify(events).includes(window.code), false);
});

test('the typed code pairs too', () => {
  const { pairing, deviceStore } = setup();
  const window = pairing.open({ origin: LAN, transport: 'lan_http' });
  const paired = pairing.redeem(byCode(window.code), SEEN_LAN);
  assert.equal(deviceStore.authenticate(paired.token, LAN).transport, 'lan_http');
});

test('T15 (R5.2): five wrong proofs refuse that address for the rest of the window; others still pair', () => {
  const { pairing, deviceStore } = setup();
  const window = pairing.open({ origin: HTTPS, transport: 'loopback_https' });
  for (let i = 0; i < REMOTE_LIMITS.PAIRING_MAX_FAILURES; i += 1) {
    assert.equal(pairing.status().attempts_left, 5 - i);
    assert.equal(refusal(() => pairing.redeem(byCode('AAAAAAAA'), SEEN_HTTPS)), 'pairing_closed/bad_proof');
  }
  // The address that hit the limit is refused, even with the right proof ...
  assert.equal(pairing.status().open, true);
  assert.equal(refusal(() => pairing.redeem(byToken(window.token), SEEN_HTTPS)), 'rate_limited/null');
  assert.equal(deviceStore.count(), 0);
  // ... while another address still pairs in the same window.
  assert.ok(pairing.redeem(byToken(window.token), { ...SEEN_HTTPS, remoteAddress: '100.64.0.7' }));
  assert.equal(deviceStore.count(), 1);
});

test('T15 (R5.2): the window still closes for everyone at the total, and attempts_left is per address', () => {
  const { pairing, deviceStore } = setup();
  const window = pairing.open({ origin: HTTPS, transport: 'loopback_https' });
  const from = (n) => ({ ...SEEN_HTTPS, remoteAddress: `100.64.0.${n}` });
  refusal(() => pairing.redeem(byCode('AAAAAAAA'), from(1)));
  refusal(() => pairing.redeem(byCode('AAAAAAAA'), from(1)));
  assert.equal(pairing.status().attempts_left, REMOTE_LIMITS.PAIRING_MAX_FAILURES - 2);
  assert.ok(REMOTE_LIMITS.PAIRING_MAX_FAILURES_TOTAL > REMOTE_LIMITS.PAIRING_MAX_FAILURES);
  const perAddress = REMOTE_LIMITS.PAIRING_MAX_FAILURES;
  const needed = REMOTE_LIMITS.PAIRING_MAX_FAILURES_TOTAL - 2;
  for (let i = 0; i < needed; i += 1) {
    assert.equal(pairing.status().open, true, `still open after ${i + 2} failures`);
    const address = 2 + Math.floor(i / perAddress);
    assert.equal(refusal(() => pairing.redeem(byCode('AAAAAAAA'), from(address))), 'pairing_closed/bad_proof');
  }
  assert.equal(pairing.status().open, false);
  assert.equal(refusal(() => pairing.redeem(byToken(window.token), from(99))), 'pairing_closed/null');
  assert.equal(deviceStore.count(), 0);
});

test('the LAN attempt table is bounded: a full table refuses new addresses', () => {
  const { pairing } = setup();
  pairing.open({ origin: LAN, transport: 'lan_http' });
  const seen = (i) => ({ ...SEEN_LAN, remoteAddress: `10.${Math.floor(i / 250)}.0.${i % 250}` });
  for (let i = 0; i < 256; i += 1) {
    assert.notEqual(refusal(() => pairing.redeem(byCode('AAAAAAAA'), seen(i))), 'rate_limited/null');
  }
  assert.equal(refusal(() => pairing.redeem(byCode('AAAAAAAA'), seen(256))), 'rate_limited/null');
});

test('a proof for another origin or transport counts as a failure', () => {
  const { pairing } = setup();
  const window = pairing.open({ origin: HTTPS, transport: 'loopback_https' });
  assert.equal(refusal(() => pairing.redeem(byToken(window.token), SEEN_LAN)), 'pairing_closed/bad_proof');
  assert.equal(
    refusal(() => pairing.redeem(byToken(window.token), { ...SEEN_LAN, origin: HTTPS })),
    'pairing_closed/bad_proof',
  );
  assert.equal(pairing.status().attempts_left, 3);
  assert.ok(pairing.redeem(byToken(window.token), SEEN_HTTPS));
});

test('the window expires after three minutes and a new window replaces the old one', () => {
  const { pairing, clock } = setup();
  const first = pairing.open({ origin: HTTPS, transport: 'loopback_https' });
  const second = pairing.open({ origin: HTTPS, transport: 'loopback_https' });
  assert.equal(refusal(() => pairing.redeem(byToken(first.token), SEEN_HTTPS)), 'pairing_closed/bad_proof');
  clock.at += REMOTE_LIMITS.PAIRING_TTL_MS;
  assert.equal(pairing.status().open, false);
  assert.equal(refusal(() => pairing.redeem(byToken(second.token), SEEN_HTTPS)), 'pairing_closed/null');
  const third = pairing.open({ origin: HTTPS, transport: 'loopback_https' });
  assert.equal(pairing.close(), true);
  assert.equal(refusal(() => pairing.redeem(byToken(third.token), SEEN_HTTPS)), 'pairing_closed/null');
});

test('Direct LAN has a per-address limit of ten attempts a minute; loopback does not', () => {
  const { pairing, clock } = setup();
  for (let round = 0; round < 3; round += 1) {
    pairing.open({ origin: LAN, transport: 'lan_http' });
    for (let i = 0; i < 4; i += 1) {
      const expected = round * 4 + i < REMOTE_LIMITS.PAIRING_RATE_PER_MINUTE ? 'pairing_closed/bad_proof' : 'rate_limited/null';
      assert.equal(refusal(() => pairing.redeem(byCode('AAAAAAAA'), SEEN_LAN)), expected);
    }
  }
  // Another address is not limited by the first one, and the limit lifts after a minute.
  const window = pairing.open({ origin: LAN, transport: 'lan_http' });
  assert.equal(
    refusal(() => pairing.redeem(byCode('AAAAAAAA'), { ...SEEN_LAN, remoteAddress: '192.168.1.45' })),
    'pairing_closed/bad_proof',
  );
  clock.at += 60 * 1000;
  assert.ok(pairing.redeem(byCode(window.code), SEEN_LAN));
});

test('the device cap is checked when the window opens and again when it is used', () => {
  const { pairing, deviceStore } = setup();
  const window = pairing.open({ origin: HTTPS, transport: 'loopback_https' });
  for (let i = 0; i < REMOTE_LIMITS.MAX_DEVICES; i += 1) {
    deviceStore.addSession({ label: `D${i}`, origin: HTTPS, transport: 'loopback_https' });
  }
  assert.equal(refusal(() => pairing.redeem(byToken(window.token), SEEN_HTTPS)), 'device_limit/null');
  // The failed attempt still burned the window.
  assert.equal(pairing.status().open, false);
  assert.equal(refusal(() => pairing.open({ origin: HTTPS, transport: 'loopback_https' })), 'device_limit/null');
  // Adding an origin to a paired device is still possible at the cap.
  const existing = deviceStore.listDevices()[0].device_id;
  const add = pairing.open({ origin: LAN, transport: 'lan_http', forDeviceId: existing });
  const paired = pairing.redeem(byCode(add.code, 'ignored'), SEEN_LAN);
  assert.equal(paired.device.device_id, existing);
  assert.equal(deviceStore.count(), 5);
  assert.equal(refusal(() => pairing.open({ origin: LAN, transport: 'lan_http', forDeviceId: 'rdev_ffffffffffffffffffffffff' })), 'not_found/null');
});
