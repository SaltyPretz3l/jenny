'use strict';

// A phone's passkey, on a real key pair, so the answers below are signed the way a browser's are (row 277).
const crypto = require('node:crypto');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest();
const b64 = (value) => Buffer.from(value).toString('base64url');

function createFakeAuthenticator({ algorithm = -7 } = {}) {
  const pair = algorithm === -257
    ? crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
    : crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const id = crypto.randomBytes(32);

  const clientData = (type, challenge, origin, extra) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false, ...extra }));
  function authData(site, flags, attested) {
    const head = Buffer.concat([sha256(site), Buffer.from([flags]), Buffer.alloc(4)]);
    if (!attested) return head;
    const length = Buffer.alloc(2);
    length.writeUInt16BE(id.length);
    return Buffer.concat([head, Buffer.alloc(16), length, id, Buffer.from([0xa0])]);
  }

  return {
    credentialId: b64(id),
    create({ challenge, rp_id: site }, { origin = `https://${site}`, flags = 0x45, type = 'webauthn.create', extra } = {}) {
      return {
        credential_id: b64(id),
        client_data: b64(clientData(type, challenge, origin, extra)),
        authenticator_data: b64(authData(site, flags, true)),
        public_key: b64(pair.publicKey.export({ format: 'der', type: 'spki' })),
        algorithm,
      };
    },
    get({ challenge, rp_id: site }, { origin = `https://${site}`, flags = 0x05, type = 'webauthn.get', extra } = {}) {
      const client = clientData(type, challenge, origin, extra);
      const data = authData(site, flags, false);
      return {
        credential_id: b64(id),
        client_data: b64(client),
        authenticator_data: b64(data),
        signature: b64(crypto.sign('sha256', Buffer.concat([data, sha256(client)]), pair.privateKey)),
      };
    },
  };
}

module.exports = { createFakeAuthenticator };
