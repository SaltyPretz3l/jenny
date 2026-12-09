'use strict';

// The Web Push subject claim Jenny signs (row 229 H4). RFC 8292 wants a mailto: or an https: URL the push service could
// reach; the reserved .invalid host used before is neither. The JWT is read back from the request a push makes.
// new-test-file: remote-push.test.js is at the line ceiling.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

const { createRemotePush } = require('../../services/remote/remote-push');

const PUBLIC_HOME = 'https://github.com/SaltyPretz3l/jenny';

function memoryStore() {
  const map = new Map();
  return {
    get: (key) => map.get(key) || '',
    set: (key, value) => { map.set(key, value); },
    delete: (key) => { map.delete(key); },
    getStatus: () => ({ ready: true, storageBackend: 'dpapi' }),
  };
}

async function pushedClaims(extra = {}) {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const sub = {
    device_id: `rdev_${'a'.repeat(24)}`,
    endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: crypto.randomBytes(16).toString('base64url'),
  };
  const sent = [];
  const push = createRemotePush({
    getSecureStore: () => memoryStore(),
    deviceStore: { listPushSubscriptions: () => [sub], setPushSubscription: () => true },
    getConfig: () => ({ pushEnabled: true, webhookEnabled: false, webhookUrl: '' }),
    fetchImpl: async (url, init) => { sent.push(init); return { status: 201, body: null }; },
    now: () => 1_800_000_000_000,
    ...extra,
  });
  assert.equal((await push.notify({ event: 'test', count: 1, surface: 'personal' })).push, 1);
  const jwt = /^vapid t=([^,]+),/.exec(sent[0].headers.Authorization)[1];
  return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
}

test('the VAPID subject is the project home page over https, not a reserved .invalid mailbox', async () => {
  const claims = await pushedClaims();
  assert.equal(claims.sub, PUBLIC_HOME);
  assert.match(claims.sub, /^https:\/\//);
  assert.doesNotMatch(claims.sub, /\.invalid/);
});

test('a subject given by the caller still wins', async () => {
  assert.equal((await pushedClaims({ subject: 'mailto:owner@example.org' })).sub, 'mailto:owner@example.org');
});
