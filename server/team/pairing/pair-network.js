'use strict';

/**
 * Which local network a pairing code is for (TEAM_PAIRING_SPEC.md "The code", host; "Joiner side",
 * step 2). Private IPv4 only, the interface that carries the default route first. Nothing here sends a
 * packet: the default route is read by connecting a UDP socket, which only asks the routing table.
 */

const dgram = require('node:dgram');
const os = require('node:os');
const { addressClass } = require('../invites');
const { ipv4Text, ipv4Value } = require('./pair-code');

const PLACE_MASK = 1023;
// TEST-NET-1 (RFC 5737): never a real host. A connected UDP socket learns its source address from the
// routing table and sends nothing.
const ROUTE_PROBE = Object.freeze({ address: '192.0.2.1', port: 9 });
// Adapters that are not the room's network: VPN tunnels and virtual switches (WSL, Hyper-V, Docker, VMs). They go
// last even when one carries the default route (a full-tunnel VPN), so the pairing port opens on the real LAN.
const VIRTUAL = /^(?:vethernet|vmnet|vboxnet|virbr|veth|docker|br-|tun|tap|wg|utun|ppp|zt)|wsl|hyper-v|virtualbox|vmware|vpn|wireguard|zerotier|tailscale|openvpn|loopback/iu;

function prefixOf(maskValue) {
  let bits = 0;
  for (let m = maskValue >>> 0; m & 0x80000000; m = (m << 1) >>> 0) bits += 1;
  return bits;
}

/**
 * This PC's private IPv4 interfaces as `{ name, address, value, mask, prefix }`: real adapters before
 * virtual and tunnel ones, and within each the one holding `defaultIp` first, the rest in the system's
 * order. `interfaces` is os.networkInterfaces()'s shape.
 */
function privateInterfaces(interfaces, defaultIp = null) {
  const out = [];
  for (const [name, list] of Object.entries(interfaces || {})) {
    for (const entry of Array.isArray(list) ? list : []) {
      const family = entry && (entry.family === 'IPv4' || entry.family === 4);
      if (!family || entry.internal) continue;
      const value = ipv4Value(entry.address);
      const mask = ipv4Value(entry.netmask);
      if (value === null || mask === null || addressClass(`${entry.address}:1`) !== 'private4') continue;
      if (out.some((row) => row.value === value)) continue;
      out.push({ name, address: entry.address, value, mask, prefix: prefixOf(mask) });
    }
  }
  const rank = (row) => (VIRTUAL.test(row.name) ? 2 : 0) + (row.address === defaultIp ? 0 : 1);
  return out.map((row, at) => ({ row, at })).sort((a, b) => rank(a.row) - rank(b.row) || a.at - b.at).map(({ row }) => row);
}

/**
 * The joiner's one address to dial for place `place`: on the first interface (default route first)
 * where this PC's address with its low 10 bits replaced by `place` lies inside that interface's own
 * network, is not this PC, and is not the network's own or broadcast address. Null when none qualifies.
 */
function joinerCandidate(rows, place) {
  if (!Number.isInteger(place) || place < 0 || place > PLACE_MASK) return null;
  for (const row of rows) {
    const candidate = (((row.value & ~PLACE_MASK) >>> 0) | place) >>> 0;
    const network = (row.value & row.mask) >>> 0;
    if (((candidate & row.mask) >>> 0) !== network || candidate === row.value) continue;
    const broadcast = (network | (~row.mask >>> 0)) >>> 0;
    if (row.prefix <= 30 && (candidate === network || candidate === broadcast)) continue;
    return { address: ipv4Text(candidate), interface: row.name };
  }
  return null;
}

/** The local address the routing table uses for the internet, or null (no route, or an error). */
function defaultRouteAddress({ createSocket = dgram.createSocket } = {}) {
  return new Promise((resolve) => {
    let socket;
    const done = (value) => {
      try { socket?.close(); } catch { /* closed */ }
      resolve(value);
    };
    try {
      socket = createSocket('udp4');
      socket.once('error', () => done(null));
      socket.connect(ROUTE_PROBE.port, ROUTE_PROBE.address, () => {
        try { done(socket.address().address || null); } catch { done(null); }
      });
    } catch {
      done(null);
    }
  });
}

/** This PC's private IPv4 interfaces, default route first, read from the system. */
async function localNetworks({ networkInterfaces = os.networkInterfaces, routeAddress = defaultRouteAddress } = {}) {
  let interfaces;
  try { interfaces = networkInterfaces(); } catch { interfaces = {}; }
  return privateInterfaces(interfaces, await routeAddress());
}

module.exports = { defaultRouteAddress, joinerCandidate, localNetworks, privateInterfaces };
