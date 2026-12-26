'use strict';

// Private LAN IPv4 selection for Direct LAN: interface listing, the pick rules and the bind-address check.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  listLanInterfaces, pickLanAddress, assertBindableAddress, isPrivateIpv4, resolveLanBinding,
} = require('../../services/remote/remote-lan-bind');

const v4 = (address, netmask = '255.255.255.0', internal = false) => ({ family: 'IPv4', address, netmask, internal });

// A PC with every kind of adapter the selector has to tell apart.
function table() {
  return {
    'vEthernet (WSL)': [v4('172.20.16.1', '255.255.240.0')],
    Tailscale: [v4('100.101.102.103', '255.192.0.0')],
    'Wi-Fi': [v4('192.168.1.40')],
    Ethernet: [v4('10.0.0.7', '255.0.0.0')],
    'Local Area Connection*': [v4('169.254.10.20', '255.255.0.0')],
    'IPv6 only': [{ family: 'IPv6', address: 'fd00::5', netmask: 'ffff:ffff:ffff:ffff::', internal: false }],
    Loopback: [v4('127.0.0.1', '255.0.0.0', true)],
  };
}

const list = (overrides = {}) => listLanInterfaces({
  networkInterfaces: () => table(),
  routeAddress: async () => '192.168.1.40',
  ...overrides,
});

test('only private IPv4 adapters are listed, with the default-route adapter first', async () => {
  const rows = await list();
  assert.deepEqual(rows.map((row) => row.address), ['192.168.1.40', '10.0.0.7', '172.20.16.1']);
  assert.deepEqual(rows.map((row) => row.name), ['Wi-Fi', 'Ethernet', 'vEthernet (WSL)']);
  assert.deepEqual(rows.map((row) => row.is_default), [true, false, false]);
  assert.deepEqual(rows.map((row) => row.virtual), [false, false, true]);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['address', 'is_default', 'name', 'virtual']);
});

test('loopback, link-local, CGNAT and IPv6 addresses are never listed', async () => {
  const rows = await list();
  for (const bad of ['127.0.0.1', '169.254.10.20', '100.101.102.103']) {
    assert.equal(rows.some((row) => row.address === bad), false, bad);
  }
  assert.equal(rows.some((row) => row.address.includes(':')), false);
});

test('a real adapter outranks a virtual one even when the virtual one carries the default route', async () => {
  const rows = await list({ routeAddress: async () => '172.20.16.1' });
  assert.equal(rows[0].name, 'Wi-Fi');
  const wsl = rows.find((row) => row.name === 'vEthernet (WSL)');
  assert.equal(wsl.is_default, true);
  assert.equal(wsl.virtual, true);
  assert.equal(pickLanAddress(rows, null), '192.168.1.40');
});

test('no default route marks nothing as default and keeps the system order', async () => {
  const rows = await list({ routeAddress: async () => null });
  assert.equal(rows.some((row) => row.is_default), false);
  assert.deepEqual(rows.map((row) => row.address), ['192.168.1.40', '10.0.0.7', '172.20.16.1']);
  assert.equal(pickLanAddress(rows, null), '192.168.1.40');
});

test('a failing interface read or route probe gives an empty or undecorated list, never a throw', async () => {
  assert.deepEqual(await listLanInterfaces({
    networkInterfaces: () => { throw new Error('boom'); },
    routeAddress: async () => '192.168.1.40',
  }), []);
  const rows = await listLanInterfaces({
    networkInterfaces: () => table(),
    routeAddress: async () => { throw new Error('boom'); },
  });
  assert.equal(rows.length, 3);
  assert.equal(rows.some((row) => row.is_default), false);
});

test('a PC with only loopback, link-local and IPv6 has nothing to bind', async () => {
  const rows = await listLanInterfaces({
    networkInterfaces: () => ({
      Loopback: [v4('127.0.0.1', '255.0.0.0', true)],
      Auto: [v4('169.254.1.1', '255.255.0.0')],
      V6: [{ family: 'IPv6', address: 'fd00::1', netmask: 'ffff::', internal: false }],
    }),
    routeAddress: async () => null,
  });
  assert.deepEqual(rows, []);
  assert.equal(pickLanAddress(rows, null), null);
});

test('automatic pick prefers the non-virtual default-route adapter', async () => {
  assert.equal(pickLanAddress(await list(), null), '192.168.1.40');
  assert.equal(pickLanAddress(await list(), ''), '192.168.1.40');
  assert.equal(pickLanAddress(await list(), undefined), '192.168.1.40');
});

test('automatic pick falls back to the first non-virtual adapter when none holds the default route', () => {
  const rows = [
    { name: 'Docker', address: '172.17.0.1', virtual: true, is_default: true },
    { name: 'Ethernet', address: '10.0.0.7', virtual: false, is_default: false },
    { name: 'Wi-Fi', address: '192.168.1.40', virtual: false, is_default: false },
  ];
  assert.equal(pickLanAddress(rows, null), '10.0.0.7');
});

test('a virtual adapter is never picked automatically', () => {
  const rows = [
    { name: 'vEthernet (WSL)', address: '172.20.16.1', virtual: true, is_default: true },
    { name: 'VPN', address: '10.8.0.2', virtual: true, is_default: false },
  ];
  assert.equal(pickLanAddress(rows, null), null);
});

test('a configured virtual adapter is used because the owner chose it', async () => {
  const rows = await list();
  assert.equal(pickLanAddress(rows, '172.20.16.1'), '172.20.16.1');
});

test('a configured address that is not in the table gives null and never another adapter', async () => {
  const rows = await list();
  assert.equal(pickLanAddress(rows, '192.168.1.99'), null);
  assert.equal(pickLanAddress(rows, ' 192.168.1.40'), null);
  assert.equal(pickLanAddress([], '192.168.1.40'), null);
});

test('a configured address that is not a string gives null', async () => {
  const rows = await list();
  for (const bad of [42, {}, [], true]) assert.equal(pickLanAddress(rows, bad), null);
});

test('pickLanAddress tolerates a non-array table and junk rows', () => {
  assert.equal(pickLanAddress(null, null), null);
  assert.equal(pickLanAddress('x', null), null);
  assert.equal(pickLanAddress([null, 3, { address: 7 }], null), null);
  assert.equal(pickLanAddress([{ address: '8.8.8.8', virtual: false, is_default: true }], null), null);
});

test('isPrivateIpv4 accepts exactly the three private IPv4 blocks', () => {
  for (const ok of ['10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.254', '192.168.0.1', '192.168.255.255']) {
    assert.equal(isPrivateIpv4(ok), true, ok);
  }
  for (const bad of [
    '127.0.0.1', '0.0.0.0', '169.254.1.1', '100.64.0.1', '100.127.255.255', '172.15.0.1', '172.32.0.1',
    '8.8.8.8', '192.169.0.1', '224.0.0.1', '255.255.255.255', '::1', 'fd00::1', '::ffff:192.168.1.1',
    '', 'localhost', '192.168.1', '192.168.1.1.1', '192.168.1.256', '192.168.01.1', ' 192.168.1.1', '192.168.1.1:80',
    null, undefined, 3232235777, {},
  ]) {
    assert.equal(isPrivateIpv4(bad), false, String(bad));
  }
});

test('assertBindableAddress accepts loopback and private IPv4 only', () => {
  for (const ok of ['127.0.0.1', '192.168.1.40', '10.0.0.7', '172.20.16.1']) {
    assert.doesNotThrow(() => assertBindableAddress(ok), ok);
  }
  for (const bad of [
    '0.0.0.0', '::', '::1', '', 'localhost', 'example.com', '127.0.0.2', '8.8.8.8', '100.101.102.103',
    '169.254.1.1', 'fd00::1', '192.168.1', '192.168.1.1/24', null, undefined, 7,
  ]) {
    assert.throws(() => assertBindableAddress(bad), (error) => {
      assert.equal(error.reason, 'invalid_request');
      assert.equal(error.detail, 'bad_bind');
      assert.equal(error.status, 400);
      return true;
    }, String(bad));
  }
});

// JB-233: an unpinned LAN binds only the adapter the owner confirmed.
test('resolveLanBinding: nothing remembered binds the pick; a different remembered adapter binds nothing', () => {
  const rows = [{ name: 'Ethernet', address: '192.168.1.20', virtual: false, is_default: true }];
  assert.deepEqual(resolveLanBinding(rows, { configuredAddress: null, remembered: null }),
    { address: '192.168.1.20', adapter: { name: 'Ethernet', address: '192.168.1.20' }, reason: '' });
  assert.equal(resolveLanBinding(rows, { configuredAddress: null, remembered: { name: 'Ethernet', address: '192.168.1.20' } }).address, '192.168.1.20');
  for (const remembered of [{ name: 'Wi-Fi', address: '192.168.1.20' }, { name: 'Ethernet', address: '192.168.2.21' }, { name: 'Ethernet', address: '10.0.0.21' }]) {
    const out = resolveLanBinding(rows, { configuredAddress: null, remembered });
    assert.equal(out.address, null);
    assert.equal(out.reason, 'lan_interface_changed');
    assert.deepEqual(out.adapter, { name: 'Ethernet', address: '192.168.1.20' });
  }
});

test('JB-273: a new DHCP lease on the same adapter and /24 still binds', () => {
  const rows = [{ name: 'Ethernet', address: '192.168.1.37', virtual: false, is_default: true }];
  const out = resolveLanBinding(rows, { configuredAddress: null, remembered: { name: 'Ethernet', address: '192.168.1.20' } });
  assert.deepEqual(out, { address: '192.168.1.37', adapter: { name: 'Ethernet', address: '192.168.1.37' }, reason: '' });
});

test('resolveLanBinding: a pinned address ignores the memory, and no adapter says no_adapter', () => {
  const rows = [{ name: 'Wi-Fi', address: '192.168.1.40', virtual: false, is_default: false }];
  const pinned = resolveLanBinding(rows, { configuredAddress: '192.168.1.40', remembered: { name: 'Ethernet', address: '10.0.0.7' } });
  assert.equal(pinned.address, '192.168.1.40');
  assert.equal(pinned.reason, '');
  assert.deepEqual(resolveLanBinding([], { configuredAddress: null, remembered: null }), { address: null, adapter: null, reason: 'no_adapter' });
  assert.equal(resolveLanBinding(rows, { configuredAddress: '192.168.1.99', remembered: null }).reason, 'no_adapter');
});
