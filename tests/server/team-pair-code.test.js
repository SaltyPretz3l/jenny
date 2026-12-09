'use strict';

// new-test-file: the pairing code and network choice are a new surface (row 218, TEAM_PAIRING_SPEC.md).

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  R_LIMIT, deriveKeys, formatCode, makeCode, parseCode, patternOf, placeOf,
} = require('../../server/team/pairing/pair-code');
const { joinerCandidate, privateInterfaces, defaultRouteAddress } = require('../../server/team/pairing/pair-network');

test('a code round-trips: 15 digits, five groups, the place and the payload come back', () => {
  const code = makeCode('192.168.1.37', { randomInt: () => 12_345_678_901 });
  assert.equal(code, '126419751949174');
  assert.equal(formatCode(code), '126 419 751 949 174');
  assert.deepEqual(parseCode('126 419-751 949 174'), { ok: true, payload: '12641975194917', place: 293 });
  assert.equal(placeOf('192.168.1.37'), 293);
  assert.equal(placeOf('10.0.3.255'), 1023);
});

test('the extremes of P and R fill exactly 14 payload digits', () => {
  const low = makeCode('10.0.0.0', { randomInt: () => 0 });
  assert.equal(low.slice(0, 14), '00000000000000');
  assert.equal(parseCode(low).ok, true);
  const high = makeCode('10.0.3.255', { randomInt: () => R_LIMIT - 1 });
  assert.equal(high.slice(0, 14), '99999999999999');
  assert.deepEqual(parseCode(high), { ok: true, payload: '99999999999999', place: 1023 });
  assert.throws(() => makeCode('10.0.0.1', { randomInt: () => R_LIMIT }), RangeError);
  assert.throws(() => makeCode('10.0.0.1', { randomInt: () => -1 }), RangeError);
});

test('the random part is drawn from crypto over the whole range', () => {
  let asked = null;
  makeCode('10.0.0.1', { randomInt: (min, max) => { asked = [min, max]; return 5; } });
  assert.deepEqual(asked, [0, R_LIMIT]);
  assert.equal(1024 * R_LIMIT, 10 ** 14);
});

test('every single-digit error and every swap of neighbours is refused by the check digit', () => {
  const code = makeCode('192.168.1.37', { randomInt: () => 31_415_926_535 });
  assert.equal(parseCode(code).ok, true);
  for (let i = 0; i < code.length; i += 1) {
    for (let d = 0; d < 10; d += 1) {
      if (String(d) === code[i]) continue;
      const wrong = code.slice(0, i) + d + code.slice(i + 1);
      assert.deepEqual(parseCode(wrong), { ok: false, reason: 'team_pair_code_invalid' }, wrong);
    }
  }
  for (let i = 0; i + 1 < code.length; i += 1) {
    if (code[i] === code[i + 1]) continue;
    const swapped = code.slice(0, i) + code[i + 1] + code[i] + code.slice(i + 2);
    assert.equal(parseCode(swapped).ok, false, swapped);
  }
});

test('malformed text is refused with one reason', () => {
  for (const text of ['', '12345', '1264197519491740', '12641975194917a', null, 42, 'jteam1_abc']) {
    assert.deepEqual(parseCode(text), { ok: false, reason: 'team_pair_code_invalid' });
  }
  assert.throws(() => placeOf('::1'), TypeError);
  assert.throws(() => placeOf('192.168.01.1'), TypeError);
});

test('key derivation: fixed vectors, the host address is the salt, seeds are fresh buffers', async () => {
  // Cross-checked with Python's hashlib.scrypt (n=2**18, r=8, p=1, dklen=64).
  const keys = await deriveKeys('12641975194917', '192.168.1.37');
  assert.equal(keys.hostSeed.toString('hex'), 'a37e224395a11b3bb29645d119554be53fbcc28f2c021d483e36609f43e49f6f');
  assert.equal(keys.joinerSeed.toString('hex'), 'ad4e8035250a59257141f5b637310bc6d97975324f3a8f0249f6ceaa9bcf4d0a');
  assert.equal(keys.hostPublicKey, 'ae7SXtHlIlPNdYk8MOAIrZctkO-Zsf4yykKAU82df1Y');
  assert.equal(keys.joinerPublicKey, 'WtoRebW9FcXFRtTqbqyOL89KzBhBHOpAl_5a7NXmryI');
  assert.deepEqual(patternOf(keys.hostPublicKey), [2, 0, 6, 7, 8, 1, 12, 15, 3, 14, 2, 2, 13, 14, 10, 12]);
});

test('key derivation passes the spec parameters and zeroes its own output', async () => {
  let seen = null;
  let output = null;
  const scrypt = async (password, salt, length) => {
    seen = { password: password.toString('ascii'), salt: salt.toString('ascii'), length };
    output = Buffer.alloc(64, 7);
    return output;
  };
  const keys = await deriveKeys('00000000000293', '192.168.1.37', { scrypt });
  assert.deepEqual(seen, { password: '00000000000293', salt: 'jenny-team-pair/1|192.168.1.37', length: 64 });
  assert.ok(output.every((byte) => byte === 0));
  assert.ok(keys.hostSeed.every((byte) => byte === 7));
  await assert.rejects(deriveKeys('123', '192.168.1.37', { scrypt }), TypeError);
  await assert.rejects(deriveKeys('00000000000293', 'fe80::1', { scrypt }), TypeError);
});

test('the pattern depends on the host key only and is 16 cells of 0 to 15', () => {
  const a = patternOf('ae7SXtHlIlPNdYk8MOAIrZctkO-Zsf4yykKAU82df1Y');
  assert.equal(a.length, 16);
  assert.ok(a.every((v) => Number.isInteger(v) && v >= 0 && v <= 15));
  assert.notDeepEqual(a, patternOf('WtoRebW9FcXFRtTqbqyOL89KzBhBHOpAl_5a7NXmryI'));
});

const IFACES = {
  'vEthernet (WSL)': [{ family: 'IPv4', address: '172.22.80.1', netmask: '255.255.240.0', internal: false }],
  Ethernet: [
    { family: 'IPv6', address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', internal: false },
    { family: 'IPv4', address: '192.168.1.20', netmask: '255.255.255.0', internal: false },
  ],
  Loopback: [{ family: 'IPv4', address: '127.0.0.1', netmask: '255.0.0.0', internal: true }],
  Tailscale: [{ family: 'IPv4', address: '100.101.102.103', netmask: '255.192.0.0', internal: false }],
  Public: [{ family: 'IPv4', address: '8.8.4.4', netmask: '255.255.255.0', internal: false }],
};

test('private interfaces: IPv4 private only, real adapters first, the default-route one first among them', () => {
  const rows = privateInterfaces(IFACES, '192.168.1.20');
  assert.deepEqual(rows.map((r) => [r.name, r.address, r.prefix]), [
    ['Ethernet', '192.168.1.20', 24], ['vEthernet (WSL)', '172.22.80.1', 20],
  ]);
  // No default route: the WSL switch the system lists first still goes after the real adapter.
  assert.deepEqual(privateInterfaces(IFACES, null).map((r) => r.address), ['192.168.1.20', '172.22.80.1']);
  // A full-tunnel VPN holding the default route with a private address goes after the LAN.
  const vpn = { 'Wi-Fi': [{ family: 'IPv4', address: '192.168.1.5', netmask: '255.255.255.0', internal: false }],
    'ProtonVPN': [{ family: 'IPv4', address: '10.8.0.6', netmask: '255.255.255.0', internal: false }],
    wg0: [{ family: 'IPv4', address: '10.9.0.2', netmask: '255.255.255.0', internal: false }] };
  assert.deepEqual(privateInterfaces(vpn, '10.8.0.6').map((r) => r.address), ['192.168.1.5', '10.8.0.6', '10.9.0.2']);
  assert.deepEqual(privateInterfaces({}, null), []);
});

function rowsOf(address, netmask) {
  return privateInterfaces({ eth: [{ family: 'IPv4', address, netmask, internal: false }] }, address);
}

test('joiner candidate on /24, /22 and /16 networks', () => {
  // Host 192.168.1.37 has place 293; a joiner on the same /24 dials it.
  assert.deepEqual(joinerCandidate(rowsOf('192.168.1.20', '255.255.255.0'), 293),
    { address: '192.168.1.37', interface: 'eth' });
  // /22: the place covers the two low bits of the third octet too.
  assert.deepEqual(joinerCandidate(rowsOf('10.0.4.9', '255.255.252.0'), 0x2ff), { address: '10.0.6.255', interface: 'eth' });
  // /16: the joiner keeps its own upper 22 bits.
  assert.deepEqual(joinerCandidate(rowsOf('172.16.9.200', '255.255.0.0'), 293), { address: '172.16.9.37', interface: 'eth' });
});

test('no candidate: outside a small network, this PC itself, network or broadcast address, bad place', () => {
  // A /26 (64 addresses): place 293 lands in 192.168.1.37, outside 192.168.1.64/26.
  assert.equal(joinerCandidate(rowsOf('192.168.1.70', '255.255.255.192'), 293), null);
  assert.equal(joinerCandidate(rowsOf('192.168.1.37', '255.255.255.0'), 293), null);
  assert.equal(joinerCandidate(rowsOf('192.168.1.20', '255.255.255.0'), 256), null);
  assert.equal(joinerCandidate(rowsOf('192.168.1.20', '255.255.255.0'), 511), null);
  assert.equal(joinerCandidate(rowsOf('192.168.1.20', '255.255.255.0'), 1024), null);
  assert.equal(joinerCandidate([], 293), null);
});

test('joiner candidate with two interfaces takes the first that qualifies, and only one', () => {
  const rows = privateInterfaces({
    small: [{ family: 'IPv4', address: '10.9.9.70', netmask: '255.255.255.192', internal: false }],
    lan: [{ family: 'IPv4', address: '192.168.1.20', netmask: '255.255.255.0', internal: false }],
  }, '10.9.9.70');
  assert.deepEqual(joinerCandidate(rows, 293), { address: '192.168.1.37', interface: 'lan' });
  // Place 330 is 10.9.9.74 on the first network and 192.168.1.74 on the second: only the first is dialled.
  assert.deepEqual(joinerCandidate(rows, 330), { address: '10.9.9.74', interface: 'small' });
});

test('the default route is read from a connected socket and errors answer null', async () => {
  const fake = (address, fail) => () => {
    const handlers = {};
    return {
      once: (name, fn) => { handlers[name] = fn; },
      connect: (port, host, cb) => {
        assert.deepEqual([port, host], [9, '192.0.2.1']);
        if (fail) handlers.error(new Error('no route')); else cb();
      },
      address: () => ({ address }),
      close: () => {},
    };
  };
  assert.equal(await defaultRouteAddress({ createSocket: fake('192.168.1.20', false) }), '192.168.1.20');
  assert.equal(await defaultRouteAddress({ createSocket: fake('', true) }), null);
  assert.equal(await defaultRouteAddress({ createSocket: () => { throw new Error('x'); } }), null);
});
