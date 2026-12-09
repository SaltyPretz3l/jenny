'use strict';

// Which private LAN address Direct LAN may bind (Desktop Remote Control, row 229).
//
// Only 10/8, 172.16/12 and 192.168/16 ever qualify: never loopback, link-local,
// CGNAT (Tailscale's range), public or IPv6 addresses, and never 0.0.0.0. The
// interface table and the default-route probe come from the team pairing code,
// which already solved "which adapter is the room's network". Nothing here polls
// or keeps a timer: the caller asks when it needs an answer.
const os = require('node:os');
// The team helpers load on first use: Direct LAN is opt-in, and they cost about 110 ms on a cold start.
const invites = () => require('../../server/team/invites');
const pairCode = () => require('../../server/team/pairing/pair-code');
const pairNetwork = () => require('../../server/team/pairing/pair-network');
const { remoteError } = require('./remote-errors');

// Same adapter-name rule as pair-network.js (which does not export it): VPN
// tunnels and virtual switches (WSL, Hyper-V, Docker, VMs, Tailscale) are not the
// room's network, so they are never picked unless the owner chose their address.
const VIRTUAL = /^(?:vethernet|vmnet|vboxnet|virbr|veth|docker|br-|tun|tap|wg|utun|ppp|zt)|wsl|hyper-v|virtualbox|vmware|vpn|wireguard|zerotier|tailscale|openvpn|loopback/iu;
const LOOPBACK = '127.0.0.1';

// Strict dotted quad (no leading zeros, no port, no mask) inside a private block.
function isPrivateIpv4(address) {
  if (typeof address !== 'string' || pairCode().ipv4Value(address) === null) return false;
  return invites().addressClass(`${address}:1`) === 'private4';
}

// Private IPv4 interfaces of this PC, best candidate first: real adapters before
// virtual ones, and the one holding the default route first within each group.
async function listLanInterfaces({ networkInterfaces = os.networkInterfaces, routeAddress = () => pairNetwork().defaultRouteAddress() } = {}) {
  let interfaces;
  try { interfaces = networkInterfaces(); } catch { interfaces = {}; }
  let defaultIp = null;
  try { defaultIp = await routeAddress(); } catch { defaultIp = null; }
  return pairNetwork().privateInterfaces(interfaces, defaultIp).map((row) => ({
    name: row.name,
    address: row.address,
    virtual: VIRTUAL.test(row.name),
    is_default: defaultIp !== null && row.address === defaultIp,
  }));
}

// The address Direct LAN should bind, or null. A configured address is used only
// while an interface still carries it: when the adapter is gone the answer is
// null, never a different adapter.
function pickLanAddress(interfaces, configuredAddress) {
  const rows = (Array.isArray(interfaces) ? interfaces : [])
    .filter((row) => row && typeof row === 'object' && isPrivateIpv4(row.address));
  if (configuredAddress !== null && configuredAddress !== undefined && configuredAddress !== '') {
    if (typeof configuredAddress !== 'string') return null;
    return rows.some((row) => row.address === configuredAddress) ? configuredAddress : null;
  }
  const real = rows.filter((row) => row.virtual !== true);
  const chosen = real.find((row) => row.is_default === true) || real[0];
  return chosen ? chosen.address : null;
}

function assertBindableAddress(address) {
  if (address === LOOPBACK || isPrivateIpv4(address)) return;
  throw remoteError('invalid_request', 'bad_bind');
}

module.exports = { listLanInterfaces, pickLanAddress, assertBindableAddress, isPrivateIpv4 };
