'use strict';

// Web Push crypto for Remote Control (row 229 R2.2): the RFC 8291 Appendix A
// vector byte for byte, a decrypt round trip, and the VAPID JWT (RFC 8292).

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

const {
  deriveKeys, encryptPayload, generateVapidKeys, vapidAuthorization,
} = require('../../services/remote/remote-push-crypto');

const b64 = (text) => Buffer.from(text, 'base64url');

// RFC 8291 section 5 and Appendix A.
const RFC = {
  plaintext: Buffer.from('When I grow up, I want to be a watermelon', 'utf8'),
  asPrivate: b64('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'),
  asPublic: b64('BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8'),
  uaPrivate: b64('q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94'),
  uaPublic: b64('BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'),
  auth: b64('BTBZMqHH6r4Tts7J_aSIgg'),
  salt: b64('DGv6ra1nlYgDCS1FRnbzlw'),
  ecdhSecret: b64('kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs'),
  prkKey: b64('Snr3JMxaHVDXHWJn5wdC52WjpCtd2EIEGBykDcZW32k'),
  ikm: b64('S4lYMb_L0FxCeq0WhDx813KgSYqU26kOyzWUdsXYyrg'),
  prk: b64('09_eUZGrsvxChDCGRCdkLiDXrReGOEVeSCdCcPBSJSc'),
  cek: b64('oIhVW04MRdy2XN9CiKLxTg'),
  nonce: b64('4h_95klXJ5E_qnoN'),
  body: b64('DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN'),
};

function decrypt(body, uaPrivate, uaPublic, auth) {
  const salt = body.subarray(0, 16);
  assert.equal(body.readUInt32BE(16), 4096);
  const idlen = body[20];
  assert.equal(idlen, 65);
  const asPublic = body.subarray(21, 21 + idlen);
  const cipherAndTag = body.subarray(21 + idlen);
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(uaPrivate);
  const keys = deriveKeys({
    ecdhSecret: ecdh.computeSecret(asPublic), auth, uaPublic, asPublic, salt,
  });
  const decipher = crypto.createDecipheriv('aes-128-gcm', keys.cek, keys.nonce);
  decipher.setAuthTag(cipherAndTag.subarray(cipherAndTag.length - 16));
  const plain = Buffer.concat([decipher.update(cipherAndTag.subarray(0, cipherAndTag.length - 16)), decipher.final()]);
  assert.equal(plain[plain.length - 1], 2);
  return plain.subarray(0, plain.length - 1);
}

test('RFC 8291 Appendix A: every intermediate value matches', () => {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(RFC.asPrivate);
  assert.ok(ecdh.getPublicKey().equals(RFC.asPublic), 'application server public key');
  const ecdhSecret = ecdh.computeSecret(RFC.uaPublic);
  assert.ok(ecdhSecret.equals(RFC.ecdhSecret), 'ecdh secret');
  const keys = deriveKeys({
    ecdhSecret, auth: RFC.auth, uaPublic: RFC.uaPublic, asPublic: RFC.asPublic, salt: RFC.salt,
  });
  assert.ok(keys.prkKey.equals(RFC.prkKey), 'PRK_key');
  assert.ok(keys.ikm.equals(RFC.ikm), 'IKM');
  assert.ok(keys.prk.equals(RFC.prk), 'PRK');
  assert.ok(keys.cek.equals(RFC.cek), 'CEK');
  assert.ok(keys.nonce.equals(RFC.nonce), 'NONCE');
});

test('RFC 8291 Appendix A: the encrypted message matches byte for byte', () => {
  const body = encryptPayload({
    payload: RFC.plaintext,
    p256dh: RFC.uaPublic,
    auth: RFC.auth,
    salt: RFC.salt,
    localKeyPair: { publicKey: RFC.asPublic, privateKey: RFC.asPrivate },
  });
  assert.equal(body.toString('base64url'), RFC.body.toString('base64url'));
});

test('encryptPayload accepts base64url keys and decrypts with the user-agent private key', () => {
  const payload = Buffer.from(JSON.stringify({ event: 'test', count: 1 }));
  const body = encryptPayload({
    payload, p256dh: RFC.uaPublic.toString('base64url'), auth: RFC.auth.toString('base64url'),
  });
  assert.ok(decrypt(body, RFC.uaPrivate, RFC.uaPublic, RFC.auth).equals(payload));
  // A fresh salt and ephemeral key per message.
  const again = encryptPayload({ payload, p256dh: RFC.uaPublic, auth: RFC.auth });
  assert.notDeepEqual(body.subarray(0, 16), again.subarray(0, 16));
});

test('encryptPayload bounds the payload and rejects bad keys', () => {
  const good = { p256dh: RFC.uaPublic, auth: RFC.auth };
  assert.throws(() => encryptPayload({ payload: Buffer.alloc(3001), ...good }), RangeError);
  assert.doesNotThrow(() => encryptPayload({ payload: Buffer.alloc(3000), ...good }));
  assert.throws(() => encryptPayload({ payload: Buffer.alloc(1), ...good, auth: Buffer.alloc(15) }), TypeError);
  assert.throws(() => encryptPayload({ payload: Buffer.alloc(1), ...good, p256dh: RFC.uaPublic.subarray(0, 64) }), TypeError);
  const compressed = Buffer.from(RFC.uaPublic);
  compressed[0] = 0x02;
  assert.throws(() => encryptPayload({ payload: Buffer.alloc(1), ...good, p256dh: compressed }), TypeError);
  const offCurve = Buffer.from(RFC.uaPublic);
  offCurve[64] ^= 0xff;
  assert.throws(() => encryptPayload({ payload: Buffer.alloc(1), ...good, p256dh: offCurve }), TypeError);
  assert.throws(() => encryptPayload({ payload: 'text', ...good }), TypeError);
});

test('generateVapidKeys returns an uncompressed point and a 32-byte scalar', () => {
  const keys = generateVapidKeys();
  assert.equal(b64(keys.publicKey).length, 65);
  assert.equal(b64(keys.publicKey)[0], 0x04);
  assert.equal(b64(keys.privateKey).length, 32);
  assert.notEqual(generateVapidKeys().privateKey, keys.privateKey);
});

function verifyJwt(header, keys) {
  const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header);
  assert.ok(match, 'header shape');
  assert.equal(match[4], keys.publicKey);
  const point = b64(keys.publicKey);
  const publicKey = crypto.createPublicKey({
    format: 'jwk',
    key: {
      kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url'),
    },
  });
  const signature = b64(match[3]);
  assert.equal(signature.length, 64);
  const verified = crypto.verify('sha256', Buffer.from(`${match[1]}.${match[2]}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature);
  return {
    verified,
    head: JSON.parse(b64(match[1]).toString()),
    claims: JSON.parse(b64(match[2]).toString()),
  };
}

test('vapidAuthorization signs an ES256 JWT that verifies with the public key', () => {
  const keys = generateVapidKeys();
  const at = 1_800_000_000_000;
  const header = vapidAuthorization({
    endpoint: 'https://fcm.googleapis.com/fcm/send/abc?x=1',
    subject: 'mailto:remote-control@jenny.invalid',
    ...keys,
    now: () => at,
  });
  const { verified, head, claims } = verifyJwt(header, keys);
  assert.equal(verified, true);
  assert.deepEqual(head, { typ: 'JWT', alg: 'ES256' });
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.equal(claims.sub, 'mailto:remote-control@jenny.invalid');
  assert.equal(claims.exp, at / 1000 + 12 * 3600);
});

test('vapidAuthorization never lets exp pass 24 hours', () => {
  const keys = generateVapidKeys();
  const header = vapidAuthorization({
    endpoint: 'https://web.push.apple.com/x', subject: 'mailto:a@b.invalid', ...keys, now: () => 0, ttlSeconds: 7 * 86400,
  });
  assert.ok(verifyJwt(header, keys).claims.exp <= 24 * 3600);
});

test('vapidAuthorization refuses malformed keys', () => {
  const keys = generateVapidKeys();
  assert.throws(() => vapidAuthorization({
    endpoint: 'https://web.push.apple.com/x', subject: 's', publicKey: keys.publicKey, privateKey: 'AAAA',
  }), TypeError);
});
